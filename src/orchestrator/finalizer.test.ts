import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AsyncEventQueue,
  type AgentSessionHandle,
  type AgentTurnEvent,
  type CliDriver,
  type HarnessKind,
} from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import { validateSpawnDiversity } from '@/mcp/diversity'
import {
  buildSprawlReportInput,
  completeRunFinalization,
  finalizeRunResult,
  flushSqliteWal,
  synthesizeDiverseChildren,
} from '@/orchestrator/finalizer'
import { ProfileHealthTracker } from '@/orchestrator/profile-health'
import { OrchestratorError } from '@/orchestrator/types'
import { SprawlStore } from '@/store/index'
import { detectWorkspace } from '@/workspace/detect'
import { createWorkspaceManager } from '@/workspace/manager'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeConfig(): ResolvedRunConfig {
  return {
    branchFactor: 2,
    leadFraming: false,
    maxDepth: 2,
    maxAgents: 10,
    maxConcurrent: 4,
    verifyMode: 'pass-fail',
    direction: 'max',
    workspaceMode: 'auto',
    theme: 'auto',
    sandbox: false,
    headless: true,
    profiles: {
      agy: { name: 'agy', harness: 'agy' },
      pi: { name: 'pi', harness: 'pi' },
    },
    pool: {
      source: 'config',
      profiles: [
        { name: 'agy', harness: 'agy' },
        { name: 'pi', harness: 'pi' },
      ],
      allProfiles: {
        agy: { name: 'agy', harness: 'agy' },
        pi: { name: 'pi', harness: 'pi' },
      },
    },
    sources: {},
  }
}

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

function makeSynthDriver(responseText: string): CliDriver {
  return {
    kind: 'agy',
    async checkAvailable() {
      return { available: true }
    },
    async start(): Promise<AgentSessionHandle> {
      const q = new AsyncEventQueue<AgentTurnEvent>()
      q.push({ type: 'text', text: responseText })
      q.push({ type: 'turn_complete' })
      q.close()
      return {
        pid: undefined,
        sessionId: undefined,
        async sendTurn() {},
        events: () => q,
        async stop() {
          q.close()
        },
      }
    },
  }
}

describe('orchestrator/finalizer', () => {
  it('builds SPRAWL_REPORT.md input, exports non-repo winner artifacts, and flushes SQLite WAL', async () => {
    const root = makeTempDir('sprawl-fin-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'fin-run-1', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'fin-run-1',
      prompt: 'Draft architecture memo',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })

    const ws = await wm.createRootWorkspace('a1')
    writeFileSync(join(ws.path, 'memo.md'), '# Memo\nAll clear.\n', 'utf8')

    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Concise memo',
      angle: 'Executive summary',
      profileName: 'agy',
      harness: 'agy',
      status: 'completed',
      workspacePath: ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.recordAgentUsage(a1.id, { turns: 2, tokensIn: 100, tokensOut: 50, costUsd: 0.05 })
    store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: a1.id,
      senderLabel: 'a1 (agy)',
      body: 'Key architectural finding',
    })
    store.postChannelMessage({
      runId: run.id,
      channelId: channels.deadEnds.id,
      senderAgentId: a1.id,
      senderLabel: 'a1 (agy)',
      body: 'Dead end note',
    })

    const proposal = store.createProposal({
      runId: run.id,
      agentId: a1.id,
      summary: 'Completed memo',
      artifacts: ['memo.md'],
    })
    store.setRunWinnerProposal(run.id, proposal.id)
    store.updateRunStatus(run.id, 'completed')

    const updatedRun = store.getRun(run.id)!
    const reportInput = buildSprawlReportInput({
      store,
      run: updatedRun,
      winnerProposal: proposal,
      winnerAgent: store.getAgent(a1.id),
      completedAt: '2026-12-30T00:10:00.000Z',
      durationMs: 12_000,
    })
    expect(reportInput.totalTokensIn).toBe(100)
    expect(reportInput.findings).toHaveLength(1)
    expect(reportInput.deadEnds).toHaveLength(1)

    const outputDir = join(root, 'exported')
    const events: string[] = []
    const finalized = await completeRunFinalization({
      runId: run.id,
      store,
      workspaceManager: wm,
      outcome: 'accepted',
      stopReason: 'Human accepted',
      winningProposalId: proposal.id,
      promotionStrategy: 'branch',
      outputDir,
      startedAtMs: 0,
      nowMs: () => 5_000,
      emit: (ev) => events.push(ev.type),
    })

    expect(finalized.outcome).toBe('accepted')
    expect(finalized.promotion?.mode).toBe('non-repo')
    expect(readFileSync(join(outputDir, 'memo.md'), 'utf8')).toContain('All clear')
    expect(readFileSync(finalized.reportPath!, 'utf8')).toContain('Key architectural finding')
    expect(events).toContain('run_finished')

    // Standalone report without winner also writes cleanly
    const standalone = await finalizeRunResult({
      store,
      workspaceManager: wm,
      run: updatedRun,
      winnerProposal: null,
      winnerAgent: null,
      completedAt: '2026-12-30T00:11:00.000Z',
      durationMs: 1_000,
      promotionStrategy: 'result-only',
    })
    expect(standalone.promotion).toBeNull()
    expect(readFileSync(standalone.reportPath, 'utf8')).toContain('No winning solution')

    flushSqliteWal(store)
  })

  it('synthesizes diverse children via driver turn and falls back cleanly on invalid JSON', async () => {
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'synth-run',
      prompt: 'Fix memory leak',
      mode: 'non-repo',
      rootPath: '/tmp/synth',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
    })
    const parent = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Heap snapshot analysis',
      angle: 'Allocation tracing',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/synth/a1',
      scopedChannelId: channels.rootScoped.id,
    })

    const config = makeConfig()
    const validChildren = await synthesizeDiverseChildren({
      store,
      run,
      parent,
      drivers: new Map<HarnessKind, CliDriver>([
        [
          'agy',
          makeSynthDriver(
            JSON.stringify([
              {
                hypothesis: 'Replace global event listener map with WeakMap',
                angle: 'Garbage collection lifecycle',
              },
              {
                hypothesis: 'Bound ring buffer capacity for streaming logs',
                angle: 'Memory cap enforcement',
              },
            ]),
          ),
        ],
      ]),
      config,
      runDir: '/tmp/synth',
    })
    expect(validChildren).toHaveLength(2)
    expect(validChildren[0]?.hypothesis).toContain('WeakMap')

    // Invalid output triggers deterministic diversity-validated fallback
    const fallbackChildren = await synthesizeDiverseChildren({
      store,
      run,
      parent,
      drivers: new Map<HarnessKind, CliDriver>([['agy', makeSynthDriver('not valid json')]]),
      config,
      runDir: '/tmp/synth',
    })
    expect(fallbackChildren).toHaveLength(2)
    expect(
      validateSpawnDiversity({
        run,
        parent,
        totalAgentsInRun: 1,
        existingChildren: [],
        children: fallbackChildren,
      }).ok,
    ).toBe(true)
  })

  it('cleans up agent workspaces when finalizing a cancelled run', async () => {
    const root = makeTempDir('sprawl-fin-cancel-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'fin-cancel', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'fin-cancel',
      prompt: 'Cancel cleanup test',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    const ws = await wm.createRootWorkspace('a1')
    store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'cancelled',
      workspacePath: ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.updateRunStatus(run.id, 'cancelled')

    const result = await completeRunFinalization({
      runId: run.id,
      store,
      workspaceManager: wm,
      outcome: 'cancelled',
      stopReason: 'User cancelled',
      winningProposalId: null,
      promotionStrategy: 'branch',
      startedAtMs: 0,
      nowMs: () => 500,
      emit: () => {},
    })
    expect(result.outcome).toBe('cancelled')
    expect(wm.getAgentWorkspace('a1')).toBeUndefined()
  })

  it('immediately stops synthesizer session and aborts without falling back when AbortSignal fires during driver.start()', async () => {
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'synth-abort-race',
      prompt: 'Abort synthesizer during start',
      mode: 'non-repo',
      rootPath: '/tmp/synth-abort',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
    })
    const parent = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Initial approach',
      angle: 'Baseline',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: '/tmp/synth-abort/a1',
      scopedChannelId: channels.rootScoped.id,
    })

    let startEntered!: () => void
    const startEnteredPromise = new Promise<void>((r) => {
      startEntered = r
    })
    let releaseStart!: () => void
    const startGate = new Promise<void>((r) => {
      releaseStart = r
    })

    const stopSignals: Array<NodeJS.Signals | undefined> = []
    let eventsIterated = false
    const hangingDriver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        startEntered()
        await startGate
        // Queue never closes on its own; without post-start abort check this would hang until timeoutMs
        const q = new AsyncEventQueue<AgentTurnEvent>()
        return {
          pid: undefined,
          sessionId: 'synth-sess-aborted',
          async sendTurn() {},
          events: () => {
            eventsIterated = true
            return q
          },
          async stop(sig) {
            stopSignals.push(sig)
            q.close()
          },
        }
      },
    }

    const controller = new AbortController()
    const startedAt = Date.now()
    const synthPromise = synthesizeDiverseChildren({
      store,
      run,
      parent,
      drivers: new Map<HarnessKind, CliDriver>([['agy', hangingDriver]]),
      config: makeConfig(),
      runDir: '/tmp/synth-abort',
      timeoutMs: 30_000,
      signal: controller.signal,
    })

    await startEnteredPromise
    controller.abort('run cancelled while synthesizer starting')
    releaseStart()

    await expect(synthPromise).rejects.toThrow(OrchestratorError)
    const elapsedMs = Date.now() - startedAt

    expect(elapsedMs).toBeLessThan(5_000)
    expect(stopSignals).toEqual(['SIGTERM'])
    expect(eventsIterated).toBe(false)
  })

  it('cleans up synthesizer session if session.events() throws synchronously and falls back cleanly', async () => {
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'synth-events-throw',
      prompt: 'Synchronous events() failure cleanup',
      mode: 'non-repo',
      rootPath: '/tmp/synth-throw',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
    })
    const parent = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Initial approach',
      angle: 'Baseline',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: '/tmp/synth-throw/a1',
      scopedChannelId: channels.rootScoped.id,
    })

    const stopSignals: Array<NodeJS.Signals | undefined> = []
    const throwingDriver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        return {
          pid: undefined,
          sessionId: 'synth-throw',
          async sendTurn() {},
          events() {
            throw new Error('broken event stream')
          },
          async stop(sig) {
            stopSignals.push(sig)
          },
        }
      },
    }

    const fallbackChildren = await synthesizeDiverseChildren({
      store,
      run,
      parent,
      drivers: new Map<HarnessKind, CliDriver>([['agy', throwingDriver]]),
      config: makeConfig(),
      runDir: '/tmp/synth-throw',
      timeoutMs: 30_000,
    })
    expect(stopSignals).toEqual(['SIGTERM'])
    expect(fallbackChildren).toHaveLength(2)
    expect(
      validateSpawnDiversity({
        run,
        parent,
        totalAgentsInRun: 1,
        existingChildren: [],
        children: fallbackChildren,
      }).ok,
    ).toBe(true)
  })

  it('fails over synthesizer away from an unhealthy parent profile to a healthy pool profile and recovers once healthy again', async () => {
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'synth-health-failover',
      prompt: 'Evaluate global energy transition scenarios for 2030',
      mode: 'non-repo',
      rootPath: '/tmp/synth-failover',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
    })
    const parent = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Baseline empirical forecast',
      angle: 'Primary datasets',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/synth-failover/a1',
      scopedChannelId: channels.rootScoped.id,
    })

    const profileHealth = new ProfileHealthTracker()
    profileHealth.recordProviderFailure('pi', {
      fatal: true,
      reason: 'HTTP 403 Cloudflare WAF blocked',
    })

    const calledDrivers: string[] = []
    const piDriver: CliDriver = {
      kind: 'pi',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        calledDrivers.push('pi')
        const q = new AsyncEventQueue<AgentTurnEvent>()
        q.push({
          type: 'text',
          text: JSON.stringify([
            {
              hypothesis: 'Grid interconnection queue bottlenecks constrain solar growth',
              angle: 'Regulatory permitting delays',
            },
            {
              hypothesis: 'Industrial heat electrification accelerates demand curves',
              angle: 'End-use sector economics',
            },
          ]),
        })
        q.push({ type: 'turn_complete' })
        q.close()
        return {
          pid: undefined,
          sessionId: 'pi-synth',
          async sendTurn() {},
          events: () => q,
          async stop() {
            q.close()
          },
        }
      },
    }

    const agyDriver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        calledDrivers.push('agy')
        const q = new AsyncEventQueue<AgentTurnEvent>()
        q.push({
          type: 'text',
          text: JSON.stringify([
            {
              hypothesis: 'Battery manufacturing oversupply collapses storage capex',
              angle: 'Supply-chain learning curve analysis',
            },
            {
              hypothesis: 'Sovereign trade tariffs fragment solar wafer markets',
              angle: 'Geopolitical policy sensitivity',
            },
          ]),
        })
        q.push({ type: 'turn_complete' })
        q.close()
        return {
          pid: undefined,
          sessionId: 'agy-synth',
          async sendTurn() {},
          events: () => q,
          async stop() {
            q.close()
          },
        }
      },
    }

    const drivers = new Map<HarnessKind, CliDriver>([
      ['pi', piDriver],
      ['agy', agyDriver],
    ])

    // Step 1: pi is unhealthy -> synthesizer swaps to healthy agy without touching pi
    const firstBatch = await synthesizeDiverseChildren({
      store,
      run,
      parent,
      drivers,
      config: makeConfig(),
      runDir: '/tmp/synth-failover',
      profileHealth,
    })
    expect(calledDrivers).toEqual(['agy'])
    expect(firstBatch).toHaveLength(2)
    expect(firstBatch[0]?.hypothesis).toContain('Battery manufacturing')

    // Step 2: pi recovers -> synthesizer returns to parent profile pi
    profileHealth.recordSuccess('pi')
    const secondBatch = await synthesizeDiverseChildren({
      store,
      run,
      parent,
      drivers,
      config: makeConfig(),
      runDir: '/tmp/synth-failover',
      profileHealth,
    })
    expect(calledDrivers).toEqual(['agy', 'pi'])
    expect(secondBatch).toHaveLength(2)
    expect(secondBatch[0]?.hypothesis).toContain('Grid interconnection')
  })
})
