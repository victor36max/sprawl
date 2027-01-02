import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { afterEach, expect, it, vi } from 'vitest'
import { createRunDirectory, SprawlStore } from '@/store'
import { VirtualTerminal } from '@/tui'
import {
  checkFrame,
  checkHistoricalFrame,
  loadDemo,
  parseDemoArgs,
  show,
  transcript,
} from './demo-run'
import { scenarios } from './demo/catalog'
import { formatHistoricalTranscript, loadHistoricalRunReplay } from './demo/from-run'

const grid = { columns: 128, rows: 42 }

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

it('defaults to the published checkout transcript and rejects invalid selections', async () => {
  const parsed = parseDemoArgs(['--transcript'])
  assert.equal(parsed.mode, 'scenario')
  const { scenario } = parsed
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
  expect(() => parseDemoArgs(['--from-run', 'r1', '--scenario', 'checkout'])).toThrow(
    '--from-run cannot be combined with --scenario',
  )
  expect(() => parseDemoArgs(['--from-run', 'r1', '--tab', 'unknown'])).toThrow('--tab')
  expect(() => parseDemoArgs(['--from-run', 'r1', '--theme', 'neon'])).toThrow('--theme')
})

it('seeks to the failed replay without leaking the later solution', async () => {
  const options = parseDemoArgs(['--scenario', 'checkout', '--frame', 'crash', '--transcript'])
  assert.equal(options.mode, 'scenario')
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
  const parsed = parseDemoArgs(['--scenario', 'latency'])
  assert.equal(parsed.mode, 'scenario')
  const frames = await loadDemo(parsed.scenario)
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
    const parsed = parseDemoArgs([])
    assert.equal(parsed.mode, 'scenario')
    const frames = await loadDemo(parsed.scenario)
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

it('replays a historical --from-run with calm camera, auto-hidden finished branches, --show-finished, and light theme', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprawl-demo-from-run-'))
  try {
    const runDir = createRunDirectory('hist-tui-1', {
      cwd: dir,
      projectRoot: dir,
      scope: 'project',
    })
    const startMs = Date.parse('2026-11-20T12:00:00.000Z')
    let nowMs = startMs
    using store = SprawlStore.openForRunDir(runDir, { clock: () => new Date(nowMs) })
    const { run } = store.createRun({
      id: 'hist-tui-1',
      mode: 'repo',
      rootPath: '/Users/alice/projects/demo-app',
      prompt: 'Investigate queue stall in /Users/alice/projects/demo-app/src/queue.ts',
      branchFactor: 2,
      maxConcurrent: 4,
      maxAgents: 8,
      maxDepth: 2,
    })
    store.createAgent({
      id: 'a0',
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead investigation',
      angle: 'Lead',
      harness: 'agy',
      profileName: 'agy',
      workspacePath: runDir.worktreePath('a0'),
      status: 'running',
    })
    nowMs = startMs + 10_000
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Check lock contention',
      angle: 'Lock check',
      harness: 'codex',
      profileName: 'codex',
      workspacePath: runDir.worktreePath('a1'),
      specialization: 'explorer',
      status: 'running',
    })
    store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Check retry backoff',
      angle: 'Retry check',
      harness: 'pi',
      profileName: 'pi',
      workspacePath: runDir.worktreePath('a2'),
      specialization: 'explorer',
      status: 'running',
    })
    store.appendEvent({
      runId: run.id,
      agentId: 'a0',
      kind: 'children_spawned',
      payload: { parentId: 'a0', childIds: ['a1', 'a2'] },
    })
    nowMs = startMs + 30_000
    store.transitionAgentStatus('a1', 'completed')
    store.appendEvent({
      runId: run.id,
      agentId: 'a1',
      kind: 'branch_completed',
      payload: { targetAgentId: 'a1', parentAgentId: 'a0', summary: 'No lock contention' },
    })
    nowMs = startMs + 60_000
    const proposal = store.createProposal({
      runId: run.id,
      agentId: 'a0',
      sourceAgentId: 'a2',
      summary: 'Fixed exponential backoff cap in /Users/alice/projects/demo-app/src/queue.ts',
    })
    store.setRunWinnerProposal(run.id, proposal.id)
    store.appendEvent({
      runId: run.id,
      agentId: 'a0',
      kind: 'deliverable_ready',
      payload: { proposalId: proposal.id, agentId: 'a0', sourceAgentId: 'a2' },
    })
    store.transitionAgentStatus('a2', 'completed')
    store.transitionAgentStatus('a0', 'completed')
    store.updateRunStatus(run.id, 'completed')

    const parsed = parseDemoArgs([
      '--from-run',
      runDir.runDir,
      '--duration',
      '10',
      '--max-frames',
      '12',
      '--theme',
      'light',
    ])
    assert.equal(parsed.mode, 'from-run')

    const plan = loadHistoricalRunReplay({
      fromRun: parsed.fromRun,
      durationSeconds: parsed.durationSeconds,
      maxFrames: parsed.maxFrames,
      theme: parsed.theme,
      homeDir: '/Users/alice',
    })

    // Play through with default showFinished=false and light theme
    vi.useFakeTimers()
    const terminal = new VirtualTerminal(grid)
    const ready = join(dir, 'hist-ready')
    const app = show(plan.frames, terminal, true, ready, {
      historical: true,
      theme: 'light',
      showFinished: false,
    })
    try {
      expect(app.getThemeAppearance()).toBe('light')
      expect(app.getActiveTab()).toBe('channel')
      expect(() => checkHistoricalFrame(app)).not.toThrow()

      // Advance to the mid-run frame where a1 is completed while a0/a2 are still running:
      // default showFinished=false keeps finished branches collapsed behind "▸ 1 finished".
      let sawCollapsedFinished = false
      for (const frame of plan.frames) {
        app.tui.renderNow()
        const screenText = app.tui.getScreenLines().map(stripTerminalSequences).join('\n')
        if (screenText.includes('▸ 1 finished')) {
          sawCollapsedFinished = true
        }
        vi.advanceTimersByTime(frame.durationMs)
      }
      expect(sawCollapsedFinished).toBe(true)
      expect(app.getActiveTab()).toBe('result')
      expect(terminal.isStarted).toBe(false)
    } finally {
      app.stop(false)
    }

    // With --show-finished, finished branches stay expanded during active replay frames
    const midFrameWithFinished = plan.frames.find(
      (f) =>
        f.state.status === 'running' &&
        f.state.agents.some((a) => a.id === 'a1' && a.status === 'completed'),
    )
    assert(midFrameWithFinished)
    const expandedTerm = new VirtualTerminal(grid)
    const expandedApp = show([midFrameWithFinished], expandedTerm, false, undefined, {
      historical: true,
      theme: 'dark',
      showFinished: true,
    })
    try {
      expandedApp.tui.renderNow()
      const screenText = expandedApp.tui.getScreenLines().map(stripTerminalSequences).join('\n')
      expect(screenText).toContain('a1')
      expect(screenText).toContain('▾ 1 finished')
      expect(screenText).not.toContain('▸ 1 finished')
    } finally {
      expandedApp.stop(false)
    }

    // Transcript works even with zero findings and sanitizes home paths
    const text = formatHistoricalTranscript(plan, plan.frames.at(-1)!.state)
    expect(text).toContain('Sprawl - run hist-tui-1 (completed)')
    expect(text).toContain('~/projects/demo-app/src/queue.ts')
    expect(text).not.toContain('/Users/alice')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
