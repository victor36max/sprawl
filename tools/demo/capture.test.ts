import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { mergeAdjacentRenderedFrames, parseCapture, publish } from './capture'
import { scenarios } from './catalog'

it('keeps the site opt-in and the launcher independent of scenario selection', () => {
  expect(parseCapture([])).toMatchObject({ site: true, scenario: { id: 'checkout' } })
  expect(parseCapture(['--launcher'])).toEqual({ launcher: true })
  expect(parseCapture(['--demo'])).toMatchObject({
    site: false,
    out: 'dist/demo',
    still: true,
    video: false,
    scenario: { id: 'checkout' },
    selected: { id: 'verify' },
  })
})

it('lists every available frame and gives usage without needing optional packages', () => {
  const { message } = parseCapture(['--demo', '--list'])
  for (const scenario of scenarios) {
    expect(message).toContain(scenario.id)
    for (const frame of scenario.frames) expect(message).toContain(frame.id)
  }
  const help = parseCapture(['--demo', '--help']).message
  expect(help).toContain('--format png|mp4|both')
  expect(help).toContain('--from-run')
  expect(help).toContain('--redact')
})

it('selects an earlier still alongside the full video and allows a video alone', () => {
  const plan = parseCapture([
    '--scenario',
    'latency',
    '--format',
    'both',
    '--frame',
    'trace',
    '--out',
    'my demo',
  ])
  expect(plan).toMatchObject({
    site: false,
    still: true,
    video: true,
    out: 'my demo',
    selected: { id: 'trace' },
  })
  expect(plan.scenario?.frames.at(-1)?.id).toBe('verify')
  expect(parseCapture(['--format=mp4'])).toMatchObject({ still: false, video: true })
})

it('parses --from-run options with defaults and explicit overrides', () => {
  const defaults = parseCapture(['--demo', '--from-run', 'my-run-123'])
  expect(defaults).toMatchObject({
    site: false,
    out: 'dist/demo',
    still: true,
    video: false,
    theme: 'dark',
    fromRun: {
      input: 'my-run-123',
      durationSeconds: 30,
      maxFrames: 40,
      theme: 'dark',
      redact: false,
      showFinished: false,
    },
  })

  const custom = parseCapture([
    '--demo',
    '--from-run',
    '/tmp/run/state.db',
    '--format',
    'both',
    '--duration',
    '45',
    '--max-frames',
    '25',
    '--tab',
    'dead-ends',
    '--theme',
    'light',
    '--redact',
    '--show-finished',
    '--out',
    'dist/replays',
  ])
  expect(custom).toMatchObject({
    site: false,
    out: 'dist/replays',
    still: true,
    video: true,
    theme: 'light',
    fromRun: {
      input: '/tmp/run/state.db',
      durationSeconds: 45,
      maxFrames: 25,
      tab: 'dead-ends',
      theme: 'light',
      redact: true,
      showFinished: true,
    },
  })
})

it('merges adjacent identical rendered frames while summing their durationMs', () => {
  const merged = mergeAdjacentRenderedFrames([
    { frame: 'png-0', text: 'screen-A', durationMs: 400 },
    { frame: 'png-1', text: 'screen-A', durationMs: 350 },
    { frame: 'png-2', text: 'screen-B', durationMs: 1200 },
    { frame: 'png-3', text: 'screen-A', durationMs: 500 },
    { frame: 'png-4', text: 'screen-A', durationMs: 3500 },
  ])
  expect(merged).toEqual([
    { frame: 'png-0', durationMs: 750 },
    { frame: 'png-2', durationMs: 1200 },
    { frame: 'png-3', durationMs: 4000 },
  ])
})

it.each([
  '--scenario unknown',
  '--scenario latency --frame crash',
  '--format gif',
  '--format mp4 --frame verify',
  '--format both --format png',
  '--launcher --format png',
  '--list --scenario checkout',
  '--from-run run-1 --scenario checkout',
  '--from-run run-1 --format mp4 --frame 01-opening',
  '--from-run ',
  '--from-run run-1 --duration 0',
  '--from-run run-1 --duration -5',
  '--from-run run-1 --max-frames 0',
  '--from-run run-1 --max-frames 2.5',
  '--from-run run-1 --tab stream',
  '--from-run run-1 --theme sepia',
  '--duration 15',
  '--max-frames 10',
  '--redact',
  '--show-finished',
  '--frame',
  '--out=',
  '--out --format',
  '--other',
  'checkout',
])('rejects invalid options before capture: %s', (flags) => {
  expect(() => parseCapture(flags.split(' '))).toThrow()
})

it('leaves earlier captures intact if a later destination is blocked and can then retry', () => {
  const dir = mkdtempSync('node_modules/.publish-')
  try {
    const png = join(dir, 'demo.png')
    const txt = join(dir, 'demo.txt')
    const mp4 = join(dir, 'demo.mp4')
    const files = new Map([
      [png, 'new'],
      [txt, 'transcript'],
      [mp4, 'video'],
    ])
    writeFileSync(png, 'original')
    mkdirSync(mp4)
    expect(() => publish(files)).toThrow(/Refusing/)
    expect(readFileSync(png, 'utf8')).toBe('original')
    expect(readdirSync(dir).toSorted()).toEqual(['demo.mp4', 'demo.png'])
    rmSync(mp4, { recursive: true })
    publish(files)
    for (const [path, data] of files) expect(readFileSync(path, 'utf8')).toBe(data)
    expect(readdirSync(dir)).toHaveLength(files.size)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
