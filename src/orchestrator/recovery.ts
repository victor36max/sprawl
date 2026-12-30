import type { ResolvedRunConfig } from '@/config/loader'
import { createPoolDistributor } from '@/config/pool'
import type { ProposalEvaluator } from '@/orchestrator/evaluator'
import { collectChannelMessagesByName } from '@/orchestrator/finalizer'
import { buildRootCohortSpecs } from '@/orchestrator/prompts'
import type { MessageRouter } from '@/orchestrator/router'
import {
  OrchestratorError,
  type OrchestratorEvent,
  type RootHypothesisSpec,
} from '@/orchestrator/types'
import type { SwarmWatchdog } from '@/orchestrator/watchdog'
import {
  DEFAULT_CHANNEL_NAMES,
  TERMINAL_AGENT_STATUSES,
  nowIso,
  type Clock,
  type ProposalRecord,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import type { WorkspaceManager } from '@/workspace/manager'
import { WorkspaceError } from '@/workspace/types'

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

  const existingEvents = params.store.listEvents(existing.id)
  let lastProcessedEventId = existingEvents[existingEvents.length - 1]?.id ?? 0

  params.store.resetOrphanedRunningAgents(existing.id, { recordEvent: true })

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

/**
 * Creates the initial `N` diverse root worker agents, provisions their isolated root
 * workspaces, persists them in SQLite, and schedules them for launch.
 */
export async function bootstrapRootCohort(params: {
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly config: ResolvedRunConfig
  readonly run: RunRecord
  readonly rootHypotheses?: readonly RootHypothesisSpec[]
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly scheduleLaunch: (agentId: string, resumed: boolean) => void
}): Promise<void> {
  const { store, workspaceManager, config, run, clock, emit, scheduleLaunch } = params
  const rootChannel = store.getChannelByName(run.id, DEFAULT_CHANNEL_NAMES.rootScoped)
  const specs = buildRootCohortSpecs(
    run.prompt,
    run.branchFactor,
    config.pool.profiles,
    params.rootHypotheses,
  )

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
    autoApproveHumanGate,
    clock,
    emit,
    scheduleLaunch,
    scheduleWake,
  } = params

  const existingWorkers = store.listAgents(run.id, { role: 'worker' })

  if (existingWorkers.length === 0) {
    await bootstrapRootCohort({
      store,
      workspaceManager,
      config,
      run,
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

  const allProposals = store.listProposals(run.id)
  const pendingGateProposal = allProposals.find(
    (proposal) =>
      proposal.criticVerdict === 'approved' &&
      (proposal.humanDecision === null || proposal.humanDecision === 'pending'),
  )

  if (
    pendingGateProposal !== undefined &&
    (run.status === 'paused_human' || !autoApproveHumanGate)
  ) {
    evaluator.markEvaluated(pendingGateProposal.id)
    await evaluator.openHumanGate(pendingGateProposal, null)
  } else if (run.status === 'paused_human') {
    store.updateRunStatus(run.id, 'running')
  }

  for (const proposal of allProposals) {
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

export interface ReconcileStoreEventsParams {
  readonly runId: string
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly evaluator: ProposalEvaluator
  readonly handledEventIds: Set<number>
  readonly lastProcessedEventId: number
  readonly scheduleLaunch: (agentId: string, resumed: boolean) => void
  readonly terminatePruned: (agentIds: readonly string[], reason: string) => Promise<void>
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
    scheduleLaunch,
    terminatePruned,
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
      const childIds = Array.isArray(event.payload['childIds'])
        ? (event.payload['childIds'] as unknown[]).filter(
            (id): id is string => typeof id === 'string',
          )
        : []
      for (const childId of childIds) {
        const child = store.getAgent(childId)
        if (child === null || child.status !== 'queued') {
          continue
        }
        if (workspaceManager.getAgentWorkspace(child.id) === undefined && child.parentId !== null) {
          try {
            await workspaceManager.reconnectAgentWorkspace(child.id)
          } catch {
            await workspaceManager.createChildWorkspace(child.parentId, child.id).catch(() => {})
          }
        }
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
      if (prunedIds.length > 0) {
        await terminatePruned(prunedIds, reason)
      }
    } else if (event.kind === 'solution_proposed') {
      const proposalId =
        typeof event.payload['proposalId'] === 'string' ? event.payload['proposalId'] : null
      if (proposalId !== null && !evaluator.hasEvaluated(proposalId)) {
        const proposal: ProposalRecord | null = store.getProposal(proposalId)
        if (proposal !== null) {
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
            if (channel.kind === 'findings' && event.agentId !== null) {
              watchdog.recordFindingPosted(event.agentId, msg.body)
            }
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
