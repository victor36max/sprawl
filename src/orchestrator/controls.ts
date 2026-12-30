import type { CliDriver, HarnessKind } from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import type { SprawlToolService } from '@/mcp/tool-service'
import type { SpawnChildSpec, SpawnChildrenToolResult } from '@/mcp/types'
import { synthesizeDiverseChildren } from '@/orchestrator/finalizer'
import { formatParentChildCompletionAlert } from '@/orchestrator/prompts'
import type { MessageRouter } from '@/orchestrator/router'
import type { ConcurrencySemaphore } from '@/orchestrator/semaphore'
import {
  OrchestratorError,
  type CapKind,
  type HumanGateState,
  type OrchestratorEvent,
  type OrchestratorSnapshot,
  type OrchestratorSteerTarget,
  type SwarmOrchestratorOptions,
} from '@/orchestrator/types'
import type { SwarmWatchdog } from '@/orchestrator/watchdog'
import {
  DEFAULT_CHANNEL_NAMES,
  TERMINAL_AGENT_STATUSES,
  nowIso,
  type AgentRecord,
  type ChannelRecord,
  type Clock,
  type MessageRecord,
  type SprawlStore,
} from '@/store/index'
import type { WorkspaceManager } from '@/workspace/manager'

export function buildOrchestratorSnapshot(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly semaphore: ConcurrencySemaphore | undefined
  readonly startedAtMs: number
  readonly nowMs: () => number
  readonly pendingHumanGate: HumanGateState | null
  readonly mcpBaseUrl: string | null
}): OrchestratorSnapshot {
  const { runId, store, semaphore, startedAtMs, nowMs, pendingHumanGate, mcpBaseUrl } = params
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
  for (const agent of agents) {
    if (agent.role === 'worker' && agent.depth > maxDepthReached) {
      maxDepthReached = agent.depth
    }
    totalTokensIn += agent.tokensIn
    totalTokensOut += agent.tokensOut
    totalCostUsd += agent.costUsd
  }

  const bestProposal =
    run.winnerProposalId !== null
      ? store.getProposal(run.winnerProposalId)
      : run.verifyMode === 'numeric'
        ? store.getBestVerifiedProposal(runId, run.verifyDirection ?? 'max')
        : null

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
    pendingHumanGate,
    bestProposal,
    mcpBaseUrl,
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
      ...(target.scope === 'agent' ? { targetAgentId: target.agentId } : {}),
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
  readonly agentId: string
  readonly reason: string
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly terminateAndCleanup: (agentIds: readonly string[], reason: string) => Promise<void>
  readonly requestQuiescenceCheck: () => void
}): Promise<readonly AgentRecord[]> {
  const {
    runId,
    store,
    router,
    agentId,
    reason,
    clock,
    emit,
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
      deadEndsMessage = store.postChannelMessage({
        runId,
        channelId: deadEndsChannel.id,
        senderAgentId: null,
        senderLabel: 'orchestrator',
        body: [
          `[Manual Prune] ${target.id}`,
          `Hypothesis: ${target.hypothesis}`,
          `Reason: ${reason}`,
          `Pruned agents (${String(prunedRecords.length)}): ${prunedRecords.map((a) => a.id).join(', ')}`,
        ].join('\n'),
        metadata: {
          type: 'manual_prune',
          targetAgentId: target.id,
          prunedAgentIds: prunedRecords.map((a) => a.id),
          reason,
        },
      })
    }

    store.appendEvent({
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
  })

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
  readonly toolService: SprawlToolService
  readonly agentId: string
  readonly customChildren?: readonly SpawnChildSpec[]
  readonly source: 'manual' | 'watchdog' | 'human_gate'
  readonly customSynthesizer?: SwarmOrchestratorOptions['synthesizeChildren']
  readonly synthesizerTimeoutMs?: number
  readonly signal: AbortSignal
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly emitCapReached: (cap: CapKind, detail: string) => void
}): Promise<SpawnChildrenToolResult> {
  const {
    runId,
    store,
    workspaceManager,
    drivers,
    config,
    semaphore,
    scheduledAgents,
    toolService,
    agentId,
    customChildren,
    source,
    signal,
    clock,
    emit,
    emitCapReached,
  } = params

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

  const totalAgents = store.countAgents(runId)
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
  if (totalAgents + run.branchFactor > run.maxAgents) {
    emitCapReached(
      'max_agents',
      `Cannot expand ${agent.id}: total agents would exceed max_agents ${String(run.maxAgents)}`,
    )
    throw new OrchestratorError(
      'CAP_EXHAUSTED',
      `Cannot expand "${agent.id}": exceeds max_agents (${String(run.maxAgents)})`,
    )
  }

  if (agent.status === 'queued') {
    semaphore.cancelQueued(agent.id, 'expanded_before_start')
    scheduledAgents.delete(agent.id)
    const previousStatus = agent.status
    const running = store.transitionAgentStatus(agent.id, 'running')
    const slept = store.transitionAgentStatus(running.id, 'sleeping')
    emit({
      type: 'agent_status_changed',
      runId,
      timestamp: nowIso(clock),
      agent: slept,
      previousStatus,
    })
  }

  const childrenSpecs =
    customChildren ??
    (await synthesizeDiverseChildren({
      store,
      run,
      parent: agent,
      drivers,
      config,
      runDir: workspaceManager.directories.runDir,
      ...(params.customSynthesizer !== undefined
        ? { customSynthesizer: params.customSynthesizer }
        : {}),
      ...(params.synthesizerTimeoutMs !== undefined
        ? { timeoutMs: params.synthesizerTimeoutMs }
        : {}),
      signal,
    }))

  const result = await toolService.spawnChildren(
    { runId, agentId: agent.id },
    { children: [...childrenSpecs] },
  )

  if (source !== 'manual') {
    emit({
      type: 'children_spawned',
      runId,
      timestamp: nowIso(clock),
      parentId: result.parent.id,
      scopedChannelId: result.scopedChannel.id,
      children: result.children,
      source,
    })
  }

  return result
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
  } = params

  const workers = store.listAgents(runId, { role: 'worker' })
  const nonTerminal = workers.filter((agent) => !TERMINAL_AGENT_STATUSES.has(agent.status))
  if (nonTerminal.length === 0) {
    await finalizeOnExhaustion('All branches finished')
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
    if (agent.status === 'sleeping' && router.hasPendingWork(agent.id)) {
      scheduleWake(agent.id, 'quiescent_unread', 10)
      wokeAny = true
    }
  }
  if (wokeAny) {
    return
  }

  for (const agent of nonTerminal) {
    if (agent.status !== 'sleeping' || notifiedAllChildrenDoneParents.has(agent.id)) {
      continue
    }
    const children = store.getAgentChildren(agent.id)
    if (
      children.length > 0 &&
      children.every((child) => TERMINAL_AGENT_STATUSES.has(child.status))
    ) {
      notifiedAllChildrenDoneParents.add(agent.id)
      const summary = children.map((c) => `${c.id}:${c.status}`).join(', ')
      router.enqueueDirectPrompt(
        agent.id,
        `All child branches under \`${agent.id}\` have finished (${summary}). Synthesize findings to call \`propose_solution\`, spawn a new cohort if budget permits, or conclude.`,
        { reason: 'all_children_completed', priority: 12 },
      )
      scheduleWake(agent.id, 'all_children_completed', 12)
      wokeAny = true
    }
  }
  if (wokeAny) {
    return
  }

  let triggeredStall = false
  for (const agent of nonTerminal) {
    if (agent.status !== 'sleeping') {
      continue
    }
    const children = store.getAgentChildren(agent.id)
    if (children.some((child) => !TERMINAL_AGENT_STATUSES.has(child.status))) {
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

  await finalizeOnExhaustion('Swarm reached quiescence with no further runnable branches')
}
