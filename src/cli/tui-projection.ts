import { existsSync, readFileSync } from 'node:fs'
import { isUnfencedHtmlErrorPayload, summarizeErrorMessage } from '@/adapters/error-summary'
import {
  normalizeToolCallStreamPayload,
  normalizeToolResultStreamPayload,
} from '@/adapters/tool-summary'
import { formatScoreDelta, resolveRunVerifyMode } from '@/cli/headless-bridge'
import {
  DEFAULT_CHANNEL_NAMES,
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
  type AgentNodeView,
  type ChannelMessageView,
  type CompletionSummaryView,
  type ExposureState,
  type RepoDiffStatsView,
  type ScorePointView,
  type StreamEntryView,
} from '@/tui/index'
import { REPORT_FILENAME, WINNER_PATCH_FILENAME } from '@/workspace/index'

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

export function buildScoreTrajectoryFromStore(
  run: RunRecord,
  proposals: readonly ProposalRecord[],
): ScorePointView[] {
  if (run.verifyMode !== 'numeric') {
    return []
  }
  const direction = run.verifyDirection ?? 'max'
  const verified = proposals
    .filter((proposal) => proposal.verifierExitCode === 0 && proposal.verifierScore !== null)
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))

  const points: ScorePointView[] = []
  let bestScore: number | null = null
  let index = 0
  for (const proposal of verified) {
    const score = proposal.verifierScore
    if (score === null) {
      continue
    }
    const improved =
      bestScore === null || (direction === 'min' ? score < bestScore : score > bestScore)
    if (!improved) {
      continue
    }
    const deltaLabel =
      bestScore === null ? String(score) : formatScoreDelta(score, bestScore, direction)
    bestScore = score
    points.push({
      label: `w${String(index)}`,
      score,
      deltaLabel,
      agentId: proposal.agentId,
    })
    index += 1
  }
  return points
}

export function collectBestScoreByAgent(
  proposals: readonly ProposalRecord[],
  direction: 'max' | 'min',
): Map<string, number> {
  const bestScoreByAgent = new Map<string, number>()
  for (const proposal of proposals) {
    if (proposal.verifierExitCode !== 0 || proposal.verifierScore === null) {
      continue
    }
    const existing = bestScoreByAgent.get(proposal.agentId)
    if (
      existing === undefined ||
      (direction === 'min' ? proposal.verifierScore < existing : proposal.verifierScore > existing)
    ) {
      bestScoreByAgent.set(proposal.agentId, proposal.verifierScore)
    }
  }
  return bestScoreByAgent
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

  const mapMessage = (
    channel: ChannelRecord,
    msg: MessageRecord,
    index: number,
  ): ChannelMessageView => {
    const sender = msg.senderAgentId !== null ? params.workerById.get(msg.senderAgentId) : undefined
    const isFinding = channel.kind === 'findings'
    const isDeadEnd = channel.kind === 'dead_ends'
    const metaKind = typeof msg.metadata?.['kind'] === 'string' ? msg.metadata['kind'] : null
    const badge = isFinding
      ? `FINDING #f${String(index + 1)}`
      : isDeadEnd
        ? 'CONFLICT ╳╳'
        : metaKind === 'human_follow_up'
          ? 'FOLLOW-UP'
          : metaKind === 'proposal_submitted'
            ? 'PROPOSAL'
            : metaKind === 'critic_rejected'
              ? 'CRITIC REJECTED'
              : metaKind === 'critic_approved'
                ? 'CRITIC APPROVED'
                : metaKind === 'critic_error'
                  ? 'CRITIC ERROR'
                  : channel.kind === 'global'
                    ? 'GLOBAL'
                    : channel.name.toUpperCase()
    return {
      id: msg.id,
      channelKind: channel.kind,
      channelId: channel.id,
      agentId: msg.senderAgentId,
      senderLabel: msg.senderLabel,
      ...(sender !== undefined ? { harness: sender.harness } : {}),
      badge,
      highlighted:
        isFinding && params.leadingAgentId !== null && msg.senderAgentId === params.leadingAgentId,
      isConflict: isDeadEnd,
      body: msg.body,
      createdAt: msg.createdAt,
      ageLabel: `${formatRelativeAge(msg.createdAt, params.nowMs)} ago`,
    }
  }

  for (const channel of params.channels) {
    const rawMessages = params.store.listChannelMessages(params.runId, channel.id)
    if (channel.kind === 'findings' || channel.name === DEFAULT_CHANNEL_NAMES.findings) {
      rawMessages.forEach((msg, idx) => findings.push(mapMessage(channel, msg, idx)))
    } else if (channel.kind === 'dead_ends' || channel.name === DEFAULT_CHANNEL_NAMES.deadEnds) {
      rawMessages.forEach((msg, idx) => deadEnds.push(mapMessage(channel, msg, idx)))
    } else {
      rawMessages.forEach((msg, idx) => channelMessages.push(mapMessage(channel, msg, idx)))
    }
  }

  channelMessages.sort((a, b) => a.id - b.id)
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

function buildInspectCompletionSummary(params: {
  readonly store: SprawlStore
  readonly runDir: RunDirectory
  readonly run: RunRecord
  readonly winnerProposal: ProposalRecord | null
  readonly workerById: ReadonlyMap<string, AgentRecord>
}): CompletionSummaryView | null {
  const { store, runDir, run, winnerProposal, workerById } = params
  if (!isTerminalRunStatus(run.status) && winnerProposal === null) {
    return null
  }

  const finishedEvents = store.listEvents(run.id, { kind: 'run_finished' })
  const lastFinished = finishedEvents[finishedEvents.length - 1]
  const stopReason =
    typeof lastFinished?.payload['stopReason'] === 'string'
      ? lastFinished.payload['stopReason']
      : undefined
  const persistedReportPath =
    typeof lastFinished?.payload['reportPath'] === 'string'
      ? lastFinished.payload['reportPath']
      : undefined
  const persistedPromotionTarget =
    typeof lastFinished?.payload['promotionTarget'] === 'string'
      ? lastFinished.payload['promotionTarget']
      : undefined
  const persistedDiffStats = parsePersistedDiffStats(lastFinished?.payload['diffStats'])

  const candidateReportPath = runDir.resultFilePath(REPORT_FILENAME)
  const reportPath =
    persistedReportPath ?? (existsSync(candidateReportPath) ? candidateReportPath : undefined)

  const patchPath = runDir.resultFilePath(WINNER_PATCH_FILENAME)
  const inferredPromotionTarget =
    persistedPromotionTarget ??
    (existsSync(patchPath)
      ? `patch ${patchPath}`
      : run.mode === 'repo' && run.workspaceMode === 'worktree' && winnerProposal !== null
        ? `branch sprawl/${run.id}`
        : undefined)

  const winnerAgent =
    winnerProposal !== null
      ? (workerById.get(winnerProposal.agentId) ?? store.getAgent(winnerProposal.agentId))
      : null

  const outcome: CompletionSummaryView['outcome'] =
    run.status === 'completed'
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
          ...(winnerProposal.criticVerdict !== null
            ? { criticVerdict: winnerProposal.criticVerdict }
            : {}),
          ...(winnerProposal.criticFeedback !== null
            ? { criticFeedback: winnerProposal.criticFeedback }
            : {}),
          ...(winnerProposal.verifierScore !== null
            ? { verifierScore: winnerProposal.verifierScore }
            : {}),
          ...(winnerProposal.artifacts.length > 0 ? { artifacts: winnerProposal.artifacts } : {}),
        }
      : {}),
    ...(run.verifyDirection !== null ? { verifierDirection: run.verifyDirection } : {}),
    ...(persistedDiffStats !== undefined ? { diffStats: persistedDiffStats } : {}),
    ...(inferredPromotionTarget !== undefined ? { promotionTarget: inferredPromotionTarget } : {}),
    ...(reportPath !== undefined ? { reportPath } : {}),
    resumeCommand: `sprawl resume ${run.id}`,
    ...(stopReason !== undefined ? { message: stopReason } : {}),
  }
}

export function buildReadOnlyInspectState(
  store: SprawlStore,
  runDir: RunDirectory,
  run: RunRecord,
  nowMs: number = Date.now(),
): ExposureState {
  const workers = store.listAgents(run.id, { role: 'worker' })
  const proposals = store.listProposals(run.id)
  const channels = store.getChannelsByRun(run.id)
  const channelNameById = new Map<string, string>(
    channels.map((channel) => [channel.id, channel.name]),
  )
  const workerById = new Map<string, AgentRecord>(workers.map((agent) => [agent.id, agent]))
  const direction = run.verifyDirection ?? 'max'
  const scoreTrajectory = buildScoreTrajectoryFromStore(run, proposals)

  const winnerProposal =
    run.winnerProposalId !== null ? store.getProposal(run.winnerProposalId) : null
  const leadingAgentId =
    winnerProposal?.agentId ?? scoreTrajectory[scoreTrajectory.length - 1]?.agentId ?? null

  const bestScoreByAgent = collectBestScoreByAgent(proposals, direction)

  let currentDepth = 0
  const agents: AgentNodeView[] = workers.map((agent) => {
    if (agent.depth > currentDepth) {
      currentDepth = agent.depth
    }
    const score = bestScoreByAgent.get(agent.id)
    const scopedChannelName =
      agent.scopedChannelId !== null ? channelNameById.get(agent.scopedChannelId) : undefined
    return {
      id: agent.id,
      parentId: agent.parentId,
      depth: agent.depth,
      hypothesis: agent.hypothesis,
      angle: agent.angle,
      harness: agent.harness,
      profileName: agent.profileName,
      status: agent.status,
      isLeading: leadingAgentId === agent.id,
      ...(score !== undefined ? { score, deltaLabel: String(score) } : {}),
      ageLabel: formatRelativeAge(agent.lastActivityAt, nowMs),
      ...(agent.scopedChannelId !== null ? { scopedChannelId: agent.scopedChannelId } : {}),
      ...(scopedChannelName !== undefined ? { scopedChannelName } : {}),
    }
  })

  const { channelMessages, findings, deadEnds } = projectStoreChannels({
    store,
    runId: run.id,
    channels,
    workerById,
    leadingAgentId,
    nowMs,
  })

  const elapsedMs = Math.max(0, Date.parse(run.updatedAt) - Date.parse(run.createdAt))
  const latestPoint = scoreTrajectory[scoreTrajectory.length - 1]
  const completion = buildInspectCompletionSummary({
    store,
    runDir,
    run,
    winnerProposal,
    workerById,
  })

  return {
    runId: run.id,
    mode: run.mode,
    status: run.status,
    verifyMode: resolveRunVerifyMode(run),
    branchFactor: run.branchFactor,
    activeSlots: 0,
    maxConcurrent: run.maxConcurrent,
    totalNodes: workers.length,
    maxAgents: run.maxAgents,
    currentDepth,
    maxDepth: run.maxDepth,
    ...(latestPoint?.deltaLabel !== undefined ? { stopDelta: latestPoint.deltaLabel } : {}),
    elapsedLabel: formatElapsedLabel(Number.isNaN(elapsedMs) ? 0 : elapsedMs),
    agents,
    channelMessages,
    findings,
    deadEnds,
    streamEntries: readAgentStreamEntries(runDir, workers),
    ...(scoreTrajectory.length > 0 ? { scoreTrajectory } : {}),
    ...(completion !== null ? { completion } : {}),
    readOnly: true,
  }
}
