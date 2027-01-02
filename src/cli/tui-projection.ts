import { existsSync, readFileSync } from 'node:fs'
import { harnessSupportsLiveSteer } from '@/adapters/driver'
import { isUnfencedHtmlErrorPayload, summarizeErrorMessage } from '@/adapters/error-summary'
import {
  normalizeToolCallStreamPayload,
  normalizeToolResultStreamPayload,
} from '@/adapters/tool-summary'
import { formatPromotionTarget } from '@/cli/headless-bridge'
import { projectStoreUserQuestions } from '@/cli/tui-question-projection'
import {
  BRANCH_FOLD_KIND,
  collectComposedSourceBranches,
  DEFAULT_CHANNEL_NAMES,
  getFindingsCheckpointSupersedesUpTo,
  hasStructuredDeadEndMetadata,
  isFindingsCheckpointMessage,
  parseDeadEndMetadata,
  type AgentRecord,
  type ChannelRecord,
  type MessageRecord,
  type ProposalRecord,
  type RunDirectory,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import {
  isTerminalRunStatus,
  type AgentLiveActivityView,
  type AgentNodeView,
  type ChannelMessageView,
  type CompletionSummaryView,
  type DeadEndDetailsView,
  type DeliverableCardView,
  type ExposureState,
  type HumanDeliveryBadge,
  type RepoDiffStatsView,
  type RunUsageView,
  type StreamEntryView,
} from '@/tui/index'
import { type PromoteResult, REPORT_FILENAME, WINNER_PATCH_FILENAME } from '@/workspace/index'

export function formatElapsedLabel(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1_000))
  const hours = Math.floor(totalSeconds / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) {
    return `${String(hours)}h ${String(minutes).padStart(2, '0')}m`
  }
  return `${String(minutes)}m ${String(seconds).padStart(2, '0')}s`
}

export function formatRelativeAge(isoTimestamp: string, nowMs: number): string {
  const parsed = Date.parse(isoTimestamp)
  if (Number.isNaN(parsed)) {
    return '0s'
  }
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1_000))
  if (diffSec < 60) {
    return `${String(diffSec)}s`
  }
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) {
    return `${String(diffMin)}m`
  }
  const diffHours = Math.floor(diffMin / 60)
  return `${String(diffHours)}h`
}

export function extractShortClockTime(isoTimestamp: string): string | undefined {
  const match = /T(\d{2}:\d{2})/.exec(isoTimestamp)
  return match?.[1]
}

export function formatClockTime(isoTimestamp: string): string {
  const match = /T(\d{2}:\d{2}:\d{2})/.exec(isoTimestamp)
  return match?.[1] ?? isoTimestamp.slice(0, 8)
}

export function readPersistedOptionalCap(
  persisted: Readonly<Record<string, unknown>>,
  key: string,
  fallback: number | undefined,
): number | undefined {
  if (Object.hasOwn(persisted, key) && persisted[key] === null) {
    return undefined
  }
  const value = persisted[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    : []
}

function collapseInlineWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function stripLeadingHypothesisLine(body: string, hypothesis: string): string {
  const trimmedBody = body.trim()
  const normalizedHypothesis = hypothesis.trim()
  if (trimmedBody.length === 0 || normalizedHypothesis.length === 0) {
    return trimmedBody
  }
  if (trimmedBody === normalizedHypothesis) {
    return ''
  }
  const lines = body.split(/\r?\n/)
  const firstNonEmptyIdx = lines.findIndex((line) => line.trim().length > 0)
  if (firstNonEmptyIdx === -1) {
    return ''
  }
  const firstLine = (lines[firstNonEmptyIdx] ?? '')
    .trim()
    .replace(/^\[Dead[- ]End\]\s*/i, '')
    .trim()
  if (firstLine === normalizedHypothesis) {
    return lines
      .slice(firstNonEmptyIdx + 1)
      .join('\n')
      .trim()
  }
  return trimmedBody
}

function parseDeliveryBadge(value: unknown): HumanDeliveryBadge | undefined {
  if (value === 'steered' || value === 'queued' || value === 'woke' || value === 'sent') {
    return value
  }
  return undefined
}

function formatInterruptMilestoneBody(
  metadata: Readonly<Record<string, unknown>> | null,
  fallbackBody: string,
): string {
  const agentId = typeof metadata?.['agentId'] === 'string' ? metadata['agentId'] : 'a0'
  const activeChildren = readStringArray(metadata?.['activeChildIds'])
  if (activeChildren.length > 0) {
    return `${agentId} interrupted by user · ${String(activeChildren.length)} ${activeChildren.length === 1 ? 'child' : 'children'} still active`
  }
  return fallbackBody.trim().length > 0
    ? `${agentId} interrupted by user`
    : `${agentId} interrupted`
}

function formatStoppedAllMilestoneBody(
  metadata: Readonly<Record<string, unknown>> | null,
  fallbackBody: string,
): string {
  const leadId = typeof metadata?.['leadAgentId'] === 'string' ? metadata['leadAgentId'] : 'a0'
  const stoppedChildren = readStringArray(metadata?.['stoppedChildIds'])
  if (stoppedChildren.length > 0) {
    return `Stopped ${leadId} + ${String(stoppedChildren.length)} ${stoppedChildren.length === 1 ? 'child' : 'children'}`
  }
  return fallbackBody.trim().length > 0 ? `Stopped ${leadId}` : 'Stopped active agents'
}

function projectSwarmMilestoneEvents(params: {
  readonly store: SprawlStore
  readonly runId: string
  readonly findingsAgentIds: ReadonlySet<string>
  readonly nowMs: number
}): ChannelMessageView[] {
  const milestones: ChannelMessageView[] = []
  const events = params.store.listEvents(params.runId)

  for (const event of events) {
    const clockTime = extractShortClockTime(event.createdAt)
    const ageLabel = `${formatRelativeAge(event.createdAt, params.nowMs)} ago`
    const syntheticId = -(1_000_000 + event.id)

    if (event.kind === 'children_spawned') {
      const parentId =
        typeof event.payload['parentId'] === 'string'
          ? event.payload['parentId']
          : (event.agentId ?? 'a0')
      const childIds = readStringArray(event.payload['childIds'])
      if (childIds.length === 0) {
        continue
      }
      milestones.push({
        id: syntheticId,
        channelKind: 'scoped',
        agentId: parentId,
        senderLabel: 'system',
        chatKind: 'milestone',
        body: `${parentId} spawned ${childIds.join(', ')}`,
        createdAt: event.createdAt,
        ageLabel,
        ...(clockTime !== undefined ? { clockTime } : {}),
      })
      continue
    }

    if (event.kind === 'branch_completed') {
      const targetId =
        typeof event.payload['targetAgentId'] === 'string'
          ? event.payload['targetAgentId']
          : (event.agentId ?? 'branch')
      const summary =
        typeof event.payload['summary'] === 'string' ? event.payload['summary'].trim() : ''
      const suffix =
        summary.length > 0
          ? summary
          : params.findingsAgentIds.has(targetId)
            ? 'findings posted'
            : ''
      milestones.push({
        id: syntheticId,
        channelKind: 'scoped',
        agentId: targetId,
        senderLabel: 'system',
        chatKind: 'milestone',
        body: suffix.length > 0 ? `${targetId} completed · ${suffix}` : `${targetId} completed`,
        createdAt: event.createdAt,
        ageLabel,
        ...(clockTime !== undefined ? { clockTime } : {}),
      })
      continue
    }

    if (event.kind === 'branch_pruned') {
      const targetId =
        typeof event.payload['targetAgentId'] === 'string'
          ? event.payload['targetAgentId']
          : (event.agentId ?? 'branch')
      const reason =
        typeof event.payload['reason'] === 'string' ? event.payload['reason'].trim() : ''
      milestones.push({
        id: syntheticId,
        channelKind: 'scoped',
        agentId: targetId,
        senderLabel: 'system',
        chatKind: 'milestone',
        body: reason.length > 0 ? `${targetId} pruned · ${reason}` : `${targetId} pruned`,
        createdAt: event.createdAt,
        ageLabel,
        ...(clockTime !== undefined ? { clockTime } : {}),
      })
    }
  }

  return milestones
}

export function compareChannelMessagesByTime(a: ChannelMessageView, b: ChannelMessageView): number {
  const aMs = Date.parse(a.createdAt)
  const bMs = Date.parse(b.createdAt)
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs) && aMs !== bMs) {
    return aMs - bMs
  }
  return a.id - b.id
}

export function projectStoreChannels(params: {
  readonly store: SprawlStore
  readonly runId: string
  readonly channels: readonly ChannelRecord[]
  readonly workerById: ReadonlyMap<string, AgentRecord>
  readonly leadingAgentId: string | null
  readonly nowMs: number
}): {
  readonly channelMessages: ChannelMessageView[]
  readonly findings: ChannelMessageView[]
  readonly deadEnds: ChannelMessageView[]
} {
  const channelMessages: ChannelMessageView[] = []
  const findings: ChannelMessageView[] = []
  const deadEnds: ChannelMessageView[] = []

  const deliverableEvents = params.store.listEvents(params.runId, { kind: 'deliverable_ready' })
  const deliverableDiffByProposalId = new Map<string, RepoDiffStatsView>()
  for (const event of deliverableEvents) {
    const proposalId = event.payload['proposalId']
    const diffStats = parsePersistedDiffStats(event.payload['diffStats'])
    if (typeof proposalId === 'string' && diffStats !== undefined) {
      deliverableDiffByProposalId.set(proposalId, diffStats)
    }
  }

  const mapMessage = (
    channel: ChannelRecord,
    msg: MessageRecord,
    findingOrdinal: number,
  ): ChannelMessageView => {
    const sender = msg.senderAgentId !== null ? params.workerById.get(msg.senderAgentId) : undefined
    const isFinding = channel.kind === 'findings'
    const isDeadEnd = channel.kind === 'dead_ends'
    const isCheckpoint = isFinding && isFindingsCheckpointMessage(msg)
    const supersedesUpTo = isCheckpoint ? getFindingsCheckpointSupersedesUpTo(msg) : null
    const meta = msg.metadata
    const metaKind = typeof meta?.['kind'] === 'string' ? meta['kind'] : null
    const clockTime = extractShortClockTime(msg.createdAt)
    const ageLabel = `${formatRelativeAge(msg.createdAt, params.nowMs)} ago`
    const badge = isCheckpoint
      ? 'CHECKPOINT'
      : isFinding
        ? `FINDING #f${String(findingOrdinal)}`
        : isDeadEnd
          ? 'DEAD END'
          : metaKind === BRANCH_FOLD_KIND
            ? 'BRANCH FOLD'
            : metaKind === 'human_follow_up'
              ? 'FOLLOW-UP'
              : metaKind === 'proposal_submitted'
                ? 'DELIVERABLE'
                : channel.kind === 'global'
                  ? 'GLOBAL'
                  : channel.name.toUpperCase()

    const mentions = readStringArray(meta?.['mentions'])

    const checkpointStatusTag =
      isCheckpoint && supersedesUpTo !== null && supersedesUpTo > 0
        ? `through #${String(supersedesUpTo)} · ${ageLabel}`
        : undefined

    const base: ChannelMessageView = {
      id: msg.id,
      channelKind: channel.kind,
      channelId: channel.id,
      agentId: msg.senderAgentId,
      senderLabel: msg.senderLabel,
      ...(sender !== undefined ? { harness: sender.harness } : {}),
      badge,
      ...(checkpointStatusTag !== undefined ? { statusTag: checkpointStatusTag } : {}),
      highlighted:
        isFinding &&
        !isCheckpoint &&
        params.leadingAgentId !== null &&
        msg.senderAgentId === params.leadingAgentId,
      isConflict: isDeadEnd,
      ...(isCheckpoint ? { isCheckpoint: true } : {}),
      ...(supersedesUpTo !== null && supersedesUpTo > 0
        ? { supersedesUpToMessageId: supersedesUpTo }
        : {}),
      body: msg.body,
      createdAt: msg.createdAt,
      ageLabel,
      ...(clockTime !== undefined ? { clockTime } : {}),
      ...(mentions.length > 0 ? { mentions } : {}),
    }

    if (isFinding) {
      return base
    }

    if (isDeadEnd) {
      if (!hasStructuredDeadEndMetadata(msg)) {
        return base
      }
      const parsed = parseDeadEndMetadata(msg)
      const statusTag =
        ageLabel.length > 0 ? `#${String(msg.id)} · ${ageLabel}` : `#${String(msg.id)}`
      let body = msg.body
      if (parsed.source === 'prune_branch' || parsed.source === 'manual_prune') {
        const parts: string[] = []
        if (parsed.targetAgentId !== undefined) {
          parts.push(`Pruned \`${parsed.targetAgentId}\``)
        }
        if (parsed.angle !== undefined) {
          parts.push(`Angle: ${parsed.angle}`)
        }
        if (parsed.prunedAgentIds !== undefined && parsed.prunedAgentIds.length > 1) {
          parts.push(`${String(parsed.prunedAgentIds.length)} agents pruned`)
        }
        body = parts.join(' · ')
      } else {
        body = stripLeadingHypothesisLine(msg.body, parsed.hypothesis)
      }
      const normalizedRootCause = collapseInlineWhitespace(parsed.rootCause)
      const rootCauseDuplicatesContent =
        parsed.source === 'post_message' &&
        (normalizedRootCause === collapseInlineWhitespace(parsed.hypothesis) ||
          normalizedRootCause === collapseInlineWhitespace(msg.body))
      const deadEnd: DeadEndDetailsView = {
        hypothesis: parsed.hypothesis,
        rootCause: rootCauseDuplicatesContent ? '' : parsed.rootCause,
        ...(parsed.evidence !== undefined ? { evidence: parsed.evidence } : {}),
        reopenIf: parsed.reopenIf,
      }
      return {
        ...base,
        title: parsed.hypothesis,
        body,
        statusTag,
        deadEnd,
      }
    }

    if (
      metaKind === 'human_message' ||
      metaKind === 'human_steer' ||
      metaKind === 'human_follow_up'
    ) {
      const targetAgentId =
        typeof meta?.['targetAgentId'] === 'string'
          ? meta['targetAgentId']
          : meta?.['scope'] === 'global'
            ? null
            : 'a0'
      const deliveryStatus = parseDeliveryBadge(meta?.['delivery'])
      return {
        ...base,
        chatKind: 'human',
        targetAgentId,
        ...(deliveryStatus !== undefined ? { deliveryStatus } : {}),
      }
    }

    if (metaKind === 'lead_reply') {
      return {
        ...base,
        chatKind: 'lead_reply',
      }
    }

    if (metaKind === 'agent_interrupted') {
      return {
        ...base,
        chatKind: 'milestone',
        body: formatInterruptMilestoneBody(meta, msg.body),
      }
    }

    if (metaKind === 'active_stopped') {
      return {
        ...base,
        chatKind: 'milestone',
        body: formatStoppedAllMilestoneBody(meta, msg.body),
      }
    }

    if (metaKind === 'deliverable_ready') {
      const proposalId =
        typeof meta?.['proposalId'] === 'string' ? meta['proposalId'] : `p-${String(msg.id)}`
      const proposal = params.store.getProposal(proposalId)
      const promotionTarget =
        typeof meta?.['promotionTarget'] === 'string' ? meta['promotionTarget'] : undefined
      const reportPath = typeof meta?.['reportPath'] === 'string' ? meta['reportPath'] : undefined
      const checkpointNumber =
        typeof meta?.['checkpointNumber'] === 'number' ? meta['checkpointNumber'] : undefined
      const artifacts = readStringArray(meta?.['artifacts'])
      const diffStats = deliverableDiffByProposalId.get(proposalId)
      const deliverable: DeliverableCardView = {
        proposalId,
        summary: proposal?.summary.trim() || msg.body.trim(),
        ...(checkpointNumber !== undefined ? { checkpointNumber } : {}),
        ...(promotionTarget !== undefined ? { promotionTarget } : {}),
        ...(diffStats !== undefined ? { diffStats } : {}),
        ...(reportPath !== undefined ? { reportPath } : {}),
        ...(artifacts.length > 0 ? { artifacts } : {}),
      }
      return {
        ...base,
        chatKind: 'deliverable',
        highlighted: true,
        deliverable,
      }
    }

    if (metaKind === 'deliverable_failed') {
      return {
        ...base,
        chatKind: 'deliverable_failed',
        isConflict: true,
      }
    }

    return base
  }

  for (const channel of params.channels) {
    const rawMessages = params.store.listChannelMessages(params.runId, channel.id)
    if (channel.kind === 'findings' || channel.name === DEFAULT_CHANNEL_NAMES.findings) {
      let findingOrdinal = 0
      for (const msg of rawMessages) {
        if (!isFindingsCheckpointMessage(msg)) {
          findingOrdinal += 1
        }
        findings.push(mapMessage(channel, msg, findingOrdinal))
      }
    } else if (channel.kind === 'dead_ends' || channel.name === DEFAULT_CHANNEL_NAMES.deadEnds) {
      rawMessages.forEach((msg, idx) => deadEnds.push(mapMessage(channel, msg, idx + 1)))
    } else {
      rawMessages.forEach((msg, idx) => channelMessages.push(mapMessage(channel, msg, idx + 1)))
    }
  }

  const findingsAgentIds = new Set<string>()
  for (const finding of findings) {
    if (finding.agentId) {
      findingsAgentIds.add(finding.agentId)
    }
  }

  const milestones = projectSwarmMilestoneEvents({
    store: params.store,
    runId: params.runId,
    findingsAgentIds,
    nowMs: params.nowMs,
  })
  channelMessages.push(...milestones)

  channelMessages.sort(compareChannelMessagesByTime)
  return { channelMessages, findings, deadEnds }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const MAX_REPLAY_ENTRIES_PER_AGENT = 500
const SKIPPED_JSONL_EVENT_TYPES = new Set(['session', 'usage', 'exit'])

function extractLogClockTime(timestamp: unknown): string {
  if (typeof timestamp === 'string') {
    const match = /T(\d{2}:\d{2}:\d{2})/.exec(timestamp)
    if (match?.[1]) {
      return match[1]
    }
  }
  return '00:00:00'
}

export function readAgentStreamEntries(
  runDir: RunDirectory,
  agents: readonly AgentRecord[],
): StreamEntryView[] {
  const entries: StreamEntryView[] = []
  let seq = 0
  for (const agent of agents) {
    const logPath = runDir.agentLogPath(agent.id)
    if (!existsSync(logPath)) {
      continue
    }
    try {
      const raw = readFileSync(logPath, 'utf8')
      const lines = raw
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
      const agentEntries: StreamEntryView[] = []
      const pushAgentEntry = (entry: StreamEntryView): void => {
        agentEntries.push(entry)
        if (agentEntries.length > MAX_REPLAY_ENTRIES_PER_AGENT) {
          agentEntries.splice(0, agentEntries.length - MAX_REPLAY_ENTRIES_PER_AGENT)
        }
      }
      let turnNumber = 1
      for (const line of lines) {
        let parsed: unknown
        let isJson = false
        try {
          parsed = JSON.parse(line)
          isJson = true
        } catch {
          // Plain non-JSON log line
        }

        if (!isJson) {
          seq += 1
          if (isUnfencedHtmlErrorPayload(line)) {
            pushAgentEntry({
              id: `log-${String(seq)}`,
              agentId: agent.id,
              timestamp: '00:00:00',
              kind: 'error',
              eventKind: 'error',
              text: summarizeErrorMessage(line),
            })
          } else {
            pushAgentEntry({
              id: `log-${String(seq)}`,
              agentId: agent.id,
              timestamp: '00:00:00',
              kind: 'output',
              text: line,
            })
          }
          continue
        }

        if (!isJsonObject(parsed)) {
          continue
        }

        const rawType =
          typeof parsed['type'] === 'string'
            ? parsed['type']
            : typeof parsed['kind'] === 'string'
              ? parsed['kind']
              : undefined

        if (rawType !== undefined && SKIPPED_JSONL_EVENT_TYPES.has(rawType)) {
          continue
        }

        const timestamp = extractLogClockTime(parsed['timestamp'])
        const recordTurn =
          typeof parsed['turnNumber'] === 'number' && Number.isFinite(parsed['turnNumber'])
            ? parsed['turnNumber']
            : turnNumber

        if (rawType === 'turn_complete') {
          seq += 1
          pushAgentEntry({
            id: `log-${String(seq)}`,
            agentId: agent.id,
            timestamp,
            kind: 'system',
            eventKind: 'system',
            text: `Turn ${String(recordTurn)} completed`,
            turnNumber: recordTurn,
          })
          turnNumber = recordTurn + 1
          continue
        }

        if (rawType === 'tool_call') {
          const toolCallId =
            typeof parsed['toolCallId'] === 'string' ? parsed['toolCallId'] : undefined
          const toolName = typeof parsed['toolName'] === 'string' ? parsed['toolName'] : undefined
          const fallbackText =
            typeof parsed['text'] === 'string'
              ? parsed['text']
              : typeof parsed['message'] === 'string'
                ? parsed['message']
                : undefined
          const explicitToolSummary =
            typeof parsed['toolSummary'] === 'string' ? parsed['toolSummary'] : undefined
          const normalizedCall = normalizeToolCallStreamPayload({
            ...(toolCallId !== undefined ? { toolCallId } : {}),
            ...(toolName !== undefined ? { toolName } : {}),
            ...(parsed['toolArgs'] !== undefined ? { toolArgs: parsed['toolArgs'] } : {}),
            ...(explicitToolSummary !== undefined ? { toolSummary: explicitToolSummary } : {}),
            ...(fallbackText !== undefined ? { fallbackText } : {}),
          })
          seq += 1
          pushAgentEntry({
            id: `log-${String(seq)}`,
            agentId: agent.id,
            timestamp,
            kind: 'tool',
            eventKind: 'tool_call',
            ...normalizedCall,
            turnNumber: recordTurn,
          })
          continue
        }

        if (rawType === 'tool_result') {
          const toolCallId =
            typeof parsed['toolCallId'] === 'string' ? parsed['toolCallId'] : undefined
          const toolName = typeof parsed['toolName'] === 'string' ? parsed['toolName'] : undefined
          const isError = parsed['isError'] === true
          const explicitToolOutput =
            typeof parsed['toolOutput'] === 'string' ? parsed['toolOutput'] : undefined
          const explicitText =
            typeof parsed['text'] === 'string'
              ? parsed['text']
              : typeof parsed['message'] === 'string'
                ? parsed['message']
                : undefined
          const explicitToolSummary =
            typeof parsed['toolSummary'] === 'string' ? parsed['toolSummary'] : undefined
          const explicitIsJson =
            typeof parsed['toolOutputIsJson'] === 'boolean' ? parsed['toolOutputIsJson'] : undefined
          const normalizedResult = normalizeToolResultStreamPayload({
            ...(toolCallId !== undefined ? { toolCallId } : {}),
            ...(toolName !== undefined ? { toolName } : {}),
            ...(explicitToolOutput !== undefined ? { toolOutput: explicitToolOutput } : {}),
            ...(explicitText !== undefined ? { text: explicitText } : {}),
            ...(explicitToolSummary !== undefined ? { toolSummary: explicitToolSummary } : {}),
            ...(explicitIsJson !== undefined ? { toolOutputIsJson: explicitIsJson } : {}),
            isError,
          })
          seq += 1
          pushAgentEntry({
            id: `log-${String(seq)}`,
            agentId: agent.id,
            timestamp,
            kind: 'tool',
            eventKind: 'tool_result',
            ...normalizedResult,
            turnNumber: recordTurn,
          })
          continue
        }

        if (rawType === 'error') {
          const rawError =
            typeof parsed['text'] === 'string'
              ? parsed['text']
              : typeof parsed['message'] === 'string'
                ? parsed['message']
                : 'Agent error'
          seq += 1
          pushAgentEntry({
            id: `log-${String(seq)}`,
            agentId: agent.id,
            timestamp,
            kind: 'error',
            eventKind: 'error',
            text: summarizeErrorMessage(rawError),
            turnNumber: recordTurn,
          })
          continue
        }

        if (rawType === 'system') {
          const sysText =
            typeof parsed['text'] === 'string'
              ? parsed['text']
              : typeof parsed['message'] === 'string'
                ? parsed['message']
                : undefined
          if (sysText !== undefined && sysText.trim().length > 0) {
            seq += 1
            pushAgentEntry({
              id: `log-${String(seq)}`,
              agentId: agent.id,
              timestamp,
              kind: 'system',
              eventKind: 'system',
              text: sysText.trim(),
              turnNumber: recordTurn,
            })
          }
          continue
        }

        if (rawType === 'text' || rawType === 'output' || rawType === undefined) {
          const textVal =
            typeof parsed['text'] === 'string'
              ? parsed['text']
              : typeof parsed['message'] === 'string'
                ? parsed['message']
                : undefined
          if (textVal === undefined || textVal.length === 0) {
            continue
          }
          if (isUnfencedHtmlErrorPayload(textVal)) {
            seq += 1
            pushAgentEntry({
              id: `log-${String(seq)}`,
              agentId: agent.id,
              timestamp,
              kind: 'error',
              eventKind: 'error',
              text: summarizeErrorMessage(textVal),
              turnNumber: recordTurn,
            })
          } else {
            const last = agentEntries[agentEntries.length - 1]
            const canCoalesce =
              last !== undefined &&
              last.eventKind === 'assistant_text' &&
              (last.turnNumber === recordTurn || last.turnNumber === undefined)
            if (canCoalesce) {
              agentEntries[agentEntries.length - 1] = {
                ...last,
                text: `${last.text}${textVal}`,
                ...(last.turnNumber === undefined ? { turnNumber: recordTurn } : {}),
              }
            } else {
              seq += 1
              pushAgentEntry({
                id: `log-${String(seq)}`,
                agentId: agent.id,
                timestamp,
                kind: 'output',
                eventKind: 'assistant_text',
                text: textVal,
                turnNumber: recordTurn,
              })
            }
          }
        }
      }
      entries.push(...agentEntries)
    } catch {
      // Ignore unreadable agent log files during inspection.
    }
  }
  return entries
}

function parsePersistedDiffStats(raw: unknown): RepoDiffStatsView | undefined {
  if (!isJsonObject(raw)) {
    return undefined
  }
  const filesChanged = raw['filesChanged']
  const insertions = raw['insertions']
  const deletions = raw['deletions']
  if (
    typeof filesChanged !== 'number' ||
    typeof insertions !== 'number' ||
    typeof deletions !== 'number'
  ) {
    return undefined
  }
  const rawFiles = raw['files']
  const files = Array.isArray(rawFiles)
    ? rawFiles.filter((entry): entry is string => typeof entry === 'string')
    : undefined
  return {
    filesChanged,
    insertions,
    deletions,
    ...(files !== undefined && files.length > 0 ? { files } : {}),
  }
}

export function buildLiveCompletionSummary(params: {
  readonly runId: string
  readonly outcome: CompletionSummaryView['outcome']
  readonly winnerAgent: AgentRecord | null
  readonly winnerProposal: ProposalRecord | null
  readonly promotion: PromoteResult | null
  readonly reportPath: string | null
  readonly composedFrom?: readonly string[]
  readonly message?: string
}): CompletionSummaryView {
  const {
    runId,
    outcome,
    winnerAgent,
    winnerProposal,
    promotion,
    reportPath,
    composedFrom,
    message,
  } = params
  const promotionTarget = formatPromotionTarget(promotion)
  const diffStats: RepoDiffStatsView | undefined =
    promotion?.mode === 'repo'
      ? {
          filesChanged: promotion.diffStats.filesChanged,
          insertions: promotion.diffStats.insertions,
          deletions: promotion.diffStats.deletions,
          files: promotion.diffStats.changedFiles,
        }
      : undefined

  return {
    outcome,
    ...(winnerAgent !== null
      ? {
          winnerAgentId: winnerAgent.id,
          winnerHarness: winnerAgent.harness,
          winnerProfile: winnerAgent.profileName,
          winnerHypothesis: winnerAgent.hypothesis,
        }
      : {}),
    ...(winnerProposal !== null
      ? {
          winnerProposalId: winnerProposal.id,
          winnerSummary: winnerProposal.summary,
          ...(winnerProposal.artifacts.length > 0 ? { artifacts: winnerProposal.artifacts } : {}),
        }
      : {}),
    ...(composedFrom !== undefined && composedFrom.length > 0 ? { composedFrom } : {}),
    ...(diffStats !== undefined ? { diffStats } : {}),
    ...(promotionTarget !== undefined ? { promotionTarget } : {}),
    ...(reportPath !== null ? { reportPath } : {}),
    resumeCommand: `sprawl resume ${runId}`,
    ...(message !== undefined ? { message } : {}),
  }
}

export function hydratePersistedDeliverableSummary(params: {
  readonly store: SprawlStore
  readonly run: RunRecord
  readonly winnerProposal?: ProposalRecord | null
  readonly workerById?: ReadonlyMap<string, AgentRecord>
  readonly runDir?: RunDirectory
  readonly includeTerminalWithoutDeliverable?: boolean
}): CompletionSummaryView | null {
  const { store, run, workerById, runDir, includeTerminalWithoutDeliverable = false } = params
  const deliverableEvents = store.listEvents(run.id, { kind: 'deliverable_ready' })
  const lastDeliverable = deliverableEvents[deliverableEvents.length - 1]
  const resolvedProposalId =
    run.winnerProposalId ??
    (typeof lastDeliverable?.payload['proposalId'] === 'string'
      ? lastDeliverable.payload['proposalId']
      : null)
  const winnerProposal =
    params.winnerProposal !== undefined
      ? params.winnerProposal
      : resolvedProposalId !== null
        ? store.getProposal(resolvedProposalId)
        : null

  const hasDeliverable = winnerProposal !== null || lastDeliverable !== undefined
  if (!hasDeliverable && (!includeTerminalWithoutDeliverable || !isTerminalRunStatus(run.status))) {
    return null
  }

  const finishedEvents = store.listEvents(run.id, { kind: 'run_finished' })
  const lastFinished = finishedEvents[finishedEvents.length - 1]
  const primaryEvent =
    lastDeliverable !== undefined && lastFinished !== undefined
      ? lastDeliverable.id >= lastFinished.id
        ? lastDeliverable
        : lastFinished
      : (lastDeliverable ?? lastFinished)
  const fallbackEvent = primaryEvent === lastDeliverable ? lastFinished : lastDeliverable

  const stopReason =
    typeof lastFinished?.payload['stopReason'] === 'string'
      ? lastFinished.payload['stopReason']
      : undefined
  const persistedReportPath =
    typeof primaryEvent?.payload['reportPath'] === 'string'
      ? primaryEvent.payload['reportPath']
      : typeof fallbackEvent?.payload['reportPath'] === 'string'
        ? fallbackEvent.payload['reportPath']
        : undefined
  const persistedPromotionTarget =
    typeof primaryEvent?.payload['promotionTarget'] === 'string'
      ? primaryEvent.payload['promotionTarget']
      : typeof fallbackEvent?.payload['promotionTarget'] === 'string'
        ? fallbackEvent.payload['promotionTarget']
        : undefined
  const persistedDiffStats =
    parsePersistedDiffStats(primaryEvent?.payload['diffStats']) ??
    parsePersistedDiffStats(fallbackEvent?.payload['diffStats'])

  const candidateReportPath = runDir?.resultFilePath(REPORT_FILENAME)
  const reportPath =
    persistedReportPath ??
    (candidateReportPath !== undefined && existsSync(candidateReportPath)
      ? candidateReportPath
      : undefined)

  const patchPath = runDir?.resultFilePath(WINNER_PATCH_FILENAME)
  const inferredPromotionTarget =
    persistedPromotionTarget ??
    (patchPath !== undefined && existsSync(patchPath)
      ? `patch ${patchPath}`
      : run.mode === 'repo' && run.workspaceMode === 'worktree' && winnerProposal !== null
        ? `branch sprawl/${run.id}`
        : undefined)

  const winnerAgentId =
    winnerProposal?.agentId ??
    (typeof lastDeliverable?.payload['agentId'] === 'string'
      ? lastDeliverable.payload['agentId']
      : null)
  const winnerAgent =
    winnerAgentId !== null
      ? (workerById?.get(winnerAgentId) ?? store.getAgent(winnerAgentId))
      : null

  const resolvedWinnerId = winnerAgent?.id ?? winnerAgentId
  const composedFromEvents =
    resolvedWinnerId !== null ? collectComposedSourceBranches(store, run.id, resolvedWinnerId) : []
  const persistedComposedFrom =
    resolvedWinnerId !== null
      ? readStringArray(
          primaryEvent?.payload['composedFrom'] ?? fallbackEvent?.payload['composedFrom'],
        )
      : []
  const composedFrom = composedFromEvents.length > 0 ? composedFromEvents : persistedComposedFrom

  const outcome: CompletionSummaryView['outcome'] = !includeTerminalWithoutDeliverable
    ? 'completed'
    : run.status === 'completed'
      ? 'completed'
      : run.status === 'cancelled'
        ? 'cancelled'
        : run.status === 'failed'
          ? 'failed'
          : 'paused'

  return {
    outcome,
    ...(winnerAgent !== null
      ? {
          winnerAgentId: winnerAgent.id,
          winnerHarness: winnerAgent.harness,
          winnerProfile: winnerAgent.profileName,
          winnerHypothesis: winnerAgent.hypothesis,
        }
      : {}),
    ...(winnerProposal !== null
      ? {
          winnerProposalId: winnerProposal.id,
          winnerSummary: winnerProposal.summary,
          ...(winnerProposal.artifacts.length > 0 ? { artifacts: winnerProposal.artifacts } : {}),
        }
      : {}),
    ...(composedFrom.length > 0 ? { composedFrom } : {}),
    ...(persistedDiffStats !== undefined ? { diffStats: persistedDiffStats } : {}),
    ...(inferredPromotionTarget !== undefined ? { promotionTarget: inferredPromotionTarget } : {}),
    ...(reportPath !== undefined ? { reportPath } : {}),
    resumeCommand: `sprawl resume ${run.id}`,
    ...(stopReason !== undefined ? { message: stopReason } : {}),
  }
}

export function computeWaitingUnreadMentions(
  store: SprawlStore,
  runId: string,
  workers: readonly AgentRecord[],
): ReadonlyMap<string, number> {
  const waitingIds = workers
    .filter((agent) => agent.status === 'sleeping' || agent.status === 'queued')
    .map((agent) => agent.id)
  if (waitingIds.length === 0) {
    return new Map<string, number>()
  }
  return store.countUnreadMentionsForAgents(runId, waitingIds)
}

export interface ProjectAgentNodeViewParams {
  readonly agent: AgentRecord
  readonly leadingAgentId: string | null
  readonly nowMs: number
  readonly supportsLiveSteer?: boolean
  readonly scopedChannelName?: string
  readonly unreadMentions?: number
  readonly isStalled?: boolean
  readonly stallSpawnCount?: number
  readonly errorReason?: string
  readonly liveActivity?: AgentLiveActivityView
  readonly needsInput?: boolean
}

export function aggregateRunUsage(agents: readonly AgentRecord[]): RunUsageView {
  let tokensIn = 0
  let tokensOut = 0
  let costUsd = 0
  for (const agent of agents) {
    tokensIn += agent.tokensIn
    tokensOut += agent.tokensOut
    costUsd += agent.costUsd
  }
  return {
    tokensIn,
    tokensOut,
    totalTokens: tokensIn + tokensOut,
    costUsd,
  }
}

export function projectAgentNodeView(params: ProjectAgentNodeViewParams): AgentNodeView {
  const {
    agent,
    leadingAgentId,
    nowMs,
    supportsLiveSteer,
    scopedChannelName,
    unreadMentions,
    isStalled,
    stallSpawnCount,
    errorReason,
    liveActivity,
    needsInput,
  } = params
  const totalTokens = agent.tokensIn + agent.tokensOut

  return {
    id: agent.id,
    parentId: agent.parentId,
    depth: agent.depth,
    ...(agent.specialization !== null ? { specialization: agent.specialization } : {}),
    ...(agent.turnBudget !== null ? { turnBudget: agent.turnBudget } : {}),
    hypothesis: agent.hypothesis,
    angle: agent.angle,
    harness: agent.harness,
    profileName: agent.profileName,
    supportsLiveSteer: supportsLiveSteer ?? harnessSupportsLiveSteer(agent.harness),
    status: agent.status,
    isLeading: leadingAgentId === agent.id,
    ...(isStalled === true ? { isStalled: true } : {}),
    ...(isStalled === true && stallSpawnCount !== undefined && stallSpawnCount > 0
      ? { stallSpawnCount }
      : {}),
    ageLabel: formatRelativeAge(agent.lastActivityAt, nowMs),
    ...(totalTokens > 0 || agent.costUsd > 0
      ? {
          tokensIn: agent.tokensIn,
          tokensOut: agent.tokensOut,
          totalTokens,
          costUsd: agent.costUsd,
        }
      : {}),
    ...(errorReason !== undefined ? { errorReason } : {}),
    ...(agent.scopedChannelId !== null ? { scopedChannelId: agent.scopedChannelId } : {}),
    ...(scopedChannelName !== undefined ? { scopedChannelName } : {}),
    ...(liveActivity !== undefined ? { liveActivity } : {}),
    ...(unreadMentions !== undefined && unreadMentions > 0 ? { unreadMentions } : {}),
    ...(needsInput === true ? { needsInput: true } : {}),
  }
}

export function buildReadOnlyInspectState(
  store: SprawlStore,
  runDir: RunDirectory,
  run: RunRecord,
  nowMs: number = Date.now(),
): ExposureState {
  const allAgents = store.listAgents(run.id)
  const workers = allAgents.filter((agent) => agent.role === 'worker')
  const usage = aggregateRunUsage(allAgents)
  const channels = store.getChannelsByRun(run.id)
  const channelNameById = new Map<string, string>(
    channels.map((channel) => [channel.id, channel.name]),
  )
  const workerById = new Map<string, AgentRecord>(workers.map((agent) => [agent.id, agent]))

  const winnerProposal =
    run.winnerProposalId !== null ? store.getProposal(run.winnerProposalId) : null
  const leadingAgentId = winnerProposal?.agentId ?? null
  const unreadMentionsByAgent = computeWaitingUnreadMentions(store, run.id, workers)

  let currentDepth = 0
  const { questionMessages, pendingQuestion } = projectStoreUserQuestions({
    store,
    runId: run.id,
    workerById,
    nowMs,
  })
  const agents: AgentNodeView[] = workers.map((agent) => {
    if (agent.depth > currentDepth) {
      currentDepth = agent.depth
    }
    const scopedChannelName =
      agent.scopedChannelId !== null ? channelNameById.get(agent.scopedChannelId) : undefined
    const unreadMentions = unreadMentionsByAgent.get(agent.id)
    const needsInput = pendingQuestion !== null && pendingQuestion.agentId === agent.id
    return projectAgentNodeView({
      agent,
      leadingAgentId,
      nowMs,
      ...(scopedChannelName !== undefined ? { scopedChannelName } : {}),
      ...(unreadMentions !== undefined ? { unreadMentions } : {}),
      ...(needsInput ? { needsInput: true } : {}),
    })
  })

  const {
    channelMessages: rawChannelMessages,
    findings,
    deadEnds,
  } = projectStoreChannels({
    store,
    runId: run.id,
    channels,
    workerById,
    leadingAgentId,
    nowMs,
  })
  const channelMessages =
    questionMessages.length > 0
      ? [...rawChannelMessages, ...questionMessages].toSorted(compareChannelMessagesByTime)
      : rawChannelMessages

  const elapsedMs = Math.max(0, Date.parse(run.updatedAt) - Date.parse(run.createdAt))
  const completion = hydratePersistedDeliverableSummary({
    store,
    runDir,
    run,
    winnerProposal,
    workerById,
    includeTerminalWithoutDeliverable: true,
  })

  return {
    runId: run.id,
    mode: run.mode,
    status: run.status,
    branchFactor: run.branchFactor,
    activeSlots: 0,
    maxConcurrent: run.maxConcurrent,
    totalNodes: workers.length,
    maxAgents: run.maxAgents,
    currentDepth,
    maxDepth: run.maxDepth,
    elapsedLabel: formatElapsedLabel(Number.isNaN(elapsedMs) ? 0 : elapsedMs),
    usage,
    agents,
    channelMessages,
    findings,
    deadEnds,
    streamEntries: readAgentStreamEntries(runDir, workers),
    ...(completion !== null ? { completion } : {}),
    ...(pendingQuestion !== null ? { pendingQuestion } : {}),
    workspaceMode: run.workspaceMode,
    canInspectDiff: run.workspaceMode !== 'shared',
    readOnly: true,
  }
}
