import { existsSync, readFileSync } from 'node:fs'
import { isUnfencedHtmlErrorPayload, summarizeErrorMessage } from '@/adapters/error-summary'
import {
  normalizeToolCallStreamPayload,
  normalizeToolResultStreamPayload,
} from '@/adapters/tool-summary'
import {
  extractFalsificationVerdict,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type AgentStatus,
  type ChannelRecord,
  type EliteRecord,
  type EventRecord,
  type MessageRecord,
  type ProposalRecord,
  type RunRecord,
  type UserQuestionRecord,
} from '@/store/index'
import type { AgentLiveActivityView, StreamEntryView } from '@/tui/index'

export type KeyframeKind =
  | 'opening'
  | 'cohort_spawn'
  | 'dead_end'
  | 'falsifier'
  | 'user_interaction'
  | 'elite_or_composed'
  | 'major_message'
  | 'deliverable'
  | 'activity_tick'
  | 'final_result'

export interface TimelineCandidate {
  readonly timestampMs: number
  readonly kind: KeyframeKind
  readonly priority: number
}

export interface PacedKeyframe {
  readonly id: string
  readonly timestampMs: number
  readonly kind: KeyframeKind
  readonly durationMs: number
}

export interface ParsedUsageSample {
  readonly timestampMs: number
  readonly tokensIn: number
  readonly tokensOut: number
  readonly costUsd: number
}

export interface ParsedStatusSample {
  readonly timestampMs: number
  readonly status: 'running' | 'sleeping'
  readonly liveActivity?: AgentLiveActivityView
}

export interface ParsedStreamSample {
  readonly timestampMs: number
  readonly entry: StreamEntryView
}

export interface ParsedAgentLog {
  readonly usageSamples: readonly ParsedUsageSample[]
  readonly statusSamples: readonly ParsedStatusSample[]
  readonly streamSamples: readonly ParsedStreamSample[]
}

export interface LoadedHistoricalRun {
  readonly run: RunRecord
  readonly agents: readonly AgentRecord[]
  readonly channels: readonly ChannelRecord[]
  readonly messages: readonly MessageRecord[]
  readonly events: readonly EventRecord[]
  readonly proposals: readonly ProposalRecord[]
  readonly elites: readonly EliteRecord[]
  readonly userQuestions: readonly UserQuestionRecord[]
  readonly agentLogs: ReadonlyMap<string, ParsedAgentLog>
  readonly hasReportFile: boolean
  readonly hasPatchFile: boolean
}

export interface AgentLifecycle {
  readonly agent: AgentRecord
  readonly spawnMs: number
  readonly terminalEventMs: number | null
  readonly terminalStatus: AgentStatus | null
  readonly usageSamples: readonly ParsedUsageSample[]
  readonly statusSamples: readonly ParsedStatusSample[]
}

export interface ReconstructedAgentSnapshot {
  readonly status: AgentStatus
  readonly tokensIn: number
  readonly tokensOut: number
  readonly costUsd: number
  readonly lastActivityMs: number
  readonly liveActivity?: AgentLiveActivityView
}

const FRAME_STEP_MS = 50
const BURST_WINDOW_MS = 1_500
const CLOSING_HOLD_MS = 3_500
const MAX_REPLAY_STREAM_ENTRIES_PER_AGENT = 500

const KEYFRAME_PRIORITY: Readonly<Record<KeyframeKind, number>> = {
  opening: 100,
  final_result: 100,
  deliverable: 95,
  cohort_spawn: 90,
  dead_end: 88,
  falsifier: 88,
  user_interaction: 86,
  elite_or_composed: 85,
  major_message: 80,
  activity_tick: 40,
}

const KEYFRAME_BASE_HOLD_MS: Readonly<Record<KeyframeKind, number>> = {
  opening: 1_200,
  final_result: CLOSING_HOLD_MS,
  deliverable: 1_700,
  cohort_spawn: 1_100,
  dead_end: 1_300,
  falsifier: 1_300,
  user_interaction: 1_300,
  elite_or_composed: 1_200,
  major_message: 950,
  activity_tick: 300,
}

const KEYFRAME_SLUG: Readonly<Record<KeyframeKind, string>> = {
  opening: 'opening',
  cohort_spawn: 'spawn',
  dead_end: 'dead-end',
  falsifier: 'falsifier',
  user_interaction: 'user',
  elite_or_composed: 'elite',
  major_message: 'beat',
  deliverable: 'deliverable',
  activity_tick: 'tick',
  final_result: 'result',
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseTimestampMs(value: string | null | undefined, fallback: number): number {
  if (typeof value !== 'string' || value.length === 0) {
    return fallback
  }
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? fallback : parsed
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : []
}

function extractLogClockTime(timestamp: unknown): string {
  if (typeof timestamp === 'string') {
    const match = /T(\d{2}:\d{2}:\d{2})/.exec(timestamp)
    if (match?.[1]) {
      return match[1]
    }
  }
  return '00:00:00'
}

export function parseAgentJsonlLog(
  logPath: string,
  agentId: string,
  fallbackTimestampMs: number,
): ParsedAgentLog {
  if (!existsSync(logPath)) {
    return { usageSamples: [], statusSamples: [], streamSamples: [] }
  }

  let raw: string
  try {
    raw = readFileSync(logPath, 'utf8')
  } catch {
    return { usageSamples: [], statusSamples: [], streamSamples: [] }
  }

  const usageSamples: ParsedUsageSample[] = []
  const statusSamples: ParsedStatusSample[] = []
  const streamSamples: ParsedStreamSample[] = []

  const lines = raw.split('\n')
  let lastTimestampMs = fallbackTimestampMs
  let turnNumber = 1
  let seq = 0

  const pushStreamSample = (timestampMs: number, entry: StreamEntryView): void => {
    streamSamples.push({ timestampMs, entry })
    if (streamSamples.length > MAX_REPLAY_STREAM_ENTRIES_PER_AGENT) {
      streamSamples.splice(0, streamSamples.length - MAX_REPLAY_STREAM_ENTRIES_PER_AGENT)
    }
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.length === 0) {
      continue
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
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

    const ts = parseTimestampMs(
      typeof parsed['timestamp'] === 'string' ? parsed['timestamp'] : undefined,
      lastTimestampMs,
    )
    lastTimestampMs = Math.max(lastTimestampMs, ts)

    if (rawType === 'usage') {
      const tokensIn =
        typeof parsed['tokensIn'] === 'number' &&
        Number.isFinite(parsed['tokensIn']) &&
        parsed['tokensIn'] > 0
          ? parsed['tokensIn']
          : 0
      const tokensOut =
        typeof parsed['tokensOut'] === 'number' &&
        Number.isFinite(parsed['tokensOut']) &&
        parsed['tokensOut'] > 0
          ? parsed['tokensOut']
          : 0
      const costUsd =
        typeof parsed['costUsd'] === 'number' &&
        Number.isFinite(parsed['costUsd']) &&
        parsed['costUsd'] > 0
          ? parsed['costUsd']
          : 0
      if (tokensIn > 0 || tokensOut > 0 || costUsd > 0) {
        usageSamples.push({ timestampMs: lastTimestampMs, tokensIn, tokensOut, costUsd })
        statusSamples.push({ timestampMs: lastTimestampMs, status: 'running' })
      }
      continue
    }

    if (rawType === 'session') {
      statusSamples.push({
        timestampMs: lastTimestampMs,
        status: 'running',
        liveActivity: { phase: 'thinking', phaseStartedAtMs: lastTimestampMs },
      })
      continue
    }

    if (rawType === 'turn_complete' || rawType === 'exit') {
      statusSamples.push({ timestampMs: lastTimestampMs, status: 'sleeping' })
      if (rawType === 'turn_complete') {
        const recordTurn =
          typeof parsed['turnNumber'] === 'number' && Number.isFinite(parsed['turnNumber'])
            ? parsed['turnNumber']
            : turnNumber
        seq += 1
        pushStreamSample(lastTimestampMs, {
          id: `log-${agentId}-${String(seq)}`,
          agentId,
          timestamp: extractLogClockTime(parsed['timestamp']),
          timestampMs: lastTimestampMs,
          kind: 'system',
          eventKind: 'system',
          text: `Turn ${String(recordTurn)} completed`,
          turnNumber: recordTurn,
        })
        turnNumber = recordTurn + 1
      }
      continue
    }

    if (rawType === 'tool_call') {
      const toolName = typeof parsed['toolName'] === 'string' ? parsed['toolName'] : undefined
      const toolCallId = typeof parsed['toolCallId'] === 'string' ? parsed['toolCallId'] : undefined
      const explicitToolSummary =
        typeof parsed['toolSummary'] === 'string' ? parsed['toolSummary'] : undefined
      const fallbackText =
        typeof parsed['text'] === 'string'
          ? parsed['text']
          : typeof parsed['message'] === 'string'
            ? parsed['message']
            : undefined
      const normalized = normalizeToolCallStreamPayload({
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        ...(toolName !== undefined ? { toolName } : {}),
        ...(parsed['toolArgs'] !== undefined ? { toolArgs: parsed['toolArgs'] } : {}),
        ...(explicitToolSummary !== undefined ? { toolSummary: explicitToolSummary } : {}),
        ...(fallbackText !== undefined ? { fallbackText } : {}),
      })
      statusSamples.push({
        timestampMs: lastTimestampMs,
        status: 'running',
        liveActivity: {
          phase: 'tool',
          ...(toolName !== undefined ? { toolName } : {}),
          phaseStartedAtMs: lastTimestampMs,
        },
      })
      seq += 1
      pushStreamSample(lastTimestampMs, {
        id: `log-${agentId}-${String(seq)}`,
        agentId,
        timestamp: extractLogClockTime(parsed['timestamp']),
        timestampMs: lastTimestampMs,
        kind: 'tool',
        eventKind: 'tool_call',
        ...normalized,
        turnNumber,
      })
      continue
    }

    if (rawType === 'tool_result') {
      const toolName = typeof parsed['toolName'] === 'string' ? parsed['toolName'] : undefined
      const toolCallId = typeof parsed['toolCallId'] === 'string' ? parsed['toolCallId'] : undefined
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
      const normalized = normalizeToolResultStreamPayload({
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        ...(toolName !== undefined ? { toolName } : {}),
        ...(explicitToolOutput !== undefined ? { toolOutput: explicitToolOutput } : {}),
        ...(explicitText !== undefined ? { text: explicitText } : {}),
        ...(explicitToolSummary !== undefined ? { toolSummary: explicitToolSummary } : {}),
        ...(explicitIsJson !== undefined ? { toolOutputIsJson: explicitIsJson } : {}),
        isError: parsed['isError'] === true,
      })
      statusSamples.push({
        timestampMs: lastTimestampMs,
        status: 'running',
        liveActivity: { phase: 'thinking', phaseStartedAtMs: lastTimestampMs },
      })
      seq += 1
      pushStreamSample(lastTimestampMs, {
        id: `log-${agentId}-${String(seq)}`,
        agentId,
        timestamp: extractLogClockTime(parsed['timestamp']),
        timestampMs: lastTimestampMs,
        kind: 'tool',
        eventKind: 'tool_result',
        ...normalized,
        turnNumber,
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
      statusSamples.push({ timestampMs: lastTimestampMs, status: 'running' })
      seq += 1
      pushStreamSample(lastTimestampMs, {
        id: `log-${agentId}-${String(seq)}`,
        agentId,
        timestamp: extractLogClockTime(parsed['timestamp']),
        timestampMs: lastTimestampMs,
        kind: 'error',
        eventKind: 'error',
        text: summarizeErrorMessage(rawError),
        turnNumber,
      })
      continue
    }

    if (rawType === 'text' || rawType === 'output' || rawType === undefined) {
      const textVal =
        typeof parsed['text'] === 'string'
          ? parsed['text']
          : typeof parsed['message'] === 'string'
            ? parsed['message']
            : undefined
      if (!textVal) {
        continue
      }
      statusSamples.push({
        timestampMs: lastTimestampMs,
        status: 'running',
        liveActivity: { phase: 'thinking', phaseStartedAtMs: lastTimestampMs },
      })
      if (isUnfencedHtmlErrorPayload(textVal)) {
        seq += 1
        pushStreamSample(lastTimestampMs, {
          id: `log-${agentId}-${String(seq)}`,
          agentId,
          timestamp: extractLogClockTime(parsed['timestamp']),
          timestampMs: lastTimestampMs,
          kind: 'error',
          eventKind: 'error',
          text: summarizeErrorMessage(textVal),
          turnNumber,
        })
      } else {
        const last = streamSamples.at(-1)
        if (
          last !== undefined &&
          last.entry.eventKind === 'assistant_text' &&
          last.entry.turnNumber === turnNumber
        ) {
          streamSamples[streamSamples.length - 1] = {
            timestampMs: lastTimestampMs,
            entry: {
              ...last.entry,
              text: `${last.entry.text}${textVal}`,
              timestampMs: lastTimestampMs,
            },
          }
        } else {
          seq += 1
          pushStreamSample(lastTimestampMs, {
            id: `log-${agentId}-${String(seq)}`,
            agentId,
            timestamp: extractLogClockTime(parsed['timestamp']),
            timestampMs: lastTimestampMs,
            kind: 'output',
            eventKind: 'assistant_text',
            text: textVal,
            turnNumber,
          })
        }
      }
    }
  }

  return { usageSamples, statusSamples, streamSamples }
}

export function computeRunBounds(data: LoadedHistoricalRun): {
  readonly startMs: number
  readonly endMs: number
} {
  const startMs = parseTimestampMs(data.run.createdAt, 0)
  let endMs = parseTimestampMs(data.run.updatedAt, startMs)

  const consider = (ts: number): void => {
    if (Number.isFinite(ts) && ts > endMs) {
      endMs = ts
    }
  }

  for (const agent of data.agents) {
    consider(parseTimestampMs(agent.updatedAt, startMs))
    consider(parseTimestampMs(agent.lastActivityAt, startMs))
  }
  for (const msg of data.messages) {
    consider(parseTimestampMs(msg.createdAt, startMs))
  }
  for (const event of data.events) {
    consider(parseTimestampMs(event.createdAt, startMs))
  }
  for (const proposal of data.proposals) {
    consider(parseTimestampMs(proposal.updatedAt, startMs))
  }
  for (const question of data.userQuestions) {
    consider(parseTimestampMs(question.createdAt, startMs))
    if (question.answeredAt !== null) {
      consider(parseTimestampMs(question.answeredAt, startMs))
    }
  }
  for (const log of data.agentLogs.values()) {
    const lastUsage = log.usageSamples.at(-1)
    if (lastUsage) consider(lastUsage.timestampMs)
    const lastStatus = log.statusSamples.at(-1)
    if (lastStatus) consider(lastStatus.timestampMs)
  }

  return { startMs, endMs: Math.max(startMs, endMs) }
}

export function buildAgentLifecycles(
  data: LoadedHistoricalRun,
  runStartMs: number,
  runEndMs: number,
): Map<string, AgentLifecycle> {
  const earliestRefByAgent = new Map<string, number>()
  const bumpEarliest = (agentId: string | null | undefined, ts: number): void => {
    if (!agentId) return
    const existing = earliestRefByAgent.get(agentId)
    if (existing === undefined || ts < existing) {
      earliestRefByAgent.set(agentId, ts)
    }
  }

  const terminalByAgent = new Map<string, { readonly ts: number; readonly status: AgentStatus }>()
  const recordTerminal = (
    agentId: string | null | undefined,
    ts: number,
    status: AgentStatus,
  ): void => {
    if (!agentId) return
    const existing = terminalByAgent.get(agentId)
    if (existing === undefined || ts >= existing.ts) {
      terminalByAgent.set(agentId, { ts, status })
    }
  }

  for (const agent of data.agents) {
    bumpEarliest(agent.id, parseTimestampMs(agent.createdAt, runStartMs))
  }
  for (const channel of data.channels) {
    bumpEarliest(channel.ownerAgentId, parseTimestampMs(channel.createdAt, runStartMs))
  }
  for (const msg of data.messages) {
    bumpEarliest(msg.senderAgentId, parseTimestampMs(msg.createdAt, runStartMs))
  }
  for (const proposal of data.proposals) {
    const ts = parseTimestampMs(proposal.createdAt, runStartMs)
    bumpEarliest(proposal.agentId, ts)
    bumpEarliest(proposal.sourceAgentId, ts)
    bumpEarliest(proposal.criticAgentId, ts)
  }
  for (const elite of data.elites) {
    bumpEarliest(elite.agentId, parseTimestampMs(elite.createdAt, runStartMs))
  }
  for (const question of data.userQuestions) {
    bumpEarliest(question.agentId, parseTimestampMs(question.createdAt, runStartMs))
  }

  for (const event of data.events) {
    const ts = parseTimestampMs(event.createdAt, runStartMs)
    bumpEarliest(event.agentId, ts)
    if (event.kind === 'branch_completed') {
      const completedIds = readStringArray(event.payload['completedAgentIds'])
      if (completedIds.length > 0) {
        for (const id of completedIds) {
          recordTerminal(id, ts, 'completed')
        }
      } else {
        const targetId =
          typeof event.payload['targetAgentId'] === 'string'
            ? event.payload['targetAgentId']
            : event.agentId
        recordTerminal(targetId, ts, 'completed')
      }
    } else if (event.kind === 'branch_pruned') {
      const prunedIds = readStringArray(event.payload['prunedAgentIds'])
      if (prunedIds.length > 0) {
        for (const id of prunedIds) {
          recordTerminal(id, ts, 'pruned')
        }
      } else {
        const targetId =
          typeof event.payload['targetAgentId'] === 'string'
            ? event.payload['targetAgentId']
            : event.agentId
        recordTerminal(targetId, ts, 'pruned')
      }
    } else if (event.kind === 'agent_failed') {
      recordTerminal(event.agentId, ts, 'failed')
    } else if (event.kind === 'follow_up_started') {
      terminalByAgent.delete('a0')
    }
  }

  const lifecycles = new Map<string, AgentLifecycle>()
  for (const agent of data.agents) {
    const spawnMs = Math.max(runStartMs, earliestRefByAgent.get(agent.id) ?? runStartMs)
    const explicitTerminal = terminalByAgent.get(agent.id)
    const fallbackTerminal =
      explicitTerminal === undefined && TERMINAL_AGENT_STATUSES.has(agent.status)
        ? {
            ts: Math.max(spawnMs, parseTimestampMs(agent.updatedAt, runEndMs)),
            status: agent.status,
          }
        : (explicitTerminal ?? null)
    const log = data.agentLogs.get(agent.id)

    lifecycles.set(agent.id, {
      agent,
      spawnMs,
      terminalEventMs: fallbackTerminal?.ts ?? null,
      terminalStatus: fallbackTerminal?.status ?? null,
      usageSamples: log?.usageSamples ?? [],
      statusSamples: log?.statusSamples ?? [],
    })
  }

  // Ensure every child's spawnMs is >= its parent's spawnMs so FK inserts are always valid.
  const ordered = [...data.agents].toSorted((a, b) => a.depth - b.depth)
  for (const agent of ordered) {
    if (agent.parentId !== null) {
      const parent = lifecycles.get(agent.parentId)
      const current = lifecycles.get(agent.id)
      if (parent && current && current.spawnMs < parent.spawnMs) {
        lifecycles.set(agent.id, { ...current, spawnMs: parent.spawnMs })
      }
    }
  }

  return lifecycles
}

export function reconstructAgentAtTime(
  lifecycle: AgentLifecycle,
  t: number,
  runEndMs: number,
  isFinalFrame: boolean,
): ReconstructedAgentSnapshot {
  const { agent, spawnMs, terminalEventMs, terminalStatus, usageSamples, statusSamples } = lifecycle

  if (isFinalFrame) {
    return {
      status: agent.status,
      tokensIn: agent.tokensIn,
      tokensOut: agent.tokensOut,
      costUsd: agent.costUsd,
      lastActivityMs: parseTimestampMs(agent.lastActivityAt, t),
    }
  }

  let tokensIn = 0
  let tokensOut = 0
  let costUsd = 0
  let lastActivityMs = spawnMs

  if (usageSamples.length > 0) {
    for (const sample of usageSamples) {
      if (sample.timestampMs > t) {
        break
      }
      tokensIn += sample.tokensIn
      tokensOut += sample.tokensOut
      costUsd += sample.costUsd
      if (sample.timestampMs > lastActivityMs) {
        lastActivityMs = sample.timestampMs
      }
    }
    if (terminalEventMs !== null && t >= terminalEventMs) {
      tokensIn = Math.max(tokensIn, agent.tokensIn)
      tokensOut = Math.max(tokensOut, agent.tokensOut)
      costUsd = Math.max(costUsd, agent.costUsd)
    }
  } else {
    const endMs = terminalEventMs ?? Math.max(spawnMs, parseTimestampMs(agent.updatedAt, runEndMs))
    const span = Math.max(1, endMs - spawnMs)
    const progress = Math.max(0, Math.min(1, (t - spawnMs) / span))
    tokensIn = Math.round(agent.tokensIn * progress)
    tokensOut = Math.round(agent.tokensOut * progress)
    costUsd = Number((agent.costUsd * progress).toFixed(6))
  }

  if (terminalEventMs !== null && terminalStatus !== null && t >= terminalEventMs) {
    return {
      status: terminalStatus,
      tokensIn: Math.max(tokensIn, agent.tokensIn),
      tokensOut: Math.max(tokensOut, agent.tokensOut),
      costUsd: Math.max(costUsd, agent.costUsd),
      lastActivityMs: Math.max(lastActivityMs, terminalEventMs),
    }
  }

  let status: AgentStatus = 'running'
  let liveActivity: AgentLiveActivityView | undefined
  for (const sample of statusSamples) {
    if (sample.timestampMs > t) {
      break
    }
    status = sample.status
    liveActivity = sample.status === 'running' ? sample.liveActivity : undefined
    if (sample.timestampMs > lastActivityMs) {
      lastActivityMs = sample.timestampMs
    }
  }

  return {
    status,
    tokensIn,
    tokensOut,
    costUsd,
    lastActivityMs,
    ...(liveActivity !== undefined ? { liveActivity } : {}),
  }
}

export function collectTimelineCandidates(
  data: LoadedHistoricalRun,
  lifecycles: ReadonlyMap<string, AgentLifecycle>,
  runStartMs: number,
  runEndMs: number,
): TimelineCandidate[] {
  const candidates: TimelineCandidate[] = []
  const channelById = new Map<string, ChannelRecord>(data.channels.map((ch) => [ch.id, ch]))
  const agentById = new Map<string, AgentRecord>(data.agents.map((a) => [a.id, a]))

  const add = (timestampMs: number, kind: KeyframeKind): void => {
    const clamped = Math.max(runStartMs, Math.min(runEndMs, timestampMs))
    candidates.push({
      timestampMs: clamped,
      kind,
      priority: KEYFRAME_PRIORITY[kind],
    })
  }

  const lead = lifecycles.get('a0')
  add(lead ? lead.spawnMs : runStartMs, 'opening')

  for (const event of data.events) {
    const ts = parseTimestampMs(event.createdAt, runStartMs)
    switch (event.kind) {
      case 'children_spawned': {
        const childIds = readStringArray(event.payload['childIds'])
        const hasFalsifier = childIds.some(
          (id) => agentById.get(id)?.specialization === 'falsifier',
        )
        add(ts, hasFalsifier ? 'falsifier' : 'cohort_spawn')
        break
      }
      case 'agent_spawned': {
        const id =
          typeof event.payload['agentId'] === 'string' ? event.payload['agentId'] : event.agentId
        if (id && id !== 'a0') {
          const isFalsifier =
            event.payload['specialization'] === 'falsifier' ||
            agentById.get(id)?.specialization === 'falsifier'
          add(ts, isFalsifier ? 'falsifier' : 'cohort_spawn')
        }
        break
      }
      case 'branch_pruned':
        add(ts, 'dead_end')
        break
      case 'branch_completed': {
        const targetId =
          typeof event.payload['targetAgentId'] === 'string'
            ? event.payload['targetAgentId']
            : event.agentId
        const isFalsifier =
          (targetId !== null && agentById.get(targetId)?.specialization === 'falsifier') ||
          event.payload['falsification'] !== undefined ||
          event.payload['falsificationVerdict'] !== undefined
        add(ts, isFalsifier ? 'falsifier' : 'major_message')
        break
      }
      case 'branch_cherry_picked':
      case 'elite_recorded':
        add(ts, 'elite_or_composed')
        break
      case 'user_question_requested':
      case 'user_question_resolved':
      case 'human_steered':
      case 'human_message_steered':
      case 'human_message_queued':
      case 'human_message_woke':
      case 'human_whiteboard_note':
      case 'human_tree_nudge':
      case 'follow_up_started':
      case 'agent_interrupted':
      case 'active_stopped':
        add(ts, 'user_interaction')
        break
      case 'deliverable_ready':
      case 'solution_proposed':
        add(ts, 'deliverable')
        break
      case 'agent_failed':
      case 'deliverable_failed':
        add(ts, 'major_message')
        break
      default:
        break
    }
  }

  for (const lifecycle of lifecycles.values()) {
    if (lifecycle.agent.id !== 'a0') {
      const kind: KeyframeKind =
        lifecycle.agent.specialization === 'falsifier' ? 'falsifier' : 'cohort_spawn'
      add(lifecycle.spawnMs, kind)
    }
  }

  for (const msg of data.messages) {
    const ts = parseTimestampMs(msg.createdAt, runStartMs)
    const channel = channelById.get(msg.channelId)
    const metaKind = typeof msg.metadata?.['kind'] === 'string' ? msg.metadata['kind'] : null

    if (channel?.kind === 'dead_ends') {
      add(ts, 'dead_end')
      continue
    }
    if (
      metaKind === 'human_message' ||
      metaKind === 'human_steer' ||
      metaKind === 'human_follow_up'
    ) {
      add(ts, 'user_interaction')
      continue
    }
    if (metaKind === 'deliverable_ready') {
      add(ts, 'deliverable')
      continue
    }
    if (channel?.kind === 'findings') {
      const sender = msg.senderAgentId !== null ? agentById.get(msg.senderAgentId) : undefined
      const isFalsifier =
        sender?.specialization === 'falsifier' ||
        extractFalsificationVerdict(msg.body, msg.metadata) !== undefined
      add(ts, isFalsifier ? 'falsifier' : 'major_message')
      continue
    }
    if (metaKind === 'lead_reply') {
      add(ts, 'major_message')
    }
  }

  for (const question of data.userQuestions) {
    add(parseTimestampMs(question.createdAt, runStartMs), 'user_interaction')
    if (question.answeredAt !== null) {
      add(parseTimestampMs(question.answeredAt, runStartMs), 'user_interaction')
    }
  }

  for (const elite of data.elites) {
    add(parseTimestampMs(elite.createdAt, runStartMs), 'elite_or_composed')
  }
  for (const proposal of data.proposals) {
    if (proposal.agentId === 'a0') {
      add(parseTimestampMs(proposal.createdAt, runStartMs), 'deliverable')
    }
  }

  let hasJsonlTicks = false
  for (const log of data.agentLogs.values()) {
    for (const sample of log.usageSamples) {
      hasJsonlTicks = true
      add(sample.timestampMs, 'activity_tick')
    }
    for (const sample of log.statusSamples) {
      if (sample.status === 'sleeping') {
        hasJsonlTicks = true
        add(sample.timestampMs, 'activity_tick')
      }
    }
  }

  if (!hasJsonlTicks && runEndMs - runStartMs >= 6_000) {
    const syntheticCount = Math.min(12, Math.max(2, Math.floor((runEndMs - runStartMs) / 15_000)))
    for (let i = 1; i < syntheticCount; i += 1) {
      const ts = runStartMs + Math.round(((runEndMs - runStartMs) * i) / syntheticCount)
      add(ts, 'activity_tick')
    }
  }

  add(runEndMs, 'final_result')
  return candidates
}

function roundToStep(ms: number): number {
  return Math.max(FRAME_STEP_MS, Math.round(ms / FRAME_STEP_MS) * FRAME_STEP_MS)
}

export function coalesceKeyframes(
  rawCandidates: readonly TimelineCandidate[],
  options: { readonly maxFrames: number; readonly durationSeconds: number },
): readonly PacedKeyframe[] {
  const maxFrames = Math.max(1, Math.floor(options.maxFrames))
  const targetTotalMs = roundToStep(Math.max(0.05, options.durationSeconds) * 1000)

  if (rawCandidates.length === 0) {
    return []
  }

  const sorted = [...rawCandidates].toSorted((a, b) => {
    if (a.timestampMs !== b.timestampMs) {
      return a.timestampMs - b.timestampMs
    }
    return b.priority - a.priority
  })

  // Step 1: Coalesce micro-bursts within BURST_WINDOW_MS anchored at burstStartMs
  // so dense activity cannot chain across later milestones, while keeping opening/final anchors distinct.
  const merged: TimelineCandidate[] = []
  let burstStartMs = 0
  for (const candidate of sorted) {
    const prev = merged.at(-1)
    if (!prev) {
      merged.push(candidate)
      burstStartMs = candidate.timestampMs
      continue
    }
    const isSameTimestamp = candidate.timestampMs === prev.timestampMs
    const keepSeparateDeliverable =
      (candidate.kind === 'final_result' || candidate.kind === 'deliverable') &&
      prev.kind !== 'final_result' &&
      prev.kind !== 'deliverable' &&
      !isSameTimestamp
    const withinBurst = candidate.timestampMs - burstStartMs <= BURST_WINDOW_MS

    if (isSameTimestamp || (withinBurst && !keepSeparateDeliverable && prev.kind !== 'opening')) {
      const preferred = candidate.priority >= prev.priority ? candidate : prev
      merged[merged.length - 1] = {
        timestampMs: Math.max(prev.timestampMs, candidate.timestampMs),
        kind: preferred.kind,
        priority: Math.max(prev.priority, candidate.priority),
      }
    } else if (withinBurst && prev.kind === 'opening' && candidate.kind === 'activity_tick') {
      continue
    } else {
      merged.push(candidate)
      burstStartMs = candidate.timestampMs
    }
  }

  const lastMerged = merged.at(-1)
  if (lastMerged && lastMerged.kind !== 'final_result') {
    merged[merged.length - 1] = {
      ...lastMerged,
      kind: 'final_result',
      priority: KEYFRAME_PRIORITY.final_result,
    }
  }

  // Step 2: Select up to maxFrames retaining anchors and structural milestones first.
  let selected: TimelineCandidate[]
  if (merged.length <= maxFrames) {
    selected = merged
  } else if (maxFrames === 1) {
    const finalCandidate = merged.at(-1)
    selected = finalCandidate ? [finalCandidate] : []
  } else {
    const first = merged[0]
    const last = merged[merged.length - 1]
    const middle = merged.slice(1, -1)

    const milestones: Array<{ readonly idx: number; readonly item: TimelineCandidate }> = []
    const ticks: Array<{ readonly idx: number; readonly item: TimelineCandidate }> = []
    for (let i = 0; i < middle.length; i += 1) {
      const item = middle[i]
      if (!item) continue
      if (item.priority >= KEYFRAME_PRIORITY.major_message) {
        milestones.push({ idx: i, item })
      } else {
        ticks.push({ idx: i, item })
      }
    }

    const budget = maxFrames - 2
    const chosenIndices = new Set<number>()

    if (milestones.length <= budget) {
      for (const m of milestones) {
        chosenIndices.add(m.idx)
      }
      const remainingSlots = budget - milestones.length
      if (remainingSlots > 0 && ticks.length > 0) {
        if (ticks.length <= remainingSlots) {
          for (const t of ticks) {
            chosenIndices.add(t.idx)
          }
        } else {
          for (let slot = 0; slot < remainingSlots; slot += 1) {
            const pick = Math.floor(((slot + 0.5) * ticks.length) / remainingSlots)
            const picked = ticks[Math.min(ticks.length - 1, pick)]
            if (picked) {
              chosenIndices.add(picked.idx)
            }
          }
        }
      }
    } else {
      const byPriority = new Map<
        number,
        Array<{ readonly idx: number; readonly item: TimelineCandidate }>
      >()
      for (const m of milestones) {
        const list = byPriority.get(m.item.priority)
        if (list) list.push(m)
        else byPriority.set(m.item.priority, [m])
      }
      const tiers = Array.from(byPriority.keys()).toSorted((a, b) => b - a)
      for (const tier of tiers) {
        const group = byPriority.get(tier) ?? []
        const remaining = budget - chosenIndices.size
        if (remaining <= 0) break
        if (group.length <= remaining) {
          for (const entry of group) {
            chosenIndices.add(entry.idx)
          }
        } else {
          for (let slot = 0; slot < remaining; slot += 1) {
            const pick = Math.floor(((slot + 0.5) * group.length) / remaining)
            const picked = group[Math.min(group.length - 1, pick)]
            if (picked) {
              chosenIndices.add(picked.idx)
            }
          }
        }
      }
    }

    const middleSelected = Array.from(chosenIndices)
      .toSorted((a, b) => a - b)
      .map((idx) => middle[idx])
      .filter((item): item is TimelineCandidate => item !== undefined)

    selected = [
      ...(first ? [first] : []),
      ...middleSelected,
      ...(last && last !== first ? [last] : []),
    ]
  }

  // Step 3: Event-weighted duration allocation (multiples of 50ms, landing on targetTotalMs).
  const count = selected.length
  if (count === 1) {
    const only = selected[0]
    if (!only) return []
    return [
      {
        id: `01-${KEYFRAME_SLUG[only.kind]}`,
        timestampMs: only.timestampMs,
        kind: only.kind,
        durationMs: targetTotalMs,
      },
    ]
  }

  const rawWeights = selected.map((candidate, index) => {
    const base = KEYFRAME_BASE_HOLD_MS[candidate.kind]
    if (candidate.kind === 'activity_tick') {
      const prevTs =
        index > 0
          ? (selected[index - 1]?.timestampMs ?? candidate.timestampMs)
          : candidate.timestampMs
      const gapSec = Math.max(0, (candidate.timestampMs - prevTs) / 1000)
      return Math.min(400, 250 + Math.round(Math.log1p(gapSec) * 35))
    }
    return base
  })

  const canPinClosing = targetTotalMs >= 8_000 && count >= 3
  const minTotalMs = count * FRAME_STEP_MS
  const effectiveTargetMs = Math.max(minTotalMs, targetTotalMs)

  const durations: number[] = Array.from({ length: count }, () => FRAME_STEP_MS)

  if (canPinClosing) {
    const closingBudget = Math.min(
      CLOSING_HOLD_MS,
      Math.max(FRAME_STEP_MS, effectiveTargetMs - (count - 1) * FRAME_STEP_MS),
    )
    const closingMs = roundToStep(closingBudget)
    durations[count - 1] = closingMs

    const bodyTargetMs = Math.max((count - 1) * FRAME_STEP_MS, effectiveTargetMs - closingMs)
    const bodyWeightSum = rawWeights.slice(0, -1).reduce((sum, w) => sum + w, 0)
    for (let i = 0; i < count - 1; i += 1) {
      const weight = rawWeights[i] ?? 300
      const scaled =
        bodyWeightSum > 0 ? (weight / bodyWeightSum) * bodyTargetMs : bodyTargetMs / (count - 1)
      durations[i] = roundToStep(scaled)
    }
  } else {
    const totalWeight = rawWeights.reduce((sum, w) => sum + w, 0)
    for (let i = 0; i < count; i += 1) {
      const weight = rawWeights[i] ?? 300
      const scaled =
        totalWeight > 0 ? (weight / totalWeight) * effectiveTargetMs : effectiveTargetMs / count
      durations[i] = roundToStep(scaled)
    }
  }

  let diff = effectiveTargetMs - durations.reduce((sum, d) => sum + d, 0)
  let guard = 0
  while (diff !== 0 && guard < 10_000) {
    guard += 1
    if (diff > 0) {
      const idx = guard === 1 ? count - 1 : (guard - 2) % count
      durations[idx] = (durations[idx] ?? FRAME_STEP_MS) + FRAME_STEP_MS
      diff -= FRAME_STEP_MS
    } else {
      let bestIdx = -1
      let bestVal = FRAME_STEP_MS
      for (let i = 0; i < count; i += 1) {
        const val = durations[i] ?? FRAME_STEP_MS
        if (val > bestVal) {
          bestVal = val
          bestIdx = i
        }
      }
      if (bestIdx === -1) {
        break
      }
      durations[bestIdx] = bestVal - FRAME_STEP_MS
      diff += FRAME_STEP_MS
    }
  }

  const padWidth = String(count).length < 2 ? 2 : String(count).length
  return selected.map((candidate, index) => ({
    id: `${String(index + 1).padStart(padWidth, '0')}-${KEYFRAME_SLUG[candidate.kind]}`,
    timestampMs: candidate.timestampMs,
    kind: candidate.kind,
    durationMs: durations[index] ?? FRAME_STEP_MS,
  }))
}
