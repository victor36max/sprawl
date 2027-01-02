import { copyFileSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { parseArgs } from 'node:util'
import { scenarios } from './catalog'
import {
  DEFAULT_REPLAY_DURATION_SECONDS,
  DEFAULT_REPLAY_MAX_FRAMES,
  DEFAULT_REPLAY_THEME,
  isReplayTabOption,
  isReplayThemeOption,
  REPLAY_TAB_OPTIONS,
  REPLAY_THEME_OPTIONS,
  type ReplayTabOption,
  type ReplayThemeOption,
} from './from-run'

const help = `Capture a simulated or historical Run in the Sprawl TUI. No agents are invoked.

bun run demo [--scenario NAME] [--format png|mp4|both] [--frame ID] [--out DIR]
bun run demo --from-run <run-id|path> [--format png|mp4|both] [--duration 30] [--max-frames 40]
             [--tab chat|findings|dead-ends|result] [--theme dark|light] [--redact]
             [--show-finished] [--out DIR]
bun run demo --list

  --scenario NAME      Choose a scripted scenario (default checkout).
  --from-run TARGET    Replay a historical run by run ID, run directory, or state.db path.
                       Mutually exclusive with --scenario. Source files are never mutated.
  --format FORMAT      Write PNG and transcript (default), a silent MP4, or both.
  --frame ID           Pick the still and transcript (default final frame).
                       The video always covers the entire Run.
  --duration SECONDS   Target timelapse length for --from-run (default 30).
  --max-frames N       Maximum keyframes for --from-run (default 40).
  --tab TAB            Override camera tab: chat, findings, dead-ends, or result.
  --theme THEME        TUI appearance: dark (default) or light.
  --redact             Apply stricter repo/project path redaction (home paths always -> ~).
  --show-finished      Keep finished branches expanded during --from-run active frames.
  --out DIR            Write <name>.png, .txt and/or .mp4 under DIR (default dist/demo).
  --list               Show scripted scenarios, frame IDs and durations.
  --help               Show these options.

Install the optional packages with bun run demo:setup. Capture needs Chrome on macOS or Linux.
Video also needs ffmpeg with libx264 and ffprobe. See tools/capture-demo.md.`

export interface FromRunCaptureConfig {
  readonly input: string
  readonly durationSeconds: number
  readonly maxFrames: number
  readonly tab?: ReplayTabOption
  readonly theme: ReplayThemeOption
  readonly redact: boolean
  readonly showFinished: boolean
  readonly frameId?: string
}

export interface MergedVideoFrame<T> {
  readonly frame: T
  readonly durationMs: number
}

export function mergeAdjacentRenderedFrames<T>(
  entries: readonly { readonly frame: T; readonly text: string; readonly durationMs: number }[],
): MergedVideoFrame<T>[] {
  const merged: MergedVideoFrame<T>[] = []
  let previousText: string | undefined
  for (const entry of entries) {
    if (entry.text === previousText && merged.length > 0) {
      const last = merged[merged.length - 1]
      if (last) {
        merged[merged.length - 1] = {
          frame: last.frame,
          durationMs: last.durationMs + entry.durationMs,
        }
      }
      continue
    }
    previousText = entry.text
    merged.push({ frame: entry.frame, durationMs: entry.durationMs })
  }
  return merged
}

function listScenarios() {
  return scenarios
    .map(({ id, title, frames }) => {
      const duration = frames.reduce((ms, frame) => ms + frame.durationMs, 0)
      return `${id}   ${title} (${duration / 1000}s)\n  ${frames.map((f) => f.id).join(' → ')}`
    })
    .join('\n')
}

function parsePositiveNumber(raw: string, flag: string): number {
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Expected a positive number for ${flag}`)
  }
  return value
}

function parsePositiveInteger(raw: string, flag: string): number {
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Expected a positive integer for ${flag}`)
  }
  return value
}

function parseReplayTab(raw: string): ReplayTabOption {
  if (isReplayTabOption(raw)) {
    return raw
  }
  throw new Error(`Expected --tab ${REPLAY_TAB_OPTIONS.join(', ')}`)
}

function parseReplayTheme(raw: string): ReplayThemeOption {
  if (isReplayThemeOption(raw)) {
    return raw
  }
  throw new Error(`Expected --theme ${REPLAY_THEME_OPTIONS.join(' or ')}`)
}

export function parseCapture(args: string[]) {
  // Only the original zero-argument script invocation may update the site.
  // The package script always passes --demo, even without additional flags.
  const site = args.length === 0
  const flags = args[0] === '--demo' ? args.slice(1) : args
  if (flags.length === 1) {
    if (flags[0] === '--help' || flags[0] === '-h') return { message: help }
    if (flags[0] === '--list') return { message: listScenarios() }
    if (flags[0] === '--launcher') return { launcher: true as const }
  }

  const { values, tokens } = parseArgs({
    args: flags,
    options: {
      scenario: { type: 'string' },
      'from-run': { type: 'string' },
      frame: { type: 'string' },
      format: { type: 'string' },
      out: { type: 'string' },
      duration: { type: 'string' },
      'max-frames': { type: 'string' },
      tab: { type: 'string' },
      theme: { type: 'string' },
      redact: { type: 'boolean' },
      'show-finished': { type: 'boolean' },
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

  const format = values.format ?? 'png'
  const out = values.out ?? 'dist/demo'
  if (!out.trim()) throw new Error('Expected a directory for --out')
  if (!['png', 'mp4', 'both'].includes(format))
    throw new Error('Expected --format png, mp4 or both')
  if (format === 'mp4' && values.frame !== undefined)
    throw new Error('--frame selects a still. Use --format png or --format both.')

  const theme = values.theme !== undefined ? parseReplayTheme(values.theme) : DEFAULT_REPLAY_THEME

  if (values['from-run'] !== undefined) {
    if (values.scenario !== undefined) {
      throw new Error('--from-run cannot be combined with --scenario')
    }
    const input = values['from-run'].trim()
    if (!input) {
      throw new Error('Expected a run ID, directory, or state.db path for --from-run')
    }
    const durationSeconds =
      values.duration !== undefined
        ? parsePositiveNumber(values.duration, '--duration')
        : DEFAULT_REPLAY_DURATION_SECONDS
    const maxFrames =
      values['max-frames'] !== undefined
        ? parsePositiveInteger(values['max-frames'], '--max-frames')
        : DEFAULT_REPLAY_MAX_FRAMES
    const tab = values.tab !== undefined ? parseReplayTab(values.tab) : undefined

    const fromRun: FromRunCaptureConfig = {
      input,
      durationSeconds,
      maxFrames,
      ...(tab !== undefined ? { tab } : {}),
      theme,
      redact: values.redact === true,
      showFinished: values['show-finished'] === true,
      ...(values.frame !== undefined ? { frameId: values.frame } : {}),
    }

    return {
      site: false,
      out,
      still: format !== 'mp4',
      video: format !== 'png',
      theme,
      fromRun,
    }
  }

  if (
    values.duration !== undefined ||
    values['max-frames'] !== undefined ||
    values.tab !== undefined ||
    values.redact === true ||
    values['show-finished'] === true
  ) {
    throw new Error(
      '--duration, --max-frames, --tab, --redact, and --show-finished require --from-run',
    )
  }

  const name = values.scenario ?? 'checkout'
  const scenario = scenarios.find((s) => s.id === name)
  if (!scenario) throw new Error(`Unknown scenario "${name}". See --list.`)
  const id = values.frame ?? scenario.frames.at(-1)?.id
  const selected = scenario.frames.find((f) => f.id === id)
  if (!selected) throw new Error(`Unknown frame "${id}" in ${name}. See --list.`)
  return { site, out, scenario, selected, still: format !== 'mp4', video: format !== 'png', theme }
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
