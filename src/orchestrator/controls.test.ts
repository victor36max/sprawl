import { mkdtempSync, rmSync } from 'node:fs'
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
import { SprawlToolService } from '@/mcp/tool-service'
import {
  applyRuntimeGuardrails,
  buildOrchestratorSnapshot,
  cancelRemainingNonTerminalAgents,
  completeWinningAgent,
  evaluateSwarmQuiescence,
  expandBranch,
  markAgentBranchExhausted,
  notifyParentOfAgentFailure,
  notifyParentOfChildStall,
  notifyParentOfSolutionProposal,
  pruneBranchManually,
  recordMessageWatchdogProgress,
  steerRun,
} from '@/orchestrator/controls'
import { ProfileHealthTracker } from '@/orchestrator/profile-health'
import { MessageRouter } from '@/orchestrator/router'
import { ConcurrencySemaphore } from '@/orchestrator/semaphore'
import { OrchestratorError, type OrchestratorEvent } from '@/orchestrator/types'
import { SwarmWatchdog } from '@/orchestrator/watchdog'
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

const BASE_CONFIG: ResolvedRunConfig = {
  branchFactor: 2,
  leadFraming: false,
  maxDepth: 2,
  maxAgents: 6,
  maxConcurrent: 2,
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

describe('orchestrator/controls', () => {
  it('supports snapshot, global/agent steering, manual expand with cap checks, manual prune, and cancellation', async () => {
    const root = makeTempDir('sprawl-ctrl-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'ctrl-1', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'ctrl-1',
      prompt: 'Solve puzzle',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    const ws1 = await wm.createRootWorkspace('a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Root track alpha',
      angle: 'Analytical modeling',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const woken: string[] = []
    const events: OrchestratorEvent[] = []
    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => woken.push(req.agentId),
    })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0, nowMs: () => 500 })

    // Steering global & agent wakes sleeping agent
    steerRun({
      runId: run.id,
      store,
      router,
      watchdog: wd,
      target: { scope: 'global' },
      message: 'Focus on memory usage',
      emit: (ev) => events.push(ev),
      scheduleWake: (id) => woken.push(id),
    })
    expect(woken).toContain('a1')

    expect(() =>
      steerRun({
        runId: run.id,
        store,
        router,
        watchdog: wd,
        target: { scope: 'global' },
        message: '   ',
        emit: () => {},
        scheduleWake: () => {},
      }),
    ).toThrow(OrchestratorError)

    // Snapshot reflects counts
    const snap = buildOrchestratorSnapshot({
      runId: run.id,
      store,
      semaphore: sem,
      startedAtMs: 100,
      nowMs: () => 600,
      pendingHumanGate: null,
      mcpBaseUrl: 'http://127.0.0.1:1234',
    })
    expect(snap.totalAgents).toBe(1)
    expect(snap.elapsedMs).toBe(500)

    // Manual expand spawns 2 diverse children
    const toolService = new SprawlToolService({
      store,
      harnessPool: [
        { name: 'agy', harness: 'agy', model: null },
        { name: 'pi', harness: 'pi', model: null },
      ],
      callbacks: {
        createChildWorkspace: async (req) => {
          const childWs = await wm.createChildWorkspace(req.parent.id, req.childId)
          return childWs.path
        },
      },
    })

    const spawned = await expandBranch({
      runId: run.id,
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>(),
      config: BASE_CONFIG,
      semaphore: sem,
      scheduledAgents: new Set<string>(),
      toolService,
      agentId: a1.id,
      source: 'manual',
      signal: new AbortController().signal,
      emit: (ev) => events.push(ev),
      emitCapReached: () => {},
    })
    expect(spawned.children).toHaveLength(2)

    // Expanding a depth-1 child violates maxDepth=1
    await expect(
      expandBranch({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>(),
        config: BASE_CONFIG,
        semaphore: sem,
        scheduledAgents: new Set<string>(),
        toolService,
        agentId: spawned.children[0]!.id,
        source: 'manual',
        signal: new AbortController().signal,
        emit: () => {},
        emitCapReached: () => {},
      }),
    ).rejects.toThrow(OrchestratorError)

    // Manual prune prunes child, logs to #dead-ends, and notifies parent
    const terminated: string[] = []
    const pruned = await pruneBranchManually({
      runId: run.id,
      store,
      router,
      agentId: spawned.children[0]!.id,
      reason: 'dead end in manual check',
      emit: (ev) => events.push(ev),
      terminateAndCleanup: async (ids) => {
        terminated.push(...ids)
      },
      requestQuiescenceCheck: () => {},
    })
    expect(pruned).toHaveLength(1)
    expect(terminated).toEqual([spawned.children[0]!.id])
    expect(store.getAgent(spawned.children[0]!.id)?.status).toBe('pruned')

    // Quiescence wakes parent when all children finish
    store.transitionAgentStatus(spawned.children[1]!.id, 'running')
    store.transitionAgentStatus(spawned.children[1]!.id, 'completed')
    const wakesFromQuiescence: string[] = []
    await evaluateSwarmQuiescence({
      runId: run.id,
      store,
      router,
      watchdog: wd,
      notifiedAllChildrenDoneParents: new Set<string>(),
      scheduleLaunch: () => {},
      scheduleWake: (id) => wakesFromQuiescence.push(id),
      handleWatchdogStall: async () => {},
      markBranchExhausted: () => {},
      requestQuiescenceCheck: () => {},
      finalizeOnExhaustion: async () => {},
    })
    expect(wakesFromQuiescence).toContain(a1.id)

    // Cancel remaining non-terminal agents
    cancelRemainingNonTerminalAgents({
      runId: run.id,
      store,
      emit: (ev) => events.push(ev),
    })
    expect(store.getAgent(a1.id)?.status).toBe('cancelled')
  })

  it('stops a running agent and releases its semaphore slot when expandBranch is called on a running branch', async () => {
    const root = makeTempDir('sprawl-ctrl-run-exp-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'ctrl-run-exp', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'ctrl-run-exp',
      prompt: 'Expand running branch',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 1,
    })
    const ws1 = await wm.createRootWorkspace('a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Running root',
      angle: 'Baseline',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const sem = new ConcurrencySemaphore(1)
    await sem.acquire(a1.id)
    expect(sem.activeCount).toBe(1)

    const stoppedIds: string[] = []
    const toolService = new SprawlToolService({
      store,
      harnessPool: [
        { name: 'agy', harness: 'agy', model: null },
        { name: 'pi', harness: 'pi', model: null },
      ],
      callbacks: {
        createChildWorkspace: async (req) => {
          const childWs = await wm.createChildWorkspace(req.parent.id, req.childId)
          return childWs.path
        },
      },
    })

    const spawned = await expandBranch({
      runId: run.id,
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>(),
      config: BASE_CONFIG,
      semaphore: sem,
      scheduledAgents: new Set<string>(),
      toolService,
      agentId: a1.id,
      source: 'watchdog',
      signal: new AbortController().signal,
      emit: () => {},
      emitCapReached: () => {},
      stopRunningAgent: async (id) => {
        stoppedIds.push(id)
        sem.release(id)
      },
    })

    expect(stoppedIds).toEqual([a1.id])
    expect(sem.activeCount).toBe(0)
    expect(store.getAgent(a1.id)?.status).toBe('sleeping')
    expect(spawned.children).toHaveLength(2)
  })

  it('completes queued agents cleanly via markAgentBranchExhausted/completeWinningAgent and stops hung children on time_budget_exceeded parent wake', async () => {
    const root = makeTempDir('sprawl-ctrl-regressions-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'ctrl-reg', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'ctrl-reg',
      prompt: 'Regression checks',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 1,
    })
    const ws1 = await wm.createRootWorkspace('a1')
    const ws2 = await wm.createRootWorkspace('a2')
    const wsChild = await wm.createChildWorkspace('a1', 'a1.1')

    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Parent',
      angle: 'P1',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      depth: 0,
      hypothesis: 'Queued winner',
      angle: 'P2',
      profileName: 'pi',
      harness: 'pi',
      status: 'queued',
      workspacePath: ws2.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const a3 = store.createAgent({
      id: 'a3',
      runId: run.id,
      depth: 0,
      hypothesis: 'Queued exhausted',
      angle: 'P3',
      profileName: 'pi',
      harness: 'pi',
      status: 'queued',
      workspacePath: ws2.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const child = store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: a1.id,
      depth: 1,
      hypothesis: 'Hung child',
      angle: 'C1',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: wsChild.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const sem = new ConcurrencySemaphore(1)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const events: OrchestratorEvent[] = []

    // 1. queued -> completed succeeds cleanly in completeWinningAgent & markAgentBranchExhausted
    completeWinningAgent({
      runId: run.id,
      store,
      winnerAgentId: a2.id,
      emit: (ev) => events.push(ev),
    })
    expect(store.getAgent(a2.id)?.status).toBe('completed')

    await markAgentBranchExhausted({
      runId: run.id,
      store,
      semaphore: sem,
      router,
      scheduledAgents: new Set([a3.id]),
      pendingWakeAgents: new Set(),
      agentId: a3.id,
      emit: (ev) => events.push(ev),
      hasLiveSession: () => false,
      stopAgent: async () => {},
      trackTask: () => {},
      awaitStop: false,
    })
    expect(store.getAgent(a3.id)?.status).toBe('completed')

    // 2. Hung child time_budget_exceeded -> wake_parent stops child, transitions running -> sleeping, frees slot, wakes parent
    await sem.acquire(child.id)
    expect(sem.activeCount).toBe(1)

    const stopped: string[] = []
    const woken: string[] = []
    await notifyParentOfChildStall({
      runId: run.id,
      store,
      semaphore: sem,
      router,
      child,
      parentAgentId: a1.id,
      reason: 'time_budget_exceeded',
      detail: 'Child hung past idle budget',
      emit: (ev) => events.push(ev),
      hasLiveSession: (id) => id === child.id,
      stopAgent: async (id) => {
        stopped.push(id)
        sem.release(id)
      },
      isRunActive: () => true,
      scheduleWake: (id) => woken.push(id),
    })

    expect(stopped).toEqual([child.id])
    expect(sem.activeCount).toBe(0)
    expect(store.getAgent(child.id)?.status).toBe('sleeping')
    expect(woken).toEqual([a1.id])
    expect(router.hasPendingWork(a1.id)).toBe(true)
  })

  it('releases active semaphore slot when expandBranch is called on a queued agent whose slot was just granted', async () => {
    const root = makeTempDir('sprawl-ctrl-queued-slot-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'ctrl-queued-slot', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'ctrl-queued-slot',
      prompt: 'Expand queued branch with granted slot',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 1,
    })
    const ws1 = await wm.createRootWorkspace('a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Queued root with freshly acquired slot',
      angle: 'Baseline',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const sem = new ConcurrencySemaphore(1)
    await sem.acquire(a1.id)
    expect(sem.hasActive(a1.id)).toBe(true)

    const stoppedIds: string[] = []
    const toolService = new SprawlToolService({
      store,
      harnessPool: [
        { name: 'agy', harness: 'agy', model: null },
        { name: 'pi', harness: 'pi', model: null },
      ],
      callbacks: {
        createChildWorkspace: async (req) => {
          const childWs = await wm.createChildWorkspace(req.parent.id, req.childId)
          return childWs.path
        },
      },
    })

    const spawned = await expandBranch({
      runId: run.id,
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>(),
      config: BASE_CONFIG,
      semaphore: sem,
      scheduledAgents: new Set<string>([a1.id]),
      toolService,
      agentId: a1.id,
      source: 'manual',
      signal: new AbortController().signal,
      emit: () => {},
      emitCapReached: () => {},
      stopRunningAgent: async (id) => {
        stoppedIds.push(id)
        sem.release(id)
      },
    })

    expect(stoppedIds).toEqual([a1.id])
    expect(sem.hasActive(a1.id)).toBe(false)
    expect(sem.activeCount).toBe(0)
    expect(store.getAgent(a1.id)?.status).toBe('sleeping')
    expect(spawned.children).toHaveLength(2)
  })

  it('aborts expandBranch without spawning fallback children when AbortSignal fires during synthesis', async () => {
    const root = makeTempDir('sprawl-ctrl-expand-abort-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'ctrl-expand-abort', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'ctrl-expand-abort',
      prompt: 'Abort expandBranch during synthesis',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const ws1 = await wm.createRootWorkspace('a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Paused parent',
      angle: 'Baseline',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    let synthEntered!: () => void
    const synthEnteredPromise = new Promise<void>((r) => {
      synthEntered = r
    })
    const synthDriver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        synthEntered()
        const q = new AsyncEventQueue<AgentTurnEvent>()
        return {
          pid: undefined,
          sessionId: 'synth-abort',
          async sendTurn() {},
          events: () => q,
          async stop() {
            q.close()
          },
        }
      },
    }

    const controller = new AbortController()
    const toolService = new SprawlToolService({
      store,
      harnessPool: [
        { name: 'agy', harness: 'agy', model: null },
        { name: 'pi', harness: 'pi', model: null },
      ],
      callbacks: {
        createChildWorkspace: async (req) => {
          const childWs = await wm.createChildWorkspace(req.parent.id, req.childId)
          return childWs.path
        },
      },
    })

    const expandPromise = expandBranch({
      runId: run.id,
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([['agy', synthDriver]]),
      config: BASE_CONFIG,
      semaphore: new ConcurrencySemaphore(2),
      scheduledAgents: new Set<string>(),
      toolService,
      agentId: a1.id,
      source: 'watchdog',
      signal: controller.signal,
      emit: () => {},
      emitCapReached: () => {},
    })

    await synthEnteredPromise
    controller.abort('paused by user')

    await expect(expandPromise).rejects.toThrow(OrchestratorError)
    expect(store.getAgentChildren(a1.id)).toEqual([])
    expect(store.getAgent(a1.id)?.status).toBe('sleeping')
  })

  it('resets stalled child progress on parent children-channel steering and refreshes parent wait clock on manual prune & child failure', async () => {
    const root = makeTempDir('sprawl-ctrl-wd-parent-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'ctrl-wd-parent', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'ctrl-wd-parent',
      prompt: 'Watchdog steering and parent wait clock coverage',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const wsParent = await wm.createRootWorkspace('a1')
    const wsChild1 = await wm.createChildWorkspace('a1', 'a1.1')
    const wsChild2 = await wm.createChildWorkspace('a1', 'a1.2')

    const parent = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Parent',
      angle: 'Coord',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsParent.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const scopedChannel = store.createChannel({
      runId: run.id,
      name: '#scoped:a1',
      kind: 'scoped',
      ownerAgentId: parent.id,
    })
    const child1 = store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: parent.id,
      depth: 1,
      hypothesis: 'Child 1',
      angle: 'C1',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: wsChild1.path,
      scopedChannelId: scopedChannel.id,
    })
    const child2 = store.createAgent({
      id: 'a1.2',
      runId: run.id,
      parentId: parent.id,
      depth: 1,
      hypothesis: 'Child 2',
      angle: 'C2',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: wsChild2.path,
      scopedChannelId: scopedChannel.id,
    })

    let now = 1_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { turnBudgetByDepth: { 1: 1 }, defaultIdleMs: 1_000 },
    })
    wd.registerAgent(parent.id)
    wd.registerAgent(child1.id)
    wd.registerAgent(child2.id)

    // 1. child1 stalls once (stallReported becomes true)
    const firstStall = wd.recordTurnCompleted(child1.id)
    expect(firstStall?.action).toBe('wake_parent')
    expect(wd.recordTurnCompleted(child1.id)).toBeNull()

    // Parent steers children via its scoped channel -> clears child1 stallReported
    recordMessageWatchdogProgress(
      store,
      wd,
      scopedChannel,
      parent.id,
      'Try partitioning by shard key',
    )
    const secondStall = wd.recordTurnCompleted(child1.id)
    expect(secondStall?.action).toBe('wake_parent')

    // 2. Advance past idle budget while children exist, then prune child1 and fail child2
    now += 2_000
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    await pruneBranchManually({
      runId: run.id,
      store,
      router,
      watchdog: wd,
      agentId: child1.id,
      reason: 'dead end',
      emit: () => {},
      terminateAndCleanup: async () => {},
      requestQuiescenceCheck: () => {},
    })

    now += 2_000
    const failedChild2 = store.transitionAgentStatus(child2.id, 'failed')
    notifyParentOfAgentFailure({
      store,
      router,
      watchdog: wd,
      agent: failedChild2,
      detail: 'child crashed with code 1',
      scheduleWake: () => {},
    })

    // Parent's wait clock was refreshed on child2's crash, so immediate sweep must NOT stall parent
    now += 200
    const sweep = wd.sweep()
    expect(sweep.stalls.some((s) => s.agent.id === parent.id)).toBe(false)
  })

  it('applies runtime guardrail updates across semaphore, watchdog, and SQLite run config', async () => {
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const { run } = store.createRun({
      id: 'ctrl-guardrails',
      prompt: 'Tune guardrails live',
      mode: 'non-repo',
      rootPath: '/tmp/guardrails',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
      config: { maxTimeMs: 60_000, maxCost: 5 },
    })

    const sem = new ConcurrencySemaphore(2)
    let now = 1_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      maxTimeMs: 60_000,
      maxCostUsd: 5,
      startedAtMs: 1_000,
      nowMs: () => now,
    })

    await sem.acquire('a1')
    await sem.acquire('a2')
    let admittedA3 = false
    const waitA3 = sem.acquire('a3').then(() => {
      admittedA3 = true
    })

    const updated = applyRuntimeGuardrails({
      runId: run.id,
      store,
      semaphore: sem,
      watchdog: wd,
      patch: {
        maxConcurrent: 4,
        maxAgents: 25,
        maxTimeMs: 120_000,
        maxCost: 15,
      },
    })

    await waitA3
    expect(admittedA3).toBe(true)
    expect(sem.maxConcurrent).toBe(4)
    expect(updated.maxConcurrent).toBe(4)
    expect(updated.maxAgents).toBe(25)
    expect(updated.config['maxTimeMs']).toBe(120_000)
    expect(updated.config['maxCost']).toBe(15)
    expect(wd.getMaxTimeMs()).toBe(120_000)
    expect(wd.getMaxCostUsd()).toBe(15)

    // Clearing optional caps via null removes them from watchdog and persists explicit null sentinels in SQLite config
    const cleared = applyRuntimeGuardrails({
      runId: run.id,
      store,
      semaphore: sem,
      watchdog: wd,
      patch: { maxTimeMs: null, maxCost: null },
    })
    expect(cleared.config['maxTimeMs']).toBeNull()
    expect(cleared.config['maxCost']).toBeNull()
    expect(wd.getMaxTimeMs()).toBeUndefined()
    expect(wd.getMaxCostUsd()).toBeUndefined()

    // Rejects invalid guardrail values
    expect(() =>
      applyRuntimeGuardrails({
        runId: run.id,
        store,
        semaphore: sem,
        watchdog: wd,
        patch: { maxConcurrent: 0 },
      }),
    ).toThrow(OrchestratorError)
    expect(() =>
      applyRuntimeGuardrails({
        runId: run.id,
        store,
        semaphore: sem,
        watchdog: wd,
        patch: { maxCost: -1 },
      }),
    ).toThrow(OrchestratorError)

    now += 200_000
    expect(wd.checkRunCaps()).toBeNull()
  })

  it('swaps synthesizer away from an unhealthy parent profile during expandBranch and assigns healthy profiles to spawned children', async () => {
    const root = makeTempDir('sprawl-ctrl-expand-health-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'ctrl-expand-health', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'ctrl-expand-health',
      prompt: 'Forecast global compute supply bottlenecks through 2028',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const wsParent = await wm.createRootWorkspace('a1')
    const parent = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Baseline foundry capacity survey',
      angle: 'Empirical wafer output tracking',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: wsParent.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const profileHealth = ProfileHealthTracker.fromStore(store, run.id)
    profileHealth.recordProviderFailure('pi', {
      fatal: true,
      reason: 'HTTP 403 Unable to load site',
    })

    let piSynthCalls = 0
    let agySynthCalls = 0
    const piDriver: CliDriver = {
      kind: 'pi',
      async checkAvailable() {
        return { available: true }
      },
      async start() {
        piSynthCalls += 1
        throw new Error('unhealthy pi driver must not be called for synthesis')
      },
    }
    const agyDriver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        agySynthCalls += 1
        const q = new AsyncEventQueue<AgentTurnEvent>()
        q.push({
          type: 'text',
          text: JSON.stringify([
            {
              hypothesis: 'High-bandwidth memory packaging limits cluster scaling',
              angle: 'CoWoS substrate bottleneck analysis',
            },
            {
              hypothesis: 'Utility grid transformer lead times cap datacenter power',
              angle: 'Regional energy infrastructure audit',
            },
          ]),
        })
        q.push({ type: 'turn_complete' })
        q.close()
        return {
          pid: undefined,
          sessionId: 'agy-expand-synth',
          async sendTurn() {},
          events: () => q,
          async stop() {
            q.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(2)
    await sem.acquire(parent.id)

    const toolService = new SprawlToolService({
      store,
      harnessPool: [
        { name: 'pi', harness: 'pi' },
        { name: 'agy', harness: 'agy' },
      ],
      getUnhealthyProfiles: () => profileHealth.getUnhealthyProfiles(),
      callbacks: {
        createChildWorkspace: async (req) => {
          const ws = await wm.createChildWorkspace(req.parent.id, req.childId)
          return ws.path
        },
      },
    })

    let stoppedParent = false
    const result = await expandBranch({
      runId: run.id,
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([
        ['pi', piDriver],
        ['agy', agyDriver],
      ]),
      config: BASE_CONFIG,
      semaphore: sem,
      scheduledAgents: new Set<string>(),
      toolService,
      agentId: parent.id,
      source: 'watchdog',
      profileHealth,
      signal: new AbortController().signal,
      emit: () => {},
      emitCapReached: () => {},
      stopRunningAgent: async (id) => {
        if (id === parent.id) {
          stoppedParent = true
          sem.release(parent.id)
        }
      },
    })

    expect(stoppedParent).toBe(true)
    expect(piSynthCalls).toBe(0)
    expect(agySynthCalls).toBe(1)
    expect(result.children).toHaveLength(2)
    expect(result.children.map((c) => c.profileName)).toEqual(['agy', 'agy'])
    expect(result.children[0]?.hypothesis).toContain('High-bandwidth memory')
    expect(store.getAgent(parent.id)?.status).toBe('sleeping')
  })

  it('suppresses duplicate parent solution notifications under open-ended leadFraming even when run.config omits leadFraming, and preserves notifications otherwise', async () => {
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'ctrl-lead-notify',
      prompt: 'Open-ended lead-framing notification parity',
      mode: 'non-repo',
      rootPath: '/tmp/lead-notify',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
      // Explicitly omit leadFraming in run.config to verify active a0 parity with evaluator
      config: {},
    })

    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Frame and synthesize',
      angle: 'Lead coordinator',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: '/tmp/lead-notify/a0',
      scopedChannelId: channels.rootScoped.id,
    })
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Track 1',
      angle: 'Specialist 1',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/lead-notify/a1',
      scopedChannelId: channels.rootScoped.id,
    })
    const a1Sub = store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: a1.id,
      depth: 2,
      hypothesis: 'Sub-track 1.1',
      angle: 'Deep specialist',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/lead-notify/a1.1',
      scopedChannelId: channels.rootScoped.id,
    })

    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })

    // 1. Direct child a1 proposes while active a0 exists (run.config omits leadFraming) -> suppressed
    const p1 = store.createProposal({ runId: run.id, agentId: a1.id, summary: 'Slice 1' })
    notifyParentOfSolutionProposal(store, router, p1, true)
    notifyParentOfSolutionProposal(store, router, p1)
    expect(router.hasPendingDirectPrompts(a0.id)).toBe(false)

    // 2. Depth-2 grandchild a1.1 proposes while active a0 exists -> suppressed (evaluator routes to #findings + a0)
    const p2 = store.createProposal({ runId: run.id, agentId: a1Sub.id, summary: 'Deep slice' })
    notifyParentOfSolutionProposal(store, router, p2, true)
    expect(router.hasPendingDirectPrompts(a1.id)).toBe(false)

    // 3. When configLeadFraming is explicitly false (and run.config does not enable it), normal notification runs
    notifyParentOfSolutionProposal(store, router, p1, false)
    expect(router.hasPendingDirectPrompts(a0.id)).toBe(true)
    router.drainWakeDigest(a0.id)

    // 4. When a0 fails (terminal), depth-2 grandchild notifies its sleeping parent a1 normally
    store.transitionAgentStatus(a0.id, 'failed')
    notifyParentOfSolutionProposal(store, router, p2, true)
    expect(router.hasPendingDirectPrompts(a1.id)).toBe(true)
    router.drainWakeDigest(a1.id)

    // 5. When parent is actively running (mid-turn), notifyParentOfSolutionProposal queues the
    // direct prompt for turn-boundary delivery without dropping it
    store.transitionAgentStatus(a1.id, 'running')
    notifyParentOfSolutionProposal(store, router, p2, true)
    expect(router.hasPendingDirectPrompts(a1.id)).toBe(true)
    const digest = router.drainWakeDigest(a1.id)
    expect(digest.action).toBe('send_turn')
    if (digest.action === 'send_turn') {
      expect(digest.message).toContain(`Child branch \`${a1Sub.id}\` called \`propose_solution\``)
      expect(digest.message).toContain('Deep slice')
    }
  })

  it('does not arm lastSleepingActivityMs when recordMessageWatchdogProgress reconciles non-progress messages for a sleeping sender', () => {
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'ctrl-sleeping-msg-progress',
      prompt: 'Reconcile non-progress messages on sleeping sender',
      mode: 'non-repo',
      rootPath: '/tmp/sleeping-msg-progress',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })

    const sleepingWorker = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Sleeping sender',
      angle: 'Idle check',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: '/tmp/sleeping-msg-progress/a1',
      scopedChannelId: channels.rootScoped.id,
    })
    const runningWorker = store.createAgent({
      id: 'a2',
      runId: run.id,
      depth: 0,
      hypothesis: 'Running sender',
      angle: 'Active check',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/sleeping-msg-progress/a2',
      scopedChannelId: channels.rootScoped.id,
    })

    let now = 1_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultIdleMs: 180_000 },
    })
    wd.registerAgent(sleepingWorker.id)
    wd.registerAgent(runningWorker.id)

    // At t = 171s, reconcile non-progress messages (#dead-ends and #scoped) for both workers
    now += 170_000
    recordMessageWatchdogProgress(
      store,
      wd,
      channels.deadEnds,
      sleepingWorker.id,
      'Dead end logged before sleep',
    )
    recordMessageWatchdogProgress(
      store,
      wd,
      channels.rootScoped,
      sleepingWorker.id,
      'Scoped status note before sleep',
    )
    recordMessageWatchdogProgress(
      store,
      wd,
      channels.deadEnds,
      runningWorker.id,
      'Dead end logged mid-turn',
    )

    // At t = 186s (15s after reconciled messages, >= 180s since lastProgressMs):
    // sleepingWorker MUST stall with sat sleeping; runningWorker stays active via refreshed lastActivityMs.
    now += 15_000
    const sweep = wd.sweep()
    expect(sweep.stalls.map((s) => s.agent.id)).toEqual([sleepingWorker.id])
    expect(sweep.stalls[0]?.reason).toBe('time_budget_exceeded')
    expect(sweep.stalls[0]?.detail).toContain('sat sleeping')
  })
})
