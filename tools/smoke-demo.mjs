// Opt-in. Use the public command, then inspect its files independently of the renderer.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { scenarios } from './demo/catalog.ts'
import { runCommand, withInterrupts } from './demo/process.mjs'

if (process.platform === 'win32') throw new Error('Demo capture requires macOS or Linux')
const root = join(import.meta.dirname, '..')
const { frames } = scenarios.find((scenario) => scenario.id === 'checkout')

async function probe(file, signal) {
  const json = await runCommand(['ffprobe', '-v', 'error', '-show_streams', '-of', 'json', file], {
    signal,
  })
  const { streams } = JSON.parse(json)
  assert.equal(streams.length, 1, `Expected one silent image or video stream in ${file}`)
  return streams[0]
}

// Normalize host-dependent font metrics to 5×11 grayscale pixels per terminal cell.
const width = 128 * 5
const height = 42 * 11
const motionThreshold = 0.0005

async function screen(file, seconds, label, signal) {
  const raw = file + '.gray'
  const input = ['ffmpeg', '-v', 'error', '-xerror', '-ss', String(seconds), '-i', file]
  const scale = ['-frames:v', '1', '-vf', `scale=${width}:${height}:flags=area`]
  const output = ['-pix_fmt', 'gray', '-f', 'rawvideo', '-y', raw]
  await runCommand([...input, ...scale, ...output], { signal })
  const pixels = readFileSync(raw)
  assert.equal(pixels.length, width * height, `Missing frame at ${label}`)

  // Text needs both highlights and a dark background. Check opposite corners
  // separately to catch a capture that repeated the upper left quadrant.
  function check(region, col, row, cols, rows) {
    let light = 0
    let dark = 0
    for (let y = row * 11; y < (row + rows) * 11; y++) {
      for (let x = col * 5; x < (col + cols) * 5; x++) {
        const value = pixels[y * width + x]
        if (value >= 96) light++
        if (value < 64) dark++
      }
    }
    const area = cols * rows * 5 * 11
    assert(light >= area * 0.01 && dark >= area * 0.5, `${label} has a blank or clipped ${region}`)
  }
  check('logo', 0, 0, 9, 3)
  check('Agent Tree', 0, 5, 46, 6)
  check('finding', 49, 8, 76, 3)
  check('action rail', 0, 41, 46, 1)
  check('Pause action', 118, 41, 10, 1)
  if (label === 'PNG') check('last finding', 49, 31, 76, 6)
  return pixels.subarray(5 * 11 * width, 38 * 11 * width)
}

function changed(a, b) {
  // Ignore compression noise and the clock outside the panes.
  let count = 0
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 48) count++
  return count / a.length
}

async function verify(dir, signal) {
  await runCommand(
    [process.execPath, 'run', 'demo', '--scenario', 'checkout', '--format', 'both', '--out', dir],
    // The capture needs time to close its own PTYs and browser on cancellation.
    { cwd: root, signal, graceMs: 2000 },
  )
  const base = join(dir, 'checkout')
  assert.equal(
    readFileSync(base + '.txt', 'utf8'),
    readFileSync(join(root, 'site/assets/agent-tree.txt'), 'utf8'),
  )
  const png = await probe(base + '.png', signal)
  const video = await probe(base + '.mp4', signal)
  assert.equal(png.codec_name, 'png')
  assert(png.width >= 128 * 16 && png.height >= 42 * 36, 'Expected a full 128×42 screen at 2×')
  assert.equal(video.width, png.width)
  assert.equal(video.height, png.height)
  assert.equal(video.codec_name, 'h264')
  assert.equal(video.pix_fmt, 'yuv420p')
  assert.equal(video.avg_frame_rate, '20/1')

  const still = await screen(base + '.png', 0, 'PNG', signal)
  let previous
  let elapsed = 0
  for (const frame of frames) {
    const midpoint = (elapsed + frame.durationMs / 2) / 1000
    const current = await screen(base + '.mp4', midpoint, frame.id, signal)
    if (previous)
      assert(changed(previous, current) > motionThreshold, `Frozen video at ${frame.id}`)
    previous = current
    elapsed += frame.durationMs
  }
  assert.equal(Number(video.nb_frames), Math.round(elapsed / 50))
  assert(Math.abs(Number(video.duration) - elapsed / 1000) < 0.05, 'Unexpected MP4 duration')
  assert(changed(still, previous) < motionThreshold, 'The MP4 did not end on the captured PNG')
  console.log(
    `Demo passed at ${png.width}×${png.height}, ${frames.length} screens in ${elapsed / 1000}s and a matching transcript.`,
  )
}

const dir = mkdtempSync(join(root, 'node_modules/.demo-smoke-'))
try {
  await withInterrupts((signal) => verify(dir, signal))
} catch (error) {
  console.error(`Demo smoke failed. ${error.message}`)
  process.exitCode = 1
} finally {
  rmSync(dir, { recursive: true, force: true })
}
