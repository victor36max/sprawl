import type { ResolvedRunConfig } from '@/config/loader'
import type { ProposalEvaluator } from '@/orchestrator/evaluator'
import { collectChannelMessagesByName } from '@/orchestrator/finalizer'
import type { ProfileHealthTracker } from '@/orchestrator/profile-health'
import {
  formatFollowUpTurnPrompt,
  LEAD_COORDINATOR_AGENT_ID,
  LEAD_COORDINATOR_ANGLE,
  LEAD_COORDINATOR_HYPOTHESIS,
} from '@/orchestrator/prompts'
import type { MessageRouter } from '@/orchestrator/router'
import type { LeadSoloGrindTracker } from '@/orchestrator/solo-grind'
import {
  OrchestratorError,
  type FollowUpOptions,
  type OrchestratorEvent,
} from '@/orchestrator/types'
import { dismissOpenUserQuestions } from '@/orchestrator/user-question'
import type { SwarmWatchdog } from '@/orchestrator/watchdog'
import {
  HUMAN_WHITEBOARD_NOTE_EVENT_KIND,
  parseWhiteboardSlashCommand,
  persistHumanWhiteboardNote,
} from '@/orchestrator/whiteboard'
import {
  DEFAULT_CHANNEL_NAMES,
  TERMINAL_AGENT_STATUSES,
  nowIso,
  type AgentRecord,
  type Clock,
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

function readPersistedOptionalCap(
  persisted: Readonly<Record<string, unknown>>,
  key: string,
  fallback: number | undefined,
): number | undefined {
  if (Object.hasOwn(persisted, key)) {
    const value = persisted[key]
    if (value === null) {
      return undefined
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value
    }
  }
  return fallback
}

export function reconcilePersistedGuardrails(
  existing: RunRecord,
  baseConfig: ResolvedRunConfig,
): ResolvedRunConfig {
  const maxTimeMs = readPersistedOptionalCap(existing.config, 'maxTimeMs', baseConfig.maxTimeMs)
  const maxCost = readPersistedOptionalCap(existing.config, 'maxCost', baseConfig.maxCost)
  const { maxTimeMs: _prevMaxTimeMs, maxCost: _prevMaxCost, ...rest } = baseConfig
  return {
    ...rest,
    maxConcurrent: existing.maxConcurrent,
    maxAgents: existing.maxAgents,
    ...(maxTimeMs !== undefined ? { maxTimeMs } : {}),
    ...(maxCost !== undefined ? { maxCost } : {}),
  }
}

export interface InitializedFollowUpRun {
  readonly run: RunRecord
  readonly effectiveConfig?: ResolvedRunConfig
  readonly message: string
  readonly previousStatus: RunRecord['status']
  readonly previousWinnerProposalId: string | null
  readonly previousWinnerSummary: string | null
  readonly budgetExtended: boolean
  readonly previousMaxAgents: number
  readonly newMaxAgents: number
  readonly existingProposalIds: readonly string[]
  readonly lastProcessedEventId: number
}

export function initializeFollowUpRunRecord(params: {
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly config?: ResolvedRunConfig
  readonly preservePersistedGuardrails?: boolean
  readonly runId: string | undefined
  readonly message: string
  readonly options?: FollowUpOptions
}): InitializedFollowUpRun {
  const trimmedMessage = params.message.trim()
  if (trimmedMessage.length === 0) {
    throw new OrchestratorError('INVALID_CONFIG', 'Follow-up message must be non-empty')
  }
  const addAgents = params.options?.addAgents
  if (addAgents !== undefined && (!Number.isInteger(addAgents) || addAgents < 1)) {
    throw new OrchestratorError(
      'INVALID_CONFIG',
      `--add-agents must be a positive integer >= 1, received: ${String(addAgents)}`,
    )
  }

  const targetRunId = params.runId ?? params.workspaceManager.runId
  const existing = params.store.getRun(targetRunId)
  if (existing === null) {
    throw new OrchestratorError(
      'RUN_NOT_FOUND',
      `Cannot follow up on run "${targetRunId}": not found in SQLite store`,
    )
  }
  if (!TERMINAL_RUN_STATUSES.has(existing.status)) {
    throw new OrchestratorError(
      'INVALID_STATE',
      `Cannot follow up on run "${existing.id}": run is currently "${existing.status}". Use "sprawl resume ${existing.id}" or live steering instead.`,
      { runId: existing.id, status: existing.status },
    )
  }

  const baseConfig =
    params.config !== undefined && params.preservePersistedGuardrails === true
      ? reconcilePersistedGuardrails(existing, params.config)
      : params.config

  const previousStatus = existing.status
  const previousWinnerProposalId = existing.winnerProposalId
  const previousWinnerProposal =
    previousWinnerProposalId !== null ? params.store.getProposal(previousWinnerProposalId) : null
  const previousWinnerSummary = previousWinnerProposal?.summary ?? null
  const existingProposalIds = params.store.listProposals(existing.id).map((p) => p.id)

  const existingLead = params.store.getAgent(LEAD_COORDINATOR_AGENT_ID)
  const hasExistingLead = existingLead !== null && existingLead.runId === existing.id
  const currentTotalAgents = params.store.countAgents(existing.id)
  const effectiveTotalAgents = currentTotalAgents + (hasExistingLead ? 0 : 1)

  const effectiveBranchFactor = baseConfig?.branchFactor ?? existing.branchFactor
  const baseMaxAgents =
    baseConfig !== undefined
      ? params.preservePersistedGuardrails === true
        ? baseConfig.maxAgents
        : Math.max(existing.maxAgents, baseConfig.maxAgents)
      : existing.maxAgents

  let newMaxAgents = baseMaxAgents
  if (addAgents !== undefined) {
    newMaxAgents = Math.max(baseMaxAgents, effectiveTotalAgents) + addAgents
  } else if (effectiveTotalAgents >= baseMaxAgents) {
    newMaxAgents = effectiveTotalAgents + Math.max(1, effectiveBranchFactor)
  }
  const budgetExtended = newMaxAgents > existing.maxAgents

  const priorFollowUpEvents = params.store.listEvents(existing.id, {
    kind: 'follow_up_started',
  })
  const afterEventId = priorFollowUpEvents[priorFollowUpEvents.length - 1]?.id ?? 0

  const activeFollowUp = {
    message: trimmedMessage,
    previousStatus,
    previousWinnerProposalId,
    previousWinnerSummary,
    afterEventId,
    existingProposalIds,
  }

  const existingConfig = existing.config
  const mergedConfigJson =
    baseConfig !== undefined
      ? {
          ...baseConfig,
          maxAgents: newMaxAgents,
          activeFollowUp,
          ...(baseConfig.maxTimeMs === undefined &&
          Object.hasOwn(existingConfig, 'maxTimeMs') &&
          existingConfig['maxTimeMs'] === null
            ? { maxTimeMs: null }
            : {}),
          ...(baseConfig.maxCost === undefined &&
          Object.hasOwn(existingConfig, 'maxCost') &&
          existingConfig['maxCost'] === null
            ? { maxCost: null }
            : {}),
        }
      : {
          ...existingConfig,
          maxAgents: newMaxAgents,
          activeFollowUp,
        }

  const effectiveConfig: ResolvedRunConfig | undefined =
    baseConfig !== undefined
      ? {
          ...baseConfig,
          maxAgents: newMaxAgents,
        }
      : undefined

  params.store.updateRunConfig(existing.id, {
    ...(baseConfig !== undefined
      ? {
          branchFactor: baseConfig.branchFactor,
          maxDepth: baseConfig.maxDepth,
          maxConcurrent: baseConfig.maxConcurrent,
        }
      : {}),
    maxAgents: newMaxAgents,
    config: mergedConfigJson,
  })

  params.store.setRunWinnerProposal(existing.id, null)
  params.store.updateRunStatus(existing.id, 'running')

  // Cancel any leftover non-terminal agents (orphaned critics or interrupted non-a0 workers)
  // so the follow-up turn starts cleanly with a0 in control.
  for (const agent of params.store.listAgents(existing.id)) {
    if (agent.id === LEAD_COORDINATOR_AGENT_ID) {
      continue
    }
    if (!TERMINAL_AGENT_STATUSES.has(agent.status)) {
      params.store.transitionAgentStatus(agent.id, 'cancelled', { force: true })
    }
  }

  const events = params.store.listEvents(existing.id)
  const lastProcessedEventId = events[events.length - 1]?.id ?? 0

  return {
    run: params.store.getRun(existing.id) ?? existing,
    ...(effectiveConfig !== undefined ? { effectiveConfig } : {}),
    message: trimmedMessage,
    previousStatus,
    previousWinnerProposalId,
    previousWinnerSummary,
    budgetExtended,
    previousMaxAgents: existing.maxAgents,
    newMaxAgents,
    existingProposalIds,
    lastProcessedEventId,
  }
}

export async function activateFollowUpLeadAndDeliver(params: {
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly config: ResolvedRunConfig
  readonly initialized: InitializedFollowUpRun
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly soloGrindTracker?: LeadSoloGrindTracker
  readonly evaluator: ProposalEvaluator
  readonly profileHealth?: ProfileHealthTracker
  readonly notifiedAllChildrenDoneParents: Set<string>
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly scheduleFollowUpLaunch: (agentId: string, resumed: boolean) => void
}): Promise<AgentRecord> {
  const {
    store,
    workspaceManager,
    config,
    initialized,
    router,
    watchdog,
    soloGrindTracker,
    evaluator,
    profileHealth,
    notifiedAllChildrenDoneParents,
    clock,
    emit,
    scheduleFollowUpLaunch,
  } = params
  const { run } = initialized

  dismissOpenUserQuestions({
    runId: run.id,
    store,
    reason: 'superseded_by_follow_up',
    watchdog,
    ...(clock !== undefined ? { clock } : {}),
    emit,
  })

  profileHealth?.rehydrateFromStore(store, run.id)

  for (const proposalId of initialized.existingProposalIds) {
    evaluator.markEvaluated(proposalId)
  }
  watchdog.ignoreProposals(initialized.existingProposalIds)
  watchdog.disableLeadFramingGuardrail(LEAD_COORDINATOR_AGENT_ID)

  const rootChannel = store.getChannelByName(run.id, DEFAULT_CHANNEL_NAMES.rootScoped)
  const globalChannel = store.getChannelByName(run.id, DEFAULT_CHANNEL_NAMES.global)

  const existingLead = store.getAgent(LEAD_COORDINATOR_AGENT_ID)
  const isFreshSynthesisLead = existingLead === null || existingLead.runId !== run.id

  let leadAgent: AgentRecord
  if (!isFreshSynthesisLead) {
    try {
      await workspaceManager.reconnectAgentWorkspace(existingLead.id)
    } catch (error) {
      if (!isWorkspaceNotFound(error)) {
        throw error
      }
      await workspaceManager.createRootWorkspace(existingLead.id)
    }

    const previousAgentStatus = existingLead.status
    const needsRootChannel = existingLead.scopedChannelId === null && rootChannel !== null
    leadAgent = store.transitionAgentStatus(existingLead.id, 'queued', {
      force: true,
      ...(needsRootChannel ? { scopedChannelId: rootChannel.id } : {}),
    })

    if (previousAgentStatus !== 'queued') {
      emit({
        type: 'agent_status_changed',
        runId: run.id,
        timestamp: nowIso(clock),
        agent: leadAgent,
        previousStatus: previousAgentStatus,
      })
    }

    const existingChildren = store.getAgentChildren(leadAgent.id)
    if (
      existingChildren.length > 0 &&
      existingChildren.every((child) => TERMINAL_AGENT_STATUSES.has(child.status))
    ) {
      notifiedAllChildrenDoneParents.add(leadAgent.id)
    }
  } else {
    const healthyProfile =
      config.pool.profiles.find(
        (candidate) => profileHealth?.isUnhealthy(candidate.name) !== true,
      ) ?? config.pool.profiles[0]
    if (healthyProfile === undefined) {
      throw new OrchestratorError(
        'INVALID_CONFIG',
        'Cannot create synthesis coordinator a0 for follow-up: harness pool is empty',
      )
    }

    let workspace
    try {
      workspace = await workspaceManager.reconnectAgentWorkspace(LEAD_COORDINATOR_AGENT_ID)
    } catch (error) {
      if (!isWorkspaceNotFound(error)) {
        throw error
      }
      workspace = await workspaceManager.createRootWorkspace(LEAD_COORDINATOR_AGENT_ID)
    }

    leadAgent = store.createAgent({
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
      agentId: leadAgent.id,
      kind: 'agent_spawned',
      payload: {
        parentId: null,
        depth: 0,
        leadCoordinator: true,
        followUpSynthesisLead: true,
        profileName: leadAgent.profileName,
        harness: leadAgent.harness,
        hypothesis: leadAgent.hypothesis,
        angle: leadAgent.angle,
      },
    })

    emit({
      type: 'agent_spawned',
      runId: run.id,
      timestamp: nowIso(clock),
      agent: leadAgent,
    })
  }

  const whiteboardCmd = parseWhiteboardSlashCommand(initialized.message)
  if (whiteboardCmd !== null) {
    const persisted = persistHumanWhiteboardNote({
      store,
      runId: run.id,
      kind: whiteboardCmd.kind,
      body: whiteboardCmd.body,
    })
    if (whiteboardCmd.kind === 'finding') {
      store.advanceMessageReadWatermark(leadAgent.id, persisted.channel.id, persisted.message.id)
    }
    store.appendEvent({
      runId: run.id,
      agentId: null,
      kind: HUMAN_WHITEBOARD_NOTE_EVENT_KIND,
      payload: {
        noteKind: whiteboardCmd.kind,
        messageId: persisted.message.id,
        channelId: persisted.channel.id,
        channelName: persisted.channel.name,
        senderLabel: 'you',
        source: 'human',
        body: persisted.body,
        ...(persisted.rootCause !== undefined ? { rootCause: persisted.rootCause } : {}),
        steeredAgentIds: [],
        queuedAgentIds: [],
        wokenAgentIds: [leadAgent.id],
      },
    })
    emit({
      type: 'message_posted',
      runId: run.id,
      timestamp: nowIso(clock),
      message: persisted.message,
      channelKind: persisted.channel.kind,
      channelName: persisted.channel.name,
    })
  }

  const findings = collectChannelMessagesByName(store, run.id, DEFAULT_CHANNEL_NAMES.findings)
  const deadEnds = collectChannelMessagesByName(store, run.id, DEFAULT_CHANNEL_NAMES.deadEnds)

  // If this is a fresh synthesis a0 on a legacy --no-lead run, advance watermarks past
  // historical channel messages since we seed #findings, #dead-ends, and winner context directly.
  if (isFreshSynthesisLead) {
    store.readMessages({
      agentId: leadAgent.id,
      unreadOnly: true,
      advanceWatermark: true,
    })
  }

  const targetFollowUpChannel = rootChannel ?? globalChannel
  if (targetFollowUpChannel !== null) {
    const followUpMsg = store.postChannelMessage({
      runId: run.id,
      channelId: targetFollowUpChannel.id,
      senderAgentId: null,
      senderLabel: 'human',
      body: initialized.message,
      metadata: {
        kind: 'human_follow_up',
        targetAgentId: leadAgent.id,
        nonWake: true,
      },
    })
    store.advanceMessageReadWatermark(leadAgent.id, targetFollowUpChannel.id, followUpMsg.id)
    emit({
      type: 'message_posted',
      runId: run.id,
      timestamp: nowIso(clock),
      message: followUpMsg,
      channelKind: targetFollowUpChannel.kind,
      channelName: targetFollowUpChannel.name,
    })
  }

  store.appendEvent({
    runId: run.id,
    agentId: leadAgent.id,
    kind: 'follow_up_started',
    payload: {
      message: initialized.message,
      previousStatus: initialized.previousStatus,
      previousWinnerProposalId: initialized.previousWinnerProposalId,
      previousWinnerSummary: initialized.previousWinnerSummary,
      existingProposalIds: initialized.existingProposalIds,
      budgetExtended: initialized.budgetExtended,
      previousMaxAgents: initialized.previousMaxAgents,
      newMaxAgents: initialized.newMaxAgents,
      createdSynthesisLead: isFreshSynthesisLead,
    },
  })

  const remainingBudget = Math.max(0, run.maxAgents - store.countAgents(run.id))
  const followUpPrompt = formatFollowUpTurnPrompt({
    run,
    message: initialized.message,
    maxBranch: run.branchFactor,
    remainingBudget,
    previousStatus: initialized.previousStatus,
    previousWinnerSummary: initialized.previousWinnerSummary,
    findings,
    deadEnds,
    isFreshSynthesisLead,
  })

  watchdog.registerAgent(leadAgent.id)
  watchdog.recordProgress(leadAgent.id)
  soloGrindTracker?.recordHumanMessage(initialized.message)

  router.enqueueDirectPrompt(leadAgent.id, followUpPrompt, {
    reason: 'human_follow_up',
    priority: 25,
  })

  scheduleFollowUpLaunch(leadAgent.id, !isFreshSynthesisLead)
  return leadAgent
}
