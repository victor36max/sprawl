import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { encodeVideo } from './video'

// Two 4×2 PNGs and the corresponding ffprobe output from FFmpeg 8.1.2.
const red =
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAIAAADwyuo0AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP8w4AALEhsBgAZBAECEOg4BgAAAABJRU5ErkJggg=='
const green =
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAIAAADwyuo0AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEUlEQVR4nGNkqGeAAxYGJAAADFAAhTguD/QAAAAASUVORK5CYII='
const beats = [2250, 125, 125]
const stream = {
  codec_name: 'h264',
  codec_type: 'video',
  width: 4,
  height: 2,
  pix_fmt: 'yuv420p',
  avg_frame_rate: '20/1',
  start_time: '0.000000',
  duration: '2.500000',
  nb_read_frames: '50',
}
const format = { duration: '2.500000', size: '2838' }

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sprawl video's "))
  for (const [index, png] of [red, green, red].entries())
    writeFileSync(join(dir, `${index}.png`), png, 'base64')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('rounds cumulative boundaries and holds the last PNG without adding a frame', async () => {
  const run = vi
    .fn<(cmd: string[]) => Promise<string>>()
    .mockResolvedValueOnce('')
    .mockResolvedValueOnce(JSON.stringify({ streams: [stream], format }))
  await encodeVideo(dir, beats, run)
  const list = join(dir, 'timeline.ffconcat')
  const output = join(dir, 'video.mp4')
  expect(readFileSync(list, 'utf8')).toBe(
    'ffconcat version 1.0\nfile 0.png\nduration 2250ms\nfile 1.png\nduration 150ms\nfile 2.png\nduration 100ms\nfile 2.png\n',
  )
  expect(run.mock.calls.map(([cmd]) => [cmd[0], cmd.at(-1)])).toEqual([
    ['ffmpeg', output],
    ['ffprobe', output],
  ])
  expect(run.mock.calls[0]?.[0]).toEqual(
    expect.arrayContaining([list, 'libx264', '-an', '+faststart', '-frames:v', '50']),
  )
  expect(run.mock.calls[1]?.[0]).toContain('-count_frames')
})

it.each([
  { streams: [] },
  { streams: [stream, { codec_type: 'audio' }] },
  { streams: [{ ...stream, codec_name: 'hevc' }] },
  { streams: [{ ...stream, pix_fmt: 'yuv444p' }] },
  { streams: [{ ...stream, width: 8 }] },
  { streams: [{ ...stream, avg_frame_rate: '25/1' }] },
  { streams: [{ ...stream, start_time: '0.050000' }] },
  { streams: [{ ...stream, duration: '2.450000' }] },
  { streams: [{ ...stream, nb_read_frames: '49' }] },
  { format: { ...format, duration: '2.550000' } },
  { format: { ...format, size: '0' } },
])('rejects an invalid ffprobe report %j', async (invalid) => {
  const report = JSON.stringify({ streams: [stream], format, ...invalid })
  await expect(encodeVideo(dir, beats, async () => report)).rejects.toThrow(/ffprobe/)
})

it('rejects empty or unrepresentable beats and mismatched PNGs before encoding', async () => {
  const run = vi.fn<() => Promise<string>>()
  for (const times of [[], [0], [Number.NaN], [50, 1]])
    await expect(encodeVideo(dir, times, run)).rejects.toThrow(/beat/)
  const png = Buffer.from(green, 'base64')
  png.writeUInt32BE(8, 16)
  writeFileSync(join(dir, '1.png'), png)
  await expect(encodeVideo(dir, beats, run)).rejects.toThrow(/dimensions/)
  expect(run).not.toHaveBeenCalled()
})

it('passes through encoder errors without probing partial output', async () => {
  const run = vi.fn().mockRejectedValue(new Error('encoding failed'))
  await expect(encodeVideo(dir, beats, run)).rejects.toThrow('encoding failed')
  expect(run).toHaveBeenCalledOnce()
})
