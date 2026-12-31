import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
import { ProfileHealthTracker } from '@/orchestrator/profile-health'
import { MessageRouter } from '@/orchestrator/router'
import { ConcurrencySemaphore } from '@/orchestrator/semaphore'
import { OrchestratorError, type OrchestratorEvent } from '@/orchestrator/types'
import { SwarmWatchdog } from '@/orchestrator/watchdog'
import { SprawlStore } from '@/store/index'
import { detectWorkspace } from '@/workspace/detect'
import { runGit } from '@/workspace/git'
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
  leadFraming: false,
  maxDepth: 2,
  maxAgents: 10,
  maxConcurrent: 2,
  verifyMode: 'pass-fail',
  direction: 'max',
  workspaceMode: 'auto',
  theme: 'auto',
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
          emit: (ev) => events.push(ev),
          isRunActive: () => true,
          onScheduleWake: (id) => wakes.push(id),
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async (params) => {
            winners.push(params.proposalId)
          },
        },
      }),
    )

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

    const evaluator = trackEvaluator(
      new ProposalEvaluator({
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
      }),
    )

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
          emit: () => {},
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
    await evaluator.waitForAll()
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

  it('preserves openingHumanGate guard in repo mode when a synchronous listener chains into a queued Human Gate', async () => {
    const repoDir = makeTempDir('sprawl-eval-repo-guard-')
    writeFileSync(join(repoDir, 'app.ts'), 'export const v = 1\n', 'utf8')
    writeFileSync(join(repoDir, '.gitignore'), '.sprawl/\n', 'utf8')
    await runGit(['init', '-b', 'main'], { cwd: repoDir })
    await runGit(['add', '-A'], { cwd: repoDir })
    await runGit(['commit', '-m', 'init'], {
      cwd: repoDir,
      env: {
        GIT_AUTHOR_NAME: 'sprawl-test',
        GIT_AUTHOR_EMAIL: 'test@sprawl.local',
        GIT_COMMITTER_NAME: 'sprawl-test',
        GIT_COMMITTER_EMAIL: 'test@sprawl.local',
      },
    })

    const detection = await detectWorkspace(repoDir)
    expect(detection.mode).toBe('repo')
    const wm = createWorkspaceManager({ runId: 'eval-repo-guard', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'eval-repo-guard',
      prompt: 'Repo-mode queued Human Gate opening guard regression test',
      mode: 'repo',
      rootPath: repoDir,
      baseCommit: detection.baseCommit,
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

    const critic = store.createAgent({
      id: 'critic-repo',
      runId: run.id,
      depth: 0,
      role: 'critic',
      hypothesis: 'Audit',
      angle: 'Refute',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: ws1.path,
    })

    const p1 = store.createProposal({ runId: run.id, agentId: a1.id, summary: 'Repo draft 1' })
    const p2 = store.createProposal({ runId: run.id, agentId: a2.id, summary: 'Repo draft 2' })
    const p3 = store.createProposal({ runId: run.id, agentId: a3.id, summary: 'Repo draft 3' })
    for (const proposal of [p1, p2, p3]) {
      store.recordProposalCriticVerdict(proposal.id, {
        criticAgentId: critic.id,
        verdict: 'approved',
      })
      store.recordProposalHumanDecision(proposal.id, 'pending')
    }

    const approvedP1 = store.getProposal(p1.id)!
    const approvedP2 = store.getProposal(p2.id)!
    const approvedP3 = store.getProposal(p3.id)!

    // Gate inspectAgentDiff for a1 and a2 so we can deterministically interleave concurrent opens.
    let releaseA1Diff!: () => void
    const a1DiffGate = new Promise<void>((r) => {
      releaseA1Diff = r
    })
    let a1DiffStarted!: () => void
    const a1DiffStartedPromise = new Promise<void>((r) => {
      a1DiffStarted = r
    })

    let releaseA2Diff!: () => void
    const a2DiffGate = new Promise<void>((r) => {
      releaseA2Diff = r
    })
    let a2DiffStarted!: () => void
    const a2DiffStartedPromise = new Promise<void>((r) => {
      a2DiffStarted = r
    })

    const inspectCalls: string[] = []
    const originalInspect = wm.inspectAgentDiff.bind(wm)
    wm.inspectAgentDiff = async (agentId: string) => {
      inspectCalls.push(agentId)
      if (agentId === a1.id) {
        a1DiffStarted()
        await a1DiffGate
      } else if (agentId === a2.id) {
        a2DiffStarted()
        await a2DiffGate
      }
      return originalInspect(agentId)
    }

    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const openedProposalIds: string[] = []
    const winners: string[] = []
    let steerP1Promise: Promise<void> | undefined

    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>(),
        config: CONFIG,
        semaphore: sem,
        router,
        watchdog: wd,
        signal: new AbortController().signal,
        autoApproveHumanGate: false,
        callbacks: {
          emit: (ev) => {
            if (ev.type === 'human_gate_opened') {
              openedProposalIds.push(ev.gate.proposal.id)
              if (ev.gate.proposal.id === approvedP1.id) {
                // Synchronously steer p1 from human_gate_opened listener -> chains into queued p2,
                // which sets openingHumanGate = true and suspends at inspectAgentDiff(a2).
                steerP1Promise = evaluator.steerHumanGate(approvedP1.id, 'Refine repo draft 1')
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

    // Start opening p1 -> suspends inside inspectAgentDiff(a1)
    const openP1Promise = evaluator.openHumanGate(approvedP1, null)
    await a1DiffStartedPromise

    // p2 arrives while p1 is mid-open -> queued behind p1
    expect(await evaluator.openHumanGate(approvedP2, null)).toBe(false)

    // Release a1 diff -> p1 finishes try/finally, emits human_gate_opened, listener chains into p2,
    // and openP1Promise returns while p2 is suspended inside inspectAgentDiff(a2).
    releaseA1Diff()
    expect(await openP1Promise).toBe(true)
    await a2DiffStartedPromise

    // Concurrent p3 arrives AFTER p1 returned while p2 is still awaiting inspectAgentDiff(a2).
    // openingHumanGate MUST still be true for p2, so p3 queues instead of overwriting pendingHumanGate!
    expect(await evaluator.openHumanGate(approvedP3, null)).toBe(false)
    expect(evaluator.getPendingHumanGate()).toBeNull()
    expect(inspectCalls).toEqual([a1.id, a2.id])

    // Release a2 diff -> p2 opens cleanly without being clobbered by p3
    releaseA2Diff()
    await steerP1Promise
    expect(evaluator.getPendingHumanGate()?.proposal.id).toBe(approvedP2.id)
    expect(openedProposalIds).toEqual([approvedP1.id, approvedP2.id])

    // Steering p2 opens queued p3 next, and accepting p3 resolves cleanly
    await evaluator.steerHumanGate(approvedP2.id, 'Refine repo draft 2')
    expect(evaluator.getPendingHumanGate()?.proposal.id).toBe(approvedP3.id)
    expect(openedProposalIds).toEqual([approvedP1.id, approvedP2.id, approvedP3.id])
    expect(inspectCalls).toEqual([a1.id, a2.id, a3.id])

    await evaluator.acceptHumanGate(approvedP3.id)
    expect(winners).toEqual([approvedP3.id])
  })

  it('routes #global steering messages and updates watchdog progress for other sleeping branches on steerHumanGate()', async () => {
    const root = makeTempDir('sprawl-eval-global-steer-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'eval-global-steer', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'eval-global-steer',
      prompt: 'Design distributed cache',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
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

    let now = 1_000
    const sem = new ConcurrencySemaphore(2)
    const wakeRequests: Array<{ agentId: string; reason: string; priority: number }> = []
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => wakeRequests.push(req),
    })
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultIdleMs: 1_000 },
    })
    wd.registerAgent(a1.id)
    wd.registerAgent(a2.id)

    const criticJson = JSON.stringify({
      verdict: 'approved',
      critique: 'Approved',
      issues: [],
      strengths: ['Thorough'],
      confidence: 0.9,
    })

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
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: (agentId, reason, priority) =>
            wakeRequests.push({ agentId, reason, priority }),
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async () => {},
        },
      }),
    )

    const p1 = store.createProposal({ runId: run.id, agentId: a1.id, summary: 'Draft cache v1' })
    evaluator.triggerEvaluation(p1)
    await evaluator.waitForAll()
    expect(evaluator.getPendingHumanGate()?.proposal.id).toBe(p1.id)

    // Advance near idle budget before human steering arrives
    now += 800
    await evaluator.steerHumanGate(p1.id, 'Enforce strict bounded eviction across all designs')

    // Both gate proposer (a1) AND other sleeping branch (a2) must be woken
    expect(wakeRequests.some((r) => r.agentId === a1.id && r.reason === 'human_gate_steered')).toBe(
      true,
    )
    expect(wakeRequests.some((r) => r.agentId === a2.id && r.reason === 'message:#global')).toBe(
      true,
    )

    // a2 receives the #global steering message in its wake digest
    const a2Digest = router.drainWakeDigest(a2.id)
    expect(a2Digest.action).toBe('send_turn')
    if (a2Digest.action === 'send_turn') {
      expect(a2Digest.message).toContain('Enforce strict bounded eviction across all designs')
    }

    // Watchdog progress was reset for a2 as well (so +500ms after steer does NOT stall a2)
    now += 500
    expect(wd.sweep().stalls).toEqual([])
  })

  it('fails over Critic from HTML WAF provider error to healthy profile, reaches Human Gate, and sanitizes wake prompts when all profiles fail', async () => {
    const root = makeTempDir('sprawl-eval-failover-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'eval-failover', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'eval-failover',
      prompt: 'Evaluate market expansion strategy',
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
      hypothesis: 'Empirical market sizing',
      angle: 'Primary-source data',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const bloatedHtml = `403 Forbidden: <!DOCTYPE html><html><head><title>Unable to load site</title><style>${'body{color:red;}'.repeat(1500)}</style></head><body><svg><rect/></svg><h1>Unable to load site</h1><p>Region blocked</p><footer>Ray ID: deadbeefcafebabe</footer></body></html>`
    const piFailingDriver: CliDriver = {
      kind: 'pi',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        q.push({ type: 'error', text: bloatedHtml })
        q.push({ type: 'usage', tokensIn: 0, tokensOut: 0, costUsd: 0 })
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

    const approvedJson = JSON.stringify({
      verdict: 'approved',
      critique: 'Passed after failover to healthy fresh-context agy profile.',
      issues: [],
      strengths: ['Well-evidenced'],
      confidence: 0.91,
    })

    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const profileHealth = new ProfileHealthTracker()

    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([
          ['pi', piFailingDriver],
          ['agy', makeCriticDriver('agy', approvedJson)],
        ]),
        config: CONFIG,
        semaphore: sem,
        router,
        watchdog: wd,
        profileHealth,
        signal: new AbortController().signal,
        autoApproveHumanGate: false,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async () => {},
        },
      }),
    )

    const p1 = store.createProposal({ runId: run.id, agentId: a1.id, summary: 'Strategy memo v1' })
    evaluator.triggerEvaluation(p1)
    await evaluator.waitForAll()

    // Critic failed over pi -> fresh-context agy and opened Human Gate!
    expect(evaluator.getPendingHumanGate()?.proposal.id).toBe(p1.id)
    expect(store.getRun(run.id)?.status).toBe('paused_human')
    expect(profileHealth.isUnhealthy('pi')).toBe(true)
    expect(profileHealth.isUnhealthy('agy')).toBe(false)
    expect(store.listEvents(run.id, { kind: 'critic_failover' })).toHaveLength(1)

    // Now test all-fail sanitization: when every profile returns bloated HTML, wake prompt stays clean
    const allFailEvaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['pi', piFailingDriver]]),
        config: {
          ...CONFIG,
          pool: {
            source: 'config',
            profiles: [{ name: 'pi', harness: 'pi' }],
            allProfiles: { pi: { name: 'pi', harness: 'pi' } },
          },
        },
        semaphore: sem,
        router,
        watchdog: wd,
        profileHealth: new ProfileHealthTracker(),
        signal: new AbortController().signal,
        autoApproveHumanGate: false,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async () => {},
        },
      }),
    )

    const p2 = store.createProposal({ runId: run.id, agentId: a1.id, summary: 'Strategy memo v2' })
    allFailEvaluator.triggerEvaluation(p2)
    await allFailEvaluator.waitForAll()

    const wakeDigest = router.drainWakeDigest(a1.id)
    expect(wakeDigest.action).toBe('send_turn')
    if (wakeDigest.action === 'send_turn') {
      expect(wakeDigest.message).toContain('Unable to load site')
      expect(wakeDigest.message).toContain('Ray ID: deadbeefcafebabe')
      expect(wakeDigest.message).not.toContain('<style>')
      expect(wakeDigest.message).not.toContain('<svg>')
      expect(wakeDigest.message).not.toContain('<!DOCTYPE')
    }
  })

  it('refreshes watchdog wait clock (lastProgressMs + lastActivityMs, preserving turnsSinceProgress) after long Critic rejection, Critic error, and verifier failure', async () => {
    const root = makeTempDir('sprawl-eval-wait-clock-')
    const detection = await detectWorkspace(root)

    // --- Part 1: Open-ended Critic rejection and Critic error taking > idleBudget without intermediate sweeps ---
    const wmOpen = createWorkspaceManager({ runId: 'eval-wait-open', detection })
    await wmOpen.init()
    const storeOpen = SprawlStore.open(join(wmOpen.directories.runDir, 'state.db'))
    openStores.push(storeOpen)

    const { run: openRun, channels: openChannels } = storeOpen.createRun({
      id: 'eval-wait-open',
      prompt: 'Long Critic evaluation wait-clock test',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
    })
    const wsOpen = await wmOpen.createRootWorkspace('a1')
    const a1 = storeOpen.createAgent({
      id: 'a1',
      runId: openRun.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsOpen.path,
      scopedChannelId: openChannels.rootScoped.id,
    })

    let nowOpen = 1_000
    const semOpen = new ConcurrencySemaphore(2)
    const routerOpen = new MessageRouter({
      store: storeOpen,
      runId: openRun.id,
      onWakeAgent: () => {},
    })
    const wdOpen = new SwarmWatchdog({
      store: storeOpen,
      runId: openRun.id,
      startedAtMs: nowOpen,
      nowMs: () => nowOpen,
      config: { defaultTurnBudget: 2, defaultIdleMs: 180_000 },
    })
    wdOpen.registerAgent(a1.id)

    let criticCall = 0
    const slowCriticDriver: CliDriver = {
      kind: 'pi',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        criticCall += 1
        // Simulate 210s (> 180s idleBudget) Critic execution with ZERO intermediate sweeps
        nowOpen += 210_000
        const q = new AsyncEventQueue<AgentTurnEvent>()
        if (criticCall === 1) {
          q.push({
            type: 'text',
            text: JSON.stringify({
              verdict: 'rejected',
              critique: 'Missing edge-case proof',
              issues: ['Prove termination under packet drop'],
              strengths: ['Good structure'],
              confidence: 0.85,
            }),
          })
        } else {
          q.push({ type: 'error', text: 'HTTP 503 Service Unavailable' })
        }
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

    const openEvaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: openRun.id,
        store: storeOpen,
        workspaceManager: wmOpen,
        drivers: new Map<HarnessKind, CliDriver>([['pi', slowCriticDriver]]),
        config: {
          ...CONFIG,
          pool: {
            source: 'config',
            profiles: [{ name: 'pi', harness: 'pi' }],
            allProfiles: { pi: { name: 'pi', harness: 'pi' } },
          },
        },
        semaphore: semOpen,
        router: routerOpen,
        watchdog: wdOpen,
        signal: new AbortController().signal,
        autoApproveHumanGate: false,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async () => {},
        },
      }),
    )

    // Proposal 1 rejected after 210s -> sleeping proposer must NOT immediately false-stall
    wdOpen.recordProposalSubmitted(a1.id)
    const pReject = storeOpen.createProposal({
      runId: openRun.id,
      agentId: a1.id,
      summary: 'Draft 1',
    })
    expect(wdOpen.recordTurnCompleted(a1.id)).toBeNull() // turnsSinceProgress = 1
    openEvaluator.triggerEvaluation(pReject)
    await openEvaluator.waitForAll()

    nowOpen += 5_000
    expect(wdOpen.sweep().stalls).toEqual([])

    // Proposal 2 hits Critic error after another 210s -> sleeping proposer still must NOT immediately false-stall
    wdOpen.recordProposalSubmitted(a1.id)
    const pErr = storeOpen.createProposal({ runId: openRun.id, agentId: a1.id, summary: 'Draft 2' })
    openEvaluator.triggerEvaluation(pErr)
    await openEvaluator.waitForAll()

    nowOpen += 5_000
    expect(wdOpen.sweep().stalls).toEqual([])

    // Sitting sleeping for a full fresh 180s after Critic error DOES trigger time_budget_exceeded
    nowOpen += 175_000
    const openSleepStall = wdOpen.sweep()
    expect(openSleepStall.stalls.map((s) => s.agent.id)).toEqual([a1.id])
    expect(openSleepStall.stalls[0]?.reason).toBe('time_budget_exceeded')

    // And turnsSinceProgress was preserved (reset stallReported via recordProposalSubmitted, then turn 2 hits budget)
    wdOpen.recordProposalSubmitted(a1.id)
    const openTurnStall = wdOpen.recordTurnCompleted(a1.id)
    expect(openTurnStall?.reason).toBe('turn_budget_exceeded')

    // --- Part 2: Objective verifier failure after > idleBudget ---
    const wmObj = createWorkspaceManager({ runId: 'eval-wait-obj', detection })
    await wmObj.init()
    const storeObj = SprawlStore.open(join(wmObj.directories.runDir, 'state.db'))
    openStores.push(storeObj)

    const { run: objRun, channels: objChannels } = storeObj.createRun({
      id: 'eval-wait-obj',
      prompt: 'Objective verifier failure wait-clock test',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
      verifyCmd: 'exit 1',
      verifyMode: 'pass-fail',
    })
    const wsObj = await wmObj.createRootWorkspace('a1')
    const aObj = storeObj.createAgent({
      id: 'a1',
      runId: objRun.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsObj.path,
      scopedChannelId: objChannels.rootScoped.id,
    })

    let nowObj = 1_000
    const semObj = new ConcurrencySemaphore(2)
    const routerObj = new MessageRouter({
      store: storeObj,
      runId: objRun.id,
      onWakeAgent: () => {},
    })
    const wdObj = new SwarmWatchdog({
      store: storeObj,
      runId: objRun.id,
      startedAtMs: nowObj,
      nowMs: () => nowObj,
      config: { defaultTurnBudget: 2, defaultIdleMs: 180_000 },
    })
    wdObj.registerAgent(aObj.id)

    const objEvaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: objRun.id,
        store: storeObj,
        workspaceManager: wmObj,
        drivers: new Map<HarnessKind, CliDriver>(),
        config: CONFIG,
        semaphore: semObj,
        router: routerObj,
        watchdog: wdObj,
        signal: new AbortController().signal,
        autoApproveHumanGate: true,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async () => {},
        },
      }),
    )

    wdObj.recordProposalSubmitted(aObj.id)
    const pFail = storeObj.createProposal({
      runId: objRun.id,
      agentId: aObj.id,
      summary: 'Failing patch',
    })
    // Simulate 210s elapsed while verifier is executing (advance before triggering so completion lands at +210s)
    nowObj += 210_000
    objEvaluator.triggerEvaluation(pFail)
    await objEvaluator.waitForAll()

    // Immediate sweep while still sleeping MUST NOT false-stall
    nowObj += 5_000
    expect(wdObj.sweep().stalls).toEqual([])

    // Full fresh 180s sleeping after verifier failure DOES stall
    nowObj += 175_000
    const objSleepStall = wdObj.sweep()
    expect(objSleepStall.stalls.map((s) => s.agent.id)).toEqual([aObj.id])
    expect(objSleepStall.stalls[0]?.reason).toBe('time_budget_exceeded')
  })

  it('routes non-root child proposals to #findings and wakes a0 under leadFraming while preserving normal gating when a0 is dead or leadFraming is false', async () => {
    const root = makeTempDir('sprawl-eval-lead-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'eval-lead-1', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'eval-lead-1',
      prompt: 'Synthesize cross-domain analysis',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
      config: { leadFraming: true },
    })

    const wsA0 = await wm.createRootWorkspace('a0')
    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Frame and synthesize',
      angle: 'Lead coordinator',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const wsA1 = await wm.createChildWorkspace('a0', 'a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Track 1 empirical evidence',
      angle: 'Empirical',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: wsA1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const wsA2 = await wm.createChildWorkspace('a0', 'a2')
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Track 2 adversarial risks',
      angle: 'Risks',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: wsA2.path,
      scopedChannelId: channels.rootScoped.id,
    })

    let criticInvocations = 0
    const countingCriticDriver: CliDriver = {
      kind: 'pi',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        criticInvocations += 1
        const q = new AsyncEventQueue<AgentTurnEvent>()
        q.push({
          type: 'text',
          text: JSON.stringify({
            verdict: 'approved',
            critique: 'Approved synthesis',
            issues: [],
          }),
        })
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

    const sem = new ConcurrencySemaphore(2)
    const scheduledWakes: Array<{ agentId: string; reason: string }> = []
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => scheduledWakes.push({ agentId: req.agentId, reason: req.reason }),
    })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const events: OrchestratorEvent[] = []
    const leadConfig: ResolvedRunConfig = { ...CONFIG, leadFraming: true }

    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([
          [
            'agy',
            makeCriticDriver(
              'agy',
              JSON.stringify({ verdict: 'approved', critique: 'OK', issues: [] }),
            ),
          ],
          ['pi', countingCriticDriver],
        ]),
        config: leadConfig,
        semaphore: sem,
        router,
        watchdog: wd,
        signal: new AbortController().signal,
        autoApproveHumanGate: false,
        callbacks: {
          emit: (ev) => events.push(ev),
          isRunActive: () => true,
          onScheduleWake: (agentId, reason) => scheduledWakes.push({ agentId, reason }),
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async () => {},
        },
      }),
    )

    // 1. Child a1 calls propose_solution while a0 is alive (sleeping) -> routed to #findings + wakes a0, NO Human Gate
    const childProp = store.createProposal({
      id: 'prop-child-a1',
      runId: run.id,
      agentId: a1.id,
      summary: 'Empirical metrics for slice 1.',
      artifacts: ['slice1.md'],
    })
    evaluator.triggerEvaluation(childProp)
    await evaluator.waitForAll()

    expect(evaluator.getPendingHumanGate()).toBeNull()
    expect(criticInvocations).toBe(0)
    const findingsAfterA1 = store.listChannelMessages(run.id, channels.findings.id)
    expect(findingsAfterA1).toHaveLength(1)
    expect(findingsAfterA1[0]?.body).toContain('Branch Deliverable · a1')
    expect(findingsAfterA1[0]?.body).toContain('Empirical metrics for slice 1.')
    expect(
      scheduledWakes.some((w) => w.agentId === 'a0' && w.reason === 'child_proposal_deliverable'),
    ).toBe(true)

    const a0WakeDigest = router.drainWakeDigest('a0')
    expect(a0WakeDigest.action).toBe('send_turn')
    if (a0WakeDigest.action === 'send_turn') {
      expect(a0WakeDigest.message).toContain('Still-active unreported child track(s): `a2`')
    }

    // 2. a0 submits premature synthesis while a2 is still running & unreported without noting a2 -> deferred
    const earlyLeadProp = store.createProposal({
      id: 'prop-lead-early',
      runId: run.id,
      agentId: a0.id,
      summary: 'Complete answer based only on slice 1.',
    })
    evaluator.triggerEvaluation(earlyLeadProp)
    await evaluator.waitForAll()

    expect(evaluator.getPendingHumanGate()).toBeNull()
    expect(criticInvocations).toBe(0)
    const deferredDigest = router.drainWakeDigest('a0')
    expect(deferredDigest.action).toBe('send_turn')
    if (deferredDigest.action === 'send_turn') {
      expect(deferredDigest.message).toContain('deferred')
      expect(deferredDigest.message).toContain('`a2` (running)')
    }

    // 2b. Unrelated domain prose mentioning "in-progress" must NOT bypass synthesis deferral
    const unrelatedInProgressProp = store.createProposal({
      id: 'prop-lead-unrelated-in-progress',
      runId: run.id,
      agentId: a0.id,
      summary:
        'Graceful shutdown drains in-progress HTTP requests before closing listeners and waits for active connections.',
    })
    evaluator.triggerEvaluation(unrelatedInProgressProp)
    await evaluator.waitForAll()

    expect(evaluator.getPendingHumanGate()).toBeNull()
    expect(criticInvocations).toBe(0)
    expect(
      store
        .listEvents(run.id, { kind: 'lead_synthesis_deferred' })
        .some((ev) => ev.payload['proposalId'] === unrelatedInProgressProp.id),
    ).toBe(true)
    const deferredUnrelatedDigest = router.drainWakeDigest('a0')
    expect(deferredUnrelatedDigest.action).toBe('send_turn')
    if (deferredUnrelatedDigest.action === 'send_turn') {
      expect(deferredUnrelatedDigest.message).toContain('deferred')
    }

    // 3. a0 explicitly notes still-running track a2 -> passes through to Critic & opens Human Gate for a0
    const notedLeadProp = store.createProposal({
      id: 'prop-lead-noted',
      runId: run.id,
      agentId: a0.id,
      summary:
        'Complete synthesis. Note: track a2 is still running and not required for this answer.',
    })
    evaluator.triggerEvaluation(notedLeadProp)
    await evaluator.waitForAll()

    expect(criticInvocations).toBe(1)
    expect(evaluator.getPendingHumanGate()?.agent.id).toBe('a0')
    expect(evaluator.getPendingHumanGate()?.proposal.id).toBe('prop-lead-noted')

    // 4. When a0 is failed (dead), a child proposal IS eligible for Critic & Human Gate
    await evaluator.steerHumanGate('prop-lead-noted', 'Needs revision')
    store.transitionAgentStatus(a0.id, 'failed')

    const childAfterLeadDead = store.createProposal({
      id: 'prop-child-after-dead',
      runId: run.id,
      agentId: a2.id,
      summary: 'Fallback proposal from a2 after a0 failed.',
    })
    evaluator.triggerEvaluation(childAfterLeadDead)
    await evaluator.waitForAll()

    expect(evaluator.getPendingHumanGate()?.agent.id).toBe('a2')
    expect(evaluator.getPendingHumanGate()?.proposal.id).toBe('prop-child-after-dead')
  })
})
