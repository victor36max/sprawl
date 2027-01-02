import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { VirtualTerminal } from '@/tui'
import { checkFrame, loadDemo, parseDemoArgs, show, transcript } from './demo-run'
import { scenarios } from './demo/catalog'

const grid = { columns: 128, rows: 42 }

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

it('defaults to the published checkout transcript and rejects invalid selections', async () => {
  const { scenario } = parseDemoArgs(['--transcript'])
  const last = (await loadDemo(scenario)).at(-1)
  assert(last)
  expect(transcript(scenario, last.state)).toBe(
    readFileSync(new URL('../site/assets/agent-tree.txt', import.meta.url), 'utf8').replaceAll(
      '\r\n',
      '\n',
    ),
  )
  expect(() => parseDemoArgs(['--scenario', 'missing'])).toThrow('Unknown scenario')
  expect(() => parseDemoArgs(['--scenario', 'latency', '--frame', 'crash'])).toThrow(
    'Unknown frame',
  )
  expect(() => parseDemoArgs(['--frame', 'crash', '--play'])).toThrow('--play')
  expect(() => parseDemoArgs(['--transcript', '--play'])).toThrow('--play')
})

it('seeks to the failed replay without leaking the later solution', async () => {
  const options = parseDemoArgs(['--scenario', 'checkout', '--frame', 'crash', '--transcript'])
  const crash = (await loadDemo(options.scenario, options.frame)).at(-1)
  assert(crash)
  const text = transcript(options.scenario, crash.state)
  expect(text).toContain('EU replayed job 7, saw unpaid and charged again.')
  expect(text).not.toContain('pay_42')
  expect(crash.state.findings).toHaveLength(4)
  expect(crash.state.agents).toHaveLength(13)
})

it.each(scenarios)(
  'plays every $id frame in full at capture size, then restores the terminal',
  async (scenario) => {
    const frames = await loadDemo(scenario)
    const terminal = new VirtualTerminal(grid)
    vi.useFakeTimers()
    const app = show(frames, terminal, true)
    try {
      const ids = new Set<string>()
      let seconds = 0
      for (const [index, frame] of scenario.frames.entries()) {
        const label = `${scenario.id}/${frame.id}`
        expect(ids.has(frame.id), label).toBe(false)
        ids.add(frame.id)
        for (const event of frame.events) {
          expect(event.at, label).toBeGreaterThanOrEqual(seconds)
          seconds = event.at
        }
        expect(frame.elapsedSeconds, label).toBeGreaterThanOrEqual(seconds)
        seconds = frame.elapsedSeconds
        expect(frame.durationMs, label).toBeGreaterThan(0)
        const snapshot = frames[index]
        assert(snapshot)
        const { state } = snapshot
        expect(app.getState(), label).toBe(state)
        expect(state.activeSlots, label).toBeLessThanOrEqual(state.maxConcurrent)
        app.tui.renderNow()
        expect(() => checkFrame(app), label).not.toThrow()
        const still = show([snapshot], new VirtualTerminal(grid), false)
        try {
          expect(still.tui.getScreenLines(), label).toEqual(app.tui.getScreenLines())
        } finally {
          still.stop(false)
        }
        vi.advanceTimersByTime(frame.durationMs - 1)
        expect(app.getState(), label).toBe(state)
        expect(terminal.isStarted, label).toBe(true)
        vi.advanceTimersByTime(1)
      }
      expect(terminal.isStarted).toBe(false)
      expect(terminal.cursorVisible).toBe(true)
    } finally {
      app.stop(false)
    }
  },
)

it('cancels playback on quit', async () => {
  const frames = await loadDemo(parseDemoArgs(['--scenario', 'latency']).scenario)
  vi.useFakeTimers()
  const terminal = new VirtualTerminal(grid)
  const app = show(frames, terminal, true)
  const first = app.getState()
  terminal.sendInput('q')
  vi.advanceTimersByTime(60000)
  expect(terminal.isStarted).toBe(false)
  expect(app.getState()).toBe(first)
})

it('removes the temporary store and signals readiness only for a complete frame', async () => {
  const dir = mkdtempSync(join(import.meta.dirname, '../node_modules/.demo-test-'))
  try {
    vi.stubEnv('SPRAWL_DEMO_TMPDIR', dir)
    const ready = join(dir, 'ready')
    const frames = await loadDemo(parseDemoArgs([]).scenario)
    const narrow = new VirtualTerminal({ columns: 70, rows: 42 })
    expect(() => show(frames, narrow, false, ready)).toThrow('Missing or clipped')
    expect(narrow.isStarted).toBe(false)
    expect(readdirSync(dir)).toEqual([])
    const terminal = new VirtualTerminal(grid)
    show(frames, terminal, false, ready)
    terminal.sendInput('\x03')
    expect(terminal.isStarted).toBe(false)
    expect(readdirSync(dir)).toEqual(['ready'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
