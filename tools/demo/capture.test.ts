import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parseCapture, publish } from './capture'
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
  expect(parseCapture(['--demo', '--help']).message).toContain('--format png|mp4|both')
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

it.each([
  '--scenario unknown',
  '--scenario latency --frame crash',
  '--format gif',
  '--format mp4 --frame verify',
  '--format both --format png',
  '--launcher --format png',
  '--list --scenario checkout',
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
