import { describe, expect, it } from 'vitest'
import {
  type AgentNodeView,
  buildTreeRows,
  buildVisibleTreeRows,
  canChallengeAgent,
  canExpandAgent,
  canFollowUpRun,
  canPruneAgent,
  canReturnToLauncher,
  canSteerRun,
  type ExposureState,
  formatCompactTokenCount,
  formatCompactUsageTelemetry,
  formatCompletionBanner,
  formatResultUsageSummary,
  formatUsdCost,
  getLiveNodeCount,
  hasResultTab,
  isCapsReached,
  isChallengeBudgetExhausted,
  isTerminalAgentStatus,
  isTerminalRunStatus,
  resolveHatchState,
  resolveShowFinishedAgents,
  resolveViewportBreakpoint,
  resolveVisibleSelectedAgentId,
  shouldDefaultShowFinishedTree,
} from './types'

function makeBaseState(overrides: Partial<ExposureState> = {}): ExposureState {
  return {
    runId: '8f3a',
    mode: 'repo',
    status: 'running',
    branchFactor: 3,
    activeSlots: 4,
    maxConcurrent: 6,
    totalNodes: 9,
    maxAgents: 20,
    currentDepth: 2,
    maxDepth: 3,
    elapsedLabel: '42m 18s',
    agents: [],
    channelMessages: [],
    findings: [],
    deadEnds: [],
    streamEntries: [],
    ...overrides,
  }
}

describe('types helpers', () => {
  it('resolves wide, medium, and narrow breakpoints', () => {
    expect(resolveViewportBreakpoint(140)).toBe('wide')
    expect(resolveViewportBreakpoint(110)).toBe('wide')
    expect(resolveViewportBreakpoint(109)).toBe('medium')
    expect(resolveViewportBreakpoint(90)).toBe('medium')
    expect(resolveViewportBreakpoint(80)).toBe('medium')
    expect(resolveViewportBreakpoint(79)).toBe('narrow')
    expect(resolveViewportBreakpoint(60)).toBe('narrow')
  })

  it('maps agent statuses and stall/leading flags to hatch states', () => {
    const base: AgentNodeView = {
      id: 'a1',
      parentId: null,
      depth: 0,
      hypothesis: 'Prefetch',
      harness: 'agy',
      status: 'queued',
      ageLabel: '1m',
    }
    expect(resolveHatchState(base)).toBe('queued')
    expect(resolveHatchState({ ...base, status: 'sleeping' })).toBe('sleeping')
    expect(resolveHatchState({ ...base, status: 'running' })).toBe('running')
    expect(resolveHatchState({ ...base, status: 'running', isLeading: true })).toBe('leading')
    expect(resolveHatchState({ ...base, status: 'completed' })).toBe('leading')
    expect(resolveHatchState({ ...base, status: 'pruned' })).toBe('conflict')
    expect(resolveHatchState({ ...base, status: 'failed' })).toBe('conflict')
    expect(resolveHatchState({ ...base, status: 'cancelled' })).toBe('conflict')
    expect(resolveHatchState({ ...base, status: 'running', isStalled: true })).toBe('conflict')
    expect(resolveHatchState({ ...base, status: 'sleeping', isStalled: true })).toBe('sleeping')

    expect(isTerminalAgentStatus('queued')).toBe(false)
    expect(isTerminalAgentStatus('running')).toBe(false)
    expect(isTerminalAgentStatus('sleeping')).toBe(false)
    expect(isTerminalAgentStatus('completed')).toBe(true)
    expect(isTerminalAgentStatus('pruned')).toBe(true)
    expect(isTerminalAgentStatus('failed')).toBe(true)
    expect(isTerminalAgentStatus('cancelled')).toBe(true)
  })

  it('builds recursive lineage tree prefixes and descendant counts', () => {
    const agents: AgentNodeView[] = [
      {
        id: 'a1',
        parentId: null,
        depth: 0,
        hypothesis: 'Root 1',
        harness: 'agy',
        status: 'sleeping',
        ageLabel: '42m',
      },
      {
        id: 'a1.1',
        parentId: 'a1',
        depth: 1,
        hypothesis: 'Child 1',
        harness: 'pi',
        status: 'running',
        ageLabel: '18m',
      },
      {
        id: 'a1.1.1',
        parentId: 'a1.1',
        depth: 2,
        hypothesis: 'Grandchild',
        harness: 'codex',
        status: 'queued',
        ageLabel: '1m',
      },
      {
        id: 'a1.2',
        parentId: 'a1',
        depth: 1,
        hypothesis: 'Child 2',
        harness: 'claude',
        status: 'pruned',
        ageLabel: '9m',
      },
      {
        id: 'a2',
        parentId: null,
        depth: 0,
        hypothesis: 'Root 2',
        harness: 'pi',
        status: 'running',
        ageLabel: '40m',
      },
    ]

    const rows = buildTreeRows(agents)
    expect(rows.map((r) => `${r.prefix}${r.agent.id}`)).toEqual([
      'a1',
      '  ├─ a1.1',
      '  │  ╰─ a1.1.1',
      '  ╰─ a1.2',
      'a2',
    ])
    expect(rows[0]?.descendantCount).toBe(3)
    expect(rows[1]?.descendantCount).toBe(1)
    expect(rows[4]?.descendantCount).toBe(0)
    expect(rows[3]?.isStruck).toBe(true)
    expect(rows[3]?.isDimmed).toBe(true)
  })

  it('evaluates action eligibility and cap guards', () => {
    const runningAgent: AgentNodeView = {
      id: 'a1',
      parentId: null,
      depth: 1,
      hypothesis: 'Test',
      harness: 'agy',
      status: 'running',
      ageLabel: '5m',
    }
    const prunedAgent: AgentNodeView = { ...runningAgent, status: 'pruned' }
    const openState = makeBaseState()
    expect(isCapsReached(openState)).toBe(false)
    expect(isTerminalRunStatus('running')).toBe(false)
    expect(isTerminalRunStatus('completed')).toBe(true)
    expect(isTerminalRunStatus('failed')).toBe(true)
    expect(isTerminalRunStatus('cancelled')).toBe(true)
    expect(hasResultTab(openState)).toBe(false)
    expect(canSteerRun(openState)).toBe(true)
    expect(canFollowUpRun(openState)).toBe(false)
    expect(canPruneAgent(openState, runningAgent)).toBe(true)
    expect(canPruneAgent(openState, prunedAgent)).toBe(false)
    expect(canExpandAgent(openState, runningAgent)).toBe(true)

    const cappedState = makeBaseState({ totalNodes: 20, maxAgents: 20 })
    expect(isCapsReached(cappedState)).toBe(true)
    expect(canExpandAgent(cappedState, runningAgent)).toBe(false)

    const deepState = makeBaseState({ maxDepth: 1, currentDepth: 0 })
    expect(canExpandAgent(deepState, runningAgent)).toBe(false)

    // Another branch reaching maxDepth must NOT disable x Expand on shallower branches
    const mixedDepthState = makeBaseState({
      currentDepth: 3,
      maxDepth: 3,
      totalNodes: 10,
      maxAgents: 20,
      branchFactor: 3,
    })
    expect(isCapsReached(mixedDepthState)).toBe(true)
    expect(canExpandAgent(mixedDepthState, { ...runningAgent, depth: 0 })).toBe(true)
    expect(canExpandAgent(mixedDepthState, { ...runningAgent, depth: 1 })).toBe(true)
    expect(canExpandAgent(mixedDepthState, { ...runningAgent, depth: 3 })).toBe(false)

    // Explicit global capsReached=true disables expansion on all branches
    expect(
      canExpandAgent(makeBaseState({ capsReached: true, currentDepth: 1, maxDepth: 3 }), {
        ...runningAgent,
        depth: 0,
      }),
    ).toBe(false)

    // Dynamic fan-out allows expansion whenever remainingBudget >= 1 (even if < branchFactor)
    expect(
      canExpandAgent(makeBaseState({ totalNodes: 18, maxAgents: 20, branchFactor: 3 }), {
        ...runningAgent,
        depth: 0,
      }),
    ).toBe(true)
    expect(
      canExpandAgent(makeBaseState({ totalNodes: 19, maxAgents: 20, branchFactor: 3 }), {
        ...runningAgent,
        depth: 0,
      }),
    ).toBe(true)
    expect(
      canExpandAgent(makeBaseState({ totalNodes: 20, maxAgents: 20, branchFactor: 3 }), {
        ...runningAgent,
        depth: 0,
      }),
    ).toBe(false)

    // Live (non-terminal) agent count governs caps, expand, and challenge when completed/pruned children free slots
    const freedSlotsState = makeBaseState({
      totalNodes: 8,
      liveNodes: 2,
      maxAgents: 4,
      currentDepth: 1,
      maxDepth: 3,
    })
    expect(getLiveNodeCount(freedSlotsState)).toBe(2)
    expect(isCapsReached(freedSlotsState)).toBe(false)
    expect(canExpandAgent(freedSlotsState, { ...runningAgent, depth: 0 })).toBe(true)
    expect(canChallengeAgent(freedSlotsState, runningAgent)).toBe(true)
    expect(isChallengeBudgetExhausted(freedSlotsState, runningAgent)).toBe(false)

    const liveCappedState = makeBaseState({
      totalNodes: 8,
      liveNodes: 4,
      maxAgents: 4,
      currentDepth: 1,
      maxDepth: 3,
    })
    expect(isCapsReached(liveCappedState)).toBe(true)
    expect(canExpandAgent(liveCappedState, { ...runningAgent, depth: 0 })).toBe(false)
    expect(canChallengeAgent(liveCappedState, runningAgent)).toBe(false)
    expect(isChallengeBudgetExhausted(liveCappedState, runningAgent)).toBe(true)

    const completedState = makeBaseState({ status: 'completed' })
    expect(hasResultTab(completedState)).toBe(true)
    expect(canSteerRun(completedState)).toBe(false)
    expect(canFollowUpRun(completedState)).toBe(true)
    expect(canPruneAgent(completedState, runningAgent)).toBe(false)
    expect(canExpandAgent(completedState, runningAgent)).toBe(false)

    // Read-only inspect mode disables all mutating actions even for non-terminal or terminal runs
    const leadingAgent: AgentNodeView = { ...runningAgent, isLeading: true }
    for (const status of ['running', 'paused_human', 'booting', 'completed'] as const) {
      const readOnlyState = makeBaseState({
        status,
        readOnly: true,
        agents: [leadingAgent],
      })
      expect(canSteerRun(readOnlyState)).toBe(false)
      expect(canFollowUpRun(readOnlyState)).toBe(false)
      expect(canPruneAgent(readOnlyState, leadingAgent)).toBe(false)
      expect(canExpandAgent(readOnlyState, leadingAgent)).toBe(false)
      expect(canReturnToLauncher({ ...readOnlyState, canReturnToLauncher: true })).toBe(false)
    }

    expect(canReturnToLauncher(makeBaseState())).toBe(false)
    expect(canReturnToLauncher(makeBaseState({ canReturnToLauncher: false }))).toBe(false)
    expect(canReturnToLauncher(makeBaseState({ canReturnToLauncher: true }))).toBe(true)
    expect(
      canReturnToLauncher(makeBaseState({ status: 'completed', canReturnToLauncher: true })),
    ).toBe(true)
  })

  it('formats completion banners for completed, paused, failed, and cancelled runs', () => {
    expect(formatCompletionBanner(makeBaseState())).toContain('sprawl resume 8f3a')

    const completed = formatCompletionBanner(
      makeBaseState({
        status: 'completed',
        completion: {
          outcome: 'completed',
          winnerAgentId: 'a1.2',
          winnerSummary: 'Warp-aligned KV gather',
          promotionTarget: 'branch sprawl/8f3a',
          reportPath: '.sprawl/runs/8f3a/result/SPRAWL_REPORT.md',
          resumeCommand: 'sprawl resume 8f3a',
        },
      }),
    )
    expect(completed).toContain('SPRAWL COMPLETE · 8f3a (agent: a1.2)')
    expect(completed).toContain('branch sprawl/8f3a')
    expect(completed).toContain('SPRAWL_REPORT.md')

    expect(
      formatCompletionBanner(
        makeBaseState({
          completion: {
            outcome: 'paused',
            message: 'Saved SQLite state',
            resumeCommand: 'sprawl resume 8f3a',
          },
        }),
      ),
    ).toContain('SPRAWL PAUSED')

    expect(
      formatCompletionBanner(
        makeBaseState({
          completion: {
            outcome: 'failed',
            message: 'All branches failed',
            resumeCommand: 'sprawl resume 8f3a',
          },
        }),
      ),
    ).toContain('SPRAWL FAILED')

    expect(
      formatCompletionBanner(
        makeBaseState({
          completion: {
            outcome: 'cancelled',
            message: 'Interrupted',
            resumeCommand: 'sprawl resume 8f3a',
          },
        }),
      ),
    ).toContain('SPRAWL CANCELLED')
  })

  it('formats compact token counts, metered USD costs, and subscription zero-cost usage telemetry', () => {
    expect(formatCompactTokenCount(0)).toBe('0')
    expect(formatCompactTokenCount(-10)).toBe('0')
    expect(formatCompactTokenCount(Number.NaN)).toBe('0')
    expect(formatCompactTokenCount(420)).toBe('420')
    expect(formatCompactTokenCount(1_200)).toBe('1.2k')
    expect(formatCompactTokenCount(9_950)).toBe('10k')
    expect(formatCompactTokenCount(42_000)).toBe('42k')
    expect(formatCompactTokenCount(182_400)).toBe('182k')
    expect(formatCompactTokenCount(999_600)).toBe('1M')
    expect(formatCompactTokenCount(1_250_000)).toBe('1.25M')
    expect(formatCompactTokenCount(12_400_000)).toBe('12.4M')

    expect(formatUsdCost(0)).toBe('$0.00')
    expect(formatUsdCost(-1)).toBe('$0.00')
    expect(formatUsdCost(0.0004)).toBe('$<0.001')
    expect(formatUsdCost(0.0042)).toBe('$0.004')
    expect(formatUsdCost(1.42)).toBe('$1.42')

    expect(formatCompactUsageTelemetry(undefined)).toBeUndefined()
    expect(
      formatCompactUsageTelemetry({ tokensIn: 0, tokensOut: 0, totalTokens: 0, costUsd: 0 }),
    ).toBeUndefined()
    expect(
      formatCompactUsageTelemetry({
        tokensIn: 120_000,
        tokensOut: 62_000,
        totalTokens: 182_000,
        costUsd: 1.42,
      }),
    ).toBe('182k tok · $1.42')
    expect(
      formatCompactUsageTelemetry({
        tokensIn: 120_000,
        tokensOut: 62_000,
        totalTokens: 182_000,
        costUsd: 0,
      }),
    ).toBe('182k tok')
    expect(
      formatCompactUsageTelemetry({ tokensIn: 0, tokensOut: 0, totalTokens: 0, costUsd: 0.25 }),
    ).toBe('$0.25')

    expect(
      formatResultUsageSummary({
        usage: { tokensIn: 120_000, tokensOut: 62_000, totalTokens: 182_000, costUsd: 1.42 },
        totalAgents: 4,
        elapsedLabel: '12m 08s',
      }),
    ).toBe('182k tok (120k in / 62k out) · $1.42 · 4 agents · 12m 08s')

    expect(
      formatResultUsageSummary({
        usage: { tokensIn: 120_000, tokensOut: 62_000, totalTokens: 182_000, costUsd: 0 },
        totalAgents: 1,
        elapsedLabel: '03m 10s',
      }),
    ).toBe('182k tok (120k in / 62k out) · 1 agent · 03m 10s')

    expect(
      formatResultUsageSummary({
        totalAgents: 2,
        elapsedLabel: '00m 15s',
      }),
    ).toBe('0 tok · 2 agents · 00m 15s')
  })

  it('auto-hides terminal non-Lead children without live descendants while protecting terminal ancestors and Lead/root nodes', () => {
    expect(shouldDefaultShowFinishedTree({ status: 'booting' })).toBe(false)
    expect(shouldDefaultShowFinishedTree({ status: 'running' })).toBe(false)
    expect(shouldDefaultShowFinishedTree({ status: 'paused_human' })).toBe(false)
    expect(shouldDefaultShowFinishedTree({ status: 'completed' })).toBe(true)
    expect(shouldDefaultShowFinishedTree({ status: 'failed' })).toBe(true)
    expect(shouldDefaultShowFinishedTree({ status: 'cancelled' })).toBe(true)
    expect(shouldDefaultShowFinishedTree({ status: 'running', readOnly: true })).toBe(true)

    expect(resolveShowFinishedAgents({ status: 'running' }, undefined)).toBe(false)
    expect(resolveShowFinishedAgents({ status: 'running' }, true)).toBe(true)
    expect(resolveShowFinishedAgents({ status: 'completed' }, undefined)).toBe(true)
    expect(resolveShowFinishedAgents({ status: 'completed' }, false)).toBe(false)

    const agents: AgentNodeView[] = [
      {
        id: 'a0',
        parentId: null,
        depth: 0,
        hypothesis: 'Lead',
        harness: 'claude',
        status: 'completed', // Lead is never hidden even if terminal
        ageLabel: '10m',
      },
      {
        id: 'a1',
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Terminal ancestor with live grandchild',
        harness: 'pi',
        status: 'completed',
        ageLabel: '9m',
      },
      {
        id: 'a1.1',
        parentId: 'a1',
        depth: 2,
        hypothesis: 'Terminal intermediate ancestor',
        harness: 'agy',
        status: 'failed',
        ageLabel: '8m',
      },
      {
        id: 'a1.1.1',
        parentId: 'a1.1',
        depth: 3,
        hypothesis: 'Live leaf keeps a1 and a1.1 anchored',
        harness: 'codex',
        status: 'running',
        ageLabel: '2m',
      },
      {
        id: 'a1.2',
        parentId: 'a1',
        depth: 2,
        hypothesis: 'Pruned sibling under a1',
        harness: 'claude',
        status: 'pruned',
        ageLabel: '7m',
      },
      {
        id: 'a2',
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Completed subtree root',
        harness: 'pi',
        status: 'completed',
        ageLabel: '6m',
      },
      {
        id: 'a2.1',
        parentId: 'a2',
        depth: 2,
        hypothesis: 'Cancelled leaf under a2',
        harness: 'agy',
        status: 'cancelled',
        ageLabel: '5m',
      },
      {
        id: 'a3',
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Failed leaf',
        harness: 'codex',
        status: 'failed',
        ageLabel: '4m',
      },
    ]

    const collapsed = buildVisibleTreeRows(agents, { hideFinished: true })
    expect(collapsed.rows.map((r) => `${r.prefix}${r.agent.id}`)).toEqual([
      'a0',
      '  ╰─ a1',
      '     ╰─ a1.1',
      '        ╰─ a1.1.1',
    ])
    // Full descendantCount is preserved even while finished children are hidden
    expect(collapsed.rows[0]?.descendantCount).toBe(7)
    expect(collapsed.rows[1]?.descendantCount).toBe(3)
    // Collapsible count reflects exact hideable branches: a1.2, a2, a2.1, a3
    expect(collapsed.collapsibleFinishedCount).toBe(4)
    expect(collapsed.hiddenFinishedCount).toBe(4)
    expect([...collapsed.hiddenAgentIds].toSorted()).toEqual(['a1.2', 'a2', 'a2.1', 'a3'])

    const expanded = buildVisibleTreeRows(agents, { hideFinished: false })
    expect(expanded.rows.map((r) => r.agent.id)).toEqual([
      'a0',
      'a1',
      'a1.1',
      'a1.1.1',
      'a1.2',
      'a2',
      'a2.1',
      'a3',
    ])
    expect(expanded.collapsibleFinishedCount).toBe(4)
    expect(expanded.hiddenFinishedCount).toBe(0)
    expect(expanded.hiddenAgentIds.size).toBe(0)

    // Selection fallback prefers nearest visible live sibling, then a0, then visible ancestor
    const siblingAgents: AgentNodeView[] = [
      {
        id: 'a0',
        parentId: null,
        depth: 0,
        hypothesis: 'Lead',
        harness: 'claude',
        status: 'sleeping',
        ageLabel: '5m',
      },
      {
        id: 'a1',
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Live sibling 1',
        harness: 'pi',
        status: 'running',
        ageLabel: '4m',
      },
      {
        id: 'a2',
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Finished selected branch',
        harness: 'agy',
        status: 'completed',
        ageLabel: '3m',
      },
      {
        id: 'a3',
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Live sibling 2',
        harness: 'codex',
        status: 'queued',
        ageLabel: '1m',
      },
    ]
    const sibView = buildVisibleTreeRows(siblingAgents, { hideFinished: true })
    expect(resolveVisibleSelectedAgentId({ agents: siblingAgents }, 'a2', sibView)).toBe('a3')
    expect(resolveVisibleSelectedAgentId({ agents: siblingAgents }, 'a1', sibView)).toBe('a1')

    const allDoneChildren: AgentNodeView[] = siblingAgents.map((a) =>
      a.id === 'a0' ? a : { ...a, status: 'completed' },
    )
    const doneView = buildVisibleTreeRows(allDoneChildren, { hideFinished: true })
    expect(resolveVisibleSelectedAgentId({ agents: allDoneChildren }, 'a2', doneView)).toBe('a0')
  })
})
