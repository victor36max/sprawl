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
    const acceptedProposal = store.recordProposalHumanDecision(proposal.id, 'accepted')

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
    const pause = vi.fn(async () => {})
    const cancel = vi.fn(async () => {})

    const orchestrator = {
      onEvent(listener: OrchestratorEventListener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      getRunId: () => 'run-tui',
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
          mcpBaseUrl: 'http://127.0.0.1:4321',
        }
      },
      steer,
      pruneBranch,
      expandAgent,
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

    // Composer is focused by default: typing goes straight in and Enter submits via fallback steer
    for (const ch of '@global Focus on tail latency') {
      terminal.sendInput(ch)
    }
    terminal.sendInput('\r')
    expect(steer).toHaveBeenCalledWith({ scope: 'global' }, 'Focus on tail latency')

    // Switch to Nav mode via Tab, then trigger expand via 'x'
    terminal.sendInput('\t')
    terminal.sendInput('x')
    expect(expandAgent).toHaveBeenCalledWith('a1')

    const banner = bridge.finish(
      {
        run: store.getRun('run-tui')!,
        outcome: 'accepted',
        winnerProposal: acceptedProposal,
        winnerAgent: a1,
        promotion: {
          mode: 'non-repo',
          outputDir: '/tmp/out',
          reportPath: '/tmp/out/SPRAWL_REPORT.md',
          resultReportPath: '/tmp/run/result/SPRAWL_REPORT.md',
          exportedArtifacts: [],
        },
        reportPath: '/tmp/out/SPRAWL_REPORT.md',
        stopReason: 'Lead agent delivered final solution',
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
    terminal.sendInput('\t')
    terminal.sendInput('q')
    expect(bridge.getQuitReason()).toBe('user_quit')
    expect(pause).toHaveBeenCalledTimes(1)
    expect(cancel).not.toHaveBeenCalled()
    bridge.detach()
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
        getSnapshot: () => {
          throw new Error('not started')
        },
        steer: vi.fn(async () => {
          throw new Error('unused')
        }),
        pruneBranch: vi.fn(async () => []),
        expandAgent,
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

    // Switch to Nav mode via Tab before pressing x
    terminal.sendInput('\t')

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
            mcpBaseUrl: null,
          }),
          steer: vi.fn(async () => {
            throw new Error('unused')
          }),
          pruneBranch: vi.fn(async () => []),
          expandAgent: vi.fn(async () => {
            throw new Error('unused')
          }),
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
      terminal.sendInput('\t')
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
          output: './out',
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
        maxDepth: 2,
        maxAgents: 10,
        maxConcurrent: 4,
        maxTimeMs: 3_600_000,
        maxCost: 25,
        output: './out',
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
            mcpBaseUrl: null,
          }),
          steer: vi.fn(async () => {
            throw new Error('unused')
          }),
          pruneBranch: vi.fn(async () => []),
          expandAgent: vi.fn(async () => {
            throw new Error('unused')
          }),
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

      // Switch to Nav mode via Tab, open Settings overlay, clear Max time (index 2) and Max cost (index 3) via "none"
      terminal.sendInput('\t')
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

      // Save defaults via [s] -> clears persisted maxTime/maxCost on disk while preserving output
      terminal.sendInput('s')
      const persistedOnDisk = loadRunConfig({
        cwd: tempDir,
        homeDir: tempDir,
        detectAvailable: () => ['agy'],
      })
      expect(persistedOnDisk.maxTimeMs).toBeUndefined()
      expect(persistedOnDisk.maxCost).toBeUndefined()
      expect(persistedOnDisk.output).toBe('./out')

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

    // Second completion -> switch to Nav mode via Tab -> press 'q' -> resolves quit without calling pause/cancel
    store.updateRunStatus('run-stay-open', 'completed')
    bridge.enterPostCompletion(runResult)
    const waitQuit = bridge.waitForPostCompletionAction()
    terminal.sendInput('\t')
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
    const proposal = store.createProposal({
      id: 'prop-view-1',
      runId: 'run-view-complete',
      agentId: 'a0',
      summary: 'Final verified answer visible at top',
    })
    store.recordProposalHumanDecision(proposal.id, 'accepted')

    const makeMockOrchestrator = () => ({
      onEvent: () => () => {},
      getRunId: () => 'run-view-complete',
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
    expect(narrowBridge.app.getNarrowPane()).toBe('channel')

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
    wideBridge.app.selectPane('findings')
    wideBridge.app.tui.renderNow()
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
    expect(wideScreen).toContain('Ask a0 a follow-up')

    // Transitioning into follow-up hides Result tab and returns to [1] Chat cleanly
    store.updateRunStatus('run-view-complete', 'running')
    wideBridge.beginFollowUp()
    expect(wideBridge.app.getActiveTab()).toBe('channel')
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
          remainingAgentBudget: 9,
        })),
        pause: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
      }

      const config: ResolvedRunConfig = {
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 10,
        maxConcurrent: 4,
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

      // Switch to Nav mode via Tab -> Open Settings overlay -> down x5 to Theme -> Space cycles light -> auto -> dark (auto-persists globally immediately!)
      term.sendInput('\t')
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
      verdict: 'accepted',
    })

    const compactFrame = bridge.app.renderFrame(120, 30).map(stripTerminalSequences).join('\n')
    expect(compactFrame).toContain('Analyzing stream-view.ts now.')
    expect(compactFrame).toContain('✓ bash')
    expect(compactFrame).toContain('bun run test')
    expect(compactFrame).toContain('test case 1 passed')
    expect(compactFrame).not.toContain('test case 9 passed')
    expect(compactFrame).toContain('Turn 1 completed')
    expect(compactFrame).toContain('Spawned 1 child: a1.1')
    expect(compactFrame).toContain('Accepted deliverable prop-stream-1')

    // Switch to Nav mode via Tab, then press 'v' on Stream tab to expand tool output previews
    terminal.sendInput('\t')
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

    liveTerm.sendInput('\t')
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
    postTerm.sendInput('\t')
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
          mcpBaseUrl: null,
        }),
        steer: vi.fn(async () => {
          throw new Error('unused')
        }),
        pruneBranch: vi.fn(async () => []),
        expandAgent: vi.fn(async () => {
          throw new Error('unused')
        }),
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

  it('tracks live thinking/tool phases across events, renders Stream/Channel live strips on steer & follow-up, and clears activity on settle/post-completion', () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-live-cadence',
      prompt: 'Verify live cadence bridge lifecycle',
      mode: 'non-repo',
      rootPath: '/tmp/live-cadence',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    let now = Date.parse('2026-12-31T10:00:00.000Z')
    const a0 = store.createAgent({
      id: 'a0',
      runId: created.run.id,
      depth: 0,
      hypothesis: 'Lead agent',
      angle: 'Coord',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/live-cadence/a0',
      scopedChannelId: created.channels.rootScoped.id,
    })

    const listeners = new Set<(event: OrchestratorEvent) => void>()
    const emit = (event: OrchestratorEvent) => {
      for (const listener of listeners) {
        listener(event)
      }
    }

    const terminal = new VirtualTerminal({ columns: 120, rows: 24 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator: {
        onEvent: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        getRunId: () => created.run.id,
        getSnapshot: () => ({
          run: store.getRun(created.run.id)!,
          agents: store.listAgents(created.run.id),
          activeSlots: store.listAgents(created.run.id).filter((a) => a.status === 'running')
            .length,
          maxConcurrent: 2,
          queuedCount: 0,
          totalAgents: 1,
          maxAgents: 6,
          maxDepthReached: 0,
          maxDepth: 2,
          totalTokensIn: 0,
          totalTokensOut: 0,
          totalCostUsd: 0,
          elapsedMs: 18_000,
          mcpBaseUrl: null,
        }),
        steer: vi.fn(async () => {
          const msg = store.postChannelMessage({
            runId: created.run.id,
            channelId: created.channels.global.id,
            senderAgentId: null,
            senderLabel: 'human',
            body: 'Check timeout recovery too',
          })
          return msg
        }),
        pruneBranch: vi.fn(async () => []),
        expandAgent: vi.fn(async () => ({
          parent: a0,
          scopedChannel: created.channels.rootScoped,
          children: [],
          remainingAgentBudget: 5,
        })),
        pause: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
      },
      initialRunId: created.run.id,
      terminal,
      themeOptions: { color: 'none', env: { SPRAWL_REDUCED_MOTION: '1' } },
      writeOutput: () => {},
      nowMs: () => now,
      tickIntervalMs: 0,
    })

    bridge.start()

    // 1. Agent enters running -> Thinking phase with elapsed seconds
    emit({
      type: 'agent_status_changed',
      runId: created.run.id,
      timestamp: new Date(now).toISOString(),
      agent: a0,
      previousStatus: 'queued',
    })
    now += 14_000
    bridge.sync()
    bridge.app.selectPane('stream')
    bridge.app.tui.renderNow()
    expect(bridge.app.tui.getScreenLines().map(stripTerminalSequences).join('\n')).toContain(
      '▒ Thinking… · 14s',
    )

    // 2. tool_call -> Stream footer switches to Running <toolName> (<target>)
    emit({
      type: 'agent_output',
      runId: created.run.id,
      timestamp: new Date(now).toISOString(),
      agentId: 'a0',
      kind: 'tool_call',
      toolCallId: 'call-1',
      toolName: 'bash',
      toolArgs: { command: 'bun run test' },
      text: 'bash bun run test',
    })
    now += 11_000
    bridge.sync()
    bridge.app.tui.renderNow()
    expect(bridge.app.tui.getScreenLines().map(stripTerminalSequences).join('\n')).toContain(
      '▓ Running bash (bun run test) · 11s',
    )

    // 3. tool_result -> Stream returns to Thinking (0s), Channel keeps cumulative working elapsed (25s)
    emit({
      type: 'agent_output',
      runId: created.run.id,
      timestamp: new Date(now).toISOString(),
      agentId: 'a0',
      kind: 'tool_result',
      toolCallId: 'call-1',
      toolName: 'bash',
      toolOutput: 'ok',
      text: 'ok',
    })
    bridge.app.tui.renderNow()
    expect(bridge.app.tui.getScreenLines().map(stripTerminalSequences).join('\n')).toContain(
      '▒ Thinking… · 0s',
    )

    // 4. Channel view shows live working status row right after steering/follow-up messages
    store.postChannelMessage({
      runId: created.run.id,
      channelId: created.channels.rootScoped.id,
      senderAgentId: null,
      senderLabel: 'human',
      body: 'Follow up with extra tests',
      metadata: { kind: 'human_follow_up' },
    })
    bridge.sync()
    bridge.app.selectPane('channel')
    bridge.app.tui.renderNow()
    const channelPlain = bridge.app.tui.getScreenLines().map(stripTerminalSequences).join('\n')
    expect(channelPlain).toContain('Follow up with extra tests')
    expect(channelPlain).toContain('▒ a0 [pi] working · 25s · [4] Stream to watch live')

    // 5. Completing run clears live activity and hides strips
    const completedA0 = store.transitionAgentStatus('a0', 'completed')
    store.updateRunStatus(created.run.id, 'completed')
    emit({
      type: 'agent_status_changed',
      runId: created.run.id,
      timestamp: new Date(now).toISOString(),
      agent: completedA0,
      previousStatus: 'running',
    })
    const proposal = store.createProposal({
      id: 'prop-live-1',
      runId: created.run.id,
      agentId: 'a0',
      summary: 'All verified.',
    })
    bridge.enterPostCompletion({
      run: store.getRun(created.run.id)!,
      outcome: 'solved',
      winnerProposal: proposal,
      winnerAgent: completedA0,
      promotion: null,
      reportPath: null,
      stopReason: 'Solved',
      durationMs: 25_000,
    })
    expect(bridge.app.getState().agents[0]?.liveActivity).toBeUndefined()
    bridge.app.selectPane('channel')
    bridge.app.tui.renderNow()
    expect(bridge.app.tui.getScreenLines().map(stripTerminalSequences).join('\n')).not.toContain(
      'working ·',
    )

    bridge.stop(false)
  })

  it('routes continuous Composer messages with optimistic echo, Esc interruptLead, Esc x2 stopAllActive, and deliverable_ready checkpoints', async () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-bridge-continuous',
      prompt: 'Continuous chat lifecycle',
      mode: 'repo',
      rootPath: '/tmp/cont',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 3,
    })
    const a0 = store.createAgent({
      id: 'a0',
      runId: created.run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Coord',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/cont/a0',
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: created.run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Child 1',
      angle: 'A1',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: '/tmp/cont/a1',
      scopedChannelId: created.channels.rootScoped.id,
    })

    const listeners = new Set<OrchestratorEventListener>()
    const emit = (event: OrchestratorEvent) => {
      for (const listener of listeners) {
        listener(event)
      }
    }

    let resolveSend!: () => void
    const sendHumanMessage = vi.fn(
      (message: string, options?: { readonly target?: string }) =>
        new Promise<{
          readonly targetAgentId: string | null
          readonly scope: 'agent' | 'global'
          readonly delivery: 'steered'
          readonly message: ReturnType<SprawlStore['postChannelMessage']>
          readonly activeChildIds: readonly string[]
        }>((resolve) => {
          resolveSend = () => {
            const posted = store.postChannelMessage({
              runId: created.run.id,
              channelId: created.channels.rootScoped.id,
              senderAgentId: null,
              senderLabel: 'human',
              body: message,
              metadata: {
                kind: 'human_message',
                delivery: 'steered',
                targetAgentId: options?.target ?? 'a0',
              },
            })
            emit({
              type: 'human_message_steered',
              runId: created.run.id,
              timestamp: '2027-01-01T11:01:00.000Z',
              agentId: options?.target ?? 'a0',
              message: posted,
            })
            resolve({
              targetAgentId: options?.target ?? 'a0',
              scope: 'agent',
              delivery: 'steered',
              message: posted,
              activeChildIds: ['a1'],
            })
          }
        }),
    )
    const interruptLead = vi.fn(async () => {
      emit({
        type: 'agent_interrupted',
        runId: created.run.id,
        timestamp: '2027-01-01T11:02:00.000Z',
        agentId: 'a0',
        reason: 'Interrupted by user',
        activeChildIds: ['a1'],
      })
      return {
        agentId: 'a0',
        interrupted: true,
        activeChildIds: ['a1'],
        markerMessage: null,
      }
    })
    const stopAllActive = vi.fn(async () => {
      emit({
        type: 'active_stopped',
        runId: created.run.id,
        timestamp: '2027-01-01T11:02:01.000Z',
        leadAgentId: 'a0',
        stoppedChildIds: ['a1'],
        reason: 'Stopped by user',
      })
      return {
        leadAgentId: 'a0',
        stoppedChildIds: ['a1'],
        markerMessage: null,
      }
    })

    let now = Date.parse('2027-01-01T11:00:00.000Z')
    const terminal = new VirtualTerminal({ columns: 120, rows: 30 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator: {
        onEvent: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        getRunId: () => created.run.id,
        getSnapshot: () => ({
          run: store.getRun(created.run.id)!,
          agents: store.listAgents(created.run.id),
          activeSlots: 2,
          maxConcurrent: 3,
          queuedCount: 0,
          totalAgents: 2,
          maxAgents: 6,
          maxDepthReached: 1,
          maxDepth: 2,
          totalTokensIn: 0,
          totalTokensOut: 0,
          totalCostUsd: 0,
          elapsedMs: 5_000,
          mcpBaseUrl: null,
        }),
        steer: vi.fn(async () => {
          throw new Error('unused')
        }),
        sendHumanMessage,
        interruptLead,
        stopAllActive,
        pruneBranch: vi.fn(async () => []),
        expandAgent: vi.fn(async () => ({
          parent: a0,
          scopedChannel: created.channels.rootScoped,
          children: [],
          remainingAgentBudget: 4,
        })),
        pause: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
      },
      initialRunId: created.run.id,
      terminal,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      nowMs: () => now,
      tickIntervalMs: 0,
    })

    bridge.start()
    expect(bridge.app.getActiveTab()).toBe('channel')
    expect(bridge.app.getFocusMode()).toBe('composer')

    // 1. Mid-turn send -> immediately shows optimistic echo before promise resolves
    for (const ch of 'Check cache invalidation') {
      terminal.sendInput(ch)
    }
    terminal.sendInput('\r')
    expect(sendHumanMessage).toHaveBeenCalledWith('Check cache invalidation', { target: 'a0' })
    expect(
      bridge.app.getState().channelMessages.some((m) => m.body === 'Check cache invalidation'),
    ).toBe(true)
    resolveSend()
    await Promise.resolve()
    const persistedMsgs = bridge.app
      .getState()
      .channelMessages.filter((m) => m.body === 'Check cache invalidation')
    expect(persistedMsgs).toHaveLength(1)
    expect(persistedMsgs[0]?.deliveryStatus).toBe('steered')

    // 2. Esc interrupts lead (keeps Composer focus), second Esc within 1s triggers stopAllActive
    terminal.sendInput('\x1b')
    expect(interruptLead).toHaveBeenCalledTimes(1)
    expect(bridge.app.getFocusMode()).toBe('composer')

    now += 400
    terminal.sendInput('\x1b')
    expect(stopAllActive).toHaveBeenCalledTimes(1)
    expect(bridge.app.getState().leadWaitingReason).toBe('stopped_all')

    // 3. deliverable_ready updates [5] Result without stealing focus or tab from [1] Chat
    const proposal = store.createProposal({
      id: 'prop-cont-1',
      runId: created.run.id,
      agentId: 'a0',
      summary: 'Implemented cache invalidation fix.',
    })
    emit({
      type: 'deliverable_ready',
      runId: created.run.id,
      timestamp: '2027-01-01T11:03:00.000Z',
      proposal,
      agent: a0,
      promotion: null,
      reportPath: '/tmp/cont/SPRAWL_REPORT.md',
      checkpointNumber: 1,
    })
    expect(bridge.app.getActiveTab()).toBe('result')
    expect(bridge.app.getFocusMode()).toBe('composer')
    expect(bridge.app.getState().completion?.winnerSummary).toBe(
      'Implemented cache invalidation fix.',
    )

    // Pausing after a promoted deliverable preserves the deliverable summary in the printed exit banner
    const exitBanner = bridge.finish(
      {
        run: store.getRun(created.run.id)!,
        outcome: 'paused',
        winnerProposal: null,
        winnerAgent: null,
        promotion: null,
        reportPath: null,
        stopReason: 'Paused by user',
        durationMs: 9_000,
      },
      false,
    )
    expect(exitBanner).toContain('Implemented cache invalidation fix.')
    expect(exitBanner).toContain('SPRAWL_REPORT.md')
  })

  it('hydrates persisted deliverable summary on resume so [5] Open in Result works, scopes optimistic queued badge to targetAgentId, and surfaces inline chat error notice on failed send', async () => {
    const store = createStore()

    const created = store.createRun({
      id: 'run-resume-hydrate',
      prompt: 'Continuous chat resume regression',
      mode: 'repo',
      rootPath: '/tmp/resume-hydrate',
      workspaceMode: 'worktree',
      branchFactor: 2,
      maxConcurrent: 3,
      maxAgents: 6,
      maxDepth: 2,
    })

    const a0 = store.createAgent({
      id: 'a0',
      runId: created.run.id,
      parentId: null,
      depth: 0,
      role: 'worker',
      harness: 'pi',
      profileName: 'pi',
      hypothesis: 'Lead',
      angle: 'Coord',
      workspacePath: '/tmp/resume-hydrate/a0',
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.transitionAgentStatus('a0', 'running')
    store.transitionAgentStatus('a0', 'sleeping')

    const a1 = store.createAgent({
      id: 'a1',
      runId: created.run.id,
      parentId: 'a0',
      depth: 1,
      role: 'worker',
      harness: 'claude',
      profileName: 'claude',
      hypothesis: 'Busy child',
      angle: 'A1',
      workspacePath: '/tmp/resume-hydrate/a1',
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.transitionAgentStatus('a1', 'running')

    const a2 = store.createAgent({
      id: 'a2',
      runId: created.run.id,
      parentId: 'a0',
      depth: 1,
      role: 'worker',
      harness: 'codex',
      profileName: 'codex',
      hypothesis: 'Idle child',
      angle: 'A2',
      workspacePath: '/tmp/resume-hydrate/a2',
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.transitionAgentStatus('a2', 'running')
    store.transitionAgentStatus('a2', 'sleeping')

    // Persist a historical deliverable checkpoint before resuming the paused run
    const proposal = store.createProposal({
      id: 'prop-hist-1',
      runId: created.run.id,
      agentId: 'a0',
      summary: 'Historical deliverable from session 1',
      artifacts: ['src/ring.ts'],
    })
    store.recordProposalHumanDecision(proposal.id, 'accepted')
    store.setRunWinnerProposal(created.run.id, proposal.id)
    store.postChannelMessage({
      runId: created.run.id,
      channelId: created.channels.rootScoped.id,
      senderAgentId: 'a0',
      senderLabel: 'a0 (pi)',
      body: 'Historical deliverable from session 1',
      metadata: {
        kind: 'deliverable_ready',
        proposalId: proposal.id,
        checkpointNumber: 1,
        promotionTarget: 'branch sprawl/run-resume-hydrate',
        reportPath: '/tmp/resume-hydrate/SPRAWL_REPORT.md',
        artifacts: ['src/ring.ts'],
      },
    })
    store.appendEvent({
      runId: created.run.id,
      agentId: 'a0',
      kind: 'deliverable_ready',
      payload: {
        proposalId: proposal.id,
        agentId: 'a0',
        checkpointNumber: 1,
        promotionTarget: 'branch sprawl/run-resume-hydrate',
        reportPath: '/tmp/resume-hydrate/SPRAWL_REPORT.md',
        diffStats: {
          filesChanged: 2,
          insertions: 40,
          deletions: 5,
          files: ['src/ring.ts'],
        },
      },
    })
    store.updateRunStatus(created.run.id, 'paused_human')

    let resolveA1Send!: () => void
    let resolveA2Send!: () => void
    let failNextSend = false
    const sendHumanMessage = vi.fn(async (message: string, opts?: { target?: string }) => {
      if (failNextSend) {
        failNextSend = false
        throw new Error('Cannot send human message to agent "a2" in terminal status "completed"')
      }
      if (opts?.target === 'a1') {
        await new Promise<void>((resolve) => {
          resolveA1Send = resolve
        })
      } else if (opts?.target === 'a2') {
        await new Promise<void>((resolve) => {
          resolveA2Send = resolve
        })
      }
      const delivery = opts?.target === 'a1' ? ('queued' as const) : ('woke' as const)
      const posted = store.postChannelMessage({
        runId: created.run.id,
        channelId: created.channels.rootScoped.id,
        senderAgentId: null,
        senderLabel: 'human',
        body: message,
        metadata: { kind: 'human_message', targetAgentId: opts?.target ?? 'a0', delivery },
      })
      return {
        targetAgentId: opts?.target ?? 'a0',
        scope: 'agent' as const,
        delivery,
        message: posted,
        activeChildIds: ['a1', 'a2'],
      }
    })

    const terminal = new VirtualTerminal({ columns: 120, rows: 30 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator: {
        onEvent: () => () => {},
        getRunId: () => created.run.id,
        getSnapshot: () => ({
          run: store.getRun(created.run.id)!,
          agents: store.listAgents(created.run.id),
          activeSlots: 1,
          maxConcurrent: 3,
          queuedCount: 0,
          totalAgents: 3,
          maxAgents: 6,
          maxDepthReached: 1,
          maxDepth: 2,
          totalTokensIn: 0,
          totalTokensOut: 0,
          totalCostUsd: 0,
          elapsedMs: 12_000,
          mcpBaseUrl: null,
        }),
        steer: vi.fn(async () => {
          throw new Error('unused')
        }),
        sendHumanMessage,
        pruneBranch: vi.fn(async () => []),
        expandAgent: vi.fn(async () => ({
          parent: a0,
          scopedChannel: created.channels.rootScoped,
          children: [],
          remainingAgentBudget: 3,
        })),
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

    // 1. Hydrated persisted deliverable enables [5] Open in Result immediately on resume
    expect(bridge.app.getActiveTab()).toBe('channel')
    expect(bridge.app.getState().completion?.winnerProposalId).toBe(proposal.id)
    expect(bridge.app.getState().completion?.promotionTarget).toBe(
      'branch sprawl/run-resume-hydrate',
    )
    expect(bridge.app.getState().completion?.reportPath).toBe(
      '/tmp/resume-hydrate/SPRAWL_REPORT.md',
    )

    bridge.app.tui.renderNow()
    const lines = bridge.app.tui.getScreenLines()
    const openResultRow = lines.findIndex((line) =>
      stripTerminalSequences(line).includes('[5] Open in Result'),
    )
    expect(openResultRow).toBeGreaterThan(-1)
    const openResultCol = stripTerminalSequences(lines[openResultRow] ?? '').indexOf(
      '[5] Open in Result',
    )
    terminal.sendInput(`\x1b[<0;${String(openResultCol + 2)};${String(openResultRow + 1)}M`)
    terminal.sendInput(`\x1b[<0;${String(openResultCol + 2)};${String(openResultRow + 1)}m`)
    bridge.app.tui.renderNow()
    expect(bridge.app.getActiveTab()).toBe('result')
    expect(stripTerminalSequences(bridge.app.tui.getScreenLines().join('\n'))).toContain(
      'Historical deliverable from session 1',
    )

    // Switch back to [1] Chat and mark run running for live targeting tests
    bridge.app.selectPane('channel')
    store.updateRunStatus(created.run.id, 'running')
    bridge.sync()

    // 2. Sending @a1 while a1 is running & a0 is sleeping -> optimistic echo is 'queued'
    for (const ch of '@a1 check edge case') {
      terminal.sendInput(ch)
    }
    terminal.sendInput('\r')
    const a1Echo = bridge.app.getState().channelMessages.find((m) => m.body === 'check edge case')
    expect(a1Echo?.targetAgentId).toBe('a1')
    expect(a1Echo?.deliveryStatus).toBe('queued')
    resolveA1Send()
    await Promise.resolve()

    // 3. Sending @a2 while a2 is sleeping & a0 is running -> optimistic echo is 'sent' (NOT queued)
    store.transitionAgentStatus('a0', 'running')
    bridge.sync()
    for (const ch of '@a2 run quick check') {
      terminal.sendInput(ch)
    }
    terminal.sendInput('\r')
    const a2Echo = bridge.app.getState().channelMessages.find((m) => m.body === 'run quick check')
    expect(a2Echo?.targetAgentId).toBe('a2')
    expect(a2Echo?.deliveryStatus).toBe('sent')
    resolveA2Send()
    await Promise.resolve()

    // 4. Failed sendHumanMessage removes optimistic echo and surfaces inline notice in [1] Chat
    failNextSend = true
    for (const ch of '@a2 late redirect') {
      terminal.sendInput(ch)
    }
    terminal.sendInput('\r')
    await Promise.resolve()
    await Promise.resolve()
    const chatMessages = bridge.app.getState().channelMessages
    expect(chatMessages.some((m) => m.body === 'late redirect')).toBe(false)
    expect(
      chatMessages.some(
        (m) =>
          m.chatKind === 'milestone' &&
          m.body.includes('Could not send to @a2') &&
          m.body.includes('terminal status'),
      ),
    ).toBe(true)

    expect(a1.id).toBe('a1')
    expect(a2.id).toBe('a2')
    bridge.stop(false)
  })

  it('lands on [1] Chat with [5] Result enabled when constructed for a persisted completed run (follow-up / resume) and orders local send error notices chronologically', async () => {
    let nowMs = Date.parse('2027-01-01T12:00:00.000Z')
    const store = SprawlStore.open(':memory:', { clock: () => new Date(nowMs) })
    openStores.push(store)
    const created = store.createRun({
      id: 'run-completed-followup',
      prompt: 'Follow-up on completed run',
      mode: 'repo',
      rootPath: '/tmp/completed-followup',
      workspaceMode: 'worktree',
      branchFactor: 2,
      maxConcurrent: 3,
      maxAgents: 6,
      maxDepth: 2,
    })

    const a0 = store.createAgent({
      id: 'a0',
      runId: created.run.id,
      parentId: null,
      depth: 0,
      role: 'worker',
      harness: 'pi',
      profileName: 'pi',
      hypothesis: 'Lead',
      angle: 'Coord',
      workspacePath: '/tmp/completed-followup/a0',
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.transitionAgentStatus('a0', 'running')
    store.transitionAgentStatus('a0', 'completed')

    const proposal = store.createProposal({
      id: 'prop-completed-1',
      runId: created.run.id,
      agentId: 'a0',
      summary: 'Completed wave 1 deliverable',
    })
    store.recordProposalHumanDecision(proposal.id, 'accepted')
    store.setRunWinnerProposal(created.run.id, proposal.id)
    store.updateRunStatus(created.run.id, 'completed')

    let shouldFailSend = true
    const sendHumanMessage = vi.fn(async (message: string, opts?: { target?: string }) => {
      if (shouldFailSend) {
        shouldFailSend = false
        throw new Error('Agent a2 is no longer active')
      }
      const posted = store.postChannelMessage({
        runId: created.run.id,
        channelId: created.channels.rootScoped.id,
        senderAgentId: null,
        senderLabel: 'human',
        body: message,
        metadata: { kind: 'human_message', targetAgentId: opts?.target ?? 'a0', delivery: 'woke' },
      })
      return {
        targetAgentId: opts?.target ?? 'a0',
        scope: 'agent' as const,
        delivery: 'woke' as const,
        message: posted,
        activeChildIds: [],
      }
    })

    const makeOrchestrator = (): TuiBridgeOptions['orchestrator'] => ({
      onEvent: () => () => {},
      getRunId: () => created.run.id,
      getSnapshot: () => ({
        run: store.getRun(created.run.id)!,
        agents: store.listAgents(created.run.id),
        activeSlots: 0,
        maxConcurrent: 3,
        queuedCount: 0,
        totalAgents: 1,
        maxAgents: 6,
        maxDepthReached: 0,
        maxDepth: 2,
        totalTokensIn: 0,
        totalTokensOut: 0,
        totalCostUsd: 0,
        elapsedMs: 10_000,
        mcpBaseUrl: null,
      }),
      steer: vi.fn(async () => {
        throw new Error('unused')
      }),
      sendHumanMessage,
      pruneBranch: vi.fn(async () => []),
      expandAgent: vi.fn(async () => ({
        parent: a0,
        scopedChannel: created.channels.rootScoped,
        children: [],
        remainingAgentBudget: 5,
      })),
      pause: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
    })

    // 1. Both narrow (60) and wide (120) interactive bridges land on [1] Chat with [5] Result enabled
    const narrowBridge = new TuiOrchestratorBridge({
      store,
      orchestrator: makeOrchestrator(),
      initialRunId: created.run.id,
      terminal: new VirtualTerminal({ columns: 60, rows: 24 }),
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      nowMs: () => nowMs,
      tickIntervalMs: 0,
    })
    narrowBridge.start()
    expect(narrowBridge.app.getActiveTab()).toBe('channel')
    expect(narrowBridge.app.getNarrowPane()).toBe('channel')
    expect(narrowBridge.app.getState().completion?.winnerProposalId).toBe(proposal.id)
    narrowBridge.app.selectPane('result')
    expect(narrowBridge.app.getActiveTab()).toBe('result')
    expect(narrowBridge.app.getNarrowPane()).toBe('result')
    narrowBridge.stop(false)

    const wideTerm = new VirtualTerminal({ columns: 120, rows: 30 })
    const wideBridge = new TuiOrchestratorBridge({
      store,
      orchestrator: makeOrchestrator(),
      initialRunId: created.run.id,
      terminal: wideTerm,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      nowMs: () => nowMs,
      tickIntervalMs: 0,
    })
    wideBridge.start()
    expect(wideBridge.app.getActiveTab()).toBe('channel')
    expect(wideBridge.app.getNarrowPane()).toBe('channel')
    expect(wideBridge.app.getState().completion?.winnerSummary).toBe('Completed wave 1 deliverable')

    // 2. Failed send notice recorded at T0 stays chronologically before messages posted at T+10s and T+20s
    store.updateRunStatus(created.run.id, 'running')
    wideBridge.sync()

    for (const ch of 'first failed send') {
      wideTerm.sendInput(ch)
    }
    wideTerm.sendInput('\r')
    await Promise.resolve()
    await Promise.resolve()

    nowMs = Date.parse('2027-01-01T12:00:10.000Z')
    for (const ch of 'subsequent human message') {
      wideTerm.sendInput(ch)
    }
    wideTerm.sendInput('\r')
    await Promise.resolve()
    await Promise.resolve()

    nowMs = Date.parse('2027-01-01T12:00:20.000Z')
    store.postChannelMessage({
      runId: created.run.id,
      channelId: created.channels.rootScoped.id,
      senderAgentId: 'a0',
      senderLabel: 'a0 (pi)',
      body: 'Follow-up reply from a0',
      metadata: { kind: 'lead_reply' },
    })
    wideBridge.sync()

    const timeline = wideBridge.app.getState().channelMessages
    const errorIdx = timeline.findIndex(
      (m) => m.chatKind === 'milestone' && m.body.includes('Could not send to a0'),
    )
    const humanIdx = timeline.findIndex((m) => m.body === 'subsequent human message')
    const replyIdx = timeline.findIndex((m) => m.body === 'Follow-up reply from a0')
    expect(errorIdx).toBeGreaterThan(-1)
    expect(humanIdx).toBeGreaterThan(errorIdx)
    expect(replyIdx).toBeGreaterThan(humanIdx)

    wideBridge.stop(false)
  })

  it('surfaces branch composition provenance (Composed: a1 + a2) on live deliverable_ready and [5] Result', () => {
    const store = SprawlStore.open(':memory:')
    openStores.push(store)
    const created = store.createRun({
      id: 'run-bridge-composed',
      prompt: 'Compose a1 + a2',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: '/tmp/bridge-composed',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const a0 = store.createAgent({
      id: 'a0',
      runId: created.run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Compose',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: '/tmp/bridge-composed/a0',
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.appendEvent({
      runId: created.run.id,
      agentId: a0.id,
      kind: 'branch_cherry_picked',
      payload: { sourceAgentId: 'a1', targetAgentId: a0.id, paths: ['fix.ts'] },
    })
    store.appendEvent({
      runId: created.run.id,
      agentId: a0.id,
      kind: 'branch_cherry_picked',
      payload: { sourceAgentId: 'a2', targetAgentId: a0.id, paths: ['fix.test.ts'] },
    })
    const proposal = store.createProposal({
      runId: created.run.id,
      agentId: a0.id,
      summary: 'Composed solution verified',
    })

    const listeners = new Set<OrchestratorEventListener>()
    const orchestrator: TuiBridgeOptions['orchestrator'] = {
      onEvent(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      getRunId: () => created.run.id,
      getSnapshot(): OrchestratorSnapshot {
        return {
          run: store.getRun(created.run.id)!,
          agents: store.listAgents(created.run.id),
          activeSlots: 1,
          maxConcurrent: 2,
          queuedCount: 0,
          totalAgents: 1,
          maxAgents: 6,
          maxDepthReached: 0,
          maxDepth: 2,
          totalTokensIn: 0,
          totalTokensOut: 0,
          totalCostUsd: 0,
          elapsedMs: 1_000,
          mcpBaseUrl: null,
        }
      },
      steer: vi.fn(async () =>
        store.postChannelMessage({
          runId: created.run.id,
          channelId: created.channels.rootScoped.id,
          senderLabel: 'human',
          body: 'ok',
        }),
      ),
      pruneBranch: vi.fn(async () => []),
      expandAgent: vi.fn(async () => ({
        parent: a0,
        scopedChannel: created.channels.rootScoped,
        children: [],
        remainingAgentBudget: 5,
      })),
      pause: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
    }

    const terminal = new VirtualTerminal({ columns: 100, rows: 30 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator,
      initialRunId: created.run.id,
      terminal,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      tickIntervalMs: 0,
    })
    bridge.start()

    const deliverableEvent: OrchestratorEvent = {
      type: 'deliverable_ready',
      runId: created.run.id,
      timestamp: '2027-01-01T12:01:00.000Z',
      proposal,
      agent: a0,
      promotion: null,
      reportPath: '/tmp/bridge-composed/SPRAWL_REPORT.md',
      checkpointNumber: 1,
    }
    for (const listener of listeners) {
      listener(deliverableEvent)
    }

    expect(bridge.app.getState().completion?.composedFrom).toEqual(['a1', 'a2'])
    bridge.stop(false)
  })

  it('projects specialization and turnBudget onto live AgentNodeViews and renders subtle [fals]/[syn] markers in the Lineage pane', () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-bridge-roles',
      prompt: 'Live role markers in Exposure Record',
      mode: 'non-repo',
      rootPath: '/tmp/bridge-roles',
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 3,
    })
    const a0 = store.createAgent({
      id: 'a0',
      runId: created.run.id,
      depth: 0,
      hypothesis: 'Root lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: '/tmp/bridge-roles/a0',
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: created.run.id,
      parentId: 'a0',
      depth: 1,
      specialization: 'explorer',
      hypothesis: 'Explore baseline',
      angle: 'Explore',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/bridge-roles/a1',
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a2',
      runId: created.run.id,
      parentId: 'a0',
      depth: 1,
      specialization: 'falsifier',
      turnBudget: 2,
      hypothesis: 'Repro auth race',
      angle: 'Falsifier',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: '/tmp/bridge-roles/a2',
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a3',
      runId: created.run.id,
      parentId: 'a0',
      depth: 1,
      specialization: 'synthesizer',
      turnBudget: 4,
      hypothesis: 'Synthesize fix',
      angle: 'Synthesizer',
      profileName: 'codex',
      harness: 'codex',
      status: 'queued',
      workspacePath: '/tmp/bridge-roles/a3',
      scopedChannelId: created.channels.rootScoped.id,
    })

    const orchestrator: TuiBridgeOptions['orchestrator'] = {
      onEvent: () => () => {},
      getRunId: () => created.run.id,
      getSnapshot: () => ({
        run: store.getRun(created.run.id)!,
        agents: store.listAgents(created.run.id),
        activeSlots: 2,
        maxConcurrent: 3,
        queuedCount: 1,
        totalAgents: 4,
        maxAgents: 8,
        maxDepthReached: 1,
        maxDepth: 2,
        totalTokensIn: 0,
        totalTokensOut: 0,
        totalCostUsd: 0,
        elapsedMs: 2_000,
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
      pause: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
    }

    const terminal = new VirtualTerminal({ columns: 120, rows: 28 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator,
      initialRunId: created.run.id,
      terminal,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      tickIntervalMs: 0,
    })
    bridge.start()

    const state = bridge.app.getState()
    const byId = new Map(state.agents.map((a) => [a.id, a]))
    expect(byId.get('a1')?.specialization).toBe('explorer')
    expect(byId.get('a2')?.specialization).toBe('falsifier')
    expect(byId.get('a2')?.turnBudget).toBe(2)
    expect(byId.get('a3')?.specialization).toBe('synthesizer')
    expect(byId.get('a3')?.turnBudget).toBe(4)

    const frame = bridge.app.renderFrame(120, 28).map(stripTerminalSequences).join('\n')
    expect(frame).toContain('a2 [fals]')
    expect(frame).toContain('a3 [syn]')
    expect(frame).not.toContain('[exp]')
    bridge.stop(false)
  })

  it('projects live SQLite token and spend usage into Top Strip and Agent Tree during active runs', () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-live-usage',
      prompt: 'Live token visibility',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: '/tmp/live-usage',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })

    const a0 = store.createAgent({
      id: 'a0',
      runId: created.run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Coord',
      profileName: 'claude',
      harness: 'claude',
      status: 'sleeping',
      workspacePath: '/tmp/live-usage/a0',
      scopedChannelId: created.channels.rootScoped.id,
    })
    const a1 = store.createAgent({
      id: 'a1',
      runId: created.run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Heavy branch',
      angle: 'Branch 1',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/live-usage/a1',
      scopedChannelId: created.channels.rootScoped.id,
    })

    store.recordAgentUsage(a0.id, { tokensIn: 100_000, tokensOut: 40_000, costUsd: 0 })
    store.recordAgentUsage(a1.id, { tokensIn: 30_000, tokensOut: 12_000, costUsd: 0 })

    const listeners = new Set<(event: OrchestratorEvent) => void>()
    const terminal = new VirtualTerminal({ columns: 140, rows: 28 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator: {
        onEvent: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        getRunId: () => created.run.id,
        getSnapshot: () => {
          throw new Error('not started')
        },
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

    // Subscription zero-cost run shows tokens without $0.00
    expect(bridge.app.getState().usage).toEqual({
      tokensIn: 130_000,
      tokensOut: 52_000,
      totalTokens: 182_000,
      costUsd: 0,
    })
    const subFrame = bridge.app.renderFrame(140, 28).map(stripTerminalSequences).join('\n')
    expect(subFrame).toContain('182k tok')
    expect(subFrame).not.toContain('$0.00')
    expect(subFrame).toContain('140k · sleep')
    expect(subFrame).toContain('42k · run')

    // Metered update surfaces USD on next turn event
    store.recordAgentUsage(a1.id, { tokensIn: 10_000, tokensOut: 8_000, costUsd: 1.42 })
    for (const listener of listeners) {
      listener({
        type: 'agent_turn_completed',
        runId: created.run.id,
        timestamp: '2027-01-01T12:02:00.000Z',
        agentId: a1.id,
        turnCount: 1,
      })
    }
    const meteredFrame = bridge.app.renderFrame(140, 28).map(stripTerminalSequences).join('\n')
    expect(meteredFrame).toContain('200k tok · $1.42')
    expect(meteredFrame).toContain('60k · run')

    bridge.stop(false)
  })

  it('projects liveSteerByAgent from orchestrator snapshot into ExposureState and switches Composer cue dynamically', () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-bridge-live-steer',
      prompt: 'Compare live steer vs queued harness cue',
      mode: 'non-repo',
      rootPath: '/tmp/bridge-steer',
      branchFactor: 2,
      maxConcurrent: 3,
      maxAgents: 6,
      maxDepth: 2,
    })
    store.updateRunStatus(created.run.id, 'running')

    const a0 = store.createAgent({
      id: 'a0',
      runId: created.run.id,
      parentId: null,
      depth: 0,
      role: 'worker',
      hypothesis: 'Lead on claude',
      angle: 'Lead',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: '/tmp/bridge-steer/a0',
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: created.run.id,
      parentId: 'a0',
      depth: 1,
      role: 'worker',
      hypothesis: 'Explorer on codex',
      angle: 'Codex branch',
      profileName: 'codex',
      harness: 'codex',
      status: 'running',
      workspacePath: '/tmp/bridge-steer/a1',
      scopedChannelId: created.channels.rootScoped.id,
    })

    const orchestrator: TuiBridgeOptions['orchestrator'] = {
      onEvent: () => () => {},
      getRunId: () => created.run.id,
      getSnapshot: () => ({
        run: store.getRun(created.run.id)!,
        agents: store.listAgents(created.run.id),
        activeSlots: 2,
        maxConcurrent: 3,
        queuedCount: 0,
        totalAgents: 2,
        maxAgents: 6,
        maxDepthReached: 1,
        maxDepth: 2,
        totalTokensIn: 0,
        totalTokensOut: 0,
        totalCostUsd: 0,
        elapsedMs: 5_000,
        mcpBaseUrl: null,
        liveSteerByAgent: { a0: true, a1: false },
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
      pause: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
    }

    const terminal = new VirtualTerminal({ columns: 120, rows: 28 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator,
      initialRunId: created.run.id,
      terminal,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      tickIntervalMs: 0,
    })
    bridge.start()

    const byId = new Map(bridge.app.getState().agents.map((a) => [a.id, a]))
    expect(byId.get('a0')?.supportsLiveSteer).toBe(true)
    expect(byId.get('a1')?.supportsLiveSteer).toBe(false)

    // Targeting a0 (claude, supportsLiveSteer: true) displays Steer live
    const frameA0 = bridge.app.renderFrame(120, 28).map(stripTerminalSequences).join('\n')
    expect(frameA0).toContain('[Enter] Steer live · [Esc] Interrupt')

    // Targeting @a1 (codex, supportsLiveSteer: false) switches Composer cue to Queue next · [Esc] Interrupt
    bridge.app.getComposerDock().setText('@a1 check cache key')
    const frameA1 = bridge.app.renderFrame(120, 28).map(stripTerminalSequences).join('\n')
    expect(frameA1).toContain('[Enter] Queue next · [Esc] Interrupt')

    bridge.stop(false)
  })

  it('wires workspaceManager diff inspection into ExposureRecordTui so pressing d opens the unified diff overlay', async () => {
    const store = createStore()

    const created = store.createRun({
      id: 'run-diff-bridge',
      prompt: 'Inspect diff from bridge',
      mode: 'repo',
      workspaceMode: 'worktree',
      rootPath: '/tmp/repo',
      baseCommit: '1111111',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    store.updateRunStatus(created.run.id, 'running')
    const a0 = store.createAgent({
      id: 'a0',
      runId: created.run.id,
      parentId: null,
      depth: 0,
      role: 'worker',
      profileName: 'claude-lead',
      harness: 'claude',
      hypothesis: 'Lead branch',
      angle: 'Lead',
      workspacePath: '/tmp/repo/.sprawl/runs/run-diff-bridge/worktrees/a0',
      scopedChannelId: created.channels.rootScoped.id,
    })

    const inspectAgentDiff = vi.fn(async () => ({
      baseCommit: '1111111',
      headCommit: '2222222',
      hasChanges: true,
      filesChanged: 1,
      insertions: 2,
      deletions: 1,
      changedFiles: ['src/index.ts'],
    }))
    const inspectAgentPatch = vi.fn(async () => ({
      diffStats: {
        baseCommit: '1111111',
        headCommit: '2222222',
        hasChanges: true,
        filesChanged: 1,
        insertions: 2,
        deletions: 1,
        changedFiles: ['src/index.ts'],
      },
      patch: [
        'diff --git a/src/index.ts b/src/index.ts',
        '--- a/src/index.ts',
        '+++ b/src/index.ts',
        '@@ -1 +1,2 @@',
        '-export const v = 1',
        '+export const v = 2',
        '+export const ok = true',
      ].join('\n'),
      truncated: false,
      totalBytes: 140,
    }))

    const orchestrator: TuiBridgeOptions['orchestrator'] = {
      onEvent: () => () => {},
      getRunId: () => created.run.id,
      getSnapshot: () => ({
        run: store.getRun(created.run.id)!,
        agents: store.listAgents(created.run.id),
        activeSlots: 1,
        maxConcurrent: 2,
        queuedCount: 0,
        totalAgents: 1,
        maxAgents: 6,
        maxDepthReached: 0,
        maxDepth: 2,
        totalTokensIn: 0,
        totalTokensOut: 0,
        totalCostUsd: 0,
        elapsedMs: 1_000,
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
      pause: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
    }

    const terminal = new VirtualTerminal({ columns: 120, rows: 28 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator,
      initialRunId: created.run.id,
      workspaceManager: { inspectAgentDiff, inspectAgentPatch },
      terminal,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      tickIntervalMs: 0,
    })
    bridge.start()

    expect(bridge.app.getState().canInspectDiff).toBe(true)
    terminal.sendInput('\t')
    terminal.sendInput('d')
    await new Promise((resolve) => setTimeout(resolve, 10))
    bridge.app.tui.renderNow()

    expect(bridge.app.isDiffOverlayOpen()).toBe(true)
    expect(inspectAgentDiff).not.toHaveBeenCalled()
    expect(inspectAgentPatch).toHaveBeenCalledWith('a0', { maxBytes: 128 * 1024 })
    const screen = bridge.app.tui.getScreenLines().join('\n')
    expect(screen).toContain('src/index.ts')
    expect(screen).toContain('+export const v = 2')

    bridge.stop(false)
  })

  it('echoes /dead-end and /finding whiteboard notes immediately in [1] Chat, delegates to postWhiteboardNote, and auto-switches once per deliverable_ready', async () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-wb-bridge',
      prompt: 'Whiteboard bridge lifecycle',
      mode: 'repo',
      rootPath: '/tmp/wb-bridge',
      workspaceMode: 'worktree',
      branchFactor: 2,
      maxConcurrent: 3,
      maxAgents: 6,
      maxDepth: 2,
    })
    const a0 = store.createAgent({
      id: 'a0',
      runId: created.run.id,
      parentId: null,
      depth: 0,
      role: 'worker',
      harness: 'pi',
      profileName: 'pi',
      hypothesis: 'Lead',
      angle: 'Coord',
      workspacePath: '/tmp/wb-bridge/a0',
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.transitionAgentStatus('a0', 'running')

    let resolveNote: (() => void) | undefined
    const postedNotes: Array<{ kind: 'dead_end' | 'finding'; body: string }> = []
    let emitEvent: ((event: OrchestratorEvent) => void) | undefined

    const orchestrator: TuiBridgeOptions['orchestrator'] = {
      onEvent: (listener) => {
        emitEvent = listener
        return () => {}
      },
      getRunId: () => created.run.id,
      getSnapshot: () => ({
        run: store.getRun(created.run.id)!,
        agents: store.listAgents(created.run.id),
        activeSlots: 1,
        maxConcurrent: 3,
        queuedCount: 0,
        totalAgents: 1,
        maxAgents: 6,
        maxDepthReached: 0,
        maxDepth: 2,
        totalTokensIn: 0,
        totalTokensOut: 0,
        totalCostUsd: 0,
        elapsedMs: 1_000,
        mcpBaseUrl: null,
      }),
      postWhiteboardNote: vi.fn(async (kind, body) => {
        postedNotes.push({ kind, body })
        await new Promise<void>((resolve) => {
          resolveNote = resolve
        })
        const channel = kind === 'dead_end' ? created.channels.deadEnds : created.channels.findings
        const msg = store.postChannelMessage({
          runId: created.run.id,
          channelId: channel.id,
          senderAgentId: null,
          senderLabel: 'you',
          body,
          metadata: {
            kind: kind === 'dead_end' ? 'human_dead_end' : 'human_finding',
            source: 'human',
          },
        })
        store.appendEvent({
          runId: created.run.id,
          agentId: null,
          kind: 'human_whiteboard_note',
          payload: { noteKind: kind, messageId: msg.id, body },
        })
        return {
          kind,
          message: msg,
          channelName: channel.name,
          delivery: 'steered' as const,
          steeredAgentIds: ['a0'],
          queuedAgentIds: [],
          wokenAgentIds: [],
        }
      }),
      steer: vi.fn(async () => {
        throw new Error('unexpected steer')
      }),
      pruneBranch: vi.fn(async () => []),
      expandAgent: vi.fn(async () => ({
        parent: a0,
        scopedChannel: created.channels.rootScoped,
        children: [],
        remainingAgentBudget: 5,
      })),
      pause: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
    }

    const terminal = new VirtualTerminal({ columns: 120, rows: 28 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator,
      initialRunId: created.run.id,
      terminal,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      tickIntervalMs: 0,
    })
    bridge.start()

    // Submit /dead-end via Composer -> optimistic echo appears in [1] Chat BEFORE async resolves
    bridge.app.setComposerText('/dead-end Avoid regex parser')
    terminal.sendInput('\r')
    expect(
      bridge.app
        .getState()
        .channelMessages.some((m) =>
          (m.storyBeat?.text ?? m.body).includes('you logged #dead-ends · Avoid regex parser'),
        ),
    ).toBe(true)

    resolveNote?.()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(postedNotes).toEqual([{ kind: 'dead_end', body: 'Avoid regex parser' }])
    expect(bridge.app.getState().deadEnds.some((d) => d.senderLabel === 'you')).toBe(true)

    // Submit /finding via Composer
    bridge.app.setComposerText('/finding Input is pre-sorted')
    terminal.sendInput('\r')
    expect(
      bridge.app
        .getState()
        .channelMessages.some((m) =>
          (m.storyBeat?.text ?? m.body).includes('you posted #findings · Input is pre-sorted'),
        ),
    ).toBe(true)
    resolveNote?.()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(bridge.app.getState().findings.some((f) => f.senderLabel === 'you')).toBe(true)

    // Emit initial deliverable -> auto-switches to Result once; manual switch back sticks
    const p1 = store.createProposal({
      id: 'prop-wb-1',
      runId: created.run.id,
      agentId: 'a0',
      summary: 'First solution.',
    })
    emitEvent?.({
      type: 'deliverable_ready',
      runId: created.run.id,
      timestamp: '2027-01-01T11:05:00.000Z',
      proposal: p1,
      agent: a0,
      promotion: null,
      reportPath: '/tmp/wb-bridge/SPRAWL_REPORT.md',
      checkpointNumber: 1,
    })
    expect(bridge.app.getActiveTab()).toBe('result')

    bridge.app.selectPane('channel')
    bridge.sync()
    expect(bridge.app.getActiveTab()).toBe('channel')

    // Emit follow-up deliverable -> auto-switches to Result again once
    const p2 = store.createProposal({
      id: 'prop-wb-2',
      runId: created.run.id,
      agentId: 'a0',
      summary: 'Updated follow-up solution.',
    })
    emitEvent?.({
      type: 'deliverable_ready',
      runId: created.run.id,
      timestamp: '2027-01-01T11:06:00.000Z',
      proposal: p2,
      agent: a0,
      promotion: null,
      reportPath: '/tmp/wb-bridge/SPRAWL_REPORT.md',
      checkpointNumber: 2,
    })
    expect(bridge.app.getActiveTab()).toBe('result')

    // Post-completion /dead-end and /finding route through follow-up instead of failing with INVALID_STATE
    bridge.enterPostCompletion({
      run: { ...store.getRun(created.run.id)!, status: 'completed' },
      outcome: 'accepted',
      stopReason: 'Solved',
      winnerAgent: a0,
      winnerProposal: p2,
      promotion: null,
      reportPath: '/tmp/wb-bridge/SPRAWL_REPORT.md',
      durationMs: 2_000,
    })
    const followUpDeadEndWait = bridge.waitForPostCompletionAction()
    bridge.app.focusComposer()
    bridge.app.setComposerText('/dead-end Avoid regex backtracking')
    terminal.sendInput('\r')
    expect(await followUpDeadEndWait).toEqual({
      kind: 'follow-up',
      message: '/dead-end Avoid regex backtracking',
    })
    // Must NOT have called postWhiteboardNote while postCompletionActive
    expect(postedNotes).toHaveLength(2)

    const followUpFindingWait = bridge.waitForPostCompletionAction()
    bridge.app.setComposerText('/finding Dataset fits in L2 cache')
    terminal.sendInput('\r')
    expect(await followUpFindingWait).toEqual({
      kind: 'follow-up',
      message: '/finding Dataset fits in L2 cache',
    })
    expect(postedNotes).toHaveLength(2)

    bridge.stop(false)
  })

  it('reports #dead-ends and #findings (never #global) in chat error notices when postWhiteboardNote fails', async () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-wb-err',
      prompt: 'Whiteboard error target label',
      mode: 'repo',
      rootPath: '/tmp/wb-err',
      workspaceMode: 'worktree',
      branchFactor: 2,
      maxConcurrent: 2,
      maxAgents: 4,
      maxDepth: 2,
    })
    const a0 = store.createAgent({
      id: 'a0',
      runId: created.run.id,
      parentId: null,
      depth: 0,
      role: 'worker',
      harness: 'pi',
      profileName: 'pi',
      hypothesis: 'Lead',
      angle: 'Coord',
      workspacePath: '/tmp/wb-err/a0',
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.transitionAgentStatus('a0', 'running')

    const errors: Array<{ action: string; message: string }> = []
    const orchestrator: TuiBridgeOptions['orchestrator'] = {
      onEvent: () => () => {},
      getRunId: () => created.run.id,
      getSnapshot: () => ({
        run: store.getRun(created.run.id)!,
        agents: store.listAgents(created.run.id),
        activeSlots: 1,
        maxConcurrent: 2,
        queuedCount: 0,
        totalAgents: 1,
        maxAgents: 4,
        maxDepthReached: 0,
        maxDepth: 2,
        totalTokensIn: 0,
        totalTokensOut: 0,
        totalCostUsd: 0,
        elapsedMs: 1_000,
        mcpBaseUrl: null,
      }),
      postWhiteboardNote: vi.fn(async () => {
        throw new Error('store unavailable')
      }),
      steer: vi.fn(async () => {
        throw new Error('unexpected steer')
      }),
      pruneBranch: vi.fn(async () => []),
      expandAgent: vi.fn(async () => ({
        parent: a0,
        scopedChannel: created.channels.rootScoped,
        children: [],
        remainingAgentBudget: 3,
      })),
      pause: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
    }

    const terminal = new VirtualTerminal({ columns: 120, rows: 28 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator,
      initialRunId: created.run.id,
      terminal,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      tickIntervalMs: 0,
      onActionError: (action, error) => {
        errors.push({ action, message: error instanceof Error ? error.message : String(error) })
      },
    })
    bridge.start()

    bridge.app.setComposerText('/dead-end Bad heuristic')
    terminal.sendInput('\r')
    await new Promise((resolve) => setTimeout(resolve, 10))

    bridge.app.setComposerText('/finding Verified constant')
    terminal.sendInput('\r')
    await new Promise((resolve) => setTimeout(resolve, 10))

    const notices = bridge.app
      .getState()
      .channelMessages.filter((m) => m.body.startsWith('Could not send to'))
      .map((m) => m.body)
    expect(notices.some((b) => b.includes('Could not send to #dead-ends:'))).toBe(true)
    expect(notices.some((b) => b.includes('Could not send to #findings:'))).toBe(true)
    expect(notices.some((b) => b.includes('#global'))).toBe(false)
    expect(errors).toHaveLength(2)

    bridge.stop(false)
  })

  it('routes p prune-with-reason, v Challenge, and f Favor from TUI hotkeys through TuiOrchestratorBridge with immediate [1] Chat echoes', async () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-copilot-e2e',
      prompt: 'Co-pilot intervention test',
      mode: 'repo',
      rootPath: '/tmp/copilot',
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 4,
    })
    const a0 = store.createAgent({
      id: 'a0',
      runId: created.run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Coordinate',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/copilot/a0',
      scopedChannelId: created.channels.rootScoped.id,
    })
    const a1 = store.createAgent({
      id: 'a1',
      runId: created.run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Legacy v1 endpoint rewrite',
      angle: 'Rewrite',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: '/tmp/copilot/a1',
      scopedChannelId: created.channels.rootScoped.id,
    })
    const a2 = store.createAgent({
      id: 'a2',
      runId: created.run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Shadow versioned router',
      angle: 'Canary',
      profileName: 'codex',
      harness: 'codex',
      status: 'running',
      workspacePath: '/tmp/copilot/a2',
      scopedChannelId: created.channels.rootScoped.id,
    })

    const pruneBranch = vi.fn(
      async (agentId: string, _reason: string, opts?: { readonly humanReason?: string }) => {
        const target = store.getAgent(agentId)
        if (target) store.transitionAgentStatus(target.id, 'pruned')
        const humanReason = opts?.humanReason
        store.appendEvent({
          runId: created.run.id,
          agentId,
          kind: 'human_tree_nudge',
          payload: {
            action: 'prune',
            agentId,
            ...(humanReason !== undefined
              ? { detail: humanReason, loggedToDeadEnds: true }
              : { loggedToDeadEnds: false }),
          },
        })
        return target ? [target] : []
      },
    )
    const challengeBranch = vi.fn(async (agentId: string) => {
      const ev = store.appendEvent({
        runId: created.run.id,
        agentId,
        kind: 'human_tree_nudge',
        payload: { action: 'challenge', agentId },
      })
      return {
        action: 'challenge' as const,
        agentId,
        delivery: 'woke' as const,
        remainingBudget: 5,
        maxAgents: 8,
        eventId: ev.id,
      }
    })
    const favorBranch = vi.fn(async (agentId: string) => {
      const ev = store.appendEvent({
        runId: created.run.id,
        agentId,
        kind: 'human_tree_nudge',
        payload: { action: 'favor', agentId },
      })
      return {
        action: 'favor' as const,
        agentId,
        delivery: 'woke' as const,
        remainingBudget: 5,
        maxAgents: 8,
        eventId: ev.id,
      }
    })

    const terminal = new VirtualTerminal({ columns: 140, rows: 30 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator: {
        onEvent: () => () => {},
        getRunId: () => created.run.id,
        getSnapshot: () => ({
          run: store.getRun(created.run.id)!,
          agents: [a0, a1, a2],
          activeSlots: 2,
          maxConcurrent: 4,
          queuedCount: 0,
          totalAgents: 3,
          maxAgents: 8,
          maxDepthReached: 1,
          maxDepth: 2,
          totalTokensIn: 0,
          totalTokensOut: 0,
          totalCostUsd: 0,
          elapsedMs: 5_000,
          mcpBaseUrl: null,
        }),
        steer: vi.fn(async () => {
          throw new Error('unexpected steer')
        }),
        pruneBranch,
        challengeBranch,
        favorBranch,
        expandAgent: vi.fn(async () => ({
          parent: a0,
          scopedChannel: created.channels.rootScoped,
          children: [],
          remainingAgentBudget: 5,
        })),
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

    // Enter Nav mode, select a2 -> Challenge (v) and Favor (f)
    terminal.sendInput('\t')
    bridge.app.selectAgent('a2')
    terminal.sendInput('v')
    terminal.sendInput('f')
    await new Promise((resolve) => setTimeout(resolve, 10))

    // Select a1 -> Prune-with-reason
    bridge.app.selectAgent('a1')
    terminal.sendInput('p')
    for (const ch of 'conflicts with v2 API') {
      terminal.sendInput(ch)
    }
    terminal.sendInput('\r')
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(challengeBranch).toHaveBeenCalledWith('a2')
    expect(favorBranch).toHaveBeenCalledWith('a2')
    expect(pruneBranch).toHaveBeenCalledWith('a1', 'conflicts with v2 API', {
      humanReason: 'conflicts with v2 API',
      recordHumanNudge: true,
    })

    const beatTexts = bridge.app.getState().channelMessages.map((m) => m.storyBeat?.text ?? m.body)
    expect(beatTexts).toContain('You challenged a2 → asking a0 for a rival-model Falsifier')
    expect(beatTexts).toContain('You favored a2 → asking a0 to build on or archive this direction')
    expect(beatTexts).toContain('You pruned a1 — "conflicts with v2 API" (logged to #dead-ends)')

    bridge.stop(false)
  })

  it('clears [CAP] and immediately re-enables x Expand and v Challenge when live children complete or are pruned (ENG-64)', async () => {
    const store = createStore()
    const created = store.createRun({
      id: 'run-live-cap-unblock',
      prompt: 'Live slot unblock test',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: '/tmp/live-cap-unblock',
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 3,
      maxConcurrent: 3,
    })

    const a0 = store.createAgent({
      id: 'a0',
      runId: created.run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Coordinate',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a0',
      scopedChannelId: created.channels.rootScoped.id,
    })
    const a1 = store.createAgent({
      id: 'a1',
      runId: created.run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Branch 1',
      angle: 'Angle 1',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: '/tmp/a1',
      scopedChannelId: created.channels.rootScoped.id,
    })
    const a2 = store.createAgent({
      id: 'a2',
      runId: created.run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Branch 2',
      angle: 'Angle 2',
      profileName: 'codex',
      harness: 'codex',
      status: 'running',
      workspacePath: '/tmp/a2',
      scopedChannelId: created.channels.rootScoped.id,
    })

    const listeners: Array<(event: OrchestratorEvent) => void> = []
    const expandAgent = vi.fn(async () => ({
      parent: a0,
      scopedChannel: created.channels.rootScoped,
      children: [],
      remainingAgentBudget: 0,
    }))
    const challengeBranch = vi.fn(async (agentId: string) => ({
      action: 'challenge' as const,
      agentId,
      delivery: 'woke' as const,
      remainingBudget: 1,
      maxAgents: 3,
      eventId: 1,
    }))

    const terminal = new VirtualTerminal({ columns: 140, rows: 36 })
    const bridge = new TuiOrchestratorBridge({
      store,
      orchestrator: {
        onEvent: (listener) => {
          listeners.push(listener)
          return () => {}
        },
        getRunId: () => created.run.id,
        getSnapshot: () => ({
          run: store.getRun(created.run.id)!,
          agents: store.listAgents(created.run.id),
          activeSlots: 2,
          maxConcurrent: 3,
          queuedCount: 0,
          totalAgents: store.countAgents(created.run.id),
          maxAgents: 3,
          maxDepthReached: 1,
          maxDepth: 2,
          totalTokensIn: 0,
          totalTokensOut: 0,
          totalCostUsd: 0,
          elapsedMs: 5_000,
          mcpBaseUrl: null,
        }),
        steer: vi.fn(async () => {
          throw new Error('unexpected steer')
        }),
        pruneBranch: vi.fn(async () => []),
        expandAgent,
        challengeBranch,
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

    // 1. At 3/3 live agents: [CAP] is active, AGENTS 3/3, and x Expand / v Challenge are blocked
    expect(bridge.app.getState().totalNodes).toBe(3)
    expect(bridge.app.getState().liveNodes).toBe(3)
    expect(bridge.app.getState().capsReached).toBe(true)

    // Emit cap_reached('max_agents') as if an expand failed at cap
    for (const listener of listeners) {
      listener({
        type: 'cap_reached',
        runId: created.run.id,
        timestamp: '2027-01-02T00:00:10.000Z',
        cap: 'max_agents',
        detail: 'Cannot expand a2: remaining agent budget is 0 (max_agents 3)',
      })
    }
    expect(bridge.app.getState().capsReached).toBe(true)

    terminal.sendInput('\t') // Nav mode
    bridge.app.selectAgent(a2.id)
    terminal.sendInput('x')
    terminal.sendInput('v')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(expandAgent).not.toHaveBeenCalled()
    expect(challengeBranch).not.toHaveBeenCalled()

    // 2. Complete a1 -> liveNodes drops to 2/3, totalNodes stays 3, [CAP] clears automatically!
    const completedA1 = store.transitionAgentStatus(a1.id, 'completed')
    for (const listener of listeners) {
      listener({
        type: 'agent_status_changed',
        runId: created.run.id,
        timestamp: '2027-01-02T00:00:15.000Z',
        agent: completedA1,
        previousStatus: 'running',
      })
    }

    expect(bridge.app.getState().totalNodes).toBe(3)
    expect(bridge.app.getState().liveNodes).toBe(2)
    expect(bridge.app.getState().capsReached).toBe(false)

    // Both x Expand and v Challenge immediately succeed now
    bridge.app.selectAgent(a2.id)
    terminal.sendInput('x')
    terminal.sendInput('v')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(expandAgent).toHaveBeenCalledWith('a2')
    expect(challengeBranch).toHaveBeenCalledWith('a2')

    bridge.stop(false)
  })
})
