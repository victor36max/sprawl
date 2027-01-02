import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Stay below the PNG demuxer's 25 fps so each output boundary can be represented.
const fps = 20
const frameMs = 1000 / fps

export async function encodeVideo(
  dir: string,
  durationsMs: readonly number[],
  run: (cmd: string[]) => Promise<string>,
): Promise<void> {
  if (!durationsMs.length) throw new Error('The video needs at least one beat')
  const list = join(dir, 'timeline.ffconcat')
  const output = join(dir, 'video.mp4')
  const lines = ['ffconcat version 1.0']
  let elapsed = 0
  let frames = 0
  let width = 0
  let height = 0

  for (const [index, ms] of durationsMs.entries()) {
    // Round boundaries, so fractional frames don't accumulate across beats.
    elapsed += ms
    const end = Math.round(elapsed / frameMs)
    if (!Number.isSafeInteger(elapsed) || end <= frames)
      throw new Error(`Invalid video duration for beat ${index} (${ms} ms)`)
    const file = `${index}.png`
    const png = readFileSync(join(dir, file))
    if (png.length < 24 || png.toString('latin1', 0, 8) !== '\x89PNG\r\n\x1a\n')
      throw new Error(`Invalid PNG in ${file}`)
    const w = png.readUInt32BE(16)
    const h = png.readUInt32BE(20)
    if (index === 0) {
      width = w
      height = h
    }
    if (!w || !h || w % 2 || h % 2 || w !== width || h !== height)
      throw new Error(`Video PNGs must have matching even dimensions. Got ${w}×${h} in ${file}`)
    lines.push(`file ${file}`, `duration ${(end - frames) * frameMs}ms`)
    frames = end
  }
  // The fps filter needs a following timestamp to hold the last PNG for its full beat.
  lines.push(`file ${durationsMs.length - 1}.png`, '')
  writeFileSync(list, lines.join('\n'))

  const input = ['ffmpeg', '-v', 'error', '-nostdin', '-xerror', '-y', '-i', list]
  const filter = [
    '-vf',
    `scale=out_color_matrix=bt709,format=yuv420p,fps=${fps}`,
    '-colorspace',
    'bt709',
  ]
  const codec = ['-c:v', 'libx264', '-preset', 'veryfast', '-threads', '4', '-crf', '14']
  const mp4 = ['-frames:v', String(frames), '-an', '-movflags', '+faststart', output]
  await run([...input, ...filter, ...codec, ...mp4])

  const fields =
    'stream=codec_type,codec_name,width,height,pix_fmt,avg_frame_rate,start_time,duration,nb_read_frames:format=duration,size'
  const probe = ['ffprobe', '-v', 'error', '-count_frames', '-show_entries', fields]
  const report = await run([...probe, '-of', 'json', output])
  const { streams, format } = JSON.parse(report)
  const stream = streams?.[0]
  const seconds = frames / fps
  if (
    !Array.isArray(streams) ||
    streams.length !== 1 ||
    stream?.codec_type !== 'video' ||
    stream.codec_name !== 'h264' ||
    stream.pix_fmt !== 'yuv420p' ||
    stream.width !== width ||
    stream.height !== height ||
    stream.avg_frame_rate !== `${fps}/1` ||
    Number(stream.start_time) !== 0 ||
    Number(stream.duration) !== seconds ||
    Number(stream.nb_read_frames) !== frames ||
    Number(format?.duration) !== seconds ||
    !(Number(format.size) > 0)
  ) {
    throw new Error(
      `ffprobe expected ${width}×${height} H.264, ${frames} frames at ${fps} fps. Got ${report}`,
    )
  }
}
