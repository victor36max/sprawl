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
  UserQuestionRequestedEvent,
} from '@/mcp/types'
import { AgentRunner } from '@/orchestrator/agent-runner'
import {
  allocateChildAgentId,
  buildMcpHarnessPool,
  cancelRemainingNonTerminalAgents,
  completeWinningAgent,
  evaluateSwarmQuiescence,
  expandBranch,
  notifyParentOfChildStall,
  notifyParentOfSolutionProposal,
  recordMessageWatchdogProgress,
  recordWatchdogStallDetected,
  steerRun,
} from '@/orchestrator/controls'
import { publishDeliverableCheckpoint } from '@/orchestrator/deliverable-checkpoint'
import { ProposalEvaluator } from '@/orchestrator/evaluator'
import { ProfileHealthTracker } from '@/orchestrator/profile-health'
import { applyBranchCompletedEffects } from '@/orchestrator/recovery'
import { MessageRouter, wakeParentIfAllChildrenTerminal } from '@/orchestrator/router'
import { ConcurrencySemaphore, SemaphoreCancelledError } from '@/orchestrator/semaphore'
import { LeadSoloGrindTracker } from '@/orchestrator/solo-grind'
import {
  OrchestratorError,
  type CapKind,
  type LeadWaitingHumanReason,
  type OrchestratorEvent,
  type OrchestratorSteerTarget,
  type SwarmOrchestratorOptions,
} from '@/orchestrator/types'
import { dismissOpenUserQuestions } from '@/orchestrator/user-question'
import { SwarmWatchdog, type WatchdogStallDecision } from '@/orchestrator/watchdog'
import {
  LEAD_COORDINATOR_AGENT_ID,
  TERMINAL_AGENT_STATUSES,
  nowIso,
  type AgentRecord,
  type Clock,
  type MessageRecord,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import type { WorkspaceManager } from '@/workspace/manager'
import type { RepoPromotionStrategy } from '@/workspace/types'

export interface OrchestratorSubsystems {
  readonly semaphore: ConcurrencySemaphore
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly soloGrindTracker: LeadSoloGrindTracker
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
  readonly onUserQuestionPending?: () => void
}

export function createOrchestratorSubsystems(
  params: CreateOrchestratorSubsystemsParams,
): OrchestratorSubsystems {
  const { run, store, workspaceManager, drivers, config, options, clock } = params

  const semaphore = new ConcurrencySemaphore(run.maxConcurrent)
  const soloGrindTracker = new LeadSoloGrindTracker({
    store,
    runId: run.id,
    ...(options.soloGrind !== undefined ? { config: options.soloGrind } : {}),
    nowMs: params.nowMs,
  })
  const router = new MessageRouter({
    store,
    runId: run.id,
    onWakeAgent: (request) => {
      params.scheduleAgentWake(request.agentId, request.reason, request.priority)
    },
    consumeLeadDelegationNudge: () => soloGrindTracker.consumePendingNudge(),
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
    isHeadless: config.headless,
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
        if (event.parent.id === LEAD_COORDINATOR_AGENT_ID) {
          soloGrindTracker.reset()
        }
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
        if (event.proposal.agentId === LEAD_COORDINATOR_AGENT_ID) {
          soloGrindTracker.reset()
        }
        params.emit({
          type: 'proposal_created',
          runId: event.runId,
          timestamp: nowIso(clock),
          proposal: event.proposal,
        })
        notifyParentOfSolutionProposal(store, router, event.proposal)
        evaluator.triggerEvaluation(event.proposal)
      },
      onUserQuestionRequested: (event: UserQuestionRequestedEvent) => {
        params.markStoreEventHandled(
          'user_question_requested',
          (payload) => payload['questionId'] === event.question.id,
        )
        if (!event.autoProceeded && event.question.status === 'pending') {
          watchdog.setAwaitingHuman(LEAD_COORDINATOR_AGENT_ID, true)
          params.onUserQuestionPending?.()
        }
        params.emit({
          type: 'user_question_requested',
          runId: event.runId,
          timestamp: nowIso(clock),
          question: event.question,
          autoProceeded: event.autoProceeded,
        })
      },
    },
  })

  const mcpServer = new LocalMcpServer({
    service: toolService,
    defaultRunId: run.id,
    ...(options.mcpHost !== undefined ? { host: options.mcpHost } : {}),
    ...(options.mcpPort !== undefined ? { port: options.mcpPort } : {}),
  })

  const runnerExtraEnv: Readonly<Record<string, string>> = {
    ...options.env,
    SPRAWL_HEADLESS: config.headless ? '1' : '0',
  }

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
    extraEnv: runnerExtraEnv,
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
      onTurnStarted: (agentId) => {
        if (agentId === LEAD_COORDINATOR_AGENT_ID) {
          soloGrindTracker.recordLeadTurnStarted()
        }
        params.onTurnStarted?.(agentId)
      },
      onTurnCompleted: (info) => {
        if (info.agentId === LEAD_COORDINATOR_AGENT_ID) {
          soloGrindTracker.recordLeadTurnCompleted(info)
        }
      },
      onWakeIfAllChildrenTerminal: (agent) => {
        if (!params.isRunActive() || params.isAgentExpanding(agent.id)) {
          return false
        }
        const fresh = store.getAgent(agent.id)
        if (
          fresh === null ||
          fresh.status !== 'sleeping' ||
          watchdog.hasOpenProposalForAgent(fresh.id) ||
          (fresh.id === LEAD_COORDINATOR_AGENT_ID && watchdog.hasPendingUserQuestion())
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
    soloGrindTracker,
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
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly notifiedAllChildrenDoneParents: Set<string>
  readonly isBusy: () => boolean
  readonly lastProcessedEventId: number
  readonly handledEventIds: ReadonlySet<number>
  readonly continuousMode: boolean
  readonly reconcileOutOfProcessEvents: () => Promise<void>
  readonly scheduleLaunch: (agentId: string, resumed: boolean) => void
  readonly scheduleWake: (agentId: string, reason: string, priority: number) => void
  readonly handleWatchdogStall: (decision: WatchdogStallDecision) => Promise<void>
  readonly markBranchExhausted: (agentId: string) => void
  readonly requestQuiescenceCheck: () => void
  readonly finalizeOnExhaustion: (reason: string) => Promise<void>
  readonly onLeadAwaitingHuman: (reason?: LeadWaitingHumanReason) => void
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

  await evaluateSwarmQuiescence({
    runId,
    store,
    router: params.router,
    watchdog: params.watchdog,
    notifiedAllChildrenDoneParents: params.notifiedAllChildrenDoneParents,
    scheduleLaunch: params.scheduleLaunch,
    scheduleWake: params.scheduleWake,
    handleWatchdogStall: params.handleWatchdogStall,
    markBranchExhausted: params.markBranchExhausted,
    requestQuiescenceCheck: params.requestQuiescenceCheck,
    finalizeOnExhaustion: params.finalizeOnExhaustion,
    continuousMode: params.continuousMode,
    onLeadAwaitingHuman: params.onLeadAwaitingHuman,
  })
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

export interface RuntimeGuardrailPatch {
  readonly maxConcurrent?: number
  readonly maxAgents?: number
  readonly maxTimeMs?: number | null
  readonly maxCost?: number | null
}

export function applyRuntimeGuardrails(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly semaphore: ConcurrencySemaphore
  readonly watchdog: SwarmWatchdog
  readonly patch: RuntimeGuardrailPatch
}): RunRecord {
  const { runId, store, semaphore, watchdog, patch } = params
  const existing = store.getRun(runId)
  if (existing === null) {
    throw new OrchestratorError('INVALID_STATE', `Run "${runId}" not found`)
  }

  if (
    patch.maxConcurrent !== undefined &&
    (!Number.isInteger(patch.maxConcurrent) || patch.maxConcurrent < 1)
  ) {
    throw new OrchestratorError(
      'INVALID_CONFIG',
      `maxConcurrent must be an integer >= 1, received: ${String(patch.maxConcurrent)}`,
    )
  }
  if (
    patch.maxAgents !== undefined &&
    (!Number.isInteger(patch.maxAgents) || patch.maxAgents < 1)
  ) {
    throw new OrchestratorError(
      'INVALID_CONFIG',
      `maxAgents must be an integer >= 1, received: ${String(patch.maxAgents)}`,
    )
  }
  if (
    patch.maxTimeMs !== undefined &&
    patch.maxTimeMs !== null &&
    (!Number.isFinite(patch.maxTimeMs) || patch.maxTimeMs <= 0)
  ) {
    throw new OrchestratorError(
      'INVALID_CONFIG',
      `maxTimeMs must be a positive finite number or null, received: ${String(patch.maxTimeMs)}`,
    )
  }
  if (
    patch.maxCost !== undefined &&
    patch.maxCost !== null &&
    (!Number.isFinite(patch.maxCost) || patch.maxCost <= 0)
  ) {
    throw new OrchestratorError(
      'INVALID_CONFIG',
      `maxCost must be a positive finite number or null, received: ${String(patch.maxCost)}`,
    )
  }

  const nextConfig: Record<string, unknown> = { ...existing.config }
  if (patch.maxTimeMs !== undefined) {
    nextConfig['maxTimeMs'] = patch.maxTimeMs
  }
  if (patch.maxCost !== undefined) {
    nextConfig['maxCost'] = patch.maxCost
  }

  const updated = store.updateRunConfig(runId, {
    ...(patch.maxAgents !== undefined ? { maxAgents: patch.maxAgents } : {}),
    ...(patch.maxConcurrent !== undefined ? { maxConcurrent: patch.maxConcurrent } : {}),
    config: nextConfig,
  })

  if (patch.maxConcurrent !== undefined) {
    semaphore.setMaxConcurrent(patch.maxConcurrent)
  }
  if (patch.maxTimeMs !== undefined || patch.maxCost !== undefined) {
    watchdog.updateCaps({
      ...(patch.maxTimeMs !== undefined ? { maxTimeMs: patch.maxTimeMs } : {}),
      ...(patch.maxCost !== undefined ? { maxCostUsd: patch.maxCost } : {}),
    })
  }

  store.appendEvent({
    runId,
    agentId: null,
    kind: 'guardrails_updated',
    payload: {
      maxConcurrent: updated.maxConcurrent,
      maxAgents: updated.maxAgents,
      maxTimeMs: watchdog.getMaxTimeMs() ?? null,
      maxCost: watchdog.getMaxCostUsd() ?? null,
    },
  })

  return updated
}

export function finalizeHaltedRunState(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly watchdog: SwarmWatchdog
  readonly runStatus: RunRecord['status']
  readonly excludeAgentId?: string | null
  readonly winnerProposalId?: string
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
}): void {
  if (params.winnerProposalId !== undefined) {
    const winningProposal = params.store.getProposal(params.winnerProposalId)
    const completedIds = new Set<string>()
    if (params.excludeAgentId !== undefined && params.excludeAgentId !== null) {
      completedIds.add(params.excludeAgentId)
    }
    if (winningProposal !== null && winningProposal.sourceAgentId !== null) {
      completedIds.add(winningProposal.sourceAgentId)
    }
    for (const id of completedIds) {
      completeWinningAgent({
        runId: params.runId,
        store: params.store,
        winnerAgentId: id,
        ...(params.clock !== undefined ? { clock: params.clock } : {}),
        emit: params.emit,
      })
    }
    params.store.setRunWinnerProposal(params.runId, params.winnerProposalId)
  }
  dismissOpenUserQuestions({
    runId: params.runId,
    store: params.store,
    reason: `run_${params.runStatus}`,
    watchdog: params.watchdog,
    ...(params.clock !== undefined ? { clock: params.clock } : {}),
    emit: params.emit,
  })
  cancelRemainingNonTerminalAgents({
    runId: params.runId,
    store: params.store,
    ...(params.excludeAgentId !== undefined ? { excludeAgentId: params.excludeAgentId } : {}),
    ...(params.clock !== undefined ? { clock: params.clock } : {}),
    emit: params.emit,
  })
  params.store.updateRunStatus(params.runId, params.runStatus)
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

export function finalizePausedRunState(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly watchdog: SwarmWatchdog
  readonly hasDelivered: boolean
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
}): void {
  params.store.resetOrphanedRunningAgents(params.runId, { recordEvent: true })
  if (params.hasDelivered) {
    dismissOpenUserQuestions({
      runId: params.runId,
      store: params.store,
      reason: 'run_completed',
      watchdog: params.watchdog,
      ...(params.clock !== undefined ? { clock: params.clock } : {}),
      emit: params.emit,
    })
    params.store.updateRunStatus(params.runId, 'completed')
  }
}

export function steerActiveRun(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly target: OrchestratorSteerTarget
  readonly message: string
  readonly leadWaitingHumanReason: LeadWaitingHumanReason | null
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly clearLeadWaitingHuman: () => void
  readonly onLeadHumanMessage?: (message: string) => void
  readonly requestQuiescenceCheck: () => void
  readonly scheduleWake: (agentId: string, reason: string, priority: number) => void
}): MessageRecord {
  const hadPendingQuestion =
    params.leadWaitingHumanReason === 'user_question' ||
    params.store.getPendingUserQuestion(params.runId) !== null
  const targetsLead =
    params.target.scope === 'global' ||
    (params.target.scope === 'agent' && params.target.agentId === LEAD_COORDINATOR_AGENT_ID)
  if (targetsLead) {
    params.onLeadHumanMessage?.(params.message)
  }
  const posted = steerRun({
    runId: params.runId,
    store: params.store,
    router: params.router,
    watchdog: params.watchdog,
    target: params.target,
    message: params.message,
    ...(params.clock !== undefined ? { clock: params.clock } : {}),
    emit: params.emit,
    scheduleWake: params.scheduleWake,
  })
  if (targetsLead || hadPendingQuestion) {
    params.clearLeadWaitingHuman()
    if (hadPendingQuestion && !targetsLead) {
      params.requestQuiescenceCheck()
    }
  }
  return posted
}

export function prepareSleepingAgentForWake(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly agentId: string
  readonly isBusyOrQueued: boolean
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => boolean | void
}): boolean {
  const agent = params.store.getAgent(params.agentId)
  if (
    agent === null ||
    agent.status === 'running' ||
    TERMINAL_AGENT_STATUSES.has(agent.status) ||
    params.isBusyOrQueued
  ) {
    return false
  }
  if (agent.status === 'sleeping') {
    const queued = params.store.transitionAgentStatus(params.agentId, 'queued')
    params.emit({
      type: 'agent_status_changed',
      runId: params.runId,
      timestamp: nowIso(params.clock),
      agent: queued,
      previousStatus: 'sleeping',
    })
  }
  return true
}

export function clearCompletedAgentQueues(params: {
  readonly agentId: string
  readonly reason: string
  readonly semaphore: ConcurrencySemaphore
  readonly router: MessageRouter
  readonly runner: AgentRunner
  readonly scheduledAgents: Set<string>
  readonly pendingWakeAgents: Set<string>
  readonly scheduleTeardown?: boolean
}): void {
  params.semaphore.cancelQueued(params.agentId, params.reason)
  params.scheduledAgents.delete(params.agentId)
  params.pendingWakeAgents.delete(params.agentId)
  params.router.clearAgent(params.agentId)
  if (params.scheduleTeardown !== false) {
    params.runner.scheduleCompletedSessionTeardown(params.agentId)
  }
}

export async function stopCompletedAgentSubtree(params: {
  readonly agentIds: readonly string[]
  readonly reason: string
  readonly semaphore: ConcurrencySemaphore
  readonly router: MessageRouter
  readonly runner: AgentRunner
  readonly scheduledAgents: Set<string>
  readonly pendingWakeAgents: Set<string>
}): Promise<void> {
  for (const agentId of params.agentIds) {
    clearCompletedAgentQueues({
      ...params,
      agentId,
      scheduleTeardown: false,
    })
  }
  // Intentionally preserve workspaces and #findings for synthesis (unlike prune_branch).
  await Promise.allSettled(params.agentIds.map((id) => params.runner.stopAgent(id, 'SIGTERM')))
}
