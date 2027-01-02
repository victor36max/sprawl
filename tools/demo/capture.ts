import { copyFileSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { parseArgs } from 'node:util'
import { scenarios } from './catalog'

const help = `Capture a simulated Run in the Sprawl TUI. No agents are invoked.

bun run demo [--scenario NAME] [--format png|mp4|both] [--frame ID] [--out DIR]
bun run demo --list

  --scenario NAME  Choose a scenario (default checkout).
  --format FORMAT  Write PNG and transcript (default), a silent MP4, or both.
  --frame ID       Pick the still and transcript (default final frame).
                   The video always covers the entire scenario.
  --out DIR        Write <scenario>.png, .txt and/or .mp4 under DIR (default dist/demo).
  --list           Show scenarios, frame IDs and durations.
  --help           Show these options.

Install the optional packages with bun run demo:setup. Capture needs Chrome on macOS or Linux.
Video also needs ffmpeg with libx264 and ffprobe. See tools/capture-demo.md.`

function listScenarios() {
  return scenarios
    .map(({ id, title, frames }) => {
      const duration = frames.reduce((ms, frame) => ms + frame.durationMs, 0)
      return `${id}   ${title} (${duration / 1000}s)\n  ${frames.map((f) => f.id).join(' → ')}`
    })
    .join('\n')
}

export function parseCapture(args: string[]) {
  // Only the original zero-argument script invocation may update the site.
  // The package script always passes --demo, even without additional flags.
  const site = args.length === 0
  const flags = args[0] === '--demo' ? args.slice(1) : args
  if (flags.length === 1) {
    if (flags[0] === '--help' || flags[0] === '-h') return { message: help }
    if (flags[0] === '--list') return { message: listScenarios() }
    if (flags[0] === '--launcher') return { launcher: true }
  }

  const { values, tokens } = parseArgs({
    args: flags,
    options: {
      scenario: { type: 'string' },
      frame: { type: 'string' },
      format: { type: 'string' },
      out: { type: 'string' },
    },
    tokens: true,
  })
  const seen = new Set<string>()
  for (const token of tokens) {
    if (token.kind === 'option') {
      if (seen.has(token.name)) throw new Error(`Duplicate option --${token.name}`)
      seen.add(token.name)
    }
  }

  const { scenario: name = 'checkout', format = 'png', out = 'dist/demo' } = values
  if (!out.trim()) throw new Error('Expected a directory for --out')
  if (!['png', 'mp4', 'both'].includes(format))
    throw new Error('Expected --format png, mp4 or both')
  if (format === 'mp4' && values.frame !== undefined)
    throw new Error('--frame selects a still. Use --format png or --format both.')
  const scenario = scenarios.find((s) => s.id === name)
  if (!scenario) throw new Error(`Unknown scenario "${name}". See --list.`)
  const id = values.frame ?? scenario.frames.at(-1)?.id
  const selected = scenario.frames.find((f) => f.id === id)
  if (!selected) throw new Error(`Unknown frame "${id}" in ${name}. See --list.`)
  return { site, out, scenario, selected, still: format !== 'mp4', video: format !== 'png' }
}

// Stage beside each destination so renames stay on one filesystem, even
// when --out is a mounted volume. Keep any originals until every rename succeeds.
export function publish(files: ReadonlyMap<string, Buffer | string>) {
  const prepared: { path: string; temp: string; backup?: string }[] = []
  let committed = 0
  try {
    for (const [path, data] of files) {
      mkdirSync(dirname(path), { recursive: true })
      const original = lstatSync(path, { throwIfNoEntry: false })
      if (original && !original.isFile()) throw new Error(`Refusing to replace ${path}`)
      const temp = `${path}.${crypto.randomUUID()}.tmp`
      const entry = original ? { path, temp, backup: temp + '.bak' } : { path, temp }
      prepared.push(entry)
      writeFileSync(temp, data, { flag: 'wx' })
      if (entry.backup) copyFileSync(path, entry.backup)
    }
    for (const { path, temp } of prepared) {
      renameSync(temp, path)
      committed++
    }
  } catch (error) {
    for (const { path, backup } of prepared.slice(0, committed).toReversed()) {
      if (backup) renameSync(backup, path)
      else rmSync(path)
    }
    throw error
  } finally {
    for (const { temp, backup } of prepared) {
      rmSync(temp, { force: true })
      if (backup) rmSync(backup, { force: true })
    }
  }
}
