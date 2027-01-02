// bun run demo --help. A bare bun tools/capture-demo.mjs still updates the site.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { VirtualTerminal } from '../src/tui/index.ts'
import { createDemoPlayer } from './demo-run.ts'
import { createVideoTimeline, parseCapture, publish } from './demo/capture.ts'
import { formatHistoricalTranscript, loadHistoricalRunReplay } from './demo/from-run.ts'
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

  let replay
  let replaySelected
  if (plan.fromRun) {
    replay = loadHistoricalRunReplay({
      fromRun: plan.fromRun.input,
      durationSeconds: plan.fromRun.durationSeconds,
      maxFrames: plan.fromRun.maxFrames,
      ...(plan.fromRun.tab !== undefined ? { tab: plan.fromRun.tab } : {}),
      redact: plan.fromRun.redact,
    })
    const targetId = plan.fromRun.frameId ?? replay.frames.at(-1)?.id
    replaySelected = replay.frames.find((frame) => frame.id === targetId)
    if (!replaySelected) {
      throw new Error(
        `Unknown frame "${targetId}" in run ${replay.source.runId}. Available: ${replay.frames.map((f) => f.id).join(', ')}`,
      )
    }
  }

  // Keep scratch files private to this invocation. Do not touch the requested
  // destinations until the renderer, encoder and probe have all succeeded.
  const files = new Map()
  let home
  let videoDurations = []
  let videoName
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

      if (plan.fromRun && replay && replaySelected) {
        const { still, video, out } = plan
        const { theme, showFinished } = plan.fromRun
        videoName = replay.source.sanitizedRunId
        const frames = video ? replay.frames : [replaySelected]
        const firstFrame = frames[0]
        if (!firstFrame) throw new Error(`No frames to capture for ${replay.source.runId}`)

        const terminal = new VirtualTerminal({ columns: 128, rows: 42 })
        const { app, update } = createDemoPlayer(firstFrame, terminal, {
          historical: true,
          theme,
          showFinished,
          truecolor: true,
        })
        const session = await render.createSession(theme)
        const timeline = createVideoTimeline()
        let lastPng
        try {
          app.start()
          for (const [i, frame] of frames.entries()) {
            signal.throwIfAborted()
            if (i > 0) update(frame)
            app.tui.renderNow()
            const delta = terminal.getCombinedOutput()
            terminal.clearWrites()
            const changed = timeline.append(app.tui.getScreenLines().join('\n'), frame.durationMs)
            if (changed || delta.length > 0) {
              const { png } = await session.write(Buffer.from(delta), {
                captureScreenshot: changed,
              })
              if (png) {
                lastPng = png
                if (video) writeFileSync(join(home, `${timeline.durations.length - 1}.png`), png)
              }
            }
            if (still && frame === replaySelected) {
              const base = join(out, videoName)
              files.set(base + '.png', lastPng)
              files.set(base + '.txt', formatHistoricalTranscript(replay, frame.state))
            }
            if (i === 0 || i === frames.length - 1 || (i + 1) % 60 === 0) {
              console.log(
                `${videoName}  frame ${i + 1}/${frames.length} (${frame.id}, ${timeline.durations.length} rendered)`,
              )
            }
          }
        } finally {
          app.stop(false)
          await session.dispose()
        }
        videoDurations = timeline.durations
        return
      }

      const { scenario, selected, site, still, video, out, theme = 'dark' } = plan
      videoName = scenario.id
      const frames = video ? scenario.frames : [selected]
      let previous
      for (const [i, frame] of frames.entries()) {
        const args = [
          '--scenario',
          scenario.id,
          '--frame',
          frame.id,
          ...(theme !== 'dark' ? ['--theme', theme] : []),
        ]
        const bytes = await capturePty(args, home, signal, { theme })
        const { png, text } = await render(bytes, theme)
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
          files.set(base + '.txt', await transcript(args, home, signal, { theme }))
          if (site) {
            files.set(join(review, 'agent-tree.ansi'), bytes)
            files.set(join(review, 'agent-tree.txt'), text)
          }
        }
      }
      if (video) {
        videoDurations = scenario.frames.map((f) => f.durationMs)
      }
    })

    if (plan.video) {
      await encodeVideo(home, videoDurations, run)
      files.set(join(plan.out, videoName + '.mp4'), readFileSync(join(home, 'video.mp4')))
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
