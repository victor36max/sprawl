import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
import { buildFallbackDiverseChildren } from '@/orchestrator/prompts'
import { ProfileHealthTracker } from '@/orchestrator/profile-health'
import { OrchestratorError } from '@/orchestrator/types'
import { collectRunPriorDeadEnds, SprawlStore } from '@/store/index'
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
    maxDepth: 2,
    maxAgents: 10,
    maxConcurrent: 4,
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
        activeAgentsInRun: 1,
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
        activeAgentsInRun: 1,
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

  it('feeds prior #dead-ends and pruned cousin branches into synthesizeDiverseChildren and guarantees fallback candidates avoid them', async () => {
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'synth-dead-ends-guard',
      prompt: 'Eliminate p99 latency spikes in request allocator',
      mode: 'repo',
      rootPath: '/tmp/synth-dead-ends',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
    })

    const cousinRoot = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Memory allocator root track',
      angle: 'Allocator internals',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: '/tmp/synth-dead-ends/a1',
      scopedChannelId: channels.rootScoped.id,
    })
    const prunedCousin = store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: cousinRoot.id,
      depth: 1,
      hypothesis: 'Pin hugepage mmap buffers for slab storage',
      angle: 'Linux MAP_HUGETLB backing',
      profileName: 'pi',
      harness: 'pi',
      status: 'pruned',
      workspacePath: '/tmp/synth-dead-ends/a1.1',
      scopedChannelId: channels.rootScoped.id,
    })
    expect(prunedCousin.status).toBe('pruned')

    const parent = store.createAgent({
      id: 'a2',
      runId: run.id,
      depth: 0,
      hypothesis: 'Concurrency scheduling root track',
      angle: 'Queueing dynamics',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: '/tmp/synth-dead-ends/a2',
      scopedChannelId: channels.rootScoped.id,
    })

    // Seed a structured #dead-ends message from an earlier wave AND a dead-end matching pass-0 fallback output
    const baselineFallback = buildFallbackDiverseChildren({
      run,
      parent,
      activeAgentsInRun: 3,
      existingChildren: [],
      targetCount: 2,
    })
    expect(baselineFallback).toHaveLength(2)

    store.postChannelMessage({
      runId: run.id,
      channelId: channels.deadEnds.id,
      senderAgentId: cousinRoot.id,
      senderLabel: 'a1 (agy)',
      body: 'Use fixed static slab pool allocator for request frames',
      metadata: {
        deadEnd: {
          hypothesis: 'Use fixed static slab pool allocator for request frames',
          rootCause: 'Head-of-line queueing past 64 concurrent requests',
          evidence: 'bench/slab.test.ts p99=88ms',
          reopenIf: 'Dynamic spillover queue is added or max concurrency <= 16',
          source: 'post_message',
        },
      },
    })
    store.postChannelMessage({
      runId: run.id,
      channelId: channels.deadEnds.id,
      senderAgentId: cousinRoot.id,
      senderLabel: 'a1 (agy)',
      body: baselineFallback[0]!.hypothesis,
      metadata: {
        deadEnd: {
          hypothesis: baselineFallback[0]!.hypothesis,
          rootCause: 'Already falsified pass-0 baseline hypothesis in earlier wave',
          reopenIf: 'Benchmark harness is replaced',
          source: 'post_message',
        },
      },
    })

    const deadEndMessages = store.listChannelMessages(run.id, channels.deadEnds.id)
    const prunedAgents = store.listAgents(run.id, { status: 'pruned' })
    const priorDeadEnds = collectRunPriorDeadEnds({ deadEndMessages, prunedAgents })
    expect(priorDeadEnds.length).toBeGreaterThanOrEqual(3)

    // 1. Driver synthesizer receives formatted anti-pheromone #dead-ends in its prompt; if it still echoes
    //    a prior #dead-ends hypothesis, synthesizeDiverseChildren rejects it and falls back cleanly.
    const capturedPrompts: string[] = []
    const collidingDriver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(req): Promise<AgentSessionHandle> {
        capturedPrompts.push(req.initialPrompt)
        const q = new AsyncEventQueue<AgentTurnEvent>()
        q.push({
          type: 'text',
          text: JSON.stringify([
            {
              hypothesis: 'Use fixed static slab pool allocator for request frames',
              angle: 'Preallocated contiguous frame ring',
            },
            {
              hypothesis: 'Introduce adaptive token bucket pacing on ingress',
              angle: 'Rate limiting backpressure',
            },
          ]),
        })
        q.push({ type: 'turn_complete' })
        q.close()
        return {
          pid: undefined,
          sessionId: 'synth-dead-end-collide',
          async sendTurn() {},
          events: () => q,
          async stop() {
            q.close()
          },
        }
      },
    }

    const fromDriverFallback = await synthesizeDiverseChildren({
      store,
      run,
      parent,
      drivers: new Map<HarnessKind, CliDriver>([['agy', collidingDriver]]),
      config: makeConfig(),
      runDir: '/tmp/synth-dead-ends',
    })

    expect(capturedPrompts).toHaveLength(1)
    expect(capturedPrompts[0]).toContain(
      'Avoid Use fixed static slab pool allocator for request frames',
    )
    expect(capturedPrompts[0]).toContain(
      'Reopen ONLY if: Dynamic spillover queue is added or max concurrency <= 16',
    )
    expect(fromDriverFallback).toHaveLength(2)
    // Fallback skipped both the colliding driver output AND the pass-0 template that collided with #dead-ends
    expect(fromDriverFallback.some((c) => c.hypothesis.includes('static slab pool'))).toBe(false)
    expect(fromDriverFallback[0]?.hypothesis).not.toBe(baselineFallback[0]?.hypothesis)
    expect(
      validateSpawnDiversity({
        run,
        parent,
        activeAgentsInRun: 3,
        existingChildren: [],
        priorDeadEnds,
        children: fromDriverFallback,
      }).ok,
    ).toBe(true)

    // 2. Custom synthesizer colliding with an unmessaged pruned cousin branch is also rejected in favor of diverse fallback
    const fromCustomFallback = await synthesizeDiverseChildren({
      store,
      run,
      parent,
      drivers: new Map<HarnessKind, CliDriver>(),
      config: makeConfig(),
      runDir: '/tmp/synth-dead-ends',
      customSynthesizer: async () => [
        {
          hypothesis: 'Pin hugepage mmap buffers for slab storage',
          angle: 'Kernel hugepage allocation table',
        },
        {
          hypothesis: 'Partition lock-free queues per CPU core',
          angle: 'NUMA-local scheduling queues',
        },
      ],
    })

    expect(fromCustomFallback).toHaveLength(2)
    expect(fromCustomFallback.some((c) => c.hypothesis.includes('hugepage mmap'))).toBe(false)
    expect(
      validateSpawnDiversity({
        run,
        parent,
        activeAgentsInRun: 3,
        existingChildren: [],
        priorDeadEnds,
        children: fromCustomFallback,
      }).ok,
    ).toBe(true)
  })

  it('populates winner composedFrom provenance in SPRAWL_REPORT.md from branch_cherry_picked SQLite events', () => {
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'compose-report-run',
      prompt: 'Compose best fix and tests',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: '/tmp/compose-report',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Synthesize',
      profileName: 'claude',
      harness: 'claude',
      status: 'completed',
      workspacePath: '/tmp/compose-report/a0',
      scopedChannelId: channels.rootScoped.id,
    })
    const proposal = store.createProposal({
      runId: run.id,
      agentId: a0.id,
      summary: 'Composed fix from a1 and tests from a2',
    })
    store.appendEvent({
      runId: run.id,
      agentId: a0.id,
      kind: 'branch_cherry_picked',
      payload: { sourceAgentId: 'a1', targetAgentId: a0.id, paths: ['fix.ts'] },
    })
    store.appendEvent({
      runId: run.id,
      agentId: a0.id,
      kind: 'branch_cherry_picked',
      payload: { sourceAgentId: 'a2', targetAgentId: a0.id, paths: ['fix.test.ts'] },
    })

    const reportInput = buildSprawlReportInput({
      store,
      run,
      winnerProposal: proposal,
      winnerAgent: a0,
      completedAt: '2026-12-30T00:05:00.000Z',
      durationMs: 5_000,
    })
    expect(reportInput.winner?.composedFrom).toEqual(['a1', 'a2'])
    expect(reportInput.elites).toBeUndefined()

    // Recording elites populates reportInput.elites for SPRAWL_REPORT.md
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Lock-free ring',
      angle: 'Atomics',
      profileName: 'codex-high',
      harness: 'codex',
      status: 'completed',
      workspacePath: '/tmp/compose-report/a1',
      scopedChannelId: channels.rootScoped.id,
    })
    const saved = store.upsertElite({
      runId: run.id,
      agentId: a1.id,
      niche: 'lock-free-ring',
      summary: 'Lock-free ring implementation',
      evidence: '420k ops/s; unit tests pass',
      score: 420_000,
      snapshotRef: '/tmp/compose-report/a1',
    })
    const withElitesInput = buildSprawlReportInput({
      store,
      run,
      winnerProposal: proposal,
      winnerAgent: a0,
      completedAt: '2026-12-30T00:05:00.000Z',
      durationMs: 5_000,
    })
    expect(withElitesInput.elites).toEqual([
      {
        id: saved.elite.id,
        niche: 'lock-free-ring',
        agentId: a1.id,
        harness: 'codex',
        profileName: 'codex-high',
        summary: 'Lock-free ring implementation',
        evidence: '420k ops/s; unit tests pass',
        score: 420_000,
        snapshotRef: '/tmp/compose-report/a1',
        parentEliteIds: [],
      },
    ])
  })

  it('promotes a verified child worktree (including uncommitted edits) directly via source_agent_id, preserves its workspace, and records provenance in SPRAWL_REPORT.md', async () => {
    const repoDir = makeTempDir('sprawl-fin-src-repo-')
    execFileSync('git', ['init', '-q'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
    writeFileSync(join(repoDir, 'app.ts'), 'export const answer = 1\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir })

    const detection = await detectWorkspace(repoDir)
    const wm = createWorkspaceManager({ runId: 'fin-src-repo', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'fin-src-repo',
      prompt: 'Promote verified Synthesizer branch directly',
      mode: 'repo',
      workspaceMode: 'worktree',
      rootPath: repoDir,
      baseCommit: detection.mode === 'repo' ? detection.baseCommit : null,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })

    const wsA0 = await wm.createRootWorkspace('a0')
    const wsA1 = await wm.createChildWorkspace('a0', 'a1')
    const wsA2 = await wm.createChildWorkspace('a0', 'a2')

    // Lead a0 makes ZERO edits; Synthesizer child a2 commits one file and leaves another uncommitted!
    writeFileSync(join(wsA2.path, 'app.ts'), 'export const answer = 42\n', 'utf8')
    execFileSync('git', ['add', 'app.ts'], { cwd: wsA2.path })
    execFileSync('git', ['commit', '-q', '-m', 'a2 fix'], { cwd: wsA2.path })
    writeFileSync(join(wsA2.path, 'extra.ts'), 'export const extra = "uncommitted"\n', 'utf8')

    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'completed',
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Sibling branch',
      angle: 'Helper',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: wsA1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      specialization: 'synthesizer',
      hypothesis: 'Synthesize winning solution',
      angle: 'Combine and verify',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: wsA2.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.appendEvent({
      runId: run.id,
      agentId: 'a2',
      kind: 'branch_cherry_picked',
      payload: { sourceAgentId: 'a1', targetAgentId: 'a2', paths: ['app.ts'] },
    })

    const proposal = store.createProposal({
      runId: run.id,
      agentId: 'a0',
      sourceAgentId: 'a2',
      summary: 'Verified Synthesizer a2 directly without copying into a0.',
    })
    store.setRunWinnerProposal(run.id, proposal.id)
    store.updateRunStatus(run.id, 'completed')

    const finalized = await completeRunFinalization({
      runId: run.id,
      store,
      workspaceManager: wm,
      outcome: 'accepted',
      stopReason: 'Lead finalized a2',
      winningProposalId: proposal.id,
      promotionStrategy: 'branch',
      startedAtMs: 0,
      nowMs: () => 2_500,
      emit: () => {},
    })

    expect(finalized.promotion?.mode).toBe('repo')
    if (finalized.promotion?.mode === 'repo') {
      expect(finalized.promotion.branchName).toBe('sprawl/fin-src-repo')
      expect(finalized.promotion.diffStats.filesChanged).toBe(2)
      expect(finalized.promotion.diffStats.changedFiles).toEqual(['app.ts', 'extra.ts'])
      const branchApp = execFileSync('git', ['show', 'sprawl/fin-src-repo:app.ts'], {
        cwd: repoDir,
        encoding: 'utf8',
      })
      const branchExtra = execFileSync('git', ['show', 'sprawl/fin-src-repo:extra.ts'], {
        cwd: repoDir,
        encoding: 'utf8',
      })
      expect(branchApp).toContain('answer = 42')
      expect(branchExtra).toContain('uncommitted')
    }

    // Both a0 and promoted source a2 workspaces are preserved while non-winning a1 is cleaned up
    expect(existsSync(wsA0.path)).toBe(true)
    expect(existsSync(wsA2.path)).toBe(true)
    expect(existsSync(wsA1.path)).toBe(false)

    // SPRAWL_REPORT.md reflects combined Promoted from + Composed provenance and marks a2 winner
    const reportMd = readFileSync(finalized.reportPath!, 'utf8')
    expect(reportMd).toContain('- **Branch Provenance:** Promoted from: a2 · Composed: a1')
    expect(reportMd).toContain('a2 [completed] (pi) — Synthesize winning solution ★ WINNER')

    // run_finished event persists sourceAgentId and composedFrom
    const finishedEvents = store.listEvents(run.id, { kind: 'run_finished' })
    expect(finishedEvents[0]?.payload).toMatchObject({
      sourceAgentId: 'a2',
      composedFrom: ['a1'],
    })
  })

  it('exports non-repo sandbox artifacts directly from source_agent_id without copying into a0 sandbox', async () => {
    const root = makeTempDir('sprawl-fin-src-nonrepo-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'fin-src-nonrepo', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'fin-src-nonrepo',
      prompt: 'Produce verified research brief in child sandbox',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })

    const wsA0 = await wm.createRootWorkspace('a0')
    const wsA2 = await wm.createChildWorkspace('a0', 'a2')
    writeFileSync(join(wsA2.path, 'brief.md'), '# Verified Brief\nFrom a2 sandbox.\n', 'utf8')

    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'completed',
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Draft brief',
      angle: 'Primary sources',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: wsA2.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const proposal = store.createProposal({
      runId: run.id,
      agentId: 'a0',
      sourceAgentId: 'a2',
      summary: 'Promoted verified brief from a2.',
      artifacts: ['brief.md'],
    })
    store.setRunWinnerProposal(run.id, proposal.id)
    store.updateRunStatus(run.id, 'completed')

    const outputDir = join(root, 'exported-a2')
    const finalized = await completeRunFinalization({
      runId: run.id,
      store,
      workspaceManager: wm,
      outcome: 'accepted',
      stopReason: 'Lead finalized a2 sandbox',
      winningProposalId: proposal.id,
      promotionStrategy: 'branch',
      outputDir,
      startedAtMs: 0,
      nowMs: () => 1_500,
      emit: () => {},
    })

    expect(finalized.promotion?.mode).toBe('non-repo')
    expect(readFileSync(join(outputDir, 'brief.md'), 'utf8')).toContain('From a2 sandbox.')
    const reportMd = readFileSync(finalized.reportPath!, 'utf8')
    expect(reportMd).toContain('- **Branch Provenance:** Promoted from: a2')
  })
})
