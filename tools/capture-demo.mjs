// bun run demo --help. A bare bun tools/capture-demo.mjs still updates the site.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseCapture, publish } from './demo/capture.ts'
import { runCommand, withInterrupts } from './demo/process.mjs'
import { capturePty, review, transcript, withRenderer } from './demo/terminal.mjs'
import { encodeVideo } from './demo/video.ts'

async function capture(plan, signal) {
  if (process.platform === 'win32') throw new Error('Capture requires macOS or Linux')
  const run = (argv) => runCommand(argv, { signal })
  if (plan.video) {
    if (!Bun.which('ffmpeg') || !Bun.which('ffprobe'))
      throw new Error('Video requires ffmpeg and ffprobe on PATH. See tools/capture-demo.md.')
    if (!/\blibx264\b/.test(await run(['ffmpeg', '-hide_banner', '-encoders'])))
      throw new Error('Use an ffmpeg build with the libx264 encoder.')
  }

  // Keep scratch files private to this invocation. Do not touch the requested
  // destinations until the renderer, encoder and probe have all succeeded.
  const files = new Map()
  let home
  try {
    await withRenderer(signal, async (render) => {
      home = mkdtempSync(join(review, 'capture-'))
      if (plan.launcher) {
        const bytes = await capturePty([], home, signal, true)
        const { png, text } = await render(bytes)
        files.set(join(review, 'launcher.ansi'), bytes)
        files.set(join(review, 'launcher.txt'), text)
        files.set(join(review, 'launcher.png'), png)
        return
      }

      const { scenario, selected, site, still, video, out } = plan
      const frames = video ? scenario.frames : [selected]
      let previous
      for (const [i, frame] of frames.entries()) {
        const args = ['--scenario', scenario.id, '--frame', frame.id]
        const bytes = await capturePty(args, home, signal)
        const { png, text } = await render(bytes)
        console.log(
          `${scenario.id}/${frame.id}   ${png.readUInt32BE(16)}×${png.readUInt32BE(20)}, ${bytes.length} PTY bytes`,
        )
        if (video) {
          if (text === previous) throw new Error(`No visible change at ${frame.id}`)
          previous = text
          writeFileSync(join(home, `${i}.png`), png)
        }
        if (still && frame === selected) {
          const base = site
            ? join(import.meta.dirname, '../site/assets/agent-tree')
            : join(out, scenario.id)
          files.set(base + '.png', png)
          files.set(base + '.txt', await transcript(args, home, signal))
          if (site) {
            files.set(join(review, 'agent-tree.ansi'), bytes)
            files.set(join(review, 'agent-tree.txt'), text)
          }
        }
      }
    })

    if (plan.video) {
      await encodeVideo(
        home,
        plan.scenario.frames.map((f) => f.durationMs),
        run,
      )
      files.set(join(plan.out, plan.scenario.id + '.mp4'), readFileSync(join(home, 'video.mp4')))
    }
    signal.throwIfAborted()
    publish(files)
    for (const path of files.keys()) console.log(`Wrote ${path}`)
  } finally {
    if (home) rmSync(home, { recursive: true, force: true })
  }
}

try {
  const plan = parseCapture(process.argv.slice(2))
  if (plan.message) console.log(plan.message)
  else await withInterrupts((signal) => capture(plan, signal))
} catch (error) {
  console.error(`Demo capture failed. ${error.message}`)
  process.exitCode = 1
}
