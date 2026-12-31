import { formatErrorMessage } from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import { createPoolDistributor } from '@/config/pool'
import {
  notifyParentOfSolutionProposal,
  recordMessageWatchdogProgress,
} from '@/orchestrator/controls'
import type { ProposalEvaluator } from '@/orchestrator/evaluator'
import { collectChannelMessagesByName } from '@/orchestrator/finalizer'
import type { ProfileHealthTracker } from '@/orchestrator/profile-health'
import {
  buildRootCohortSpecs,
  LEAD_COORDINATOR_AGENT_ID,
  LEAD_COORDINATOR_ANGLE,
  LEAD_COORDINATOR_HYPOTHESIS,
} from '@/orchestrator/prompts'
import { wakeParentIfAllChildrenTerminal, type MessageRouter } from '@/orchestrator/router'
import {
  OrchestratorError,
  type OrchestratorEvent,
  type RootHypothesisSpec,
} from '@/orchestrator/types'
import { isObjectiveWinningProposal, type SwarmWatchdog } from '@/orchestrator/watchdog'
import {
  DEFAULT_CHANNEL_NAMES,
  TERMINAL_AGENT_STATUSES,
  nowIso,
  type AgentRecord,
  type Clock,
  type ProposalRecord,
  type RunRecord,
  type SprawlStore,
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
    verifyCmd: params.config.verify ?? null,
    verifyMode: params.config.verify !== undefined ? params.config.verifyMode : null,
    verifyDirection:
      params.config.verify !== undefined && params.config.verifyMode === 'numeric'
        ? params.config.direction
        : null,
    targetScore:
      params.config.verify !== undefined && params.config.verifyMode === 'numeric'
        ? (params.config.targetScore ?? null)
        : null,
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
      verifyCmd: params.config.verify ?? null,
      verifyMode: params.config.verify !== undefined ? params.config.verifyMode : null,
      verifyDirection:
        params.config.verify !== undefined && params.config.verifyMode === 'numeric'
          ? params.config.direction
          : null,
      targetScore:
        params.config.verify !== undefined && params.config.verifyMode === 'numeric'
          ? (params.config.targetScore ?? null)
          : null,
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

  // Orphaned critic rows are never rescheduled as workers; mark any non-terminal critic
  // terminal so fresh Critic evaluations can re-run pending proposals cleanly.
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
 * Bootstraps the initial root agent(s), provisions isolated root workspaces, persists
 * them in SQLite, and schedules them for launch:
 * - Default (`leadFraming: true` when `maxDepth >= 1`, `maxAgents >= 2`, and no custom
 *   `rootHypotheses` override): spawns lightweight root framing coordinator `a0` (depth 0)
 *   on `#root` using the first healthy profile in the pool.
 * - Direct cold-start (`--no-lead` / `leadFraming: false` or fallback): spawns
 *   `min(maxBranch, maxAgents)` root workers (`a1..aN`, depth 0).
 */
export async function bootstrapRootCohort(params: {
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly config: ResolvedRunConfig
  readonly run: RunRecord
  readonly profileHealth?: ProfileHealthTracker
  readonly rootHypotheses?: readonly RootHypothesisSpec[]
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly scheduleLaunch: (agentId: string, resumed: boolean) => void
}): Promise<void> {
  const { store, workspaceManager, config, run, profileHealth, clock, emit, scheduleLaunch } =
    params
  const rootChannel = store.getChannelByName(run.id, DEFAULT_CHANNEL_NAMES.rootScoped)
  const hasCustomRootSpecs = params.rootHypotheses !== undefined && params.rootHypotheses.length > 0
  const useLeadFraming =
    config.leadFraming && run.maxDepth >= 1 && run.maxAgents >= 2 && !hasCustomRootSpecs

  if (useLeadFraming) {
    const healthyProfile =
      config.pool.profiles.find(
        (candidate) => profileHealth?.isUnhealthy(candidate.name) !== true,
      ) ?? config.pool.profiles[0]
    if (healthyProfile === undefined) {
      throw new OrchestratorError(
        'INVALID_CONFIG',
        'Cannot bootstrap root coordinator a0: harness pool is empty',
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
    return
  }

  const rootCount = Math.max(1, Math.min(run.branchFactor, run.maxAgents))
  const rawSpecs = buildRootCohortSpecs(
    run.prompt,
    rootCount,
    config.pool.profiles,
    params.rootHypotheses,
    {
      mode: run.mode,
      verifyCmd: run.verifyCmd,
    },
  )
  const specs = rawSpecs.slice(0, run.maxAgents)

  const distributor = createPoolDistributor(config.pool)
  const profiles = distributor.allocate(
    specs.map((spec) => (spec.profile !== undefined ? { requestedProfile: spec.profile } : {})),
  )

  const createdIds: string[] = []
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]
    const profile = profiles[i]
    if (spec === undefined || profile === undefined) {
      continue
    }
    const agentId = `a${String(i + 1)}`
    const workspace = await workspaceManager.createRootWorkspace(agentId)

    const created = store.createAgent({
      id: agentId,
      runId: run.id,
      parentId: null,
      depth: 0,
      role: 'worker',
      hypothesis: spec.hypothesis,
      angle: spec.angle,
      profileName: profile.name,
      harness: profile.harness,
      model: profile.model ?? null,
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

    createdIds.push(created.id)
  }

  for (const agentId of createdIds) {
    scheduleLaunch(agentId, false)
  }
}

/**
 * Recovers an existing persisted run on `sprawl resume <run-id>`:
 * - Reconnects existing worktrees/sandboxes (or recreates missing ones for queued agents).
 * - Rehydrates any pending Human Gate or un-evaluated proposals.
 * - Re-queues orphaned `running` (now `queued`) workers and wakes sleeping workers with unread work.
 */
export async function recoverResumedRunState(params: {
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly config: ResolvedRunConfig
  readonly run: RunRecord
  readonly router: MessageRouter
  readonly evaluator: ProposalEvaluator
  readonly profileHealth?: ProfileHealthTracker
  readonly autoApproveHumanGate: boolean
  readonly rootHypotheses?: readonly RootHypothesisSpec[]
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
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
    profileHealth,
    autoApproveHumanGate,
    clock,
    emit,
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
      ...(params.rootHypotheses !== undefined ? { rootHypotheses: params.rootHypotheses } : {}),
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

  if (run.winnerProposalId !== null) {
    const winnerProposal = store.getProposal(run.winnerProposalId)
    if (winnerProposal !== null) {
      if (run.verifyCmd !== null && isObjectiveWinningProposal(run, winnerProposal)) {
        await evaluator.finalizeVerifiedObjectiveWinner(run, winnerProposal)
        return
      }
      if (
        run.verifyCmd === null &&
        winnerProposal.criticVerdict === 'approved' &&
        winnerProposal.humanDecision === 'accepted'
      ) {
        evaluator.markEvaluated(winnerProposal.id)
        await evaluator.autoAcceptApprovedProposal(winnerProposal)
        return
      }
    }
  }

  const allProposals = store.listProposals(run.id)
  const pendingApprovedProposals = allProposals.filter(
    (proposal) =>
      proposal.criticVerdict === 'approved' &&
      (proposal.humanDecision === null || proposal.humanDecision === 'pending'),
  )

  if (pendingApprovedProposals.length > 0) {
    const firstApproved = pendingApprovedProposals[0]
    if (firstApproved !== undefined) {
      if (autoApproveHumanGate) {
        evaluator.markEvaluated(firstApproved.id)
        await evaluator.autoAcceptApprovedProposal(firstApproved)
        return
      }
      for (const proposal of pendingApprovedProposals) {
        evaluator.markEvaluated(proposal.id)
      }
      for (let i = 1; i < pendingApprovedProposals.length; i += 1) {
        const queuedProposal = pendingApprovedProposals[i]
        if (queuedProposal !== undefined) {
          evaluator.enqueuePendingHumanGate(queuedProposal, null)
        }
      }
      await evaluator.openHumanGate(firstApproved, null)
    }
  } else if (run.status === 'paused_human') {
    store.updateRunStatus(run.id, 'running')
  }

  const handledProposalIds = new Set<string>()
  for (const event of store.listEvents(run.id)) {
    if (
      event.kind === 'child_proposal_routed_to_lead' ||
      event.kind === 'lead_synthesis_deferred'
    ) {
      const pid = event.payload['proposalId']
      if (typeof pid === 'string') {
        handledProposalIds.add(pid)
      }
    }
  }

  for (const proposal of allProposals) {
    if (handledProposalIds.has(proposal.id)) {
      evaluator.markEvaluated(proposal.id)
      continue
    }
    const needsVerify =
      run.verifyCmd !== null
        ? proposal.verifierExitCode === null
        : proposal.criticVerdict === null || proposal.criticVerdict === 'pending'
    if (needsVerify) {
      evaluator.triggerEvaluation(proposal)
    } else {
      evaluator.markEvaluated(proposal.id)
    }
  }

  for (const agent of existingWorkers) {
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
  readonly profileHealth?: ProfileHealthTracker
  readonly autoApproveHumanGate: boolean
  readonly rootHypotheses?: readonly RootHypothesisSpec[]
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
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
  readonly onParentSpawnedChildren?: (parentId: string) => void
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
    onParentSpawnedChildren,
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
      for (const child of readyChildren) {
        emit?.({
          type: 'agent_spawned',
          runId,
          timestamp: nowIso(clock),
          agent: child,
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
