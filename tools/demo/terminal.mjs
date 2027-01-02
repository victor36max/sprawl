import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { getExposureRawTokens } from '../../src/tui/theme.ts'
import { runCommand } from './process.mjs'

const root = join(import.meta.dirname, '../..')
export const review = join(root, 'node_modules/.sprawl-capture')
const packages = join(review, 'node_modules')
const grid = { cols: 128, rows: 42 }

function environment(home, theme = 'dark') {
  return {
    PATH: process.env.PATH,
    HOME: home,
    SPRAWL_DEMO_ORIGIN_HOME: process.env.HOME ?? homedir(),
    SPRAWL_DEMO_TMPDIR: home,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    COLORFGBG: theme === 'light' ? '0;15' : '15;0',
  }
}

export async function transcript(args, home, signal, options = {}) {
  const theme = options.theme ?? 'dark'
  const text = await runCommand([process.execPath, 'tools/demo-run.ts', ...args, '--transcript'], {
    cwd: root,
    env: environment(home, theme),
    signal,
    timeoutMs: 15_000,
  })
  if (!text.trim()) throw new Error('Empty transcript')
  return text
}

export async function capturePty(args, home, signal, launcherOrOptions = false) {
  const { launcher = false, theme = 'dark' } =
    typeof launcherOrOptions === 'boolean'
      ? { launcher: launcherOrOptions, theme: 'dark' }
      : launcherOrOptions
  const program = join(root, launcher ? 'src/cli.ts' : 'tools/demo-run.ts')
  const ready = join(home, 'ready')
  const chunks = []
  let frame
  try {
    await runCommand([process.execPath, program, ...args], {
      cwd: launcher ? review : root,
      env: { ...environment(launcher ? review : home, theme), SPRAWL_DEMO_READY: ready },
      signal,
      timeoutMs: 15_000,
      terminal: {
        ...grid,
        data(_, bytes) {
          chunks.push(Buffer.from(bytes))
        },
      },
      onPoll(terminal) {
        if (frame || !chunks.length || (!launcher && !existsSync(ready))) return
        const bytes = Buffer.concat(chunks)
        // Reading the ready file can race the last PTY callback. Wait for the
        // actual end of pi-tui's synchronized update, independent of host speed.
        const start = bytes.lastIndexOf('\x1b[?2026h')
        if (start < 0 || bytes.lastIndexOf('\x1b[?2026l') < start) return
        if (launcher && !bytes.includes('Quit')) return
        frame = bytes
        terminal.write(launcher ? '\x03' : 'q')
      },
    })
    if (!frame) throw new Error('Sprawl exited before the screen was ready')
    return frame
  } catch (error) {
    signal.throwIfAborted()
    const detail = stripTerminalSequences(Buffer.concat(chunks).toString()).trim()
    const reason = detail.match(/(?:AssertionError|error): .+/i)?.[0] ?? detail.slice(-600)
    throw new Error(`${args.join(' ') || 'Launcher'} failed. ${reason || error.message}`, {
      cause: error,
    })
  } finally {
    rmSync(ready, { force: true })
  }
}

export async function withRenderer(signal, work) {
  let browser
  let page
  try {
    const { chromium, errors } = await import(join(packages, 'playwright-core/index.mjs'))
    const options = {
      channel: 'chrome',
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      timeout: 15_000,
    }
    signal.throwIfAborted()
    browser = await chromium.launch(options).catch((error) => {
      if (!(error instanceof errors.TimeoutError)) throw error
      signal.throwIfAborted()
      console.warn('Chrome startup timed out. Retrying once.')
      return chromium.launch(options)
    })
    signal.throwIfAborted()
    page = await browser.newPage({
      deviceScaleFactor: 2,
      viewport: { width: 1920, height: 1200 },
    })
    await page.addStyleTag({ path: join(packages, '@xterm/xterm/css/xterm.css') })
    await page.addScriptTag({ path: join(packages, '@xterm/xterm/lib/xterm.js') })
    const faces = []
    for (const subset of ['latin', 'extra']) {
      for (const weight of ['400', '700']) {
        const font = `jetbrains-mono-${subset}-${weight}-normal.woff2`
        const data = readFileSync(
          join(packages, '@fontsource/jetbrains-mono/files', font),
          'base64',
        )
        faces.push({ subset, weight, data })
      }
    }
    await page.evaluate(async (fonts) => {
      for (const { subset, weight, data } of fonts) {
        const face = new FontFace(subset, `url(data:font/woff2;base64,${data})`, { weight })
        document.fonts.add(await face.load())
      }
    }, faces)
  } catch (error) {
    await browser?.close()
    signal.throwIfAborted()
    throw new Error(`Run bun run demo:setup and check Google Chrome. ${error.message}`, {
      cause: error,
    })
  }
  try {
    signal.throwIfAborted()
    const renderFn = (bytes, theme = 'dark') => render(page, bytes, theme)
    renderFn.createSession = (theme = 'dark') => createSession(page, theme)
    return await work(renderFn)
  } finally {
    await browser.close()
  }
}

async function createSession(page, theme = 'dark') {
  const colors = getExposureRawTokens(theme === 'light' ? 'light' : 'dark')
  await page.evaluate(
    (options) => {
      window.term?.dispose()
      const term = new window.Terminal({
        ...options.grid,
        fontFamily: 'latin, extra, monospace',
        fontSize: 16.675, // JetBrains Mono measures 10 CSS pixels per cell in Chrome.
        cursorInactiveStyle: 'none',
        theme: options.theme,
      })
      window.term = term
      term.open(document.body)
    },
    {
      grid,
      theme: { background: colors.Z0, foreground: colors.Z10 },
    },
  )

  const locator = page.locator('.xterm-screen')
  return {
    async write(bytes, { captureScreenshot = true } = {}) {
      const text = await page.evaluate(
        async (raw) => {
          const term = window.term
          if (!term) throw new Error('Terminal session disposed')
          if (raw.length > 0) {
            await new Promise((done) => term.write(Uint8Array.fromBase64(raw), done))
          }
          await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
          const buffer = term.buffer.active
          const lines = Array.from({ length: term.rows }, (_, i) =>
            buffer.getLine(buffer.viewportY + i).translateToString(true),
          )
          if (buffer.type !== 'alternate' || !lines[1].includes('SPRAWL') || !lines.at(-1).trim())
            throw new Error('Missing the Sprawl top strip or bottom action rail')
          return lines.join('\n') + '\n'
        },
        bytes.length > 0 ? bytes.toString('base64') : '',
      )
      const png = captureScreenshot ? await locator.screenshot({ animations: 'disabled' }) : null
      return { png, text }
    },
    async dispose() {
      await page.evaluate(() => {
        window.term?.dispose()
        window.term = undefined
      })
    },
  }
}

async function render(page, bytes, theme) {
  // Scripted beats each start a fresh PTY, so give each a fresh screen.
  const session = await createSession(page, theme)
  try {
    return await session.write(bytes)
  } finally {
    await session.dispose()
  }
}
