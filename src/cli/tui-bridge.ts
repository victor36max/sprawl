import type { Terminal } from '@earendil-works/pi-tui'
import { isRecord } from '@/adapters/driver'
import {
  formatPromotionTarget,
  formatScoreDelta,
  resolveRunVerifyMode,
} from '@/cli/headless-bridge'
import type {
  HumanGateState,
  OrchestratorEvent,
  OrchestratorRunResult,
  SwarmOrchestrator,
} from '@/orchestrator/index'
import {
  DEFAULT_CHANNEL_NAMES,
  type AgentRecord,
  type ChannelRecord,
  type MessageRecord,
  type ProposalRecord,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import {
  ExposureRecordTui,
  type AgentNodeView,
  type ChannelMessageView,
  type CompletionSummaryView,
  type ExposureState,
  type ExposureThemeOptions,
  type HumanGateProposalView,
  type PromotionMode,
  type ScorePointView,
  type StreamEntryView,
  type UrgencyBannerView,
} from '@/tui/index'
import type { RepoPromotionStrategy } from '@/workspace/index'

const MAX_STREAM_ENTRIES = 500
const DEFAULT_TICK_INTERVAL_MS = 1_000

export interface TuiBridgeOptions {
  readonly store: SprawlStore
  readonly orchestrator: Pick<
    SwarmOrchestrator,
    | 'onEvent'
    | 'getRunId'
    | 'getSnapshot'
    | 'getPendingHumanGate'
    | 'steer'
    | 'pruneBranch'
    | 'expandAgent'
    | 'acceptHumanGate'
    | 'steerHumanGate'
    | 'expandHumanGate'
    | 'acceptCurrentBest'
    | 'pause'
    | 'cancel'
  >
  readonly initialRunId: string
  readonly terminal?: Terminal
  readonly themeOptions?: ExposureThemeOptions
  readonly writeOutput?: (text: string) => void
  readonly logDirectory?: string
  readonly nowMs?: () => number
  readonly tickIntervalMs?: number
  readonly onActionError?: (action: string, error: unknown) => void
}

interface StalledAgentInfo {
  readonly reason: string
  readonly spawnCount: number
}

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

function formatClockTime(isoTimestamp: string): string {
  const match = /T(\d{2}:\d{2}:\d{2})/.exec(isoTimestamp)
  return match?.[1] ?? isoTimestamp.slice(0, 8)
}

function mapPromotionModeToStrategy(mode: PromotionMode): RepoPromotionStrategy {
  return mode === 'patch' ? 'patch' : 'branch'
}

function readChannelMessagesRaw(
  store: SprawlStore,
  runId: string,
  channelId: string,
): MessageRecord[] {
  const rows = store.db
    .prepare('SELECT * FROM messages WHERE run_id = ? AND channel_id = ? ORDER BY id ASC')
    .all(runId, channelId)

  const messages: MessageRecord[] = []
  for (const row of rows) {
    let metadata: Readonly<Record<string, unknown>> | null = null
    if (typeof row['metadata_json'] === 'string' && row['metadata_json'].length > 0) {
      try {
        const parsed: unknown = JSON.parse(row['metadata_json'])
        if (isRecord(parsed)) {
          metadata = parsed
        }
      } catch {
        metadata = null
      }
    }
    messages.push({
      id: Number(row['id']),
      runId: String(row['run_id']),
      channelId: String(row['channel_id']),
      senderAgentId: row['sender_agent_id'] === null ? null : String(row['sender_agent_id']),
      senderLabel: String(row['sender_label']),
      body: String(row['body']),
      metadata,
      createdAt: String(row['created_at']),
    })
  }
  return messages
}

function buildScoreTrajectoryFromStore(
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

function mapHumanGateView(
  gate: HumanGateState | null,
  stopDelta: string | undefined,
): HumanGateProposalView | null {
  if (gate === null) {
    return null
  }
  return {
    proposalId: gate.proposal.id,
    agentId: gate.agent.id,
    harness: gate.agent.harness,
    summary: gate.proposal.summary,
    ...(stopDelta !== undefined ? { deltaLabel: stopDelta } : {}),
    criticVerdict: gate.proposal.criticVerdict ?? 'approved',
    criticNotes:
      gate.proposal.criticFeedback ??
      gate.criticResult?.feedback ??
      'Approved by Adversarial Critic.',
    ...(gate.diffStats !== null
      ? {
          diffStats: {
            filesChanged: gate.diffStats.filesChanged,
            insertions: gate.diffStats.insertions,
            deletions: gate.diffStats.deletions,
            files: gate.diffStats.changedFiles,
          },
        }
      : {}),
    ...(gate.proposal.artifacts.length > 0 ? { artifacts: gate.proposal.artifacts } : {}),
    ...(gate.keyFindings.length > 0
      ? { keyFindings: gate.keyFindings.map((msg) => `${msg.senderLabel}: ${msg.body}`) }
      : {}),
  }
}

export class TuiOrchestratorBridge {
  readonly app: ExposureRecordTui
  private readonly store: SprawlStore
  private readonly orchestrator: TuiBridgeOptions['orchestrator']
  private readonly nowMs: () => number
  private readonly tickIntervalMs: number
  private readonly onActionError: ((action: string, error: unknown) => void) | undefined

  private runId: string
  private readonly startedAtMs: number
  private readonly streamEntries: StreamEntryView[] = []
  private readonly stalledAgents = new Map<string, StalledAgentInfo>()
  private readonly agentErrors = new Map<string, string>()
  private scoreTrajectory: ScorePointView[] = []
  private completion: CompletionSummaryView | null = null
  private capsReached = false
  private streamSeq = 0
  private quitReason: 'user_quit' | 'sigint' | null = null
  private detachOrchestrator: (() => void) | null = null
  private tickTimer: ReturnType<typeof setInterval> | null = null

  constructor(options: TuiBridgeOptions) {
    this.store = options.store
    this.orchestrator = options.orchestrator
    this.runId = options.initialRunId
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS
    this.onActionError = options.onActionError
    this.startedAtMs = this.nowMs()

    const initialState = this.buildState()
    this.app = new ExposureRecordTui({
      state: initialState,
      ...(options.terminal !== undefined ? { terminal: options.terminal } : {}),
      ...(options.themeOptions !== undefined ? { themeOptions: options.themeOptions } : {}),
      ...(options.writeOutput !== undefined ? { writeOutput: options.writeOutput } : {}),
      ...(options.logDirectory !== undefined ? { logDirectory: options.logDirectory } : {}),
      actions: {
        onSteer: async (target, message) => {
          try {
            await this.orchestrator.steer(target, message)
            this.sync()
          } catch (error) {
            this.reportActionError('steer', error)
          }
        },
        onPrune: async (agentId) => {
          try {
            await this.orchestrator.pruneBranch(agentId, 'Pruned by user from Exposure Record TUI')
            this.sync()
          } catch (error) {
            this.reportActionError('prune', error)
          }
        },
        onExpand: async (agentId) => {
          try {
            await this.orchestrator.expandAgent(agentId)
            this.sync()
          } catch (error) {
            this.reportActionError('expand', error)
          }
        },
        onAcceptGate: async (proposalId, promotionMode) => {
          try {
            await this.orchestrator.acceptHumanGate(proposalId, {
              strategy: mapPromotionModeToStrategy(promotionMode),
            })
            this.sync()
          } catch (error) {
            this.reportActionError('acceptGate', error)
          }
        },
        onSteerGate: async (proposalId, feedback) => {
          try {
            await this.orchestrator.steerHumanGate(proposalId, feedback)
            this.sync()
          } catch (error) {
            this.reportActionError('steerGate', error)
          }
        },
        onExpandGate: async (proposalId) => {
          try {
            await this.orchestrator.expandHumanGate(proposalId)
            this.sync()
          } catch (error) {
            this.reportActionError('expandGate', error)
          }
        },
        onAcceptBest: async () => {
          try {
            await this.orchestrator.acceptCurrentBest()
            this.sync()
          } catch (error) {
            this.reportActionError('acceptBest', error)
          }
        },
        onPauseOrQuit: async (reason) => {
          this.quitReason = reason
          try {
            if (reason === 'user_quit') {
              await this.orchestrator.pause('Paused by user from Exposure Record TUI')
            } else {
              await this.orchestrator.cancel('Interrupted by SIGINT')
            }
          } catch (error) {
            this.reportActionError('pauseOrQuit', error)
          }
        },
      },
    })
  }

  getQuitReason(): 'user_quit' | 'sigint' | null {
    return this.quitReason
  }

  start(): () => void {
    this.detach()
    this.detachOrchestrator = this.orchestrator.onEvent((event) => {
      this.handleEvent(event)
    })
    this.app.start()

    if (this.tickIntervalMs > 0) {
      this.tickTimer = setInterval(() => {
        if (this.store.isOpen) {
          this.sync()
        }
      }, this.tickIntervalMs)
      this.tickTimer.unref()
    }

    return () => {
      this.detach()
    }
  }

  detach(): void {
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer)
      this.tickTimer = null
    }
    this.detachOrchestrator?.()
    this.detachOrchestrator = null
  }

  handleEvent(event: OrchestratorEvent): void {
    this.runId = event.runId

    switch (event.type) {
      case 'run_started':
        if (this.store.isOpen) {
          this.scoreTrajectory = buildScoreTrajectoryFromStore(
            event.run,
            this.store.listProposals(event.runId),
          )
        }
        break

      case 'agent_output':
        this.pushStreamEntry({
          agentId: event.agentId,
          timestamp: formatClockTime(event.timestamp),
          kind:
            event.kind === 'text'
              ? 'output'
              : event.kind === 'tool_call' || event.kind === 'tool_result'
                ? 'tool'
                : event.kind,
          text: event.text,
        })
        if (event.kind === 'error') {
          this.agentErrors.set(event.agentId, event.text)
        }
        break

      case 'agent_status_changed':
        if (event.agent.status === 'running' || event.agent.status === 'completed') {
          this.stalledAgents.delete(event.agent.id)
        }
        break

      case 'children_spawned':
        this.stalledAgents.delete(event.parentId)
        break

      case 'watchdog_stall_detected':
        this.stalledAgents.set(event.agentId, {
          reason: event.reason,
          spawnCount:
            event.action === 'auto_expand'
              ? (this.store.getRun(event.runId)?.branchFactor ?? 3)
              : 0,
        })
        break

      case 'score_improved': {
        const deltaLabel = formatScoreDelta(event.score, event.previousBestScore, event.direction)
        this.scoreTrajectory = [
          ...this.scoreTrajectory,
          {
            label: `w${String(this.scoreTrajectory.length)}`,
            score: event.score,
            deltaLabel,
            agentId: event.proposal.agentId,
          },
        ]
        this.stalledAgents.delete(event.proposal.agentId)
        break
      }

      case 'cap_reached':
        this.capsReached = true
        break

      default:
        break
    }

    this.sync()
  }

  finish(result: OrchestratorRunResult, printSummary = true): string {
    this.detach()
    const promotionTarget = formatPromotionTarget(result.promotion)
    const outcome: CompletionSummaryView['outcome'] =
      result.outcome === 'solved' ||
      result.outcome === 'accepted' ||
      result.outcome === 'best_of_sprawl'
        ? 'completed'
        : result.outcome === 'paused'
          ? 'paused'
          : result.outcome === 'cancelled'
            ? 'cancelled'
            : 'failed'

    this.completion = {
      outcome,
      ...(result.winnerAgent !== null ? { winnerAgentId: result.winnerAgent.id } : {}),
      ...(result.winnerProposal !== null ? { winnerSummary: result.winnerProposal.summary } : {}),
      ...(promotionTarget !== undefined ? { promotionTarget } : {}),
      ...(result.reportPath !== null ? { reportPath: result.reportPath } : {}),
      resumeCommand: `sprawl resume ${result.run.id}`,
      message: result.stopReason,
    }
    this.sync()
    return this.app.stop(printSummary)
  }

  stop(printSummary = true): string {
    this.detach()
    return this.app.stop(printSummary)
  }

  sync(): void {
    const nextState = this.buildState()
    this.app.updateState(nextState)
  }

  buildState(): ExposureState {
    const now = this.nowMs()
    const run = this.store.isOpen ? this.store.getRun(this.runId) : null

    if (run === null) {
      return {
        runId: this.runId,
        mode: 'non-repo',
        status: 'booting',
        verifyMode: 'open-ended',
        branchFactor: 3,
        activeSlots: 0,
        maxConcurrent: 6,
        totalNodes: 0,
        maxAgents: 20,
        currentDepth: 0,
        maxDepth: 3,
        elapsedLabel: formatElapsedLabel(now - this.startedAtMs),
        agents: [],
        channelMessages: [],
        findings: [],
        deadEnds: [],
        streamEntries: [...this.streamEntries],
        completion: this.completion,
      }
    }

    let activeSlots = 0
    let pendingGateState: HumanGateState | null = null
    let elapsedMs = now - Date.parse(run.createdAt)
    if (Number.isNaN(elapsedMs) || elapsedMs < 0) {
      elapsedMs = now - this.startedAtMs
    }

    try {
      const snapshot = this.orchestrator.getSnapshot()
      activeSlots = snapshot.activeSlots
      pendingGateState = snapshot.pendingHumanGate
      elapsedMs = snapshot.elapsedMs
    } catch {
      // Orchestrator may not have initialized its snapshot yet during booting.
      pendingGateState = this.orchestrator.getPendingHumanGate()
    }

    const workers = this.store.listAgents(run.id, { role: 'worker' })
    const proposals = this.store.listProposals(run.id)
    const channels = this.store.getChannelsByRun(run.id)
    const workerById = new Map<string, AgentRecord>(workers.map((agent) => [agent.id, agent]))

    const bestScoreByAgent = new Map<string, number>()
    const direction = run.verifyDirection ?? 'max'
    for (const proposal of proposals) {
      if (proposal.verifierExitCode !== 0 || proposal.verifierScore === null) {
        continue
      }
      const existing = bestScoreByAgent.get(proposal.agentId)
      if (
        existing === undefined ||
        (direction === 'min'
          ? proposal.verifierScore < existing
          : proposal.verifierScore > existing)
      ) {
        bestScoreByAgent.set(proposal.agentId, proposal.verifierScore)
      }
    }

    const winnerProposal =
      run.winnerProposalId !== null ? this.store.getProposal(run.winnerProposalId) : null
    const leadingAgentId =
      winnerProposal?.agentId ??
      pendingGateState?.agent.id ??
      this.scoreTrajectory[this.scoreTrajectory.length - 1]?.agentId ??
      null

    const baselineScore = this.scoreTrajectory[0]?.score ?? null
    const latestPoint = this.scoreTrajectory[this.scoreTrajectory.length - 1]
    const stopDelta =
      latestPoint !== undefined
        ? this.scoreTrajectory.length > 1 && baselineScore !== null
          ? formatScoreDelta(latestPoint.score, baselineScore, direction)
          : (latestPoint.deltaLabel ?? String(latestPoint.score))
        : undefined

    let currentDepth = 0
    const agentViews: AgentNodeView[] = workers.map((agent) => {
      if (agent.depth > currentDepth) {
        currentDepth = agent.depth
      }
      const stallInfo = this.stalledAgents.get(agent.id)
      const score = bestScoreByAgent.get(agent.id)
      const deltaLabel =
        score !== undefined
          ? baselineScore !== null && score !== baselineScore
            ? formatScoreDelta(score, baselineScore, direction)
            : String(score)
          : undefined
      const errorReason = this.agentErrors.get(agent.id)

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
        ...(stallInfo !== undefined ? { isStalled: true } : {}),
        ...(stallInfo !== undefined && stallInfo.spawnCount > 0
          ? { stallSpawnCount: stallInfo.spawnCount }
          : {}),
        ...(score !== undefined ? { score } : {}),
        ...(deltaLabel !== undefined ? { deltaLabel } : {}),
        ageLabel: formatRelativeAge(agent.lastActivityAt, now),
        ...(errorReason !== undefined ? { errorReason } : {}),
        ...(agent.scopedChannelId !== null ? { scopedChannelId: agent.scopedChannelId } : {}),
      }
    })

    const channelMessages: ChannelMessageView[] = []
    const findings: ChannelMessageView[] = []
    const deadEnds: ChannelMessageView[] = []

    const mapMessage = (
      channel: ChannelRecord,
      msg: MessageRecord,
      index: number,
    ): ChannelMessageView => {
      const sender = msg.senderAgentId !== null ? workerById.get(msg.senderAgentId) : undefined
      const isFinding = channel.kind === 'findings'
      const isDeadEnd = channel.kind === 'dead_ends'
      const badge = isFinding
        ? `FINDING #f${String(index + 1)}`
        : isDeadEnd
          ? 'CONFLICT ╳╳'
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
        highlighted: isFinding && leadingAgentId !== null && msg.senderAgentId === leadingAgentId,
        isConflict: isDeadEnd,
        body: msg.body,
        createdAt: msg.createdAt,
        ageLabel: `${formatRelativeAge(msg.createdAt, now)} ago`,
      }
    }

    for (const channel of channels) {
      const rawMessages = readChannelMessagesRaw(this.store, run.id, channel.id)
      if (channel.kind === 'findings' || channel.name === DEFAULT_CHANNEL_NAMES.findings) {
        rawMessages.forEach((msg, idx) => findings.push(mapMessage(channel, msg, idx)))
      } else if (channel.kind === 'dead_ends' || channel.name === DEFAULT_CHANNEL_NAMES.deadEnds) {
        rawMessages.forEach((msg, idx) => deadEnds.push(mapMessage(channel, msg, idx)))
      } else {
        rawMessages.forEach((msg, idx) => channelMessages.push(mapMessage(channel, msg, idx)))
      }
    }

    channelMessages.sort((a, b) => a.id - b.id)

    const pendingGate = mapHumanGateView(pendingGateState, stopDelta)
    let urgency: UrgencyBannerView | null = null
    if (pendingGate !== null) {
      urgency = {
        kind: 'human_gate',
        agentId: pendingGate.agentId,
        summary: pendingGate.summary,
        actionsHint: '[a] Accept · [s] Steer · [e] Expand',
      }
    } else {
      const firstStalled = this.stalledAgents.entries().next().value
      if (firstStalled !== undefined) {
        const [stalledAgentId, stallInfo] = firstStalled
        urgency = {
          kind: 'critical_stall',
          agentId: stalledAgentId,
          summary:
            stallInfo.spawnCount > 0
              ? `Stall (${stallInfo.reason}) → spawning N=${String(stallInfo.spawnCount)}`
              : `Branch stalled (${stallInfo.reason})`,
        }
      }
    }

    const totalWorkers = workers.length
    const status = totalWorkers === 0 && run.status === 'running' ? 'booting' : run.status

    return {
      runId: run.id,
      mode: run.mode,
      status,
      verifyMode: resolveRunVerifyMode(run),
      branchFactor: run.branchFactor,
      activeSlots,
      maxConcurrent: run.maxConcurrent,
      totalNodes: totalWorkers,
      maxAgents: run.maxAgents,
      currentDepth,
      maxDepth: run.maxDepth,
      ...(stopDelta !== undefined ? { stopDelta } : {}),
      elapsedLabel: formatElapsedLabel(elapsedMs),
      capsReached:
        this.capsReached || totalWorkers >= run.maxAgents || currentDepth >= run.maxDepth,
      agents: agentViews,
      channelMessages,
      findings,
      deadEnds,
      streamEntries: [...this.streamEntries],
      ...(this.scoreTrajectory.length > 0 ? { scoreTrajectory: [...this.scoreTrajectory] } : {}),
      urgency,
      pendingGate,
      completion: this.completion,
    }
  }

  private pushStreamEntry(entry: Omit<StreamEntryView, 'id'>): void {
    this.streamSeq += 1
    this.streamEntries.push({
      id: `st-${String(this.streamSeq)}`,
      ...entry,
    })
    if (this.streamEntries.length > MAX_STREAM_ENTRIES) {
      this.streamEntries.splice(0, this.streamEntries.length - MAX_STREAM_ENTRIES)
    }
  }

  private reportActionError(action: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    const selectedId = this.app.getSelectedAgentId() ?? 'system'
    this.pushStreamEntry({
      agentId: selectedId,
      timestamp: formatClockTime(new Date(this.nowMs()).toISOString()),
      kind: 'error',
      text: `Action ${action} failed: ${message}`,
    })
    this.onActionError?.(action, error)
    this.sync()
  }
}
