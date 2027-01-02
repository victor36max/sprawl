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
const CLOSING_HOLD_MS = 3_000
const ACTIVE_GAP_MS = 15_000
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
        add(ts, 'deliverable')
        break
      case 'solution_proposed':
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
    if (channel?.kind === 'findings') {
      const sender = msg.senderAgentId !== null ? agentById.get(msg.senderAgentId) : undefined
      const isFalsifier =
        sender?.specialization === 'falsifier' ||
        extractFalsificationVerdict(msg.body, msg.metadata) !== undefined
      add(ts, isFalsifier ? 'falsifier' : 'major_message')
      continue
    }
    add(ts, metaKind === 'lead_reply' ? 'major_message' : 'activity_tick')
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
  // Only deliverable_ready events open Result. A proposal and its Chat message
  // can precede the same checkpoint by milliseconds.
  for (const proposal of data.proposals) {
    add(parseTimestampMs(proposal.createdAt, runStartMs), 'activity_tick')
  }
  for (const log of data.agentLogs.values()) {
    for (const samples of [log.usageSamples, log.statusSamples, log.streamSamples]) {
      for (const sample of samples) add(sample.timestampMs, 'activity_tick')
    }
  }
  add(runEndMs, 'final_result')
  return candidates
}

export interface FastForwardOptions {
  readonly runStartMs: number
  readonly runEndMs: number
  readonly durationSeconds: number
  readonly maxFrames: number
}

// Preserve the pace of active work. Long silences consume progressively less
// screen time, with an upper bound even when a Run is left overnight.
function compressGap(ms: number): number {
  if (ms <= ACTIVE_GAP_MS) return ms
  return Math.min(80_000, ACTIVE_GAP_MS * (1 + Math.log(ms / ACTIVE_GAP_MS)))
}

export function buildFastForwardKeyframes(
  candidates: readonly TimelineCandidate[],
  options: FastForwardOptions,
): readonly PacedKeyframe[] {
  const { runStartMs: start, runEndMs: end, maxFrames, durationSeconds } = options
  const steps = Math.max(1, Math.round((durationSeconds * 1000) / FRAME_STEP_MS))
  const closingSteps =
    steps * FRAME_STEP_MS >= 8_000 && maxFrames >= 3 ? CLOSING_HOLD_MS / FRAME_STEP_MS : 0
  const bodySteps = steps - closingSteps
  const bodyCount = Math.min(bodySteps, maxFrames - (closingSteps ? 1 : 0))
  const count = bodyCount + (closingSteps ? 1 : 0)
  if (count === 1 || end <= start) {
    return [
      {
        id: '01-result',
        timestampMs: end,
        kind: 'final_result',
        durationMs: steps * FRAME_STEP_MS,
      },
    ]
  }

  // Map recorded time onto a continuous playback clock. Use one interval per
  // distinct timestamp, regardless of how many records describe that moment.
  const milestones = new Map<number, TimelineCandidate>()
  for (const candidate of candidates) {
    const time = Math.max(start, Math.min(end, candidate.timestampMs))
    const previous = milestones.get(time)
    if (!previous || candidate.priority > previous.priority) milestones.set(time, candidate)
  }
  const times = [...new Set([start, ...milestones.keys(), end])].toSorted((a, b) => a - b)
  const gaps = times.slice(1).map((time, i) => compressGap(time - times[i]!))
  const checkpoints = times.filter((time) => milestones.get(time)?.kind === 'deliverable').length
  // Give brief checkpoints a chance to appear even if a follow-up was immediate.
  // Limit the extra time to a quarter of the playback body across all checkpoints.
  const bodyMs = bodySteps * FRAME_STEP_MS
  const flashMs = Math.min(250, bodyMs / (4 * Math.max(1, checkpoints)))
  const flash =
    (gaps.reduce((sum, gap) => sum + gap, 0) * flashMs) / (bodyMs - checkpoints * flashMs)
  const clock = [0]
  for (const [i, gap] of gaps.entries()) {
    const isCheckpoint = milestones.get(times[i]!)?.kind === 'deliverable'
    clock.push(clock[i]! + (isCheckpoint ? Math.max(flash, gap) : gap))
  }

  // Walk forward once. The timestamp drives the full projection, while the
  // highest-priority event crossed since the last frame only names the frame.
  const frames: PacedKeyframe[] = []
  const digits = Math.max(2, String(count).length)
  let interval = 0
  for (let i = 0; i < count; i++) {
    const target = clock.at(-1)! * (i / (count - 1))
    let label: TimelineCandidate | undefined
    while (interval + 1 < gaps.length && clock[interval + 1]! <= target) {
      interval++
      const event = milestones.get(times[interval]!)
      if (event && (!label || event.priority >= label.priority)) label = event
    }
    const fraction = (target - clock[interval]!) / (clock[interval + 1]! - clock[interval]!)
    const time = times[interval]! + fraction * (times[interval + 1]! - times[interval]!)
    const final = i === count - 1
    const kind = final ? 'final_result' : i === 0 ? 'opening' : (label?.kind ?? 'activity_tick')
    // Round cumulative boundaries so capped frame counts retain the exact length.
    const nextStep = final ? steps : Math.round(((i + 1) * bodySteps) / bodyCount)
    frames.push({
      id: `${String(i + 1).padStart(digits, '0')}-${KEYFRAME_SLUG[kind]}`,
      timestampMs: final ? end : Math.floor(time),
      kind,
      durationMs: (nextStep - Math.round((i * bodySteps) / bodyCount)) * FRAME_STEP_MS,
    })
  }
  return frames
}
