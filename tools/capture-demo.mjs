// Run with Bun on macOS or Linux. Optional dependencies and usage in capture-demo.md.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { EXPOSURE_DARK_RAW_TOKENS as colors } from '../src/tui/theme.ts'

const root = join(import.meta.dirname, '..')
const review = join(root, 'node_modules/.sprawl-capture')
const packages = join(review, 'node_modules')
if (!existsSync(join(packages, 'playwright-core/index.mjs')))
  throw new Error('Install the optional capture dependencies in tools/capture-demo.md')
if (process.argv.length > 2 && (process.argv.length !== 3 || process.argv[2] !== '--launcher'))
  throw new Error('Usage: bun tools/capture-demo.mjs [--launcher]')
const launcher = process.argv[2] === '--launcher'
const grid = { cols: 128, rows: 42 }
const program = join(root, launcher ? 'src/cli.ts' : 'tools/demo-run.ts')
const name = launcher ? 'launcher' : 'agent-tree'
const ready = join(review, `ready-${crypto.randomUUID()}`)

function signalGroup(pid, signal) {
  try {
    return process.kill(-pid, signal)
  } catch (err) {
    if (err.code !== 'ESRCH') throw err
    return false
  }
}

async function run(transcript = false) {
  const chunks = []
  let lastWrite = 0
  let child
  let interrupted = false
  const cancel = () => {
    interrupted = true
  }
  process.on('SIGINT', cancel)
  process.on('SIGTERM', cancel)
  try {
    child = Bun.spawn([process.execPath, program, ...(transcript ? ['--transcript'] : [])], {
      cwd: launcher ? review : root,
      detached: true,
      env: {
        PATH: process.env.PATH,
        HOME: review,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        COLORFGBG: '15;0',
        ...(transcript ? {} : { SPRAWL_DEMO_READY: ready }),
      },
      ...(transcript
        ? { stdout: 'pipe', stderr: 'inherit' }
        : {
            terminal: {
              ...grid,
              data(_, bytes) {
                chunks.push(Buffer.from(bytes))
                lastWrite = Date.now()
              },
            },
          }),
    })

    const output = transcript ? Bun.readableStreamToArrayBuffer(child.stdout) : null
    const deadline = Date.now() + 15_000
    let frame
    while (child.exitCode === null && child.signalCode === null) {
      if (interrupted) throw new Error('Capture interrupted')
      if (Date.now() > deadline) throw new Error('Timed out awaiting Sprawl')
      // A PTY callback can still be queued when the app signals readiness.
      if (!frame && lastWrite && Date.now() - lastWrite >= 100) {
        const bytes = Buffer.concat(chunks)
        if (launcher ? bytes.includes('Quit') : existsSync(ready)) {
          frame = bytes
          child.terminal.write(launcher ? '\x03' : 'q')
        }
      }
      await Bun.sleep(20)
    }
    const status = await child.exited
    if (status !== 0 || (!transcript && !frame))
      throw new Error(
        `Sprawl exited before capture (status ${status}): ${JSON.stringify(Buffer.concat(chunks).toString())}`,
      )
    return frame ?? Buffer.from(await output)
  } finally {
    if (child && signalGroup(child.pid, 'SIGTERM')) {
      await Bun.sleep(250)
      signalGroup(child.pid, 'SIGKILL')
    }
    if (child) {
      await child.exited
      child.terminal?.close()
    }
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
    rmSync(ready, { force: true })
  }
}

async function render(bytes) {
  const { chromium } = await import(join(packages, 'playwright-core/index.mjs'))
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    const page = await browser.newPage({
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
    const text = await page.evaluate(
      async (options) => {
        for (const { subset, weight, data } of options.faces) {
          const face = new FontFace(subset, `url(data:font/woff2;base64,${data})`, { weight })
          document.fonts.add(await face.load())
        }
        const term = new window.Terminal({
          ...options.grid,
          fontFamily: 'latin, extra, monospace',
          fontSize: 16.675, // JetBrains Mono measures 10 CSS pixels per cell in Chrome.
          cursorInactiveStyle: 'none',
          theme: options.theme,
        })
        term.open(document.body)
        await new Promise((done) => term.write(Uint8Array.fromBase64(options.raw), done))
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
        const buffer = term.buffer.active
        const lines = Array.from({ length: term.rows }, (_, i) =>
          buffer.getLine(buffer.viewportY + i).translateToString(true),
        )
        if (buffer.type !== 'alternate' || !lines[0].trim() || !lines.at(-1).trim())
          throw new Error('Missing the Sprawl top strip or bottom action rail')
        return lines.join('\n') + '\n'
      },
      {
        grid,
        faces,
        theme: { background: colors.Z0, foreground: colors.Z10 },
        raw: bytes.toString('base64'),
      },
    )
    const png = await page.locator('.xterm-screen').screenshot()
    console.log(
      `${name}.png ${png.readUInt32BE(16)}×${png.readUInt32BE(20)}, ${bytes.length} PTY bytes`,
    )
    return { png, text }
  } finally {
    await browser.close()
  }
}

const bytes = await run()
writeFileSync(join(review, name + '.ansi'), bytes)
const { png, text } = await render(bytes)
writeFileSync(join(review, name + '.txt'), text)
if (launcher) {
  writeFileSync(join(review, 'launcher.png'), png)
} else {
  const transcript = await run(true)
  if (!transcript.toString().trim()) throw new Error('Empty transcript')
  writeFileSync(join(root, 'site/assets/agent-tree.txt'), transcript)
  writeFileSync(join(root, 'site/assets/agent-tree.png'), png)
}
