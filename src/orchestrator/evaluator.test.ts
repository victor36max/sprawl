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
import { ProposalEvaluator } from '@/orchestrator/evaluator'
import { MessageRouter } from '@/orchestrator/router'
import { ConcurrencySemaphore } from '@/orchestrator/semaphore'
import { OrchestratorError, type OrchestratorEvent } from '@/orchestrator/types'
import { SwarmWatchdog } from '@/orchestrator/watchdog'
import { SprawlStore } from '@/store/index'
import { detectWorkspace } from '@/workspace/detect'
import { createWorkspaceManager } from '@/workspace/manager'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []
const activeEvaluators: ProposalEvaluator[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function trackEvaluator(evaluator: ProposalEvaluator): ProposalEvaluator {
  activeEvaluators.push(evaluator)
  return evaluator
}

const CONFIG: ResolvedRunConfig = {
  branchFactor: 2,
  maxDepth: 2,
  maxAgents: 10,
  maxConcurrent: 2,
  verifyMode: 'pass-fail',
  direction: 'max',
  sandbox: false,
  headless: false,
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

function makeCriticDriver(kind: HarnessKind, verdictJson: string): CliDriver {
  return {
    kind,
    async checkAvailable() {
      return { available: true }
    },
    async start(): Promise<AgentSessionHandle> {
      const q = new AsyncEventQueue<AgentTurnEvent>()
      q.push({ type: 'text', text: verdictJson })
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

afterEach(async () => {
  while (activeEvaluators.length > 0) {
    const evaluator = activeEvaluators.pop()
    if (evaluator !== undefined) {
      await evaluator.waitForAll()
    }
  }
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

describe('ProposalEvaluator', () => {
  it('opens Human Gate on Critic approval and handles steer, expand, and accept transitions', async () => {
    const root = makeTempDir('sprawl-eval-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'eval-1', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'eval-1',
      prompt: 'Design resilient scheduler',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
    })

    const ws = await wm.createRootWorkspace('a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lock-free queue',
      angle: 'Concurrency',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: ws.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const sem = new ConcurrencySemaphore(2)
    const wakes: string[] = []
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => wakes.push(req.agentId),
    })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const events: OrchestratorEvent[] = []
    const winners: string[] = []

    const criticJson = JSON.stringify({
      verdict: 'approved',
      critique: 'Solid design with verified invariants',
      issues: [],
      strengths: ['Clear isolation'],
      confidence: 0.9,
    })

    const evaluator = new ProposalEvaluator({
      runId: run.id,
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([
        ['agy', makeCriticDriver('agy', criticJson)],
        ['pi', makeCriticDriver('pi', criticJson)],
      ]),
      config: CONFIG,
      semaphore: sem,
      router,
      watchdog: wd,
      signal: new AbortController().signal,
      autoApproveHumanGate: false,
      callbacks: {
        emit: (ev) => events.push(ev),
        isRunActive: () => true,
        onScheduleWake: (id) => wakes.push(id),
        onRequestQuiescenceCheck: () => {},
        onImmediateWinner: async (params) => {
          winners.push(params.proposalId)
        },
      },
    })

    // Proposal 1 -> Critic approves -> Human Gate opens -> Steer
    const p1 = store.createProposal({ runId: run.id, agentId: a1.id, summary: 'Draft v1' })
    evaluator.triggerEvaluation(p1)
    await evaluator.waitForAll()

    expect(sem.isPaused).toBe(true)
    expect(store.getRun(run.id)?.status).toBe('paused_human')
    expect(evaluator.getPendingHumanGate()?.proposal.id).toBe(p1.id)

    await expect(evaluator.acceptHumanGate('wrong-id')).rejects.toThrow(OrchestratorError)
    await evaluator.steerHumanGate(p1.id, 'Add backpressure bounds')
    expect(sem.isPaused).toBe(false)
    expect(store.getRun(run.id)?.status).toBe('running')
    expect(store.getProposal(p1.id)?.humanDecision).toBe('steered')
    expect(wakes).toContain(a1.id)

    // Proposal 2 -> Critic approves -> Human Gate opens -> Failed expand preserves gate, then valid expand succeeds
    const p2 = store.createProposal({ runId: run.id, agentId: a1.id, summary: 'Draft v2' })
    evaluator.triggerEvaluation(p2)
    await evaluator.waitForAll()

    await expect(
      evaluator.expandHumanGate(p2.id, async () => {
        throw new Error('simulated diversity contract failure')
      }),
    ).rejects.toThrow('simulated diversity contract failure')
    expect(evaluator.getPendingHumanGate()?.proposal.id).toBe(p2.id)
    expect(store.getRun(run.id)?.status).toBe('paused_human')
    expect(store.getProposal(p2.id)?.humanDecision).toBe('pending')
    expect(sem.isPaused).toBe(true)

    const expandTarget = await evaluator.expandHumanGate(p2.id, async (targetId) => targetId)
    expect(expandTarget).toBe(a1.id)
    expect(store.getProposal(p2.id)?.humanDecision).toBe('expanded')
    expect(sem.isPaused).toBe(false)

    // Proposal 3 -> Critic approves -> Human Gate opens -> Accept
    const p3 = store.createProposal({ runId: run.id, agentId: a1.id, summary: 'Draft v3' })
    evaluator.triggerEvaluation(p3)
    await evaluator.waitForAll()

    await evaluator.acceptHumanGate(p3.id)
    expect(store.getProposal(p3.id)?.humanDecision).toBe('accepted')
    expect(winners).toEqual([p3.id])
  })

  it('isolates Critic MCP endpoint, preserves Human Gate on CAP_EXHAUSTED expand, and queues concurrent approvals', async () => {
    const root = makeTempDir('sprawl-eval-races-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'eval-races', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    // maxDepth = 0 so Human Gate expand must fail with CAP_EXHAUSTED before clearing the gate
    const { run, channels } = store.createRun({
      id: 'eval-races',
      prompt: 'Open-ended design',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 0,
      maxAgents: 2,
      maxConcurrent: 2,
    })

    const ws1 = await wm.createRootWorkspace('a1')
    const ws2 = await wm.createRootWorkspace('a2')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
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
      hypothesis: 'H2',
      angle: 'A2',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: ws2.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const criticMcpUrls: string[] = []
    const criticJson = JSON.stringify({
      verdict: 'approved',
      critique: 'Looks good',
      issues: [],
      strengths: ['Thorough'],
      confidence: 0.9,
    })
    const spyingDriver = (kind: HarnessKind): CliDriver => ({
      kind,
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        criticMcpUrls.push(opts.mcpEndpointUrl)
        const q = new AsyncEventQueue<AgentTurnEvent>()
        q.push({ type: 'text', text: criticJson })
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
    })

    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const openedProposalIds: string[] = []
    const winners: string[] = []

    const evaluator = new ProposalEvaluator({
      runId: run.id,
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([
        ['agy', spyingDriver('agy')],
        ['pi', spyingDriver('pi')],
      ]),
      config: { ...CONFIG, maxDepth: 0, maxAgents: 2 },
      semaphore: sem,
      router,
      watchdog: wd,
      signal: new AbortController().signal,
      autoApproveHumanGate: false,
      callbacks: {
        emit: (ev) => {
          if (ev.type === 'human_gate_opened') {
            openedProposalIds.push(ev.gate.proposal.id)
          }
        },
        isRunActive: () => true,
        onScheduleWake: () => {},
        onRequestQuiescenceCheck: () => {},
        onImmediateWinner: async (params) => {
          winners.push(params.proposalId)
        },
      },
    })

    const p1 = store.createProposal({ runId: run.id, agentId: a1.id, summary: 'Proposal 1' })
    const p2 = store.createProposal({ runId: run.id, agentId: a2.id, summary: 'Proposal 2' })

    // Trigger both concurrently -> Critic must receive empty mcpEndpointUrl for both
    evaluator.triggerEvaluation(p1)
    evaluator.triggerEvaluation(p2)
    await evaluator.waitForAll()

    expect(criticMcpUrls).toEqual(['', ''])
    const firstGate = evaluator.getPendingHumanGate()
    expect(firstGate).not.toBeNull()
    const firstId = firstGate!.proposal.id
    const secondId = firstId === p1.id ? p2.id : p1.id

    // Expanding at maxDepth=0 must throw CAP_EXHAUSTED WITHOUT clearing pendingHumanGate or pausing state
    await expect(evaluator.expandHumanGate(firstId, async (targetId) => targetId)).rejects.toThrow(
      OrchestratorError,
    )
    expect(evaluator.getPendingHumanGate()?.proposal.id).toBe(firstId)
    expect(store.getRun(run.id)?.status).toBe('paused_human')
    expect(store.getProposal(firstId)?.humanDecision).toBe('pending')
    expect(sem.isPaused).toBe(true)

    // Steering first gate must immediately open the queued second Critic-approved proposal
    await evaluator.steerHumanGate(firstId, 'Needs more detail')
    expect(evaluator.getPendingHumanGate()?.proposal.id).toBe(secondId)
    expect(openedProposalIds).toEqual([firstId, secondId])
    expect(store.getRun(run.id)?.status).toBe('paused_human')
    expect(sem.isPaused).toBe(true)

    // Accepting the second gate resolves cleanly
    await evaluator.acceptHumanGate(secondId)
    expect(winners).toEqual([secondId])
  })

  it('rejects concurrent acceptHumanGate and steerHumanGate calls while expandHumanGate is in flight', async () => {
    const root = makeTempDir('sprawl-eval-guard-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'eval-guard', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'eval-guard',
      prompt: 'Concurrent human gate guard test',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
    })
    const ws1 = await wm.createRootWorkspace('a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const winners: string[] = []
    const criticJson = JSON.stringify({
      verdict: 'approved',
      critique: 'Approved',
      issues: [],
      strengths: ['Clean'],
      confidence: 0.9,
    })

    const evaluator = new ProposalEvaluator({
      runId: run.id,
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([
        ['agy', makeCriticDriver('agy', criticJson)],
        ['pi', makeCriticDriver('pi', criticJson)],
      ]),
      config: CONFIG,
      semaphore: sem,
      router,
      watchdog: wd,
      signal: new AbortController().signal,
      autoApproveHumanGate: false,
      callbacks: {
        emit: () => {},
        isRunActive: () => true,
        onScheduleWake: () => {},
        onRequestQuiescenceCheck: () => {},
        onImmediateWinner: async (params) => {
          winners.push(params.proposalId)
        },
      },
    })

    const p1 = store.createProposal({ runId: run.id, agentId: a1.id, summary: 'Draft 1' })
    evaluator.triggerEvaluation(p1)
    await evaluator.waitForAll()
    expect(evaluator.getPendingHumanGate()?.proposal.id).toBe(p1.id)

    let releaseExpand!: () => void
    const expandGate = new Promise<void>((r) => {
      releaseExpand = r
    })
    let expandStarted!: () => void
    const expandStartedPromise = new Promise<void>((r) => {
      expandStarted = r
    })

    const expandPromise = evaluator.expandHumanGate(p1.id, async (targetId) => {
      expandStarted()
      await expandGate
      return targetId
    })
    await expandStartedPromise

    // Both acceptHumanGate and steerHumanGate must reject while expandHumanGate is in progress
    await expect(evaluator.acceptHumanGate(p1.id)).rejects.toThrow(OrchestratorError)
    await expect(evaluator.steerHumanGate(p1.id, 'Concurrent steer')).rejects.toThrow(
      OrchestratorError,
    )
    expect(winners).toEqual([])
    expect(evaluator.getPendingHumanGate()?.proposal.id).toBe(p1.id)

    releaseExpand()
    expect(await expandPromise).toBe(a1.id)
    expect(store.getProposal(p1.id)?.humanDecision).toBe('expanded')
    expect(evaluator.getPendingHumanGate()).toBeNull()
  })

  it('clears resolvingHumanGate before opening queued gates and avoids premature semaphore resume on steerHumanGate', async () => {
    const root = makeTempDir('sprawl-eval-sync-queue-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'eval-sync-queue', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'eval-sync-queue',
      prompt: 'Queued Human Gate synchronous listener & admission test',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
    })

    const ws1 = await wm.createRootWorkspace('a1')
    const ws2 = await wm.createRootWorkspace('a2')
    const ws3 = await wm.createRootWorkspace('a3')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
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
      hypothesis: 'H2',
      angle: 'A2',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: ws2.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const a3 = store.createAgent({
      id: 'a3',
      runId: run.id,
      depth: 0,
      hypothesis: 'H3',
      angle: 'A3',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: ws3.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const winners: string[] = []
    const syncResolutions: Array<Promise<void>> = []
    const criticJson = JSON.stringify({
      verdict: 'approved',
      critique: 'Approved',
      issues: [],
      strengths: ['Thorough'],
      confidence: 0.9,
    })

    let firstGateId = ''
    let secondGateId = ''
    let thirdGateId = ''
    let queuedWorkerAdmittedBeforeFinalSteer = false
    let queuedWorkerAdmitted = false

    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([
          ['agy', makeCriticDriver('agy', criticJson)],
          ['pi', makeCriticDriver('pi', criticJson)],
        ]),
        config: CONFIG,
        semaphore: sem,
        router,
        watchdog: wd,
        signal: new AbortController().signal,
        autoApproveHumanGate: false,
        callbacks: {
          emit: (ev) => {
            if (ev.type === 'human_gate_opened') {
              if (ev.gate.proposal.id === secondGateId) {
                // Synchronously resolve the 2nd queued gate via expandHumanGate from the event listener;
                // must NOT throw INVALID_STATE because resolvingHumanGate was cleared before opening it.
                syncResolutions.push(
                  evaluator
                    .expandHumanGate(secondGateId, async (targetId) => targetId)
                    .then(() => undefined),
                )
              } else if (ev.gate.proposal.id === thirdGateId) {
                // Synchronously accept the 3rd queued gate from the event listener without INVALID_STATE.
                syncResolutions.push(evaluator.acceptHumanGate(thirdGateId))
              }
            }
          },
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async (params) => {
            winners.push(params.proposalId)
          },
        },
      }),
    )

    const p1 = store.createProposal({ runId: run.id, agentId: a1.id, summary: 'Draft 1' })
    const p2 = store.createProposal({ runId: run.id, agentId: a2.id, summary: 'Draft 2' })
    const p3 = store.createProposal({ runId: run.id, agentId: a3.id, summary: 'Draft 3' })

    // Open gate 1 first, then enqueue gates 2 and 3 behind it in deterministic FIFO order
    evaluator.triggerEvaluation(p1)
    await evaluator.waitForAll()
    firstGateId = p1.id
    secondGateId = p2.id
    thirdGateId = p3.id
    expect(evaluator.getPendingHumanGate()?.proposal.id).toBe(firstGateId)
    expect(sem.isPaused).toBe(true)

    evaluator.triggerEvaluation(p2)
    evaluator.triggerEvaluation(p3)
    await evaluator.waitForAll()

    // Queue a spawn waiter while paused at gate 1
    const waiterPromise = sem.acquire('queued-worker').then(() => {
      queuedWorkerAdmitted = true
    })

    // Steer gate 1: semaphore MUST stay paused (must NOT admit queued-worker before gate 2/3 resolve),
    // gate 2 opens and synchronously expands, which opens gate 3 and synchronously accepts it.
    await evaluator.steerHumanGate(firstGateId, 'Refine edge cases')
    await Promise.all(syncResolutions)
    queuedWorkerAdmittedBeforeFinalSteer = queuedWorkerAdmitted

    expect(syncResolutions).toHaveLength(2)
    expect(queuedWorkerAdmittedBeforeFinalSteer).toBe(false)
    expect(sem.isPaused).toBe(true)
    expect(store.getProposal(firstGateId)?.humanDecision).toBe('steered')
    expect(store.getProposal(secondGateId)?.humanDecision).toBe('expanded')
    expect(store.getProposal(thirdGateId)?.humanDecision).toBe('accepted')
    expect(winners).toEqual([thirdGateId])

    // Now test steering a lone gate with NO queued gate -> semaphore resumes and admits queued-worker
    const p4 = store.createProposal({ runId: run.id, agentId: a1.id, summary: 'Draft 4' })
    evaluator.triggerEvaluation(p4)
    await evaluator.waitForAll()
    expect(evaluator.getPendingHumanGate()?.proposal.id).toBe(p4.id)
    expect(sem.isPaused).toBe(true)

    await evaluator.steerHumanGate(p4.id, 'Final polish')
    await waiterPromise
    expect(sem.isPaused).toBe(false)
    expect(queuedWorkerAdmitted).toBe(true)
    sem.release('queued-worker')
  })
})
