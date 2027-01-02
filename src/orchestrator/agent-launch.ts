import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AgentStartOptions, AgentTurnEvent } from '@/adapters/driver'
import {
  isFatalProviderError,
  isUnfencedHtmlErrorPayload,
  summarizeErrorMessage,
} from '@/adapters/error-summary'
import { getEnvPath, mergeEnvRecords, prependEnvPath } from '@/adapters/path-utils'
import {
  normalizeToolCallStreamPayload,
  normalizeToolResultStreamPayload,
} from '@/adapters/tool-summary'
import type { ResolvedRunConfig } from '@/config/loader'
import { postLeadConversationalReply } from '@/orchestrator/conversation'
import { buildWorkerInitialPrompt, buildWorkerSystemPrompt } from '@/orchestrator/prompts'
import type { MessageRouter } from '@/orchestrator/router'
import type { OrchestratorEvent } from '@/orchestrator/types'
import type { SwarmWatchdog, WatchdogStallDecision } from '@/orchestrator/watchdog'
import {
  DEFAULT_CHANNEL_NAMES,
  LEAD_COORDINATOR_AGENT_ID,
  loadProjectMemory,
  TERMINAL_AGENT_STATUSES,
  nowIso,
  type AgentRecord,
  type Clock,
  type LoadedProjectMemory,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import type { WorkspaceManager } from '@/workspace/manager'

export interface BuildChildAgentEnvParams {
  readonly runId: string
  readonly agent: AgentRecord
  readonly sharedDir: string
  readonly agentSharedDir: string
  readonly dbPath: string
  readonly workspaceEnv?: Readonly<Record<string, string>>
  readonly extraEnv?: Readonly<Record<string, string>>
  readonly ctlBinDir?: string
}

export function buildChildAgentEnv(params: BuildChildAgentEnvParams): Record<string, string> {
  const mergedOverrides = mergeEnvRecords(params.workspaceEnv ?? {}, params.extraEnv)
  const env: Record<string, string> = {
    SPRAWL_WORKSPACE_PATH: params.agent.workspacePath,
    SPRAWL_SHARED_DIR: params.sharedDir,
    SPRAWL_AGENT_SHARED_DIR: params.agentSharedDir,
    ...mergedOverrides,
    SPRAWL_RUN_ID: params.runId,
    SPRAWL_AGENT_ID: params.agent.id,
    SPRAWL_DB_PATH: params.dbPath,
  }

  if (params.ctlBinDir !== undefined && params.ctlBinDir.length > 0) {
    const existingEnvPath = getEnvPath(env)
    if (existingEnvPath === undefined) {
      const ambientPath = getEnvPath(process.env)
      if (ambientPath !== undefined) {
        env['PATH'] = ambientPath
      }
    }
    prependEnvPath(env, params.ctlBinDir)
  }

  return env
}

export interface PrepareFreshAgentStartOptionsParams {
  readonly runId: string
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly config: ResolvedRunConfig
  readonly router: MessageRouter
  readonly run: RunRecord
  readonly agent: AgentRecord
  readonly resumed: boolean
  readonly isWake: boolean
  readonly mcpEndpointUrl: string
  readonly stopGraceMs: number
  readonly ctlBinDir?: string
  readonly extraEnv?: Readonly<Record<string, string>>
}

export type PrepareFreshAgentStartOptionsResult =
  | { readonly kind: 'no_pending_work' }
  | { readonly kind: 'ready'; readonly startOptions: AgentStartOptions }

export function prepareFreshAgentStartOptions(
  params: PrepareFreshAgentStartOptionsParams,
): PrepareFreshAgentStartOptionsResult {
  const { runId, store, workspaceManager, config, router, run, agent } = params
  const parent = agent.parentId !== null ? store.getAgent(agent.parentId) : null
  const findingsChannel = store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.findings)
  const deadEndsChannel = store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.deadEnds)
  const findings =
    findingsChannel !== null
      ? store.readMessages({
          agentId: agent.id,
          channelId: findingsChannel.id,
          unreadOnly: false,
          advanceWatermark: false,
        }).messages
      : []
  const deadEnds =
    deadEndsChannel !== null
      ? store.readMessages({
          agentId: agent.id,
          channelId: deadEndsChannel.id,
          unreadOnly: false,
          advanceWatermark: false,
        }).messages
      : []

  let initialPrompt: string
  if (params.isWake) {
    const digest = router.drainWakeDigest(agent.id)
    if (digest.action !== 'send_turn') {
      return { kind: 'no_pending_work' }
    }
    initialPrompt = digest.message
  } else {
    let projectMemory: LoadedProjectMemory | null = null
    try {
      const loaded = loadProjectMemory(run.rootPath)
      if (loaded.exists) {
        projectMemory = loaded
      }
    } catch {
      // Do not fail agent startup if a user hand-edited .sprawl/memory.json into an invalid state.
      projectMemory = null
    }

    const seededElites = store.resolveSeededElitesForAgent(runId, agent.id)

    initialPrompt = buildWorkerInitialPrompt({
      run,
      agent,
      parent,
      findings,
      deadEnds,
      projectMemory,
      ...(seededElites.length > 0 ? { seededElites } : {}),
      resumed: params.resumed,
    })
    // If pending direct prompts arrived before initial launch (e.g. human steering on resume), append them.
    const pending = router.drainWakeDigest(agent.id)
    if (pending.action === 'send_turn') {
      initialPrompt = `${initialPrompt}\n\n${pending.message}`
    }
  }

  const workspace = workspaceManager.getAgentWorkspace(agent.id)
  const agentSharedDir =
    workspace?.agentSharedDir ?? join(workspaceManager.directories.sharedDir, agent.id)
  const systemPrompt = buildWorkerSystemPrompt({
    run,
    agent,
    parent,
    sharedDir: workspaceManager.directories.sharedDir,
    agentSharedDir,
  })

  const env = buildChildAgentEnv({
    runId,
    agent,
    sharedDir: workspaceManager.directories.sharedDir,
    agentSharedDir,
    dbPath: store.dbPath,
    ...(workspace?.env !== undefined ? { workspaceEnv: workspace.env } : {}),
    ...(params.extraEnv !== undefined ? { extraEnv: params.extraEnv } : {}),
    ...(params.ctlBinDir !== undefined ? { ctlBinDir: params.ctlBinDir } : {}),
  })

  return {
    kind: 'ready',
    startOptions: {
      agentId: agent.id,
      runId,
      workspacePath: agent.workspacePath,
      systemPrompt,
      initialPrompt,
      mcpEndpointUrl: params.mcpEndpointUrl,
      env,
      sandbox: config.sandbox,
      runDir: workspaceManager.directories.runDir,
      stopGraceMs: params.stopGraceMs,
      ...(agent.cliSessionId !== null ? { resumeSessionId: agent.cliSessionId } : {}),
    },
  }
}

export interface NormalizedAgentUsage {
  readonly tokensIn: number
  readonly tokensOut: number
  readonly costUsd: number
}

export function normalizeAgentUsageEvent(
  event: Pick<AgentTurnEvent, 'tokensIn' | 'tokensOut' | 'costUsd'>,
): NormalizedAgentUsage {
  const tokensIn =
    event.tokensIn !== undefined && Number.isInteger(event.tokensIn) && event.tokensIn >= 0
      ? event.tokensIn
      : 0
  const tokensOut =
    event.tokensOut !== undefined && Number.isInteger(event.tokensOut) && event.tokensOut >= 0
      ? event.tokensOut
      : 0
  const costUsd =
    event.costUsd !== undefined && Number.isFinite(event.costUsd) && event.costUsd >= 0
      ? event.costUsd
      : 0
  return { tokensIn, tokensOut, costUsd }
}

export interface AgentTurnAccumulator {
  hadError: boolean
  rawError: string | null
  sanitizedError: string | null
  sawHtmlPayload: boolean
  sawCodeFence: boolean
  usedTools: boolean
  prefixText: string
  assistantText: string
  tokensOut: number
  producedOutput: boolean
  proposalsBeforeTurn: number
  lastRootMessageIdBeforeTurn: number
}

export function createAgentTurnAccumulator(): AgentTurnAccumulator {
  return {
    hadError: false,
    rawError: null,
    sanitizedError: null,
    sawHtmlPayload: false,
    sawCodeFence: false,
    usedTools: false,
    prefixText: '',
    assistantText: '',
    tokensOut: 0,
    producedOutput: false,
    proposalsBeforeTurn: 0,
    lastRootMessageIdBeforeTurn: 0,
  }
}

export function resetAgentTurnAccumulator(
  acc: AgentTurnAccumulator,
  baselines?: {
    readonly proposalsBeforeTurn: number
    readonly lastRootMessageIdBeforeTurn: number
  },
): void {
  acc.hadError = false
  acc.rawError = null
  acc.sanitizedError = null
  acc.sawHtmlPayload = false
  acc.sawCodeFence = false
  acc.usedTools = false
  acc.prefixText = ''
  acc.assistantText = ''
  acc.tokensOut = 0
  acc.producedOutput = false
  if (baselines !== undefined) {
    acc.proposalsBeforeTurn = baselines.proposalsBeforeTurn
    acc.lastRootMessageIdBeforeTurn = baselines.lastRootMessageIdBeforeTurn
  }
}

export function isZeroTokenProviderTurnError(acc: AgentTurnAccumulator): boolean {
  return (
    acc.hadError &&
    acc.tokensOut === 0 &&
    (!acc.producedOutput ||
      (!acc.usedTools && acc.rawError !== null && isFatalProviderError(acc.rawError)))
  )
}

export type TurnTextDisposition =
  | { readonly kind: 'ignore' }
  | { readonly kind: 'html_error'; readonly detail: string }
  | { readonly kind: 'text'; readonly hasNonWhitespace: boolean }

export function classifyTurnTextChunk(
  acc: AgentTurnAccumulator,
  text: string,
): TurnTextDisposition {
  if (acc.sawHtmlPayload && acc.tokensOut === 0 && !acc.usedTools) {
    const combined = `${acc.rawError ?? ''}${text}`
    const detail = summarizeErrorMessage(combined)
    acc.rawError = combined
    acc.sanitizedError = detail
    return { kind: 'ignore' }
  }

  if (text.includes('```')) {
    acc.sawCodeFence = true
  }

  const htmlCandidate = acc.prefixText.length > 0 ? `${acc.prefixText}${text}` : text
  if (
    acc.tokensOut === 0 &&
    !acc.usedTools &&
    !acc.sawCodeFence &&
    isUnfencedHtmlErrorPayload(htmlCandidate)
  ) {
    const detail = summarizeErrorMessage(htmlCandidate)
    acc.sawHtmlPayload = true
    acc.producedOutput = false
    acc.prefixText = ''
    acc.assistantText = ''
    acc.hadError = true
    acc.rawError = htmlCandidate
    acc.sanitizedError = detail
    return { kind: 'html_error', detail }
  }

  acc.assistantText += text
  const hasNonWhitespace = text.trim().length > 0
  if (hasNonWhitespace) {
    acc.producedOutput = true
    if (acc.tokensOut === 0 && !acc.usedTools && acc.prefixText.length < 160) {
      acc.prefixText += text
    }
  }
  return { kind: 'text', hasNonWhitespace }
}

export function captureLeadTurnBaselines(
  store: SprawlStore,
  runId: string,
  agentId: string,
): { readonly proposalsBeforeTurn: number; readonly lastRootMessageIdBeforeTurn: number } {
  if (agentId !== LEAD_COORDINATOR_AGENT_ID || !store.isOpen) {
    return { proposalsBeforeTurn: 0, lastRootMessageIdBeforeTurn: 0 }
  }
  const proposalsBeforeTurn = store.listProposals(runId, { agentId }).length
  const rootChannel =
    store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.rootScoped) ??
    store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.global)
  let lastRootMessageIdBeforeTurn = 0
  if (rootChannel !== null) {
    const messages = store.listChannelMessages(runId, rootChannel.id)
    lastRootMessageIdBeforeTurn = messages[messages.length - 1]?.id ?? 0
  }
  return { proposalsBeforeTurn, lastRootMessageIdBeforeTurn }
}

/**
 * Processes streaming output events (`text`, `tool_call`, `tool_result`, `error`),
 * updating `turnState` and emitting normalized `agent_output` events.
 * Returns `true` if the event was handled.
 */
export function handleAgentStreamOutputEvent(params: {
  readonly runId: string
  readonly agentId: string
  readonly event: AgentTurnEvent
  readonly turnState: AgentTurnAccumulator
  readonly currentTurnNumber: number
  readonly clock?: Clock
  readonly setLastError: (detail: string | null) => void
  readonly recordActivity: () => void
  readonly emit: (event: OrchestratorEvent) => void
}): boolean {
  const {
    runId,
    agentId,
    event,
    turnState,
    currentTurnNumber,
    clock,
    setLastError,
    recordActivity,
    emit,
  } = params

  if (event.type === 'text') {
    if (event.text !== undefined && event.text.length > 0) {
      const disposition = classifyTurnTextChunk(turnState, event.text)
      if (disposition.kind === 'ignore') {
        setLastError(turnState.sanitizedError)
        return true
      }
      if (disposition.kind === 'html_error') {
        setLastError(disposition.detail)
        emit({
          type: 'agent_output',
          runId,
          timestamp: nowIso(clock),
          agentId,
          kind: 'error',
          text: disposition.detail,
          turnNumber: currentTurnNumber,
        })
        return true
      }
      if (disposition.hasNonWhitespace) {
        recordActivity()
      }
      emit({
        type: 'agent_output',
        runId,
        timestamp: nowIso(clock),
        agentId,
        kind: 'text',
        text: event.text,
        turnNumber: currentTurnNumber,
      })
    }
    return true
  }

  if (event.type === 'tool_call') {
    turnState.producedOutput = true
    turnState.usedTools = true
    recordActivity()
    const normalizedCall = normalizeToolCallStreamPayload({
      ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
      ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
      ...(event.toolArgs !== undefined ? { toolArgs: event.toolArgs } : {}),
      ...(event.text !== undefined ? { fallbackText: event.text } : {}),
    })
    emit({
      type: 'agent_output',
      runId,
      timestamp: nowIso(clock),
      agentId,
      kind: 'tool_call',
      ...normalizedCall,
      turnNumber: currentTurnNumber,
    })
    return true
  }

  if (event.type === 'tool_result') {
    turnState.producedOutput = true
    turnState.usedTools = true
    recordActivity()
    const normalizedResult = normalizeToolResultStreamPayload({
      ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
      ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
      ...(event.toolOutput !== undefined ? { toolOutput: event.toolOutput } : {}),
      ...(event.text !== undefined ? { text: event.text } : {}),
      ...(event.isError !== undefined ? { isError: event.isError } : {}),
    })
    emit({
      type: 'agent_output',
      runId,
      timestamp: nowIso(clock),
      agentId,
      kind: 'tool_result',
      ...normalizedResult,
      turnNumber: currentTurnNumber,
    })
    return true
  }

  if (event.type === 'error') {
    const rawDetail = event.text ?? 'Agent driver emitted an error event'
    const detail = summarizeErrorMessage(rawDetail)
    setLastError(detail)
    turnState.hadError = true
    turnState.rawError = rawDetail
    turnState.sanitizedError = detail
    emit({
      type: 'agent_output',
      runId,
      timestamp: nowIso(clock),
      agentId,
      kind: 'error',
      text: detail,
      turnNumber: currentTurnNumber,
    })
    return true
  }

  return false
}

export function enqueueAgentEventLog(params: {
  readonly logsDir: string
  readonly agentId: string
  readonly event: AgentTurnEvent
  readonly logWrites: Map<string, Promise<void>>
  readonly clock?: Clock
}): void {
  const logPath = join(params.logsDir, `${params.agentId}.jsonl`)
  const line = `${JSON.stringify({ timestamp: nowIso(params.clock), ...params.event })}\n`
  const previous = params.logWrites.get(params.agentId) ?? Promise.resolve()
  const next = previous
    .then(async () => {
      await mkdir(dirname(logPath), { recursive: true })
      await appendFile(logPath, line, 'utf8')
    })
    .catch(() => {
      // Best-effort log persistence; never crash agent loop on log IO failure.
    })
  params.logWrites.set(params.agentId, next)
}

export function persistAgentFailure(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly agentId: string
  readonly detail: string
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
}): { readonly failed: AgentRecord; readonly sanitizedDetail: string } | null {
  const fresh = params.store.getAgent(params.agentId)
  if (fresh === null || TERMINAL_AGENT_STATUSES.has(fresh.status)) {
    return null
  }
  const sanitizedDetail = summarizeErrorMessage(params.detail)
  const previousStatus = fresh.status
  const failed = params.store.transitionAgentStatus(fresh.id, 'failed')
  params.store.appendEvent({
    runId: params.runId,
    agentId: fresh.id,
    kind: 'agent_failed',
    payload: { reason: sanitizedDetail, previousStatus },
  })
  params.emit({
    type: 'agent_status_changed',
    runId: params.runId,
    timestamp: nowIso(params.clock),
    agent: failed,
    previousStatus,
  })
  return { failed, sanitizedDetail }
}

export function evaluateZeroTokenProviderOutcome(params: {
  readonly agentId: string
  readonly consecutiveZeroTokenErrors: Map<string, number>
  readonly limit: number
  readonly rawError: string | null
  readonly sanitizedError: string | null
}): { readonly shouldFastFail: boolean; readonly failDetail: string } {
  const consecutive = (params.consecutiveZeroTokenErrors.get(params.agentId) ?? 0) + 1
  params.consecutiveZeroTokenErrors.set(params.agentId, consecutive)
  const fatal = params.rawError !== null && isFatalProviderError(params.rawError)
  const shouldFastFail = fatal || consecutive >= params.limit
  const failDetail = fatal
    ? `Provider fatal error (0 tokens): ${params.sanitizedError ?? 'unknown error'}`
    : `Consecutive zero-token provider errors (${String(consecutive)}): ${params.sanitizedError ?? 'unknown error'}`
  return { shouldFastFail, failDetail }
}

export function formatNonZeroExitDetail(exitCode: number, lastError: string | null): string {
  return lastError !== null
    ? summarizeErrorMessage(`CLI exited with code ${String(exitCode)}: ${lastError}`)
    : `CLI exited unexpectedly with code ${String(exitCode)}`
}

export function transitionAgentSleepingForIdle(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly agent: AgentRecord
  readonly releaseSlot: () => void
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
}): void {
  let updated: AgentRecord | null = null
  let previousStatus: AgentRecord['status'] | null = null
  if (params.agent.status !== 'sleeping' && !TERMINAL_AGENT_STATUSES.has(params.agent.status)) {
    previousStatus = params.agent.status
    updated = params.store.transitionAgentStatus(params.agent.id, 'sleeping', {
      force: previousStatus === 'queued',
    })
  }
  params.releaseSlot()
  if (updated !== null && previousStatus !== null) {
    params.emit({
      type: 'agent_status_changed',
      runId: params.runId,
      timestamp: nowIso(params.clock),
      agent: updated,
      previousStatus,
    })
  }
}

export function finalizeTurnStallState(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly router: MessageRouter
  readonly agentId: string
  readonly isExpanding: boolean
  readonly stallAction: string
  readonly releaseSlot: () => void
  readonly onAgentSlept: (agent: AgentRecord) => void
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
}): 'continue_turn' | 'continue_loop' | 'return_loop' {
  const afterStall = params.store.getAgent(params.agentId)
  if (
    afterStall !== null &&
    !TERMINAL_AGENT_STATUSES.has(afterStall.status) &&
    afterStall.status !== 'sleeping' &&
    !params.isExpanding &&
    params.stallAction !== 'wake_parent'
  ) {
    return 'continue_turn'
  }
  let latest = afterStall
  let previousStatus: AgentRecord['status'] | null = null
  if (latest !== null && latest.status === 'running') {
    previousStatus = latest.status
    latest = params.store.transitionAgentStatus(params.agentId, 'sleeping')
  }
  params.router.markTurnEnded(params.agentId)
  params.releaseSlot()
  if (latest !== null && previousStatus !== null) {
    params.emit({
      type: 'agent_status_changed',
      runId: params.runId,
      timestamp: nowIso(params.clock),
      agent: latest,
      previousStatus,
    })
  }
  if (latest?.status === 'sleeping') {
    params.onAgentSlept(latest)
  }
  return latest === null || TERMINAL_AGENT_STATUSES.has(latest.status)
    ? 'return_loop'
    : 'continue_loop'
}

export interface AgentTurnCompletedInfo {
  readonly agentId: string
  readonly hadError: boolean
  readonly spawnedInTurn: boolean
  readonly proposedInTurn: boolean
  readonly hasPendingUserQuestion: boolean
}

export function recordCompletedTurnEffects(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly agentId: string
  readonly updated: AgentRecord
  readonly profileName: string
  readonly hadError: boolean
  readonly turnReplyText: string
  readonly proposalsBeforeTurn: number
  readonly lastRootMessageIdBeforeTurn: number
  readonly consecutiveZeroTokenErrors: Map<string, number>
  readonly profileHealth?: { readonly recordSuccess: (profileName: string) => void }
  readonly onTurnCompleted?: (info: AgentTurnCompletedInfo) => void
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
}): void {
  const proposedInTurn =
    params.agentId === LEAD_COORDINATOR_AGENT_ID &&
    params.store.listProposals(params.runId, { agentId: params.agentId }).length >
      params.proposalsBeforeTurn
  if (!params.hadError) {
    params.consecutiveZeroTokenErrors.delete(params.agentId)
    params.profileHealth?.recordSuccess(params.profileName)
    if (
      params.agentId === LEAD_COORDINATOR_AGENT_ID &&
      params.turnReplyText.trim().length > 0 &&
      !proposedInTurn
    ) {
      postLeadConversationalReply({
        runId: params.runId,
        store: params.store,
        agent: params.updated,
        replyText: params.turnReplyText,
        turnNumber: params.updated.turnCount,
        lastChannelMessageIdBeforeTurn: params.lastRootMessageIdBeforeTurn,
        ...(params.clock !== undefined ? { clock: params.clock } : {}),
        emit: params.emit,
      })
    }
  }
  params.onTurnCompleted?.({
    agentId: params.agentId,
    hadError: params.hadError,
    spawnedInTurn: params.router.didSpawnChildrenInTurn(params.agentId),
    proposedInTurn,
    hasPendingUserQuestion: params.watchdog.hasPendingUserQuestion(),
  })
}

export function resolveTurnBoundaryDecision(params: {
  readonly agentId: string
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
}): ReturnType<MessageRouter['onTurnComplete']> {
  if (params.agentId === LEAD_COORDINATOR_AGENT_ID && params.watchdog.hasPendingUserQuestion()) {
    params.router.markTurnEnded(params.agentId)
    return { action: 'sleep' }
  }
  return params.router.onTurnComplete(params.agentId)
}

export function transitionPostTurnToSleep(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly router: MessageRouter
  readonly agentId: string
  readonly releaseSlot: () => void
  readonly onScheduleWake: (agentId: string, reason: string, priority: number) => void
  readonly onWakeIfAllChildrenTerminal?: (agent: AgentRecord) => boolean
  readonly onAgentSlept: (agent: AgentRecord) => void
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
}): boolean {
  const currentAgent = params.store.getAgent(params.agentId)
  if (currentAgent === null || TERMINAL_AGENT_STATUSES.has(currentAgent.status)) {
    params.releaseSlot()
    return false
  }
  const previousStatus = currentAgent.status
  const sleptAgent =
    previousStatus === 'sleeping'
      ? currentAgent
      : params.store.transitionAgentStatus(params.agentId, 'sleeping')
  params.releaseSlot()
  if (previousStatus !== 'sleeping') {
    params.emit({
      type: 'agent_status_changed',
      runId: params.runId,
      timestamp: nowIso(params.clock),
      agent: sleptAgent,
      previousStatus,
    })
  }
  const wokeForAllChildren = params.onWakeIfAllChildrenTerminal?.(sleptAgent) === true
  if (!wokeForAllChildren && params.router.hasPendingWork(params.agentId)) {
    params.onScheduleWake(params.agentId, 'unread_after_yield', 8)
  }
  params.onAgentSlept(sleptAgent)
  return true
}

export async function finalizeZeroTokenProviderError(params: {
  readonly agentId: string
  readonly profileName: string
  readonly consecutiveZeroTokenErrors: Map<string, number>
  readonly limit: number
  readonly rawError: string | null
  readonly sanitizedError: string | null
  readonly profileHealth:
    | {
        readonly recordProviderFailure: (
          profileName: string,
          details: { readonly fatal: boolean; readonly reason: string },
        ) => void
      }
    | undefined
  readonly markStopRequested: () => void
  readonly stopHandle: () => Promise<void>
  readonly detachSession: () => void
  readonly markTurnEnded: () => void
  readonly releaseSlot: () => void
  readonly isRunActive: () => boolean
  readonly store: SprawlStore
  readonly failAgent: (agent: AgentRecord, detail: string) => Promise<void>
}): Promise<boolean> {
  const { shouldFastFail, failDetail } = evaluateZeroTokenProviderOutcome({
    agentId: params.agentId,
    consecutiveZeroTokenErrors: params.consecutiveZeroTokenErrors,
    limit: params.limit,
    rawError: params.rawError,
    sanitizedError: params.sanitizedError,
  })
  params.profileHealth?.recordProviderFailure(params.profileName, {
    fatal: shouldFastFail,
    reason: params.sanitizedError ?? 'Zero-token provider error',
  })
  if (!shouldFastFail) {
    return false
  }
  params.markStopRequested()
  await params.stopHandle()
  params.detachSession()
  params.markTurnEnded()
  params.releaseSlot()
  if (!params.isRunActive()) {
    return true
  }
  const freshAgent = params.store.getAgent(params.agentId)
  if (freshAgent !== null && !TERMINAL_AGENT_STATUSES.has(freshAgent.status)) {
    await params.failAgent(freshAgent, failDetail)
  }
  return true
}

export async function finalizeNonZeroSessionExit(params: {
  readonly entry: { readonly profile: { readonly name: string }; readonly lastError: string | null }
  readonly normalizedExitCode: number
  readonly sessionTokensOut: number
  readonly profileHealth:
    | {
        readonly recordProviderFailure: (
          profileName: string,
          details: { readonly fatal: boolean; readonly reason: string },
        ) => void
      }
    | undefined
  readonly stopHandle: () => Promise<void>
  readonly detachSession: () => void
  readonly markTurnEnded: () => void
  readonly releaseSlot: () => void
  readonly isRunActive: () => boolean
  readonly failAgent: (detail: string) => Promise<void>
}): Promise<void> {
  const detail = formatNonZeroExitDetail(params.normalizedExitCode, params.entry.lastError)
  if (params.sessionTokensOut === 0) {
    params.profileHealth?.recordProviderFailure(params.entry.profile.name, {
      fatal: true,
      reason: detail,
    })
  }
  await params.stopHandle()
  params.detachSession()
  params.markTurnEnded()
  params.releaseSlot()
  if (!params.isRunActive()) {
    return
  }
  await params.failAgent(detail)
}

export async function finalizeCleanSessionExit(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly currentAgent: AgentRecord
  readonly pendingStarts: ReadonlySet<string>
  readonly detachSession: () => void
  readonly releaseSlot: () => void
  readonly onScheduleWake: (agentId: string, reason: string, priority: number) => void
  readonly onWakeIfAllChildrenTerminal?: (agent: AgentRecord) => boolean
  readonly onStallDetected: (decision: WatchdogStallDecision) => Promise<void>
  readonly onAgentSlept: (agent: AgentRecord) => void
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
}): Promise<void> {
  const { agentId } = { agentId: params.currentAgent.id }
  const previousStatus = params.currentAgent.status
  const sleepingAgent =
    previousStatus === 'running'
      ? params.store.transitionAgentStatus(agentId, 'sleeping')
      : params.currentAgent
  params.detachSession()
  params.router.markTurnEnded(agentId)
  params.releaseSlot()
  if (previousStatus === 'running') {
    params.emit({
      type: 'agent_status_changed',
      runId: params.runId,
      timestamp: nowIso(params.clock),
      agent: sleepingAgent,
      previousStatus,
    })
  }
  if (params.pendingStarts.has(agentId)) {
    return
  }
  if (params.onWakeIfAllChildrenTerminal?.(sleepingAgent) === true) {
    return
  }
  if (params.router.hasPendingWork(agentId)) {
    params.onScheduleWake(agentId, 'unread_after_clean_exit', 8)
    return
  }
  const cleanExitStall = params.watchdog.evaluateCleanExit(agentId)
  if (cleanExitStall !== null) {
    await params.onStallDetected(cleanExitStall)
    return
  }
  params.onAgentSlept(sleepingAgent)
}

export class CompletedSessionTimerRegistry<
  TEntry extends { readonly exited: boolean; readonly stopRequested: boolean },
> {
  private readonly timers = new Map<
    string,
    { readonly entry: TEntry; readonly timer: ReturnType<typeof setTimeout> }
  >()

  schedule(params: {
    readonly agentId: string
    readonly entry: TEntry
    readonly graceMs: number
    readonly isCurrent: () => boolean
    readonly isTerminal: () => boolean
    readonly onExpire: () => void
  }): void {
    const existing = this.timers.get(params.agentId)
    if (existing !== undefined && existing.entry === params.entry) {
      return
    }
    if (existing !== undefined) {
      clearTimeout(existing.timer)
    }
    const timer = setTimeout(() => {
      const currentTimer = this.timers.get(params.agentId)
      if (currentTimer?.entry !== params.entry) {
        return
      }
      this.timers.delete(params.agentId)
      if (!params.isCurrent() || params.entry.exited || params.entry.stopRequested) {
        return
      }
      if (!params.isTerminal()) {
        return
      }
      params.onExpire()
    }, params.graceMs)
    timer.unref()
    this.timers.set(params.agentId, { entry: params.entry, timer })
  }

  clear(agentId: string, entry?: TEntry): void {
    const existing = this.timers.get(agentId)
    if (existing === undefined || (entry !== undefined && existing.entry !== entry)) {
      return
    }
    clearTimeout(existing.timer)
    this.timers.delete(agentId)
  }

  clearAll(): void {
    for (const existing of this.timers.values()) {
      clearTimeout(existing.timer)
    }
    this.timers.clear()
  }
}
