import type { ResolvedRunConfig } from '@/config/index'
import type { RunRecord } from '@/store/index'
import type { ExposureThemeMode, LiveSettingsState } from '@/tui/index'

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
