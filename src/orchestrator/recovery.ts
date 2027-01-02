import { formatErrorMessage } from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import { DEFAULT_HEADLESS_ASSUMPTION } from '@/mcp/user-question-tools'
import {
  notifyParentOfSolutionProposal,
  recordMessageWatchdogProgress,
} from '@/orchestrator/controls'
import type { ProposalEvaluator } from '@/orchestrator/evaluator'
import { collectChannelMessagesByName } from '@/orchestrator/finalizer'
import type { ProfileHealthTracker } from '@/orchestrator/profile-health'
import {
  LEAD_COORDINATOR_AGENT_ID,
  LEAD_COORDINATOR_ANGLE,
  LEAD_COORDINATOR_HYPOTHESIS,
} from '@/orchestrator/prompts'
import { wakeParentIfAllChildrenTerminal, type MessageRouter } from '@/orchestrator/router'
import { OrchestratorError, type OrchestratorEvent } from '@/orchestrator/types'
import { formatHeadlessResumeQuestionPrompt } from '@/orchestrator/user-question'
import {
  collectExcludedProposalIds,
  isProposalClosedForRun,
  isUnacceptedLegacyNumericWinner,
  type SwarmWatchdog,
} from '@/orchestrator/watchdog'
import {
  DEFAULT_CHANNEL_NAMES,
  TERMINAL_AGENT_STATUSES,
  nowIso,
  type AgentRecord,
  type Clock,
  type ProposalRecord,
  type RunRecord,
  type SprawlStore,
  type UserQuestionRecord,
} from '@/store/index'
import type { WorkspaceManager } from '@/workspace/manager'
import { WorkspaceError } from '@/workspace/types'

const TERMINAL_RUN_STATUSES: ReadonlySet<RunRecord['status']> = new Set([
  'completed',
  'failed',
  'cancelled',
])

function isWorkspaceNotFound(error: unknown): boolean {
  return error instanceof WorkspaceError && error.code === 'WORKSPACE_NOT_FOUND'
}

export function initializeNewRunRecord(params: {
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly config: ResolvedRunConfig
  readonly prompt: string | undefined
  readonly runId: string | undefined
}): RunRecord {
  const prompt = params.prompt?.trim() ?? ''
  if (prompt.length === 0) {
    throw new OrchestratorError(
      'INVALID_CONFIG',
      'A non-empty prompt is required to start a new run',
    )
  }
  const runId = params.runId ?? params.workspaceManager.runId
  const detection = params.workspaceManager.detection
  const created = params.store.createRun({
    id: runId,
    prompt,
    mode: detection.mode,
    workspaceMode: detection.workspaceMode,
    rootPath: detection.rootPath,
    baseCommit: detection.baseCommit,
    status: 'running',
    branchFactor: params.config.branchFactor,
    maxDepth: params.config.maxDepth,
    maxAgents: params.config.maxAgents,
    maxConcurrent: params.config.maxConcurrent,
    verifyCmd: null,
    verifyMode: null,
    verifyDirection: null,
    targetScore: null,
    config: { ...params.config },
  })
  return created.run
}

export function initializeResumedRunRecord(params: {
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly config?: ResolvedRunConfig
  readonly runId: string | undefined
}): { readonly run: RunRecord; readonly lastProcessedEventId: number } {
  const targetRunId = params.runId ?? params.workspaceManager.runId
  const existing = params.store.getRun(targetRunId)
  if (existing === null) {
    throw new OrchestratorError(
      'RUN_NOT_FOUND',
      `Cannot resume run "${targetRunId}": not found in SQLite store`,
    )
  }
  if (TERMINAL_RUN_STATUSES.has(existing.status)) {
    throw new OrchestratorError(
      'INVALID_STATE',
      `Cannot resume run "${existing.id}": run is already in terminal status "${existing.status}"`,
      { runId: existing.id, status: existing.status },
    )
  }

  if (params.config !== undefined) {
    params.store.updateRunConfig(existing.id, {
      branchFactor: params.config.branchFactor,
      maxDepth: params.config.maxDepth,
      maxAgents: params.config.maxAgents,
      maxConcurrent: params.config.maxConcurrent,
      config: {
        ...params.config,
        ...(Object.hasOwn(existing.config, 'activeFollowUp')
          ? { activeFollowUp: existing.config['activeFollowUp'] }
          : {}),
        ...(params.config.maxTimeMs === undefined &&
        Object.hasOwn(existing.config, 'maxTimeMs') &&
        existing.config['maxTimeMs'] === null
          ? { maxTimeMs: null }
          : {}),
        ...(params.config.maxCost === undefined &&
        Object.hasOwn(existing.config, 'maxCost') &&
        existing.config['maxCost'] === null
          ? { maxCost: null }
          : {}),
      },
    })
  }

  const existingEvents = params.store.listEvents(existing.id)
  let lastProcessedEventId = existingEvents[existingEvents.length - 1]?.id ?? 0

  params.store.resetOrphanedRunningAgents(existing.id, { recordEvent: true })

  // Historical critic rows from pre-lead-first databases are never rescheduled as workers;
  // mark any non-terminal legacy critic row cancelled so resume state stays clean.
  const criticAgents = params.store.listAgents(existing.id, { role: 'critic' })
  for (const critic of criticAgents) {
    if (!TERMINAL_AGENT_STATUSES.has(critic.status)) {
      params.store.transitionAgentStatus(critic.id, 'cancelled')
    }
  }

  const afterResetEvents = params.store.listEvents(existing.id, {
    afterId: lastProcessedEventId,
  })
  const latestResetEvent = afterResetEvents[afterResetEvents.length - 1]
  if (latestResetEvent !== undefined) {
    lastProcessedEventId = latestResetEvent.id
  }

  return {
    run: params.store.getRun(existing.id) ?? existing,
    lastProcessedEventId,
  }
}

export function initializeRunForStart(params: {
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly config: ResolvedRunConfig
  readonly resume: boolean
  readonly prompt: string | undefined
  readonly runId: string | undefined
}): { readonly run: RunRecord; readonly lastProcessedEventId: number } {
  if (params.resume) {
    return initializeResumedRunRecord({
      store: params.store,
      workspaceManager: params.workspaceManager,
      config: params.config,
      runId: params.runId,
    })
  }
  return {
    run: initializeNewRunRecord({
      store: params.store,
      workspaceManager: params.workspaceManager,
      config: params.config,
      prompt: params.prompt,
      runId: params.runId,
    }),
    lastProcessedEventId: 0,
  }
}

/**
 * Bootstraps the mandatory root lead orchestrator `a0` (depth 0) on `#root` using the first
 * healthy profile in the pool, provisions its root workspace, persists it in SQLite, and
 * schedules it for launch.
 */
export async function bootstrapRootCohort(params: {
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly config: ResolvedRunConfig
  readonly run: RunRecord
  readonly profileHealth?: ProfileHealthTracker
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly scheduleLaunch: (agentId: string, resumed: boolean) => void
}): Promise<void> {
  const { store, workspaceManager, config, run, profileHealth, clock, emit, scheduleLaunch } =
    params
  const rootChannel = store.getChannelByName(run.id, DEFAULT_CHANNEL_NAMES.rootScoped)

  const healthyProfile =
    config.pool.profiles.find((candidate) => profileHealth?.isUnhealthy(candidate.name) !== true) ??
    config.pool.profiles[0]
  if (healthyProfile === undefined) {
    throw new OrchestratorError(
      'INVALID_CONFIG',
      'Cannot bootstrap root lead orchestrator a0: harness pool is empty',
    )
  }

  const workspace = await workspaceManager.createRootWorkspace(LEAD_COORDINATOR_AGENT_ID)
  const created = store.createAgent({
    id: LEAD_COORDINATOR_AGENT_ID,
    runId: run.id,
    parentId: null,
    depth: 0,
    role: 'worker',
    hypothesis: LEAD_COORDINATOR_HYPOTHESIS,
    angle: LEAD_COORDINATOR_ANGLE,
    profileName: healthyProfile.name,
    harness: healthyProfile.harness,
    model: healthyProfile.model ?? null,
    status: 'queued',
    workspacePath: workspace.path,
    scopedChannelId: rootChannel?.id ?? null,
  })

  store.appendEvent({
    runId: run.id,
    agentId: created.id,
    kind: 'agent_spawned',
    payload: {
      parentId: null,
      depth: 0,
      leadCoordinator: true,
      profileName: created.profileName,
      harness: created.harness,
      hypothesis: created.hypothesis,
      angle: created.angle,
    },
  })

  emit({
    type: 'agent_spawned',
    runId: run.id,
    timestamp: nowIso(clock),
    agent: created,
  })

  scheduleLaunch(created.id, false)
}

/**
 * Recovers an existing persisted run on `sprawl resume <run-id>`:
 * - Reconnects existing worktrees/sandboxes (or recreates missing ones for queued agents).
 * - Normalizes any legacy `paused_human` status back to `running` and evaluates pending proposals.
 * - Re-queues orphaned `running` (now `queued`) workers and wakes sleeping workers with unread work.
 */
export async function recoverResumedRunState(params: {
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly config: ResolvedRunConfig
  readonly run: RunRecord
  readonly router: MessageRouter
  readonly evaluator: ProposalEvaluator
  readonly watchdog?: SwarmWatchdog
  readonly profileHealth?: ProfileHealthTracker
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly onUserQuestionPending?: () => void
  readonly onEventAppended?: (eventId: number) => void
  readonly scheduleLaunch: (agentId: string, resumed: boolean) => void
  readonly scheduleWake: (agentId: string, reason: string, priority: number) => void
}): Promise<void> {
  const {
    store,
    workspaceManager,
    config,
    run,
    router,
    evaluator,
    watchdog,
    profileHealth,
    clock,
    emit,
    onUserQuestionPending,
    onEventAppended,
    scheduleLaunch,
    scheduleWake,
  } = params

  profileHealth?.rehydrateFromStore(store, run.id)

  const existingWorkers = store.listAgents(run.id, { role: 'worker' })

  if (existingWorkers.length === 0) {
    await bootstrapRootCohort({
      store,
      workspaceManager,
      config,
      run,
      ...(profileHealth !== undefined ? { profileHealth } : {}),
      ...(clock !== undefined ? { clock } : {}),
      emit,
      scheduleLaunch,
    })
    return
  }

  for (const agent of existingWorkers) {
    if (TERMINAL_AGENT_STATUSES.has(agent.status)) {
      continue
    }
    try {
      await workspaceManager.reconnectAgentWorkspace(agent.id)
    } catch (error) {
      if (!isWorkspaceNotFound(error)) {
        throw error
      }
      if (agent.parentId === null) {
        await workspaceManager.createRootWorkspace(agent.id)
      } else {
        await workspaceManager.createChildWorkspace(agent.parentId, agent.id)
      }
    }
  }

  if (run.status === 'paused_human') {
    store.updateRunStatus(run.id, 'running')
  }
  if (run.config['headless'] !== config.headless) {
    store.updateRunConfig(run.id, {
      config: { ...run.config, headless: config.headless },
    })
  }

  if (run.winnerProposalId !== null) {
    const winnerProposal = store.getProposal(run.winnerProposalId)
    if (winnerProposal !== null && !isUnacceptedLegacyNumericWinner(run, winnerProposal)) {
      evaluator.markEvaluated(winnerProposal.id)
      const proposer = store.getAgent(winnerProposal.agentId)
      await evaluator.acceptProposalDirectly(
        run,
        winnerProposal,
        proposer,
        `Resumed with accepted solution proposal ${winnerProposal.id} from agent ${winnerProposal.agentId}`,
      )
      return
    }
  }

  const allProposals = store.listProposals(run.id)
  const { excludedProposalIds, hasFollowUpWave } = collectExcludedProposalIds({
    store,
    run,
    runId: run.id,
    proposals: allProposals,
  })
  if (hasFollowUpWave) {
    watchdog?.disableLeadFramingGuardrail(LEAD_COORDINATOR_AGENT_ID)
  }

  const closedProposalIds: string[] = []
  for (const proposal of allProposals) {
    if (isProposalClosedForRun(proposal, run, excludedProposalIds)) {
      evaluator.markEvaluated(proposal.id)
      closedProposalIds.push(proposal.id)
      continue
    }
    evaluator.triggerEvaluation(proposal)
  }
  if (closedProposalIds.length > 0) {
    watchdog?.ignoreProposals(closedProposalIds)
  }

  router.rehydrateUnreadCrossBranchMentions()

  const pendingUserQuestion = store.getPendingUserQuestion(run.id)
  let blockingPendingQuestion: UserQuestionRecord | null = pendingUserQuestion
  if (pendingUserQuestion !== null) {
    const timestamp = nowIso(clock)
    if (config.headless) {
      const autoProceeded = store.autoProceedUserQuestion(
        pendingUserQuestion.id,
        DEFAULT_HEADLESS_ASSUMPTION,
      )
      const requestedEvent = store.appendEvent({
        runId: run.id,
        agentId: autoProceeded.agentId,
        kind: 'user_question_requested',
        payload: {
          questionId: autoProceeded.id,
          agentId: autoProceeded.agentId,
          question: autoProceeded.question,
          ...(autoProceeded.context !== null ? { context: autoProceeded.context } : {}),
          ...(autoProceeded.options !== null ? { options: autoProceeded.options } : {}),
          autoProceeded: true,
          assumption: DEFAULT_HEADLESS_ASSUMPTION,
          resumedHeadless: true,
        },
      })
      onEventAppended?.(requestedEvent.id)
      const resolvedEvent = store.appendEvent({
        runId: run.id,
        agentId: autoProceeded.agentId,
        kind: 'user_question_resolved',
        payload: {
          questionId: autoProceeded.id,
          status: autoProceeded.status,
          answer: DEFAULT_HEADLESS_ASSUMPTION,
          reason: 'resumed_headless',
        },
      })
      onEventAppended?.(resolvedEvent.id)
      emit({
        type: 'user_question_requested',
        runId: run.id,
        timestamp,
        question: autoProceeded,
        autoProceeded: true,
      })
      emit({
        type: 'user_question_resolved',
        runId: run.id,
        timestamp,
        question: autoProceeded,
      })
      router.enqueueDirectPrompt(
        LEAD_COORDINATOR_AGENT_ID,
        formatHeadlessResumeQuestionPrompt({
          question: autoProceeded,
          assumption: DEFAULT_HEADLESS_ASSUMPTION,
        }),
        { reason: 'user_question_headless_resume', priority: 30, front: true },
      )
      blockingPendingQuestion = null
    } else {
      watchdog?.setAwaitingHuman(LEAD_COORDINATOR_AGENT_ID, true)
      onUserQuestionPending?.()
      emit({
        type: 'user_question_requested',
        runId: run.id,
        timestamp,
        question: pendingUserQuestion,
        autoProceeded: false,
      })
    }
  }

  for (const agent of existingWorkers) {
    if (blockingPendingQuestion !== null && agent.id === LEAD_COORDINATOR_AGENT_ID) {
      if (agent.status === 'queued') {
        const slept = store.transitionAgentStatus(agent.id, 'sleeping', { force: true })
        emit({
          type: 'agent_status_changed',
          runId: run.id,
          timestamp: nowIso(clock),
          agent: slept,
          previousStatus: 'queued',
        })
      }
      continue
    }
    if (agent.status === 'queued') {
      scheduleLaunch(agent.id, true)
    } else if (agent.status === 'sleeping' && router.hasPendingWork(agent.id)) {
      scheduleWake(agent.id, 'resumed_with_unread', 5)
    }
  }
}

export async function bootstrapOrRecoverRun(params: {
  readonly isResume: boolean
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly config: ResolvedRunConfig
  readonly run: RunRecord
  readonly router: MessageRouter
  readonly evaluator: ProposalEvaluator
  readonly watchdog?: SwarmWatchdog
  readonly profileHealth?: ProfileHealthTracker
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly onUserQuestionPending?: () => void
  readonly onEventAppended?: (eventId: number) => void
  readonly scheduleLaunch: (agentId: string, resumed: boolean) => void
  readonly scheduleWake: (agentId: string, reason: string, priority: number) => void
}): Promise<void> {
  if (params.isResume) {
    await recoverResumedRunState(params)
    return
  }
  await bootstrapRootCohort(params)
}

export function markStoreEventHandled(params: {
  readonly store: SprawlStore
  readonly runId: string | null
  readonly lastProcessedEventId: number
  readonly handledEventIds: Set<number>
  readonly kind: string
  readonly matches: (payload: Readonly<Record<string, unknown>>) => boolean
}): void {
  if (params.runId === null) {
    return
  }
  const events = params.store.listEvents(params.runId, {
    afterId: params.lastProcessedEventId,
    kind: params.kind,
  })
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev !== undefined && !params.handledEventIds.has(ev.id) && params.matches(ev.payload)) {
      params.handledEventIds.add(ev.id)
      return
    }
  }
}

export interface ReconcileStoreEventsParams {
  readonly runId: string
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly evaluator: ProposalEvaluator
  readonly handledEventIds: Set<number>
  readonly lastProcessedEventId: number
  readonly clock?: Clock
  readonly emit?: (event: OrchestratorEvent) => void
  readonly onUserQuestionPending?: () => void
  readonly onParentSpawnedChildren?: (parentId: string) => void
  readonly onSolutionProposed?: (proposal: ProposalRecord) => void
  readonly onAgentFailed?: (agent: AgentRecord, detail: string) => Promise<void>
  readonly onRequestQuiescenceCheck?: () => void
  readonly scheduleLaunch: (agentId: string, resumed: boolean) => void
  readonly scheduleWake?: (agentId: string, reason: string, priority: number) => void
  readonly notifiedAllChildrenDoneParents?: Set<string>
  readonly terminatePruned: (agentIds: readonly string[], reason: string) => Promise<void>
  readonly stopCompleted?: (agentIds: readonly string[], reason: string) => Promise<void>
  readonly onCompletedSelfAgent?: (agentId: string, reason: string) => void
}

export interface ApplyBranchCompletedEffectsParams {
  readonly runId: string
  readonly store: SprawlStore
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly callerAgentId: string
  readonly parentAgentId: string | null
  readonly targetAgentId: string
  readonly completedAgents: readonly AgentRecord[]
  readonly previousStatuses: Readonly<Record<string, AgentRecord['status']>>
  readonly summary: string | null
  readonly clock?: Clock
  readonly emit?: (event: OrchestratorEvent) => void
  readonly notifiedAllChildrenDoneParents?: Set<string>
  readonly scheduleWake?: (agentId: string, reason: string, priority: number) => void
  readonly onRequestQuiescenceCheck?: () => void
}

/**
 * Shared post-completion orchestrator effects used by both in-process MCP (`onBranchCompleted`)
 * and out-of-process `sprawl-ctl` WAL reconciliation (`reconcileStoreEvents`): emits status and
 * branch events, refreshes the parent's wait clock, wakes a sleeping parent when all direct
 * children become terminal, and queues a quiescence check.
 */
export function applyBranchCompletedEffects(params: ApplyBranchCompletedEffectsParams): void {
  const {
    runId,
    store,
    router,
    watchdog,
    callerAgentId,
    parentAgentId,
    targetAgentId,
    completedAgents,
    previousStatuses,
    summary,
    clock,
    emit,
    notifiedAllChildrenDoneParents,
    scheduleWake,
    onRequestQuiescenceCheck,
  } = params
  const timestamp = nowIso(clock)
  for (const completedAgent of completedAgents) {
    emit?.({
      type: 'agent_status_changed',
      runId,
      timestamp,
      agent: completedAgent,
      previousStatus: previousStatuses[completedAgent.id] ?? 'sleeping',
    })
  }
  emit?.({
    type: 'branch_completed',
    runId,
    timestamp,
    callerAgentId,
    parentAgentId,
    targetAgentId,
    completedAgentIds: completedAgents.map((agent) => agent.id),
    summary,
  })
  if (parentAgentId !== null) {
    watchdog.recordCoordinatorProgress(parentAgentId)
    if (parentAgentId !== callerAgentId) {
      const parent = store.getAgent(parentAgentId)
      if (parent !== null) {
        wakeParentIfAllChildrenTerminal({
          store,
          router,
          parent,
          ...(notifiedAllChildrenDoneParents !== undefined
            ? { notifiedAllChildrenDoneParents }
            : {}),
          ...(scheduleWake !== undefined ? { scheduleWake } : {}),
        })
      }
    }
  }
  onRequestQuiescenceCheck?.()
}

async function failReconciledChild(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly child: AgentRecord
  readonly detail: string
  readonly clock?: Clock
  readonly emit?: (event: OrchestratorEvent) => void
  readonly onAgentFailed?: (agent: AgentRecord, detail: string) => Promise<void>
}): Promise<void> {
  const fresh = params.store.getAgent(params.child.id)
  if (fresh === null || TERMINAL_AGENT_STATUSES.has(fresh.status)) {
    return
  }
  const previousStatus = fresh.status
  const failed = params.store.transitionAgentStatus(fresh.id, 'failed')
  params.store.appendEvent({
    runId: params.runId,
    agentId: fresh.id,
    kind: 'agent_failed',
    payload: { reason: params.detail, previousStatus },
  })
  params.emit?.({
    type: 'agent_status_changed',
    runId: params.runId,
    timestamp: nowIso(params.clock),
    agent: failed,
    previousStatus,
  })
  await params.onAgentFailed?.(failed, params.detail)
}

/**
 * Reconciles out-of-process `sprawl-ctl` writes committed directly to SQLite WAL
 * so child spawns, prunes, messages, and proposals work identically via MCP or CLI fallback.
 * Returns the updated `lastProcessedEventId`.
 */
export async function reconcileStoreEvents(params: ReconcileStoreEventsParams): Promise<number> {
  const {
    runId,
    store,
    workspaceManager,
    router,
    watchdog,
    evaluator,
    handledEventIds,
    clock,
    emit,
    onUserQuestionPending,
    onParentSpawnedChildren,
    onSolutionProposed,
    onAgentFailed,
    onRequestQuiescenceCheck,
    scheduleLaunch,
    scheduleWake,
    notifiedAllChildrenDoneParents,
    terminatePruned,
    stopCompleted,
    onCompletedSelfAgent,
  } = params

  let lastId = params.lastProcessedEventId
  const newEvents = store.listEvents(runId, { afterId: lastId })

  for (const event of newEvents) {
    if (event.id > lastId) {
      lastId = event.id
    }
    if (handledEventIds.has(event.id)) {
      continue
    }
    handledEventIds.add(event.id)

    if (event.kind === 'children_spawned') {
      const parentId =
        typeof event.payload['parentId'] === 'string' ? event.payload['parentId'] : event.agentId
      const scopedChannelId =
        typeof event.payload['scopedChannelId'] === 'string'
          ? event.payload['scopedChannelId']
          : null
      const childIds = Array.isArray(event.payload['childIds'])
        ? (event.payload['childIds'] as unknown[]).filter(
            (id): id is string => typeof id === 'string',
          )
        : []

      if (parentId !== null) {
        router.markSpawnedChildrenInTurn(parentId)
        watchdog.recordProgress(parentId)
        onParentSpawnedChildren?.(parentId)
      }

      const queuedChildren: AgentRecord[] = []
      for (const childId of childIds) {
        const child = store.getAgent(childId)
        if (child !== null && child.status === 'queued') {
          queuedChildren.push(child)
        }
      }

      const readyChildren: AgentRecord[] = []
      const missingByParent = new Map<string, AgentRecord[]>()

      for (const child of queuedChildren) {
        if (workspaceManager.getAgentWorkspace(child.id) !== undefined) {
          readyChildren.push(child)
          continue
        }
        try {
          await workspaceManager.reconnectAgentWorkspace(child.id)
          readyChildren.push(child)
        } catch (error) {
          if (isWorkspaceNotFound(error) && child.parentId !== null) {
            const list = missingByParent.get(child.parentId) ?? []
            list.push(child)
            missingByParent.set(child.parentId, list)
          } else {
            await failReconciledChild({
              runId,
              store,
              child,
              detail: `Failed to reconnect workspace for spawned child "${child.id}": ${formatErrorMessage(error)}`,
              ...(clock !== undefined ? { clock } : {}),
              ...(emit !== undefined ? { emit } : {}),
              ...(onAgentFailed !== undefined ? { onAgentFailed } : {}),
            })
          }
        }
      }

      for (const [groupParentId, groupChildren] of missingByParent) {
        try {
          await workspaceManager.createChildWorkspaces(
            groupParentId,
            groupChildren.map((child) => child.id),
          )
          readyChildren.push(...groupChildren)
        } catch (error) {
          const detail = `Failed to create child workspaces from parent "${groupParentId}": ${formatErrorMessage(error)}`
          for (const child of groupChildren) {
            await failReconciledChild({
              runId,
              store,
              child,
              detail,
              ...(clock !== undefined ? { clock } : {}),
              ...(emit !== undefined ? { emit } : {}),
              ...(onAgentFailed !== undefined ? { onAgentFailed } : {}),
            })
          }
        }
      }

      if (readyChildren.length > 0 && parentId !== null) {
        emit?.({
          type: 'children_spawned',
          runId,
          timestamp: nowIso(clock),
          parentId,
          scopedChannelId: scopedChannelId ?? readyChildren[0]?.scopedChannelId ?? '',
          children: readyChildren,
          source: 'agent',
        })
      }
      const rawCrossVendorMap = event.payload['crossVendorByAgentId']
      const crossVendorMap =
        typeof rawCrossVendorMap === 'object' &&
        rawCrossVendorMap !== null &&
        !Array.isArray(rawCrossVendorMap)
          ? new Map<string, unknown>(Object.entries(rawCrossVendorMap))
          : null

      for (const child of readyChildren) {
        const rawCrossVendor = crossVendorMap?.get(child.id)
        emit?.({
          type: 'agent_spawned',
          runId,
          timestamp: nowIso(clock),
          agent: child,
          ...(typeof rawCrossVendor === 'boolean' ? { crossVendor: rawCrossVendor } : {}),
        })
        scheduleLaunch(child.id, false)
      }
    } else if (event.kind === 'branch_pruned') {
      const prunedIds = Array.isArray(event.payload['prunedAgentIds'])
        ? (event.payload['prunedAgentIds'] as unknown[]).filter(
            (id): id is string => typeof id === 'string',
          )
        : []
      const reason =
        typeof event.payload['reason'] === 'string' ? event.payload['reason'] : 'pruned'
      const parentAgentId =
        typeof event.payload['parentAgentId'] === 'string'
          ? event.payload['parentAgentId']
          : event.agentId
      const targetAgentId =
        typeof event.payload['targetAgentId'] === 'string'
          ? event.payload['targetAgentId']
          : (prunedIds[0] ?? '')

      if (prunedIds.length > 0) {
        await terminatePruned(prunedIds, reason)
        if (parentAgentId !== null) {
          watchdog.recordCoordinatorProgress(parentAgentId)
        }
        emit?.({
          type: 'branch_pruned',
          runId,
          timestamp: nowIso(clock),
          parentAgentId,
          targetAgentId,
          prunedAgentIds: prunedIds,
          reason,
        })
        onRequestQuiescenceCheck?.()
      }
    } else if (event.kind === 'branch_completed') {
      const completedIds = Array.isArray(event.payload['completedAgentIds'])
        ? (event.payload['completedAgentIds'] as unknown[]).filter(
            (id): id is string => typeof id === 'string',
          )
        : []
      const summary = typeof event.payload['summary'] === 'string' ? event.payload['summary'] : null
      const callerAgentId =
        typeof event.payload['callerAgentId'] === 'string'
          ? event.payload['callerAgentId']
          : (event.agentId ?? '')
      const parentAgentId =
        typeof event.payload['parentAgentId'] === 'string' ? event.payload['parentAgentId'] : null
      const targetAgentId =
        typeof event.payload['targetAgentId'] === 'string'
          ? event.payload['targetAgentId']
          : (completedIds[0] ?? '')
      const rawPrevStatuses = event.payload['previousStatuses']
      const prevStatusById = new Map<string, unknown>(
        typeof rawPrevStatuses === 'object' &&
          rawPrevStatuses !== null &&
          !Array.isArray(rawPrevStatuses)
          ? Object.entries(rawPrevStatuses)
          : [],
      )

      if (completedIds.length > 0) {
        const completionReason = summary ?? `Branch ${targetAgentId} completed`
        // Stop idle/sleeping or non-self completed processes immediately while letting a
        // currently in-turn self-caller finish its active turn cleanly under bounded teardown.
        const selfInTurn = completedIds.includes(callerAgentId) && router.isInTurn(callerAgentId)
        const idsToStop = completedIds.filter((id) => !(selfInTurn && id === callerAgentId))
        if (idsToStop.length > 0) {
          await stopCompleted?.(idsToStop, completionReason)
        }
        if (selfInTurn) {
          onCompletedSelfAgent?.(callerAgentId, completionReason)
        }
        const completedAgents: AgentRecord[] = []
        const previousStatuses: Record<string, AgentRecord['status']> = {}
        for (const id of completedIds) {
          const completedAgent = store.getAgent(id)
          if (completedAgent !== null) {
            completedAgents.push(completedAgent)
            const rawPrev = prevStatusById.get(id)
            previousStatuses[id] =
              rawPrev === 'queued' ||
              rawPrev === 'running' ||
              rawPrev === 'sleeping' ||
              rawPrev === 'pruned' ||
              rawPrev === 'completed' ||
              rawPrev === 'failed' ||
              rawPrev === 'cancelled'
                ? rawPrev
                : 'sleeping'
          }
        }
        applyBranchCompletedEffects({
          runId,
          store,
          router,
          watchdog,
          callerAgentId,
          parentAgentId,
          targetAgentId,
          completedAgents,
          previousStatuses,
          summary,
          ...(clock !== undefined ? { clock } : {}),
          ...(emit !== undefined ? { emit } : {}),
          ...(notifiedAllChildrenDoneParents !== undefined
            ? { notifiedAllChildrenDoneParents }
            : {}),
          ...(scheduleWake !== undefined ? { scheduleWake } : {}),
          ...(onRequestQuiescenceCheck !== undefined ? { onRequestQuiescenceCheck } : {}),
        })
      }
    } else if (event.kind === 'solution_proposed') {
      const proposalId =
        typeof event.payload['proposalId'] === 'string' ? event.payload['proposalId'] : null
      if (proposalId !== null && !evaluator.hasEvaluated(proposalId)) {
        const proposal: ProposalRecord | null = store.getProposal(proposalId)
        if (proposal !== null) {
          watchdog.recordProposalSubmitted(proposal.agentId)
          onSolutionProposed?.(proposal)
          emit?.({
            type: 'proposal_created',
            runId,
            timestamp: nowIso(clock),
            proposal,
          })
          notifyParentOfSolutionProposal(store, router, proposal)
          evaluator.triggerEvaluation(proposal)
        }
      }
    } else if (event.kind === 'message_posted') {
      const channelId =
        typeof event.payload['channelId'] === 'string' ? event.payload['channelId'] : null
      const messageId =
        typeof event.payload['messageId'] === 'number' ? event.payload['messageId'] : null
      if (channelId !== null && messageId !== null) {
        const channel = store.getChannel(channelId)
        if (channel !== null) {
          const messages = collectChannelMessagesByName(store, runId, channel.name)
          const msg = messages.find((m) => m.id === messageId)
          if (msg !== undefined) {
            emit?.({
              type: 'message_posted',
              runId,
              timestamp: nowIso(clock),
              message: msg,
              channelKind: channel.kind,
              channelName: channel.name,
            })
            recordMessageWatchdogProgress(store, watchdog, channel, event.agentId, msg.body)
            router.routeMessagePosted({
              channel,
              message: msg,
              senderAgentId: event.agentId,
            })
          }
        }
      }
    } else if (event.kind === 'branch_cherry_picked') {
      const targetAgentId =
        typeof event.payload['targetAgentId'] === 'string'
          ? event.payload['targetAgentId']
          : event.agentId
      if (targetAgentId !== null && targetAgentId.trim().length > 0) {
        watchdog.recordProgress(targetAgentId)
      }
    } else if (event.kind === 'user_question_requested') {
      const questionId =
        typeof event.payload['questionId'] === 'string' ? event.payload['questionId'] : null
      const autoProceeded = event.payload['autoProceeded'] === true
      if (questionId !== null) {
        const question = store.getUserQuestion(questionId)
        if (question !== null) {
          if (!autoProceeded && question.status === 'pending') {
            watchdog.setAwaitingHuman(LEAD_COORDINATOR_AGENT_ID, true)
            onUserQuestionPending?.()
          }
          emit?.({
            type: 'user_question_requested',
            runId,
            timestamp: nowIso(clock),
            question,
            autoProceeded,
          })
        }
      }
    }
  }

  return lastId
}

export interface SingleFlightCoalescerOptions {
  readonly canRun: () => boolean
  readonly runPass: () => Promise<void>
  readonly onCompletedCleanly?: () => void
}

export interface SingleFlightCoalescer {
  readonly isInFlight: boolean
  run(): Promise<void>
  waitForIdle(): Promise<void>
  reset(): void
}

/**
 * Serializes async reconciliation passes into a single in-flight promise while
 * coalescing overlapping callers into at most one trailing rerun.
 *
 * Uses `Promise.resolve().then(...)` so `currentInFlight` is assigned synchronously
 * before `runPass()` begins, preventing re-entrant callers from starting a second
 * concurrent pass. If a pass throws, `onCompletedCleanly` is skipped so callers can
 * back off to the watchdog timer instead of spinning in a microtask loop.
 */
export function createSingleFlightCoalescer(
  options: SingleFlightCoalescerOptions,
): SingleFlightCoalescer {
  let currentInFlight: Promise<void> | null = null
  let pending = false

  return {
    get isInFlight(): boolean {
      return currentInFlight !== null
    },

    run(): Promise<void> {
      if (!options.canRun()) {
        return Promise.resolve()
      }
      if (currentInFlight !== null) {
        pending = true
        return currentInFlight
      }

      const inFlight: Promise<void> = Promise.resolve().then(async () => {
        let completedCleanly = false
        try {
          do {
            pending = false
            if (!options.canRun()) {
              break
            }
            await options.runPass()
          } while (pending && options.canRun())
          completedCleanly = true
        } finally {
          if (currentInFlight === inFlight) {
            currentInFlight = null
            pending = false
          }
          if (completedCleanly && options.canRun()) {
            options.onCompletedCleanly?.()
          }
        }
      })

      currentInFlight = inFlight
      return inFlight
    },

    waitForIdle(): Promise<void> {
      return currentInFlight ?? Promise.resolve()
    },

    reset(): void {
      currentInFlight = null
      pending = false
    },
  }
}
