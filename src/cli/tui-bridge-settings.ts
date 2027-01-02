import {
  buildLiveCompletionSummary,
  hydratePersistedDeliverableSummary,
} from '@/cli/tui-projection'
import {
  formatDurationMs,
  saveGlobalTheme,
  saveScopedRunConfig,
  type ConfigFile,
  type ConfigScope,
  type ResolvedRunConfig,
} from '@/config/index'
import type { OrchestratorRunResult } from '@/orchestrator/index'
import {
  collectComposedSourceBranches,
  resolveProposalPromotionAgentId,
  type RunDirectory,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import {
  areUpdateNoticesEqual,
  type ChannelMessageView,
  type CompletionSummaryView,
  type ExposureState,
  type ExposureThemeMode,
  type LiveSettingsState,
  type StreamEntryView,
  type UpdateNoticeView,
  type UrgencyBannerView,
} from '@/tui/index'
import type { PassiveUpdateNotice } from '@/updater/index'

export { areUpdateNoticesEqual }

export function toUpdateNoticeView(notice: PassiveUpdateNotice | null): UpdateNoticeView | null {
  if (notice === null) {
    return null
  }
  return {
    kind: notice.kind,
    version: notice.version,
  }
}

export function pushBoundedLocalNotice(
  notices: ChannelMessageView[],
  message: ChannelMessageView,
  maxNotices = 20,
): void {
  notices.push(message)
  if (notices.length > maxNotices) {
    notices.splice(0, notices.length - maxNotices)
  }
}

export function removeEchoById(echoes: ChannelMessageView[], echoId: number): void {
  const idx = echoes.findIndex((entry) => entry.id === echoId)
  if (idx !== -1) {
    echoes.splice(idx, 1)
  }
}

export function reconcileEchoByBody(echoes: ChannelMessageView[], body: string): void {
  const trimmed = body.trim()
  const idx = echoes.findIndex((entry) => entry.body.trim() === trimmed)
  if (idx !== -1) {
    echoes.splice(idx, 1)
  }
}

export function buildBridgeCompletionSummary(
  store: SprawlStore,
  result: OrchestratorRunResult,
  runDir?: RunDirectory,
): CompletionSummaryView {
  const outcome: CompletionSummaryView['outcome'] =
    result.outcome === 'solved' || result.outcome === 'accepted'
      ? 'completed'
      : result.outcome === 'paused'
        ? 'paused'
        : result.outcome === 'cancelled'
          ? 'cancelled'
          : 'failed'
  const promotionSourceId =
    result.winnerProposal !== null
      ? resolveProposalPromotionAgentId(result.winnerProposal)
      : (result.winnerAgent?.id ?? null)
  const composedFrom =
    store.isOpen && promotionSourceId !== null
      ? collectComposedSourceBranches(store, result.run.id, promotionSourceId)
      : []
  const liveSummary = buildLiveCompletionSummary({
    runId: result.run.id,
    outcome,
    winnerAgent: result.winnerAgent,
    winnerProposal: result.winnerProposal,
    promotion: result.promotion,
    reportPath: result.reportPath,
    ...(composedFrom.length > 0 ? { composedFrom } : {}),
    message: result.stopReason,
  })
  if (result.promotion !== null || !store.isOpen) {
    return liveSummary
  }
  const hydrated = hydratePersistedDeliverableSummary({
    store,
    run: result.run,
    winnerProposal: result.winnerProposal,
    ...(runDir !== undefined ? { runDir } : {}),
    includeTerminalWithoutDeliverable: true,
  })
  if (hydrated === null) {
    return liveSummary
  }
  return {
    ...hydrated,
    ...liveSummary,
    ...(liveSummary.promotionTarget === undefined && hydrated.promotionTarget !== undefined
      ? { promotionTarget: hydrated.promotionTarget }
      : {}),
    ...(liveSummary.diffStats === undefined && hydrated.diffStats !== undefined
      ? { diffStats: hydrated.diffStats }
      : {}),
    ...(liveSummary.reportPath === undefined && hydrated.reportPath !== undefined
      ? { reportPath: hydrated.reportPath }
      : {}),
    ...(liveSummary.composedFrom === undefined && hydrated.composedFrom !== undefined
      ? { composedFrom: hydrated.composedFrom }
      : {}),
    ...(liveSummary.promotedFrom === undefined && hydrated.promotedFrom !== undefined
      ? { promotedFrom: hydrated.promotedFrom }
      : {}),
  }
}

export function buildBootingExposureState(params: {
  readonly runId: string
  readonly elapsedLabel: string
  readonly streamEntries: readonly StreamEntryView[]
  readonly completion: CompletionSummaryView | null
  readonly canReturnToLauncher: boolean
  readonly updateNotice?: UpdateNoticeView | null
}): ExposureState {
  return {
    runId: params.runId,
    mode: 'non-repo',
    status: 'booting',
    branchFactor: 3,
    activeSlots: 0,
    maxConcurrent: 6,
    totalNodes: 0,
    liveNodes: 0,
    maxAgents: 20,
    currentDepth: 0,
    maxDepth: 3,
    elapsedLabel: params.elapsedLabel,
    agents: [],
    channelMessages: [],
    findings: [],
    deadEnds: [],
    streamEntries: [...params.streamEntries],
    completion: params.completion,
    ...(params.canReturnToLauncher ? { canReturnToLauncher: true } : {}),
    ...(params.updateNotice !== undefined && params.updateNotice !== null
      ? { updateNotice: params.updateNotice }
      : {}),
  }
}

export interface BridgeCapState {
  hardCapsReached: boolean
  agentCapLiveCount: number | null
}

export function createBridgeCapState(): BridgeCapState {
  return { hardCapsReached: false, agentCapLiveCount: null }
}

export function recordBridgeCapReached(
  state: BridgeCapState,
  cap: 'max_depth' | 'max_agents' | 'max_time' | 'max_cost',
  liveWorkers: number,
): void {
  if (cap === 'max_agents') {
    state.agentCapLiveCount = liveWorkers
  } else if (cap !== 'max_depth') {
    state.hardCapsReached = true
  }
}

export function resolveBridgeCapsReached(
  state: BridgeCapState,
  liveWorkers: number,
  maxAgents: number,
): boolean {
  if (
    state.agentCapLiveCount !== null &&
    liveWorkers < maxAgents &&
    liveWorkers < state.agentCapLiveCount
  ) {
    state.agentCapLiveCount = null
  }
  return state.hardCapsReached || state.agentCapLiveCount !== null || liveWorkers >= maxAgents
}

export function buildStallUrgencyBanner(
  stalledAgents: ReadonlyMap<string, { readonly reason: string; readonly spawnCount: number }>,
): UrgencyBannerView | null {
  const firstStalled = stalledAgents.entries().next().value
  if (firstStalled === undefined) {
    return null
  }
  const [stalledAgentId, stallInfo] = firstStalled
  return {
    kind: 'critical_stall',
    agentId: stalledAgentId,
    summary:
      stallInfo.spawnCount > 0
        ? `Stall (${stallInfo.reason}) → spawning N=${String(stallInfo.spawnCount)}`
        : `Branch stalled (${stallInfo.reason})`,
  }
}

export function buildBridgeLiveSettingsState(params: {
  readonly run: RunRecord
  readonly config: ResolvedRunConfig | undefined
  readonly guardrailMaxTimeOverride: number | null | undefined
  readonly guardrailMaxCostOverride: number | null | undefined
  readonly readPersistedOptionalCap: (
    persisted: Readonly<Record<string, unknown>>,
    key: string,
    fallback: number | undefined,
  ) => number | undefined
  readonly theme: ExposureThemeMode
}): LiveSettingsState {
  const { run, config, guardrailMaxTimeOverride, guardrailMaxCostOverride, theme } = params
  const hasPersistedConfig = Object.keys(run.config).length > 0
  const persistedMaxTime =
    guardrailMaxTimeOverride !== undefined
      ? (guardrailMaxTimeOverride ?? undefined)
      : params.readPersistedOptionalCap(
          run.config,
          'maxTimeMs',
          hasPersistedConfig ? undefined : config?.maxTimeMs,
        )
  const persistedMaxCost =
    guardrailMaxCostOverride !== undefined
      ? (guardrailMaxCostOverride ?? undefined)
      : params.readPersistedOptionalCap(
          run.config,
          'maxCost',
          hasPersistedConfig ? undefined : config?.maxCost,
        )
  const persistedSandbox =
    typeof run.config['sandbox'] === 'boolean' ? run.config['sandbox'] : (config?.sandbox ?? false)
  const activePoolNames =
    config !== undefined
      ? config.pool.profiles.map((profile) => profile.name)
      : Array.isArray(run.config['pool'])
        ? (run.config['pool'] as unknown[]).filter(
            (entry): entry is string => typeof entry === 'string',
          )
        : []

  return {
    workspaceMode: run.workspaceMode,
    sandbox: persistedSandbox,
    ...(persistedMaxTime !== undefined ? { maxTimeMs: persistedMaxTime } : {}),
    ...(persistedMaxCost !== undefined ? { maxCost: persistedMaxCost } : {}),
    activePoolNames,
    defaultSaveScope: 'project',
    theme,
  }
}

export function persistBridgeThemePreference(params: {
  readonly theme: ExposureThemeMode
  readonly cwd?: string
  readonly homeDir?: string
}): string {
  return saveGlobalTheme(params.theme, {
    ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
    ...(params.homeDir !== undefined ? { homeDir: params.homeDir } : {}),
  }).path
}

export function saveBridgeGuardrailDefaults(params: {
  readonly scope: ConfigScope
  readonly guardrails: {
    readonly maxConcurrent: number
    readonly maxAgents: number
    readonly maxTimeMs?: number
    readonly maxCost?: number
  }
  readonly config?: ResolvedRunConfig
  readonly cwd?: string
  readonly homeDir?: string
}): string {
  const { scope, guardrails, config } = params
  const configFile: ConfigFile = {
    maxConcurrent: guardrails.maxConcurrent,
    maxAgents: guardrails.maxAgents,
    ...(guardrails.maxTimeMs !== undefined
      ? { maxTime: formatDurationMs(guardrails.maxTimeMs) }
      : {}),
    ...(guardrails.maxCost !== undefined ? { maxCost: guardrails.maxCost } : {}),
    ...(config !== undefined
      ? {
          branchFactor: config.branchFactor,
          maxDepth: config.maxDepth,
          workspaceMode: config.workspaceMode,
          sandbox: config.sandbox,
        }
      : {}),
  }
  const clearKeys: Array<keyof ConfigFile> = []
  if (guardrails.maxTimeMs === undefined) {
    clearKeys.push('maxTime')
  }
  if (guardrails.maxCost === undefined) {
    clearKeys.push('maxCost')
  }
  return saveScopedRunConfig(configFile, {
    scope,
    ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
    ...(params.homeDir !== undefined ? { homeDir: params.homeDir } : {}),
    mergeExisting: true,
    clearKeys,
  }).path
}

export function appendAssistantTextToStreamEntries(params: {
  readonly entries: StreamEntryView[]
  readonly agentId: string
  readonly timestamp: string
  readonly timestampMs: number
  readonly text: string
  readonly turnNumber?: number
  readonly pushEntry: (entry: Omit<StreamEntryView, 'id'>) => void
}): void {
  const { entries, agentId, timestamp, timestampMs, text, turnNumber, pushEntry } = params
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const existing = entries[i]
    if (existing === undefined || existing.agentId !== agentId) {
      continue
    }
    const sameTurn =
      existing.turnNumber === turnNumber ||
      existing.turnNumber === undefined ||
      turnNumber === undefined
    if (existing.eventKind === 'assistant_text' && sameTurn) {
      entries[i] = {
        ...existing,
        text: `${existing.text}${text}`,
        ...(turnNumber !== undefined && existing.turnNumber === undefined ? { turnNumber } : {}),
      }
      return
    }
    break
  }

  pushEntry({
    agentId,
    timestamp,
    timestampMs,
    kind: 'output',
    eventKind: 'assistant_text',
    text,
    ...(turnNumber !== undefined ? { turnNumber } : {}),
  })
}
