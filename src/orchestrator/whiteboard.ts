import {
  buildHumanDeadEndMetadata,
  DEFAULT_CHANNEL_NAMES,
  isLeadCoordinatorAgent,
  LEAD_COORDINATOR_AGENT_ID,
  mergeDeadEndMetadata,
  nowIso,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type ChannelRecord,
  type Clock,
  type EventRecord,
  type MessageRecord,
  type SprawlStore,
} from '@/store/index'
import type { MessageRouter } from '@/orchestrator/router'
import {
  OrchestratorError,
  type HumanMessageDeliveryMode,
  type OrchestratorEvent,
} from '@/orchestrator/types'
import { dismissOpenUserQuestions } from '@/orchestrator/user-question'
import type { SwarmWatchdog } from '@/orchestrator/watchdog'

export type HumanWhiteboardNoteKind = 'dead_end' | 'finding'

export type HumanTreeNudgeAction = 'prune' | 'verify' | 'focus' | 'challenge' | 'favor'

export const HUMAN_WHITEBOARD_NOTE_EVENT_KIND = 'human_whiteboard_note'
export const HUMAN_TREE_NUDGE_EVENT_KIND = 'human_tree_nudge'

export interface HumanTreeNudgePayload {
  readonly action: HumanTreeNudgeAction
  readonly agentId: string
  readonly detail?: string
  readonly loggedToDeadEnds?: boolean
  readonly deadEndMessageId?: number
}

export interface PostHumanWhiteboardNoteResult {
  readonly kind: HumanWhiteboardNoteKind
  readonly message: MessageRecord
  readonly channelName: string
  readonly delivery: HumanMessageDeliveryMode
  readonly steeredAgentIds: readonly string[]
  readonly queuedAgentIds: readonly string[]
  readonly wokenAgentIds: readonly string[]
}

const WHITEBOARD_SLASH_PREFIX = /^\/(dead-end|finding)\s+([\s\S]+)$/i

/**
 * Recognizes a leading `/dead-end <text>` or `/finding <text>` whiteboard note command.
 */
export function parseWhiteboardSlashCommand(
  rawText: string,
): { readonly kind: HumanWhiteboardNoteKind; readonly body: string } | null {
  const match = WHITEBOARD_SLASH_PREFIX.exec(rawText.trim())
  if (match === null) {
    return null
  }
  const token = (match[1] ?? '').toLowerCase()
  const body = (match[2] ?? '').trim()
  if (body.length === 0) {
    return null
  }
  return {
    kind: token === 'dead-end' ? 'dead_end' : 'finding',
    body,
  }
}

/**
 * Records a structured human tree-nudge event (`p` prune, `v` verify, `f` focus) so
 * `[1] Chat` surfaces it as a quiet story-rail beat (shared helper for ENG-58).
 */
export function recordHumanTreeNudge(params: {
  readonly store: SprawlStore
  readonly runId: string
  readonly payload: HumanTreeNudgePayload
}): EventRecord {
  const detail = params.payload.detail?.trim()
  return params.store.appendEvent({
    runId: params.runId,
    agentId: params.payload.agentId,
    kind: HUMAN_TREE_NUDGE_EVENT_KIND,
    payload: {
      action: params.payload.action,
      agentId: params.payload.agentId,
      ...(detail !== undefined && detail.length > 0 ? { detail } : {}),
      ...(params.payload.loggedToDeadEnds !== undefined
        ? { loggedToDeadEnds: params.payload.loggedToDeadEnds }
        : {}),
      ...(params.payload.deadEndMessageId !== undefined
        ? { deadEndMessageId: params.payload.deadEndMessageId }
        : {}),
    },
  })
}

function formatWhiteboardDirectivePrompt(params: {
  readonly kind: HumanWhiteboardNoteKind
  readonly messageId: number
  readonly body: string
  readonly rootCause?: string
  readonly isLead: boolean
}): string {
  if (params.kind === 'dead_end') {
    return [
      `[Human Whiteboard · #dead-ends (#${String(params.messageId)}) · HARD CONSTRAINT]`,
      `The user ruled out this approach: ${params.body}`,
      ...(params.rootCause !== undefined && params.rootCause !== params.body
        ? [`Root cause: ${params.rootCause}`]
        : []),
      params.isLead
        ? 'This constraint is now recorded in `#dead-ends` and enforced across the tree. Adjust your plan, prune or steer any branch pursuing this path, and do not re-spawn this approach without explicit override justification.'
        : 'This constraint is now recorded in `#dead-ends` and enforced across the tree. Pivot immediately if your current track overlaps this ruled-out approach.',
    ].join('\n')
  }
  return [
    `[Human Whiteboard · #findings (#${String(params.messageId)}) · BROADCAST]`,
    `User shared a verified finding: ${params.body}`,
    params.isLead
      ? 'Incorporate this finding immediately into your coordination and synthesis.'
      : 'Incorporate this finding immediately into your active investigation.',
  ].join('\n')
}

function orderWorkersLeadFirst(workers: readonly AgentRecord[]): AgentRecord[] {
  return workers.toSorted((a, b) => {
    const aLead = isLeadCoordinatorAgent(a) ? 0 : 1
    const bLead = isLeadCoordinatorAgent(b) ? 0 : 1
    if (aLead !== bLead) {
      return aLead - bLead
    }
    return a.id.localeCompare(b.id)
  })
}

export interface PersistedHumanWhiteboardNote {
  readonly kind: HumanWhiteboardNoteKind
  readonly body: string
  readonly channel: ChannelRecord
  readonly message: MessageRecord
  readonly rootCause?: string
}

/**
 * Persists a user-authored `/dead-end` or `/finding` entry into `#dead-ends` / `#findings`
 * with structured human attribution (`senderAgentId: null`, `senderLabel: 'you'`) and
 * cross-tree repeat-guard metadata for `#dead-ends`.
 */
export function persistHumanWhiteboardNote(params: {
  readonly store: SprawlStore
  readonly runId: string
  readonly kind: HumanWhiteboardNoteKind
  readonly body: string
  readonly prunedTargetAgentId?: string
  readonly prunedAgentIds?: readonly string[]
}): PersistedHumanWhiteboardNote {
  const { store, runId, kind, prunedTargetAgentId, prunedAgentIds } = params
  const trimmed = params.body.trim()
  if (trimmed.length === 0) {
    throw new OrchestratorError(
      'INVALID_CONFIG',
      `Whiteboard ${kind === 'dead_end' ? '/dead-end' : '/finding'} note must be non-empty`,
    )
  }

  const channelName =
    kind === 'dead_end' ? DEFAULT_CHANNEL_NAMES.deadEnds : DEFAULT_CHANNEL_NAMES.findings
  const channel = store.getChannelByName(runId, channelName)
  if (channel === null) {
    throw new OrchestratorError('INVALID_STATE', `Channel "${channelName}" could not be resolved`)
  }

  const baseDeadEndMeta = kind === 'dead_end' ? buildHumanDeadEndMetadata(trimmed) : undefined
  const deadEndMeta =
    baseDeadEndMeta !== undefined
      ? {
          ...baseDeadEndMeta,
          ...(prunedAgentIds !== undefined && prunedAgentIds.length > 0
            ? { prunedAgentIds: [...prunedAgentIds] }
            : {}),
        }
      : undefined
  const metadata: Record<string, unknown> =
    kind === 'dead_end' && deadEndMeta !== undefined
      ? mergeDeadEndMetadata(
          {
            kind: 'human_dead_end',
            source: 'human',
            author: 'you',
            nonWake: true,
            ...(prunedTargetAgentId !== undefined ? { prunedTargetAgentId } : {}),
            ...(prunedAgentIds !== undefined && prunedAgentIds.length > 0
              ? { prunedAgentIds: [...prunedAgentIds] }
              : {}),
          },
          deadEndMeta,
        )
      : {
          kind: 'human_finding',
          source: 'human',
          author: 'you',
          wakeAll: true,
          nonWake: true,
        }

  const message = store.postChannelMessage({
    runId,
    channelId: channel.id,
    senderAgentId: null,
    senderLabel: 'you',
    body: trimmed,
    metadata,
  })

  return {
    kind,
    body: trimmed,
    channel,
    message,
    ...(deadEndMeta !== undefined ? { rootCause: deadEndMeta.rootCause } : {}),
  }
}

/**
 * Persists a user-authored `/dead-end <text>` or `/finding <text>` whiteboard note
 * (authored by `you`, `senderAgentId: null`), enforces cross-tree `#dead-ends` guard
 * metadata for `/dead-end`, and immediately wakes/steers `a0` plus all active branches.
 */
export async function deliverHumanWhiteboardNote(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly continuousMode: boolean
  readonly kind: HumanWhiteboardNoteKind
  readonly body: string
  readonly prunedTargetAgentId?: string
  readonly prunedAgentIds?: readonly string[]
  readonly skipWhiteboardEvent?: boolean
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly steerAgent: (agentId: string, prompt: string) => Promise<boolean>
  readonly clearLeadWaitingHuman: () => void
  readonly scheduleWake: (agentId: string, reason: string, priority: number) => void
  readonly scheduleLaunch: (agentId: string, resumed: boolean, priority: number) => void
}): Promise<PostHumanWhiteboardNoteResult> {
  const {
    runId,
    store,
    router,
    watchdog,
    continuousMode,
    kind,
    prunedTargetAgentId,
    prunedAgentIds,
    skipWhiteboardEvent = false,
    clock,
    emit,
    steerAgent,
    clearLeadWaitingHuman,
    scheduleWake,
    scheduleLaunch,
  } = params

  const persisted = persistHumanWhiteboardNote({
    store,
    runId,
    kind,
    body: params.body,
    ...(prunedTargetAgentId !== undefined ? { prunedTargetAgentId } : {}),
    ...(prunedAgentIds !== undefined ? { prunedAgentIds } : {}),
  })
  const { body: trimmed, channel, message: posted, rootCause } = persisted

  dismissOpenUserQuestions({
    runId,
    store,
    reason: 'superseded_by_human_steer',
    watchdog,
    ...(clock !== undefined ? { clock } : {}),
    emit,
  })
  clearLeadWaitingHuman()

  // Reactivate Lead `a0` if completed in continuous interactive mode so it receives the note
  const lead = store.getAgent(LEAD_COORDINATOR_AGENT_ID)
  if (lead !== null && lead.runId === runId && continuousMode && lead.status === 'completed') {
    const previousStatus = lead.status
    const sleepingLead = store.transitionAgentStatus(lead.id, 'sleeping', { force: true })
    emit({
      type: 'agent_status_changed',
      runId,
      timestamp: nowIso(clock),
      agent: sleepingLead,
      previousStatus,
    })
  }

  const activeWorkers = orderWorkersLeadFirst(
    store
      .listAgents(runId, { role: 'worker' })
      .filter((agent) => !TERMINAL_AGENT_STATUSES.has(agent.status)),
  )

  const steeredAgentIds: string[] = []
  const queuedAgentIds: string[] = []
  const wokenAgentIds: string[] = []
  const reason = kind === 'dead_end' ? 'human_dead_end' : 'human_finding'

  for (const worker of activeWorkers) {
    watchdog.recordProgress(worker.id)
    const prompt = formatWhiteboardDirectivePrompt({
      kind,
      messageId: posted.id,
      body: trimmed,
      ...(rootCause !== undefined ? { rootCause } : {}),
      isLead: isLeadCoordinatorAgent(worker),
    })

    if (kind === 'finding') {
      // Advance watermark so direct prompt / live steer does not duplicate in next unread digest
      store.advanceMessageReadWatermark(worker.id, channel.id, posted.id)
    }

    const isBusy = router.isInTurn(worker.id) || worker.status === 'running'
    if (isBusy) {
      const steered = await steerAgent(worker.id, prompt)
      if (steered) {
        steeredAgentIds.push(worker.id)
      } else {
        router.enqueueDirectPrompt(worker.id, prompt, {
          reason,
          priority: 30,
          front: true,
        })
        queuedAgentIds.push(worker.id)
        const fresh = store.getAgent(worker.id)
        if (fresh !== null && fresh.status === 'sleeping' && !router.isInTurn(worker.id)) {
          scheduleWake(worker.id, reason, 30)
        }
      }
      continue
    }

    router.enqueueDirectPrompt(worker.id, prompt, {
      reason,
      priority: 30,
      front: true,
    })
    const fresh = store.getAgent(worker.id)
    if (fresh !== null && fresh.status === 'sleeping') {
      scheduleWake(worker.id, reason, 30)
      wokenAgentIds.push(worker.id)
    } else if (fresh !== null && fresh.status === 'queued') {
      scheduleLaunch(worker.id, true, 30)
      wokenAgentIds.push(worker.id)
    } else {
      queuedAgentIds.push(worker.id)
    }
  }

  if (!skipWhiteboardEvent) {
    store.appendEvent({
      runId,
      agentId: null,
      kind: HUMAN_WHITEBOARD_NOTE_EVENT_KIND,
      payload: {
        noteKind: kind,
        messageId: posted.id,
        channelId: channel.id,
        channelName: channel.name,
        senderLabel: 'you',
        source: 'human',
        body: trimmed,
        ...(rootCause !== undefined ? { rootCause } : {}),
        steeredAgentIds,
        queuedAgentIds,
        wokenAgentIds,
      },
    })
  }

  emit({
    type: 'message_posted',
    runId,
    timestamp: nowIso(clock),
    message: posted,
    channelKind: channel.kind,
    channelName: channel.name,
  })

  const delivery: HumanMessageDeliveryMode =
    steeredAgentIds.length > 0 ? 'steered' : queuedAgentIds.length > 0 ? 'queued' : 'woke'

  return {
    kind,
    message: posted,
    channelName: channel.name,
    delivery,
    steeredAgentIds,
    queuedAgentIds,
    wokenAgentIds,
  }
}
