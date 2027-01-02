import { join } from 'node:path'
import type { AgentTurnEvent, CliDriver, HarnessKind, HarnessProfile } from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import { validateSpawnDiversity } from '@/mcp/diversity'
import type { SpawnChildSpec } from '@/mcp/types'
import type { ProfileHealthTracker } from '@/orchestrator/profile-health'
import {
  buildFallbackDiverseChildren,
  buildSynthesizerPrompt,
  parseSynthesizerChildren,
} from '@/orchestrator/prompts'
import {
  DEFAULT_SYNTHESIZER_TIMEOUT_MS,
  OrchestratorError,
  resolveProfileForAgent,
  type OrchestratorEvent,
  type OrchestratorOutcome,
  type OrchestratorRunResult,
  type SwarmOrchestratorOptions,
} from '@/orchestrator/types'
import {
  collectComposedSourceBranches,
  collectRunPriorDeadEnds,
  DEFAULT_CHANNEL_NAMES,
  LEAD_COORDINATOR_AGENT_ID,
  nowIso,
  resolveProposalPromotionAgentId,
  type AgentRecord,
  type Clock,
  type MessageRecord,
  type ProposalRecord,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import type { WorkspaceManager } from '@/workspace/manager'
import { promoteResult, REPORT_FILENAME } from '@/workspace/promote'
import { writeSprawlReport } from '@/workspace/report'
import type {
  PromoteResult,
  ReportAgentNode,
  ReportDeadEnd,
  ReportElite,
  ReportFinding,
  ReportWinner,
  RepoPromotionStrategy,
  SprawlReportInput,
} from '@/workspace/types'

/**
 * Best-effort SQLite WAL checkpoint flush prior to clean orchestrator shutdown.
 */
export function flushSqliteWal(store: SprawlStore): void {
  if (!store.isOpen || store.dbPath === ':memory:') {
    return
  }
  try {
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
  } catch {
    // Ignore read-only or busy checkpoint failures during teardown.
  }
}

function readAllChannelMessages(
  store: SprawlStore,
  runId: string,
  channelName: string,
): readonly MessageRecord[] {
  const channel = store.getChannelByName(runId, channelName)
  if (channel === null) {
    return []
  }
  return store.listChannelMessages(runId, channel.id)
}

export function collectChannelMessagesByName(
  store: SprawlStore,
  runId: string,
  channelName: string,
): readonly MessageRecord[] {
  return readAllChannelMessages(store, runId, channelName)
}

function resolvePromotionAgent(
  store: SprawlStore,
  winnerProposal: ProposalRecord | null,
  winnerAgent: AgentRecord | null,
): AgentRecord | null {
  if (winnerProposal !== null) {
    const promotionAgentId = resolveProposalPromotionAgentId(winnerProposal)
    return winnerAgent?.id === promotionAgentId
      ? winnerAgent
      : (store.getAgent(promotionAgentId) ?? winnerAgent)
  }
  return winnerAgent
}

/**
 * Builds the `SprawlReportInput` contract from persisted SQLite state.
 */
export function buildSprawlReportInput(params: {
  readonly store: SprawlStore
  readonly run: RunRecord
  readonly winnerProposal: ProposalRecord | null
  readonly winnerAgent: AgentRecord | null
  readonly completedAt: string
  readonly durationMs: number
}): SprawlReportInput {
  const { store, run, winnerProposal, winnerAgent, completedAt, durationMs } = params
  const allAgents = store.listAgents(run.id)
  const workerAgents = allAgents.filter((agent) => agent.role === 'worker')

  let maxDepthReached = 0
  let totalTokensIn = 0
  let totalTokensOut = 0
  let totalCostUsd = 0

  for (const agent of allAgents) {
    if (agent.role === 'worker' && agent.depth > maxDepthReached) {
      maxDepthReached = agent.depth
    }
    totalTokensIn += agent.tokensIn
    totalTokensOut += agent.tokensOut
    totalCostUsd += agent.costUsd
  }

  const findings: ReportFinding[] = readAllChannelMessages(
    store,
    run.id,
    DEFAULT_CHANNEL_NAMES.findings,
  ).map((msg) => ({
    senderLabel: msg.senderLabel,
    agentId: msg.senderAgentId,
    body: msg.body,
    createdAt: msg.createdAt,
  }))

  const deadEnds: ReportDeadEnd[] = readAllChannelMessages(
    store,
    run.id,
    DEFAULT_CHANNEL_NAMES.deadEnds,
  ).map((msg) => ({
    senderLabel: msg.senderLabel,
    agentId: msg.senderAgentId,
    body: msg.body,
    createdAt: msg.createdAt,
  }))

  const reportAgents: ReportAgentNode[] = workerAgents.map((agent) => ({
    id: agent.id,
    parentId: agent.parentId,
    depth: agent.depth,
    status: agent.status,
    profileName: agent.profileName,
    harness: agent.harness,
    model: agent.model,
    hypothesis: agent.hypothesis,
  }))

  const promotionAgent = resolvePromotionAgent(store, winnerProposal, winnerAgent)
  const promotedFrom = winnerProposal?.sourceAgentId ?? null
  const composedFrom =
    promotionAgent !== null ? collectComposedSourceBranches(store, run.id, promotionAgent.id) : []

  const winner: ReportWinner | null =
    winnerProposal !== null && winnerAgent !== null
      ? {
          agentId: winnerAgent.id,
          profileName: winnerAgent.profileName,
          harness: winnerAgent.harness,
          model: winnerAgent.model,
          hypothesis: winnerAgent.hypothesis,
          angle: winnerAgent.angle,
          summary: winnerProposal.summary,
          artifacts: winnerProposal.artifacts,
          ...(promotedFrom !== null ? { promotedFrom } : {}),
          ...(composedFrom.length > 0 ? { composedFrom } : {}),
        }
      : null

  const reportElites: ReportElite[] = store.listElites(run.id).map((elite) => ({
    id: elite.id,
    niche: elite.niche,
    agentId: elite.agentId,
    harness: elite.harness,
    profileName: elite.profileName,
    summary: elite.summary,
    evidence: elite.evidence,
    score: elite.score,
    snapshotRef: elite.snapshotRef,
    parentEliteIds: elite.parentEliteIds,
  }))

  return {
    runId: run.id,
    prompt: run.prompt,
    mode: run.mode,
    workspaceMode: run.workspaceMode,
    rootPath: run.rootPath,
    status: run.status,
    baseCommit: run.baseCommit,
    startedAt: run.createdAt,
    completedAt,
    durationMs,
    totalAgents: workerAgents.length,
    maxDepthReached,
    totalTokensIn,
    totalTokensOut,
    totalCostUsd,
    winner,
    ...(reportElites.length > 0 ? { elites: reportElites } : {}),
    findings,
    deadEnds,
    agents: reportAgents,
  }
}

/**
 * Promotes the winning solution (mode-aware repo/non-repo) or writes a standalone
 * `SPRAWL_REPORT.md` to `<run-dir>/result/SPRAWL_REPORT.md` when no winner exists.
 */
export async function finalizeRunResult(params: {
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly run: RunRecord
  readonly winnerProposal: ProposalRecord | null
  readonly winnerAgent: AgentRecord | null
  readonly completedAt: string
  readonly durationMs: number
  readonly promotionStrategy: RepoPromotionStrategy
  readonly outputDir?: string
  readonly overwritePromotion?: boolean
}): Promise<{ readonly promotion: PromoteResult | null; readonly reportPath: string }> {
  const reportInput = buildSprawlReportInput({
    store: params.store,
    run: params.run,
    winnerProposal: params.winnerProposal,
    winnerAgent: params.winnerAgent,
    completedAt: params.completedAt,
    durationMs: params.durationMs,
  })

  const promotionAgent = resolvePromotionAgent(
    params.store,
    params.winnerProposal,
    params.winnerAgent,
  )

  if (params.winnerProposal !== null && promotionAgent !== null) {
    const detection = params.workspaceManager.detection
    const baseOptions = {
      runId: params.run.id,
      runDir: params.workspaceManager.directories.runDir,
      winnerAgentId: promotionAgent.id,
      winnerWorkspacePath: promotionAgent.workspacePath,
      reportInput,
      ...(params.outputDir !== undefined ? { outputDir: params.outputDir } : {}),
      ...(params.overwritePromotion === true ? { overwriteExisting: true } : {}),
    }

    const promotion =
      detection.workspaceMode === 'worktree'
        ? await promoteResult({
            ...baseOptions,
            detection,
            strategy: params.promotionStrategy,
            ...(params.overwritePromotion === true ? { forceBranch: true } : {}),
          })
        : detection.workspaceMode === 'shared'
          ? await promoteResult({
              ...baseOptions,
              detection,
              artifacts: params.winnerProposal.artifacts,
            })
          : await promoteResult({
              ...baseOptions,
              detection,
              artifacts: params.winnerProposal.artifacts,
            })

    return {
      promotion,
      reportPath: promotion.reportPath,
    }
  }

  const reportPath = join(params.workspaceManager.directories.resultDir, REPORT_FILENAME)
  await writeSprawlReport(reportPath, reportInput)
  return {
    promotion: null,
    reportPath,
  }
}

async function runDriverSynthesizerTurn(params: {
  readonly driver: CliDriver
  readonly profile: HarnessProfile
  readonly run: RunRecord
  readonly parent: AgentRecord
  readonly config: ResolvedRunConfig
  readonly promptText: string
  readonly runDir: string
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}): Promise<string | null> {
  const { profile } = params
  if (params.signal?.aborted) {
    return null
  }

  let session
  try {
    session = await params.driver.start(
      {
        agentId: `${params.parent.id}-synth`,
        runId: params.run.id,
        workspacePath: params.parent.workspacePath,
        systemPrompt:
          'You synthesize genuinely diverse specialist sub-hypotheses for a sprawl swarm. Reply with valid JSON only.',
        initialPrompt: params.promptText,
        mcpEndpointUrl: '',
        env: {
          SPRAWL_RUN_ID: params.run.id,
          SPRAWL_AGENT_ROLE: 'synthesizer',
        },
        sandbox: params.config.sandbox,
        runDir: params.runDir,
        stopGraceMs: 1_000,
      },
      profile,
    )
  } catch {
    return null
  }

  if (params.signal?.aborted) {
    await session.stop('SIGTERM').catch(() => {})
    return null
  }

  let timedOut = false
  let cancelled = false
  let wakeCancel: (() => void) | undefined
  const cancelPromise = new Promise<'cancel'>((resolve) => {
    wakeCancel = () => resolve('cancel')
  })

  const timer = setTimeout(() => {
    timedOut = true
    void session.stop('SIGTERM').catch(() => {})
    wakeCancel?.()
  }, params.timeoutMs)
  timer.unref()

  const onAbort = (): void => {
    cancelled = true
    void session.stop('SIGTERM').catch(() => {})
    wakeCancel?.()
  }
  params.signal?.addEventListener('abort', onAbort, { once: true })

  let collected = ''
  let iterator: AsyncIterator<AgentTurnEvent> | undefined
  try {
    iterator = session.events()[Symbol.asyncIterator]()
    for (;;) {
      if (timedOut || cancelled) {
        break
      }
      const step = await Promise.race([
        iterator.next().then((res) => ({ kind: 'event' as const, res })),
        cancelPromise.then(() => ({ kind: 'cancel' as const })),
      ])
      if (step.kind === 'cancel' || step.res.done) {
        break
      }
      const event = step.res.value
      if (event.type === 'text' && event.text !== undefined) {
        collected += event.text
      } else if (event.type === 'turn_complete') {
        if (collected.trim().length === 0 && event.text !== undefined) {
          collected = event.text
        }
        break
      } else if (event.type === 'exit') {
        break
      }
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    params.signal?.removeEventListener('abort', onAbort)
    await session.stop('SIGTERM').catch(() => {})
    if (iterator !== undefined && typeof iterator.return === 'function') {
      await iterator.return().catch(() => {})
    }
  }

  return collected.trim().length > 0 ? collected : null
}

/**
 * Generates `1..min(run.branchFactor, remainingBudget)` diverse children guaranteed to satisfy
 * the Diversity Contract. Uses a custom synthesizer hook if supplied, else attempts a brief
 * driver synthesizer turn, and falls back cleanly to deterministic diverse specs if synthesis
 * fails or violates diversity.
 */
export async function synthesizeDiverseChildren(params: {
  readonly store: SprawlStore
  readonly run: RunRecord
  readonly parent: AgentRecord
  readonly drivers: ReadonlyMap<HarnessKind, CliDriver>
  readonly config: ResolvedRunConfig
  readonly runDir: string
  readonly profileHealth?: ProfileHealthTracker
  readonly customSynthesizer?: SwarmOrchestratorOptions['synthesizeChildren']
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}): Promise<readonly SpawnChildSpec[]> {
  if (params.signal?.aborted) {
    throw new OrchestratorError('INVALID_STATE', 'Child synthesis aborted')
  }

  const existingChildren = params.store.getAgentChildren(params.parent.id)
  const activeAgentsInRun = params.store.countActiveAgents(params.run.id)
  const remainingBudget = Math.max(0, params.run.maxAgents - activeAgentsInRun)
  const targetCount = Math.max(1, Math.min(params.run.branchFactor, remainingBudget))
  const findings = readAllChannelMessages(
    params.store,
    params.run.id,
    DEFAULT_CHANNEL_NAMES.findings,
  )
  const deadEnds = readAllChannelMessages(
    params.store,
    params.run.id,
    DEFAULT_CHANNEL_NAMES.deadEnds,
  )
  const prunedAgents = params.store.listAgents(params.run.id, { status: 'pruned' })
  const priorDeadEnds = collectRunPriorDeadEnds({
    deadEndMessages: deadEnds,
    prunedAgents,
  })

  const validate = (candidate: readonly SpawnChildSpec[]): boolean =>
    validateSpawnDiversity({
      run: params.run,
      parent: params.parent,
      activeAgentsInRun,
      existingChildren,
      priorDeadEnds,
      children: candidate,
    }).ok

  if (params.customSynthesizer !== undefined) {
    try {
      const custom = await params.customSynthesizer({
        run: params.run,
        parent: params.parent,
        existingChildren,
        findings,
        deadEnds,
      })
      if (params.signal?.aborted) {
        throw new OrchestratorError('INVALID_STATE', 'Child synthesis aborted')
      }
      if (validate(custom)) {
        return custom
      }
    } catch (error) {
      if (params.signal?.aborted) {
        throw error instanceof OrchestratorError
          ? error
          : new OrchestratorError('INVALID_STATE', 'Child synthesis aborted')
      }
      // Fall through to deterministic diverse fallback
    }
  } else {
    const parentProfile = resolveProfileForAgent(params.parent, params.config)
    const synthesizerProfile =
      params.profileHealth?.isUnhealthy(parentProfile.name) === true
        ? (params.config.pool.profiles.find(
            (candidate) =>
              !params.profileHealth?.isUnhealthy(candidate.name) &&
              params.drivers.has(candidate.harness),
          ) ?? parentProfile)
        : parentProfile
    const driver = params.drivers.get(synthesizerProfile.harness)
    if (driver !== undefined) {
      const promptText = buildSynthesizerPrompt({
        run: params.run,
        parent: params.parent,
        existingChildren,
        findings,
        deadEnds,
        targetCount,
      })
      const raw = await runDriverSynthesizerTurn({
        driver,
        profile: synthesizerProfile,
        run: params.run,
        parent: params.parent,
        config: params.config,
        promptText,
        runDir: params.runDir,
        timeoutMs: params.timeoutMs ?? DEFAULT_SYNTHESIZER_TIMEOUT_MS,
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
      })
      if (params.signal?.aborted) {
        throw new OrchestratorError('INVALID_STATE', 'Child synthesis aborted')
      }
      if (raw !== null) {
        const parsed = parseSynthesizerChildren(raw)
        if (parsed !== null && validate(parsed)) {
          return parsed
        }
      }
    }
  }

  if (params.signal?.aborted) {
    throw new OrchestratorError('INVALID_STATE', 'Child synthesis aborted')
  }

  return buildFallbackDiverseChildren({
    run: params.run,
    parent: params.parent,
    activeAgentsInRun,
    existingChildren,
    priorDeadEnds,
    targetCount,
  })
}

export async function completeRunFinalization(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly outcome: OrchestratorOutcome
  readonly stopReason: string
  readonly winningProposalId: string | null
  readonly promotionStrategy: RepoPromotionStrategy
  readonly outputDir?: string
  readonly overwritePromotion?: boolean
  readonly startedAtMs: number
  readonly nowMs: () => number
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
}): Promise<OrchestratorRunResult> {
  const { runId, store, workspaceManager, outcome, stopReason } = params
  const run = store.getRun(runId)
  if (run === null) {
    throw new OrchestratorError('RUN_NOT_FOUND', `Run "${runId}" missing during finalization`)
  }

  const winnerProposalId = params.winningProposalId ?? run.winnerProposalId
  const winnerProposal =
    outcome === 'solved' || outcome === 'accepted'
      ? winnerProposalId !== null
        ? store.getProposal(winnerProposalId)
        : null
      : null
  const winnerAgent = winnerProposal !== null ? store.getAgent(winnerProposal.agentId) : null

  const completedAt = nowIso(params.clock)
  const durationMs = Math.max(0, params.nowMs() - params.startedAtMs)

  let promotion: PromoteResult | null = null
  let reportPath: string | null = null

  if (outcome !== 'paused') {
    const finalized = await finalizeRunResult({
      store,
      workspaceManager,
      run,
      winnerProposal,
      winnerAgent,
      completedAt,
      durationMs,
      promotionStrategy: params.promotionStrategy,
      ...(params.outputDir !== undefined ? { outputDir: params.outputDir } : {}),
      ...(params.overwritePromotion === true ? { overwritePromotion: true } : {}),
    })
    promotion = finalized.promotion
    reportPath = finalized.reportPath

    const preserveIds = new Set<string>()
    if (winnerAgent !== null) {
      preserveIds.add(winnerAgent.id)
    }
    if (winnerProposal !== null && winnerProposal.sourceAgentId !== null) {
      preserveIds.add(winnerProposal.sourceAgentId)
    }
    if (outcome !== 'cancelled' && store.getAgent(LEAD_COORDINATOR_AGENT_ID) !== null) {
      preserveIds.add(LEAD_COORDINATOR_AGENT_ID)
    }

    await workspaceManager
      .cleanupRunWorkspaces({
        ...(preserveIds.size > 0 ? { preserveAgentIds: preserveIds } : {}),
        removeInternalRefs: true,
      })
      .catch(() => {})
  }

  const promotionTarget =
    promotion === null
      ? undefined
      : promotion.mode === 'repo'
        ? promotion.strategy === 'branch' && promotion.branchName !== null
          ? `branch ${promotion.branchName}`
          : promotion.strategy === 'patch'
            ? `patch ${promotion.patchPath}`
            : `report ${promotion.reportPath}`
        : `exported ${promotion.outputDir}`

  const promotionAgentId =
    winnerProposal !== null
      ? resolveProposalPromotionAgentId(winnerProposal)
      : (winnerAgent?.id ?? null)
  const composedFrom =
    promotionAgentId !== null ? collectComposedSourceBranches(store, runId, promotionAgentId) : []

  store.appendEvent({
    runId,
    agentId: winnerAgent?.id ?? null,
    kind: 'run_finished',
    payload: {
      outcome,
      stopReason,
      winnerProposalId: winnerProposal?.id ?? null,
      ...(winnerProposal !== null && winnerProposal.sourceAgentId !== null
        ? { sourceAgentId: winnerProposal.sourceAgentId }
        : {}),
      reportPath,
      durationMs,
      ...(composedFrom.length > 0 ? { composedFrom } : {}),
      ...(promotionTarget !== undefined ? { promotionTarget } : {}),
      ...(promotion?.mode === 'repo'
        ? {
            diffStats: {
              filesChanged: promotion.diffStats.filesChanged,
              insertions: promotion.diffStats.insertions,
              deletions: promotion.diffStats.deletions,
              files: promotion.diffStats.changedFiles,
            },
          }
        : {}),
    },
  })

  flushSqliteWal(store)

  const finalRun = store.getRun(runId) ?? run
  params.emit({
    type: 'run_finished',
    runId,
    timestamp: completedAt,
    outcome,
    run: finalRun,
    winnerProposalId: winnerProposal?.id ?? null,
    reportPath,
    stopReason,
  })

  return {
    run: finalRun,
    outcome,
    winnerProposal,
    winnerAgent,
    promotion,
    reportPath,
    stopReason,
    durationMs,
  }
}
