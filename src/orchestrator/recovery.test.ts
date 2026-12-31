import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AsyncEventQueue,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
  type CliDriver,
  type HarnessKind,
} from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import { ProposalEvaluator } from '@/orchestrator/evaluator'
import {
  activateFollowUpLeadAndDeliver,
  initializeFollowUpRunRecord,
} from '@/orchestrator/follow-up'
import { ProfileHealthTracker } from '@/orchestrator/profile-health'
import {
  bootstrapRootCohort,
  createSingleFlightCoalescer,
  initializeNewRunRecord,
  initializeResumedRunRecord,
  reconcileStoreEvents,
  recoverResumedRunState,
} from '@/orchestrator/recovery'
import { MessageRouter } from '@/orchestrator/router'
import { ConcurrencySemaphore } from '@/orchestrator/semaphore'
import { OrchestratorError } from '@/orchestrator/types'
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

function makeCapturingCriticDriver(
  kind: HarnessKind,
  captured: Array<{ readonly systemPrompt: string; readonly initialPrompt: string }>,
): CliDriver {
  return {
    kind,
    async checkAvailable() {
      return { available: true }
    },
    async start(options: AgentStartOptions): Promise<AgentSessionHandle> {
      captured.push({
        systemPrompt: options.systemPrompt,
        initialPrompt: options.initialPrompt,
      })
      const q = new AsyncEventQueue<AgentTurnEvent>()
      q.push({
        type: 'text',
        text: JSON.stringify({
          verdict: 'approved',
          critique: 'Accurate follow-up explanation verified against run state.',
          issues: [],
          strengths: ['Directly answers the active follow-up request'],
          confidence: 0.96,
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
}

function makeCountingCriticDriver(kind: HarnessKind, onCall: () => void): CliDriver {
  return {
    kind,
    async checkAvailable() {
      return { available: true }
    },
    async start(): Promise<AgentSessionHandle> {
      onCall()
      const q = new AsyncEventQueue<AgentTurnEvent>()
      q.push({
        type: 'text',
        text: JSON.stringify({
          verdict: 'approved',
          critique: 'Approved by critic',
          issues: [],
          strengths: ['Complete'],
          confidence: 0.95,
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

describe('orchestrator/recovery', () => {
  it('initializes new runs, resets orphaned running agents on resume, reconnects workspaces, and reconciles out-of-process sprawl-ctl events', async () => {
    const root = makeTempDir('sprawl-rec-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'rec-1', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    expect(() =>
      initializeNewRunRecord({
        store,
        workspaceManager: wm,
        config: CONFIG,
        prompt: '   ',
        runId: 'rec-1',
      }),
    ).toThrow(OrchestratorError)

    const run = initializeNewRunRecord({
      store,
      workspaceManager: wm,
      config: CONFIG,
      prompt: 'Build cache',
      runId: 'rec-1',
    })

    const launched: string[] = []
    await bootstrapRootCohort({
      store,
      workspaceManager: wm,
      config: CONFIG,
      run,
      emit: () => {},
      scheduleLaunch: (id) => launched.push(id),
    })
    expect(launched).toEqual(['a1', 'a2'])

    // Simulate crash while a1 was running and a2 was sleeping with an approved pending human gate
    store.transitionAgentStatus('a1', 'running')
    store.updateAgentSession('a1', 'sess-a1')
    store.transitionAgentStatus('a2', 'running')
    store.transitionAgentStatus('a2', 'sleeping')
    const p = store.createProposal({ runId: run.id, agentId: 'a2', summary: 'Ready for review' })
    const critic = store.createAgent({
      id: 'critic-1',
      runId: run.id,
      depth: 0,
      role: 'critic',
      hypothesis: 'Audit',
      angle: 'Refute',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: store.getAgent('a2')!.workspacePath,
    })
    store.recordProposalCriticVerdict(p.id, { criticAgentId: critic.id, verdict: 'approved' })
    store.recordProposalHumanDecision(p.id, 'pending')
    store.updateRunStatus(run.id, 'paused_human')

    // Resume on a fresh WorkspaceManager (simulating a brand-new process)
    const wm2 = createWorkspaceManager({ runId: 'rec-1', detection })
    await wm2.init()

    const { run: resumedRun, lastProcessedEventId } = initializeResumedRunRecord({
      store,
      workspaceManager: wm2,
      runId: 'rec-1',
    })
    expect(store.getAgent('a1')?.status).toBe('queued')
    expect(store.getAgent('a1')?.cliSessionId).toBe('sess-a1')

    const sem = new ConcurrencySemaphore(2)
    const woken: string[] = []
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => woken.push(req.agentId),
    })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        workspaceManager: wm2,
        drivers: new Map<HarnessKind, CliDriver>(),
        config: CONFIG,
        semaphore: sem,
        router,
        watchdog: wd,
        signal: new AbortController().signal,
        autoApproveHumanGate: false,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: (id) => woken.push(id),
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async () => {},
        },
      }),
    )

    const resumedLaunches: string[] = []
    await recoverResumedRunState({
      store,
      workspaceManager: wm2,
      config: CONFIG,
      run: resumedRun,
      router,
      evaluator,
      autoApproveHumanGate: false,
      emit: () => {},
      scheduleLaunch: (id) => resumedLaunches.push(id),
      scheduleWake: (id) => woken.push(id),
    })

    expect(resumedLaunches).toEqual(['a1'])
    expect(wm2.getAgentWorkspace('a1')?.path).toBeTruthy()
    expect(evaluator.getPendingHumanGate()?.proposal.id).toBe(p.id)
    expect(sem.isPaused).toBe(true)

    // Out-of-process sprawl-ctl event reconciliation picks up external child spawns & messages
    const childChannel = store.createScopedChannelForParent(run.id, 'a1')
    const extChild = store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: 'a1',
      depth: 1,
      hypothesis: 'External child',
      angle: 'CLI fallback',
      profileName: 'pi',
      harness: 'pi',
      status: 'queued',
      workspacePath: join(wm2.directories.sandboxesDir, 'a1.1'),
      scopedChannelId: childChannel.id,
    })
    store.appendEvent({
      runId: run.id,
      agentId: 'a1',
      kind: 'children_spawned',
      payload: { childIds: [extChild.id] },
    })

    const findingsCh = store.getChannelByName(run.id, '#findings')!
    const extMsg = store.postChannelMessage({
      runId: run.id,
      channelId: findingsCh.id,
      senderAgentId: 'a1',
      senderLabel: 'a1',
      body: 'External sprawl-ctl finding',
    })
    store.appendEvent({
      runId: run.id,
      agentId: 'a1',
      kind: 'message_posted',
      payload: { channelId: findingsCh.id, messageId: extMsg.id },
    })

    const reconciledLaunches: string[] = []
    const nextEventId = await reconcileStoreEvents({
      runId: run.id,
      store,
      workspaceManager: wm2,
      router,
      watchdog: wd,
      evaluator,
      handledEventIds: new Set<number>(),
      lastProcessedEventId,
      scheduleLaunch: (id) => reconciledLaunches.push(id),
      terminatePruned: async () => {},
    })

    expect(nextEventId).toBeGreaterThan(lastProcessedEventId)
    expect(reconciledLaunches).toEqual(['a1.1'])
    expect(woken).toContain('a2')
  })

  it('rejects resuming terminal runs, marks orphaned critic rows terminal, auto-accepts approved proposals on headless resume, and handles sprawl-ctl reconciliation parity + errors', async () => {
    const root = makeTempDir('sprawl-rec-edge-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'rec-term', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run: termRun } = store.createRun({
      id: 'rec-term',
      prompt: 'Already finished',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
      status: 'completed',
    })
    expect(() =>
      initializeResumedRunRecord({ store, workspaceManager: wm, runId: termRun.id }),
    ).toThrow(OrchestratorError)

    // Headless resume with orphaned running critic + Critic-approved pending proposal
    const wm2 = createWorkspaceManager({ runId: 'rec-headless', detection })
    await wm2.init()
    const { run: headlessRun, channels } = store.createRun({
      id: 'rec-headless',
      prompt: 'Resume headless approved proposal',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const ws1 = await wm2.createRootWorkspace('a1')
    store.createAgent({
      id: 'a1',
      runId: headlessRun.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const orphanedCritic = store.createAgent({
      id: 'critic-orphan',
      runId: headlessRun.id,
      depth: 0,
      role: 'critic',
      hypothesis: 'Audit',
      angle: 'Refute',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: ws1.path,
    })
    const approved = store.createProposal({
      runId: headlessRun.id,
      agentId: 'a1',
      summary: 'Approved before crash',
    })
    store.recordProposalCriticVerdict(approved.id, {
      criticAgentId: orphanedCritic.id,
      verdict: 'approved',
    })
    store.recordProposalHumanDecision(approved.id, 'pending')
    store.updateRunStatus(headlessRun.id, 'paused_human')

    const { run: resumedHeadless, lastProcessedEventId } = initializeResumedRunRecord({
      store,
      workspaceManager: wm2,
      runId: headlessRun.id,
    })
    // Orphaned running critic is marked terminal ('cancelled'), never left stranded as 'queued'
    expect(store.getAgent(orphanedCritic.id)?.status).toBe('cancelled')

    const winners: string[] = []
    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({ store, runId: headlessRun.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: headlessRun.id, startedAtMs: 0 })
    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: headlessRun.id,
        store,
        workspaceManager: wm2,
        drivers: new Map<HarnessKind, CliDriver>(),
        config: CONFIG,
        semaphore: sem,
        router,
        watchdog: wd,
        signal: new AbortController().signal,
        autoApproveHumanGate: true,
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

    await recoverResumedRunState({
      store,
      workspaceManager: wm2,
      config: CONFIG,
      run: resumedHeadless,
      router,
      evaluator,
      autoApproveHumanGate: true,
      emit: () => {},
      scheduleLaunch: () => {},
      scheduleWake: () => {},
    })

    // Headless resume auto-accepted the approved proposal without opening interactive Human Gate
    expect(winners).toEqual([approved.id])
    expect(evaluator.getPendingHumanGate()).toBeNull()
    expect(store.getProposal(approved.id)?.humanDecision).toBe('accepted')

    // Out-of-process sprawl-ctl children_spawned with missing parent workspace fails child instead of launching
    const badParent = store.createAgent({
      id: 'missing-parent',
      runId: headlessRun.id,
      depth: 0,
      hypothesis: 'Missing WS',
      angle: 'Edge',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: join(wm2.directories.sandboxesDir, 'missing-parent'),
      scopedChannelId: channels.rootScoped.id,
    })
    const badChild = store.createAgent({
      id: 'missing-parent.1',
      runId: headlessRun.id,
      parentId: badParent.id,
      depth: 1,
      hypothesis: 'Orphan child',
      angle: 'Edge',
      profileName: 'pi',
      harness: 'pi',
      status: 'queued',
      workspacePath: join(wm2.directories.sandboxesDir, 'missing-parent.1'),
      scopedChannelId: channels.rootScoped.id,
    })
    store.appendEvent({
      runId: headlessRun.id,
      agentId: badParent.id,
      kind: 'children_spawned',
      payload: { parentId: badParent.id, childIds: [badChild.id] },
    })

    // Out-of-process solution_proposed emits proposal_created and notifies sleeping parent
    const childCh = store.createScopedChannelForParent(headlessRun.id, 'a1')
    const goodChild = store.createAgent({
      id: 'a1.1',
      runId: headlessRun.id,
      parentId: 'a1',
      depth: 1,
      hypothesis: 'Good child',
      angle: 'CLI fallback',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: ws1.path,
      scopedChannelId: childCh.id,
    })
    const extProposal = store.createProposal({
      runId: headlessRun.id,
      agentId: goodChild.id,
      summary: 'CLI fallback proposal',
    })
    store.appendEvent({
      runId: headlessRun.id,
      agentId: goodChild.id,
      kind: 'solution_proposed',
      payload: { proposalId: extProposal.id },
    })

    const launched: string[] = []
    const failedAgents: string[] = []
    const emittedTypes: string[] = []
    await reconcileStoreEvents({
      runId: headlessRun.id,
      store,
      workspaceManager: wm2,
      router,
      watchdog: wd,
      evaluator,
      handledEventIds: new Set<number>(),
      lastProcessedEventId,
      emit: (ev) => emittedTypes.push(ev.type),
      onAgentFailed: async (agent) => {
        failedAgents.push(agent.id)
      },
      scheduleLaunch: (id) => launched.push(id),
      terminatePruned: async () => {},
    })
    await evaluator.waitForAll()

    // Workspace creation failure did NOT launch badChild and marked it failed
    expect(launched).not.toContain(badChild.id)
    expect(failedAgents).toContain(badChild.id)
    expect(store.getAgent(badChild.id)?.status).toBe('failed')
    // Out-of-process solution_proposed emitted proposal_created and queued parent notification
    expect(emittedTypes).toContain('proposal_created')
    expect(router.hasPendingDirectPrompts('a1')).toBe(true)
  })

  it('finalizes already-verified passing pass-fail and target-met numeric winner_proposal_id on resume without relaunching workers', async () => {
    const root = makeTempDir('sprawl-rec-winner-')
    const detection = await detectWorkspace(root)

    // 1. pass-fail already-verified winner
    const wm1 = createWorkspaceManager({ runId: 'rec-win-pf', detection })
    await wm1.init()
    const store1 = SprawlStore.open(join(wm1.directories.runDir, 'state.db'))
    openStores.push(store1)

    const { run: pfRun, channels: pfChannels } = store1.createRun({
      id: 'rec-win-pf',
      prompt: 'Pass-fail crash after winner commit',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
      verifyCmd: 'test -f ok.txt',
      verifyMode: 'pass-fail',
    })
    const wsPf = await wm1.createRootWorkspace('a1')
    store1.createAgent({
      id: 'a1',
      runId: pfRun.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsPf.path,
      scopedChannelId: pfChannels.rootScoped.id,
    })
    const pfWinner = store1.createProposal({
      runId: pfRun.id,
      agentId: 'a1',
      summary: 'Already verified passing proposal',
    })
    store1.recordProposalVerifierResult(pfWinner.id, { exitCode: 0, output: 'PASS' })
    store1.setRunWinnerProposal(pfRun.id, pfWinner.id)

    const pfWinners: Array<{ proposalId: string; outcome: string }> = []
    const pfLaunches: string[] = []
    const pfSem = new ConcurrencySemaphore(2)
    const pfRouter = new MessageRouter({ store: store1, runId: pfRun.id, onWakeAgent: () => {} })
    const pfWd = new SwarmWatchdog({ store: store1, runId: pfRun.id, startedAtMs: 0 })
    const pfEval = trackEvaluator(
      new ProposalEvaluator({
        runId: pfRun.id,
        store: store1,
        workspaceManager: wm1,
        drivers: new Map<HarnessKind, CliDriver>(),
        config: CONFIG,
        semaphore: pfSem,
        router: pfRouter,
        watchdog: pfWd,
        signal: new AbortController().signal,
        autoApproveHumanGate: false,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async (params) => {
            pfWinners.push({ proposalId: params.proposalId, outcome: params.outcome })
          },
        },
      }),
    )

    const { run: resumedPf } = initializeResumedRunRecord({
      store: store1,
      workspaceManager: wm1,
      runId: pfRun.id,
    })
    await recoverResumedRunState({
      store: store1,
      workspaceManager: wm1,
      config: CONFIG,
      run: resumedPf,
      router: pfRouter,
      evaluator: pfEval,
      autoApproveHumanGate: false,
      emit: () => {},
      scheduleLaunch: (id) => pfLaunches.push(id),
      scheduleWake: () => {},
    })
    expect(pfWinners).toEqual([{ proposalId: pfWinner.id, outcome: 'solved' }])
    expect(pfLaunches).toEqual([])

    // 2. numeric run: below targetScore resumes normally; meeting targetScore finalizes immediately
    const wm2 = createWorkspaceManager({ runId: 'rec-win-num', detection })
    await wm2.init()
    const store2 = SprawlStore.open(join(wm2.directories.runDir, 'state.db'))
    openStores.push(store2)

    const { run: numRun, channels: numChannels } = store2.createRun({
      id: 'rec-win-num',
      prompt: 'Numeric crash recovery',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
      verifyCmd: 'cat score.txt',
      verifyMode: 'numeric',
      verifyDirection: 'max',
      targetScore: 80,
    })
    const wsNum = await wm2.createRootWorkspace('a1')
    store2.createAgent({
      id: 'a1',
      runId: numRun.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: wsNum.path,
      scopedChannelId: numChannels.rootScoped.id,
    })
    const belowTarget = store2.createProposal({
      runId: numRun.id,
      agentId: 'a1',
      summary: 'Score 50 (below target)',
    })
    store2.recordProposalVerifierResult(belowTarget.id, { exitCode: 0, score: 50, output: '50' })
    store2.setRunWinnerProposal(numRun.id, belowTarget.id)

    const numWinners: string[] = []
    const numLaunches: string[] = []
    const numSem = new ConcurrencySemaphore(2)
    const numRouter = new MessageRouter({ store: store2, runId: numRun.id, onWakeAgent: () => {} })
    const numWd = new SwarmWatchdog({ store: store2, runId: numRun.id, startedAtMs: 0 })
    const numEval = trackEvaluator(
      new ProposalEvaluator({
        runId: numRun.id,
        store: store2,
        workspaceManager: wm2,
        drivers: new Map<HarnessKind, CliDriver>(),
        config: CONFIG,
        semaphore: numSem,
        router: numRouter,
        watchdog: numWd,
        signal: new AbortController().signal,
        autoApproveHumanGate: false,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async (params) => {
            numWinners.push(params.proposalId)
          },
        },
      }),
    )

    const { run: resumedBelow } = initializeResumedRunRecord({
      store: store2,
      workspaceManager: wm2,
      runId: numRun.id,
    })
    await recoverResumedRunState({
      store: store2,
      workspaceManager: wm2,
      config: CONFIG,
      run: resumedBelow,
      router: numRouter,
      evaluator: numEval,
      autoApproveHumanGate: false,
      emit: () => {},
      scheduleLaunch: (id) => numLaunches.push(id),
      scheduleWake: () => {},
    })
    expect(numWinners).toEqual([])
    expect(numLaunches).toEqual(['a1'])

    // Now set a target-meeting winner proposal -> resume finalizes immediately
    const metTarget = store2.createProposal({
      runId: numRun.id,
      agentId: 'a1',
      summary: 'Score 85 (meets target 80)',
    })
    store2.recordProposalVerifierResult(metTarget.id, { exitCode: 0, score: 85, output: '85' })
    store2.setRunWinnerProposal(numRun.id, metTarget.id)
    const numLaunches2: string[] = []
    await recoverResumedRunState({
      store: store2,
      workspaceManager: wm2,
      config: CONFIG,
      run: store2.getRun(numRun.id)!,
      router: numRouter,
      evaluator: numEval,
      autoApproveHumanGate: false,
      emit: () => {},
      scheduleLaunch: (id) => numLaunches2.push(id),
      scheduleWake: () => {},
    })
    expect(numWinners).toEqual([metTarget.id])
    expect(numLaunches2).toEqual([])
  })

  it('enqueues remaining approved proposals before opening the first Human Gate on resume so synchronous resolution never orphans them', async () => {
    const root = makeTempDir('sprawl-rec-multi-gate-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'rec-multi-gate', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'rec-multi-gate',
      prompt: 'Multi-gate resume ordering test',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })

    const ws1 = await wm.createRootWorkspace('a1')
    const ws2 = await wm.createRootWorkspace('a2')
    store.createAgent({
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
    store.createAgent({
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
    const critic = store.createAgent({
      id: 'critic-1',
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

    const p1 = store.createProposal({
      id: 'prop-1',
      runId: run.id,
      agentId: 'a1',
      summary: 'Approved 1',
    })
    const p2 = store.createProposal({
      id: 'prop-2',
      runId: run.id,
      agentId: 'a2',
      summary: 'Approved 2',
    })
    for (const proposal of [p1, p2]) {
      store.recordProposalCriticVerdict(proposal.id, {
        criticAgentId: critic.id,
        verdict: 'approved',
      })
      store.recordProposalHumanDecision(proposal.id, 'pending')
    }
    store.updateRunStatus(run.id, 'paused_human')

    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const openedProposalIds: string[] = []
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
              if (ev.gate.proposal.id === p1.id) {
                steerP1Promise = evaluator.steerHumanGate(p1.id, 'Refine first proposal')
              }
            }
          },
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async () => {},
        },
      }),
    )

    const { run: resumedRun } = initializeResumedRunRecord({
      store,
      workspaceManager: wm,
      runId: run.id,
    })
    await recoverResumedRunState({
      store,
      workspaceManager: wm,
      config: CONFIG,
      run: resumedRun,
      router,
      evaluator,
      autoApproveHumanGate: false,
      emit: () => {},
      scheduleLaunch: () => {},
      scheduleWake: () => {},
    })
    await steerP1Promise

    expect(openedProposalIds).toEqual([p1.id, p2.id])
    expect(evaluator.getPendingHumanGate()?.proposal.id).toBe(p2.id)
    expect(store.getProposal(p1.id)?.humanDecision).toBe('steered')
    expect(sem.isPaused).toBe(true)
  })

  it('reconciles out-of-process parent children-channel steering and branch_pruned events into watchdog progress/wait clocks', async () => {
    const root = makeTempDir('sprawl-rec-wd-sync-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'rec-wd-sync', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'rec-wd-sync',
      prompt: 'Reconcile parent steering and prune watchdog clocks',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const wsParent = await wm.createRootWorkspace('a1')
    const wsChild = await wm.createChildWorkspace('a1', 'a1.1')

    const parent = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Parent',
      angle: 'P',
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
    const child = store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: parent.id,
      depth: 1,
      hypothesis: 'Child',
      angle: 'C',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: wsChild.path,
      scopedChannelId: scopedChannel.id,
    })

    let now = 1_000
    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { turnBudgetByDepth: { 1: 1 }, defaultIdleMs: 1_000 },
    })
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

    wd.registerAgent(parent.id)
    wd.registerAgent(child.id)
    expect(wd.recordTurnCompleted(child.id)?.action).toBe('wake_parent')
    expect(wd.recordTurnCompleted(child.id)).toBeNull()

    // Out-of-process sprawl-ctl post_message from parent to its children channel
    const steerMsg = store.postChannelMessage({
      runId: run.id,
      channelId: scopedChannel.id,
      senderAgentId: parent.id,
      senderLabel: 'a1 (agy)',
      body: 'Pivot to binary search over commit history',
    })
    store.appendEvent({
      runId: run.id,
      agentId: parent.id,
      kind: 'message_posted',
      payload: { channelId: scopedChannel.id, messageId: steerMsg.id },
    })

    const handled = new Set<number>()
    let lastId = await reconcileStoreEvents({
      runId: run.id,
      store,
      workspaceManager: wm,
      router,
      watchdog: wd,
      evaluator,
      handledEventIds: handled,
      lastProcessedEventId: 0,
      scheduleLaunch: () => {},
      terminatePruned: async () => {},
    })

    // Reconciled parent steering must have cleared child.stallReported
    expect(wd.recordTurnCompleted(child.id)?.action).toBe('wake_parent')

    // Out-of-process sprawl-ctl prune_branch refreshes waiting parent clock
    now += 2_000
    store.transitionAgentStatus(child.id, 'pruned')
    store.appendEvent({
      runId: run.id,
      agentId: parent.id,
      kind: 'branch_pruned',
      payload: {
        parentAgentId: parent.id,
        targetAgentId: child.id,
        prunedAgentIds: [child.id],
        reason: 'pruned via sprawl-ctl',
      },
    })

    lastId = await reconcileStoreEvents({
      runId: run.id,
      store,
      workspaceManager: wm,
      router,
      watchdog: wd,
      evaluator,
      handledEventIds: handled,
      lastProcessedEventId: lastId,
      scheduleLaunch: () => {},
      terminatePruned: async () => {},
    })
    expect(lastId).toBeGreaterThan(0)

    now += 200
    expect(wd.sweep().stalls.some((s) => s.agent.id === parent.id)).toBe(false)

    // Out-of-process sprawl-ctl solution_proposed resets watchdog progress & activity timers
    now += 1_500
    const prop = store.createProposal({
      runId: run.id,
      agentId: parent.id,
      summary: 'Submitted via sprawl-ctl',
    })
    store.appendEvent({
      runId: run.id,
      agentId: parent.id,
      kind: 'solution_proposed',
      payload: { proposalId: prop.id },
    })
    lastId = await reconcileStoreEvents({
      runId: run.id,
      store,
      workspaceManager: wm,
      router,
      watchdog: wd,
      evaluator,
      handledEventIds: handled,
      lastProcessedEventId: lastId,
      scheduleLaunch: () => {},
      terminatePruned: async () => {},
    })
    await evaluator.waitForAll()
    expect(lastId).toBeGreaterThan(0)
    // Mark proposal rejected right away -> parent must NOT stall because recordProposalSubmitted refreshed timers
    store.recordProposalCriticVerdict(prop.id, { criticAgentId: child.id, verdict: 'rejected' })
    now += 200
    expect(wd.sweep().stalls.some((s) => s.agent.id === parent.id)).toBe(false)
  })

  it('persists resumed ResolvedRunConfig overrides to the SQLite runs table', async () => {
    const root = makeTempDir('sprawl-rec-override-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'rec-override', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const original = initializeNewRunRecord({
      store,
      workspaceManager: wm,
      config: {
        ...CONFIG,
        branchFactor: 2,
        maxDepth: 1,
        maxAgents: 4,
        maxConcurrent: 1,
        verify: 'node score.js',
        verifyMode: 'numeric',
        direction: 'max',
        targetScore: 95,
      },
      prompt: 'Resume override persistence test',
      runId: 'rec-override',
    })
    expect(original.maxConcurrent).toBe(1)
    expect(original.targetScore).toBe(95)

    const overriddenConfig: ResolvedRunConfig = {
      ...CONFIG,
      branchFactor: 3,
      maxDepth: 4,
      maxAgents: 18,
      maxConcurrent: 5,
      verify: 'node score-v2.js',
      verifyMode: 'numeric',
      direction: 'min',
      targetScore: 12,
      maxTimeMs: 60_000,
    }

    const { run: resumed } = initializeResumedRunRecord({
      store,
      workspaceManager: wm,
      config: overriddenConfig,
      runId: 'rec-override',
    })

    expect(resumed.branchFactor).toBe(3)
    expect(resumed.maxDepth).toBe(4)
    expect(resumed.maxAgents).toBe(18)
    expect(resumed.maxConcurrent).toBe(5)
    expect(resumed.verifyCmd).toBe('node score-v2.js')
    expect(resumed.verifyMode).toBe('numeric')
    expect(resumed.verifyDirection).toBe('min')
    expect(resumed.targetScore).toBe(12)
    expect(resumed.config['maxTimeMs']).toBe(60_000)

    const persisted = store.getRun('rec-override')
    expect(persisted?.maxConcurrent).toBe(5)
    expect(persisted?.maxAgents).toBe(18)
    expect(persisted?.maxDepth).toBe(4)
    expect(persisted?.branchFactor).toBe(3)
    expect(persisted?.targetScore).toBe(12)
  })

  it('rehydrates unhealthy profile state from persisted SQLite events on sprawl resume before evaluating pending proposals', async () => {
    const root = makeTempDir('sprawl-rec-profile-health-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'rec-profile-health', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'rec-profile-health',
      prompt: 'Resume with unhealthy pi profile',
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
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    // Record a prior fatal failure on pi before crash/restart
    const preCrashHealth = ProfileHealthTracker.fromStore(store, run.id)
    preCrashHealth.recordProviderFailure('pi', {
      fatal: true,
      reason: 'HTTP 403 Unable to load site',
    })

    // Pending open-ended proposal awaiting Critic on resume
    store.createProposal({
      id: 'prop-resume-1',
      runId: run.id,
      agentId: a1.id,
      summary: 'Ready proposal',
    })

    let piCalled = 0
    let agyCalled = 0
    const piDriver: CliDriver = {
      kind: 'pi',
      async checkAvailable() {
        return { available: true }
      },
      async start() {
        piCalled += 1
        throw new Error('pi should be deprioritized after resume')
      },
    }
    const agyDriver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start() {
        agyCalled += 1
        return {
          pid: undefined,
          sessionId: 'critic-agy-resumed',
          async sendTurn() {},
          async *events() {
            yield {
              type: 'text' as const,
              text: JSON.stringify({
                verdict: 'approved',
                summary: 'Looks solid',
                confidence: 0.9,
                issues: [],
              }),
            }
            yield { type: 'turn_complete' as const }
          },
          async stop() {},
        }
      },
    }

    const resumedHealth = new ProfileHealthTracker()
    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const poolConfig: ResolvedRunConfig = {
      ...CONFIG,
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
    }

    let resolveEvaluated!: () => void
    const evaluatedPromise = new Promise<void>((r) => {
      resolveEvaluated = r
    })

    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([
          ['agy', agyDriver],
          ['pi', piDriver],
        ]),
        config: poolConfig,
        semaphore: sem,
        router,
        watchdog: wd,
        profileHealth: resumedHealth,
        signal: new AbortController().signal,
        autoApproveHumanGate: true,
        callbacks: {
          emit: (ev) => {
            if (ev.type === 'proposal_evaluated') {
              resolveEvaluated()
            }
          },
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async () => {},
        },
      }),
    )

    const { run: resumedRun } = initializeResumedRunRecord({
      store,
      workspaceManager: wm,
      runId: run.id,
    })

    await recoverResumedRunState({
      store,
      workspaceManager: wm,
      config: poolConfig,
      run: resumedRun,
      router,
      evaluator,
      profileHealth: resumedHealth,
      autoApproveHumanGate: true,
      emit: () => {},
      scheduleLaunch: () => {},
      scheduleWake: () => {},
    })
    await evaluatedPromise

    // Rehydrated health skipped unhealthy pi and selected healthy agy immediately on resume
    expect(resumedHealth.isUnhealthy('pi')).toBe(true)
    expect(piCalled).toBe(0)
    expect(agyCalled).toBe(1)
  })

  it('bootstraps a0 on the first healthy profile and falls back to direct cold-start when caps or rootHypotheses disallow lead framing', async () => {
    const root = makeTempDir('sprawl-rec-a0-bootstrap-')
    const detection = await detectWorkspace(root)

    // 1. Healthy-profile selection: agy is unhealthy -> a0 spawns on healthy pi
    const wmHealthy = createWorkspaceManager({ runId: 'rec-a0-healthy', detection })
    await wmHealthy.init()
    const storeHealthy = SprawlStore.open(join(wmHealthy.directories.runDir, 'state.db'))
    openStores.push(storeHealthy)

    const leadConfig: ResolvedRunConfig = {
      ...CONFIG,
      branchFactor: 3,
      leadFraming: true,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 3,
    }
    const runHealthy = initializeNewRunRecord({
      store: storeHealthy,
      workspaceManager: wmHealthy,
      config: leadConfig,
      prompt: 'Frame problem and fan out on healthy profile',
      runId: 'rec-a0-healthy',
    })
    const health = ProfileHealthTracker.fromStore(storeHealthy, runHealthy.id)
    health.recordProviderFailure('agy', { fatal: true, reason: 'HTTP 503 provider outage' })

    const launchedHealthy: Array<{ id: string; resumed: boolean }> = []
    await bootstrapRootCohort({
      store: storeHealthy,
      workspaceManager: wmHealthy,
      config: leadConfig,
      run: runHealthy,
      profileHealth: health,
      emit: () => {},
      scheduleLaunch: (id, resumed) => launchedHealthy.push({ id, resumed }),
    })

    expect(launchedHealthy).toEqual([{ id: 'a0', resumed: false }])
    const a0 = storeHealthy.getAgent('a0')
    expect(a0).not.toBeNull()
    expect(a0?.parentId).toBeNull()
    expect(a0?.depth).toBe(0)
    expect(a0?.profileName).toBe('pi')
    expect(a0?.harness).toBe('pi')
    const rootChan = storeHealthy.getChannelByName(runHealthy.id, '#root')
    expect(a0?.scopedChannelId).toBe(rootChan?.id)
    expect(wmHealthy.getAgentWorkspace('a0')).toBeDefined()
    expect(
      storeHealthy
        .listEvents(runHealthy.id, { kind: 'agent_spawned' })
        .some((ev) => ev.agentId === 'a0' && ev.payload['leadCoordinator'] === true),
    ).toBe(true)

    // 2. All profiles unhealthy -> falls back to profiles[0] instead of throwing
    const wmAllDown = createWorkspaceManager({ runId: 'rec-a0-all-down', detection })
    await wmAllDown.init()
    const storeAllDown = SprawlStore.open(join(wmAllDown.directories.runDir, 'state.db'))
    openStores.push(storeAllDown)
    const runAllDown = initializeNewRunRecord({
      store: storeAllDown,
      workspaceManager: wmAllDown,
      config: leadConfig,
      prompt: 'Fallback when all profiles degraded',
      runId: 'rec-a0-all-down',
    })
    const allDownHealth = ProfileHealthTracker.fromStore(storeAllDown, runAllDown.id)
    allDownHealth.recordProviderFailure('agy', { fatal: true, reason: 'down' })
    allDownHealth.recordProviderFailure('pi', { fatal: true, reason: 'down' })
    await bootstrapRootCohort({
      store: storeAllDown,
      workspaceManager: wmAllDown,
      config: leadConfig,
      run: runAllDown,
      profileHealth: allDownHealth,
      emit: () => {},
      scheduleLaunch: () => {},
    })
    expect(storeAllDown.getAgent('a0')?.profileName).toBe('agy')

    // 3. Fallback to direct cold-start when maxDepth < 1, maxAgents < 2, or custom rootHypotheses provided
    const fallbackCases: Array<{
      readonly runId: string
      readonly overrides: Partial<ResolvedRunConfig>
      readonly rootHypotheses?: ReadonlyArray<{ hypothesis: string; angle: string }>
      readonly expectedIds: readonly string[]
    }> = [
      {
        runId: 'rec-a0-cap-depth0',
        overrides: { leadFraming: true, maxDepth: 0, maxAgents: 6, branchFactor: 3 },
        expectedIds: ['a1', 'a2', 'a3'],
      },
      {
        runId: 'rec-a0-cap-max1',
        overrides: { leadFraming: true, maxDepth: 2, maxAgents: 1, branchFactor: 3 },
        expectedIds: ['a1'],
      },
      {
        runId: 'rec-a0-custom-hyps',
        overrides: { leadFraming: true, maxDepth: 2, maxAgents: 6, branchFactor: 2 },
        rootHypotheses: [
          { hypothesis: 'Custom hypothesis alpha', angle: 'Alpha angle' },
          { hypothesis: 'Custom hypothesis beta', angle: 'Beta angle' },
        ],
        expectedIds: ['a1', 'a2'],
      },
    ]

    for (const testCase of fallbackCases) {
      const wmCase = createWorkspaceManager({ runId: testCase.runId, detection })
      await wmCase.init()
      const storeCase = SprawlStore.open(join(wmCase.directories.runDir, 'state.db'))
      openStores.push(storeCase)
      const caseConfig: ResolvedRunConfig = { ...CONFIG, ...testCase.overrides }
      const caseRun = initializeNewRunRecord({
        store: storeCase,
        workspaceManager: wmCase,
        config: caseConfig,
        prompt: `Fallback test ${testCase.runId}`,
        runId: testCase.runId,
      })
      const caseLaunched: string[] = []
      await bootstrapRootCohort({
        store: storeCase,
        workspaceManager: wmCase,
        config: caseConfig,
        run: caseRun,
        ...(testCase.rootHypotheses !== undefined
          ? { rootHypotheses: testCase.rootHypotheses }
          : {}),
        emit: () => {},
        scheduleLaunch: (id) => caseLaunched.push(id),
      })
      expect(storeCase.getAgent('a0')).toBeNull()
      expect(caseLaunched).toEqual(testCase.expectedIds)
      const workers = storeCase.listAgents(caseRun.id, { role: 'worker' })
      expect(workers.every((w) => w.depth === 0 && w.parentId === null)).toBe(true)
    }
  })

  it('recovers an unexpanded a0 run and pre-bootstrap healthy-profile state across SQLite WAL crash and sprawl resume', async () => {
    const root = makeTempDir('sprawl-rec-a0-wal-unexpanded-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'rec-a0-wal-1', detection })
    await wm.init()
    const dbPath = join(wm.directories.runDir, 'state.db')

    const leadConfig: ResolvedRunConfig = {
      ...CONFIG,
      branchFactor: 3,
      leadFraming: true,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 3,
    }

    // Phase 1: bootstrap a0, advance turn 1, post framing to #root, crash while running
    const store1 = SprawlStore.open(dbPath)
    const run1 = initializeNewRunRecord({
      store: store1,
      workspaceManager: wm,
      config: leadConfig,
      prompt: 'Crash during unexpanded a0 framing',
      runId: 'rec-a0-wal-1',
    })
    await bootstrapRootCohort({
      store: store1,
      workspaceManager: wm,
      config: leadConfig,
      run: run1,
      emit: () => {},
      scheduleLaunch: () => {},
    })
    store1.transitionAgentStatus('a0', 'running')
    store1.updateAgentSession('a0', 'sess-a0-turn1')
    store1.recordAgentUsage('a0', { turns: 1, tokensIn: 120, tokensOut: 40 })
    const rootChannel = store1.getChannelByName(run1.id, '#root')!
    store1.postChannelMessage({
      runId: run1.id,
      channelId: rootChannel.id,
      senderAgentId: 'a0',
      senderLabel: 'a0 (agy)',
      body: 'Framing notes persisted before crash',
    })
    // Simulate missing workspace directory on disk to also exercise root workspace recreation
    const a0WsPath = store1.getAgent('a0')!.workspacePath
    rmSync(a0WsPath, { recursive: true, force: true })
    store1.close()

    // Phase 2: reopen WAL SQLite store in a fresh process/WorkspaceManager and resume
    const wm2 = createWorkspaceManager({ runId: 'rec-a0-wal-1', detection })
    await wm2.init()
    const store2 = SprawlStore.open(dbPath)
    openStores.push(store2)

    const { run: resumedRun } = initializeResumedRunRecord({
      store: store2,
      workspaceManager: wm2,
      config: leadConfig,
      runId: 'rec-a0-wal-1',
    })

    const recoveredA0 = store2.getAgent('a0')
    expect(recoveredA0?.status).toBe('queued')
    expect(recoveredA0?.cliSessionId).toBe('sess-a0-turn1')
    expect(recoveredA0?.turnCount).toBe(1)

    const sem = new ConcurrencySemaphore(3)
    const router = new MessageRouter({ store: store2, runId: resumedRun.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store: store2, runId: resumedRun.id, startedAtMs: 0 })
    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: resumedRun.id,
        store: store2,
        workspaceManager: wm2,
        drivers: new Map<HarnessKind, CliDriver>(),
        config: leadConfig,
        semaphore: sem,
        router,
        watchdog: wd,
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

    const resumedLaunches: Array<{ id: string; resumed: boolean }> = []
    await recoverResumedRunState({
      store: store2,
      workspaceManager: wm2,
      config: leadConfig,
      run: resumedRun,
      router,
      evaluator,
      autoApproveHumanGate: true,
      emit: () => {},
      scheduleLaunch: (id, resumed) => resumedLaunches.push({ id, resumed }),
      scheduleWake: () => {},
    })

    expect(resumedLaunches).toEqual([{ id: 'a0', resumed: true }])
    expect(wm2.getAgentWorkspace('a0')).toBeDefined()
    expect(wd.isUnexpandedLeadCoordinator(store2.getAgent('a0')!)).toBe(true)
    expect(store2.listChannelMessages(resumedRun.id, rootChannel.id)).toHaveLength(1)

    // Phase 3: crash BEFORE a0 was bootstrapped, with unhealthy agy recorded -> resume forwards profileHealth to bootstrapRootCohort
    const wmPre = createWorkspaceManager({ runId: 'rec-a0-preboot', detection })
    await wmPre.init()
    const preDbPath = join(wmPre.directories.runDir, 'state.db')
    const preStore1 = SprawlStore.open(preDbPath)
    const preRun1 = initializeNewRunRecord({
      store: preStore1,
      workspaceManager: wmPre,
      config: leadConfig,
      prompt: 'Crash before a0 created with unhealthy agy',
      runId: 'rec-a0-preboot',
    })
    const preHealth = ProfileHealthTracker.fromStore(preStore1, preRun1.id)
    preHealth.recordProviderFailure('agy', { fatal: true, reason: 'HTTP 403 blocked' })
    preStore1.close()

    const wmPre2 = createWorkspaceManager({ runId: 'rec-a0-preboot', detection })
    await wmPre2.init()
    const preStore2 = SprawlStore.open(preDbPath)
    openStores.push(preStore2)
    const { run: preResumed } = initializeResumedRunRecord({
      store: preStore2,
      workspaceManager: wmPre2,
      config: leadConfig,
      runId: 'rec-a0-preboot',
    })
    const resumedHealth = new ProfileHealthTracker()
    const preRouter = new MessageRouter({
      store: preStore2,
      runId: preResumed.id,
      onWakeAgent: () => {},
    })
    const preWd = new SwarmWatchdog({ store: preStore2, runId: preResumed.id, startedAtMs: 0 })
    const preEvaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: preResumed.id,
        store: preStore2,
        workspaceManager: wmPre2,
        drivers: new Map<HarnessKind, CliDriver>(),
        config: leadConfig,
        semaphore: new ConcurrencySemaphore(2),
        router: preRouter,
        watchdog: preWd,
        profileHealth: resumedHealth,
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
    const preLaunched: Array<{ id: string; resumed: boolean }> = []
    await recoverResumedRunState({
      store: preStore2,
      workspaceManager: wmPre2,
      config: leadConfig,
      run: preResumed,
      router: preRouter,
      evaluator: preEvaluator,
      profileHealth: resumedHealth,
      autoApproveHumanGate: true,
      emit: () => {},
      scheduleLaunch: (id, resumed) => preLaunched.push({ id, resumed }),
      scheduleWake: () => {},
    })
    expect(resumedHealth.isUnhealthy('agy')).toBe(true)
    expect(preLaunched).toEqual([{ id: 'a0', resumed: false }])
    expect(preStore2.getAgent('a0')?.profileName).toBe('pi')
  })

  it('recovers an expanded a0 + a1..aK cohort sharing #root across SQLite WAL crash and sprawl resume', async () => {
    const root = makeTempDir('sprawl-rec-a0-wal-expanded-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'rec-a0-expanded', detection })
    await wm.init()
    const dbPath = join(wm.directories.runDir, 'state.db')

    const leadConfig: ResolvedRunConfig = {
      ...CONFIG,
      branchFactor: 4,
      leadFraming: true,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 4,
    }

    // Phase 1: bootstrap a0, spawn a1 & a2 sharing #root (owned by a0), a0 & a2 sleep, a1 running + posts #findings -> crash
    const store1 = SprawlStore.open(dbPath)
    const run1 = initializeNewRunRecord({
      store: store1,
      workspaceManager: wm,
      config: leadConfig,
      prompt: 'Crash after a0 expanded to a1 and a2 on #root',
      runId: 'rec-a0-expanded',
    })
    await bootstrapRootCohort({
      store: store1,
      workspaceManager: wm,
      config: leadConfig,
      run: run1,
      emit: () => {},
      scheduleLaunch: () => {},
    })
    store1.transitionAgentStatus('a0', 'running')
    store1.updateAgentSession('a0', 'sess-a0')
    store1.recordAgentUsage('a0', { turns: 1 })

    const rootChan = store1.getChannelByName(run1.id, '#root')!
    const findingsChan = store1.getChannelByName(run1.id, '#findings')!
    store1.setChannelOwner(rootChan.id, 'a0')

    const [ws1, ws2] = await wm.createChildWorkspaces('a0', ['a1', 'a2'])
    store1.createAgent({
      id: 'a1',
      runId: run1.id,
      parentId: 'a0',
      depth: 1,
      role: 'worker',
      hypothesis: 'Track one',
      angle: 'First bespoke angle',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: ws1!.path,
      scopedChannelId: rootChan.id,
    })
    store1.updateAgentSession('a1', 'sess-a1')
    store1.createAgent({
      id: 'a2',
      runId: run1.id,
      parentId: 'a0',
      depth: 1,
      role: 'worker',
      hypothesis: 'Track two',
      angle: 'Second bespoke angle',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: ws2!.path,
      scopedChannelId: rootChan.id,
    })
    store1.updateAgentSession('a2', 'sess-a2')
    store1.transitionAgentStatus('a0', 'sleeping')

    // a1 posts a #findings breakthrough unread by sleeping a0 and sleeping a2 before crash
    store1.postChannelMessage({
      runId: run1.id,
      channelId: findingsChan.id,
      senderAgentId: 'a1',
      senderLabel: 'a1 (agy)',
      body: 'Breakthrough invariant discovered by a1 before crash',
    })
    store1.close()

    // Phase 2: reopen SQLite WAL store in fresh WorkspaceManager and recover
    const wm2 = createWorkspaceManager({ runId: 'rec-a0-expanded', detection })
    await wm2.init()
    const store2 = SprawlStore.open(dbPath)
    openStores.push(store2)

    const { run: resumedRun } = initializeResumedRunRecord({
      store: store2,
      workspaceManager: wm2,
      config: leadConfig,
      runId: 'rec-a0-expanded',
    })

    expect(store2.getAgent('a0')?.status).toBe('sleeping')
    expect(store2.getAgent('a1')?.status).toBe('queued')
    expect(store2.getAgent('a1')?.cliSessionId).toBe('sess-a1')
    expect(store2.getAgent('a2')?.status).toBe('sleeping')
    expect(store2.getAgent('a2')?.cliSessionId).toBe('sess-a2')
    expect(store2.getChannel(rootChan.id)?.ownerAgentId).toBe('a0')

    const sem = new ConcurrencySemaphore(4)
    const router = new MessageRouter({ store: store2, runId: resumedRun.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store: store2, runId: resumedRun.id, startedAtMs: 0 })
    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: resumedRun.id,
        store: store2,
        workspaceManager: wm2,
        drivers: new Map<HarnessKind, CliDriver>(),
        config: leadConfig,
        semaphore: sem,
        router,
        watchdog: wd,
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

    const launched: Array<{ id: string; resumed: boolean }> = []
    const woken: Array<{ id: string; reason: string }> = []
    await recoverResumedRunState({
      store: store2,
      workspaceManager: wm2,
      config: leadConfig,
      run: resumedRun,
      router,
      evaluator,
      autoApproveHumanGate: true,
      emit: () => {},
      scheduleLaunch: (id, resumed) => launched.push({ id, resumed }),
      scheduleWake: (id, reason) => woken.push({ id, reason }),
    })

    // All three workspaces reconnected; a1 re-launched as resumed, sleeping a0 & a2 woken for unread #findings
    expect(wm2.getAgentWorkspace('a0')).toBeDefined()
    expect(wm2.getAgentWorkspace('a1')).toBeDefined()
    expect(wm2.getAgentWorkspace('a2')).toBeDefined()
    expect(launched).toEqual([{ id: 'a1', resumed: true }])
    expect(woken.map((w) => w.id).toSorted()).toEqual(['a0', 'a2'])
    expect(woken.every((w) => w.reason === 'resumed_with_unread')).toBe(true)
    expect(wd.isUnexpandedLeadCoordinator(store2.getAgent('a0')!)).toBe(false)
    expect(store2.getAgentChildren('a0').map((c) => c.id)).toEqual(['a1', 'a2'])
    expect(store2.getAgentChildren('a0').every((c) => c.scopedChannelId === rootChan.id)).toBe(true)
  })

  it('skips re-evaluating child_proposal_routed_to_lead and lead_synthesis_deferred proposals across SQLite WAL crash and resume without spurious Human Gates', async () => {
    const root = makeTempDir('sprawl-rec-lead-wal-idempotency-')
    const detection = await detectWorkspace(root)
    const wm1 = createWorkspaceManager({ runId: 'rec-lead-idem', detection })
    await wm1.init()
    const dbPath = join(wm1.directories.runDir, 'state.db')

    const leadConfig: ResolvedRunConfig = {
      ...CONFIG,
      branchFactor: 2,
      leadFraming: true,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 3,
    }

    let phase1CriticCalls = 0

    // Phase 1: Live lead-framing run routes a1 child proposal to a0 and defers early a0 synthesis -> crash
    const store1 = SprawlStore.open(dbPath)
    const run1 = initializeNewRunRecord({
      store: store1,
      workspaceManager: wm1,
      config: leadConfig,
      prompt: 'Synthesize multi-track findings across WAL crash and resume',
      runId: 'rec-lead-idem',
    })
    await bootstrapRootCohort({
      store: store1,
      workspaceManager: wm1,
      config: leadConfig,
      run: run1,
      emit: () => {},
      scheduleLaunch: () => {},
    })
    store1.transitionAgentStatus('a0', 'running')
    store1.transitionAgentStatus('a0', 'sleeping')
    const rootChan = store1.getChannelByName(run1.id, '#root')!
    const findingsChan = store1.getChannelByName(run1.id, '#findings')!
    store1.setChannelOwner(rootChan.id, 'a0')

    const [ws1, ws2] = await wm1.createChildWorkspaces('a0', ['a1', 'a2'])
    store1.createAgent({
      id: 'a1',
      runId: run1.id,
      parentId: 'a0',
      depth: 1,
      role: 'worker',
      hypothesis: 'Track 1 empirical metrics',
      angle: 'Empirical',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: ws1!.path,
      scopedChannelId: rootChan.id,
    })
    store1.createAgent({
      id: 'a2',
      runId: run1.id,
      parentId: 'a0',
      depth: 1,
      role: 'worker',
      hypothesis: 'Track 2 failure modes',
      angle: 'Adversarial',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: ws2!.path,
      scopedChannelId: rootChan.id,
    })

    const sem1 = new ConcurrencySemaphore(3)
    const router1 = new MessageRouter({ store: store1, runId: run1.id, onWakeAgent: () => {} })
    const wd1 = new SwarmWatchdog({ store: store1, runId: run1.id, startedAtMs: 0 })
    const eval1 = new ProposalEvaluator({
      runId: run1.id,
      store: store1,
      workspaceManager: wm1,
      drivers: new Map<HarnessKind, CliDriver>([
        ['agy', makeCountingCriticDriver('agy', () => (phase1CriticCalls += 1))],
        ['pi', makeCountingCriticDriver('pi', () => (phase1CriticCalls += 1))],
      ]),
      config: leadConfig,
      semaphore: sem1,
      router: router1,
      watchdog: wd1,
      signal: new AbortController().signal,
      autoApproveHumanGate: false,
      callbacks: {
        emit: () => {},
        isRunActive: () => true,
        onScheduleWake: () => {},
        onRequestQuiescenceCheck: () => {},
        onImmediateWinner: async () => {},
      },
    })

    const childProp = store1.createProposal({
      id: 'prop-child-routed',
      runId: run1.id,
      agentId: 'a1',
      summary: 'Sub-slice 1 empirical findings',
    })
    eval1.triggerEvaluation(childProp)
    await eval1.waitForAll()

    const deferredLeadProp = store1.createProposal({
      id: 'prop-lead-deferred',
      runId: run1.id,
      agentId: 'a0',
      summary: 'Premature synthesis before track 2 reported.',
    })
    eval1.triggerEvaluation(deferredLeadProp)
    await eval1.waitForAll()

    expect(phase1CriticCalls).toBe(0)
    expect(eval1.getPendingHumanGate()).toBeNull()
    expect(store1.listEvents(run1.id, { kind: 'child_proposal_routed_to_lead' })).toHaveLength(1)
    expect(store1.listEvents(run1.id, { kind: 'lead_synthesis_deferred' })).toHaveLength(1)
    expect(store1.listChannelMessages(run1.id, findingsChan.id)).toHaveLength(1)
    // Both proposals remain criticVerdict === null in SQLite when process crashes
    expect(store1.getProposal(childProp.id)?.criticVerdict).toBeNull()
    expect(store1.getProposal(deferredLeadProp.id)?.criticVerdict).toBeNull()
    store1.close()

    // Phase 2: Reopen WAL database in fresh process and run full resume recovery
    const wm2 = createWorkspaceManager({ runId: 'rec-lead-idem', detection })
    await wm2.init()
    const store2 = SprawlStore.open(dbPath)
    openStores.push(store2)

    const { run: resumedRun } = initializeResumedRunRecord({
      store: store2,
      workspaceManager: wm2,
      config: leadConfig,
      runId: 'rec-lead-idem',
    })

    let phase2CriticCalls = 0
    const sem2 = new ConcurrencySemaphore(3)
    const router2 = new MessageRouter({
      store: store2,
      runId: resumedRun.id,
      onWakeAgent: () => {},
    })
    const wd2 = new SwarmWatchdog({ store: store2, runId: resumedRun.id, startedAtMs: 0 })
    const eval2 = trackEvaluator(
      new ProposalEvaluator({
        runId: resumedRun.id,
        store: store2,
        workspaceManager: wm2,
        drivers: new Map<HarnessKind, CliDriver>([
          ['agy', makeCountingCriticDriver('agy', () => (phase2CriticCalls += 1))],
          ['pi', makeCountingCriticDriver('pi', () => (phase2CriticCalls += 1))],
        ]),
        config: leadConfig,
        semaphore: sem2,
        router: router2,
        watchdog: wd2,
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

    await recoverResumedRunState({
      store: store2,
      workspaceManager: wm2,
      config: leadConfig,
      run: resumedRun,
      router: router2,
      evaluator: eval2,
      autoApproveHumanGate: false,
      emit: () => {},
      scheduleLaunch: () => {},
      scheduleWake: () => {},
    })
    await eval2.waitForAll()

    // Persisted routed/deferred proposals are marked evaluated and NOT re-evaluated or gated on resume
    expect(eval2.hasEvaluated(childProp.id)).toBe(true)
    expect(eval2.hasEvaluated(deferredLeadProp.id)).toBe(true)
    expect(phase2CriticCalls).toBe(0)
    expect(eval2.getPendingHumanGate()).toBeNull()
    expect(store2.getRun(resumedRun.id)?.status).toBe('running')
    expect(
      store2.listEvents(resumedRun.id, { kind: 'child_proposal_routed_to_lead' }),
    ).toHaveLength(1)
    expect(store2.listEvents(resumedRun.id, { kind: 'lead_synthesis_deferred' })).toHaveLength(1)
    expect(store2.listChannelMessages(resumedRun.id, findingsChan.id)).toHaveLength(1)

    // Subsequent valid final synthesis from a0 after a2 settles DOES evaluate and open the Human Gate cleanly
    store2.transitionAgentStatus('a2', 'running')
    store2.transitionAgentStatus('a2', 'completed')
    const finalLeadProp = store2.createProposal({
      id: 'prop-lead-final-after-resume',
      runId: resumedRun.id,
      agentId: 'a0',
      summary: 'Final complete synthesis integrating tracks a1 and a2 after resume.',
    })
    eval2.triggerEvaluation(finalLeadProp)
    await eval2.waitForAll()

    expect(phase2CriticCalls).toBe(1)
    expect(eval2.getPendingHumanGate()?.proposal.id).toBe(finalLeadProp.id)
    expect(eval2.getPendingHumanGate()?.agent.id).toBe('a0')
  })

  it('reconciles out-of-process branch_completed events for parent completion, all_children_completed parent wake, and in-turn sprawl-ctl self-completion', async () => {
    const root = makeTempDir('sprawl-rec-branch-completed-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'rec-branch-done', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'rec-branch-done',
      prompt: 'Reconcile sprawl-ctl branch_completed events',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 3,
      config: { leadFraming: true },
    })

    const wsA0 = await wm.createRootWorkspace('a0')
    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Root lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const [wsA1, wsA2] = await wm.createChildWorkspaces('a0', ['a1', 'a2'])
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Track 1',
      angle: 'Angle 1',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: wsA1!.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Track 2',
      angle: 'Angle 2',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: wsA2!.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const wsA11 = await wm.createChildWorkspace('a1', 'a1.1')
    store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: 'a1',
      depth: 2,
      hypothesis: 'Sub-track 1.1',
      angle: 'Sub-angle',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsA11.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const sem = new ConcurrencySemaphore(3)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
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

    const handledEventIds = new Set<number>()
    const notifiedParents = new Set<string>()
    const stoppedCalls: Array<{ readonly ids: readonly string[]; readonly reason: string }> = []
    const completedSelfCalls: Array<{ readonly agentId: string; readonly reason: string }> = []
    const wokenParents: Array<{ readonly agentId: string; readonly reason: string }> = []
    const emitted: Array<{ readonly type: string; readonly detail: unknown }> = []
    let quiescenceChecks = 0

    // 1. Out-of-process sprawl-ctl self-completion by in-turn a1 (with sleeping descendant a1.1):
    //    - stops non-self descendant a1.1 immediately
    //    - skips immediate stopCompleted for in-turn self-caller a1 and calls onCompletedSelfAgent
    //    - does NOT wake a0 yet because sibling a2 is still non-terminal
    router.markTurnStarted('a1')
    store.completeAgentSubtree('a1')
    store.appendEvent({
      runId: run.id,
      agentId: 'a1',
      kind: 'branch_completed',
      payload: {
        callerAgentId: 'a1',
        parentAgentId: 'a0',
        targetAgentId: 'a1',
        completedAgentIds: ['a1', 'a1.1'],
        previousStatuses: { a1: 'running', 'a1.1': 'sleeping' },
        summary: 'Track 1 and sub-track complete',
      },
    })

    let lastId = await reconcileStoreEvents({
      runId: run.id,
      store,
      workspaceManager: wm,
      router,
      watchdog: wd,
      evaluator,
      handledEventIds,
      lastProcessedEventId: 0,
      emit: (ev) => emitted.push({ type: ev.type, detail: ev }),
      onRequestQuiescenceCheck: () => {
        quiescenceChecks += 1
      },
      scheduleLaunch: () => {},
      scheduleWake: (agentId, reason) => wokenParents.push({ agentId, reason }),
      notifiedAllChildrenDoneParents: notifiedParents,
      terminatePruned: async () => {},
      stopCompleted: async (ids, reason) => {
        stoppedCalls.push({ ids, reason })
      },
      onCompletedSelfAgent: (agentId, reason) => {
        completedSelfCalls.push({ agentId, reason })
      },
    })

    expect(stoppedCalls).toEqual([{ ids: ['a1.1'], reason: 'Track 1 and sub-track complete' }])
    expect(completedSelfCalls).toEqual([
      { agentId: 'a1', reason: 'Track 1 and sub-track complete' },
    ])
    expect(wokenParents).toEqual([])
    expect(emitted.filter((e) => e.type === 'agent_status_changed')).toHaveLength(2)
    expect(emitted.filter((e) => e.type === 'branch_completed')).toHaveLength(1)
    expect(quiescenceChecks).toBe(1)

    // 2. Out-of-process self-completion by sleeping/not-in-turn a2 (all children now terminal):
    //    - stops a2 immediately (not in-turn)
    //    - wakes sleeping parent a0 with all_children_completed and enqueues direct prompt
    store.completeAgentSubtree('a2')
    store.appendEvent({
      runId: run.id,
      agentId: 'a2',
      kind: 'branch_completed',
      payload: {
        callerAgentId: 'a2',
        parentAgentId: 'a0',
        targetAgentId: 'a2',
        completedAgentIds: ['a2'],
        previousStatuses: { a2: 'sleeping' },
        summary: 'Track 2 complete',
      },
    })

    lastId = await reconcileStoreEvents({
      runId: run.id,
      store,
      workspaceManager: wm,
      router,
      watchdog: wd,
      evaluator,
      handledEventIds,
      lastProcessedEventId: lastId,
      emit: (ev) => emitted.push({ type: ev.type, detail: ev }),
      onRequestQuiescenceCheck: () => {
        quiescenceChecks += 1
      },
      scheduleLaunch: () => {},
      scheduleWake: (agentId, reason) => wokenParents.push({ agentId, reason }),
      notifiedAllChildrenDoneParents: notifiedParents,
      terminatePruned: async () => {},
      stopCompleted: async (ids, reason) => {
        stoppedCalls.push({ ids, reason })
      },
      onCompletedSelfAgent: (agentId, reason) => {
        completedSelfCalls.push({ agentId, reason })
      },
    })

    expect(stoppedCalls).toEqual([
      { ids: ['a1.1'], reason: 'Track 1 and sub-track complete' },
      { ids: ['a2'], reason: 'Track 2 complete' },
    ])
    expect(completedSelfCalls).toHaveLength(1)
    expect(wokenParents).toEqual([{ agentId: 'a0', reason: 'all_children_completed' }])
    expect(notifiedParents.has('a0')).toBe(true)
    expect(router.hasPendingDirectPrompts('a0')).toBe(true)
    expect(quiescenceChecks).toBe(2)

    // 3. Parent-initiated sprawl-ctl complete-branch for a3 calls stopCompleted without self-waking parent
    const wsA3 = await wm.createChildWorkspace('a0', 'a3')
    store.createAgent({
      id: 'a3',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Track 3',
      angle: 'Angle 3',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: wsA3.path,
      scopedChannelId: channels.rootScoped.id,
    })
    notifiedParents.delete('a0')
    store.completeAgentSubtree('a3')
    store.appendEvent({
      runId: run.id,
      agentId: 'a0',
      kind: 'branch_completed',
      payload: {
        callerAgentId: 'a0',
        parentAgentId: 'a0',
        targetAgentId: 'a3',
        completedAgentIds: ['a3'],
        previousStatuses: { a3: 'sleeping' },
        summary: 'Parent retired track 3',
      },
    })

    await reconcileStoreEvents({
      runId: run.id,
      store,
      workspaceManager: wm,
      router,
      watchdog: wd,
      evaluator,
      handledEventIds,
      lastProcessedEventId: lastId,
      emit: (ev) => emitted.push({ type: ev.type, detail: ev }),
      onRequestQuiescenceCheck: () => {
        quiescenceChecks += 1
      },
      scheduleLaunch: () => {},
      scheduleWake: (agentId, reason) => wokenParents.push({ agentId, reason }),
      notifiedAllChildrenDoneParents: notifiedParents,
      terminatePruned: async () => {},
      stopCompleted: async (ids, reason) => {
        stoppedCalls.push({ ids, reason })
      },
      onCompletedSelfAgent: (agentId, reason) => {
        completedSelfCalls.push({ agentId, reason })
      },
    })

    expect(stoppedCalls[2]).toEqual({ ids: ['a3'], reason: 'Parent retired track 3' })
    expect(wokenParents).toHaveLength(1)
    expect(quiescenceChecks).toBe(3)
  })

  it('createSingleFlightCoalescer serializes overlapping calls, coalesces trailing reruns, and skips onCompletedCleanly on error', async () => {
    let active = true
    let passCount = 0
    let completedCallbacks = 0
    let observedInFlightDuringPass = false
    let resolveFirstPassStarted!: () => void
    const firstPassStarted = new Promise<void>((resolve) => {
      resolveFirstPassStarted = resolve
    })
    let releaseFirstPass!: () => void
    const firstPassBlocked = new Promise<void>((resolve) => {
      releaseFirstPass = resolve
    })

    const coalescer = createSingleFlightCoalescer({
      canRun: () => active,
      runPass: async () => {
        passCount += 1
        observedInFlightDuringPass = coalescer.isInFlight
        if (passCount === 1) {
          resolveFirstPassStarted()
          await firstPassBlocked
        } else if (passCount === 3) {
          throw new Error('transient reconcile error')
        }
      },
      onCompletedCleanly: () => {
        completedCallbacks += 1
      },
    })

    expect(coalescer.isInFlight).toBe(false)
    const p1 = coalescer.run()
    expect(coalescer.isInFlight).toBe(true)

    // Synchronous caller before pass 1 starts shares the same in-flight promise.
    expect(coalescer.run()).toBe(p1)

    // Wait until pass 1 is actively executing, then issue multiple overlapping callers;
    // they must share the same promise and coalesce into exactly one trailing rerun.
    await firstPassStarted
    const p2 = coalescer.run()
    const p3 = coalescer.run()
    expect(p2).toBe(p1)
    expect(p3).toBe(p1)

    const idleWait = coalescer.waitForIdle()
    releaseFirstPass()
    await Promise.all([p1, idleWait])

    expect(observedInFlightDuringPass).toBe(true)
    expect(passCount).toBe(2)
    expect(completedCallbacks).toBe(1)
    expect(coalescer.isInFlight).toBe(false)

    // Failed pass must clear inFlight, skip onCompletedCleanly, and allow subsequent recovery.
    await expect(coalescer.run()).rejects.toThrow('transient reconcile error')
    expect(coalescer.isInFlight).toBe(false)
    expect(completedCallbacks).toBe(1)

    await coalescer.run()
    expect(passCount).toBe(4)
    expect(completedCallbacks).toBe(2)

    // Inactive coalescer short-circuits cleanly; reset clears idle state safely.
    active = false
    await coalescer.run()
    coalescer.reset()
    expect(passCount).toBe(4)
    expect(coalescer.isInFlight).toBe(false)
  })

  it('preserves activeFollowUp across WAL crash resume into Adversarial Critic evaluation and dedupes proposal notices', async () => {
    const root = makeTempDir('sprawl-rec-followup-wal-')
    const detection = await detectWorkspace(root)

    // --- Scenario 1: Crash after follow-up proposal submission & Critic start, then WAL resume ---
    const wm1 = createWorkspaceManager({ runId: 'rec-followup-wal-1', detection })
    await wm1.init()
    const dbPath1 = join(wm1.directories.runDir, 'state.db')
    const store1 = SprawlStore.open(dbPath1)
    openStores.push(store1)

    const { run: run1, channels: ch1 } = store1.createRun({
      id: 'rec-followup-wal-1',
      prompt: 'Redesign all 22 3D models with watertight meshes',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
      status: 'failed',
      config: { ...CONFIG, leadFraming: true },
    })
    const wsLead1 = await wm1.createRootWorkspace('a0')
    store1.createAgent({
      id: 'a0',
      runId: run1.id,
      depth: 0,
      hypothesis: 'Root lead',
      angle: 'Coord',
      profileName: 'agy',
      harness: 'agy',
      status: 'failed',
      workspacePath: wsLead1.path,
      scopedChannelId: ch1.rootScoped.id,
    })

    const init1 = initializeFollowUpRunRecord({
      store: store1,
      workspaceManager: wm1,
      config: { ...CONFIG, leadFraming: true },
      runId: run1.id,
      message: 'why fail?',
    })

    const router1 = new MessageRouter({ store: store1, runId: run1.id, onWakeAgent: () => {} })
    const wd1 = new SwarmWatchdog({ store: store1, runId: run1.id, startedAtMs: 0 })
    const eval1 = trackEvaluator(
      new ProposalEvaluator({
        runId: run1.id,
        store: store1,
        workspaceManager: wm1,
        drivers: new Map<HarnessKind, CliDriver>(),
        config: { ...CONFIG, leadFraming: true },
        semaphore: new ConcurrencySemaphore(2),
        router: router1,
        watchdog: wd1,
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

    await activateFollowUpLeadAndDeliver({
      store: store1,
      workspaceManager: wm1,
      config: { ...CONFIG, leadFraming: true },
      initialized: init1,
      router: router1,
      watchdog: wd1,
      evaluator: eval1,
      notifiedAllChildrenDoneParents: new Set<string>(),
      emit: () => {},
      scheduleFollowUpLaunch: () => {},
    })

    // Simulate a0 submitting a follow-up answer proposal, posting proposal_submitted notice,
    // and spawning a Critic that crashes mid-evaluation before writing a verdict.
    store1.transitionAgentStatus('a0', 'sleeping', { force: true })
    const followUpProp = store1.createProposal({
      id: 'prop-followup-why',
      runId: run1.id,
      agentId: 'a0',
      summary: 'The prior run failed because a0 hit depth-0 turn_budget_exceeded after Cohort 2.',
    })
    store1.postChannelMessage({
      runId: run1.id,
      channelId: ch1.rootScoped.id,
      senderAgentId: null,
      senderLabel: 'a0 (agy)',
      body: 'Submitted proposal prop-followup-why for Adversarial Critic review.',
      metadata: {
        kind: 'proposal_submitted',
        nonWake: true,
        proposalId: followUpProp.id,
        agentId: 'a0',
      },
    })
    const orphanedCritic = store1.createAgent({
      id: 'critic-orphaned',
      runId: run1.id,
      depth: 0,
      role: 'critic',
      hypothesis: 'Audit follow-up',
      angle: 'Refute',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: wsLead1.path,
    })
    store1.recordProposalCriticVerdict(followUpProp.id, {
      criticAgentId: orphanedCritic.id,
      verdict: 'pending',
    })

    // Close WAL store to simulate full process crash before `sprawl resume`
    store1.close()

    const wm1Resumed = createWorkspaceManager({ runId: 'rec-followup-wal-1', detection })
    await wm1Resumed.init()
    const store1Resumed = SprawlStore.open(dbPath1)
    openStores.push(store1Resumed)

    const freshConfig: ResolvedRunConfig = { ...CONFIG, leadFraming: true, headless: true }
    const { run: resumedRun1 } = initializeResumedRunRecord({
      store: store1Resumed,
      workspaceManager: wm1Resumed,
      config: freshConfig,
      runId: run1.id,
    })

    // initializeResumedRunRecord preserved activeFollowUp in run.config and cancelled orphaned critic
    expect(resumedRun1.config['activeFollowUp']).toMatchObject({
      message: 'why fail?',
      previousStatus: 'failed',
      previousWinnerProposalId: null,
    })
    expect(store1Resumed.getAgent(orphanedCritic.id)?.status).toBe('cancelled')

    const capturedCritic1: Array<{
      readonly systemPrompt: string
      readonly initialPrompt: string
    }> = []
    const winners1: string[] = []
    const router1Resumed = new MessageRouter({
      store: store1Resumed,
      runId: run1.id,
      onWakeAgent: () => {},
    })
    const wd1Resumed = new SwarmWatchdog({ store: store1Resumed, runId: run1.id, startedAtMs: 0 })
    // Deliberately do NOT call setActiveFollowUp() — resume must hydrate from WAL store/run.config
    const eval1Resumed = trackEvaluator(
      new ProposalEvaluator({
        runId: run1.id,
        store: store1Resumed,
        workspaceManager: wm1Resumed,
        drivers: new Map<HarnessKind, CliDriver>([
          ['agy', makeCapturingCriticDriver('agy', capturedCritic1)],
          ['pi', makeCapturingCriticDriver('pi', capturedCritic1)],
        ]),
        config: freshConfig,
        semaphore: new ConcurrencySemaphore(2),
        router: router1Resumed,
        watchdog: wd1Resumed,
        signal: new AbortController().signal,
        autoApproveHumanGate: true,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async (params) => {
            winners1.push(params.proposalId)
          },
        },
      }),
    )

    await recoverResumedRunState({
      store: store1Resumed,
      workspaceManager: wm1Resumed,
      config: freshConfig,
      run: resumedRun1,
      router: router1Resumed,
      evaluator: eval1Resumed,
      autoApproveHumanGate: true,
      emit: () => {},
      scheduleLaunch: () => {},
      scheduleWake: () => {},
    })
    await eval1Resumed.waitForAll()

    expect(capturedCritic1).toHaveLength(1)
    expect(capturedCritic1[0]?.systemPrompt).toContain('user follow-up turn')
    expect(capturedCritic1[0]?.initialPrompt).toContain(
      '## Active Follow-Up Request (Primary Objective)',
    )
    expect(capturedCritic1[0]?.initialPrompt).toContain('why fail?')
    expect(capturedCritic1[0]?.initialPrompt).toContain(
      '## Background Context: Original Run Prompt',
    )
    expect(capturedCritic1[0]?.initialPrompt).toContain('Redesign all 22 3D models')
    expect(capturedCritic1[0]?.initialPrompt).toContain('Prior Run Status: failed')
    expect(winners1).toEqual([followUpProp.id])

    // Proposal submission notice must be deduped across restart (1, not 2) while critic_approved is posted once
    const rootMsgs1 = store1Resumed.listChannelMessages(run1.id, ch1.rootScoped.id)
    const submittedNotices = rootMsgs1.filter(
      (msg) =>
        msg.metadata?.['kind'] === 'proposal_submitted' &&
        msg.metadata?.['proposalId'] === followUpProp.id,
    )
    const approvedNotices = rootMsgs1.filter(
      (msg) =>
        msg.metadata?.['kind'] === 'critic_approved' &&
        msg.metadata?.['proposalId'] === followUpProp.id,
    )
    expect(submittedNotices).toHaveLength(1)
    expect(approvedNotices).toHaveLength(1)
    expect(approvedNotices[0]?.metadata?.['nonWake']).toBe(true)

    // --- Scenario 2: Crash window between Wave 2 initializeFollowUpRunRecord and activateFollowUpLeadAndDeliver ---
    const wm2 = createWorkspaceManager({ runId: 'rec-followup-wal-2', detection })
    await wm2.init()
    const dbPath2 = join(wm2.directories.runDir, 'state.db')
    const store2 = SprawlStore.open(dbPath2)
    openStores.push(store2)

    const { run: run2, channels: ch2 } = store2.createRun({
      id: 'rec-followup-wal-2',
      prompt: 'Build entire widget catalog',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
      status: 'failed',
      config: { ...CONFIG, leadFraming: true },
    })
    const wsLead2 = await wm2.createRootWorkspace('a0')
    store2.createAgent({
      id: 'a0',
      runId: run2.id,
      depth: 0,
      hypothesis: 'Root lead',
      angle: 'Coord',
      profileName: 'agy',
      harness: 'agy',
      status: 'failed',
      workspacePath: wsLead2.path,
      scopedChannelId: ch2.rootScoped.id,
    })
    const wave1Winner = store2.createProposal({
      id: 'prop-wave1-winner',
      runId: run2.id,
      agentId: 'a0',
      summary: 'Wave 1 completed widgets 1-10.',
    })
    const wave1Critic = store2.createAgent({
      id: 'critic-w1',
      runId: run2.id,
      depth: 0,
      role: 'critic',
      hypothesis: 'Audit wave 1',
      angle: 'Refute',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: wsLead2.path,
    })
    store2.recordProposalCriticVerdict(wave1Winner.id, {
      criticAgentId: wave1Critic.id,
      verdict: 'approved',
    })
    store2.recordProposalHumanDecision(wave1Winner.id, 'accepted')
    store2.appendEvent({
      runId: run2.id,
      agentId: 'a0',
      kind: 'follow_up_started',
      payload: {
        message: 'polish widget 1',
        previousStatus: 'completed',
        previousWinnerProposalId: wave1Winner.id,
        previousWinnerSummary: wave1Winner.summary,
      },
    })

    // Wave 2 initializes (writes run.config.activeFollowUp with afterEventId) and crashes BEFORE
    // activateFollowUpLeadAndDeliver appends Wave 2's follow_up_started event.
    initializeFollowUpRunRecord({
      store: store2,
      workspaceManager: wm2,
      config: { ...CONFIG, leadFraming: true },
      runId: run2.id,
      message: 'why did wave 2 fail?',
    })
    const wave2Prop = store2.createProposal({
      id: 'prop-wave2-answer',
      runId: run2.id,
      agentId: 'a0',
      summary: 'Wave 2 failed due to missing fixture.',
    })
    store2.close()

    const wm2Resumed = createWorkspaceManager({ runId: 'rec-followup-wal-2', detection })
    await wm2Resumed.init()
    const store2Resumed = SprawlStore.open(dbPath2)
    openStores.push(store2Resumed)

    const { run: resumedRun2 } = initializeResumedRunRecord({
      store: store2Resumed,
      workspaceManager: wm2Resumed,
      config: freshConfig,
      runId: run2.id,
    })

    const capturedCritic2: Array<{
      readonly systemPrompt: string
      readonly initialPrompt: string
    }> = []
    const eval2Resumed = trackEvaluator(
      new ProposalEvaluator({
        runId: run2.id,
        store: store2Resumed,
        workspaceManager: wm2Resumed,
        drivers: new Map<HarnessKind, CliDriver>([
          ['agy', makeCapturingCriticDriver('agy', capturedCritic2)],
          ['pi', makeCapturingCriticDriver('pi', capturedCritic2)],
        ]),
        config: freshConfig,
        semaphore: new ConcurrencySemaphore(2),
        router: new MessageRouter({ store: store2Resumed, runId: run2.id, onWakeAgent: () => {} }),
        watchdog: new SwarmWatchdog({ store: store2Resumed, runId: run2.id, startedAtMs: 0 }),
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
    await recoverResumedRunState({
      store: store2Resumed,
      workspaceManager: wm2Resumed,
      config: freshConfig,
      run: resumedRun2,
      router: new MessageRouter({ store: store2Resumed, runId: run2.id, onWakeAgent: () => {} }),
      evaluator: eval2Resumed,
      autoApproveHumanGate: true,
      emit: () => {},
      scheduleLaunch: () => {},
      scheduleWake: () => {},
    })
    await eval2Resumed.waitForAll()

    expect(capturedCritic2).toHaveLength(1)
    expect(capturedCritic2[0]?.initialPrompt).toContain('why did wave 2 fail?')
    expect(capturedCritic2[0]?.initialPrompt).toContain('Prior Run Status: failed')
    expect(capturedCritic2[0]?.initialPrompt).not.toContain('polish widget 1')
    expect(capturedCritic2[0]?.initialPrompt).not.toContain(wave1Winner.id)
    expect(capturedCritic2[0]?.initialPrompt).not.toContain('Wave 1 completed widgets 1-10.')
    expect(store2Resumed.getProposal(wave2Prop.id)?.criticVerdict).toBe('approved')
  })
})
