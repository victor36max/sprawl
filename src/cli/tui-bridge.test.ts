import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  formatElapsedLabel,
  formatRelativeAge,
  type TuiBridgeOptions,
  TuiOrchestratorBridge,
} from '@/cli/tui-bridge'
import { loadRunConfig, readConfigFile, type ResolvedRunConfig } from '@/config/index'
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
    expect(bridge.app.getState().agents.find((a) => a.id === 'a1')?.scopedChannelName).toBe('#root')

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

  it('routes numeric-mode q with a verified candidate to cancel (best-of-sprawl promotion) and defers scrollback banner until finish()', () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-num-quit',
      prompt: 'Optimize throughput',
      mode: 'repo',
      rootPath: '/tmp/num',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
      verifyCmd: 'node score.js',
      verifyMode: 'numeric',
      verifyDirection: 'max',
      targetScore: 100,
    })
    const a1 = store.createAgent({
      id: 'a1',
      runId: 'run-num-quit',
      depth: 0,
      hypothesis: 'Vectorized loop',
      angle: 'simd',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/num/a1',
      scopedChannelId: created.channels.rootScoped.id,
    })
    const bestProp = store.createProposal({
      id: 'prop-best',
      runId: 'run-num-quit',
      agentId: 'a1',
      summary: 'Score 72 candidate',
    })
    const verifiedBest = store.recordProposalVerifierResult(bestProp.id, {
      exitCode: 0,
      score: 72,
      output: '{"score":72}',
    })

    const pause = vi.fn(async () => {})
    const cancel = vi.fn(async () => {})
    const terminal = new VirtualTerminal({ columns: 120, rows: 24 })
    const printed: string[] = []
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator: {
        onEvent: () => () => {},
        getRunId: () => 'run-num-quit',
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
      initialRunId: 'run-num-quit',
      terminal,
      themeOptions: { color: 'none' },
      writeOutput: (text) => printed.push(text),
      tickIntervalMs: 0,
    })

    bridge.start()
    terminal.sendInput('q')

    // Alt-screen exited cleanly, but no stale premature pause banner was written yet
    expect(bridge.getQuitReason()).toBe('user_quit')
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(pause).not.toHaveBeenCalled()
    expect(printed).toEqual([])
    expect(terminal.getCombinedOutput()).toContain('\u001b[?1049l')

    // Once orchestrator resolves with best_of_sprawl, finish() prints the real completion banner once
    const banner = bridge.finish(
      {
        run: store.getRun('run-num-quit')!,
        outcome: 'best_of_sprawl',
        winnerProposal: verifiedBest,
        winnerAgent: a1,
        promotion: {
          mode: 'repo',
          strategy: 'branch',
          baseCommit: 'abc123',
          winningCommit: 'def456',
          branchName: 'sprawl/run-num-quit',
          patchApplied: false,
          patchPath: '/tmp/num/result/winner.patch',
          reportPath: '/tmp/num/result/SPRAWL_REPORT.md',
          exportedReportPath: null,
          diffStats: {
            baseCommit: 'abc123',
            headCommit: 'def456',
            hasChanges: true,
            filesChanged: 1,
            insertions: 4,
            deletions: 1,
            changedFiles: ['algorithm.js'],
          },
        },
        reportPath: '/tmp/num/result/SPRAWL_REPORT.md',
        stopReason: 'Stopped by user — promoting best proposal',
        durationMs: 4_000,
      },
      true,
    )
    expect(banner).toContain('SPRAWL COMPLETE · run-num-quit (winner: a1)')
    expect(banner).toContain('Promoted: branch sprawl/run-num-quit')
    expect(printed).toHaveLength(1)
    expect(printed[0]).toContain('SPRAWL COMPLETE · run-num-quit')
    expect(printed[0]).not.toContain('paused. Resume with')
  })

  it('scopes capsReached to run-wide caps so shallow siblings remain expandable when another branch reaches maxDepth', () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-depth-cap',
      prompt: 'Mixed depth expansion test',
      mode: 'non-repo',
      rootPath: '/tmp/depth',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 4,
    })
    store.createAgent({
      id: 'a1',
      runId: 'run-depth-cap',
      depth: 0,
      hypothesis: 'Branch 1 root',
      angle: 'angle-1',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: '/tmp/depth/a1',
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1.1',
      runId: 'run-depth-cap',
      parentId: 'a1',
      depth: 1,
      hypothesis: 'Branch 1 child',
      angle: 'angle-1.1',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/depth/a1.1',
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1.1.1',
      runId: 'run-depth-cap',
      parentId: 'a1.1',
      depth: 2,
      hypothesis: 'Branch 1 leaf at maxDepth',
      angle: 'angle-1.1.1',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/depth/a1.1.1',
      scopedChannelId: created.channels.rootScoped.id,
    })
    const shallowSibling = store.createAgent({
      id: 'a2',
      runId: 'run-depth-cap',
      depth: 0,
      hypothesis: 'Shallow sibling root',
      angle: 'angle-2',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/depth/a2',
      scopedChannelId: created.channels.rootScoped.id,
    })

    const listeners = new Set<OrchestratorEventListener>()
    const expandAgent = vi.fn(async () => ({
      parent: shallowSibling,
      scopedChannel: created.channels.rootScoped,
      children: [],
      remainingAgentBudget: 4,
    }))
    const terminal = new VirtualTerminal({ columns: 120, rows: 28 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator: {
        onEvent(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        getRunId: () => 'run-depth-cap',
        getPendingHumanGate: () => null,
        getSnapshot: () => {
          throw new Error('not started')
        },
        steer: vi.fn(async () => {
          throw new Error('unused')
        }),
        pruneBranch: vi.fn(async () => []),
        expandAgent,
        acceptHumanGate: vi.fn(async () => {}),
        steerHumanGate: vi.fn(async () => {}),
        expandHumanGate: vi.fn(async () => {
          throw new Error('unused')
        }),
        acceptCurrentBest: vi.fn(async () => {}),
        pause: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
      },
      initialRunId: 'run-depth-cap',
      terminal,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      tickIntervalMs: 0,
    })

    bridge.start()

    // Branch-local max_depth cap event must NOT set global capsReached
    for (const listener of listeners) {
      listener({
        type: 'cap_reached',
        runId: 'run-depth-cap',
        timestamp: '2026-12-30T12:00:05.000Z',
        cap: 'max_depth',
        detail: 'Agent a1.1.1 reached max depth 2',
      })
    }

    expect(bridge.app.getState().capsReached).toBe(false)

    // Deep leaf at maxDepth cannot expand via x
    bridge.app.selectAgent('a1.1.1')
    terminal.sendInput('x')
    expect(expandAgent).not.toHaveBeenCalled()

    // Shallow sibling at depth 0 CAN still expand via x
    bridge.app.selectAgent('a2')
    terminal.sendInput('x')
    expect(expandAgent).toHaveBeenCalledTimes(1)
    expect(expandAgent).toHaveBeenCalledWith('a2')

    // Run-wide cap (max_agents) sets global capsReached and disables x everywhere
    for (const listener of listeners) {
      listener({
        type: 'cap_reached',
        runId: 'run-depth-cap',
        timestamp: '2026-12-30T12:00:06.000Z',
        cap: 'max_agents',
        detail: 'Reached max agents budget',
      })
    }
    expect(bridge.app.getState().capsReached).toBe(true)
    terminal.sendInput('x')
    expect(expandAgent).toHaveBeenCalledTimes(1)
    bridge.detach()
  })

  it('routes in-run c Settings overlay guardrail edits to orchestrator.updateGuardrails and saves defaults via [s]', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sprawl-bridge-cfg-'))
    try {
      const store = createStore()
      const created = store.createRun({
        id: 'run-live-cfg',
        prompt: 'Tune live settings',
        mode: 'non-repo',
        rootPath: tempDir,
        branchFactor: 3,
        maxDepth: 2,
        maxAgents: 10,
        maxConcurrent: 4,
      })

      const updateGuardrails = vi.fn((patch: { maxConcurrent?: number; maxAgents?: number }) =>
        store.updateRunConfig(created.run.id, {
          ...(patch.maxConcurrent !== undefined ? { maxConcurrent: patch.maxConcurrent } : {}),
          ...(patch.maxAgents !== undefined ? { maxAgents: patch.maxAgents } : {}),
        }),
      )

      const terminal = new VirtualTerminal({ columns: 120, rows: 30 })
      const bridge = new TuiOrchestratorBridge({
        store,
        orchestrator: {
          onEvent: () => () => {},
          getRunId: () => created.run.id,
          getPendingHumanGate: () => null,
          getSnapshot: () => ({
            run: store.getRun(created.run.id)!,
            agents: [],
            activeSlots: 1,
            maxConcurrent: store.getRun(created.run.id)!.maxConcurrent,
            queuedCount: 0,
            totalAgents: 1,
            maxAgents: store.getRun(created.run.id)!.maxAgents,
            maxDepthReached: 0,
            maxDepth: 2,
            totalTokensIn: 0,
            totalTokensOut: 0,
            totalCostUsd: 0,
            elapsedMs: 5_000,
            pendingHumanGate: null,
            bestProposal: null,
            mcpBaseUrl: null,
          }),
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
          updateGuardrails,
          pause: vi.fn(async () => {}),
          cancel: vi.fn(async () => {}),
        },
        initialRunId: created.run.id,
        cwd: tempDir,
        homeDir: tempDir,
        terminal,
        themeOptions: { color: 'none' },
        writeOutput: () => {},
        tickIntervalMs: 0,
      })

      bridge.start()
      terminal.sendInput('c')
      expect(bridge.app.isSettingsOverlayOpen()).toBe(true)

      // Edit Max concurrent (item 0): Enter -> 8 -> Enter
      terminal.sendInput('\r')
      terminal.sendInput('\u0015')
      terminal.sendInput('8')
      terminal.sendInput('\r')
      expect(updateGuardrails).toHaveBeenCalledWith({ maxConcurrent: 8 })
      expect(bridge.app.getState().maxConcurrent).toBe(8)

      // Save defaults via [s]
      terminal.sendInput('s')
      expect(existsSync(join(tempDir, '.sprawl', 'config.json'))).toBe(true)
      const loaded = loadRunConfig({
        cwd: tempDir,
        homeDir: tempDir,
        detectAvailable: () => ['agy'],
      })
      expect(loaded.maxConcurrent).toBe(8)

      // Esc closes overlay cleanly
      terminal.sendInput('\u001b')
      expect(bridge.app.isSettingsOverlayOpen()).toBe(false)
      bridge.stop(false)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('keeps cleared maxTime and maxCost cleared across settings reopen and [s] disk persistence', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sprawl-bridge-clear-'))
    try {
      mkdirSync(join(tempDir, '.sprawl'), { recursive: true })
      writeFileSync(
        join(tempDir, '.sprawl', 'config.json'),
        JSON.stringify({
          maxConcurrent: 4,
          maxAgents: 10,
          maxTime: '60m',
          maxCost: 25,
          verify: 'bun test',
          defaultPool: ['agy'],
        }),
        'utf8',
      )

      const store = createStore()
      const created = store.createRun({
        id: 'run-clear-caps',
        prompt: 'Clear runtime caps',
        mode: 'non-repo',
        rootPath: tempDir,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 10,
        maxConcurrent: 4,
        config: { maxTimeMs: 3_600_000, maxCost: 25 },
      })

      const config: ResolvedRunConfig = {
        branchFactor: 2,
        leadFraming: true,
        maxDepth: 2,
        maxAgents: 10,
        maxConcurrent: 4,
        maxTimeMs: 3_600_000,
        maxCost: 25,
        verify: 'bun test',
        verifyMode: 'pass-fail',
        direction: 'max',
        workspaceMode: 'sandbox',
        theme: 'auto',
        sandbox: false,
        headless: false,
        profiles: { agy: { name: 'agy', harness: 'agy' } },
        pool: {
          source: 'config',
          profiles: [{ name: 'agy', harness: 'agy' }],
          allProfiles: { agy: { name: 'agy', harness: 'agy' } },
        },
        sources: {},
      }

      const updateGuardrails = vi.fn(
        (patch: {
          maxConcurrent?: number
          maxAgents?: number
          maxTimeMs?: number | null
          maxCost?: number | null
        }) => {
          const current = store.getRun(created.run.id)!
          const nextConfig: Record<string, unknown> = { ...current.config }
          if (patch.maxTimeMs !== undefined) {
            nextConfig['maxTimeMs'] = patch.maxTimeMs
          }
          if (patch.maxCost !== undefined) {
            nextConfig['maxCost'] = patch.maxCost
          }
          return store.updateRunConfig(created.run.id, { config: nextConfig })
        },
      )

      const terminal = new VirtualTerminal({ columns: 120, rows: 30 })
      const bridge = new TuiOrchestratorBridge({
        store,
        orchestrator: {
          onEvent: () => () => {},
          getRunId: () => created.run.id,
          getPendingHumanGate: () => null,
          getSnapshot: () => ({
            run: store.getRun(created.run.id)!,
            agents: [],
            activeSlots: 1,
            maxConcurrent: 4,
            queuedCount: 0,
            totalAgents: 1,
            maxAgents: 10,
            maxDepthReached: 0,
            maxDepth: 2,
            totalTokensIn: 0,
            totalTokensOut: 0,
            totalCostUsd: 0,
            elapsedMs: 1_000,
            pendingHumanGate: null,
            bestProposal: null,
            mcpBaseUrl: null,
          }),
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
          updateGuardrails,
          pause: vi.fn(async () => {}),
          cancel: vi.fn(async () => {}),
        },
        initialRunId: created.run.id,
        config,
        cwd: tempDir,
        homeDir: tempDir,
        terminal,
        themeOptions: { color: 'none' },
        writeOutput: () => {},
        tickIntervalMs: 0,
      })

      bridge.start()
      expect(bridge.app.getState().settings?.maxTimeMs).toBe(3_600_000)
      expect(bridge.app.getState().settings?.maxCost).toBe(25)

      // Open Settings overlay, clear Max time (index 2) and Max cost (index 3) via "none"
      terminal.sendInput('c')
      terminal.sendInput('\u001b[B')
      terminal.sendInput('\u001b[B')
      terminal.sendInput('\r')
      terminal.sendInput('\u0015')
      for (const ch of 'none') {
        terminal.sendInput(ch)
      }
      terminal.sendInput('\r')

      terminal.sendInput('\u001b[B')
      terminal.sendInput('\r')
      terminal.sendInput('\u0015')
      for (const ch of 'none') {
        terminal.sendInput(ch)
      }
      terminal.sendInput('\r')

      expect(bridge.app.getState().settings?.maxTimeMs).toBeUndefined()
      expect(bridge.app.getState().settings?.maxCost).toBeUndefined()

      // Save defaults via [s] -> clears persisted maxTime/maxCost on disk while preserving verify
      terminal.sendInput('s')
      const persistedOnDisk = loadRunConfig({
        cwd: tempDir,
        homeDir: tempDir,
        detectAvailable: () => ['agy'],
      })
      expect(persistedOnDisk.maxTimeMs).toBeUndefined()
      expect(persistedOnDisk.maxCost).toBeUndefined()
      expect(persistedOnDisk.verify).toBe('bun test')

      // Close and reopen Settings overlay -> cleared caps must stay "none" (never revert to launch config)
      terminal.sendInput('\u001b')
      expect(bridge.app.isSettingsOverlayOpen()).toBe(false)
      terminal.sendInput('c')
      bridge.app.tui.renderNow()
      const reopenedPlain = stripTerminalSequences(bridge.app.tui.getScreenLines().join('\n'))
      expect(reopenedPlain).toContain('Max time')
      expect(reopenedPlain).not.toContain('60m')
      expect(reopenedPlain).not.toContain('$25')

      bridge.stop(false)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('sanitizes bloated HTML error outputs before storing in TUI stream entries and agent error reasons', () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-html-tui',
      prompt: 'Sanitize HTML errors in TUI',
      mode: 'non-repo',
      rootPath: '/tmp/html-tui',
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    store.createAgent({
      id: 'a1',
      runId: created.run.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'pi',
      harness: 'pi',
      status: 'failed',
      workspacePath: '/tmp/html-tui/a1',
      scopedChannelId: created.channels.rootScoped.id,
    })

    const listeners = new Set<OrchestratorEventListener>()
    const terminal = new VirtualTerminal({ columns: 100, rows: 24 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator: {
        onEvent(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        getRunId: () => created.run.id,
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
        pause: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
      },
      initialRunId: created.run.id,
      terminal,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      tickIntervalMs: 0,
    })

    bridge.start()
    const rawWafHtml = `403 <!DOCTYPE html><html><head><title>Unable to load site</title><style>${'div{color:red}'.repeat(1000)}</style></head><body><svg><path d="M0 0"/></svg><h1>Unable to load site</h1><footer>Ray ID: 0123456789abcdef</footer></body></html>`
    for (const listener of listeners) {
      listener({
        type: 'agent_output',
        runId: created.run.id,
        timestamp: '2026-12-31T00:05:00.000Z',
        agentId: 'a1',
        kind: 'error',
        text: rawWafHtml,
      })
    }

    const state = bridge.app.getState()
    expect(state.streamEntries).toHaveLength(1)
    expect(state.streamEntries[0]?.text).toContain('Unable to load site')
    expect(state.streamEntries[0]?.text).toContain('Ray ID: 0123456789abcdef')
    expect(state.streamEntries[0]?.text).not.toContain('<style>')
    expect(state.streamEntries[0]?.text).not.toContain('<svg>')
    expect(state.agents[0]?.errorReason).toContain('Unable to load site')
    expect(state.agents[0]?.errorReason).not.toContain('<style>')
    bridge.stop(false)
  })

  it('supports post-completion stay-open mode, dispatches follow-up action, re-enters live mode, and quits cleanly without pausing orchestrator', async () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-stay-open',
      prompt: 'Follow-up bridge test',
      mode: 'non-repo',
      rootPath: '/tmp/stay-open',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const a0 = store.createAgent({
      id: 'a0',
      runId: 'run-stay-open',
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Coord',
      profileName: 'agy',
      harness: 'agy',
      status: 'completed',
      workspacePath: '/tmp/stay-open/a0',
      scopedChannelId: created.channels.rootScoped.id,
    })
    const proposal = store.createProposal({
      id: 'prop-stay-1',
      runId: 'run-stay-open',
      agentId: 'a0',
      summary: 'Initial synthesis',
    })
    store.setRunWinnerProposal('run-stay-open', proposal.id)
    store.updateRunStatus('run-stay-open', 'completed')

    const pause = vi.fn(async () => {})
    const cancel = vi.fn(async () => {})
    const terminal = new VirtualTerminal({ columns: 120, rows: 30 })
    const printed: string[] = []

    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator: {
        onEvent: () => () => {},
        getRunId: () => 'run-stay-open',
        getPendingHumanGate: () => null,
        getSnapshot: () => ({
          run: store.getRun('run-stay-open')!,
          agents: store.listAgents('run-stay-open'),
          activeSlots: 0,
          maxConcurrent: 2,
          queuedCount: 0,
          totalAgents: 1,
          maxAgents: 6,
          maxDepthReached: 0,
          maxDepth: 2,
          totalTokensIn: 0,
          totalTokensOut: 0,
          totalCostUsd: 0,
          elapsedMs: 4_000,
          pendingHumanGate: null,
          bestProposal: proposal,
          mcpBaseUrl: null,
        }),
        steer: vi.fn(async () => {
          throw new Error('unused')
        }),
        pruneBranch: vi.fn(async () => []),
        expandAgent: vi.fn(async () => ({
          parent: a0,
          scopedChannel: created.channels.rootScoped,
          children: [],
          remainingAgentBudget: 4,
        })),
        acceptHumanGate: vi.fn(async () => {}),
        steerHumanGate: vi.fn(async () => {}),
        expandHumanGate: vi.fn(async () => ({
          parent: a0,
          scopedChannel: created.channels.rootScoped,
          children: [],
          remainingAgentBudget: 4,
        })),
        acceptCurrentBest: vi.fn(async () => {}),
        pause,
        cancel,
      },
      initialRunId: 'run-stay-open',
      terminal,
      themeOptions: { color: 'none' },
      writeOutput: (text) => printed.push(text),
      tickIntervalMs: 0,
    })

    bridge.start()
    const runResult = {
      run: store.getRun('run-stay-open')!,
      outcome: 'solved' as const,
      winnerProposal: proposal,
      winnerAgent: a0,
      promotion: null,
      reportPath: '/tmp/stay-open/SPRAWL_REPORT.md',
      stopReason: 'Solved wave 1',
      durationMs: 4_000,
    }

    bridge.enterPostCompletion(runResult)
    expect(bridge.isPostCompletionActive()).toBe(true)

    const waitFollowUp = bridge.waitForPostCompletionAction()
    terminal.sendInput('f')
    for (const ch of 'expand section 2') {
      terminal.sendInput(ch)
    }
    terminal.sendInput('\r')
    expect(await waitFollowUp).toEqual({ kind: 'follow-up', message: 'expand section 2' })

    // Re-enter live mode
    store.updateRunStatus('run-stay-open', 'running')
    bridge.beginFollowUp()
    expect(bridge.isPostCompletionActive()).toBe(false)
    expect(bridge.app.getState().completion).toBeNull()

    // Second completion -> user presses 'q' -> resolves quit without calling pause/cancel
    store.updateRunStatus('run-stay-open', 'completed')
    bridge.enterPostCompletion(runResult)
    const waitQuit = bridge.waitForPostCompletionAction()
    terminal.sendInput('q')
    expect(await waitQuit).toEqual({ kind: 'quit', reason: 'user_quit' })
    expect(pause).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()

    const banner = bridge.finish(runResult, true)
    expect(banner).toContain('SPRAWL COMPLETE · run-stay-open')
    expect(printed.join('')).toContain('SPRAWL COMPLETE · run-stay-open')
  })

  it('brings dedicated [5] Result tab into focus on enterPostCompletion() across narrow <80-col tree default, non-result tabs, and scrolled views, and returns off Result on beginFollowUp()', () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-view-complete',
      prompt: 'Verify post-completion view focus',
      mode: 'non-repo',
      rootPath: '/tmp/view-complete',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const a0 = store.createAgent({
      id: 'a0',
      runId: 'run-view-complete',
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Coord',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/view-complete/a0',
      scopedChannelId: created.channels.rootScoped.id,
    })
    for (let i = 1; i <= 12; i += 1) {
      store.postChannelMessage({
        runId: 'run-view-complete',
        channelId: created.channels.findings.id,
        senderAgentId: 'a0',
        senderLabel: 'a0',
        body: `Historical finding entry #${String(i)} with sufficient detail to fill the viewport height cleanly.`,
      })
    }
    const critic = store.createAgent({
      id: 'critic-view-1',
      runId: 'run-view-complete',
      depth: 0,
      role: 'critic',
      hypothesis: 'Critic',
      angle: 'Verify',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: '/tmp/view-complete/critic',
    })
    const proposal = store.createProposal({
      id: 'prop-view-1',
      runId: 'run-view-complete',
      agentId: 'a0',
      summary: 'Final verified answer visible at top',
    })
    store.recordProposalCriticVerdict(proposal.id, {
      criticAgentId: critic.id,
      verdict: 'approved',
      feedback: 'All synthesis evidence verified.',
    })

    const makeMockOrchestrator = () => ({
      onEvent: () => () => {},
      getRunId: () => 'run-view-complete',
      getPendingHumanGate: () => null,
      getSnapshot: () => ({
        run: store.getRun('run-view-complete')!,
        agents: store.listAgents('run-view-complete'),
        activeSlots: 0,
        maxConcurrent: 2,
        queuedCount: 0,
        totalAgents: 1,
        maxAgents: 6,
        maxDepthReached: 0,
        maxDepth: 2,
        totalTokensIn: 0,
        totalTokensOut: 0,
        totalCostUsd: 0,
        elapsedMs: 3_000,
        pendingHumanGate: null,
        bestProposal: proposal,
        mcpBaseUrl: null,
      }),
      steer: vi.fn(async () => {
        throw new Error('unused')
      }),
      pruneBranch: vi.fn(async () => []),
      expandAgent: vi.fn(async () => ({
        parent: a0,
        scopedChannel: created.channels.rootScoped,
        children: [],
        remainingAgentBudget: 5,
      })),
      acceptHumanGate: vi.fn(async () => {}),
      steerHumanGate: vi.fn(async () => {}),
      expandHumanGate: vi.fn(async () => ({
        parent: a0,
        scopedChannel: created.channels.rootScoped,
        children: [],
        remainingAgentBudget: 5,
      })),
      acceptCurrentBest: vi.fn(async () => {}),
      pause: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
    })

    // 1. Narrow 60-col viewport starts running on 'tree' pane -> enterPostCompletion switches to 'result' scrolled to top
    const narrowTerm = new VirtualTerminal({ columns: 60, rows: 24 })
    const narrowBridge = new TuiOrchestratorBridge({
      store,
      orchestrator: makeMockOrchestrator(),
      initialRunId: 'run-view-complete',
      terminal: narrowTerm,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      tickIntervalMs: 0,
    })
    narrowBridge.start()
    expect(narrowBridge.app.getNarrowPane()).toBe('tree')

    store.setRunWinnerProposal('run-view-complete', proposal.id)
    store.updateRunStatus('run-view-complete', 'completed')
    const completedRunResult = {
      run: store.getRun('run-view-complete')!,
      outcome: 'solved' as const,
      winnerProposal: store.getProposal(proposal.id)!,
      winnerAgent: a0,
      promotion: null,
      reportPath: '/tmp/view-complete/SPRAWL_REPORT.md',
      stopReason: 'Solved cleanly',
      durationMs: 3_000,
    }

    narrowBridge.enterPostCompletion(completedRunResult)
    narrowBridge.app.tui.renderNow()
    expect(narrowBridge.app.getNarrowPane()).toBe('result')
    expect(narrowBridge.app.getActiveTab()).toBe('result')
    expect(narrowBridge.app.getActiveInspectorScrollView().scrollTop).toBe(0)
    const narrowScreen = stripTerminalSequences(narrowBridge.app.tui.getScreenLines().join('\n'))
    expect(narrowScreen).toContain('RESULT · COMPLETE')
    expect(narrowScreen).toContain('Final verified answer visible at top')
    expect(narrowScreen).toContain('Follow up')
    narrowBridge.stop(false)

    // 2. Wide 120-col viewport starts running, switches to 'stream', completes -> enterPostCompletion switches to 'result' scrolled to top
    store.updateRunStatus('run-view-complete', 'running')
    const wideTerm = new VirtualTerminal({ columns: 120, rows: 24 })
    const wideBridge = new TuiOrchestratorBridge({
      store,
      orchestrator: makeMockOrchestrator(),
      initialRunId: 'run-view-complete',
      terminal: wideTerm,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      tickIntervalMs: 0,
    })
    wideBridge.start()
    wideBridge.app.getActiveInspectorScrollView().scrollBy(25)
    wideBridge.app.tui.renderNow()
    expect(wideBridge.app.getActiveInspectorScrollView().scrollTop).toBeGreaterThan(0)
    wideBridge.app.selectPane('stream')
    wideBridge.app.tui.renderNow()
    expect(wideBridge.app.getActiveTab()).toBe('stream')

    store.updateRunStatus('run-view-complete', 'completed')
    wideBridge.enterPostCompletion(completedRunResult)
    wideBridge.app.tui.renderNow()
    expect(wideBridge.app.getActiveTab()).toBe('result')
    expect(wideBridge.app.getActiveInspectorScrollView().scrollTop).toBe(0)
    const wideScreen = stripTerminalSequences(wideBridge.app.tui.getScreenLines().join('\n'))
    expect(wideScreen).toContain('RESULT · COMPLETE')
    expect(wideScreen).toContain('Final verified answer visible at top')
    expect(wideScreen).toContain('All synthesis evidence verified.')
    expect(wideScreen).toContain('Ask a0 a follow-up')

    // Transitioning into follow-up hides Result tab and returns to #findings cleanly
    store.updateRunStatus('run-view-complete', 'running')
    wideBridge.beginFollowUp()
    expect(wideBridge.app.getActiveTab()).toBe('findings')
    wideBridge.stop(false)
  })

  it('wires config.theme into ExposureRecordTui, auto-persists live theme globally while clearing stale project theme, and keeps project guardrail saves free of theme', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'sprawl-tui-bridge-theme-'))
    const projectDir = join(rootDir, 'project')
    const otherProjectDir = join(rootDir, 'other-project')
    const homeDir = join(rootDir, 'home')
    mkdirSync(join(projectDir, '.sprawl'), { recursive: true })
    mkdirSync(otherProjectDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    try {
      // Seed a stale theme key in project .sprawl/config.json to verify it is cleared on live Theme toggle
      writeFileSync(
        join(projectDir, '.sprawl', 'config.json'),
        JSON.stringify({ branchFactor: 3, theme: 'light', defaultPool: ['agy'] }, null, 2),
        'utf8',
      )

      const store = createStore()
      const created = store.createRun({
        id: 'run-theme-save',
        prompt: 'Test live theme persistence',
        mode: 'non-repo',
        rootPath: projectDir,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 10,
        maxConcurrent: 4,
      })
      const a0 = store.createAgent({
        id: 'a0',
        runId: 'run-theme-save',
        depth: 0,
        hypothesis: 'Root lead',
        angle: 'root',
        harness: 'agy',
        profileName: 'agy',
        workspacePath: projectDir,
        status: 'running',
        scopedChannelId: created.channels.rootScoped.id,
      })

      const orchestrator: TuiBridgeOptions['orchestrator'] = {
        onEvent: () => () => {},
        getRunId: () => 'run-theme-save',
        getSnapshot: () => ({
          run: store.getRun('run-theme-save')!,
          agents: store.listAgents('run-theme-save'),
          activeSlots: 1,
          maxConcurrent: 4,
          queuedCount: 0,
          totalAgents: 1,
          maxAgents: 10,
          maxDepthReached: 0,
          maxDepth: 2,
          totalTokensIn: 0,
          totalTokensOut: 0,
          totalCostUsd: 0,
          elapsedMs: 1_000,
          pendingHumanGate: null,
          bestProposal: null,
          mcpBaseUrl: null,
        }),
        getPendingHumanGate: () => null,
        steer: vi.fn(async () => {
          throw new Error('unused')
        }),
        pruneBranch: vi.fn(async () => []),
        expandAgent: vi.fn(async () => ({
          parent: a0,
          scopedChannel: created.channels.rootScoped,
          children: [],
          remainingAgentBudget: 9,
        })),
        acceptHumanGate: vi.fn(async () => {}),
        steerHumanGate: vi.fn(async () => {}),
        expandHumanGate: vi.fn(async () => ({
          parent: a0,
          scopedChannel: created.channels.rootScoped,
          children: [],
          remainingAgentBudget: 9,
        })),
        acceptCurrentBest: vi.fn(async () => {}),
        pause: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
      }

      const config: ResolvedRunConfig = {
        branchFactor: 2,
        leadFraming: true,
        maxDepth: 2,
        maxAgents: 10,
        maxConcurrent: 4,
        verifyMode: 'pass-fail',
        direction: 'max',
        workspaceMode: 'sandbox',
        theme: 'light',
        sandbox: false,
        headless: false,
        profiles: { agy: { name: 'agy', harness: 'agy' } },
        pool: {
          source: 'config',
          profiles: [{ name: 'agy', harness: 'agy' }],
          allProfiles: { agy: { name: 'agy', harness: 'agy' } },
        },
        sources: {},
      }

      const term = new VirtualTerminal({ columns: 120, rows: 30 })
      const bridge = new TuiOrchestratorBridge({
        store,
        orchestrator,
        initialRunId: 'run-theme-save',
        config,
        cwd: projectDir,
        homeDir,
        terminal: term,
        themeOptions: { color: 'truecolor', disableTerminalColorQuery: true },
        writeOutput: () => {},
        tickIntervalMs: 0,
      })

      bridge.start()
      expect(bridge.app.getThemePreference()).toBe('light')
      expect(bridge.app.getThemeAppearance()).toBe('light')

      // Open Settings overlay -> down x5 to Theme -> Space cycles light -> auto -> dark (auto-persists globally immediately!)
      term.sendInput('c')
      for (let i = 0; i < 5; i += 1) {
        term.sendInput('\u001b[B')
      }
      term.sendInput(' ') // light -> auto
      term.sendInput(' ') // auto -> dark
      expect(bridge.app.getThemePreference()).toBe('dark')
      expect(bridge.app.getThemeAppearance()).toBe('dark')

      // Theme persisted globally to ~/.sprawl/config.json and stale project theme was cleared
      const globalRaw = readConfigFile(join(homeDir, '.sprawl', 'config.json'))
      expect(globalRaw?.theme).toBe('dark')
      const projectRawAfterTheme = readConfigFile(join(projectDir, '.sprawl', 'config.json'))
      expect(projectRawAfterTheme?.theme).toBeUndefined()
      expect(projectRawAfterTheme?.branchFactor).toBe(3)

      // Saving project guardrails via [s] does NOT re-introduce theme into project .sprawl/config.json
      term.sendInput('s')
      const projectRawAfterSave = readConfigFile(join(projectDir, '.sprawl', 'config.json'))
      expect(projectRawAfterSave?.theme).toBeUndefined()
      expect(projectRawAfterSave?.maxConcurrent).toBe(4)

      // Reloading in BOTH the same project and a completely different directory gets theme: 'dark'
      const reloadedSame = loadRunConfig({
        cwd: projectDir,
        homeDir,
        detectAvailable: () => ['agy'],
      })
      const reloadedOther = loadRunConfig({
        cwd: otherProjectDir,
        homeDir,
        detectAvailable: () => ['agy'],
      })
      expect(reloadedSame.theme).toBe('dark')
      expect(reloadedOther.theme).toBe('dark')
      bridge.stop(false)
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  it('coalesces live assistant_text deltas, pairs structured tool calls, records system milestones, and toggles verbose output via v on Stream tab', () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-live-stream',
      prompt: 'Stream harness-style output live',
      mode: 'repo',
      rootPath: '/tmp/live-stream',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const a1 = store.createAgent({
      id: 'a1',
      runId: created.run.id,
      depth: 0,
      hypothesis: 'Structured stream test',
      angle: 'Stream',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/live-stream/a1',
      scopedChannelId: created.channels.rootScoped.id,
    })
    const a1Child = store.createAgent({
      id: 'a1.1',
      runId: created.run.id,
      parentId: a1.id,
      depth: 1,
      hypothesis: 'Child branch',
      angle: 'Sub-angle',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: '/tmp/live-stream/a1.1',
      scopedChannelId: created.channels.rootScoped.id,
    })
    const proposal = store.createProposal({
      id: 'prop-stream-1',
      runId: created.run.id,
      agentId: a1.id,
      summary: 'Stream formatting fix',
    })

    const listeners = new Set<OrchestratorEventListener>()
    const terminal = new VirtualTerminal({ columns: 120, rows: 30 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator: {
        onEvent(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        getRunId: () => created.run.id,
        getPendingHumanGate: () => null,
        getSnapshot: () => ({
          run: store.getRun(created.run.id)!,
          agents: store.listAgents(created.run.id),
          activeSlots: 1,
          maxConcurrent: 2,
          queuedCount: 0,
          totalAgents: 2,
          maxAgents: 6,
          maxDepthReached: 1,
          maxDepth: 2,
          totalTokensIn: 0,
          totalTokensOut: 0,
          totalCostUsd: 0,
          elapsedMs: 5_000,
          pendingHumanGate: null,
          bestProposal: null,
          mcpBaseUrl: null,
        }),
        steer: vi.fn(async () => {
          throw new Error('unused')
        }),
        pruneBranch: vi.fn(async () => []),
        expandAgent: vi.fn(async () => ({
          parent: a1,
          scopedChannel: created.channels.rootScoped,
          children: [],
          remainingAgentBudget: 4,
        })),
        acceptHumanGate: vi.fn(async () => {}),
        steerHumanGate: vi.fn(async () => {}),
        expandHumanGate: vi.fn(async () => ({
          parent: a1,
          scopedChannel: created.channels.rootScoped,
          children: [],
          remainingAgentBudget: 4,
        })),
        acceptCurrentBest: vi.fn(async () => {}),
        pause: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
      },
      initialRunId: created.run.id,
      terminal,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      tickIntervalMs: 0,
    })

    const emit = (event: OrchestratorEvent) => {
      for (const listener of listeners) {
        listener(event)
      }
    }

    bridge.start()
    bridge.app.selectAgent('a1')
    bridge.app.selectPane('stream')

    // Stream 3 consecutive text deltas -> coalesced into 1 StreamEntryView in bridge!
    emit({
      type: 'agent_output',
      runId: created.run.id,
      timestamp: '2026-12-31T06:00:01.000Z',
      agentId: 'a1',
      kind: 'text',
      text: 'Analyzing ',
      turnNumber: 1,
    })
    emit({
      type: 'agent_output',
      runId: created.run.id,
      timestamp: '2026-12-31T06:00:01.200Z',
      agentId: 'a1',
      kind: 'text',
      text: '`stream-view.ts` ',
      turnNumber: 1,
    })
    emit({
      type: 'agent_output',
      runId: created.run.id,
      timestamp: '2026-12-31T06:00:01.400Z',
      agentId: 'a1',
      kind: 'text',
      text: 'now.',
      turnNumber: 1,
    })

    expect(bridge.app.getState().streamEntries).toHaveLength(1)
    expect(bridge.app.getState().streamEntries[0]).toMatchObject({
      eventKind: 'assistant_text',
      text: 'Analyzing `stream-view.ts` now.',
    })

    // Emit tool_call + multi-line tool_result + turn_completed + children_spawned + critic evaluation
    const multiLineOut = Array.from(
      { length: 10 },
      (_, i) => `test case ${String(i + 1)} passed`,
    ).join('\n')
    emit({
      type: 'agent_output',
      runId: created.run.id,
      timestamp: '2026-12-31T06:00:02.000Z',
      agentId: 'a1',
      kind: 'tool_call',
      toolCallId: 'call-99',
      toolName: 'bash',
      toolArgs: { command: 'bun run test' },
      toolSummary: 'bun run test',
      text: 'bash bun run test',
      turnNumber: 1,
    })
    emit({
      type: 'agent_output',
      runId: created.run.id,
      timestamp: '2026-12-31T06:00:03.000Z',
      agentId: 'a1',
      kind: 'tool_result',
      toolCallId: 'call-99',
      toolName: 'bash',
      toolOutput: multiLineOut,
      toolSummary: '10 lines · 200 B',
      isError: false,
      text: '10 lines · 200 B',
      turnNumber: 1,
    })
    emit({
      type: 'agent_turn_completed',
      runId: created.run.id,
      timestamp: '2026-12-31T06:00:04.000Z',
      agentId: 'a1',
      turnCount: 1,
    })
    emit({
      type: 'children_spawned',
      runId: created.run.id,
      timestamp: '2026-12-31T06:00:05.000Z',
      parentId: 'a1',
      scopedChannelId: created.channels.rootScoped.id,
      children: [a1Child],
      source: 'agent',
    })
    emit({
      type: 'proposal_evaluated',
      runId: created.run.id,
      timestamp: '2026-12-31T06:00:06.000Z',
      proposal,
      mode: 'critic',
      criticResult: {
        outcome: 'approved',
        verdict: 'approved',
        proposal,
        criticAgent: a1Child,
        selectedProfile: { name: 'claude', harness: 'claude' },
        diversified: true,
        selectionReason: 'different_harness',
        parsedVerdict: {
          verdict: 'approved',
          critique: 'Clean structured output.',
          issues: [],
          strengths: ['Clean layout'],
          confidence: 0.95,
        },
        feedback: 'Clean structured output.',
        rawResponse: '{"verdict":"approved"}',
        advanceToHumanGate: true,
        wakeProposer: false,
        proposerFeedback: null,
        error: null,
        durationMs: 250,
      },
    })

    const compactFrame = bridge.app.renderFrame(120, 30).map(stripTerminalSequences).join('\n')
    expect(compactFrame).toContain('Analyzing stream-view.ts now.')
    expect(compactFrame).toContain('✓ bash')
    expect(compactFrame).toContain('bun run test')
    expect(compactFrame).toContain('test case 1 passed')
    expect(compactFrame).not.toContain('test case 9 passed')
    expect(compactFrame).toContain('Turn 1 completed')
    expect(compactFrame).toContain('Spawned 1 child: a1.1')
    expect(compactFrame).toContain('Critic APPROVED — Clean structured output.')

    // Press 'v' on Stream tab to expand tool output previews
    terminal.sendInput('v')
    expect(bridge.app.isStreamVerbose()).toBe(true)
    const verboseFrame = bridge.app.renderFrame(120, 30).map(stripTerminalSequences).join('\n')
    expect(verboseFrame).toContain('Verbose')
    expect(verboseFrame).toContain('test case 9 passed')

    bridge.stop(false)
  })

  it('preserves >4 KB JSON tool output metadata and original size trailer without double-truncating on the live path', async () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-live-big-json',
      prompt: 'Live >4 KB JSON tool output test',
      mode: 'non-repo',
      rootPath: '/tmp/live-big-json',
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    const a1 = store.createAgent({
      id: 'a1',
      runId: created.run.id,
      depth: 0,
      hypothesis: 'Inspect large JSON output',
      angle: 'json',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: '/tmp/live-big-json/a1',
      scopedChannelId: created.channels.rootScoped.id,
    })

    const listeners = new Set<(event: OrchestratorEvent) => void>()
    const terminal = new VirtualTerminal({ columns: 120, rows: 30 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator: {
        onEvent: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        getRunId: () => created.run.id,
        getPendingHumanGate: () => null,
        getSnapshot: () => {
          throw new Error('not started')
        },
        steer: vi.fn(async () => {
          throw new Error('unused')
        }),
        pruneBranch: vi.fn(async () => []),
        expandAgent: vi.fn(async () => ({
          parent: a1,
          scopedChannel: created.channels.rootScoped,
          children: [],
          remainingAgentBudget: 4,
        })),
        acceptHumanGate: vi.fn(async () => {}),
        steerHumanGate: vi.fn(async () => {}),
        expandHumanGate: vi.fn(async () => ({
          parent: a1,
          scopedChannel: created.channels.rootScoped,
          children: [],
          remainingAgentBudget: 4,
        })),
        acceptCurrentBest: vi.fn(async () => {}),
        pause: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
      },
      initialRunId: created.run.id,
      terminal,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      tickIntervalMs: 0,
    })

    const emit = (event: OrchestratorEvent) => {
      for (const listener of listeners) {
        listener(event)
      }
    }

    bridge.start()
    bridge.app.selectAgent('a1')
    bridge.app.selectPane('stream')

    const { normalizeToolResultStreamPayload } = await import('@/adapters/tool-summary')
    const largeJson = JSON.stringify({
      rows: Array.from({ length: 240 }, (_, i) => ({
        id: i,
        marker: `live-json-secret-${String(i)}`,
      })),
    })
    const runnerNormalized = normalizeToolResultStreamPayload({
      toolCallId: 'tc-json-1',
      toolName: 'query_metrics',
      toolOutput: largeJson,
      isError: false,
    })

    emit({
      type: 'agent_output',
      runId: created.run.id,
      timestamp: '2026-12-31T06:01:00.000Z',
      agentId: 'a1',
      kind: 'tool_call',
      toolCallId: 'tc-json-1',
      toolName: 'query_metrics',
      toolSummary: 'metrics.json',
      text: 'query_metrics metrics.json',
      turnNumber: 1,
    })
    emit({
      type: 'agent_output',
      runId: created.run.id,
      timestamp: '2026-12-31T06:01:01.000Z',
      agentId: 'a1',
      kind: 'tool_result',
      ...runnerNormalized,
      turnNumber: 1,
    })

    const resultEntry = bridge.app.getState().streamEntries[1]
    expect(resultEntry?.toolOutputIsJson).toBe(true)
    expect(resultEntry?.toolSummary).toBe(runnerNormalized.toolSummary)
    expect(resultEntry?.toolOutput).toBe(runnerNormalized.toolOutput)
    expect(resultEntry?.toolOutput).toContain(`${runnerNormalized.toolSummary} total)`)
    expect(resultEntry?.toolOutput).not.toContain('4.0 KB total)')

    const compactFrame = bridge.app.renderFrame(120, 30).map(stripTerminalSequences).join('\n')
    expect(compactFrame).toContain(`JSON output (${runnerNormalized.toolSummary}) · [v] expand`)
    expect(compactFrame).not.toContain('live-json-secret-0')

    bridge.stop(false)
  })

  it('routes post-completion [n] Launcher and mid-run [n]+[y] pause confirmation through TuiOrchestratorBridge', async () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-bridge-launcher',
      prompt: 'Test return to launcher via bridge',
      mode: 'non-repo',
      rootPath: '/tmp/bridge-launcher',
      branchFactor: 1,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    const a0 = store.createAgent({
      id: 'a0',
      runId: created.run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Coord',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/bridge-launcher/a0',
      scopedChannelId: created.channels.rootScoped.id,
    })

    const pauseFn = vi.fn(async (_reason?: string) => {})
    const cancelFn = vi.fn(async (_reason?: string) => {})
    const orchestrator: TuiBridgeOptions['orchestrator'] = {
      onEvent: () => () => {},
      getRunId: () => created.run.id,
      getPendingHumanGate: () => null,
      getSnapshot: () => ({
        run: store.getRun(created.run.id)!,
        agents: store.listAgents(created.run.id),
        activeSlots: 1,
        maxConcurrent: 2,
        queuedCount: 0,
        totalAgents: 1,
        maxAgents: 4,
        maxDepthReached: 0,
        maxDepth: 1,
        totalTokensIn: 0,
        totalTokensOut: 0,
        totalCostUsd: 0,
        elapsedMs: 1_000,
        pendingHumanGate: null,
        bestProposal: null,
        mcpBaseUrl: null,
      }),
      steer: vi.fn(async () => {
        throw new Error('unused')
      }),
      pruneBranch: vi.fn(async () => []),
      expandAgent: vi.fn(async () => ({
        parent: a0,
        scopedChannel: created.channels.rootScoped,
        children: [],
        remainingAgentBudget: 3,
      })),
      acceptHumanGate: vi.fn(async () => {}),
      steerHumanGate: vi.fn(async () => {}),
      expandHumanGate: vi.fn(async () => ({
        parent: a0,
        scopedChannel: created.channels.rootScoped,
        children: [],
        remainingAgentBudget: 3,
      })),
      acceptCurrentBest: vi.fn(async () => {}),
      pause: pauseFn,
      cancel: cancelFn,
    }

    // 1. Mid-run: n -> Esc does NOT pause; n -> y pauses via orchestrator.pause and sets navigationAction = 'launcher'
    const liveTerm = new VirtualTerminal({ columns: 120, rows: 28 })
    const liveBridge = new TuiOrchestratorBridge({
      store,
      orchestrator,
      initialRunId: created.run.id,
      terminal: liveTerm,
      canReturnToLauncher: true,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      tickIntervalMs: 0,
    })
    liveBridge.start()
    expect(liveBridge.app.getState().canReturnToLauncher).toBe(true)

    liveTerm.sendInput('n')
    expect(liveBridge.app.isReturnConfirmOpen()).toBe(true)
    liveTerm.sendInput('\u001b')
    expect(liveBridge.app.isReturnConfirmOpen()).toBe(false)
    expect(pauseFn).not.toHaveBeenCalled()
    expect(liveBridge.getNavigationAction()).toBeNull()

    liveTerm.sendInput('n')
    liveTerm.sendInput('y')
    await Promise.resolve()
    expect(pauseFn).toHaveBeenCalledWith('Paused by user to return to Launcher')
    expect(cancelFn).not.toHaveBeenCalled()
    expect(liveBridge.getNavigationAction()).toBe('launcher')
    liveBridge.stop(false)

    // 2. Post-completion: n resolves waitForPostCompletionAction with { kind: 'launcher' } without calling pause
    pauseFn.mockClear()
    store.updateRunStatus(created.run.id, 'completed')
    const postTerm = new VirtualTerminal({ columns: 120, rows: 28 })
    const postBridge = new TuiOrchestratorBridge({
      store,
      orchestrator,
      initialRunId: created.run.id,
      terminal: postTerm,
      canReturnToLauncher: true,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      tickIntervalMs: 0,
    })
    postBridge.start()
    postBridge.enterPostCompletion({
      run: store.getRun(created.run.id)!,
      outcome: 'solved',
      winnerProposal: null,
      winnerAgent: a0,
      promotion: null,
      reportPath: null,
      stopReason: 'Solved cleanly',
      durationMs: 1_000,
    })

    const actionPromise = postBridge.waitForPostCompletionAction()
    postTerm.sendInput('n')
    const action = await actionPromise
    expect(action).toEqual({ kind: 'launcher' })
    expect(postBridge.getNavigationAction()).toBe('launcher')
    expect(pauseFn).not.toHaveBeenCalled()

    // beginFollowUp resets navigationAction cleanly
    store.updateRunStatus(created.run.id, 'running')
    postBridge.beginFollowUp()
    expect(postBridge.getNavigationAction()).toBeNull()
    postBridge.stop(false)
  })

  it('clears stale stalledAgents entries and urgency banners when workers transition to completed or pruned', () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-bridge-clear-stalls',
      prompt: 'Clear stalls on completed/pruned transitions',
      mode: 'non-repo',
      rootPath: '/tmp/bridge-clear-stalls',
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 4,
    })

    store.createAgent({
      id: 'a0',
      runId: created.run.id,
      depth: 0,
      hypothesis: 'Root lead',
      angle: 'Coord',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/a0',
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: created.run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Specialist track 1',
      angle: 'Angle 1',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a1',
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a2',
      runId: created.run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Specialist track 2',
      angle: 'Angle 2',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a2',
      scopedChannelId: created.channels.rootScoped.id,
    })

    const listeners = new Set<(event: OrchestratorEvent) => void>()
    const terminal = new VirtualTerminal({ columns: 120, rows: 30 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator: {
        onEvent: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        getRunId: () => created.run.id,
        getPendingHumanGate: () => null,
        getSnapshot: () => ({
          run: store.getRun(created.run.id)!,
          agents: store.listAgents(created.run.id),
          activeSlots: 1,
          maxConcurrent: 4,
          queuedCount: 0,
          totalAgents: 3,
          maxAgents: 8,
          maxDepthReached: 1,
          maxDepth: 2,
          totalTokensIn: 0,
          totalTokensOut: 0,
          totalCostUsd: 0,
          elapsedMs: 1_000,
          pendingHumanGate: null,
          bestProposal: null,
          mcpBaseUrl: null,
        }),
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
        pause: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
      },
      initialRunId: created.run.id,
      terminal,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      tickIntervalMs: 0,
    })

    const emit = (event: OrchestratorEvent) => {
      for (const listener of listeners) {
        listener(event)
      }
    }

    bridge.start()

    // Flag both a1 and a2 as stalled
    emit({
      type: 'watchdog_stall_detected',
      runId: created.run.id,
      timestamp: '2026-12-31T08:00:00.000Z',
      agentId: 'a1',
      reason: 'time_budget_exceeded',
      action: 'wake_parent',
    })
    emit({
      type: 'watchdog_stall_detected',
      runId: created.run.id,
      timestamp: '2026-12-31T08:00:01.000Z',
      agentId: 'a2',
      reason: 'time_budget_exceeded',
      action: 'wake_parent',
    })
    expect(bridge.app.getState().urgency?.kind).toBe('critical_stall')

    // Transition a1 to completed via branch_completed -> clears a1 stall cleanly
    store.transitionAgentStatus('a1', 'completed')
    emit({
      type: 'branch_completed',
      runId: created.run.id,
      timestamp: '2026-12-31T08:00:02.000Z',
      callerAgentId: 'a0',
      parentAgentId: 'a0',
      targetAgentId: 'a1',
      completedAgentIds: ['a1'],
      summary: 'Integrated findings',
    })
    const afterA1Complete = bridge.app.getState()
    const a1Node = afterA1Complete.agents.find((agent) => agent.id === 'a1')
    expect(a1Node?.status).toBe('completed')
    expect(a1Node?.isStalled).toBeUndefined()
    expect(afterA1Complete.urgency?.agentId).toBe('a2')

    // Transition a2 to pruned via agent_status_changed -> clears remaining stall & urgency banner
    const prunedA2 = store.transitionAgentStatus('a2', 'pruned')
    emit({
      type: 'agent_status_changed',
      runId: created.run.id,
      timestamp: '2026-12-31T08:00:03.000Z',
      agent: prunedA2,
      previousStatus: 'sleeping',
    })
    const afterA2Pruned = bridge.app.getState()
    const a2Node = afterA2Pruned.agents.find((agent) => agent.id === 'a2')
    expect(a2Node?.status).toBe('pruned')
    expect(a2Node?.isStalled).toBeUndefined()
    expect(afterA2Pruned.urgency).toBeNull()

    // Late watchdog_stall_detected for already-completed a1 is ignored
    emit({
      type: 'watchdog_stall_detected',
      runId: created.run.id,
      timestamp: '2026-12-31T08:00:04.000Z',
      agentId: 'a1',
      reason: 'time_budget_exceeded',
      action: 'wake_parent',
    })
    expect(bridge.app.getState().urgency).toBeNull()
    expect(
      bridge.app.getState().agents.find((agent) => agent.id === 'a1')?.isStalled,
    ).toBeUndefined()

    bridge.stop(false)
  })
})
