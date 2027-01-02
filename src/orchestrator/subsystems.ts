import type { CliDriver, HarnessKind } from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import { LocalMcpServer } from '@/mcp/server'
import { SprawlToolService } from '@/mcp/tool-service'
import type {
  BranchCompletedEvent,
  BranchPrunedEvent,
  ChildrenSpawnedEvent,
  MessagePostedEvent,
  SolutionProposedEvent,
  SpawnChildSpec,
  SpawnChildrenToolResult,
} from '@/mcp/types'
import { AgentRunner } from '@/orchestrator/agent-runner'
import {
  allocateChildAgentId,
  buildMcpHarnessPool,
  expandBranch,
  notifyParentOfChildStall,
  notifyParentOfSolutionProposal,
  recordMessageWatchdogProgress,
  recordWatchdogStallDetected,
} from '@/orchestrator/controls'
import { publishDeliverableCheckpoint } from '@/orchestrator/conversation'
import { ProposalEvaluator } from '@/orchestrator/evaluator'
import { ProfileHealthTracker } from '@/orchestrator/profile-health'
import { applyBranchCompletedEffects } from '@/orchestrator/recovery'
import { MessageRouter, wakeParentIfAllChildrenTerminal } from '@/orchestrator/router'
import { ConcurrencySemaphore, SemaphoreCancelledError } from '@/orchestrator/semaphore'
import type {
  CapKind,
  LeadWaitingHumanReason,
  OrchestratorEvent,
  SwarmOrchestratorOptions,
} from '@/orchestrator/types'
import { SwarmWatchdog, type WatchdogStallDecision } from '@/orchestrator/watchdog'
import {
  LEAD_COORDINATOR_AGENT_ID,
  nowIso,
  type AgentRecord,
  type Clock,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import type { WorkspaceManager } from '@/workspace/manager'
import type { RepoPromotionStrategy } from '@/workspace/types'

export interface OrchestratorSubsystems {
  readonly semaphore: ConcurrencySemaphore
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly profileHealth: ProfileHealthTracker
  readonly evaluator: ProposalEvaluator
  readonly toolService: SprawlToolService
  readonly mcpServer: LocalMcpServer
  readonly runner: AgentRunner
}

export interface CreateOrchestratorSubsystemsParams {
  readonly run: RunRecord
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly drivers: ReadonlyMap<HarnessKind, CliDriver>
  readonly config: ResolvedRunConfig
  readonly options: SwarmOrchestratorOptions
  readonly signal: AbortSignal
  readonly startedAtMs: number
  readonly nowMs: () => number
  readonly continuousMode?: boolean
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly isRunActive: () => boolean
  readonly isAgentExpanding: (agentId: string) => boolean
  readonly scheduleAgentWake: (agentId: string, reason: string, priority: number) => void
  readonly requestQuiescenceCheck: () => void
  readonly triggerImmediateResolution: (params: {
    readonly proposalId: string
    readonly outcome: 'solved' | 'accepted'
    readonly stopReason: string
    readonly promotionStrategy?: RepoPromotionStrategy
    readonly outputDir?: string
  }) => Promise<void>
  readonly markStoreEventHandled: (
    kind: string,
    matches: (payload: Readonly<Record<string, unknown>>) => boolean,
  ) => void
  readonly pendingSpawnSourceByParent: Map<string, 'manual' | 'watchdog'>
  readonly notifiedAllChildrenDoneParents: Set<string>
  readonly scheduleAgentLaunch: (
    agentId: string,
    options: { readonly resumed: boolean; readonly priority: number },
  ) => void
  readonly terminateAndCleanupPrunedAgents: (
    agentIds: readonly string[],
    reason: string,
  ) => Promise<void>
  readonly stopCompletedAgents: (agentIds: readonly string[], reason: string) => Promise<void>
  readonly clearCompletedAgentState: (agentId: string, reason: string) => void
  readonly reconcileOutOfProcessEvents: () => Promise<void>
  readonly checkAndHandleRunCaps: () => Promise<boolean>
  readonly handleWatchdogStall: (decision: WatchdogStallDecision) => Promise<void>
  readonly handleAgentFailed: (agent: AgentRecord, detail: string) => Promise<void>
  readonly onTurnStarted?: (agentId: string) => void
}

export function createOrchestratorSubsystems(
  params: CreateOrchestratorSubsystemsParams,
): OrchestratorSubsystems {
  const { run, store, workspaceManager, drivers, config, options, clock } = params

  const semaphore = new ConcurrencySemaphore(run.maxConcurrent)
  const router = new MessageRouter({
    store,
    runId: run.id,
    onWakeAgent: (request) => {
      params.scheduleAgentWake(request.agentId, request.reason, request.priority)
    },
  })
  const continuousMode = params.continuousMode === true
  const watchdog = new SwarmWatchdog({
    store,
    runId: run.id,
    ...(options.watchdog !== undefined ? { config: options.watchdog } : {}),
    ...(config.maxTimeMs !== undefined ? { maxTimeMs: config.maxTimeMs } : {}),
    ...(config.maxCost !== undefined ? { maxCostUsd: config.maxCost } : {}),
    startedAtMs: params.startedAtMs,
    nowMs: params.nowMs,
    isAgentInTurn: (agentId) => router.isInTurn(agentId),
    continuousMode,
  })
  const profileHealth = ProfileHealthTracker.fromStore(store, run.id)

  const evaluator = new ProposalEvaluator({
    runId: run.id,
    store,
    router,
    watchdog,
    continuousMode,
    ...(clock !== undefined ? { clock } : {}),
    callbacks: {
      emit: params.emit,
      isRunActive: params.isRunActive,
      onScheduleWake: params.scheduleAgentWake,
      onRequestQuiescenceCheck: params.requestQuiescenceCheck,
      onImmediateWinner: params.triggerImmediateResolution,
    },
  })

  const toolService = new SprawlToolService({
    store,
    harnessPool: buildMcpHarnessPool(config),
    getUnhealthyProfiles: () => profileHealth.getUnhealthyProfiles(),
    childIdFactory: (parent, index) => allocateChildAgentId(store, parent, index),
    callbacks: {
      createChildWorkspace: async (request) => {
        const workspace = await workspaceManager.createChildWorkspace(
          request.parent.id,
          request.childId,
        )
        return workspace.path
      },
      cleanupChildWorkspace: async (request) => {
        await workspaceManager.removeAgentWorkspace(request.childId)
      },
      inspectAgentDiff: (agentId) => workspaceManager.inspectAgentDiff(agentId),
      inspectAgentPatch: (agentId, inspectOpts) =>
        workspaceManager.inspectAgentPatch(agentId, inspectOpts),
      applyPatchToAgentWorkspace: (targetAgentId, patch, applyOpts) =>
        workspaceManager.applyPatchToAgentWorkspace(targetAgentId, patch, applyOpts),
      inspectAgentSandbox: (agentId, inspectOpts) =>
        workspaceManager.inspectAgentSandbox(agentId, inspectOpts),
      cherryPickAgentSandbox: (sourceAgentId, targetAgentId, pickOpts) =>
        workspaceManager.cherryPickAgentSandbox(sourceAgentId, targetAgentId, pickOpts),
      inspectAgentShared: (agentId, inspectOpts) =>
        workspaceManager.inspectAgentShared(agentId, inspectOpts),
      cherryPickAgentShared: (sourceAgentId, targetAgentId, pickOpts) =>
        workspaceManager.cherryPickAgentShared(sourceAgentId, targetAgentId, pickOpts),
      snapshotAgentWorkspace: (agentId) => workspaceManager.snapshotParent(agentId),
      onBranchCherryPicked: (event) => {
        params.markStoreEventHandled(
          'branch_cherry_picked',
          (payload) =>
            payload['sourceAgentId'] === event.sourceAgentId &&
            payload['targetAgentId'] === event.targetAgentId,
        )
        watchdog.recordProgress(event.targetAgentId)
      },
      terminateAgentSubtree: async (agentIds, reason) => {
        params.markStoreEventHandled('branch_pruned', (payload) => {
          const pruned = payload['prunedAgentIds']
          return (
            payload['reason'] === reason &&
            Array.isArray(pruned) &&
            pruned.length === agentIds.length &&
            agentIds.every((id) => pruned.includes(id))
          )
        })
        await params.terminateAndCleanupPrunedAgents(agentIds, reason)
      },
      stopCompletedAgentSubtree: async (agentIds, reason) => {
        params.markStoreEventHandled('branch_completed', (payload) => {
          const completed = payload['completedAgentIds']
          return Array.isArray(completed) && agentIds.every((id) => completed.includes(id))
        })
        await params.stopCompletedAgents(agentIds, reason)
      },
      onMessagePosted: (event: MessagePostedEvent) => {
        params.markStoreEventHandled(
          'message_posted',
          (payload) => payload['messageId'] === event.message.id,
        )
        params.emit({
          type: 'message_posted',
          runId: event.runId,
          timestamp: nowIso(clock),
          message: event.message,
          channelKind: event.channel.kind,
          channelName: event.channel.name,
        })
        recordMessageWatchdogProgress(
          store,
          watchdog,
          event.channel,
          event.agentId,
          event.message.body,
        )
        router.routeMessagePosted({
          channel: event.channel,
          message: event.message,
          senderAgentId: event.agentId,
        })
      },
      onChildrenSpawned: (event: ChildrenSpawnedEvent) => {
        const firstChildId = event.children[0]?.id
        params.markStoreEventHandled(
          'children_spawned',
          (payload) =>
            payload['parentId'] === event.parent.id &&
            Array.isArray(payload['childIds']) &&
            (firstChildId === undefined || payload['childIds'].includes(firstChildId)),
        )
        router.markSpawnedChildrenInTurn(event.parent.id)
        watchdog.recordProgress(event.parent.id)
        params.notifiedAllChildrenDoneParents.delete(event.parent.id)
        const source = params.pendingSpawnSourceByParent.get(event.parent.id) ?? 'agent'
        params.pendingSpawnSourceByParent.delete(event.parent.id)
        params.emit({
          type: 'children_spawned',
          runId: event.runId,
          timestamp: nowIso(clock),
          parentId: event.parent.id,
          scopedChannelId: event.scopedChannel.id,
          children: event.children,
          source,
        })
        for (const child of event.children) {
          params.markStoreEventHandled(
            'agent_spawned',
            (payload) => payload['agentId'] === child.id && payload['parentId'] === event.parent.id,
          )
          const crossVendor = event.crossVendorByAgentId?.[child.id]
          params.emit({
            type: 'agent_spawned',
            runId: event.runId,
            timestamp: nowIso(clock),
            agent: child,
            ...(crossVendor !== undefined ? { crossVendor } : {}),
          })
          params.scheduleAgentLaunch(child.id, { resumed: false, priority: 0 })
        }
      },
      onBranchPruned: (event: BranchPrunedEvent) => {
        params.markStoreEventHandled(
          'branch_pruned',
          (payload) =>
            payload['targetAgentId'] === event.targetAgentId && payload['reason'] === event.reason,
        )
        if (event.parentAgentId !== null) {
          watchdog.recordCoordinatorProgress(event.parentAgentId)
        }
        params.emit({
          type: 'branch_pruned',
          runId: event.runId,
          timestamp: nowIso(clock),
          parentAgentId: event.parentAgentId,
          targetAgentId: event.targetAgentId,
          prunedAgentIds: event.prunedAgents.map((agent) => agent.id),
          reason: event.reason,
        })
        params.requestQuiescenceCheck()
      },
      onBranchCompleted: (event: BranchCompletedEvent) => {
        params.markStoreEventHandled(
          'branch_completed',
          (payload) =>
            payload['targetAgentId'] === event.targetAgentId &&
            payload['callerAgentId'] === event.callerAgentId,
        )
        if (event.callerAgentId === event.targetAgentId) {
          params.clearCompletedAgentState(
            event.callerAgentId,
            event.summary ?? `Branch ${event.targetAgentId} completed`,
          )
        }
        applyBranchCompletedEffects({
          runId: event.runId,
          store,
          router,
          watchdog,
          callerAgentId: event.callerAgentId,
          parentAgentId: event.parentAgentId,
          targetAgentId: event.targetAgentId,
          completedAgents: event.completedAgents,
          previousStatuses: event.previousStatuses,
          summary: event.summary,
          ...(clock !== undefined ? { clock } : {}),
          emit: params.emit,
          notifiedAllChildrenDoneParents: params.notifiedAllChildrenDoneParents,
          scheduleWake: params.scheduleAgentWake,
          onRequestQuiescenceCheck: params.requestQuiescenceCheck,
        })
      },
      onSolutionProposed: (event: SolutionProposedEvent) => {
        params.markStoreEventHandled(
          'solution_proposed',
          (payload) => payload['proposalId'] === event.proposal.id,
        )
        watchdog.recordProposalSubmitted(event.proposal.agentId)
        params.emit({
          type: 'proposal_created',
          runId: event.runId,
          timestamp: nowIso(clock),
          proposal: event.proposal,
        })
        notifyParentOfSolutionProposal(store, router, event.proposal)
        evaluator.triggerEvaluation(event.proposal)
      },
    },
  })

  const mcpServer = new LocalMcpServer({
    service: toolService,
    defaultRunId: run.id,
    ...(options.mcpHost !== undefined ? { host: options.mcpHost } : {}),
    ...(options.mcpPort !== undefined ? { port: options.mcpPort } : {}),
  })

  const runner = new AgentRunner({
    runId: run.id,
    store,
    workspaceManager,
    drivers,
    config,
    semaphore,
    router,
    watchdog,
    profileHealth,
    ...(options.ctlBinDir !== undefined ? { ctlBinDir: options.ctlBinDir } : {}),
    ...(options.env !== undefined ? { extraEnv: options.env } : {}),
    ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
    ...(options.completedSelfStopGraceMs !== undefined
      ? { completedSelfStopGraceMs: options.completedSelfStopGraceMs }
      : {}),
    ...(clock !== undefined ? { clock } : {}),
    callbacks: {
      emit: params.emit,
      getMcpEndpointUrl: (agentId) => mcpServer.getAgentEndpointUrl(agentId, run.id),
      isRunActive: params.isRunActive,
      isAgentExpanding: params.isAgentExpanding,
      onReconcileStore: params.reconcileOutOfProcessEvents,
      onCheckRunCaps: params.checkAndHandleRunCaps,
      onStallDetected: params.handleWatchdogStall,
      onAgentFailed: params.handleAgentFailed,
      onAgentSlept: params.requestQuiescenceCheck,
      ...(params.onTurnStarted !== undefined ? { onTurnStarted: params.onTurnStarted } : {}),
      onWakeIfAllChildrenTerminal: (agent) => {
        if (!params.isRunActive() || params.isAgentExpanding(agent.id)) {
          return false
        }
        const fresh = store.getAgent(agent.id)
        if (
          fresh === null ||
          fresh.status !== 'sleeping' ||
          watchdog.hasOpenProposalForAgent(fresh.id)
        ) {
          return false
        }
        const woke = wakeParentIfAllChildrenTerminal({
          store,
          router,
          parent: fresh,
          notifiedAllChildrenDoneParents: params.notifiedAllChildrenDoneParents,
          scheduleWake: params.scheduleAgentWake,
        })
        if (woke) {
          watchdog.recordCoordinatorProgress(fresh.id)
        }
        return woke
      },
      onSessionExited: params.requestQuiescenceCheck,
      onScheduleWake: params.scheduleAgentWake,
    },
  })

  return {
    semaphore,
    router,
    watchdog,
    profileHealth,
    evaluator,
    toolService,
    mcpServer,
    runner,
  }
}

export async function dispatchWatchdogStallDecision(params: {
  readonly runId: string | null
  readonly store: SprawlStore
  readonly semaphore: ConcurrencySemaphore
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly decision: WatchdogStallDecision
  readonly expandingAgentIds: Set<string>
  readonly activeExpansions: Set<Promise<void>>
  readonly signal: AbortSignal
  readonly clock?: Clock
  readonly isRunActive: () => boolean
  readonly emit: (event: OrchestratorEvent) => void
  readonly hasLiveSession: (agentId: string) => boolean
  readonly stopAgent: (agentId: string) => Promise<void>
  readonly scheduleWake: (agentId: string, reason: string, priority: number) => void
  readonly expandAgent: (agentId: string) => Promise<unknown>
  readonly markBranchExhausted: (agentId: string, awaitStop?: boolean) => Promise<void>
  readonly requestQuiescenceCheck: () => void
  readonly trackBackgroundTask: (task: Promise<void>) => void
}): Promise<void> {
  const { runId, store, semaphore, router, watchdog, decision } = params
  if (runId === null || !params.isRunActive()) {
    return
  }

  recordWatchdogStallDetected({
    runId,
    store,
    decision,
    ...(params.clock !== undefined ? { clock: params.clock } : {}),
    emit: params.emit,
  })

  if (decision.action === 'wake_parent' && decision.parentAgentId !== null) {
    watchdog.recordCoordinatorProgress(decision.parentAgentId)
    await notifyParentOfChildStall({
      runId,
      store,
      semaphore,
      router,
      child: decision.agent,
      parentAgentId: decision.parentAgentId,
      reason: decision.reason,
      detail: decision.detail,
      ...(params.clock !== undefined ? { clock: params.clock } : {}),
      emit: params.emit,
      hasLiveSession: params.hasLiveSession,
      stopAgent: params.stopAgent,
      isRunActive: params.isRunActive,
      scheduleWake: params.scheduleWake,
    })
    return
  }

  if (decision.action === 'auto_expand') {
    if (params.expandingAgentIds.has(decision.agent.id)) {
      return
    }
    params.expandingAgentIds.add(decision.agent.id)
    const expansion = (async () => {
      try {
        watchdog.recordAutoExpansion(decision.agent.id)
        await params.expandAgent(decision.agent.id)
      } catch {
        if (!params.isRunActive() || params.signal.aborted) {
          return
        }
        await params.markBranchExhausted(decision.agent.id, true)
      }
    })().finally(() => {
      params.expandingAgentIds.delete(decision.agent.id)
      params.activeExpansions.delete(expansion)
      params.requestQuiescenceCheck()
    })
    params.activeExpansions.add(expansion)
    params.trackBackgroundTask(expansion)
    return
  }

  await params.markBranchExhausted(decision.agent.id, decision.reason === 'time_budget_exceeded')
  params.requestQuiescenceCheck()
}

export function runTrackedAgentExpansion(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly drivers: ReadonlyMap<HarnessKind, CliDriver>
  readonly config: ResolvedRunConfig
  readonly options: SwarmOrchestratorOptions
  readonly semaphore: ConcurrencySemaphore
  readonly scheduledAgents: Set<string>
  readonly pendingWakeAgents: Set<string>
  readonly expandingAgentIds: Set<string>
  readonly activeExpansions: Set<Promise<void>>
  readonly pendingSpawnSourceByParent: Map<string, 'manual' | 'watchdog'>
  readonly toolService: SprawlToolService
  readonly profileHealth: ProfileHealthTracker
  readonly signal: AbortSignal
  readonly clock?: Clock
  readonly agentId: string
  readonly customChildren?: readonly SpawnChildSpec[]
  readonly source: 'manual' | 'watchdog'
  readonly emit: (event: OrchestratorEvent) => void
  readonly emitCapReached: (cap: CapKind, detail: string) => void
  readonly stopRunningAgent: (id: string) => Promise<void>
}): Promise<SpawnChildrenToolResult> {
  const { agentId, expandingAgentIds, activeExpansions } = params
  const addedExpanding = !expandingAgentIds.has(agentId)
  if (addedExpanding) {
    expandingAgentIds.add(agentId)
  }
  const promise = expandBranch({
    runId: params.runId,
    store: params.store,
    workspaceManager: params.workspaceManager,
    drivers: params.drivers,
    config: params.config,
    semaphore: params.semaphore,
    scheduledAgents: params.scheduledAgents,
    pendingWakeAgents: params.pendingWakeAgents,
    toolService: params.toolService,
    agentId,
    ...(params.customChildren !== undefined ? { customChildren: params.customChildren } : {}),
    source: params.source,
    ...(params.options.synthesizeChildren !== undefined
      ? { customSynthesizer: params.options.synthesizeChildren }
      : {}),
    ...(params.options.watchdog?.synthesizerTimeoutMs !== undefined
      ? { synthesizerTimeoutMs: params.options.watchdog.synthesizerTimeoutMs }
      : {}),
    profileHealth: params.profileHealth,
    signal: params.signal,
    ...(params.clock !== undefined ? { clock: params.clock } : {}),
    emit: params.emit,
    emitCapReached: params.emitCapReached,
    stopRunningAgent: params.stopRunningAgent,
    onBeforeSpawn: (id, src) => params.pendingSpawnSourceByParent.set(id, src),
    onAfterSpawn: (id) => params.pendingSpawnSourceByParent.delete(id),
  })
  const tracked = promise.then(
    () => undefined,
    () => undefined,
  )
  activeExpansions.add(tracked)
  return promise.finally(() => {
    if (addedExpanding) {
      expandingAgentIds.delete(agentId)
    }
    activeExpansions.delete(tracked)
  })
}

export async function runOrchestratorWatchdogTick(params: {
  readonly isRunActive: () => boolean
  readonly store: SprawlStore
  readonly runner: AgentRunner
  readonly watchdog: SwarmWatchdog
  readonly stopWatchdogTimer: () => void
  readonly reconcileOutOfProcessEvents: () => Promise<void>
  readonly emitCapReached: (cap: CapKind, detail: string) => void
  readonly finalizeOnCapOrExhaustion: (reason: string) => Promise<void>
  readonly handleWatchdogStall: (decision: WatchdogStallDecision) => Promise<void>
  readonly requestQuiescenceCheck: () => void
}): Promise<void> {
  if (!params.isRunActive()) {
    return
  }
  if (!params.store.isOpen) {
    params.stopWatchdogTimer()
    return
  }
  try {
    let reconciledCleanly = true
    await params.reconcileOutOfProcessEvents().catch(() => {
      reconciledCleanly = false
    })
    if (!params.isRunActive() || !params.store.isOpen) {
      return
    }
    params.runner.reconcileCompletedLiveSessions()
    const sweep = params.watchdog.sweep()
    if (sweep.capViolation !== null) {
      params.emitCapReached(sweep.capViolation.cap, sweep.capViolation.detail)
      await params.finalizeOnCapOrExhaustion(sweep.capViolation.detail)
      return
    }
    for (const stall of sweep.stalls) {
      await params.handleWatchdogStall(stall)
    }
    if (reconciledCleanly) {
      params.requestQuiescenceCheck()
    }
  } catch {
    if (!params.store.isOpen) {
      params.stopWatchdogTimer()
    }
  }
}

export async function runOrchestratorQuiescencePass(params: {
  readonly runId: string | null
  readonly isRunActive: () => boolean
  readonly store: SprawlStore
  readonly isBusy: () => boolean
  readonly lastProcessedEventId: number
  readonly handledEventIds: ReadonlySet<number>
  readonly reconcileOutOfProcessEvents: () => Promise<void>
  readonly evaluateQuiescence: (runId: string) => Promise<void>
}): Promise<void> {
  const { runId, isRunActive, store, isBusy } = params
  if (runId === null || !isRunActive()) {
    return
  }
  const run = store.getRun(runId)
  if (run === null || run.status !== 'running' || isBusy()) {
    return
  }

  const unreconciledEvents = store.listEvents(runId, {
    afterId: params.lastProcessedEventId,
  })
  if (unreconciledEvents.some((event) => !params.handledEventIds.has(event.id))) {
    void params.reconcileOutOfProcessEvents().catch(() => {})
    return
  }

  await params.evaluateQuiescence(runId)
}

export async function runQueuedAgentSlot(params: {
  readonly agentId: string
  readonly trackingSet: Set<string>
  readonly priority: number
  readonly resumed: boolean
  readonly isWake: boolean
  readonly semaphore: ConcurrencySemaphore
  readonly signal: AbortSignal
  readonly store: SprawlStore
  readonly runner: AgentRunner
  readonly expandingAgentIds: ReadonlySet<string>
  readonly isRunActive: () => boolean
  readonly onBeforeLeadStart: () => void
  readonly requestQuiescenceCheck: () => void
}): Promise<void> {
  const { agentId, trackingSet, priority, resumed, isWake, semaphore } = params
  try {
    await semaphore.acquire(agentId, { priority, signal: params.signal })
  } catch (error) {
    if (error instanceof SemaphoreCancelledError) {
      return
    }
    throw error
  } finally {
    trackingSet.delete(agentId)
  }

  if (!params.isRunActive() || params.expandingAgentIds.has(agentId)) {
    semaphore.release(agentId)
    return
  }

  const fresh = params.store.getAgent(agentId)
  if (fresh === null || fresh.status !== 'queued') {
    semaphore.release(agentId)
    return
  }

  if (agentId === LEAD_COORDINATOR_AGENT_ID) {
    params.onBeforeLeadStart()
  }

  let startedTurn = false
  try {
    startedTurn = await params.runner.startOrWakeAgent(agentId, { resumed, isWake })
  } catch (error) {
    semaphore.release(agentId)
    throw error
  }
  if (!startedTurn) {
    params.requestQuiescenceCheck()
  }
}

export async function teardownOrchestratorRuntime(params: {
  readonly reason: string
  readonly stopWatchdogTimer: () => void
  readonly semaphore: ConcurrencySemaphore
  readonly runner: AgentRunner
  readonly evaluator: ProposalEvaluator
  readonly activeTasks: ReadonlySet<Promise<void>>
  readonly activeExpansions: ReadonlySet<Promise<void>>
  readonly waitForReconcileIdle: () => Promise<void>
  readonly mcpServer: LocalMcpServer | null
}): Promise<void> {
  params.stopWatchdogTimer()
  params.semaphore.cancelAllQueued(params.reason)
  await params.runner.stopAll('SIGTERM').catch(() => {})
  await params.evaluator.waitForAll().catch(() => {})
  await Promise.allSettled([
    ...params.activeTasks,
    ...params.activeExpansions,
    params.waitForReconcileIdle(),
  ])
  await params.mcpServer?.close().catch(() => {})
}

export async function runContinuousDeliverableResolution(params: {
  readonly runId: string
  readonly proposalId: string
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly checkpointNumber: number
  readonly promotionStrategy: RepoPromotionStrategy
  readonly outputDir?: string
  readonly overwritePromotion: boolean
  readonly startedAtMs: number
  readonly nowMs: () => number
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly scheduleWake: (agentId: string, reason: string, priority: number) => void
  readonly setLeadWaitingHuman: (reason: LeadWaitingHumanReason) => void
}): Promise<{ readonly handled: boolean; readonly ok: boolean }> {
  const winningProposal = params.store.getProposal(params.proposalId)
  const winnerAgentId = winningProposal?.agentId ?? null
  if (winningProposal === null || winnerAgentId === null) {
    return { handled: false, ok: false }
  }
  const run = params.store.getRun(params.runId)
  const winnerAgent = params.store.getAgent(winnerAgentId)
  if (run === null || winnerAgent === null) {
    return { handled: false, ok: false }
  }
  const res = await publishDeliverableCheckpoint({
    runId: run.id,
    store: params.store,
    workspaceManager: params.workspaceManager,
    router: params.router,
    watchdog: params.watchdog,
    run,
    proposal: winningProposal,
    agent: winnerAgent,
    checkpointNumber: params.checkpointNumber,
    promotionStrategy: params.promotionStrategy,
    ...(params.outputDir !== undefined ? { outputDir: params.outputDir } : {}),
    overwritePromotion: params.overwritePromotion,
    startedAtMs: params.startedAtMs,
    nowMs: params.nowMs,
    ...(params.clock !== undefined ? { clock: params.clock } : {}),
    emit: params.emit,
    scheduleWake: params.scheduleWake,
    setLeadWaitingHuman: params.setLeadWaitingHuman,
  })
  return { handled: true, ok: res.ok }
}
