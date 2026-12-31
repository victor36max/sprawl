import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgentLiveActivityTracker,
  EXPOSURE_CADENCE_FRAMES,
  EXPOSURE_CADENCE_INTERVAL_MS,
  ExposureCadenceScheduler,
  findChannelWorkingAgent,
  formatLiveElapsedSeconds,
  getExposureCadenceGlyph,
  hasRunningWorkers,
  isLiveActiveRunState,
  isReducedMotionRequested,
  parseIsoTimestampMs,
  parseRelativeAgeToMs,
  renderChannelWorkingStatusLine,
  renderStreamActivityFooterLine,
  resolveAgentLiveActivity,
} from './exposure-cadence'
import { createExposureTheme } from './theme'
import type { AgentNodeView, ExposureState, StreamEntryView } from './types'

function makeAgent(overrides: Partial<AgentNodeView> = {}): AgentNodeView {
  return {
    id: 'a0',
    parentId: null,
    depth: 0,
    hypothesis: 'Root lead',
    harness: 'pi',
    status: 'running',
    ageLabel: '18s',
    ...overrides,
  }
}

function makeState(overrides: Partial<ExposureState> = {}): ExposureState {
  return {
    runId: 'cadence-1',
    mode: 'repo',
    status: 'running',
    branchFactor: 3,
    activeSlots: 1,
    maxConcurrent: 4,
    totalNodes: 1,
    maxAgents: 10,
    currentDepth: 0,
    maxDepth: 2,
    elapsedLabel: '0m 18s',
    agents: [makeAgent()],
    channelMessages: [],
    findings: [],
    deadEnds: [],
    streamEntries: [],
    ...overrides,
  }
}

describe('tui/exposure-cadence', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('cycles Exposure Cadence shutter frames and parses reduced-motion env flags cleanly', () => {
    expect(EXPOSURE_CADENCE_FRAMES).toEqual(['░▒', '▒▓', '▓▒', '▒░'])
    expect(EXPOSURE_CADENCE_INTERVAL_MS).toBe(400)
    expect(getExposureCadenceGlyph(0)).toBe('░▒')
    expect(getExposureCadenceGlyph(1)).toBe('▒▓')
    expect(getExposureCadenceGlyph(2)).toBe('▓▒')
    expect(getExposureCadenceGlyph(3)).toBe('▒░')
    expect(getExposureCadenceGlyph(4)).toBe('░▒')
    expect(getExposureCadenceGlyph(-1)).toBe('▒░')

    expect(isReducedMotionRequested({})).toBe(false)
    expect(isReducedMotionRequested({ SPRAWL_REDUCED_MOTION: '1' })).toBe(true)
    expect(isReducedMotionRequested({ SPRAWL_REDUCED_MOTION: 'true' })).toBe(true)
    expect(isReducedMotionRequested({ REDUCED_MOTION: '1' })).toBe(true)
    expect(isReducedMotionRequested({ REDUCED_MOTION: 'yes' })).toBe(true)
    // Explicit SPRAWL_REDUCED_MOTION=0 overrides generic REDUCED_MOTION=1
    expect(isReducedMotionRequested({ SPRAWL_REDUCED_MOTION: '0', REDUCED_MOTION: '1' })).toBe(
      false,
    )
  })

  it('formats elapsed seconds and parses relative age and ISO timestamps', () => {
    expect(formatLiveElapsedSeconds(-5_000)).toBe('0s')
    expect(formatLiveElapsedSeconds(0)).toBe('0s')
    expect(formatLiveElapsedSeconds(14_900)).toBe('14s')
    expect(formatLiveElapsedSeconds(59_000)).toBe('59s')
    expect(formatLiveElapsedSeconds(60_000)).toBe('1m 00s')
    expect(formatLiveElapsedSeconds(125_000)).toBe('2m 05s')
    expect(formatLiveElapsedSeconds(3_840_000)).toBe('1h 04m')

    expect(parseRelativeAgeToMs('18s')).toBe(18_000)
    expect(parseRelativeAgeToMs('3m')).toBe(180_000)
    expect(parseRelativeAgeToMs('2h')).toBe(7_200_000)
    expect(parseRelativeAgeToMs('invalid')).toBe(0)

    expect(parseIsoTimestampMs('2026-12-31T12:00:00.000Z', 999)).toBe(
      Date.parse('2026-12-31T12:00:00.000Z'),
    )
    expect(parseIsoTimestampMs('not-a-date', 999)).toBe(999)
    expect(parseIsoTimestampMs(undefined, 999)).toBe(999)
  })

  it('classifies live active run state, running workers, and channel working agent', () => {
    const running = makeState()
    expect(isLiveActiveRunState(running)).toBe(true)
    expect(hasRunningWorkers(running)).toBe(true)
    expect(findChannelWorkingAgent(running, running.agents[0])?.id).toBe('a0')

    // Selected sleeping agent falls back to running a0
    const a1Sleeping = makeAgent({ id: 'a1', parentId: 'a0', depth: 1, status: 'sleeping' })
    const mixed = makeState({ agents: [makeAgent({ id: 'a0', status: 'running' }), a1Sleeping] })
    expect(findChannelWorkingAgent(mixed, a1Sleeping)?.id).toBe('a0')

    // Paused, readOnly, and terminal runs are never live active
    expect(hasRunningWorkers(makeState({ status: 'paused_human' }))).toBe(false)
    expect(hasRunningWorkers(makeState({ status: 'completed' }))).toBe(false)
    expect(hasRunningWorkers(makeState({ readOnly: true }))).toBe(false)
    expect(findChannelWorkingAgent(makeState({ status: 'paused_human' }), running.agents[0])).toBe(
      undefined,
    )
    expect(findChannelWorkingAgent(makeState({ readOnly: true }), running.agents[0])).toBe(
      undefined,
    )

    // No running workers -> undefined
    const allSleeping = makeState({ agents: [makeAgent({ status: 'sleeping' })] })
    expect(hasRunningWorkers(allSleeping)).toBe(false)
    expect(findChannelWorkingAgent(allSleeping, allSleeping.agents[0])).toBe(undefined)
  })

  it('tracks live thinking vs parallel in-flight tools and resets cleanly on turn completion or settle', () => {
    const tracker = new AgentLiveActivityTracker()
    const t0 = 1_000_000

    tracker.onAgentStatus('a0', 'running', t0)
    expect(tracker.getView('a0')).toEqual({
      phase: 'thinking',
      phaseStartedAtMs: t0,
      runningSinceMs: t0,
    })

    // First tool call starts
    tracker.onToolCall({
      agentId: 'a0',
      toolCallId: 'tc-1',
      toolName: 'read_file',
      toolTarget: 'src/tui/stream-view.ts',
      timestampMs: t0 + 3_000,
    })
    expect(tracker.getView('a0')).toEqual({
      phase: 'tool',
      toolName: 'read_file',
      toolTarget: 'src/tui/stream-view.ts',
      phaseStartedAtMs: t0 + 3_000,
      runningSinceMs: t0,
    })

    // Second parallel tool call starts (without callId)
    tracker.onToolCall({
      agentId: 'a0',
      toolName: 'bash',
      toolTarget: 'bun test',
      timestampMs: t0 + 5_000,
    })
    expect(tracker.getView('a0')).toMatchObject({
      phase: 'tool',
      toolName: 'bash',
      toolTarget: 'bun test',
      phaseStartedAtMs: t0 + 5_000,
      runningSinceMs: t0,
    })

    // First tool completes out of order by toolCallId -> bash remains active
    tracker.onToolResult({
      agentId: 'a0',
      toolCallId: 'tc-1',
      toolName: 'read_file',
      timestampMs: t0 + 7_000,
    })
    expect(tracker.getView('a0')).toMatchObject({
      phase: 'tool',
      toolName: 'bash',
      phaseStartedAtMs: t0 + 5_000,
    })

    // Second tool completes by toolName -> transitions back to thinking with fresh phaseStartedAtMs
    tracker.onToolResult({
      agentId: 'a0',
      toolName: 'bash',
      timestampMs: t0 + 9_000,
    })
    expect(tracker.getView('a0')).toEqual({
      phase: 'thinking',
      phaseStartedAtMs: t0 + 9_000,
      runningSinceMs: t0,
    })

    // Turn completion clears any dangling tool call
    tracker.onToolCall({
      agentId: 'a0',
      toolName: 'grep',
      timestampMs: t0 + 10_000,
    })
    tracker.onTurnCompleted('a0', t0 + 12_000)
    expect(tracker.getView('a0')).toEqual({
      phase: 'thinking',
      phaseStartedAtMs: t0 + 12_000,
      runningSinceMs: t0,
    })

    // Reconcile seeds unseen running workers and prunes non-running workers
    tracker.reconcileWorkers(
      [
        { id: 'a0', status: 'sleeping', lastActivityAt: new Date(t0 + 13_000).toISOString() },
        { id: 'a1', status: 'running', lastActivityAt: new Date(t0 + 11_000).toISOString() },
      ],
      t0 + 15_000,
    )
    expect(tracker.getView('a0')).toBeUndefined()
    expect(tracker.getView('a1')).toEqual({
      phase: 'thinking',
      phaseStartedAtMs: t0 + 11_000,
      runningSinceMs: t0 + 11_000,
    })

    tracker.clearAgents(['a1'])
    expect(tracker.getView('a1')).toBeUndefined()
  })

  it('derives live activity from explicit liveActivity or fallback stream entries', () => {
    const now = 2_000_000
    const explicitAgent = makeAgent({
      liveActivity: {
        phase: 'tool',
        toolName: 'bash',
        toolTarget: 'bun run test',
        phaseStartedAtMs: now - 11_000,
        runningSinceMs: now - 25_000,
      },
    })
    expect(resolveAgentLiveActivity(explicitAgent, [], now)).toEqual({
      phase: 'tool',
      toolName: 'bash',
      toolTarget: 'bun run test',
      phaseElapsedMs: 11_000,
      workingElapsedMs: 25_000,
    })

    // Fallback scanning streamEntries when liveActivity is omitted
    const streamEntries: StreamEntryView[] = [
      {
        id: 'e1',
        agentId: 'a0',
        timestamp: '10:00:01',
        timestampMs: now - 20_000,
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'c1',
        toolName: 'read_file',
        toolArgs: { path: 'src/a.ts' },
        text: 'read_file src/a.ts',
      },
      {
        id: 'e2',
        agentId: 'a0',
        timestamp: '10:00:05',
        timestampMs: now - 16_000,
        kind: 'tool',
        eventKind: 'tool_result',
        toolCallId: 'c1',
        toolName: 'read_file',
        text: 'ok',
      },
      {
        id: 'e3',
        agentId: 'a0',
        timestamp: '10:00:09',
        timestampMs: now - 11_000,
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'c2',
        toolName: 'bash',
        toolArgs: { command: 'bun run typecheck' },
        text: 'bash bun run typecheck',
      },
    ]
    const fallbackAgent = makeAgent({ ageLabel: '18s' })
    expect(resolveAgentLiveActivity(fallbackAgent, streamEntries, now)).toEqual({
      phase: 'tool',
      toolName: 'bash',
      toolTarget: 'bun run typecheck',
      phaseElapsedMs: 11_000,
      workingElapsedMs: 18_000,
    })

    // When all tool calls are closed, resolves to thinking
    const closedEntries: StreamEntryView[] = [
      ...streamEntries,
      {
        id: 'e4',
        agentId: 'a0',
        timestamp: '10:00:15',
        timestampMs: now - 5_000,
        kind: 'tool',
        eventKind: 'tool_result',
        toolCallId: 'c2',
        toolName: 'bash',
        text: 'ok',
      },
    ]
    expect(resolveAgentLiveActivity(fallbackAgent, closedEntries, now)).toEqual({
      phase: 'thinking',
      phaseElapsedMs: 18_000,
      workingElapsedMs: 18_000,
    })
  })

  it('renders Stream and Channel live status lines cleanly across 60/90/140 and tiny widths in Dark, Light, and NO_COLOR', () => {
    const agent = makeAgent({ id: 'a0', harness: 'pi' })
    const thinking = {
      phase: 'thinking' as const,
      phaseElapsedMs: 14_000,
      workingElapsedMs: 18_000,
    }
    const runningTool = {
      phase: 'tool' as const,
      toolName: 'bash',
      toolTarget: 'bun run test:coverage -- --reporter=verbose src/tui/exposure-app.test.ts',
      phaseElapsedMs: 11_000,
      workingElapsedMs: 18_000,
    }

    for (const opts of [
      { color: 'truecolor' as const, appearance: 'dark' as const },
      { color: 'truecolor' as const, appearance: 'light' as const },
      { color: 'none' as const, appearance: 'dark' as const },
    ]) {
      const theme = createExposureTheme(opts)
      for (const width of [140, 90, 60, 32, 16, 4]) {
        const thinkLine = renderStreamActivityFooterLine({ activity: thinking, width, theme })
        const toolLine = renderStreamActivityFooterLine({ activity: runningTool, width, theme })
        const channelLine = renderChannelWorkingStatusLine({
          agent,
          activity: thinking,
          width,
          theme,
        })

        for (const line of [thinkLine, toolLine, channelLine]) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (opts.color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }

        if (width >= 60) {
          expect(stripTerminalSequences(thinkLine)).toContain('▒ Thinking… · 14s')
          const toolPlain = stripTerminalSequences(toolLine)
          expect(toolPlain).toContain('▓ Running bash (')
          expect(toolPlain).toContain('· 11s')
          expect(stripTerminalSequences(channelLine)).toContain(
            '▒ a0 [pi] working · 18s · [4] Stream to watch live',
          )
        }
      }
    }
  })

  it('starts ExposureCadenceScheduler only while running, cycles 0..3 every 400ms, and stops with zero idle ticks', () => {
    vi.useFakeTimers()
    let running = false
    const ticks: number[] = []
    let stops = 0

    const scheduler = new ExposureCadenceScheduler({
      intervalMs: EXPOSURE_CADENCE_INTERVAL_MS,
      reducedMotion: false,
      shouldRun: () => running,
      onTick: (frame) => ticks.push(frame),
      onStop: () => {
        stops += 1
      },
    })

    // Idle -> timer never starts
    scheduler.reconcile()
    expect(scheduler.isActive()).toBe(false)
    expect(scheduler.getFrame()).toBeUndefined()
    vi.advanceTimersByTime(2_000)
    expect(ticks).toEqual([])

    // Running -> starts at frame 0 and ticks every 400ms
    running = true
    scheduler.reconcile()
    expect(scheduler.isActive()).toBe(true)
    expect(scheduler.getFrame()).toBe(0)

    vi.advanceTimersByTime(1_600)
    expect(ticks).toEqual([1, 2, 3, 0])

    // Idle again -> clears interval immediately, zero further ticks
    running = false
    scheduler.reconcile()
    expect(scheduler.isActive()).toBe(false)
    expect(scheduler.getFrame()).toBeUndefined()
    expect(stops).toBe(1)

    vi.advanceTimersByTime(4_000)
    expect(ticks).toEqual([1, 2, 3, 0])

    // Reduced motion never starts a timer
    const reducedScheduler = new ExposureCadenceScheduler({
      intervalMs: EXPOSURE_CADENCE_INTERVAL_MS,
      reducedMotion: true,
      shouldRun: () => true,
      onTick: (frame) => ticks.push(frame),
      onStop: () => {
        stops += 1
      },
    })
    reducedScheduler.reconcile()
    expect(reducedScheduler.isActive()).toBe(false)
    expect(reducedScheduler.getFrame()).toBeUndefined()
    vi.advanceTimersByTime(2_000)
    expect(ticks).toEqual([1, 2, 3, 0])
  })
})
