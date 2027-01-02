import {
  formatDurationMs,
  saveGlobalTheme,
  saveScopedRunConfig,
  type ConfigFile,
  type ConfigScope,
  type ResolvedRunConfig,
} from '@/config/index'
import type { RunRecord } from '@/store/index'
import type {
  CompletionSummaryView,
  ExposureState,
  ExposureThemeMode,
  LiveSettingsState,
  StreamEntryView,
  UrgencyBannerView,
} from '@/tui/index'

export function buildBootingExposureState(params: {
  readonly runId: string
  readonly elapsedLabel: string
  readonly streamEntries: readonly StreamEntryView[]
  readonly completion: CompletionSummaryView | null
  readonly canReturnToLauncher: boolean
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
