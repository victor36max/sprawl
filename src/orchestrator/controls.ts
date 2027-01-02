import { randomUUID } from 'node:crypto'
import {
  driverSupportsLiveSteer,
  harnessSupportsLiveSteer,
  sessionSupportsLiveSteer,
  type AgentSessionHandle,
  type CliDriver,
  type HarnessKind,
} from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import type { SprawlToolService } from '@/mcp/tool-service'
import type { HarnessPoolProfile, SpawnChildSpec, SpawnChildrenToolResult } from '@/mcp/types'
import { synthesizeDiverseChildren } from '@/orchestrator/finalizer'
import type { ProfileHealthTracker } from '@/orchestrator/profile-health'
import {
  formatLeadFramingNudgePrompt,
  formatParentChildCompletionAlert,
  formatParentStallAlert,
  LEAD_COORDINATOR_AGENT_ID,
} from '@/orchestrator/prompts'
import { wakeParentIfAllChildrenTerminal, type MessageRouter } from '@/orchestrator/router'
import type { ConcurrencySemaphore } from '@/orchestrator/semaphore'
import { dismissOpenUserQuestions } from '@/orchestrator/user-question'
import {
  isHarnessKind,
  OrchestratorError,
  type CapKind,
  type LeadWaitingHumanReason,
  type OrchestratorEvent,
  type OrchestratorOutcome,
  type OrchestratorSnapshot,
  type OrchestratorSteerTarget,
  type StallReason,
  type SwarmOrchestratorOptions,
} from '@/orchestrator/types'
import type { SwarmWatchdog, WatchdogStallDecision } from '@/orchestrator/watchdog'
import {
  buildPrunedDeadEndMetadata,
  DEFAULT_CHANNEL_NAMES,
  isLeadCoordinatorAgent,
  TERMINAL_AGENT_STATUSES,
  nowIso,
  type AgentRecord,
  type ChannelRecord,
  type Clock,
  type MessageRecord,
  type ProposalRecord,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import type { WorkspaceManager } from '@/workspace/manager'

export function buildMcpHarnessPool(config: ResolvedRunConfig): readonly HarnessPoolProfile[] {
  return config.pool.profiles.map((profile) => ({
    name: profile.name,
    harness: profile.harness,
    model: profile.model ?? null,
    ...(profile.capabilities !== undefined && profile.capabilities.length > 0
      ? { capabilities: [...profile.capabilities] }
      : {}),
  }))
}

export function markAgentBranchExhausted(params: {
  readonly runId: string | null
  readonly store: SprawlStore
  readonly semaphore: ConcurrencySemaphore
  readonly router: MessageRouter
  readonly scheduledAgents: Set<string>
  readonly pendingWakeAgents: Set<string>
  readonly agentId: string
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly hasLiveSession: (agentId: string) => boolean
  readonly stopAgent: (agentId: string) => Promise<void>
  readonly trackTask: (task: Promise<void>) => void
  readonly awaitStop: boolean
}): Promise<void> {
  const { runId, store, semaphore, router, scheduledAgents, pendingWakeAgents, agentId } = params
  if (runId === null) {
    return Promise.resolve()
  }
  const agent = store.getAgent(agentId)
  if (agent !== null && !TERMINAL_AGENT_STATUSES.has(agent.status)) {
    const previousStatus = agent.status
    const updated = store.transitionAgentStatus(agent.id, 'completed', {
      force: previousStatus === 'queued',
    })
    params.emit({
      type: 'agent_status_changed',
      runId,
      timestamp: nowIso(params.clock),
      agent: updated,
      previousStatus,
    })
  }

  semaphore.cancelQueued(agentId, 'branch_exhausted')
  scheduledAgents.delete(agentId)
  pendingWakeAgents.delete(agentId)
  router.clearAgent(agentId)

  if (params.hasLiveSession(agentId) || semaphore.hasActive(agentId)) {
    const stopTask = params.stopAgent(agentId)
    params.trackTask(stopTask)
    if (params.awaitStop) {
      return stopTask
    }
  }
  return Promise.resolve()
}

export function allocateChildAgentId(
  store: SprawlStore,
  parent: AgentRecord,
  index: number,
): string {
  let seq = index + 1
  const isLeadRoot = isLeadCoordinatorAgent(parent)
  for (;;) {
    const candidate = isLeadRoot ? `a${String(seq)}` : `${parent.id}.${String(seq)}`
    if (candidate.length <= 100 && store.getAgent(candidate) === null) {
      return candidate
    }
    if (candidate.length > 100) {
      return `a-${randomUUID().replace(/-/g, '').slice(0, 10)}`
    }
    seq += 1
  }
}

export function notifyParentOfSolutionProposal(
  store: SprawlStore,
  router: MessageRouter,
  proposal: ProposalRecord,
): void {
  const proposer = store.getAgent(proposal.agentId)
  if (proposer === null || proposer.parentId === null) {
    return
  }
  const parent = store.getAgent(proposer.parentId)
  if (parent === null || TERMINAL_AGENT_STATUSES.has(parent.status)) {
    return
  }
  // ProposalEvaluator routes depth >= 1 child proposals to #findings and delivers a
  // structured child-deliverable wake prompt directly to a0 when a0 is active.
  if (proposer.depth > 0 && parent.id === LEAD_COORDINATOR_AGENT_ID) {
    return
  }
  if (parent.status === 'sleeping' || parent.status === 'running') {
    router.enqueueDirectPrompt(
      parent.id,
      `Child branch \`${proposer.id}\` called \`propose_solution\` (${proposal.id}): ${proposal.summary}`,
      { reason: 'child_proposed_solution', priority: 12 },
    )
  }
}

export function recordMessageWatchdogProgress(
  store: SprawlStore,
  watchdog: SwarmWatchdog,
  channel: ChannelRecord,
  senderAgentId: string | null,
  body: string,
): void {
  if (senderAgentId === null) {
    return
  }
  const sender = store.getAgent(senderAgentId)
  if (sender !== null && sender.status === 'running') {
    watchdog.recordActivity(senderAgentId)
  }
  if (channel.kind === 'findings') {
    watchdog.recordFindingPosted(senderAgentId, body)
    return
  }
  if (channel.kind === 'scoped' && channel.ownerAgentId === senderAgentId) {
    for (const child of store.getAgentChildren(senderAgentId)) {
      if (!TERMINAL_AGENT_STATUSES.has(child.status) && child.scopedChannelId === channel.id) {
        watchdog.recordProgress(child.id)
      }
    }
  }
}

export function resolveCapOrExhaustionOutcome(
  store: SprawlStore,
  run: RunRecord,
  reason: string,
): OrchestratorOutcome {
  const totalAgents = store.countAgents(run.id, { role: 'worker' })
  return totalAgents >= run.maxAgents || reason.includes('--max-') ? 'caps_exhausted' : 'unsolved'
}

export function notifyParentOfAgentFailure(params: {
  readonly store: SprawlStore
  readonly router: MessageRouter
  readonly watchdog?: SwarmWatchdog
  readonly agent: AgentRecord
  readonly detail: string
  readonly scheduleWake: (agentId: string, reason: string, priority: number) => void
}): void {
  const { store, router, watchdog, agent, detail, scheduleWake } = params
  if (agent.parentId === null) {
    return
  }
  const parent = store.getAgent(agent.parentId)
  if (parent !== null && !TERMINAL_AGENT_STATUSES.has(parent.status)) {
    watchdog?.recordCoordinatorProgress(parent.id)
    router.enqueueDirectPrompt(
      parent.id,
      formatParentChildCompletionAlert({ child: agent, status: 'failed', detail }),
      { reason: 'child_failed', priority: 14 },
    )
    scheduleWake(parent.id, 'child_failed', 14)
  }
}

export async function notifyParentOfChildStall(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly semaphore: ConcurrencySemaphore
  readonly router: MessageRouter
  readonly child: AgentRecord
  readonly parentAgentId: string
  readonly reason: StallReason
  readonly detail: string
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly hasLiveSession: (agentId: string) => boolean
  readonly stopAgent: (agentId: string) => Promise<void>
  readonly isRunActive: () => boolean
  readonly scheduleWake: (agentId: string, reason: string, priority: number) => void
}): Promise<void> {
  const {
    runId,
    store,
    semaphore,
    router,
    child,
    parentAgentId,
    reason,
    detail,
    clock,
    emit,
    hasLiveSession,
    stopAgent,
    isRunActive,
    scheduleWake,
  } = params

  router.enqueueDirectPrompt(parentAgentId, formatParentStallAlert({ child, reason, detail }), {
    reason: 'child_stalled',
    priority: 15,
  })

  // On time_budget_exceeded, a hung running child holds a live session and semaphore slot.
  // Stop it and transition running -> sleeping before waking the parent so --max-concurrent
  // saturation cannot deadlock the parent waiting for the hung child's slot.
  if (reason === 'time_budget_exceeded') {
    const freshChild = store.getAgent(child.id)
    if (freshChild !== null && freshChild.status === 'running') {
      const slept = store.transitionAgentStatus(freshChild.id, 'sleeping')
      emit({
        type: 'agent_status_changed',
        runId,
        timestamp: nowIso(clock),
        agent: slept,
        previousStatus: 'running',
      })
    }
    if (hasLiveSession(child.id) || semaphore.hasActive(child.id)) {
      await stopAgent(child.id)
    }
    if (!isRunActive()) {
      return
    }
  }

  scheduleWake(parentAgentId, 'child_stalled', 15)
}

export function recordWatchdogStallDetected(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly decision: WatchdogStallDecision
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
}): void {
  const { runId, store, decision, clock, emit } = params
  store.appendEvent({
    runId,
    agentId: decision.agent.id,
    kind: 'watchdog_stall_detected',
    payload: {
      reason: decision.reason,
      action: decision.action,
      detail: decision.detail,
      parentAgentId: decision.parentAgentId,
    },
  })
  emit({
    type: 'watchdog_stall_detected',
    runId,
    timestamp: nowIso(clock),
    agentId: decision.agent.id,
    reason: decision.reason,
    action: decision.action,
  })
}

export function completeWinningAgent(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly winnerAgentId: string | null
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
}): void {
  if (params.winnerAgentId === null) {
    return
  }
  const winner = params.store.getAgent(params.winnerAgentId)
  if (winner === null || TERMINAL_AGENT_STATUSES.has(winner.status)) {
    return
  }
  const previousStatus = winner.status
  const completed = params.store.transitionAgentStatus(winner.id, 'completed', {
    force: previousStatus === 'queued',
  })
  params.emit({
    type: 'agent_status_changed',
    runId: params.runId,
    timestamp: nowIso(params.clock),
    agent: completed,
    previousStatus,
  })
}

export function recordCapReached(params: {
  readonly runId: string | null
  readonly store: SprawlStore
  readonly cap: CapKind
  readonly detail: string
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
}): void {
  if (params.runId === null) {
    return
  }
  params.store.appendEvent({
    runId: params.runId,
    agentId: null,
    kind: 'cap_reached',
    payload: { cap: params.cap, detail: params.detail },
  })
  params.emit({
    type: 'cap_reached',
    runId: params.runId,
    timestamp: nowIso(params.clock),
    cap: params.cap,
    detail: params.detail,
  })
}

export async function terminatePrunedAgentSubtree(params: {
  readonly runId: string | null
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly semaphore: ConcurrencySemaphore
  readonly router: MessageRouter
  readonly scheduledAgents: Set<string>
  readonly pendingWakeAgents: Set<string>
  readonly winningProposalId: string | null
  readonly agentIds: readonly string[]
  readonly reason: string
  readonly stopAgent: (agentId: string) => Promise<void>
}): Promise<void> {
  const {
    runId,
    store,
    workspaceManager,
    semaphore,
    router,
    scheduledAgents,
    pendingWakeAgents,
    winningProposalId,
    agentIds,
    reason,
    stopAgent,
  } = params
  for (const id of agentIds) {
    semaphore.cancelQueued(id, reason)
    scheduledAgents.delete(id)
    pendingWakeAgents.delete(id)
    router.clearAgent(id)
  }
  await Promise.allSettled(agentIds.map((id) => stopAgent(id)))
  const resolvedWinnerProposalId =
    winningProposalId ?? (runId !== null ? store.getRun(runId)?.winnerProposalId : null)
  const winnerAgentId =
    resolvedWinnerProposalId !== null && resolvedWinnerProposalId !== undefined
      ? store.getProposal(resolvedWinnerProposalId)?.agentId
      : null
  for (const id of agentIds) {
    if (id !== winnerAgentId) {
      await workspaceManager.removeAgentWorkspace(id).catch(() => {})
    }
  }
}

export function buildOrchestratorSnapshot(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly semaphore: ConcurrencySemaphore | undefined
  readonly startedAtMs: number
  readonly nowMs: () => number
  readonly mcpBaseUrl: string | null
  readonly drivers?: ReadonlyMap<HarnessKind, CliDriver>
  readonly getLiveSession?: (
    agentId: string,
  ) => { readonly handle: AgentSessionHandle; readonly exited: boolean } | undefined
}): OrchestratorSnapshot {
  const { runId, store, semaphore, startedAtMs, nowMs, mcpBaseUrl, drivers, getLiveSession } =
    params
  const run = store.getRun(runId)
  if (run === null) {
    throw new OrchestratorError('RUN_NOT_FOUND', `Run "${runId}" not found`)
  }
  const agents = store.listAgents(runId)
  const workerAgents = agents.filter((agent) => agent.role === 'worker')

  let maxDepthReached = 0
  let totalTokensIn = 0
  let totalTokensOut = 0
  let totalCostUsd = 0
  const liveSteerByAgent: Record<string, boolean> = {}
  for (const agent of agents) {
    if (agent.role === 'worker') {
      if (agent.depth > maxDepthReached) {
        maxDepthReached = agent.depth
      }
      const liveEntry = getLiveSession?.(agent.id)
      if (liveEntry !== undefined && !liveEntry.exited) {
        liveSteerByAgent[agent.id] = sessionSupportsLiveSteer(liveEntry.handle)
      } else {
        const driver = isHarnessKind(agent.harness) ? drivers?.get(agent.harness) : undefined
        liveSteerByAgent[agent.id] =
          driver !== undefined
            ? driverSupportsLiveSteer(driver)
            : harnessSupportsLiveSteer(agent.harness)
      }
    }
    totalTokensIn += agent.tokensIn
    totalTokensOut += agent.tokensOut
    totalCostUsd += agent.costUsd
  }

  return {
    run,
    agents,
    activeSlots: semaphore?.activeCount ?? 0,
    maxConcurrent: run.maxConcurrent,
    queuedCount: semaphore?.queuedCount ?? 0,
    totalAgents: workerAgents.length,
    maxAgents: run.maxAgents,
    maxDepthReached,
    maxDepth: run.maxDepth,
    totalTokensIn,
    totalTokensOut,
    totalCostUsd,
    elapsedMs: startedAtMs > 0 ? Math.max(0, nowMs() - startedAtMs) : 0,
    mcpBaseUrl,
    liveSteerByAgent,
  }
}

function resolveAgentSteerChannel(
  store: SprawlStore,
  runId: string,
  agentId: string,
): ChannelRecord | null {
  const agent = store.getAgent(agentId)
  if (agent === null || agent.runId !== runId) {
    throw new OrchestratorError('AGENT_NOT_FOUND', `Agent "${agentId}" not found in run "${runId}"`)
  }
  if (agent.scopedChannelId !== null) {
    const scoped = store.getChannel(agent.scopedChannelId)
    if (scoped !== null) {
      return scoped
    }
  }
  return store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.global)
}

export function steerRun(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly target: OrchestratorSteerTarget
  readonly message: string
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly scheduleWake: (agentId: string, reason: string, priority: number) => void
}): MessageRecord {
  const { runId, store, router, watchdog, target, clock, emit, scheduleWake } = params
  const body = params.message.trim()
  if (body.length === 0) {
    throw new OrchestratorError('INVALID_CONFIG', 'Steering message must be non-empty')
  }
  dismissOpenUserQuestions({
    runId,
    store,
    reason: 'superseded_by_human_steer',
    ...(clock !== undefined ? { clock } : {}),
    emit,
  })

  const channel =
    target.scope === 'global'
      ? store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.global)
      : resolveAgentSteerChannel(store, runId, target.agentId)
  if (channel === null) {
    throw new OrchestratorError('INVALID_STATE', 'Target steering channel could not be resolved')
  }

  const posted = store.postChannelMessage({
    runId,
    channelId: channel.id,
    senderAgentId: null,
    senderLabel: 'human',
    body,
    metadata: {
      kind: 'human_steer',
      scope: target.scope,
      ...(target.scope === 'agent'
        ? { targetAgentId: target.agentId, wakeTargets: [target.agentId] }
        : {}),
    },
  })

  store.appendEvent({
    runId,
    agentId: target.scope === 'agent' ? target.agentId : null,
    kind: 'human_steered',
    payload: { messageId: posted.id, channelId: channel.id, scope: target.scope },
  })

  emit({
    type: 'message_posted',
    runId,
    timestamp: nowIso(clock),
    message: posted,
    channelKind: channel.kind,
    channelName: channel.name,
  })

  if (target.scope === 'agent') {
    watchdog.recordProgress(target.agentId)
    const targetAgent = store.getAgent(target.agentId)
    if (targetAgent !== null && targetAgent.status === 'sleeping') {
      scheduleWake(target.agentId, 'human_steer', 20)
    }
  } else {
    for (const worker of store.listAgents(runId, { role: 'worker' })) {
      if (!TERMINAL_AGENT_STATUSES.has(worker.status)) {
        watchdog.recordProgress(worker.id)
      }
    }
    router.routeMessagePosted({ channel, message: posted, senderAgentId: null })
  }

  return posted
}

export async function pruneBranchManually(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly router: MessageRouter
  readonly watchdog?: SwarmWatchdog
  readonly agentId: string
  readonly reason: string
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly onEventAppended?: (eventId: number) => void
  readonly terminateAndCleanup: (agentIds: readonly string[], reason: string) => Promise<void>
  readonly requestQuiescenceCheck: () => void
}): Promise<readonly AgentRecord[]> {
  const {
    runId,
    store,
    router,
    watchdog,
    agentId,
    reason,
    clock,
    emit,
    onEventAppended,
    terminateAndCleanup,
    requestQuiescenceCheck,
  } = params

  const target = store.getAgent(agentId)
  if (target === null || target.runId !== runId) {
    throw new OrchestratorError('AGENT_NOT_FOUND', `Agent "${agentId}" not found in run "${runId}"`)
  }

  const subtree = [target, ...store.getAgentDescendants(target.id)]
  const toPrune = subtree.filter((agent) => !TERMINAL_AGENT_STATUSES.has(agent.status))
  if (toPrune.length === 0) {
    return []
  }

  const prunedRecords: AgentRecord[] = []
  const deadEndsChannel = store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.deadEnds)
  let deadEndsMessage: MessageRecord | null = null
  let appendedEventId: number | null = null

  store.transaction(() => {
    for (const agent of toPrune) {
      const previousStatus = agent.status
      const updated = store.transitionAgentStatus(agent.id, 'pruned')
      prunedRecords.push(updated)
      emit({
        type: 'agent_status_changed',
        runId,
        timestamp: nowIso(clock),
        agent: updated,
        previousStatus,
      })
    }

    if (deadEndsChannel !== null) {
      const prunedAgentIds = prunedRecords.map((a) => a.id)
      const deadEnd = buildPrunedDeadEndMetadata({
        target,
        prunedAgentIds,
        reason,
        source: 'manual_prune',
      })
      deadEndsMessage = store.postChannelMessage({
        runId,
        channelId: deadEndsChannel.id,
        senderAgentId: null,
        senderLabel: 'orchestrator',
        body: [
          `[Manual Prune] ${target.id}`,
          `Hypothesis: ${target.hypothesis}`,
          `Reason: ${reason}`,
          `Pruned agents (${String(prunedRecords.length)}): ${prunedAgentIds.join(', ')}`,
        ].join('\n'),
        metadata: {
          type: 'manual_prune',
          targetAgentId: target.id,
          prunedAgentIds,
          reason,
          deadEnd,
        },
      })
    }

    const appendedEvent = store.appendEvent({
      runId,
      agentId: target.id,
      kind: 'branch_pruned',
      payload: {
        parentAgentId: target.parentId,
        targetAgentId: target.id,
        prunedAgentIds: prunedRecords.map((a) => a.id),
        reason,
        manual: true,
      },
    })
    appendedEventId = appendedEvent.id
  })

  if (appendedEventId !== null) {
    onEventAppended?.(appendedEventId)
  }

  const prunedIds = prunedRecords.map((a) => a.id)
  await terminateAndCleanup(prunedIds, reason)

  if (deadEndsMessage !== null && deadEndsChannel !== null) {
    emit({
      type: 'message_posted',
      runId,
      timestamp: nowIso(clock),
      message: deadEndsMessage,
      channelKind: deadEndsChannel.kind,
      channelName: deadEndsChannel.name,
    })
  }

  emit({
    type: 'branch_pruned',
    runId,
    timestamp: nowIso(clock),
    parentAgentId: target.parentId,
    targetAgentId: target.id,
    prunedAgentIds: prunedIds,
    reason,
  })

  if (target.parentId !== null) {
    const parent = store.getAgent(target.parentId)
    if (parent !== null && !TERMINAL_AGENT_STATUSES.has(parent.status)) {
      watchdog?.recordCoordinatorProgress(parent.id)
      router.enqueueDirectPrompt(
        parent.id,
        formatParentChildCompletionAlert({
          child: target,
          status: 'pruned',
          detail: `Manually pruned: ${reason}`,
        }),
        { reason: 'child_pruned', priority: 10 },
      )
    }
  }

  requestQuiescenceCheck()
  return prunedRecords
}

export async function expandBranch(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly drivers: ReadonlyMap<HarnessKind, CliDriver>
  readonly config: ResolvedRunConfig
  readonly semaphore: ConcurrencySemaphore
  readonly scheduledAgents: Set<string>
  readonly pendingWakeAgents?: Set<string>
  readonly toolService: SprawlToolService
  readonly agentId: string
  readonly customChildren?: readonly SpawnChildSpec[]
  readonly source: 'manual' | 'watchdog'
  readonly customSynthesizer?: SwarmOrchestratorOptions['synthesizeChildren']
  readonly synthesizerTimeoutMs?: number
  readonly profileHealth?: ProfileHealthTracker
  readonly signal: AbortSignal
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly emitCapReached: (cap: CapKind, detail: string) => void
  readonly stopRunningAgent?: (agentId: string, reason: string) => Promise<void>
  readonly onBeforeSpawn?: (agentId: string, source: 'manual' | 'watchdog') => void
  readonly onAfterSpawn?: (agentId: string) => void
}): Promise<SpawnChildrenToolResult> {
  const {
    runId,
    store,
    workspaceManager,
    drivers,
    config,
    semaphore,
    scheduledAgents,
    pendingWakeAgents,
    toolService,
    agentId,
    customChildren,
    source,
    signal,
    clock,
    emit,
    emitCapReached,
    stopRunningAgent,
    onBeforeSpawn,
    onAfterSpawn,
  } = params

  if (signal.aborted) {
    throw new OrchestratorError('INVALID_STATE', `Branch expansion aborted for "${agentId}"`)
  }

  const run = store.getRun(runId)
  const agent = store.getAgent(agentId)
  if (run === null) {
    throw new OrchestratorError('RUN_NOT_FOUND', `Run "${runId}" not found`)
  }
  if (agent === null || agent.runId !== runId) {
    throw new OrchestratorError('AGENT_NOT_FOUND', `Agent "${agentId}" not found`)
  }
  if (TERMINAL_AGENT_STATUSES.has(agent.status)) {
    throw new OrchestratorError(
      'INVALID_STATE',
      `Cannot expand agent "${agentId}" in terminal status "${agent.status}"`,
    )
  }
  if (agent.specialization === 'falsifier') {
    throw new OrchestratorError(
      'ROLE_PERMISSION_DENIED',
      `Cannot expand agent "${agent.id}": specialization "falsifier" has spawn_children disabled.`,
      { agentId: agent.id, specialization: agent.specialization, tool: 'spawn_children' },
    )
  }

  const totalAgents = store.countAgents(runId)
  const remainingBudget = Math.max(0, run.maxAgents - totalAgents)
  if (agent.depth + 1 > run.maxDepth) {
    emitCapReached(
      'max_depth',
      `Cannot expand ${agent.id}: depth exceeds max_depth ${String(run.maxDepth)}`,
    )
    throw new OrchestratorError(
      'CAP_EXHAUSTED',
      `Cannot expand "${agent.id}": exceeds max_depth (${String(run.maxDepth)})`,
    )
  }
  const requiredChildren = customChildren !== undefined ? customChildren.length : 1
  if (remainingBudget < 1 || requiredChildren > remainingBudget) {
    emitCapReached(
      'max_agents',
      `Cannot expand ${agent.id}: remaining agent budget is ${String(remainingBudget)} (max_agents ${String(run.maxAgents)})`,
    )
    throw new OrchestratorError(
      'CAP_EXHAUSTED',
      `Cannot expand "${agent.id}": exceeds max_agents (${String(run.maxAgents)}, remaining budget: ${String(remainingBudget)})`,
    )
  }

  if (agent.status === 'queued') {
    semaphore.cancelQueued(agent.id, 'expanded_before_start')
    scheduledAgents.delete(agent.id)
    pendingWakeAgents?.delete(agent.id)
    const previousStatus = agent.status
    const slept = store.transitionAgentStatus(agent.id, 'sleeping', { force: true })
    emit({
      type: 'agent_status_changed',
      runId,
      timestamp: nowIso(clock),
      agent: slept,
      previousStatus,
    })
    if (semaphore.hasActive(agent.id)) {
      if (stopRunningAgent !== undefined) {
        await stopRunningAgent(agent.id, 'expanded_before_start')
      } else {
        semaphore.release(agent.id)
      }
      const afterStop = store.getAgent(agent.id)
      if (afterStop === null || TERMINAL_AGENT_STATUSES.has(afterStop.status)) {
        throw new OrchestratorError(
          'INVALID_STATE',
          `Cannot expand agent "${agentId}" after stopping: status is "${afterStop?.status ?? 'missing'}"`,
        )
      }
    }
  } else if (agent.status === 'running') {
    semaphore.cancelQueued(agent.id, 'expanded_while_running')
    scheduledAgents.delete(agent.id)
    pendingWakeAgents?.delete(agent.id)
    await stopRunningAgent?.(agent.id, 'expanded_while_running')
    if (signal.aborted) {
      throw new OrchestratorError('INVALID_STATE', `Branch expansion aborted for "${agentId}"`)
    }
    const afterStop = store.getAgent(agent.id)
    if (afterStop === null || TERMINAL_AGENT_STATUSES.has(afterStop.status)) {
      throw new OrchestratorError(
        'INVALID_STATE',
        `Cannot expand agent "${agentId}" after stopping: status is "${afterStop?.status ?? 'missing'}"`,
      )
    }
    if (afterStop.status === 'running') {
      const slept = store.transitionAgentStatus(agent.id, 'sleeping')
      emit({
        type: 'agent_status_changed',
        runId,
        timestamp: nowIso(clock),
        agent: slept,
        previousStatus: 'running',
      })
    }
  } else {
    semaphore.cancelQueued(agent.id, 'expanded_before_wake')
    pendingWakeAgents?.delete(agent.id)
    if (semaphore.hasActive(agent.id)) {
      if (stopRunningAgent !== undefined) {
        await stopRunningAgent(agent.id, 'expanded_before_wake')
      } else {
        semaphore.release(agent.id)
      }
    }
  }

  if (signal.aborted) {
    throw new OrchestratorError('INVALID_STATE', `Branch expansion aborted for "${agentId}"`)
  }

  const parentForSynth = store.getAgent(agent.id) ?? agent
  const childrenSpecs =
    customChildren ??
    (await synthesizeDiverseChildren({
      store,
      run,
      parent: parentForSynth,
      drivers,
      config,
      runDir: workspaceManager.directories.runDir,
      ...(params.profileHealth !== undefined ? { profileHealth: params.profileHealth } : {}),
      ...(params.customSynthesizer !== undefined
        ? { customSynthesizer: params.customSynthesizer }
        : {}),
      ...(params.synthesizerTimeoutMs !== undefined
        ? { timeoutMs: params.synthesizerTimeoutMs }
        : {}),
      signal,
    }))

  if (signal.aborted) {
    throw new OrchestratorError('INVALID_STATE', `Branch expansion aborted for "${agentId}"`)
  }
  const latestParent = store.getAgent(agent.id)
  if (latestParent === null || TERMINAL_AGENT_STATUSES.has(latestParent.status)) {
    throw new OrchestratorError(
      'INVALID_STATE',
      `Cannot expand agent "${agentId}": status changed to "${latestParent?.status ?? 'missing'}"`,
    )
  }

  onBeforeSpawn?.(agent.id, source)
  try {
    return await toolService.spawnChildren(
      { runId, agentId: agent.id },
      { children: [...childrenSpecs] },
    )
  } finally {
    onAfterSpawn?.(agent.id)
  }
}

export function cancelRemainingNonTerminalAgents(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly excludeAgentId?: string | null
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
}): void {
  const agents = params.store.listAgents(params.runId)
  for (const agent of agents) {
    if (agent.id === params.excludeAgentId || TERMINAL_AGENT_STATUSES.has(agent.status)) {
      continue
    }
    const previousStatus = agent.status
    const cancelled = params.store.transitionAgentStatus(agent.id, 'cancelled')
    params.emit({
      type: 'agent_status_changed',
      runId: params.runId,
      timestamp: nowIso(params.clock),
      agent: cancelled,
      previousStatus,
    })
  }
}

export async function evaluateSwarmQuiescence(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly notifiedAllChildrenDoneParents: Set<string>
  readonly scheduleLaunch: (agentId: string, resumed: boolean) => void
  readonly scheduleWake: (agentId: string, reason: string, priority: number) => void
  readonly handleWatchdogStall: (
    decision: NonNullable<ReturnType<SwarmWatchdog['evaluateCleanExit']>>,
  ) => Promise<void>
  readonly markBranchExhausted: (agentId: string) => void
  readonly requestQuiescenceCheck: () => void
  readonly finalizeOnExhaustion: (reason: string) => Promise<void>
  readonly continuousMode?: boolean
  readonly onLeadAwaitingHuman?: (reason?: LeadWaitingHumanReason) => void
}): Promise<void> {
  const {
    runId,
    store,
    router,
    watchdog,
    notifiedAllChildrenDoneParents,
    scheduleLaunch,
    scheduleWake,
    handleWatchdogStall,
    markBranchExhausted,
    requestQuiescenceCheck,
    finalizeOnExhaustion,
    continuousMode = false,
    onLeadAwaitingHuman,
  } = params

  const workers = store.listAgents(runId, { role: 'worker' })
  const nonTerminal = workers.filter((agent) => !TERMINAL_AGENT_STATUSES.has(agent.status))
  if (nonTerminal.length === 0) {
    await finalizeOnExhaustion('All branches finished')
    return
  }

  if (nonTerminal.some((agent) => agent.status === 'running')) {
    return
  }

  const queued = nonTerminal.filter((agent) => agent.status === 'queued')
  if (queued.length > 0) {
    for (const agent of queued) {
      scheduleLaunch(agent.id, true)
    }
    return
  }

  let wokeAny = false
  for (const agent of nonTerminal) {
    if (
      isLeadCoordinatorAgent(agent) &&
      (watchdog.isAwaitingHuman(agent.id) || watchdog.hasPendingUserQuestion())
    ) {
      continue
    }
    if (agent.status === 'sleeping' && router.hasPendingWork(agent.id)) {
      scheduleWake(agent.id, 'quiescent_unread', 10)
      wokeAny = true
    }
  }
  if (wokeAny) {
    return
  }

  for (const agent of nonTerminal) {
    if (
      wakeParentIfAllChildrenTerminal({
        store,
        router,
        parent: agent,
        notifiedAllChildrenDoneParents,
        scheduleWake,
      })
    ) {
      watchdog.recordCoordinatorProgress(agent.id)
      wokeAny = true
    }
  }
  if (wokeAny) {
    return
  }

  const run = store.getRun(runId)
  if (run !== null) {
    for (const agent of nonTerminal) {
      const nudge = watchdog.consumeLeadFramingNudge(agent.id)
      if (nudge !== null) {
        const remainingBudget = Math.max(0, run.maxAgents - store.countAgents(run.id))
        router.enqueueDirectPrompt(
          agent.id,
          formatLeadFramingNudgePrompt({
            maxBranch: run.branchFactor,
            remainingBudget,
            turnsUsed: nudge.turnsUsed,
            budget: nudge.budget,
          }),
          { reason: 'lead_framing_nudge', priority: 14 },
        )
        scheduleWake(agent.id, 'lead_framing_nudge', 14)
        return
      }
    }
  }

  let triggeredStall = false
  let leadWaitingForHuman = false
  for (const agent of nonTerminal) {
    if (agent.status !== 'sleeping') {
      continue
    }
    const children = store.getAgentChildren(agent.id)
    if (children.some((child) => !TERMINAL_AGENT_STATUSES.has(child.status))) {
      continue
    }
    if (
      isLeadCoordinatorAgent(agent) &&
      (continuousMode || watchdog.isAwaitingHuman(agent.id) || watchdog.hasPendingUserQuestion())
    ) {
      leadWaitingForHuman = true
      continue
    }
    const decision = watchdog.evaluateCleanExit(agent.id)
    if (decision !== null) {
      triggeredStall = true
      await handleWatchdogStall(decision)
    } else {
      markBranchExhausted(agent.id)
      triggeredStall = true
    }
  }

  if (triggeredStall) {
    requestQuiescenceCheck()
    return
  }

  if (leadWaitingForHuman) {
    onLeadAwaitingHuman?.(watchdog.hasPendingUserQuestion() ? 'user_question' : undefined)
    return
  }

  await finalizeOnExhaustion('Swarm reached quiescence with no further runnable branches')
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
