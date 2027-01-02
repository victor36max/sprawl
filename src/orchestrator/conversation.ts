import { steerRun } from '@/orchestrator/controls'
import { formatHumanMessageForLeadPrompt } from '@/orchestrator/prompts'
import type { MessageRouter } from '@/orchestrator/router'
import type { ConcurrencySemaphore } from '@/orchestrator/semaphore'
import {
  answerPendingUserQuestionForLead,
  dismissOpenUserQuestions,
  validateQuestionSelection,
} from '@/orchestrator/user-question'
import {
  OrchestratorError,
  type InterruptLeadResult,
  type LeadWaitingHumanReason,
  type OrchestratorEvent,
  type SendHumanMessageOptions,
  type SendHumanMessageResult,
  type StopAllActiveResult,
} from '@/orchestrator/types'
import { deliverHumanWhiteboardNote, parseWhiteboardSlashCommand } from '@/orchestrator/whiteboard'
import type { SwarmWatchdog } from '@/orchestrator/watchdog'
import {
  DEFAULT_CHANNEL_NAMES,
  isLeadCoordinatorAgent,
  LEAD_COORDINATOR_AGENT_ID,
  nowIso,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type ChannelRecord,
  type Clock,
  type MessageRecord,
  type SprawlStore,
} from '@/store/index'

const EXPLICIT_MENTION_PREFIX = /^@(global|a\d+(?:\.\d+)*)\s+([\s\S]+)$/i

export interface ParsedHumanMessageTarget {
  readonly scope: 'agent' | 'global'
  readonly targetAgentId: string | null
  readonly body: string
}

/**
 * Resolves the recipient of a human message from either an explicit `target` option
 * (`'a0'`, `'a2'`, `'@a2'`, `'global'`), an inline `@aN <msg>` / `@global <msg>` prefix,
 * or defaults to root lead `a0` (falling back to `'global'` if `a0` does not exist).
 */
export function parseHumanMessageTarget(params: {
  readonly store: SprawlStore
  readonly runId: string
  readonly message: string
  readonly explicitTarget?: string
}): ParsedHumanMessageTarget {
  const trimmed = params.message.trim()
  if (trimmed.length === 0) {
    throw new OrchestratorError('INVALID_CONFIG', 'Human message must be non-empty')
  }

  const rawExplicit = params.explicitTarget?.trim()
  if (rawExplicit !== undefined && rawExplicit.length > 0) {
    const normalized = rawExplicit.startsWith('@') ? rawExplicit.slice(1) : rawExplicit
    if (normalized.toLowerCase() === 'global') {
      return { scope: 'global', targetAgentId: null, body: trimmed }
    }
    const agent = params.store.getAgent(normalized)
    if (agent === null || agent.runId !== params.runId) {
      throw new OrchestratorError(
        'AGENT_NOT_FOUND',
        `Target agent "${normalized}" not found in run "${params.runId}"`,
      )
    }
    return { scope: 'agent', targetAgentId: agent.id, body: trimmed }
  }

  const mentionMatch = EXPLICIT_MENTION_PREFIX.exec(trimmed)
  if (mentionMatch !== null) {
    const mentionTarget = mentionMatch[1]
    const mentionBody = mentionMatch[2]?.trim() ?? ''
    if (mentionTarget !== undefined && mentionBody.length > 0) {
      if (mentionTarget.toLowerCase() === 'global') {
        return { scope: 'global', targetAgentId: null, body: mentionBody }
      }
      const agent = params.store.getAgent(mentionTarget)
      if (agent === null || agent.runId !== params.runId) {
        throw new OrchestratorError(
          'AGENT_NOT_FOUND',
          `Target agent "${mentionTarget}" not found in run "${params.runId}"`,
        )
      }
      return { scope: 'agent', targetAgentId: agent.id, body: mentionBody }
    }
  }

  const lead = params.store.getAgent(LEAD_COORDINATOR_AGENT_ID)
  if (lead !== null && lead.runId === params.runId) {
    return { scope: 'agent', targetAgentId: lead.id, body: trimmed }
  }

  return { scope: 'global', targetAgentId: null, body: trimmed }
}

/**
 * Lists all non-terminal descendant specialists under `leadAgentId` in this run.
 */
export function listActiveChildSpecialists(
  store: SprawlStore,
  runId: string,
  leadAgentId = LEAD_COORDINATOR_AGENT_ID,
): readonly AgentRecord[] {
  return store
    .getAgentDescendants(leadAgentId)
    .filter((agent) => agent.runId === runId && !TERMINAL_AGENT_STATUSES.has(agent.status))
}

export function resolveChatChannelForAgent(
  store: SprawlStore,
  runId: string,
  agent: AgentRecord | null,
): ChannelRecord | null {
  if (agent !== null && isLeadCoordinatorAgent(agent)) {
    return (
      store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.rootScoped) ??
      (agent.scopedChannelId !== null ? store.getChannel(agent.scopedChannelId) : null) ??
      store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.global)
    )
  }
  if (agent !== null && agent.scopedChannelId !== null) {
    const scoped = store.getChannel(agent.scopedChannelId)
    if (scoped !== null) {
      return scoped
    }
  }
  return (
    store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.rootScoped) ??
    store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.global)
  )
}

export async function deliverHumanMessage(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly continuousMode: boolean
  readonly message: string
  readonly options?: SendHumanMessageOptions
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly steerAgent: (agentId: string, prompt: string) => Promise<boolean>
  readonly interruptLead: (
    reason?: string,
    options?: { readonly preservePendingQuestion?: boolean },
  ) => Promise<InterruptLeadResult>
  readonly interruptAgent: (agentId: string) => Promise<void>
  readonly clearLeadWaitingHuman: () => void
  readonly wasLeadRecentlyInterrupted: () => boolean
  readonly onLeadHumanMessage?: (message: string) => void
  readonly scheduleWake: (agentId: string, reason: string, priority: number) => void
  readonly scheduleLaunch: (agentId: string, resumed: boolean, priority: number) => void
}): Promise<SendHumanMessageResult> {
  const {
    runId,
    store,
    router,
    watchdog,
    continuousMode,
    options,
    clock,
    emit,
    steerAgent,
    interruptLead,
    interruptAgent,
    clearLeadWaitingHuman,
    wasLeadRecentlyInterrupted,
    onLeadHumanMessage,
    scheduleWake,
    scheduleLaunch,
  } = params

  if (options?.target === undefined) {
    const whiteboard = parseWhiteboardSlashCommand(params.message)
    if (whiteboard !== null) {
      if (options?.questionSelection !== undefined) {
        validateQuestionSelection({
          pendingQuestion: store.getPendingUserQuestion(runId),
          isLeadTarget: false,
          questionSelection: options.questionSelection,
        })
      }
      const result = await deliverHumanWhiteboardNote({
        runId,
        store,
        router,
        watchdog,
        continuousMode,
        kind: whiteboard.kind,
        body: whiteboard.body,
        ...(clock !== undefined ? { clock } : {}),
        emit,
        steerAgent,
        clearLeadWaitingHuman,
        scheduleWake,
        scheduleLaunch,
      })
      return {
        targetAgentId: null,
        scope: 'global',
        delivery: result.delivery,
        message: result.message,
        activeChildIds: listActiveChildSpecialists(store, runId).map((child) => child.id),
      }
    }
  }

  const parsed = parseHumanMessageTarget({
    store,
    runId,
    message: params.message,
    ...(options?.target !== undefined ? { explicitTarget: options.target } : {}),
  })

  const activeLeadChildren = listActiveChildSpecialists(store, runId)
  const activeChildIds = activeLeadChildren.map((child) => child.id)

  if (parsed.scope === 'global' || parsed.targetAgentId === null) {
    if (options?.questionSelection !== undefined) {
      validateQuestionSelection({
        pendingQuestion: store.getPendingUserQuestion(runId),
        isLeadTarget: false,
        questionSelection: options.questionSelection,
      })
    }
    dismissOpenUserQuestions({
      runId,
      store,
      reason: 'superseded_by_human_steer',
      watchdog,
      ...(clock !== undefined ? { clock } : {}),
      emit,
    })
    clearLeadWaitingHuman()
    onLeadHumanMessage?.(parsed.body)
    const posted = steerRun({
      runId,
      store,
      router,
      watchdog,
      target: { scope: 'global' },
      message: parsed.body,
      ...(clock !== undefined ? { clock } : {}),
      emit,
      scheduleWake,
    })
    return {
      targetAgentId: null,
      scope: 'global',
      delivery: 'woke',
      message: posted,
      activeChildIds,
    }
  }

  const targetAgentId = parsed.targetAgentId
  let targetAgent = store.getAgent(targetAgentId)
  if (targetAgent === null || targetAgent.runId !== runId) {
    throw new OrchestratorError(
      'AGENT_NOT_FOUND',
      `Target agent "${targetAgentId}" not found in run "${runId}"`,
    )
  }

  const isLeadTarget = isLeadCoordinatorAgent(targetAgent)
  if (TERMINAL_AGENT_STATUSES.has(targetAgent.status)) {
    if (isLeadTarget && continuousMode && targetAgent.status === 'completed') {
      const previousStatus = targetAgent.status
      targetAgent = store.transitionAgentStatus(targetAgent.id, 'sleeping', { force: true })
      emit({
        type: 'agent_status_changed',
        runId,
        timestamp: nowIso(clock),
        agent: targetAgent,
        previousStatus,
      })
    } else {
      throw new OrchestratorError(
        'INVALID_STATE',
        `Cannot send human message to agent "${targetAgentId}" in terminal status "${targetAgent.status}"`,
      )
    }
  }

  const channel = resolveChatChannelForAgent(store, runId, targetAgent)
  if (channel === null) {
    throw new OrchestratorError('INVALID_STATE', 'Target chat channel could not be resolved')
  }

  const initialPendingQuestion = store.getPendingUserQuestion(runId)
  if (options?.questionSelection !== undefined) {
    validateQuestionSelection({
      pendingQuestion: initialPendingQuestion,
      isLeadTarget,
      questionSelection: options.questionSelection,
    })
  }
  const preservePendingQuestion = isLeadTarget && initialPendingQuestion !== null

  let isBusy = router.isInTurn(targetAgentId) || targetAgent.status === 'running'
  let wasInterrupted = isLeadTarget ? wasLeadRecentlyInterrupted() : false

  if (isBusy && options?.interrupt === true) {
    if (isLeadTarget) {
      await interruptLead('Interrupted by human redirect', { preservePendingQuestion })
    } else {
      await interruptAgent(targetAgentId)
      const freshAfterInterrupt = store.getAgent(targetAgentId)
      if (freshAfterInterrupt !== null && freshAfterInterrupt.status === 'running') {
        const slept = store.transitionAgentStatus(targetAgentId, 'sleeping')
        emit({
          type: 'agent_status_changed',
          runId,
          timestamp: nowIso(clock),
          agent: slept,
          previousStatus: 'running',
        })
      }
    }
    wasInterrupted = true
    targetAgent = store.getAgent(targetAgentId) ?? targetAgent
    isBusy = false
  }

  const refreshedActiveChildren = isLeadTarget ? listActiveChildSpecialists(store, runId) : []
  const refreshedActiveChildIds = refreshedActiveChildren.map((child) => child.id)

  const pendingQuestion = store.getPendingUserQuestion(runId)
  const answeredReply = answerPendingUserQuestionForLead({
    runId,
    store,
    pendingQuestion,
    isLeadTarget,
    rawBody: parsed.body,
    ...(options?.questionSelection !== undefined
      ? { questionSelection: options.questionSelection }
      : {}),
    activeChildren: refreshedActiveChildren,
    ...(clock !== undefined ? { clock } : {}),
    emit,
  })
  let answeredQuestionId: string | undefined
  let postedBody = parsed.body
  let deliveredPrompt: string

  if (answeredReply !== null) {
    answeredQuestionId = answeredReply.answeredQuestionId
    postedBody = answeredReply.postedBody
    deliveredPrompt = answeredReply.deliveredPrompt
  } else {
    if (pendingQuestion !== null) {
      dismissOpenUserQuestions({
        runId,
        store,
        reason: 'superseded_by_human_steer',
        watchdog,
        ...(clock !== undefined ? { clock } : {}),
        emit,
      })
      clearLeadWaitingHuman()
    }
    deliveredPrompt = isLeadTarget
      ? formatHumanMessageForLeadPrompt({
          message: parsed.body,
          activeChildren: refreshedActiveChildren,
          wasInterrupted,
        })
      : `[Human → @${targetAgentId}]\n${parsed.body}`
  }

  if (isLeadTarget) {
    clearLeadWaitingHuman()
    if (answeredQuestionId === undefined) {
      onLeadHumanMessage?.(parsed.body)
    }
  }

  if (isBusy) {
    const steered = await steerAgent(targetAgentId, deliveredPrompt)
    const delivery = steered ? 'steered' : 'queued'
    const posted = store.postChannelMessage({
      runId,
      channelId: channel.id,
      senderAgentId: null,
      senderLabel: 'human',
      body: postedBody,
      metadata: {
        kind: 'human_message',
        delivery,
        targetAgentId,
        nonWake: true,
        ...(answeredQuestionId !== undefined ? { questionId: answeredQuestionId } : {}),
        ...(refreshedActiveChildIds.length > 0 ? { activeChildIds: refreshedActiveChildIds } : {}),
      },
    })
    store.advanceMessageReadWatermark(targetAgentId, channel.id, posted.id)
    emit({
      type: 'message_posted',
      runId,
      timestamp: nowIso(clock),
      message: posted,
      channelKind: channel.kind,
      channelName: channel.name,
    })

    watchdog.recordProgress(targetAgentId)

    if (steered) {
      store.appendEvent({
        runId,
        agentId: targetAgentId,
        kind: 'human_message_steered',
        payload: {
          messageId: posted.id,
          channelId: channel.id,
          targetAgentId,
          activeChildIds: refreshedActiveChildIds,
        },
      })
      emit({
        type: 'human_message_steered',
        runId,
        timestamp: nowIso(clock),
        agentId: targetAgentId,
        message: posted,
      })
    } else {
      router.enqueueDirectPrompt(targetAgentId, deliveredPrompt, {
        reason: 'human_message',
        priority: 30,
        front: true,
      })
      const postEnqueueAgent = store.getAgent(targetAgentId)
      if (
        postEnqueueAgent !== null &&
        postEnqueueAgent.status === 'sleeping' &&
        !router.isInTurn(targetAgentId)
      ) {
        scheduleWake(targetAgentId, 'human_message', 30)
      }
      store.appendEvent({
        runId,
        agentId: targetAgentId,
        kind: 'human_message_queued',
        payload: {
          messageId: posted.id,
          channelId: channel.id,
          targetAgentId,
          activeChildIds: refreshedActiveChildIds,
        },
      })
      emit({
        type: 'human_message_queued',
        runId,
        timestamp: nowIso(clock),
        agentId: targetAgentId,
        message: posted,
      })
    }

    return {
      targetAgentId,
      scope: 'agent',
      delivery,
      message: posted,
      activeChildIds: refreshedActiveChildIds,
    }
  }

  // Target is idle / sleeping / awaiting human / queued: post and wake immediately in the same session.
  const posted = store.postChannelMessage({
    runId,
    channelId: channel.id,
    senderAgentId: null,
    senderLabel: 'human',
    body: postedBody,
    metadata: {
      kind: 'human_message',
      delivery: 'woke',
      targetAgentId,
      nonWake: true,
      ...(answeredQuestionId !== undefined ? { questionId: answeredQuestionId } : {}),
      ...(refreshedActiveChildIds.length > 0 ? { activeChildIds: refreshedActiveChildIds } : {}),
    },
  })
  store.advanceMessageReadWatermark(targetAgentId, channel.id, posted.id)
  emit({
    type: 'message_posted',
    runId,
    timestamp: nowIso(clock),
    message: posted,
    channelKind: channel.kind,
    channelName: channel.name,
  })

  const wasAlreadyQueued = targetAgent.status === 'queued'
  watchdog.recordProgress(targetAgentId)
  router.enqueueDirectPrompt(targetAgentId, deliveredPrompt, {
    reason: 'human_message',
    priority: 30,
    front: true,
  })

  const freshTarget = store.getAgent(targetAgentId)
  if (freshTarget !== null) {
    if (freshTarget.status === 'sleeping') {
      scheduleWake(targetAgentId, 'human_message', 30)
    } else if (wasAlreadyQueued && freshTarget.status === 'queued') {
      scheduleLaunch(targetAgentId, true, 30)
    }
  }

  store.appendEvent({
    runId,
    agentId: targetAgentId,
    kind: 'human_message_woke',
    payload: {
      messageId: posted.id,
      channelId: channel.id,
      targetAgentId,
      activeChildIds: refreshedActiveChildIds,
    },
  })

  return {
    targetAgentId,
    scope: 'agent',
    delivery: 'woke',
    message: posted,
    activeChildIds: refreshedActiveChildIds,
  }
}

export async function interruptLeadAgent(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly semaphore: ConcurrencySemaphore
  readonly router: MessageRouter
  readonly scheduledAgents: Set<string>
  readonly pendingWakeAgents: Set<string>
  readonly reason: string
  readonly preservePendingQuestion?: boolean
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly interruptAgent: (agentId: string) => Promise<void>
  readonly setLeadWaitingHuman: (reason: LeadWaitingHumanReason) => void
}): Promise<InterruptLeadResult> {
  const {
    runId,
    store,
    semaphore,
    router,
    scheduledAgents,
    pendingWakeAgents,
    reason,
    clock,
    emit,
    interruptAgent,
    setLeadWaitingHuman,
  } = params

  const lead = store.getAgent(LEAD_COORDINATOR_AGENT_ID)
  if (lead === null || lead.runId !== runId) {
    throw new OrchestratorError(
      'AGENT_NOT_FOUND',
      `Root lead coordinator "${LEAD_COORDINATOR_AGENT_ID}" not found in run "${runId}"`,
    )
  }

  const activeChildIds = listActiveChildSpecialists(store, runId, lead.id).map((child) => child.id)

  semaphore.cancelQueued(lead.id, reason)
  scheduledAgents.delete(lead.id)
  pendingWakeAgents.delete(lead.id)
  router.clearPendingDirectPrompts(lead.id)

  await interruptAgent(lead.id)

  const freshLead = store.getAgent(lead.id)
  if (
    freshLead !== null &&
    (freshLead.status === 'running' || freshLead.status === 'queued') &&
    !TERMINAL_AGENT_STATUSES.has(freshLead.status)
  ) {
    const previousStatus = freshLead.status
    const slept = store.transitionAgentStatus(lead.id, 'sleeping', {
      force: previousStatus === 'queued',
    })
    emit({
      type: 'agent_status_changed',
      runId,
      timestamp: nowIso(clock),
      agent: slept,
      previousStatus,
    })
  }

  const channel = resolveChatChannelForAgent(store, runId, freshLead ?? lead)
  let markerMessage: MessageRecord | null = null
  if (channel !== null) {
    const body =
      activeChildIds.length > 0
        ? `Interrupted ${lead.id} (${String(activeChildIds.length)} child track(s) still running: ${activeChildIds.join(', ')})`
        : `Interrupted ${lead.id}`
    markerMessage = store.postChannelMessage({
      runId,
      channelId: channel.id,
      senderAgentId: null,
      senderLabel: 'system',
      body,
      metadata: {
        kind: 'agent_interrupted',
        agentId: lead.id,
        reason,
        activeChildIds,
        nonWake: true,
      },
    })
    store.advanceMessageReadWatermark(lead.id, channel.id, markerMessage.id)
    emit({
      type: 'message_posted',
      runId,
      timestamp: nowIso(clock),
      message: markerMessage,
      channelKind: channel.kind,
      channelName: channel.name,
    })
  }

  store.appendEvent({
    runId,
    agentId: lead.id,
    kind: 'agent_interrupted',
    payload: {
      agentId: lead.id,
      reason,
      activeChildIds,
      ...(markerMessage !== null ? { messageId: markerMessage.id } : {}),
    },
  })

  emit({
    type: 'agent_interrupted',
    runId,
    timestamp: nowIso(clock),
    agentId: lead.id,
    reason,
    activeChildIds,
  })

  if (params.preservePendingQuestion !== true) {
    dismissOpenUserQuestions({
      runId,
      store,
      reason: 'interrupted_by_user',
      ...(clock !== undefined ? { clock } : {}),
      emit,
    })
  }

  setLeadWaitingHuman('interrupted')

  return {
    agentId: lead.id,
    interrupted: true,
    activeChildIds,
    markerMessage,
  }
}

export async function stopAllActiveAgents(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly semaphore: ConcurrencySemaphore
  readonly router: MessageRouter
  readonly scheduledAgents: Set<string>
  readonly pendingWakeAgents: Set<string>
  readonly notifiedAllChildrenDoneParents: Set<string>
  readonly reason: string
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly interruptAgent: (agentId: string) => Promise<void>
  readonly stopAgent: (agentId: string) => Promise<void>
  readonly setLeadWaitingHuman: (reason: LeadWaitingHumanReason) => void
}): Promise<StopAllActiveResult> {
  const {
    runId,
    store,
    semaphore,
    router,
    scheduledAgents,
    pendingWakeAgents,
    notifiedAllChildrenDoneParents,
    reason,
    clock,
    emit,
    interruptAgent,
    stopAgent,
    setLeadWaitingHuman,
  } = params

  const lead = store.getAgent(LEAD_COORDINATOR_AGENT_ID)
  const leadAgentId = lead !== null && lead.runId === runId ? lead.id : null
  const childrenToStop = store
    .listAgents(runId)
    .filter(
      (agent) =>
        agent.id !== LEAD_COORDINATOR_AGENT_ID && !TERMINAL_AGENT_STATUSES.has(agent.status),
    )

  if (leadAgentId !== null) {
    semaphore.cancelQueued(leadAgentId, reason)
    scheduledAgents.delete(leadAgentId)
    pendingWakeAgents.delete(leadAgentId)
    router.clearPendingDirectPrompts(leadAgentId)
    notifiedAllChildrenDoneParents.add(leadAgentId)
  }

  for (const child of childrenToStop) {
    semaphore.cancelQueued(child.id, reason)
    scheduledAgents.delete(child.id)
    pendingWakeAgents.delete(child.id)
    router.clearAgent(child.id)
  }

  const stoppedChildIds: string[] = []
  for (const child of childrenToStop) {
    const fresh = store.getAgent(child.id)
    if (fresh === null || TERMINAL_AGENT_STATUSES.has(fresh.status)) {
      continue
    }
    const previousStatus = fresh.status
    const cancelled = store.transitionAgentStatus(child.id, 'cancelled')
    stoppedChildIds.push(child.id)
    emit({
      type: 'agent_status_changed',
      runId,
      timestamp: nowIso(clock),
      agent: cancelled,
      previousStatus,
    })
  }

  const teardownTasks: Promise<unknown>[] = stoppedChildIds.map((id) => stopAgent(id))
  if (leadAgentId !== null) {
    teardownTasks.push(interruptAgent(leadAgentId))
  }
  await Promise.allSettled(teardownTasks)

  if (leadAgentId !== null) {
    router.clearPendingDirectPrompts(leadAgentId)
    const freshLead = store.getAgent(leadAgentId)
    if (
      freshLead !== null &&
      (freshLead.status === 'running' || freshLead.status === 'queued') &&
      !TERMINAL_AGENT_STATUSES.has(freshLead.status)
    ) {
      const previousStatus = freshLead.status
      const slept = store.transitionAgentStatus(leadAgentId, 'sleeping', {
        force: previousStatus === 'queued',
      })
      emit({
        type: 'agent_status_changed',
        runId,
        timestamp: nowIso(clock),
        agent: slept,
        previousStatus,
      })
    }
  }

  const channel = resolveChatChannelForAgent(
    store,
    runId,
    leadAgentId !== null ? store.getAgent(leadAgentId) : null,
  )
  let markerMessage: MessageRecord | null = null
  if (channel !== null) {
    const body =
      stoppedChildIds.length > 0
        ? `Stopped ${leadAgentId ?? 'active agents'} and ${String(stoppedChildIds.length)} child track(s) (${stoppedChildIds.join(', ')})`
        : `Stopped ${leadAgentId ?? 'active agents'}`
    markerMessage = store.postChannelMessage({
      runId,
      channelId: channel.id,
      senderAgentId: null,
      senderLabel: 'system',
      body,
      metadata: {
        kind: 'active_stopped',
        leadAgentId,
        stoppedChildIds,
        reason,
        nonWake: true,
      },
    })
    emit({
      type: 'message_posted',
      runId,
      timestamp: nowIso(clock),
      message: markerMessage,
      channelKind: channel.kind,
      channelName: channel.name,
    })
  }

  if (leadAgentId !== null) {
    // Advance read watermarks across all subscribed channels (#findings, #dead-ends, #global,
    // #root, and scoped channels) so cancelled-wave messages neither wake a0 nor pollute a pivot.
    store.readMessages({
      agentId: leadAgentId,
      unreadOnly: true,
      advanceWatermark: true,
    })
  }

  store.appendEvent({
    runId,
    agentId: leadAgentId,
    kind: 'active_stopped',
    payload: {
      leadAgentId,
      stoppedChildIds,
      reason,
      ...(markerMessage !== null ? { messageId: markerMessage.id } : {}),
    },
  })

  emit({
    type: 'active_stopped',
    runId,
    timestamp: nowIso(clock),
    leadAgentId,
    stoppedChildIds,
    reason,
  })

  dismissOpenUserQuestions({
    runId,
    store,
    reason: 'stopped_by_user',
    ...(clock !== undefined ? { clock } : {}),
    emit,
  })

  if (leadAgentId !== null) {
    setLeadWaitingHuman('stopped_all')
  }

  return {
    leadAgentId,
    stoppedChildIds,
    markerMessage,
  }
}

/**
 * Persists `a0`'s clean assistant reply into `#root` when `a0` completes a conversational
 * turn without calling `propose_solution` (and without already posting that identical text).
 */
export function postLeadConversationalReply(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly agent: AgentRecord
  readonly replyText: string
  readonly turnNumber: number
  readonly lastChannelMessageIdBeforeTurn: number
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
}): MessageRecord | null {
  if (!isLeadCoordinatorAgent(params.agent)) {
    return null
  }
  const trimmed = params.replyText.trim()
  if (trimmed.length === 0) {
    return null
  }

  const channel = resolveChatChannelForAgent(params.store, params.runId, params.agent)
  if (channel === null) {
    return null
  }

  const recent = params.store.listChannelMessages(params.runId, channel.id)
  const alreadyPostedThisTurn = recent.some(
    (msg) =>
      msg.id > params.lastChannelMessageIdBeforeTurn &&
      msg.senderAgentId === params.agent.id &&
      msg.body.trim() === trimmed,
  )
  if (alreadyPostedThisTurn) {
    return null
  }

  const posted = params.store.postChannelMessage({
    runId: params.runId,
    channelId: channel.id,
    senderAgentId: params.agent.id,
    senderLabel: `${params.agent.id} (${params.agent.profileName})`,
    body: trimmed,
    metadata: {
      kind: 'lead_reply',
      nonWake: true,
      turnNumber: params.turnNumber,
    },
    markReadForSender: true,
  })

  params.emit({
    type: 'message_posted',
    runId: params.runId,
    timestamp: nowIso(params.clock),
    message: posted,
    channelKind: channel.kind,
    channelName: channel.name,
  })

  return posted
}
