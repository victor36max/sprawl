import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedRunConfig } from '@/config/loader'
import { steerRun } from '@/orchestrator/controls'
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
import { LeadSoloGrindTracker } from '@/orchestrator/solo-grind'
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
  maxDepth: 2,
  maxAgents: 10,
  maxConcurrent: 2,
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
  it('initializes new runs, resets orphaned running agents on resume, normalizes legacy paused_human rows, reconnects workspaces, and reconciles out-of-process sprawl-ctl events', async () => {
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
    expect(launched).toEqual(['a0'])

    // Simulate crash while a0 was running, a1 was sleeping, and a legacy paused_human status existed
    store.transitionAgentStatus('a0', 'running')
    store.updateAgentSession('a0', 'sess-a0')
    const rootChan = store.getChannelByName(run.id, '#root')!
    const wsA1 = await wm.createChildWorkspace('a0', 'a1')
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Child slice',
      angle: 'Caching',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: wsA1.path,
      scopedChannelId: rootChan.id,
    })
    // Legacy already-steered proposal must be skipped on resume
    const legacySteered = store.createProposal({
      runId: run.id,
      agentId: 'a0',
      summary: 'Old steered draft',
    })
    store.recordProposalHumanDecision(legacySteered.id, 'steered')
    store.updateRunStatus(run.id, 'paused_human')

    // Resume on a fresh WorkspaceManager (simulating a brand-new process)
    const wm2 = createWorkspaceManager({ runId: 'rec-1', detection })
    await wm2.init()

    const { run: resumedRun, lastProcessedEventId } = initializeResumedRunRecord({
      store,
      workspaceManager: wm2,
      runId: 'rec-1',
    })
    expect(store.getAgent('a0')?.status).toBe('queued')
    expect(store.getAgent('a0')?.cliSessionId).toBe('sess-a0')

    const woken: string[] = []
    const winners: string[] = []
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
        router,
        watchdog: wd,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: (id) => woken.push(id),
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async (params) => {
            winners.push(params.proposalId)
          },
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
      emit: () => {},
      scheduleLaunch: (id) => resumedLaunches.push(id),
      scheduleWake: (id) => woken.push(id),
    })
    await evaluator.waitForAll()

    // Legacy paused_human normalized back to running, steered proposal skipped, a0 re-launched
    expect(store.getRun(run.id)?.status).toBe('running')
    expect(evaluator.hasEvaluated(legacySteered.id)).toBe(true)
    expect(winners).toEqual([])
    expect(resumedLaunches).toEqual(['a0'])
    expect(wm2.getAgentWorkspace('a0')?.path).toBeTruthy()
    expect(wm2.getAgentWorkspace('a1')?.path).toBeTruthy()

    // Out-of-process sprawl-ctl event reconciliation picks up external child spawns & messages
    const childChannel = store.createScopedChannelForParent(run.id, 'a1')
    const extChild = store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: 'a1',
      depth: 2,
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
      senderAgentId: 'a0',
      senderLabel: 'a0',
      body: 'External sprawl-ctl finding for @a1',
      metadata: { mentions: ['a1'], wakeTargets: ['a1'] },
    })
    store.appendEvent({
      runId: run.id,
      agentId: 'a0',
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
    expect(woken).toContain('a1')
  })

  it('rejects resuming terminal runs, cancels legacy orphaned critic rows, accepts pending proposals on resume from legacy paused_human, and handles sprawl-ctl reconciliation errors', async () => {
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

    // Legacy paused_human run with orphaned running critic + pending approved proposal
    const wm2 = createWorkspaceManager({ runId: 'rec-legacy-paused', detection })
    await wm2.init()
    const { run: legacyRun, channels } = store.createRun({
      id: 'rec-legacy-paused',
      prompt: 'Resume legacy paused_human run',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const ws0 = await wm2.createRootWorkspace('a0')
    store.createAgent({
      id: 'a0',
      runId: legacyRun.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: ws0.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const orphanedCritic = store.createAgent({
      id: 'critic-orphan',
      runId: legacyRun.id,
      depth: 0,
      role: 'critic',
      hypothesis: 'Audit',
      angle: 'Refute',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: ws0.path,
    })
    const rejectedLegacy = store.createProposal({
      runId: legacyRun.id,
      agentId: 'a0',
      summary: 'Old rejected proposal',
    })
    store.recordProposalCriticVerdict(rejectedLegacy.id, {
      criticAgentId: orphanedCritic.id,
      verdict: 'rejected',
    })
    const pendingLegacy = store.createProposal({
      runId: legacyRun.id,
      agentId: 'a0',
      summary: 'Pending proposal before crash',
    })
    store.recordProposalCriticVerdict(pendingLegacy.id, {
      criticAgentId: orphanedCritic.id,
      verdict: 'approved',
    })
    store.recordProposalHumanDecision(pendingLegacy.id, 'pending')
    store.updateRunStatus(legacyRun.id, 'paused_human')

    const { run: resumedLegacy, lastProcessedEventId } = initializeResumedRunRecord({
      store,
      workspaceManager: wm2,
      runId: legacyRun.id,
    })
    // Orphaned running critic is marked terminal ('cancelled')
    expect(store.getAgent(orphanedCritic.id)?.status).toBe('cancelled')

    const winners: string[] = []
    const router = new MessageRouter({ store, runId: legacyRun.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: legacyRun.id, startedAtMs: 0 })
    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: legacyRun.id,
        store,
        router,
        watchdog: wd,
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
      run: resumedLegacy,
      router,
      evaluator,
      emit: () => {},
      scheduleLaunch: () => {},
      scheduleWake: () => {},
    })
    await evaluator.waitForAll()

    // Rejected legacy proposal was skipped; pending legacy proposal was accepted directly!
    expect(evaluator.hasEvaluated(rejectedLegacy.id)).toBe(true)
    expect(winners).toEqual([pendingLegacy.id])
    expect(store.getProposal(pendingLegacy.id)?.humanDecision).toBe('accepted')
    expect(store.getRun(legacyRun.id)?.status).toBe('running')

    // Out-of-process sprawl-ctl children_spawned with missing parent workspace fails child instead of launching
    const badParent = store.createAgent({
      id: 'missing-parent',
      runId: legacyRun.id,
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
      runId: legacyRun.id,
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
      runId: legacyRun.id,
      agentId: badParent.id,
      kind: 'children_spawned',
      payload: { parentId: badParent.id, childIds: [badChild.id] },
    })

    // Out-of-process solution_proposed from depth-1 child routes to #findings and wakes a0
    const goodChild = store.createAgent({
      id: 'a1',
      runId: legacyRun.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Good child',
      angle: 'CLI fallback',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: ws0.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const extProposal = store.createProposal({
      runId: legacyRun.id,
      agentId: goodChild.id,
      summary: 'CLI fallback child deliverable',
    })
    store.appendEvent({
      runId: legacyRun.id,
      agentId: goodChild.id,
      kind: 'solution_proposed',
      payload: { proposalId: extProposal.id },
    })

    const launched: string[] = []
    const failedAgents: string[] = []
    const emittedTypes: string[] = []
    await reconcileStoreEvents({
      runId: legacyRun.id,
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
    // Out-of-process solution_proposed emitted proposal_created and routed deliverable to a0
    expect(emittedTypes).toContain('proposal_created')
    expect(router.hasPendingDirectPrompts('a0')).toBe(true)
  })

  it('finalizes already-committed winner_proposal_id directly on resume without relaunching workers', async () => {
    const root = makeTempDir('sprawl-rec-winner-')
    const detection = await detectWorkspace(root)

    const wm1 = createWorkspaceManager({ runId: 'rec-win-direct', detection })
    await wm1.init()
    const store1 = SprawlStore.open(join(wm1.directories.runDir, 'state.db'))
    openStores.push(store1)

    const { run: winRun, channels: winChannels } = store1.createRun({
      id: 'rec-win-direct',
      prompt: 'Crash right after winner_proposal_id commit',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    const wsA0 = await wm1.createRootWorkspace('a0')
    store1.createAgent({
      id: 'a0',
      runId: winRun.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsA0.path,
      scopedChannelId: winChannels.rootScoped.id,
    })
    const committedWinner = store1.createProposal({
      runId: winRun.id,
      agentId: 'a0',
      summary: 'Already committed winning proposal',
    })
    store1.recordProposalHumanDecision(committedWinner.id, 'accepted')
    store1.setRunWinnerProposal(winRun.id, committedWinner.id)

    const winners: Array<{ proposalId: string; outcome: string }> = []
    const launches: string[] = []
    const router = new MessageRouter({ store: store1, runId: winRun.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store: store1, runId: winRun.id, startedAtMs: 0 })
    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: winRun.id,
        store: store1,
        router,
        watchdog: wd,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async (params) => {
            winners.push({ proposalId: params.proposalId, outcome: params.outcome })
          },
        },
      }),
    )

    const { run: resumed } = initializeResumedRunRecord({
      store: store1,
      workspaceManager: wm1,
      runId: winRun.id,
    })
    await recoverResumedRunState({
      store: store1,
      workspaceManager: wm1,
      config: CONFIG,
      run: resumed,
      router,
      evaluator,
      emit: () => {},
      scheduleLaunch: (id) => launches.push(id),
      scheduleWake: () => {},
    })
    expect(winners).toEqual([{ proposalId: committedWinner.id, outcome: 'accepted' }])
    expect(launches).toEqual([])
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
    const wsParent = await wm.createRootWorkspace('a0')
    const wsChild = await wm.createChildWorkspace('a0', 'a1')

    const parent = store.createAgent({
      id: 'a0',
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
      name: '#scoped:a0',
      kind: 'scoped',
      ownerAgentId: parent.id,
    })
    const child = store.createAgent({
      id: 'a1',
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
        router,
        watchdog: wd,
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
      senderLabel: 'a0 (agy)',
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
    expect(store.getProposal(prop.id)?.humanDecision).toBe('accepted')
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
      },
      prompt: 'Resume override persistence test',
      runId: 'rec-override',
    })
    expect(original.maxConcurrent).toBe(1)

    const overriddenConfig: ResolvedRunConfig = {
      ...CONFIG,
      branchFactor: 3,
      maxDepth: 4,
      maxAgents: 18,
      maxConcurrent: 5,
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
    expect(resumed.config['maxTimeMs']).toBe(60_000)

    const persisted = store.getRun('rec-override')
    expect(persisted?.maxConcurrent).toBe(5)
    expect(persisted?.maxAgents).toBe(18)
    expect(persisted?.maxDepth).toBe(4)
    expect(persisted?.branchFactor).toBe(3)
  })

  it('always bootstraps root lead a0 on the first healthy profile (including solo caps maxDepth=0 and maxAgents=1)', async () => {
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

    // 3. Always lead-first: even maxDepth=0 or maxAgents=1 bootstraps solo a0 at depth 0
    for (const testCase of [
      { runId: 'rec-a0-solo-depth0', overrides: { maxDepth: 0, maxAgents: 6, branchFactor: 3 } },
      { runId: 'rec-a0-solo-max1', overrides: { maxDepth: 2, maxAgents: 1, branchFactor: 3 } },
    ]) {
      const wmCase = createWorkspaceManager({ runId: testCase.runId, detection })
      await wmCase.init()
      const storeCase = SprawlStore.open(join(wmCase.directories.runDir, 'state.db'))
      openStores.push(storeCase)
      const caseConfig: ResolvedRunConfig = { ...CONFIG, ...testCase.overrides }
      const caseRun = initializeNewRunRecord({
        store: storeCase,
        workspaceManager: wmCase,
        config: caseConfig,
        prompt: `Solo lead test ${testCase.runId}`,
        runId: testCase.runId,
      })
      const caseLaunched: string[] = []
      await bootstrapRootCohort({
        store: storeCase,
        workspaceManager: wmCase,
        config: caseConfig,
        run: caseRun,
        emit: () => {},
        scheduleLaunch: (id) => caseLaunched.push(id),
      })
      expect(caseLaunched).toEqual(['a0'])
      expect(storeCase.getAgent('a0')?.depth).toBe(0)
      expect(storeCase.getAgent('a0')?.parentId).toBeNull()
      expect(storeCase.listAgents(caseRun.id, { role: 'worker' })).toHaveLength(1)
    }

    // 4. Empty pool throws INVALID_CONFIG
    const wmEmpty = createWorkspaceManager({ runId: 'rec-a0-empty-pool', detection })
    await wmEmpty.init()
    const storeEmpty = SprawlStore.open(join(wmEmpty.directories.runDir, 'state.db'))
    openStores.push(storeEmpty)
    const emptyConfig: ResolvedRunConfig = {
      ...CONFIG,
      pool: { source: 'config', profiles: [], allProfiles: {} },
    }
    const emptyRun = initializeNewRunRecord({
      store: storeEmpty,
      workspaceManager: wmEmpty,
      config: emptyConfig,
      prompt: 'Empty pool error',
      runId: 'rec-a0-empty-pool',
    })
    await expect(
      bootstrapRootCohort({
        store: storeEmpty,
        workspaceManager: wmEmpty,
        config: emptyConfig,
        run: emptyRun,
        emit: () => {},
        scheduleLaunch: () => {},
      }),
    ).rejects.toMatchObject({ name: 'OrchestratorError', code: 'INVALID_CONFIG' })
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

    const router = new MessageRouter({ store: store2, runId: resumedRun.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store: store2, runId: resumedRun.id, startedAtMs: 0 })
    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: resumedRun.id,
        store: store2,
        router,
        watchdog: wd,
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
        router: preRouter,
        watchdog: preWd,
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

    const router = new MessageRouter({ store: store2, runId: resumedRun.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store: store2, runId: resumedRun.id, startedAtMs: 0 })
    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: resumedRun.id,
        store: store2,
        router,
        watchdog: wd,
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
      emit: () => {},
      scheduleLaunch: (id, resumed) => launched.push({ id, resumed }),
      scheduleWake: (id, reason) => woken.push({ id, reason }),
    })

    // All three workspaces reconnected; a1 re-launched as resumed, sleeping a0 woken for unread #findings while unrelated sleeping sibling a2 stays asleep
    expect(wm2.getAgentWorkspace('a0')).toBeDefined()
    expect(wm2.getAgentWorkspace('a1')).toBeDefined()
    expect(wm2.getAgentWorkspace('a2')).toBeDefined()
    expect(launched).toEqual([{ id: 'a1', resumed: true }])
    expect(woken.map((w) => w.id).toSorted()).toEqual(['a0'])
    expect(woken.every((w) => w.reason === 'resumed_with_unread')).toBe(true)
    expect(wd.isUnexpandedLeadCoordinator(store2.getAgent('a0')!)).toBe(false)
    expect(store2.getAgentChildren('a0').map((c) => c.id)).toEqual(['a1', 'a2'])
    expect(store2.getAgentChildren('a0').every((c) => c.scopedChannelId === rootChan.id)).toBe(true)
  })

  it('skips re-evaluating child_proposal_routed_to_lead and lead_synthesis_deferred proposals across SQLite WAL crash and resume', async () => {
    const root = makeTempDir('sprawl-rec-lead-wal-idempotency-')
    const detection = await detectWorkspace(root)
    const wm1 = createWorkspaceManager({ runId: 'rec-lead-idem', detection })
    await wm1.init()
    const dbPath = join(wm1.directories.runDir, 'state.db')

    const leadConfig: ResolvedRunConfig = {
      ...CONFIG,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 3,
    }

    // Phase 1: Live lead-first run routes a1 child proposal to a0 and defers early a0 synthesis -> crash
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

    const phase1Winners: string[] = []
    const router1 = new MessageRouter({ store: store1, runId: run1.id, onWakeAgent: () => {} })
    const wd1 = new SwarmWatchdog({ store: store1, runId: run1.id, startedAtMs: 0 })
    const eval1 = new ProposalEvaluator({
      runId: run1.id,
      store: store1,
      router: router1,
      watchdog: wd1,
      callbacks: {
        emit: () => {},
        isRunActive: () => true,
        onScheduleWake: () => {},
        onRequestQuiescenceCheck: () => {},
        onImmediateWinner: async (params) => {
          phase1Winners.push(params.proposalId)
        },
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

    expect(phase1Winners).toEqual([])
    expect(store1.listEvents(run1.id, { kind: 'child_proposal_routed_to_lead' })).toHaveLength(1)
    expect(store1.listEvents(run1.id, { kind: 'lead_synthesis_deferred' })).toHaveLength(1)
    expect(store1.listChannelMessages(run1.id, findingsChan.id)).toHaveLength(1)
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

    const phase2Winners: string[] = []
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
        router: router2,
        watchdog: wd2,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async (params) => {
            phase2Winners.push(params.proposalId)
          },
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
      emit: () => {},
      scheduleLaunch: () => {},
      scheduleWake: () => {},
    })
    await eval2.waitForAll()

    // Persisted routed/deferred proposals are marked evaluated and NOT re-evaluated or prematurely accepted on resume
    expect(eval2.hasEvaluated(childProp.id)).toBe(true)
    expect(eval2.hasEvaluated(deferredLeadProp.id)).toBe(true)
    expect(phase2Winners).toEqual([])
    expect(store2.getRun(resumedRun.id)?.status).toBe('running')
    expect(
      store2.listEvents(resumedRun.id, { kind: 'child_proposal_routed_to_lead' }),
    ).toHaveLength(1)
    expect(store2.listEvents(resumedRun.id, { kind: 'lead_synthesis_deferred' })).toHaveLength(1)
    expect(store2.listChannelMessages(resumedRun.id, findingsChan.id)).toHaveLength(1)

    // Subsequent valid final synthesis from a0 after a2 settles DOES accept directly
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

    expect(phase2Winners).toEqual([finalLeadProp.id])
    expect(store2.getProposal(finalLeadProp.id)?.humanDecision).toBe('accepted')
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

    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        router,
        watchdog: wd,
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

  it('preserves activeFollowUp across WAL crash resume, accepts follow-up proposal directly, and dedupes proposal_submitted notices', async () => {
    const root = makeTempDir('sprawl-rec-followup-wal-')
    const detection = await detectWorkspace(root)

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
      config: { ...CONFIG },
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
      config: CONFIG,
      runId: run1.id,
      message: 'why fail?',
    })

    const router1 = new MessageRouter({ store: store1, runId: run1.id, onWakeAgent: () => {} })
    const wd1 = new SwarmWatchdog({ store: store1, runId: run1.id, startedAtMs: 0 })
    const eval1 = trackEvaluator(
      new ProposalEvaluator({
        runId: run1.id,
        store: store1,
        router: router1,
        watchdog: wd1,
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
      config: CONFIG,
      initialized: init1,
      router: router1,
      watchdog: wd1,
      evaluator: eval1,
      notifiedAllChildrenDoneParents: new Set<string>(),
      emit: () => {},
      scheduleFollowUpLaunch: () => {},
    })

    // Simulate a0 submitting a follow-up answer proposal and posting proposal_submitted notice before crashing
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
      body: 'Finalized solution proposal `prop-followup-why`.',
      metadata: {
        kind: 'proposal_submitted',
        nonWake: true,
        proposalId: followUpProp.id,
        agentId: 'a0',
      },
    })
    store1.close()

    const wm1Resumed = createWorkspaceManager({ runId: 'rec-followup-wal-1', detection })
    await wm1Resumed.init()
    const store1Resumed = SprawlStore.open(dbPath1)
    openStores.push(store1Resumed)

    const freshConfig: ResolvedRunConfig = { ...CONFIG, headless: true }
    const { run: resumedRun1 } = initializeResumedRunRecord({
      store: store1Resumed,
      workspaceManager: wm1Resumed,
      config: freshConfig,
      runId: run1.id,
    })

    // initializeResumedRunRecord preserved activeFollowUp in run.config
    expect(resumedRun1.config['activeFollowUp']).toMatchObject({
      message: 'why fail?',
      previousStatus: 'failed',
      previousWinnerProposalId: null,
    })

    const winners1: string[] = []
    const router1Resumed = new MessageRouter({
      store: store1Resumed,
      runId: run1.id,
      onWakeAgent: () => {},
    })
    const wd1Resumed = new SwarmWatchdog({ store: store1Resumed, runId: run1.id, startedAtMs: 0 })
    const eval1Resumed = trackEvaluator(
      new ProposalEvaluator({
        runId: run1.id,
        store: store1Resumed,
        router: router1Resumed,
        watchdog: wd1Resumed,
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
      emit: () => {},
      scheduleLaunch: () => {},
      scheduleWake: () => {},
    })
    await eval1Resumed.waitForAll()

    expect(winners1).toEqual([followUpProp.id])
    expect(store1Resumed.getProposal(followUpProp.id)?.humanDecision).toBe('accepted')

    // Proposal submission notice must be deduped across restart (1, not 2)
    const rootMsgs1 = store1Resumed.listChannelMessages(run1.id, ch1.rootScoped.id)
    const submittedNotices = rootMsgs1.filter(
      (msg) =>
        msg.metadata?.['kind'] === 'proposal_submitted' &&
        msg.metadata?.['proposalId'] === followUpProp.id,
    )
    expect(submittedNotices).toHaveLength(1)
    expect(submittedNotices[0]?.metadata?.['nonWake']).toBe(true)
  })

  it('skips previously failed legacy --verify and Critic-rejected proposals on resume without auto-accepting or leaving watchdog open-proposal state stuck', async () => {
    const root = makeTempDir('sprawl-rec-legacy-failed-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'rec-legacy-failed-1', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'rec-legacy-failed-1',
      prompt: 'Resume historical --verify run',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const ws0 = await wm.createRootWorkspace('a0')
    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: ws0.path,
      scopedChannelId: channels.rootScoped.id,
    })

    // Legacy failed objective verifier proposal (verifierExitCode = 1, humanDecision = null, criticVerdict = null)
    const failedVerifyProposal = store.createProposal({
      runId: run.id,
      agentId: 'a0',
      summary: 'Failed legacy --verify attempt',
    })
    store.recordProposalVerifierResult(failedVerifyProposal.id, {
      exitCode: 1,
      output: 'FAIL: unit test assertion failed\n',
    })

    // Legacy Critic-rejected proposal (criticVerdict = 'rejected', humanDecision = null)
    const legacyCritic = store.createAgent({
      id: 'critic-1',
      runId: run.id,
      depth: 0,
      role: 'critic',
      hypothesis: 'Audit',
      angle: 'Refute',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: ws0.path,
    })
    const rejectedCriticProposal = store.createProposal({
      runId: run.id,
      agentId: 'a0',
      summary: 'Rejected legacy Critic attempt',
    })
    store.recordProposalCriticVerdict(rejectedCriticProposal.id, {
      criticAgentId: legacyCritic.id,
      verdict: 'rejected',
    })

    const { run: resumedRun } = initializeResumedRunRecord({
      store,
      workspaceManager: wm,
      runId: run.id,
    })

    const winners: string[] = []
    const launched: string[] = []
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        router,
        watchdog: wd,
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
      workspaceManager: wm,
      config: CONFIG,
      run: resumedRun,
      router,
      evaluator,
      watchdog: wd,
      emit: () => {},
      scheduleLaunch: (id) => launched.push(id),
      scheduleWake: () => {},
    })
    await evaluator.waitForAll()

    // Neither failed verifier nor Critic-rejected legacy proposal may be auto-accepted
    expect(winners).toEqual([])
    expect(evaluator.hasEvaluated(failedVerifyProposal.id)).toBe(true)
    expect(evaluator.hasEvaluated(rejectedCriticProposal.id)).toBe(true)
    expect(store.getProposal(failedVerifyProposal.id)?.humanDecision).toBeNull()
    expect(store.getProposal(rejectedCriticProposal.id)?.humanDecision).toBeNull()
    expect(store.getRun(run.id)?.winnerProposalId).toBeNull()
    // Watchdog must not treat a0 as stuck in an open proposal state
    expect(wd.hasOpenProposalForAgent('a0')).toBe(false)
    expect(launched).toEqual(['a0'])
  })

  it('skips prior-wave accepted and pre-follow-up proposals when resuming an interrupted follow-up after a completed run', async () => {
    const root = makeTempDir('sprawl-rec-followup-completed-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'rec-followup-completed-1', detection })
    await wm.init()
    const dbPath = join(wm.directories.runDir, 'state.db')
    const store1 = SprawlStore.open(dbPath)
    openStores.push(store1)

    const { run, channels } = store1.createRun({
      id: 'rec-followup-completed-1',
      prompt: 'Solve initial task',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
      config: { ...CONFIG },
    })
    const ws0 = await wm.createRootWorkspace('a0')
    store1.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: ws0.path,
      scopedChannelId: channels.rootScoped.id,
    })

    // Wave 1 creates an earlier unaccepted proposal + the accepted Wave 1 winner
    const wave1Draft = store1.createProposal({
      id: 'prop-wave1-draft',
      runId: run.id,
      agentId: 'a0',
      summary: 'Wave 1 intermediate draft',
    })
    store1.appendEvent({
      runId: run.id,
      agentId: 'a0',
      kind: 'solution_proposed',
      payload: { proposalId: wave1Draft.id, agentId: 'a0' },
    })
    const wave1Winner = store1.createProposal({
      id: 'prop-wave1-winner',
      runId: run.id,
      agentId: 'a0',
      summary: 'Wave 1 accepted final answer',
    })
    store1.appendEvent({
      runId: run.id,
      agentId: 'a0',
      kind: 'solution_proposed',
      payload: { proposalId: wave1Winner.id, agentId: 'a0' },
    })
    store1.recordProposalHumanDecision(wave1Winner.id, 'accepted')
    store1.setRunWinnerProposal(run.id, wave1Winner.id)
    store1.transitionAgentStatus('a0', 'completed')
    store1.updateRunStatus(run.id, 'completed')

    // User initiates Wave 2 follow-up on the completed run
    const initFollowUp = initializeFollowUpRunRecord({
      store: store1,
      workspaceManager: wm,
      config: CONFIG,
      runId: run.id,
      message: 'Now also add edge-case handling',
    })
    const router1 = new MessageRouter({ store: store1, runId: run.id, onWakeAgent: () => {} })
    const wd1 = new SwarmWatchdog({ store: store1, runId: run.id, startedAtMs: 0 })
    const eval1 = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store: store1,
        router: router1,
        watchdog: wd1,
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
      workspaceManager: wm,
      config: CONFIG,
      initialized: initFollowUp,
      router: router1,
      watchdog: wd1,
      evaluator: eval1,
      notifiedAllChildrenDoneParents: new Set<string>(),
      emit: () => {},
      scheduleFollowUpLaunch: () => {},
    })

    // Simulate interruption mid-follow-up before Wave 2 submits any proposal
    store1.transitionAgentStatus('a0', 'running')
    store1.close()

    // Reopen via sprawl resume
    const wmResumed = createWorkspaceManager({ runId: 'rec-followup-completed-1', detection })
    await wmResumed.init()
    const storeResumed = SprawlStore.open(dbPath)
    openStores.push(storeResumed)

    const { run: resumedRun } = initializeResumedRunRecord({
      store: storeResumed,
      workspaceManager: wmResumed,
      config: CONFIG,
      runId: run.id,
    })

    const winners: string[] = []
    const launched: string[] = []
    const routerResumed = new MessageRouter({
      store: storeResumed,
      runId: run.id,
      onWakeAgent: () => {},
    })
    const wdResumed = new SwarmWatchdog({ store: storeResumed, runId: run.id, startedAtMs: 0 })
    const evalResumed = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store: storeResumed,
        router: routerResumed,
        watchdog: wdResumed,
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
      store: storeResumed,
      workspaceManager: wmResumed,
      config: CONFIG,
      run: resumedRun,
      router: routerResumed,
      evaluator: evalResumed,
      watchdog: wdResumed,
      emit: () => {},
      scheduleLaunch: (id) => launched.push(id),
      scheduleWake: () => {},
    })
    await evalResumed.waitForAll()

    // Wave 1 proposals must NOT be re-accepted; a0 must launch to execute the follow-up turn
    expect(winners).toEqual([])
    expect(evalResumed.hasEvaluated(wave1Draft.id)).toBe(true)
    expect(evalResumed.hasEvaluated(wave1Winner.id)).toBe(true)
    expect(storeResumed.getRun(run.id)?.winnerProposalId).toBeNull()
    expect(wdResumed.hasOpenProposalForAgent('a0')).toBe(false)
    const freshWatchdog = new SwarmWatchdog({ store: storeResumed, runId: run.id, startedAtMs: 0 })
    expect(freshWatchdog.hasOpenProposalForAgent('a0')).toBe(false)
    const resumedLead = storeResumed.getAgent('a0')
    expect(resumedLead).not.toBeNull()
    expect(wdResumed.isUnexpandedLeadCoordinator(resumedLead!)).toBe(false)
    expect(launched).toEqual(['a0'])
  })

  it('does not auto-accept unaccepted intermediate legacy numeric --verify proposals on resume while still finalizing accepted numeric winners', async () => {
    const root = makeTempDir('sprawl-rec-legacy-numeric-')
    const detection = await detectWorkspace(root)

    // Case 1: Unfinished legacy numeric --verify run with intermediate best-so-far proposal
    const wm1 = createWorkspaceManager({ runId: 'rec-legacy-numeric-mid', detection })
    await wm1.init()
    const store1 = SprawlStore.open(join(wm1.directories.runDir, 'state.db'))
    openStores.push(store1)

    const { run: run1, channels: ch1 } = store1.createRun({
      id: 'rec-legacy-numeric-mid',
      prompt: 'Optimize benchmark score to >= 100',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
      verifyCmd: 'node bench.mjs',
      verifyMode: 'numeric',
      verifyDirection: 'max',
      targetScore: 100,
    })
    const ws1 = await wm1.createRootWorkspace('a0')
    store1.createAgent({
      id: 'a0',
      runId: run1.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: ws1.path,
      scopedChannelId: ch1.rootScoped.id,
    })

    const subTargetFirst = store1.createProposal({
      runId: run1.id,
      agentId: 'a0',
      summary: 'Intermediate attempt scoring 60',
    })
    store1.recordProposalVerifierResult(subTargetFirst.id, {
      exitCode: 0,
      score: 60,
      output: 'score=60\n',
    })

    const subTargetBest = store1.createProposal({
      runId: run1.id,
      agentId: 'a0',
      summary: 'Best-so-far attempt scoring 78 (< target 100)',
    })
    store1.recordProposalVerifierResult(subTargetBest.id, {
      exitCode: 0,
      score: 78,
      output: 'score=78\n',
    })
    // Pre-ENG-38 numeric runs recorded winnerProposalId on every best-so-far improvement
    store1.setRunWinnerProposal(run1.id, subTargetBest.id)

    const { run: resumedRun1 } = initializeResumedRunRecord({
      store: store1,
      workspaceManager: wm1,
      runId: run1.id,
    })

    const winners1: string[] = []
    const launched1: string[] = []
    const router1 = new MessageRouter({ store: store1, runId: run1.id, onWakeAgent: () => {} })
    const wd1 = new SwarmWatchdog({ store: store1, runId: run1.id, startedAtMs: 0 })
    const eval1 = trackEvaluator(
      new ProposalEvaluator({
        runId: run1.id,
        store: store1,
        router: router1,
        watchdog: wd1,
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
      store: store1,
      workspaceManager: wm1,
      config: CONFIG,
      run: resumedRun1,
      router: router1,
      evaluator: eval1,
      watchdog: wd1,
      emit: () => {},
      scheduleLaunch: (id) => launched1.push(id),
      scheduleWake: () => {},
    })
    await eval1.waitForAll()

    expect(winners1).toEqual([])
    expect(eval1.hasEvaluated(subTargetFirst.id)).toBe(true)
    expect(eval1.hasEvaluated(subTargetBest.id)).toBe(true)
    expect(store1.getProposal(subTargetBest.id)?.humanDecision).toBeNull()
    expect(wd1.hasOpenProposalForAgent('a0')).toBe(false)
    expect(launched1).toEqual(['a0'])

    // Case 2: Legacy numeric --verify run whose winner WAS already accepted before crash DOES finalize
    const wm2 = createWorkspaceManager({ runId: 'rec-legacy-numeric-accepted', detection })
    await wm2.init()
    const store2 = SprawlStore.open(join(wm2.directories.runDir, 'state.db'))
    openStores.push(store2)

    const { run: run2, channels: ch2 } = store2.createRun({
      id: 'rec-legacy-numeric-accepted',
      prompt: 'Optimize benchmark score to >= 100',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
      verifyCmd: 'node bench.mjs',
      verifyMode: 'numeric',
      verifyDirection: 'max',
      targetScore: 100,
    })
    const ws2 = await wm2.createRootWorkspace('a0')
    store2.createAgent({
      id: 'a0',
      runId: run2.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: ws2.path,
      scopedChannelId: ch2.rootScoped.id,
    })

    const acceptedNumeric = store2.createProposal({
      runId: run2.id,
      agentId: 'a0',
      summary: 'Accepted target-reaching numeric solution (score 105)',
    })
    store2.recordProposalVerifierResult(acceptedNumeric.id, {
      exitCode: 0,
      score: 105,
      output: 'score=105\n',
    })
    store2.recordProposalHumanDecision(acceptedNumeric.id, 'accepted')
    store2.setRunWinnerProposal(run2.id, acceptedNumeric.id)

    const { run: resumedRun2 } = initializeResumedRunRecord({
      store: store2,
      workspaceManager: wm2,
      runId: run2.id,
    })

    const winners2: string[] = []
    const router2 = new MessageRouter({ store: store2, runId: run2.id, onWakeAgent: () => {} })
    const wd2 = new SwarmWatchdog({ store: store2, runId: run2.id, startedAtMs: 0 })
    const eval2 = trackEvaluator(
      new ProposalEvaluator({
        runId: run2.id,
        store: store2,
        router: router2,
        watchdog: wd2,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async (params) => {
            winners2.push(params.proposalId)
          },
        },
      }),
    )

    await recoverResumedRunState({
      store: store2,
      workspaceManager: wm2,
      config: CONFIG,
      run: resumedRun2,
      router: router2,
      evaluator: eval2,
      watchdog: wd2,
      emit: () => {},
      scheduleLaunch: () => {},
      scheduleWake: () => {},
    })
    await eval2.waitForAll()

    expect(winners2).toEqual([acceptedNumeric.id])
  })

  it('re-hydrates unread cross-branch scoped @mentions across crash/pause and sprawl resume, wakes targeted workers once, and clears unread badges on delivery', async () => {
    const root = makeTempDir('sprawl-rec-cross-mention-')
    const detection = await detectWorkspace(root)
    const wm1 = createWorkspaceManager({ runId: 'rec-cross-mention', detection })
    await wm1.init()

    const dbPath = join(wm1.directories.runDir, 'state.db')
    const store1 = SprawlStore.open(dbPath)
    openStores.push(store1)

    const { run, channels } = store1.createRun({
      id: 'rec-cross-mention',
      prompt: 'Cross-branch scoped mention WAL recovery',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 4,
    })

    const wsA0 = await wm1.createRootWorkspace('a0')
    store1.createAgent({
      id: 'a0',
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store1.setChannelOwner(channels.rootScoped.id, 'a0')

    const wsA1 = await wm1.createChildWorkspace('a0', 'a1')
    const wsA2 = await wm1.createChildWorkspace('a0', 'a2')
    store1.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Branch 1',
      angle: 'B1',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: wsA1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store1.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Branch 2',
      angle: 'B2',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: wsA2.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const chA1 = store1.createScopedChannelForParent(run.id, 'a1')
    const chA2 = store1.createScopedChannelForParent(run.id, 'a2')
    const wsA11 = await wm1.createChildWorkspace('a1', 'a1.1')
    const wsA21 = await wm1.createChildWorkspace('a2', 'a2.1')
    const wsA22 = await wm1.createChildWorkspace('a2', 'a2.2')

    // a1.1 is mid-turn (orphaned 'running' on crash -> reset to 'queued')
    store1.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: 'a1',
      depth: 2,
      hypothesis: 'Sub 1.1',
      angle: 'S1.1',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: wsA11.path,
      scopedChannelId: chA1.id,
    })
    // a2.1 and a2.2 are sleeping in #cohort-a2 (NOT subscribed to #root)
    store1.createAgent({
      id: 'a2.1',
      runId: run.id,
      parentId: 'a2',
      depth: 2,
      hypothesis: 'Sub 2.1',
      angle: 'S2.1',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsA21.path,
      scopedChannelId: chA2.id,
    })
    store1.createAgent({
      id: 'a2.2',
      runId: run.id,
      parentId: 'a2',
      depth: 2,
      hypothesis: 'Sub 2.2',
      angle: 'S2.2',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: wsA22.path,
      scopedChannelId: chA2.id,
    })

    // Advance watermarks for subscribed #root members so only the cross-branch targets remain unread
    const crossMsg = store1.postChannelMessage({
      runId: run.id,
      channelId: channels.rootScoped.id,
      senderAgentId: 'a1',
      senderLabel: 'a1 (pi)',
      body: 'Cross-branch ping for @a2.1 and @a1.1: verify framing checksum',
      metadata: { mentions: ['a2.1', 'a1.1'], wakeTargets: ['a2.1', 'a1.1'] },
    })
    store1.advanceMessageReadWatermark('a0', channels.rootScoped.id, crossMsg.id)
    store1.advanceMessageReadWatermark('a2', channels.rootScoped.id, crossMsg.id)

    // Pre-crash unread mention counts show badges for both targeted unsubscribed workers
    const preResumeBadges = store1.countUnreadMentionsForAgents(run.id, ['a2.1', 'a1.1', 'a2.2'])
    expect(preResumeBadges.get('a2.1')).toBe(1)
    expect(preResumeBadges.get('a1.1')).toBe(1)
    expect(preResumeBadges.get('a2.2')).toBeUndefined()

    // Simulate hard crash & process restart: close DB and reopen fresh WorkspaceManager + Store + Router
    store1.close()
    const store2 = SprawlStore.open(dbPath)
    openStores.push(store2)
    const wm2 = createWorkspaceManager({ runId: 'rec-cross-mention', detection })
    await wm2.init()

    const { run: resumedRun } = initializeResumedRunRecord({
      store: store2,
      workspaceManager: wm2,
      runId: run.id,
    })
    expect(store2.getAgent('a1.1')?.status).toBe('queued')
    expect(store2.getAgent('a2.1')?.status).toBe('sleeping')

    const routerWakes: string[] = []
    const scheduledWakes: string[] = []
    const scheduledLaunches: string[] = []
    const router2 = new MessageRouter({
      store: store2,
      runId: run.id,
      onWakeAgent: (req) => routerWakes.push(req.agentId),
    })
    const wd2 = new SwarmWatchdog({ store: store2, runId: run.id, startedAtMs: 0 })
    const eval2 = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store: store2,
        router: router2,
        watchdog: wd2,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: (id) => scheduledWakes.push(id),
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async () => {},
        },
      }),
    )

    await recoverResumedRunState({
      store: store2,
      workspaceManager: wm2,
      config: CONFIG,
      run: resumedRun,
      router: router2,
      evaluator: eval2,
      watchdog: wd2,
      emit: () => {},
      scheduleLaunch: (id) => scheduledLaunches.push(id),
      scheduleWake: (id) => scheduledWakes.push(id),
    })

    // Rehydration must not double-wake via onWakeAgent; recovery wakes sleeping a2.1 once and launches queued a1.1
    expect(routerWakes).toEqual([])
    expect(scheduledWakes).toEqual(['a2.1'])
    expect(scheduledLaunches).toEqual(['a1.1'])
    expect(router2.hasPendingDirectPrompts('a2.1')).toBe(true)
    expect(router2.hasPendingDirectPrompts('a1.1')).toBe(true)
    expect(router2.hasPendingDirectPrompts('a2.2')).toBe(false)

    // Re-running rehydration is idempotent before consumption
    expect(router2.rehydrateUnreadCrossBranchMentions()).toEqual([])

    // Delivering wake digests to a2.1 and a1.1 includes the bridged #root message and clears SQLite watermarks
    const digestA21 = router2.drainWakeDigest('a2.1')
    expect(digestA21.action).toBe('send_turn')
    if (digestA21.action === 'send_turn') {
      expect(digestA21.directPrompts).toHaveLength(1)
      expect(digestA21.directPrompts[0]).toContain('#root')
      expect(digestA21.directPrompts[0]).toContain('verify framing checksum')
    }

    const digestA11 = router2.drainWakeDigest('a1.1')
    expect(digestA11.action).toBe('send_turn')
    if (digestA11.action === 'send_turn') {
      expect(digestA11.directPrompts).toHaveLength(1)
      expect(digestA11.directPrompts[0]).toContain('verify framing checksum')
    }

    expect(store2.getMessageReadWatermark('a2.1', channels.rootScoped.id)).toBe(crossMsg.id)
    expect(store2.getMessageReadWatermark('a1.1', channels.rootScoped.id)).toBe(crossMsg.id)
    expect(store2.countUnreadMentionsForAgents(run.id, ['a2.1', 'a1.1', 'a2.2']).size).toBe(0)

    // Subsequent resume sees zero unread cross-branch mentions and does not re-wake either worker
    const router3 = new MessageRouter({ store: store2, runId: run.id, onWakeAgent: () => {} })
    expect(router3.rehydrateUnreadCrossBranchMentions()).toEqual([])
    expect(router3.hasPendingWork('a2.1')).toBe(false)
    expect(router3.hasPendingWork('a1.1')).toBe(false)
  })

  it('does not leak phantom @ badges or wake unrelated cousins on sprawl resume for human_follow_up and single-agent human_steer referencing @a2.1 in prose', async () => {
    const dir = makeTempDir('sprawl-rec-human-prose-')
    const detection = await detectWorkspace(dir)
    const wm1 = createWorkspaceManager({ runId: 'rec-human-prose', detection })
    await wm1.init()

    const dbPath = join(wm1.directories.runDir, 'state.db')
    const store1 = SprawlStore.open(dbPath)
    openStores.push(store1)

    const { run, channels } = store1.createRun({
      id: 'rec-human-prose',
      prompt: 'Human prose mention isolation',
      mode: 'non-repo',
      rootPath: dir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 4,
    })

    const wsA0 = await wm1.createRootWorkspace('a0')
    const wsA1 = await wm1.createChildWorkspace('a0', 'a1')
    const wsA2 = await wm1.createChildWorkspace('a0', 'a2')
    const wsA21 = await wm1.createChildWorkspace('a2', 'a2.1')

    store1.createAgent({
      id: 'a0',
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'completed',
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store1.setChannelOwner(channels.rootScoped.id, 'a0')

    store1.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Branch 1',
      angle: 'B1',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: wsA1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store1.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Branch 2',
      angle: 'B2',
      profileName: 'claude',
      harness: 'claude',
      status: 'completed',
      workspacePath: wsA2.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const chA2 = store1.createScopedChannelForParent(run.id, 'a2')
    store1.createAgent({
      id: 'a2.1',
      runId: run.id,
      parentId: 'a2',
      depth: 2,
      hypothesis: 'Sub 2.1',
      angle: 'S2.1',
      profileName: 'codex',
      harness: 'codex',
      status: 'sleeping',
      workspacePath: wsA21.path,
      scopedChannelId: chA2.id,
    })

    // 1. Trigger a real follow-up turn to a0 whose prose references @a2.1
    store1.updateRunStatus(run.id, 'completed')
    const initFollowUp = initializeFollowUpRunRecord({
      store: store1,
      workspaceManager: wm1,
      runId: run.id,
      message: 'Please summarize why @a2.1 differed from @a1.',
    })
    const router1 = new MessageRouter({ store: store1, runId: run.id, onWakeAgent: () => {} })
    const wd1 = new SwarmWatchdog({ store: store1, runId: run.id, startedAtMs: 0 })
    const eval1 = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store: store1,
        router: router1,
        watchdog: wd1,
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
      config: CONFIG,
      initialized: initFollowUp,
      router: router1,
      evaluator: eval1,
      watchdog: wd1,
      notifiedAllChildrenDoneParents: new Set<string>(),
      emit: () => {},
      scheduleFollowUpLaunch: () => {},
    })

    // 2. Trigger a real single-agent human_steer to a1 whose prose references @a2.1
    const steerMsg = steerRun({
      runId: run.id,
      store: store1,
      router: router1,
      watchdog: wd1,
      target: { scope: 'agent', agentId: 'a1' },
      message: 'Double check whether your fix conflicts with @a2.1.',
      emit: () => {},
      scheduleWake: () => {},
    })
    expect(steerMsg.metadata?.['wakeTargets']).toEqual(['a1'])

    // Verify human_follow_up persisted nonWake: true
    const rootMessages = store1.listChannelMessages(run.id, channels.rootScoped.id)
    const followUpRecord = rootMessages.find((m) => m.metadata?.['kind'] === 'human_follow_up')
    expect(followUpRecord?.metadata?.['nonWake']).toBe(true)

    // Pre-resume unread mention badges: a2.1 MUST have zero phantom badges; a1 has 1 (its own steer)
    const preBadges = store1.countUnreadMentionsForAgents(run.id, ['a0', 'a1', 'a2.1'])
    expect(preBadges.get('a2.1')).toBeUndefined()
    expect(preBadges.get('a0')).toBeUndefined()
    expect(preBadges.get('a1')).toBe(1)

    // Advance a1's watermark past its own steer, then crash & resume to verify a2.1 stays asleep
    store1.advanceMessageReadWatermark('a1', channels.rootScoped.id, steerMsg.id)
    store1.advanceMessageReadWatermark('a0', channels.rootScoped.id, steerMsg.id)
    store1.transitionAgentStatus('a0', 'sleeping', { force: true })
    store1.close()

    const store2 = SprawlStore.open(dbPath)
    openStores.push(store2)
    const wm2 = createWorkspaceManager({ runId: 'rec-human-prose', detection })
    await wm2.init()

    const { run: resumedRun } = initializeResumedRunRecord({
      store: store2,
      workspaceManager: wm2,
      runId: run.id,
    })
    const scheduledWakes: string[] = []
    const scheduledLaunches: string[] = []
    const router2 = new MessageRouter({ store: store2, runId: run.id, onWakeAgent: () => {} })
    const wd2 = new SwarmWatchdog({ store: store2, runId: run.id, startedAtMs: 0 })
    const eval2 = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store: store2,
        router: router2,
        watchdog: wd2,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: (id) => scheduledWakes.push(id),
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async () => {},
        },
      }),
    )

    await recoverResumedRunState({
      store: store2,
      workspaceManager: wm2,
      config: CONFIG,
      run: resumedRun,
      router: router2,
      evaluator: eval2,
      watchdog: wd2,
      emit: () => {},
      scheduleLaunch: (id) => scheduledLaunches.push(id),
      scheduleWake: (id) => scheduledWakes.push(id),
    })

    expect(scheduledWakes).not.toContain('a2.1')
    expect(scheduledLaunches).not.toContain('a2.1')
    expect(router2.hasPendingDirectPrompts('a2.1')).toBe(false)
    expect(router2.hasPendingWork('a2.1')).toBe(false)
    expect(store2.listUnreadCrossBranchMentions(run.id)).toEqual([])
    expect(store2.countUnreadMentionsForAgents(run.id, ['a2.1']).size).toBe(0)
  })

  it('reconciles out-of-process branch_cherry_picked events to record watchdog progress for the target agent', async () => {
    const root = makeTempDir('sprawl-rec-cherry-pick-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'rec-cherry-pick', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'rec-cherry-pick',
      prompt: 'Out-of-process sprawl-ctl cherry-pick watchdog parity',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const a0Ws = await wm.createRootWorkspace('a0')
    store.createAgent({
      id: 'a0',
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Compose',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: a0Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const watchdog = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: 1_000,
    })
    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        router,
        watchdog,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async () => {},
        },
      }),
    )

    const recordProgressSpy = vi.spyOn(watchdog, 'recordProgress')
    store.appendEvent({
      runId: run.id,
      agentId: 'a0',
      kind: 'branch_cherry_picked',
      payload: {
        sourceAgentId: 'a1',
        targetAgentId: 'a0',
        workspaceMode: 'sandbox',
        paths: ['memo.md'],
      },
    })

    await reconcileStoreEvents({
      runId: run.id,
      store,
      workspaceManager: wm,
      router,
      watchdog,
      evaluator,
      handledEventIds: new Set<number>(),
      lastProcessedEventId: 0,
      scheduleLaunch: () => {},
      terminatePruned: async () => {},
    })

    expect(recordProgressSpy).toHaveBeenCalledWith('a0')
  })

  it('replays crossVendorByAgentId onto emitted agent_spawned events during WAL reconciliation and stays idempotent on repeat sweeps', async () => {
    const root = makeTempDir('sprawl-rec-cross-vendor-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'rec-cross-vendor', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'rec-cross-vendor',
      prompt: 'Reconcile cross-vendor falsifier metadata from WAL',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 3,
    })

    const a0Ws = await wm.createRootWorkspace('a0')
    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Coordinate',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: a0Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const childChannel = store.createScopedChannelForParent(run.id, 'a0')
    const crossVendorChild = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      specialization: 'falsifier',
      hypothesis: 'Falsify refresh token lock',
      angle: 'Race repro',
      profileName: 'claude',
      harness: 'claude',
      status: 'queued',
      workspacePath: join(wm.directories.sandboxesDir, 'a1'),
      scopedChannelId: childChannel.id,
    })
    const sameVendorChild = store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      specialization: 'explorer',
      hypothesis: 'Benchmark latency',
      angle: 'Flamegraph trace',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: join(wm.directories.sandboxesDir, 'a2'),
      scopedChannelId: childChannel.id,
    })
    const legacyChild = store.createAgent({
      id: 'a3',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      specialization: 'explorer',
      hypothesis: 'Legacy spawn without crossVendor map entry',
      angle: 'Compat check',
      profileName: 'pi',
      harness: 'pi',
      status: 'queued',
      workspacePath: join(wm.directories.sandboxesDir, 'a3'),
      scopedChannelId: childChannel.id,
    })

    store.appendEvent({
      runId: run.id,
      agentId: 'a0',
      kind: 'children_spawned',
      payload: {
        parentId: 'a0',
        scopedChannelId: childChannel.id,
        childIds: [crossVendorChild.id, sameVendorChild.id, legacyChild.id],
        crossVendorByAgentId: {
          [crossVendorChild.id]: true,
          [sameVendorChild.id]: false,
        },
      },
    })

    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const watchdog = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 1_000 })
    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        router,
        watchdog,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async () => {},
        },
      }),
    )

    const emitted: Array<{
      readonly type: string
      readonly agentId?: string
      readonly crossVendor?: boolean
    }> = []
    const launched: string[] = []
    const handledEventIds = new Set<number>()

    const nextId = await reconcileStoreEvents({
      runId: run.id,
      store,
      workspaceManager: wm,
      router,
      watchdog,
      evaluator,
      handledEventIds,
      lastProcessedEventId: 0,
      emit: (ev) => {
        if (ev.type === 'agent_spawned') {
          emitted.push({
            type: ev.type,
            agentId: ev.agent.id,
            ...(ev.crossVendor !== undefined ? { crossVendor: ev.crossVendor } : {}),
          })
        } else {
          emitted.push({ type: ev.type })
        }
      },
      scheduleLaunch: (id) => launched.push(id),
      terminatePruned: async () => {},
    })

    expect(launched).toEqual(['a1', 'a2', 'a3'])
    const spawnedEvents = emitted.filter((ev) => ev.type === 'agent_spawned')
    expect(spawnedEvents).toEqual([
      { type: 'agent_spawned', agentId: 'a1', crossVendor: true },
      { type: 'agent_spawned', agentId: 'a2', crossVendor: false },
      { type: 'agent_spawned', agentId: 'a3' },
    ])

    // Repeat reconciliation with the returned cursor + handled set is a no-op
    const repeatId = await reconcileStoreEvents({
      runId: run.id,
      store,
      workspaceManager: wm,
      router,
      watchdog,
      evaluator,
      handledEventIds,
      lastProcessedEventId: nextId,
      emit: (ev) => emitted.push({ type: ev.type }),
      scheduleLaunch: (id) => launched.push(id),
      terminatePruned: async () => {},
    })
    expect(repeatId).toBe(nextId)
    expect(launched).toEqual(['a1', 'a2', 'a3'])
    expect(emitted.filter((ev) => ev.type === 'agent_spawned')).toHaveLength(3)
  })

  it('persists run.config.headless transitions on both interactive (--no-headless) and --headless resumes', async () => {
    const root = makeTempDir('sprawl-rec-headless-toggle-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'rec-headless-toggle', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'rec-headless-toggle',
      prompt: 'Resume headless run interactively and back',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 4,
      maxConcurrent: 2,
      config: { ...CONFIG, headless: true },
    })
    const wsA0 = await wm.createRootWorkspace('a0')
    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const watchdog = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        router,
        watchdog,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async () => {},
        },
      }),
    )

    // Resuming a formerly headless run interactively must clear run.config.headless to false
    await recoverResumedRunState({
      store,
      workspaceManager: wm,
      config: { ...CONFIG, headless: false },
      run: store.getRun(run.id)!,
      router,
      watchdog,
      evaluator,
      emit: () => {},
      scheduleLaunch: () => {},
      scheduleWake: () => {},
    })
    expect(store.getRun(run.id)?.config['headless']).toBe(false)

    // Resuming interactively-persisted run with --headless must set run.config.headless to true
    await recoverResumedRunState({
      store,
      workspaceManager: wm,
      config: { ...CONFIG, headless: true },
      run: store.getRun(run.id)!,
      router,
      watchdog,
      evaluator,
      emit: () => {},
      scheduleLaunch: () => {},
      scheduleWake: () => {},
    })
    expect(store.getRun(run.id)?.config['headless']).toBe(true)
  })

  it('invokes onSolutionProposed during out-of-process WAL reconciliation so Lead solo-grind state resets symmetrically', async () => {
    const root = makeTempDir('sprawl-rec-solo-proposal-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'rec-solo-proposal', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'rec-solo-proposal',
      prompt: 'Build and test parser',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 4,
    })
    const wsA0 = await wm.createRootWorkspace('a0')
    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Child 1',
      angle: 'Build',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: join(root, 'a1'),
      scopedChannelId: channels.rootScoped.id,
    })

    const tracker = new LeadSoloGrindTracker({ store, runId: run.id })
    // Arm a solo-grind streak on Lead a0
    tracker.recordLeadTurnCompleted({
      hadError: false,
      spawnedInTurn: false,
      proposedInTurn: false,
      hasPendingUserQuestion: false,
    })
    expect(
      tracker.recordLeadTurnCompleted({
        hadError: false,
        spawnedInTurn: false,
        proposedInTurn: false,
        hasPendingUserQuestion: false,
      }),
    ).toBe(true)
    expect(tracker.getSnapshot().pendingNudge).toBe(true)

    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const watchdog = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        router,
        watchdog,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async () => {},
        },
      }),
    )

    const seenProposalAgents: string[] = []
    const handledEventIds = new Set<number>()

    // 1. Out-of-process child proposal (a1) invokes callback but must NOT reset a0's tracker
    const childProp = store.createProposal({
      runId: run.id,
      agentId: 'a1',
      summary: 'Child deliverable',
    })
    store.appendEvent({
      runId: run.id,
      agentId: 'a1',
      kind: 'solution_proposed',
      payload: { proposalId: childProp.id },
    })

    const afterChildId = await reconcileStoreEvents({
      runId: run.id,
      store,
      workspaceManager: wm,
      router,
      watchdog,
      evaluator,
      handledEventIds,
      lastProcessedEventId: 0,
      onSolutionProposed: (proposal) => {
        seenProposalAgents.push(proposal.agentId)
        if (proposal.agentId === 'a0') {
          tracker.reset()
        }
      },
      scheduleLaunch: () => {},
      terminatePruned: async () => {},
    })
    expect(seenProposalAgents).toEqual(['a1'])
    expect(tracker.getSnapshot().pendingNudge).toBe(true)
    expect(tracker.getSnapshot().consecutiveSoloTurns).toBe(2)

    // 2. Out-of-process Lead proposal (a0) invokes callback and resets Lead solo-grind tracker
    const leadProp = store.createProposal({
      runId: run.id,
      agentId: 'a0',
      summary: 'Lead verified deliverable',
    })
    store.appendEvent({
      runId: run.id,
      agentId: 'a0',
      kind: 'solution_proposed',
      payload: { proposalId: leadProp.id },
    })

    await reconcileStoreEvents({
      runId: run.id,
      store,
      workspaceManager: wm,
      router,
      watchdog,
      evaluator,
      handledEventIds,
      lastProcessedEventId: afterChildId,
      onSolutionProposed: (proposal) => {
        seenProposalAgents.push(proposal.agentId)
        if (proposal.agentId === 'a0') {
          tracker.reset()
        }
      },
      scheduleLaunch: () => {},
      terminatePruned: async () => {},
    })
    expect(seenProposalAgents).toEqual(['a1', 'a0'])
    expect(tracker.getSnapshot()).toEqual({
      consecutiveSoloTurns: 0,
      cumulativeSoloActiveMs: 0,
      lastNudgedSoloTurn: null,
      pendingNudge: false,
      suppressedForTrivialQa: false,
    })
  })
})
