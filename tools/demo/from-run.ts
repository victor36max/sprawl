import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { buildReadOnlyInspectState, formatElapsedLabel } from '@/cli/tui-projection'
import {
  locateRunDirectory,
  RunDirectory,
  SprawlStore,
  STATE_DB_FILENAME,
  TERMINAL_AGENT_STATUSES,
  type MessageRecord,
  type RunStatus,
} from '@/store/index'
import {
  buildTreeRows,
  formatCompactTokenCount,
  formatCompactUsageTelemetry,
  hasResultTab,
  isTerminalRunStatus,
  type AgentLiveActivityView,
  type ExposureState,
  type InspectorTab,
  type StreamEntryView,
} from '@/tui/index'
import { REPORT_FILENAME, WINNER_PATCH_FILENAME } from '@/workspace/index'
import {
  createPathSanitizer,
  DEFAULT_REPLAY_DURATION_SECONDS,
  DEFAULT_REPLAY_MAX_FRAMES,
  DEFAULT_REPLAY_THEME,
  isReplayTabOption,
  isReplayThemeOption,
  mapReplayTabToInspectorTab,
  REPLAY_TAB_OPTIONS,
  REPLAY_THEME_OPTIONS,
  sanitizeExposureState,
  sanitizeRunFilename,
  sanitizeStreamEntry,
  type PathSanitizerOptions,
  type ReplayTabOption,
  type ReplayThemeOption,
} from './from-run-sanitize'
import {
  buildAgentLifecycles,
  buildFastForwardKeyframes,
  collectTimelineCandidates,
  computeRunBounds,
  parseAgentJsonlLog,
  parseTimestampMs,
  reconstructAgentAtTime,
  type AgentLifecycle,
  type FastForwardOptions,
  type KeyframeKind,
  type LoadedHistoricalRun,
  type PacedKeyframe,
  type ParsedAgentLog,
  type TimelineCandidate,
} from './from-run-timeline'

export {
  buildFastForwardKeyframes,
  createPathSanitizer,
  DEFAULT_REPLAY_DURATION_SECONDS,
  DEFAULT_REPLAY_MAX_FRAMES,
  DEFAULT_REPLAY_THEME,
  isReplayTabOption,
  isReplayThemeOption,
  mapReplayTabToInspectorTab,
  REPLAY_TAB_OPTIONS,
  REPLAY_THEME_OPTIONS,
  sanitizeExposureState,
  sanitizeRunFilename,
  type FastForwardOptions,
  type KeyframeKind,
  type PacedKeyframe,
  type PathSanitizerOptions,
  type ReplayTabOption,
  type ReplayThemeOption,
  type TimelineCandidate,
}

export interface ResolvedHistoricalRunSource {
  readonly input: string
  readonly runId: string
  readonly sanitizedRunId: string
  readonly runDirPath: string
  readonly stateDbPath: string
  readonly logsDirPath: string
  readonly resultDirPath: string
}

export interface HistoricalReplayOptions {
  readonly fromRun: string
  readonly durationSeconds?: number
  readonly maxFrames?: number
  readonly tab?: ReplayTabOption
  readonly redact?: boolean
  readonly frameId?: string
  readonly cwd?: string
  readonly homeDir?: string
  readonly tmpBaseDir?: string
}

export interface HistoricalSnapshot {
  readonly id: string
  readonly kind: KeyframeKind
  readonly durationMs: number
  readonly now: number
  readonly tab: InspectorTab
  readonly state: ExposureState
}

export interface HistoricalReplayPlan {
  readonly source: ResolvedHistoricalRunSource
  readonly prompt: string
  readonly status: RunStatus
  readonly frames: readonly HistoricalSnapshot[]
}

function expandTildePath(input: string, homeDir: string): string {
  if (input === '~') {
    return homeDir
  }
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return join(homeDir, input.slice(2))
  }
  return input
}

function buildResolvedSource(
  input: string,
  runDirPath: string,
  stateDbPath: string,
  runIdOverride?: string,
): ResolvedHistoricalRunSource {
  const runId = runIdOverride ?? (basename(runDirPath) || 'run')
  return {
    input,
    runId,
    sanitizedRunId: sanitizeRunFilename(runId),
    runDirPath,
    stateDbPath,
    logsDirPath: join(runDirPath, 'logs'),
    resultDirPath: join(runDirPath, 'result'),
  }
}

export function resolveHistoricalRunSource(
  input: string,
  options: { readonly cwd?: string; readonly homeDir?: string } = {},
): ResolvedHistoricalRunSource {
  const trimmed = input.trim()
  if (trimmed.length === 0) {
    throw new Error('Expected a run ID, run directory, or state.db path for --from-run')
  }

  const cwd = resolve(options.cwd ?? process.cwd())
  const homeDir = resolve(options.homeDir ?? homedir())
  const isBareRunId =
    !trimmed.includes('/') &&
    !trimmed.includes('\\') &&
    !trimmed.startsWith('.') &&
    !trimmed.startsWith('~')
  const expanded = expandTildePath(trimmed, homeDir)
  const explicitPath = resolve(cwd, expanded)

  const searched: string[] = []

  if (existsSync(explicitPath)) {
    const stats = statSync(explicitPath)
    if (stats.isFile()) {
      return buildResolvedSource(trimmed, dirname(explicitPath), explicitPath)
    }
    if (stats.isDirectory()) {
      const dbPath = join(explicitPath, STATE_DB_FILENAME)
      if (existsSync(dbPath) && statSync(dbPath).isFile()) {
        return buildResolvedSource(trimmed, explicitPath, dbPath)
      }
      if (!isBareRunId) {
        throw new Error(`Directory "${explicitPath}" does not contain ${STATE_DB_FILENAME}`)
      }
    }
  }
  searched.push(explicitPath)

  if (isBareRunId) {
    const cwdCandidateDir = join(cwd, '.sprawl', 'runs', trimmed)
    const cwdCandidateDb = join(cwdCandidateDir, STATE_DB_FILENAME)
    searched.push(cwdCandidateDir)
    if (existsSync(cwdCandidateDb) && statSync(cwdCandidateDb).isFile()) {
      return buildResolvedSource(trimmed, cwdCandidateDir, cwdCandidateDb, trimmed)
    }

    try {
      const located = locateRunDirectory(trimmed, { cwd, homeDir })
      if (located !== null && located.hasStateDb()) {
        return buildResolvedSource(trimmed, located.runDir, located.stateDbPath, located.runId)
      }
    } catch {
      // Bare ID may not satisfy strict safe-segment regex; continue checking home directly.
    }

    const homeCandidateDir = join(homeDir, '.sprawl', 'runs', trimmed)
    const homeCandidateDb = join(homeCandidateDir, STATE_DB_FILENAME)
    if (!searched.includes(homeCandidateDir)) {
      searched.push(homeCandidateDir)
    }
    if (existsSync(homeCandidateDb) && statSync(homeCandidateDb).isFile()) {
      return buildResolvedSource(trimmed, homeCandidateDir, homeCandidateDb, trimmed)
    }
  }

  throw new Error(`Could not find historical run "${trimmed}". Checked: ${searched.join(', ')}`)
}

function loadHistoricalRunData(
  source: ResolvedHistoricalRunSource,
  tmpBaseDir?: string,
): LoadedHistoricalRun {
  const scratchParent = tmpBaseDir ?? process.env['SPRAWL_DEMO_TMPDIR'] ?? tmpdir()
  const scratchDir = mkdtempSync(join(scratchParent, 'sprawl-from-run-'))
  try {
    const scratchDbPath = join(scratchDir, STATE_DB_FILENAME)
    copyFileSync(source.stateDbPath, scratchDbPath)
    chmodSync(scratchDbPath, 0o600)
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${source.stateDbPath}${suffix}`
      if (existsSync(sidecar)) {
        const scratchSidecar = `${scratchDbPath}${suffix}`
        copyFileSync(sidecar, scratchSidecar)
        chmodSync(scratchSidecar, 0o600)
      }
    }

    using store = SprawlStore.open(scratchDbPath, { migrate: true })
    const runs = store.listRuns()
    const run = runs.find((candidate) => candidate.id === source.runId) ?? runs[0]
    if (!run) {
      throw new Error(`No run records found in ${source.stateDbPath}`)
    }

    const agents = store.listAgents(run.id)
    const channels = store.getChannelsByRun(run.id)
    const messages: MessageRecord[] = []
    for (const channel of channels) {
      messages.push(...store.listChannelMessages(run.id, channel.id))
    }
    messages.sort((a, b) => {
      const diff = parseTimestampMs(a.createdAt, 0) - parseTimestampMs(b.createdAt, 0)
      return diff !== 0 ? diff : a.id - b.id
    })

    const events = store.listEvents(run.id)
    const proposals = store.listProposals(run.id)
    const elites = store.listElites(run.id)
    const userQuestions = store.listUserQuestions(run.id)

    const runStartMs = parseTimestampMs(run.createdAt, 0)
    const agentLogs = new Map<string, ParsedAgentLog>()
    for (const agent of agents) {
      const logPath = join(source.logsDirPath, `${agent.id}.jsonl`)
      const agentStartMs = parseTimestampMs(agent.createdAt, runStartMs)
      agentLogs.set(agent.id, parseAgentJsonlLog(logPath, agent.id, agentStartMs))
    }

    const hasReportFile = existsSync(join(source.resultDirPath, REPORT_FILENAME))
    const hasPatchFile = existsSync(join(source.resultDirPath, WINNER_PATCH_FILENAME))

    return {
      run,
      agents,
      channels,
      messages,
      events,
      proposals,
      elites,
      userQuestions,
      agentLogs,
      hasReportFile,
      hasPatchFile,
    }
  } finally {
    rmSync(scratchDir, { recursive: true, force: true })
  }
}

function projectSnapshots(
  source: ResolvedHistoricalRunSource,
  data: LoadedHistoricalRun,
  lifecycles: ReadonlyMap<string, AgentLifecycle>,
  keyframes: readonly PacedKeyframe[],
  runStartMs: number,
  runEndMs: number,
  options: {
    readonly tab?: ReplayTabOption
    readonly sanitize: (text: string) => string
  },
): HistoricalSnapshot[] {
  using memStore = SprawlStore.open(':memory:', { migrate: true })
  const db = memStore.db

  db.prepare(
    `INSERT INTO runs (
      id, prompt, mode, workspace_mode, root_path, base_commit, status,
      branch_factor, max_depth, max_agents, max_concurrent,
      verify_cmd, verify_mode, verify_direction, target_score,
      winner_proposal_id, config_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    data.run.id,
    data.run.prompt,
    data.run.mode,
    data.run.workspaceMode,
    data.run.rootPath,
    data.run.baseCommit,
    'running',
    data.run.branchFactor,
    data.run.maxDepth,
    data.run.maxAgents,
    data.run.maxConcurrent,
    data.run.verifyCmd,
    data.run.verifyMode,
    data.run.verifyDirection,
    data.run.targetScore,
    null,
    JSON.stringify(data.run.config),
    data.run.createdAt,
    data.run.createdAt,
  )

  const insertAgentStmt = db.prepare(
    `INSERT INTO agents (
      id, run_id, parent_id, depth, role, specialization, turn_budget,
      hypothesis, angle, profile_name, harness, model, status,
      cli_session_id, workspace_path, scoped_channel_id, turn_count,
      tokens_in, tokens_out, cost_usd, last_activity_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const updateAgentStmt = db.prepare(
    `UPDATE agents
     SET status = ?, tokens_in = ?, tokens_out = ?, cost_usd = ?, last_activity_at = ?, updated_at = ?
     WHERE id = ?`,
  )
  const insertChannelStmt = db.prepare(
    `INSERT INTO channels (id, run_id, kind, name, owner_agent_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
  const insertMessageStmt = db.prepare(
    `INSERT INTO messages (id, run_id, channel_id, sender_agent_id, sender_label, body, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const insertEventStmt = db.prepare(
    `INSERT INTO events (id, run_id, agent_id, kind, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
  const insertProposalStmt = db.prepare(
    `INSERT INTO proposals (
      id, run_id, agent_id, source_agent_id, summary, artifacts_json,
      verifier_exit_code, verifier_score, verifier_output,
      critic_agent_id, critic_verdict, critic_feedback, human_decision,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const insertEliteStmt = db.prepare(
    `INSERT INTO elites (
      id, run_id, agent_id, niche, harness, profile_name, summary,
      evidence, score, snapshot_ref, parent_elite_ids_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const insertQuestionStmt = db.prepare(
    `INSERT INTO user_questions (
      id, run_id, agent_id, question, context, options_json, status, answer, created_at, answered_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const updateQuestionStmt = db.prepare(
    `UPDATE user_questions SET status = ?, answer = ?, answered_at = ? WHERE id = ?`,
  )
  const updateRunStmt = db.prepare(
    `UPDATE runs SET status = ?, winner_proposal_id = ?, updated_at = ? WHERE id = ?`,
  )

  const agentsOrdered = [...data.agents].toSorted((a, b) => {
    if (a.depth !== b.depth) return a.depth - b.depth
    const aMs = lifecycles.get(a.id)?.spawnMs ?? runStartMs
    const bMs = lifecycles.get(b.id)?.spawnMs ?? runStartMs
    return aMs - bMs
  })

  const insertedAgents = new Set<string>()
  const insertedChannels = new Set<string>()
  const insertedMessages = new Set<number>()
  const insertedEvents = new Set<number>()
  const insertedProposals = new Set<string>()
  const insertedElites = new Set<string>()
  const insertedQuestions = new Set<string>()

  const syntheticDir = new RunDirectory(data.run.id, {
    baseDir: join(tmpdir(), 'sprawl-replay-virtual-empty'),
    location: 'custom',
    projectRoot: null,
  })

  const snapshots: HistoricalSnapshot[] = []
  let latestDeliverableProposalId: string | null = null
  let hasActiveDeliverable = false

  // Reuse sanitized entries across snapshots. Sort each log once so a late
  // record cannot hide an earlier one behind the time cutoff.
  const streams = new Map(
    Array.from(
      data.agentLogs,
      ([id, log]) =>
        [
          id,
          log.streamSamples
            .toSorted((a, b) => a.timestampMs - b.timestampMs)
            .map(({ timestampMs, entry }) => ({
              timestampMs,
              entry: sanitizeStreamEntry(entry, options.sanitize),
            })),
        ] as const,
    ),
  )

  for (let frameIdx = 0; frameIdx < keyframes.length; frameIdx += 1) {
    const kf = keyframes[frameIdx]
    if (!kf) continue
    const t = kf.timestampMs
    const isoT = new Date(t).toISOString()
    const isFinalFrame = frameIdx === keyframes.length - 1
    const liveActivityByAgent = new Map<string, AgentLiveActivityView>()

    for (const agent of agentsOrdered) {
      const lifecycle = lifecycles.get(agent.id)
      if (!lifecycle) continue
      if (lifecycle.spawnMs > t && !isFinalFrame) continue
      const reconstructed = reconstructAgentAtTime(lifecycle, t, runEndMs, isFinalFrame)
      if (reconstructed.liveActivity !== undefined) {
        liveActivityByAgent.set(agent.id, reconstructed.liveActivity)
      }
      const lastActivityIso = new Date(reconstructed.lastActivityMs).toISOString()

      if (!insertedAgents.has(agent.id)) {
        insertAgentStmt.run(
          agent.id,
          agent.runId,
          agent.parentId !== null && insertedAgents.has(agent.parentId) ? agent.parentId : null,
          agent.depth,
          agent.role,
          agent.specialization,
          agent.turnBudget,
          agent.hypothesis,
          agent.angle,
          agent.profileName,
          agent.harness,
          agent.model,
          reconstructed.status,
          agent.cliSessionId,
          agent.workspacePath,
          agent.scopedChannelId,
          agent.turnCount,
          reconstructed.tokensIn,
          reconstructed.tokensOut,
          reconstructed.costUsd,
          lastActivityIso,
          agent.createdAt,
          isoT,
        )
        insertedAgents.add(agent.id)
      } else {
        updateAgentStmt.run(
          reconstructed.status,
          reconstructed.tokensIn,
          reconstructed.tokensOut,
          reconstructed.costUsd,
          lastActivityIso,
          isoT,
          agent.id,
        )
      }
    }

    for (const channel of data.channels) {
      if (insertedChannels.has(channel.id)) continue
      const chMs = parseTimestampMs(channel.createdAt, runStartMs)
      if (chMs > t && !isFinalFrame) continue
      if (channel.ownerAgentId !== null && !insertedAgents.has(channel.ownerAgentId)) continue
      insertChannelStmt.run(
        channel.id,
        channel.runId,
        channel.kind,
        channel.name,
        channel.ownerAgentId,
        channel.createdAt,
      )
      insertedChannels.add(channel.id)
    }

    for (const msg of data.messages) {
      if (insertedMessages.has(msg.id)) continue
      const msgMs = parseTimestampMs(msg.createdAt, runStartMs)
      if (msgMs > t && !isFinalFrame) continue
      if (!insertedChannels.has(msg.channelId)) continue
      insertMessageStmt.run(
        msg.id,
        msg.runId,
        msg.channelId,
        msg.senderAgentId,
        msg.senderLabel,
        msg.body,
        msg.metadata !== null ? JSON.stringify(msg.metadata) : null,
        msg.createdAt,
      )
      insertedMessages.add(msg.id)
    }

    for (const proposal of data.proposals) {
      if (insertedProposals.has(proposal.id)) continue
      const propMs = parseTimestampMs(proposal.createdAt, runStartMs)
      if (propMs > t && !isFinalFrame) continue
      if (!insertedAgents.has(proposal.agentId)) continue
      const sourceAgentId =
        proposal.sourceAgentId !== null && insertedAgents.has(proposal.sourceAgentId)
          ? proposal.sourceAgentId
          : null
      const criticAgentId =
        proposal.criticAgentId !== null && insertedAgents.has(proposal.criticAgentId)
          ? proposal.criticAgentId
          : null
      insertProposalStmt.run(
        proposal.id,
        proposal.runId,
        proposal.agentId,
        sourceAgentId,
        proposal.summary,
        JSON.stringify(proposal.artifacts),
        proposal.verifierExitCode,
        proposal.verifierScore,
        proposal.verifierOutput,
        criticAgentId,
        proposal.criticVerdict,
        proposal.criticFeedback,
        proposal.humanDecision,
        proposal.createdAt,
        proposal.updatedAt,
      )
      insertedProposals.add(proposal.id)
    }

    for (const elite of data.elites) {
      if (insertedElites.has(elite.id)) continue
      const eliteMs = parseTimestampMs(elite.createdAt, runStartMs)
      if (eliteMs > t && !isFinalFrame) continue
      if (!insertedAgents.has(elite.agentId)) continue
      insertEliteStmt.run(
        elite.id,
        elite.runId,
        elite.agentId,
        elite.niche,
        elite.harness,
        elite.profileName,
        elite.summary,
        elite.evidence,
        elite.score,
        elite.snapshotRef,
        JSON.stringify(elite.parentEliteIds),
        elite.createdAt,
        elite.updatedAt,
      )
      insertedElites.add(elite.id)
    }

    for (const question of data.userQuestions) {
      const qMs = parseTimestampMs(question.createdAt, runStartMs)
      if (qMs > t && !isFinalFrame) continue
      if (!insertedAgents.has(question.agentId)) continue
      const answeredMs =
        question.answeredAt !== null ? parseTimestampMs(question.answeredAt, runEndMs) : null
      const resolvedNow =
        isFinalFrame || (answeredMs !== null && answeredMs <= t && question.status !== 'pending')
      const effectiveStatus = resolvedNow ? question.status : 'pending'
      const effectiveAnswer = resolvedNow ? question.answer : null
      const effectiveAnsweredAt = resolvedNow ? question.answeredAt : null

      if (!insertedQuestions.has(question.id)) {
        insertQuestionStmt.run(
          question.id,
          question.runId,
          question.agentId,
          question.question,
          question.context,
          question.options !== null ? JSON.stringify(question.options) : null,
          effectiveStatus,
          effectiveAnswer,
          question.createdAt,
          effectiveAnsweredAt,
        )
        insertedQuestions.add(question.id)
      } else {
        updateQuestionStmt.run(effectiveStatus, effectiveAnswer, effectiveAnsweredAt, question.id)
      }
    }

    for (const event of data.events) {
      if (insertedEvents.has(event.id)) continue
      const evMs = parseTimestampMs(event.createdAt, runStartMs)
      if (evMs > t && !isFinalFrame) continue
      if (event.agentId !== null && !insertedAgents.has(event.agentId)) continue
      insertEventStmt.run(
        event.id,
        event.runId,
        event.agentId,
        event.kind,
        JSON.stringify(event.payload),
        event.createdAt,
      )
      insertedEvents.add(event.id)
      if (event.kind === 'deliverable_ready') {
        const proposalId = event.payload['proposalId']
        if (typeof proposalId === 'string') {
          latestDeliverableProposalId = proposalId
        }
        hasActiveDeliverable = true
      } else if (
        event.kind === 'follow_up_started' ||
        event.kind === 'human_message_woke' ||
        event.kind === 'human_message_queued' ||
        event.kind === 'human_message_steered' ||
        event.kind === 'human_steered' ||
        event.kind === 'agent_interrupted' ||
        event.kind === 'children_spawned' ||
        (event.kind === 'agent_spawned' && (event.payload['agentId'] ?? event.agentId) !== 'a0')
      ) {
        hasActiveDeliverable = false
        if (event.kind === 'follow_up_started') {
          latestDeliverableProposalId = null
        }
      }
    }

    const effectiveRunStatus: RunStatus = isFinalFrame ? data.run.status : 'running'
    const effectiveWinnerId = isFinalFrame
      ? (data.run.winnerProposalId ?? latestDeliverableProposalId)
      : hasActiveDeliverable
        ? latestDeliverableProposalId
        : null
    updateRunStmt.run(effectiveRunStatus, effectiveWinnerId, isoT, data.run.id)

    const currentRun = memStore.getRun(data.run.id)
    if (!currentRun) {
      throw new Error(`In-memory replay store lost run ${data.run.id}`)
    }

    const projected = buildReadOnlyInspectState(memStore, syntheticDir, currentRun, t)

    const streamEntries: StreamEntryView[] = []
    for (const agent of projected.agents) {
      for (const sample of streams.get(agent.id) ?? []) {
        if (!isFinalFrame && sample.timestampMs > t) break
        streamEntries.push(sample.entry)
      }
    }

    const agentsWithActivity = projected.agents.map((agent) => {
      const liveActivity = liveActivityByAgent.get(agent.id)
      if (liveActivity !== undefined && agent.status === 'running') {
        return { ...agent, liveActivity }
      }
      return agent
    })

    const runningCount = agentsWithActivity.filter((a) => a.status === 'running').length
    const liveNodes = agentsWithActivity.filter(
      (a) => !TERMINAL_AGENT_STATUSES.has(a.status),
    ).length

    const { completion: projectedCompletion, ...projectedRest } = projected
    let completion: ExposureState['completion']
    if (
      (hasActiveDeliverable || isTerminalRunStatus(effectiveRunStatus)) &&
      projectedCompletion !== undefined &&
      projectedCompletion !== null
    ) {
      const hasPersistedPromotionTarget = (
        [
          memStore.listEvents(data.run.id, { kind: 'deliverable_ready' }).at(-1),
          memStore.listEvents(data.run.id, { kind: 'run_finished' }).at(-1),
        ] as const
      ).some((ev) => typeof ev?.payload['promotionTarget'] === 'string')
      const reportPath =
        projectedCompletion.reportPath ??
        (data.hasReportFile ? join(source.resultDirPath, REPORT_FILENAME) : undefined)
      const promotionTarget = hasPersistedPromotionTarget
        ? projectedCompletion.promotionTarget
        : data.hasPatchFile
          ? `patch ${join(source.resultDirPath, WINNER_PATCH_FILENAME)}`
          : projectedCompletion.promotionTarget
      completion = {
        ...projectedCompletion,
        ...(reportPath !== undefined ? { reportPath } : {}),
        ...(promotionTarget !== undefined ? { promotionTarget } : {}),
      }
    }

    const rawState: ExposureState = {
      ...projectedRest,
      readOnly: false,
      activeSlots: Math.min(currentRun.maxConcurrent, runningCount),
      liveNodes,
      elapsedLabel: formatElapsedLabel(Math.max(0, t - runStartMs)),
      agents: agentsWithActivity,
      streamEntries: [],
      ...(completion !== undefined && completion !== null ? { completion } : {}),
    }

    const sanitizedBase = sanitizeExposureState(rawState, options.sanitize)
    const sanitizedState: ExposureState = {
      ...sanitizedBase,
      streamEntries,
    }

    let tab: InspectorTab
    if (options.tab !== undefined) {
      const requested = mapReplayTabToInspectorTab(options.tab)
      tab = requested === 'result' && !hasResultTab(sanitizedState) ? 'channel' : requested
    } else {
      const hasDeliverable =
        (hasActiveDeliverable || isTerminalRunStatus(sanitizedState.status)) &&
        sanitizedState.completion !== undefined &&
        sanitizedState.completion !== null &&
        (sanitizedState.completion.winnerProposalId !== undefined ||
          sanitizedState.completion.winnerSummary !== undefined ||
          isTerminalRunStatus(sanitizedState.status))
      tab = hasDeliverable && hasResultTab(sanitizedState) ? 'result' : 'channel'
    }

    snapshots.push({
      id: kf.id,
      kind: kf.kind,
      durationMs: kf.durationMs,
      now: t,
      tab,
      state: sanitizedState,
    })
  }

  return snapshots
}

export function loadHistoricalRunReplay(options: HistoricalReplayOptions): HistoricalReplayPlan {
  const durationSeconds = options.durationSeconds ?? DEFAULT_REPLAY_DURATION_SECONDS
  const maxFrames = options.maxFrames ?? DEFAULT_REPLAY_MAX_FRAMES
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error(`Expected a positive number for --duration, got ${String(durationSeconds)}`)
  }
  if (!Number.isInteger(maxFrames) || maxFrames < 1) {
    throw new Error(`Expected a positive integer for --max-frames, got ${String(maxFrames)}`)
  }

  const initialSource = resolveHistoricalRunSource(options.fromRun, {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
  })
  const data = loadHistoricalRunData(initialSource, options.tmpBaseDir)
  const source: ResolvedHistoricalRunSource = {
    ...initialSource,
    runId: data.run.id,
    sanitizedRunId: sanitizeRunFilename(data.run.id),
  }

  const sanitize = createPathSanitizer({
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    rootPath: data.run.rootPath,
    runDirPath: source.runDirPath,
    redact: options.redact === true,
  })

  const { startMs, endMs } = computeRunBounds(data)
  const lifecycles = buildAgentLifecycles(data, startMs, endMs)
  const candidates = collectTimelineCandidates(data, lifecycles, startMs, endMs)
  const keyframes = buildFastForwardKeyframes(candidates, {
    runStartMs: startMs,
    runEndMs: endMs,
    durationSeconds,
    maxFrames,
  })

  const allSnapshots = projectSnapshots(source, data, lifecycles, keyframes, startMs, endMs, {
    ...(options.tab !== undefined ? { tab: options.tab } : {}),
    sanitize,
  })

  let frames = allSnapshots
  if (options.frameId !== undefined) {
    const matchIndex = allSnapshots.findIndex((frame) => frame.id === options.frameId)
    if (matchIndex === -1) {
      throw new Error(
        `Unknown frame "${options.frameId}" in run ${source.runId}. Available: ${allSnapshots.map((f) => f.id).join(', ')}`,
      )
    }
    frames = allSnapshots.slice(0, matchIndex + 1)
  }

  return {
    source,
    prompt: sanitize(data.run.prompt),
    status: data.run.status,
    frames,
  }
}

export function formatHistoricalTranscript(
  plan: Pick<HistoricalReplayPlan, 'source' | 'prompt'>,
  state: ExposureState,
): string {
  const usageLabel = formatCompactUsageTelemetry(state.usage) ?? '0 tok'
  const lines: string[] = [
    `Sprawl - run ${plan.source.runId} (${state.status})`,
    plan.prompt,
    '',
    `${String(state.activeSlots)} active, ${String(state.liveNodes ?? state.totalNodes)} live Agents, depth ${String(state.currentDepth)}, ${usageLabel}, ${state.elapsedLabel} elapsed`,
    '',
    'Agent Tree',
  ]

  for (const { agent } of buildTreeRows(state.agents)) {
    const role = agent.specialization ? ` (${agent.specialization})` : ''
    const parent = agent.parentId ? `, branch of ${agent.parentId}` : ''
    const tokens = formatCompactTokenCount(agent.totalTokens ?? 0)
    lines.push(
      `${agent.id} [${agent.harness}] ${agent.hypothesis}${role}${parent}, ${agent.status}, ${tokens} tokens`,
    )
  }

  if (state.channelMessages.length > 0) {
    lines.push('', '[1] Chat')
    for (const message of state.channelMessages) {
      const header = message.storyBeat
        ? `${message.storyBeat.glyph} ${message.storyBeat.text}`
        : `${message.badge ?? message.senderLabel} - ${message.senderLabel}${message.harness ? ` (${message.harness})` : ''} - ${message.ageLabel ?? ''}`
      lines.push('', header.trim())
      if (!message.storyBeat && message.body.trim().length > 0) {
        lines.push(message.body)
      }
    }
  }

  if (state.findings.length > 0) {
    lines.push('', '#findings')
    for (const message of state.findings) {
      const to =
        message.mentions && message.mentions.length > 0
          ? ` to ${message.mentions.map((id) => `@${id}`).join(', ')}`
          : ''
      const harnessPart = message.harness ? ` (${message.harness})` : ''
      lines.push(
        '',
        `${message.badge ?? 'FINDING'} - ${message.senderLabel}${harnessPart}${to} - ${message.ageLabel ?? ''}`.trim(),
        message.body,
      )
    }
  }

  if (state.deadEnds.length > 0) {
    lines.push('', '#dead-ends')
    for (const message of state.deadEnds) {
      const title = message.title ? ` · ${message.title}` : ''
      lines.push('', `${message.badge ?? 'DEAD END'} - ${message.senderLabel}${title}`)
      if (message.body.trim().length > 0) {
        lines.push(message.body)
      }
      if (message.deadEnd?.rootCause) {
        lines.push(`Root Cause: ${message.deadEnd.rootCause}`)
      }
    }
  }

  if (state.completion) {
    lines.push('', '[5] Result')
    lines.push(`Outcome: ${state.completion.outcome}`)
    if (state.completion.winnerAgentId) {
      const harness = state.completion.winnerHarness ? ` [${state.completion.winnerHarness}]` : ''
      lines.push(`Deliverable: ${state.completion.winnerAgentId}${harness}`)
    }
    if (state.completion.promotionTarget) {
      lines.push(`Promotion: ${state.completion.promotionTarget}`)
    }
    if (state.completion.reportPath) {
      lines.push(`Report: ${state.completion.reportPath}`)
    }
    if (state.completion.winnerSummary) {
      lines.push('', state.completion.winnerSummary)
    } else if (state.completion.message) {
      lines.push('', state.completion.message)
    }
  }

  return `${lines.join('\n')}\n`
}
