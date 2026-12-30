import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatElapsedLabel, formatRelativeAge, TuiOrchestratorBridge } from '@/cli/tui-bridge'
import type {
  HumanGateState,
  OrchestratorEvent,
  OrchestratorEventListener,
  OrchestratorSnapshot,
} from '@/orchestrator/index'
import { SprawlStore } from '@/store/index'
import { VirtualTerminal } from '@/tui/index'

const openStores: SprawlStore[] = []

function createStore(): SprawlStore {
  const store = SprawlStore.open(':memory:')
  openStores.push(store)
  return store
}

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
})

describe('TuiOrchestratorBridge', () => {
  it('formats elapsed and relative age labels cleanly', () => {
    expect(formatElapsedLabel(5_200)).toBe('0m 05s')
    expect(formatElapsedLabel(3_900_000)).toBe('1h 05m')
    const now = Date.parse('2026-12-30T12:00:00.000Z')
    expect(formatRelativeAge('2026-12-30T11:59:30.000Z', now)).toBe('30s')
    expect(formatRelativeAge('2026-12-30T11:50:00.000Z', now)).toBe('10m')
    expect(formatRelativeAge('2026-12-30T10:00:00.000Z', now)).toBe('2h')
  })

  it('projects store state + live events to ExposureRecordTui and routes all TUI actions to orchestrator', async () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-tui',
      prompt: 'Research distributed consensus',
      mode: 'non-repo',
      rootPath: '/tmp/research',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 3,
    })
    const a1 = store.createAgent({
      id: 'a1',
      runId: 'run-tui',
      depth: 0,
      hypothesis: 'Raft lease optimization',
      angle: 'quorum reads',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/research/a1',
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.postChannelMessage({
      runId: 'run-tui',
      channelId: created.channels.findings.id,
      senderAgentId: 'a1',
      senderLabel: 'a1',
      body: 'Lease reads cut p99 latency by 45%',
    })
    store.postChannelMessage({
      runId: 'run-tui',
      channelId: created.channels.deadEnds.id,
      senderAgentId: 'a1',
      senderLabel: 'a1',
      body: 'Optimistic broadcast regressed under packet loss',
    })
    const proposal = store.createProposal({
      id: 'prop-1',
      runId: 'run-tui',
      agentId: 'a1',
      summary: 'Final consensus report',
      artifacts: ['report.md'],
    })
    const approvedProposal = store.recordProposalCriticVerdict(proposal.id, {
      criticAgentId: 'a1',
      verdict: 'approved',
      feedback: 'Thorough and well-evidenced',
    })

    let pendingGate: HumanGateState | null = null
    const listeners = new Set<OrchestratorEventListener>()
    const steer = vi.fn(async () =>
      store.postChannelMessage({
        runId: 'run-tui',
        channelId: created.channels.global.id,
        senderAgentId: null,
        senderLabel: 'human',
        body: 'Focus on tail latency',
      }),
    )
    const pruneBranch = vi.fn(async () => [a1])
    const expandAgent = vi.fn(async () => ({
      parent: a1,
      scopedChannel: created.channels.rootScoped,
      children: [],
      remainingAgentBudget: 7,
    }))
    const acceptHumanGate = vi.fn(async () => {})
    const steerHumanGate = vi.fn(async () => {})
    const expandHumanGate = vi.fn(async () => ({
      parent: a1,
      scopedChannel: created.channels.rootScoped,
      children: [],
      remainingAgentBudget: 7,
    }))
    const acceptCurrentBest = vi.fn(async () => {})
    const pause = vi.fn(async () => {})
    const cancel = vi.fn(async () => {})

    const orchestrator = {
      onEvent(listener: OrchestratorEventListener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      getRunId: () => 'run-tui',
      getPendingHumanGate: () => pendingGate,
      getSnapshot(): OrchestratorSnapshot {
        return {
          run: store.getRun('run-tui')!,
          agents: store.listAgents('run-tui'),
          activeSlots: 1,
          maxConcurrent: 3,
          queuedCount: 0,
          totalAgents: 1,
          maxAgents: 10,
          maxDepthReached: 0,
          maxDepth: 2,
          totalTokensIn: 0,
          totalTokensOut: 0,
          totalCostUsd: 0,
          elapsedMs: 12_000,
          pendingHumanGate: pendingGate,
          bestProposal: null,
          mcpBaseUrl: 'http://127.0.0.1:4321',
        }
      },
      steer,
      pruneBranch,
      expandAgent,
      acceptHumanGate,
      steerHumanGate,
      expandHumanGate,
      acceptCurrentBest,
      pause,
      cancel,
    }

    const emit = (event: OrchestratorEvent) => {
      for (const listener of listeners) {
        listener(event)
      }
    }

    const terminal = new VirtualTerminal({ columns: 120, rows: 30 })
    const printed: string[] = []
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator,
      initialRunId: 'run-tui',
      terminal,
      themeOptions: { color: 'none' },
      writeOutput: (text) => printed.push(text),
      nowMs: () => Date.parse('2026-12-30T12:00:12.000Z'),
      tickIntervalMs: 0,
    })

    bridge.start()

    emit({
      type: 'agent_output',
      runId: 'run-tui',
      timestamp: '2026-12-30T12:00:05.000Z',
      agentId: 'a1',
      kind: 'text',
      text: 'Evaluating quorum read latency',
    })

    // Trigger steer dock via 's', type guidance, press Enter
    terminal.sendInput('s')
    for (const ch of 'Focus on tail latency') {
      terminal.sendInput(ch)
    }
    terminal.sendInput('\r')
    expect(steer).toHaveBeenCalledWith({ scope: 'global' }, 'Focus on tail latency')

    // Trigger expand via 'x'
    terminal.sendInput('x')
    expect(expandAgent).toHaveBeenCalledWith('a1')

    // Open Human Gate and accept via overlay ('a' -> 'a')
    pendingGate = {
      proposal: approvedProposal,
      agent: a1,
      criticResult: null,
      diffStats: null,
      keyFindings: [],
      openedAt: '2026-12-30T12:00:10.000Z',
    }
    store.updateRunStatus('run-tui', 'paused_human')
    emit({
      type: 'human_gate_opened',
      runId: 'run-tui',
      timestamp: '2026-12-30T12:00:10.000Z',
      gate: pendingGate,
    })

    const frameText = bridge.app.renderFrame(120, 30).map(stripTerminalSequences).join('\n')
    expect(frameText).toContain('FILTER · GATE')
    expect(frameText).toContain('Final consensus report')

    terminal.sendInput('a')
    expect(bridge.app.isGateOverlayOpen()).toBe(true)
    terminal.sendInput('a')
    expect(acceptHumanGate).toHaveBeenCalledWith('prop-1', { strategy: 'branch' })

    const banner = bridge.finish(
      {
        run: store.getRun('run-tui')!,
        outcome: 'accepted',
        winnerProposal: approvedProposal,
        winnerAgent: a1,
        promotion: {
          mode: 'non-repo',
          outputDir: '/tmp/out',
          reportPath: '/tmp/out/SPRAWL_REPORT.md',
          resultReportPath: '/tmp/run/result/SPRAWL_REPORT.md',
          exportedArtifacts: [],
        },
        reportPath: '/tmp/out/SPRAWL_REPORT.md',
        stopReason: 'Human accepted',
        durationMs: 12_000,
      },
      true,
    )

    expect(banner).toContain('SPRAWL COMPLETE · run-tui')
    expect(banner).toContain('export /tmp/out')
    expect(printed.join('')).toContain('SPRAWL COMPLETE')
  })

  it('routes q to pause and Ctrl-C to cancel cleanly', () => {
    const store = createStore()
    store.createRun({
      id: 'run-quit',
      prompt: 'Test pause',
      mode: 'non-repo',
      rootPath: '/tmp/q',
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })

    const pause = vi.fn(async () => {})
    const cancel = vi.fn(async () => {})
    const terminal = new VirtualTerminal({ columns: 100, rows: 24 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator: {
        onEvent: () => () => {},
        getRunId: () => 'run-quit',
        getPendingHumanGate: () => null,
        getSnapshot: () => {
          throw new Error('not started')
        },
        steer: vi.fn(async () => {
          throw new Error('unused')
        }),
        pruneBranch: vi.fn(async () => []),
        expandAgent: vi.fn(async () => {
          throw new Error('unused')
        }),
        acceptHumanGate: vi.fn(async () => {}),
        steerHumanGate: vi.fn(async () => {}),
        expandHumanGate: vi.fn(async () => {
          throw new Error('unused')
        }),
        acceptCurrentBest: vi.fn(async () => {}),
        pause,
        cancel,
      },
      initialRunId: 'run-quit',
      terminal,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      tickIntervalMs: 0,
    })

    bridge.start()
    terminal.sendInput('q')
    expect(bridge.getQuitReason()).toBe('user_quit')
    expect(pause).toHaveBeenCalledTimes(1)
    expect(cancel).not.toHaveBeenCalled()
    bridge.detach()
  })
})
