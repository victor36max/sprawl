import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CliDriver, HarnessKind } from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import { ProposalEvaluator } from '@/orchestrator/evaluator'
import { ProfileHealthTracker } from '@/orchestrator/profile-health'
import {
  bootstrapRootCohort,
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

const CONFIG: ResolvedRunConfig = {
  branchFactor: 2,
  leadFraming: false,
  maxDepth: 2,
  maxAgents: 10,
  maxConcurrent: 2,
  verifyMode: 'pass-fail',
  direction: 'max',
  workspaceMode: 'auto',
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
})
