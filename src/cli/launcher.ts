import { existsSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { ProcessTerminal } from '@earendil-works/pi-tui'
import { formatScoreDelta, resolveRunVerifyMode } from '@/cli/headless-bridge'
import {
  executeResumeCommand,
  executeRunCommand,
  type ExecuteCliRunOptions,
  type ExecuteCliRunResult,
} from '@/cli/runner'
import { discoverRunDirectories } from '@/cli/status-inspect'
import { formatElapsedLabel, formatRelativeAge } from '@/cli/tui-bridge'
import {
  ConfigError,
  loadLauncherConfigDraft,
  loadRunConfig,
  resolveHarnessPool,
  saveSprawlConfig,
  type AutoDetectHarnessKind,
  type HarnessProfile,
  type ResolvedRunConfig,
} from '@/config/index'
import {
  DEFAULT_CHANNEL_NAMES,
  locateRunDirectory,
  SprawlStore,
  type AgentRecord,
  type ChannelRecord,
  type MessageRecord,
  type ProposalRecord,
  type RunDirectory,
  type RunRecord,
} from '@/store/index'
import {
  createLauncherDraft,
  ExposureLauncherTui,
  ExposureRecordTui,
  type AgentNodeView,
  type ChannelMessageView,
  type ExposureState,
  type LauncherAction,
  type LauncherTab,
  type RecentRunItem,
  type ScorePointView,
  type StreamEntryView,
} from '@/tui/index'
import { detectWorkspace, REPORT_FILENAME } from '@/workspace/index'

export interface ExecuteLauncherOptions extends ExecuteCliRunOptions {
  readonly detectAvailable?: () => readonly AutoDetectHarnessKind[]
  readonly nowMs?: () => number
  readonly initialTab?: LauncherTab
  readonly exitAfterInspect?: boolean
  readonly onLauncherCreated?: (launcher: ExposureLauncherTui) => void
  readonly onInspectTuiCreated?: (tui: ExposureRecordTui) => void
}

export function listRecentRuns(
  options: {
    readonly cwd?: string
    readonly homeDir?: string
    readonly nowMs?: () => number
  } = {},
): RecentRunItem[] {
  const now = (options.nowMs ?? (() => Date.now()))()
  const dirs = discoverRunDirectories({
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
  })

  const items: RecentRunItem[] = []
  for (const dir of dirs) {
    let store: SprawlStore | null = null
    try {
      store = SprawlStore.openForRunDir(dir, { readOnly: true })
      const run = store.getRun(dir.runId) ?? store.listRuns()[0] ?? null
      if (run === null) {
        continue
      }
      const workers = store.listAgents(run.id, { role: 'worker' })
      let maxDepthReached = 0
      for (const worker of workers) {
        if (worker.depth > maxDepthReached) {
          maxDepthReached = worker.depth
        }
      }
      const bestProposal =
        run.verifyMode === 'numeric'
          ? store.getBestVerifiedProposal(run.id, run.verifyDirection ?? 'max')
          : null
      const candidateReportPath = dir.resultFilePath(REPORT_FILENAME)
      const reportPath = existsSync(candidateReportPath) ? candidateReportPath : null

      items.push({
        id: run.id,
        status: run.status,
        mode: run.mode,
        workspaceMode: run.workspaceMode,
        prompt: run.prompt,
        totalAgents: workers.length,
        maxAgents: run.maxAgents,
        maxDepthReached,
        maxDepth: run.maxDepth,
        bestScore: bestProposal?.verifierScore ?? null,
        verifyDirection: run.verifyDirection,
        updatedAt: run.updatedAt,
        ageLabel: formatRelativeAge(run.updatedAt, now),
        reportPath,
      })
    } catch {
      // Skip corrupt or partially created run directories.
    } finally {
      store?.close()
    }
  }

  items.sort((a, b) => {
    const byUpdated = b.updatedAt.localeCompare(a.updatedAt)
    return byUpdated !== 0 ? byUpdated : a.id.localeCompare(b.id)
  })
  return items
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readAgentStreamEntries(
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
        .slice(-40)
      for (const line of lines) {
        seq += 1
        let text = line
        let kind: StreamEntryView['kind'] = 'output'
        let timestamp = '00:00:00'
        try {
          const parsed: unknown = JSON.parse(line)
          if (isJsonObject(parsed)) {
            if (typeof parsed['text'] === 'string') {
              text = parsed['text']
            } else if (typeof parsed['message'] === 'string') {
              text = parsed['message']
            }
            if (parsed['kind'] === 'error') {
              kind = 'error'
            } else if (parsed['kind'] === 'tool_call' || parsed['kind'] === 'tool_result') {
              kind = 'tool'
            }
            if (typeof parsed['timestamp'] === 'string') {
              const match = /T(\d{2}:\d{2}:\d{2})/.exec(parsed['timestamp'])
              if (match?.[1]) {
                timestamp = match[1]
              }
            }
          }
        } catch {
          // Keep raw line text.
        }
        entries.push({
          id: `log-${String(seq)}`,
          agentId: agent.id,
          timestamp,
          kind,
          text,
        })
      }
    } catch {
      // Ignore unreadable agent log files during inspection.
    }
  }
  return entries
}

function buildScoreTrajectory(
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

export function buildReadOnlyInspectState(
  store: SprawlStore,
  runDir: RunDirectory,
  run: RunRecord,
  nowMs: number = Date.now(),
): ExposureState {
  const workers = store.listAgents(run.id, { role: 'worker' })
  const proposals = store.listProposals(run.id)
  const channels = store.getChannelsByRun(run.id)
  const workerById = new Map<string, AgentRecord>(workers.map((agent) => [agent.id, agent]))
  const direction = run.verifyDirection ?? 'max'
  const scoreTrajectory = buildScoreTrajectory(run, proposals)

  const winnerProposal =
    run.winnerProposalId !== null ? store.getProposal(run.winnerProposalId) : null
  const leadingAgentId =
    winnerProposal?.agentId ?? scoreTrajectory[scoreTrajectory.length - 1]?.agentId ?? null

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

  let currentDepth = 0
  const agents: AgentNodeView[] = workers.map((agent) => {
    if (agent.depth > currentDepth) {
      currentDepth = agent.depth
    }
    const score = bestScoreByAgent.get(agent.id)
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
    }
  })

  const channelMessages: ChannelMessageView[] = []
  const findings: ChannelMessageView[] = []
  const deadEnds: ChannelMessageView[] = []

  const mapMessage = (
    channel: ChannelRecord,
    msg: MessageRecord,
    idx: number,
  ): ChannelMessageView => {
    const sender = msg.senderAgentId !== null ? workerById.get(msg.senderAgentId) : undefined
    const isFinding = channel.kind === 'findings'
    const isDeadEnd = channel.kind === 'dead_ends'
    return {
      id: msg.id,
      channelKind: channel.kind,
      channelId: channel.id,
      agentId: msg.senderAgentId,
      senderLabel: msg.senderLabel,
      ...(sender !== undefined ? { harness: sender.harness } : {}),
      badge: isFinding
        ? `FINDING #f${String(idx + 1)}`
        : isDeadEnd
          ? 'CONFLICT ╳╳'
          : channel.name.toUpperCase(),
      highlighted: isFinding && leadingAgentId !== null && msg.senderAgentId === leadingAgentId,
      isConflict: isDeadEnd,
      body: msg.body,
      createdAt: msg.createdAt,
      ageLabel: `${formatRelativeAge(msg.createdAt, nowMs)} ago`,
    }
  }

  for (const channel of channels) {
    const rawMessages = store.listChannelMessages(run.id, channel.id)
    if (channel.kind === 'findings' || channel.name === DEFAULT_CHANNEL_NAMES.findings) {
      rawMessages.forEach((msg, idx) => findings.push(mapMessage(channel, msg, idx)))
    } else if (channel.kind === 'dead_ends' || channel.name === DEFAULT_CHANNEL_NAMES.deadEnds) {
      rawMessages.forEach((msg, idx) => deadEnds.push(mapMessage(channel, msg, idx)))
    } else {
      rawMessages.forEach((msg, idx) => channelMessages.push(mapMessage(channel, msg, idx)))
    }
  }
  channelMessages.sort((a, b) => a.id - b.id)

  const elapsedMs = Math.max(0, Date.parse(run.updatedAt) - Date.parse(run.createdAt))
  const latestPoint = scoreTrajectory[scoreTrajectory.length - 1]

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
    readOnly: true,
  }
}

export async function openInspectRunTui(
  runId: string,
  options: ExecuteLauncherOptions = {},
): Promise<boolean> {
  const runDir = locateRunDirectory(runId, {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
  })
  if (runDir === null || !runDir.hasStateDb()) {
    return false
  }

  const store = SprawlStore.openForRunDir(runDir, { readOnly: true })
  try {
    const run = store.getRun(runId)
    if (run === null) {
      return false
    }
    const state = buildReadOnlyInspectState(
      store,
      runDir,
      run,
      (options.nowMs ?? (() => Date.now()))(),
    )
    const terminal = options.terminal ?? new ProcessTerminal()

    await new Promise<void>((resolveDone) => {
      const app = new ExposureRecordTui({
        state,
        terminal,
        deferShutdownSummary: true,
        ...(options.themeOptions !== undefined ? { themeOptions: options.themeOptions } : {}),
        actions: {
          onPauseOrQuit: () => {
            resolveDone()
          },
        },
      })
      options.onInspectTuiCreated?.(app)
      app.start()
    })
    return true
  } finally {
    store.close()
  }
}

function applyDraftProfilesToResolvedConfig(
  baseConfig: ResolvedRunConfig,
  draftProfiles: Readonly<Record<string, HarnessProfile>>,
  activePoolNames: readonly string[],
  criticProfileName?: string,
): ResolvedRunConfig {
  const mergedProfiles: Record<string, HarnessProfile> = {
    ...baseConfig.profiles,
    ...draftProfiles,
  }
  const pool = resolveHarnessPool({
    profiles: mergedProfiles,
    cliPool: activePoolNames,
    ...(criticProfileName !== undefined ? { criticProfile: criticProfileName } : {}),
  })
  return {
    ...baseConfig,
    profiles: mergedProfiles,
    pool,
    ...(criticProfileName !== undefined ? { criticProfile: criticProfileName } : {}),
  }
}

export async function executeLauncherCommand(
  options: ExecuteLauncherOptions = {},
): Promise<ExecuteCliRunResult> {
  const cwd = resolve(options.cwd ?? process.cwd())
  const homeDir = options.homeDir
  const terminal = options.terminal ?? new ProcessTerminal()

  let workspaceMode: 'repo' | 'non-repo' = 'non-repo'
  let workspaceLabel = basename(cwd) || cwd
  try {
    const detected = await detectWorkspace(cwd, { workspaceMode: 'auto' })
    workspaceMode = detected.mode
    workspaceLabel = basename(detected.rootPath) || detected.rootPath
  } catch {
    // Non-repo or unborn repo fallback; actual workspace check occurs on launch.
  }

  let activeTab: LauncherTab = options.initialTab ?? 'new-run'

  while (true) {
    const configDraft = loadLauncherConfigDraft({
      cwd,
      ...(homeDir !== undefined ? { homeDir } : {}),
      ...(options.detectAvailable !== undefined
        ? { detectAvailable: options.detectAvailable }
        : {}),
    })
    const draft = createLauncherDraft(configDraft)
    const recentRuns = listRecentRuns({
      cwd,
      ...(homeDir !== undefined ? { homeDir } : {}),
      ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    })

    const launcher = new ExposureLauncherTui({
      draft,
      recentRuns,
      workspaceLabel,
      workspaceMode,
      initialTab: activeTab,
      terminal,
      ...(options.themeOptions !== undefined ? { themeOptions: options.themeOptions } : {}),
      onSaveDefaults: (configFile, scope) => {
        const saved = saveSprawlConfig(configFile, {
          scope,
          cwd,
          ...(homeDir !== undefined ? { homeDir } : {}),
        })
        return saved.path
      },
    })
    options.onLauncherCreated?.(launcher)

    const action: LauncherAction = await launcher.run()

    if (action.kind === 'quit') {
      return {
        exitCode: 0,
        stdout: '',
        stderr: '',
      }
    }

    if (action.kind === 'inspect') {
      await openInspectRunTui(action.runId, {
        ...options,
        cwd,
        terminal,
      })
      if (options.exitAfterInspect === true) {
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      activeTab = 'recent-runs'
      continue
    }

    if (action.kind === 'launch') {
      let resolved: ResolvedRunConfig
      try {
        const base = loadRunConfig({
          cwd,
          ...(homeDir !== undefined ? { homeDir } : {}),
          ...(options.detectAvailable !== undefined
            ? { detectAvailable: options.detectAvailable }
            : {}),
          cli: action.overrides,
        })
        resolved = applyDraftProfilesToResolvedConfig(
          base,
          action.profiles,
          action.overrides.pool ?? base.pool.profiles.map((p) => p.name),
          action.criticProfile,
        )
      } catch (error) {
        if (error instanceof ConfigError) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: `${error.message}\n`,
          }
        }
        throw error
      }

      return executeRunCommand(
        {
          kind: 'run',
          prompt: action.prompt,
          overrides: action.overrides,
          json: false,
        },
        resolved,
        {
          ...options,
          cwd,
          terminal,
          isInteractiveTty: true,
        },
      )
    }

    // action.kind === 'resume'
    let resolved: ResolvedRunConfig
    try {
      resolved = loadRunConfig({
        cwd,
        ...(homeDir !== undefined ? { homeDir } : {}),
        ...(options.detectAvailable !== undefined
          ? { detectAvailable: options.detectAvailable }
          : {}),
        deferVerifyValidation: true,
        cli: { headless: false },
      })
    } catch (error) {
      if (error instanceof ConfigError) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: `${error.message}\n`,
        }
      }
      throw error
    }

    return executeResumeCommand(
      {
        kind: 'resume',
        runId: action.runId,
        overrides: { headless: false },
        json: false,
      },
      resolved,
      {
        ...options,
        cwd,
        terminal,
        isInteractiveTty: true,
      },
    )
  }
}
