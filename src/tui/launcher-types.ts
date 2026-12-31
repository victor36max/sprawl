import {
  AUTO_DETECT_HARNESSES,
  DEFAULT_RUN_CONFIG,
  formatDurationMs,
  parseDurationMs,
  profileToConfigInput,
  type AutoDetectHarnessKind,
  type CliConfigOverrides,
  type ConfigFile,
  type ConfigScope,
  type HarnessProfile,
  type HarnessProfileInput,
  type LauncherConfigDraft,
  type ThemeMode,
  type VerifyDirection,
  type WorkspaceModeOption,
} from '@/config/index'
import type { HatchState, RunMode, RunStatus } from './types'

export type LauncherTab = 'new-run' | 'recent-runs'

export type LauncherVerifyMode = 'none' | 'pass-fail' | 'numeric'

export interface LauncherDraftConfig {
  readonly prompt: string
  readonly branchFactor: number
  readonly leadFraming: boolean
  readonly maxDepth: number
  readonly maxAgents: number
  readonly maxConcurrent: number
  readonly sandbox: boolean
  readonly workspaceMode: WorkspaceModeOption
  readonly profiles: Readonly<Record<string, HarnessProfile>>
  readonly activePool: readonly string[]
  readonly detectedHarnesses: readonly AutoDetectHarnessKind[]
  readonly criticProfile?: string
  readonly verifyMode: LauncherVerifyMode
  readonly verifyCmd: string
  readonly direction: VerifyDirection
  readonly targetScoreRaw: string
  readonly maxTimeRaw: string
  readonly maxCostRaw: string
  readonly saveScope: ConfigScope
  readonly theme: ThemeMode
}

export interface RecentRunItem {
  readonly id: string
  readonly status: RunStatus
  readonly mode: RunMode
  readonly workspaceMode: 'worktree' | 'shared' | 'sandbox'
  readonly prompt: string
  readonly totalAgents: number
  readonly maxAgents: number
  readonly maxDepthReached: number
  readonly maxDepth: number
  readonly bestScore: number | null
  readonly verifyDirection: VerifyDirection | null
  readonly updatedAt: string
  readonly ageLabel: string
  readonly reportPath: string | null
}

export type LauncherAction =
  | {
      readonly kind: 'launch'
      readonly prompt: string
      readonly overrides: CliConfigOverrides
      readonly configFile: ConfigFile
      readonly profiles: Readonly<Record<string, HarnessProfile>>
      readonly criticProfile?: string
    }
  | { readonly kind: 'resume'; readonly runId: string }
  | { readonly kind: 'follow-up'; readonly runId: string; readonly prompt: string }
  | { readonly kind: 'inspect'; readonly runId: string }
  | { readonly kind: 'quit' }

export type ValidateLauncherDraftResult =
  | {
      readonly ok: true
      readonly prompt: string
      readonly overrides: CliConfigOverrides
      readonly configFile: ConfigFile
      readonly profiles: Readonly<Record<string, HarnessProfile>>
      readonly criticProfile?: string
    }
  | {
      readonly ok: false
      readonly errors: readonly string[]
    }

export function resolveRunStatusHatch(status: RunStatus): HatchState {
  switch (status) {
    case 'paused_human':
      return 'sleeping'
    case 'running':
      return 'running'
    case 'booting':
      return 'queued'
    case 'completed':
      return 'leading'
    case 'failed':
    case 'cancelled':
    default:
      return 'conflict'
  }
}

export const CONFIG_SCOPE_LABELS: Readonly<Record<ConfigScope, string>> = {
  project: 'project (.sprawl)',
  user: 'user (~/.sprawl)',
}

export function parsePositiveIntInput(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (!/^[1-9]\d*$/.test(trimmed)) {
    return undefined
  }
  const value = Number(trimmed)
  return Number.isSafeInteger(value) && value >= 1 ? value : undefined
}

export function parseNonNegativeIntInput(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    return undefined
  }
  const value = Number(trimmed)
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function parseOptionalDurationInput(
  raw: string,
  options: { readonly allowNoneKeyword?: boolean } = {},
): {
  readonly ok: boolean
  readonly ms?: number | null
  readonly error?: string
} {
  const trimmed = raw.trim()
  const allowNone = options.allowNoneKeyword ?? false
  if (trimmed.length === 0 || (allowNone && trimmed.toLowerCase() === 'none')) {
    return { ok: true, ms: null }
  }
  try {
    return { ok: true, ms: parseDurationMs(trimmed) }
  } catch {
    return {
      ok: false,
      error: allowNone
        ? 'Use duration like 30m, 2h, 90s, or "none"'
        : 'Invalid duration (use e.g. 30m, 2h, 90s)',
    }
  }
}

export function parseOptionalCostInput(
  raw: string,
  options: { readonly allowNoneKeyword?: boolean } = {},
): {
  readonly ok: boolean
  readonly cost?: number | null
  readonly error?: string
} {
  const cleaned = raw.trim().replace(/^\$/, '').trim()
  const allowNone = options.allowNoneKeyword ?? false
  if (cleaned.length === 0 || (allowNone && cleaned.toLowerCase() === 'none')) {
    return { ok: true, cost: null }
  }
  const value = Number(cleaned)
  if (!Number.isFinite(value) || value <= 0) {
    return {
      ok: false,
      error: allowNone
        ? 'Enter a positive USD amount (e.g. 25) or "none"'
        : 'Must be a positive USD number',
    }
  }
  return { ok: true, cost: value }
}

export function isResumableRunStatus(status: RunStatus): boolean {
  return status === 'running' || status === 'paused_human' || status === 'booting'
}

export function isFollowUpEligibleRunStatus(status: RunStatus): boolean {
  return status === 'completed' || status === 'cancelled' || status === 'failed'
}

export function createLauncherDraft(source: LauncherConfigDraft): LauncherDraftConfig {
  const { merged } = source
  const verifyMode: LauncherVerifyMode = merged.verify !== undefined ? merged.verifyMode : 'none'

  return {
    prompt: '',
    branchFactor: merged.branchFactor,
    leadFraming: merged.leadFraming,
    maxDepth: merged.maxDepth,
    maxAgents: merged.maxAgents,
    maxConcurrent: merged.maxConcurrent,
    sandbox: merged.sandbox,
    workspaceMode: merged.workspaceMode,
    profiles: { ...source.availableProfiles },
    activePool: [...source.activePoolNames],
    detectedHarnesses: [...source.detectedHarnesses],
    ...(source.criticProfileName !== undefined ? { criticProfile: source.criticProfileName } : {}),
    verifyMode,
    verifyCmd: merged.verify ?? '',
    direction: merged.direction,
    targetScoreRaw: merged.targetScore !== undefined ? String(merged.targetScore) : '',
    maxTimeRaw: merged.maxTimeMs !== undefined ? formatDurationMs(merged.maxTimeMs) : '',
    maxCostRaw: merged.maxCost !== undefined ? String(merged.maxCost) : '',
    saveScope: source.defaultScope,
    theme: merged.theme,
  }
}

function isPlainBuiltinProfile(name: string, profile: HarnessProfile): boolean {
  return (
    (AUTO_DETECT_HARNESSES as readonly string[]).includes(name) &&
    profile.harness === name &&
    profile.command === undefined &&
    profile.model === undefined &&
    profile.effort === undefined &&
    profile.thinking === undefined &&
    profile.extraArgs === undefined
  )
}

export function buildConfigFileFromDraft(draft: LauncherDraftConfig): ConfigFile {
  const profilesRecord: Record<string, HarnessProfileInput> = {}
  for (const [name, profile] of Object.entries(draft.profiles)) {
    if (!isPlainBuiltinProfile(name, profile)) {
      profilesRecord[name] = profileToConfigInput(profile)
    }
  }

  const verifyCmd = draft.verifyCmd.trim()
  const maxTimeRaw = draft.maxTimeRaw.trim()
  const maxCostRaw = draft.maxCostRaw.trim().replace(/^\$/, '')
  const targetScoreRaw = draft.targetScoreRaw.trim()

  const parsedMaxCost = maxCostRaw.length > 0 ? Number(maxCostRaw) : undefined
  const parsedTargetScore = targetScoreRaw.length > 0 ? Number(targetScoreRaw) : undefined

  const config: ConfigFile = {
    branchFactor: draft.branchFactor,
    leadFraming: draft.leadFraming,
    maxDepth: draft.maxDepth,
    maxAgents: draft.maxAgents,
    maxConcurrent: draft.maxConcurrent,
    workspaceMode: draft.workspaceMode,
    theme: draft.theme,
    sandbox: draft.sandbox,
    ...(draft.activePool.length > 0 ? { defaultPool: [...draft.activePool] } : {}),
    ...(draft.criticProfile !== undefined && draft.criticProfile.length > 0
      ? { criticProfile: draft.criticProfile }
      : {}),
    ...(Object.keys(profilesRecord).length > 0 ? { profiles: profilesRecord } : {}),
    ...(maxTimeRaw.length > 0 ? { maxTime: maxTimeRaw } : {}),
    ...(parsedMaxCost !== undefined && Number.isFinite(parsedMaxCost) && parsedMaxCost > 0
      ? { maxCost: parsedMaxCost }
      : {}),
    ...(draft.verifyMode !== 'none' && verifyCmd.length > 0
      ? {
          verify: verifyCmd,
          verifyMode: draft.verifyMode,
          ...(draft.verifyMode === 'numeric' ? { direction: draft.direction } : {}),
          ...(draft.verifyMode === 'numeric' &&
          parsedTargetScore !== undefined &&
          Number.isFinite(parsedTargetScore)
            ? { targetScore: parsedTargetScore }
            : {}),
        }
      : {}),
  }

  return config
}

export function validateLauncherDraft(
  draft: LauncherDraftConfig,
  options: { readonly requirePrompt: boolean },
): ValidateLauncherDraftResult {
  const errors: string[] = []
  const prompt = draft.prompt.trim()

  if (options.requirePrompt && prompt.length === 0) {
    errors.push('Problem prompt is required before launching a run.')
  }
  if (!Number.isInteger(draft.branchFactor) || draft.branchFactor < 1) {
    errors.push('Max branch (-n) must be an integer >= 1.')
  }
  if (!Number.isInteger(draft.maxDepth) || draft.maxDepth < 0) {
    errors.push('Max depth must be an integer >= 0.')
  }
  if (!Number.isInteger(draft.maxAgents) || draft.maxAgents < 1) {
    errors.push('Max agents must be an integer >= 1.')
  }
  if (!Number.isInteger(draft.maxConcurrent) || draft.maxConcurrent < 1) {
    errors.push('Max concurrent must be an integer >= 1.')
  }
  if (draft.activePool.length === 0) {
    errors.push(
      `Select at least one harness profile (install ${AUTO_DETECT_HARNESSES.join('/')} or configure a profile).`,
    )
  }

  const verifyCmd = draft.verifyCmd.trim()
  if (draft.verifyMode !== 'none' && verifyCmd.length === 0) {
    errors.push(`Verify mode "${draft.verifyMode}" requires a non-empty verifier command.`)
  }

  let targetScore: number | undefined
  const targetScoreRaw = draft.targetScoreRaw.trim()
  if (draft.verifyMode !== 'none' && targetScoreRaw.length > 0) {
    const parsed = Number(targetScoreRaw)
    if (!Number.isFinite(parsed)) {
      errors.push(`Invalid target score "${targetScoreRaw}": expected a finite number.`)
    } else if (draft.verifyMode !== 'numeric' || verifyCmd.length === 0) {
      errors.push('Target score requires verify mode "numeric" with a verifier command.')
    } else {
      targetScore = parsed
    }
  }

  let maxTimeMs: number | undefined
  const parsedTime = parseOptionalDurationInput(draft.maxTimeRaw)
  if (!parsedTime.ok) {
    errors.push(`Invalid max time "${draft.maxTimeRaw.trim()}": expected e.g. 30m, 2h, 90s.`)
  } else if (parsedTime.ms !== null && parsedTime.ms !== undefined) {
    maxTimeMs = parsedTime.ms
  }

  let maxCost: number | undefined
  const parsedCost = parseOptionalCostInput(draft.maxCostRaw)
  if (!parsedCost.ok) {
    errors.push(`Invalid max cost "${draft.maxCostRaw}": expected a positive USD number.`)
  } else if (parsedCost.cost !== null && parsedCost.cost !== undefined) {
    maxCost = parsedCost.cost
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }

  const overrides: CliConfigOverrides = {
    branchFactor: draft.branchFactor,
    leadFraming: draft.leadFraming,
    maxDepth: draft.maxDepth,
    maxAgents: draft.maxAgents,
    maxConcurrent: draft.maxConcurrent,
    sandbox: draft.sandbox,
    workspaceMode: draft.workspaceMode,
    theme: draft.theme,
    pool: [...draft.activePool],
    headless: false,
    ...(maxTimeMs !== undefined ? { maxTimeMs } : {}),
    ...(maxCost !== undefined ? { maxCost } : {}),
    ...(draft.verifyMode !== 'none'
      ? {
          verify: verifyCmd,
          verifyMode: draft.verifyMode,
          direction: draft.direction,
          ...(targetScore !== undefined ? { targetScore } : {}),
        }
      : {
          verifyMode: DEFAULT_RUN_CONFIG.verifyMode,
          direction: DEFAULT_RUN_CONFIG.direction,
        }),
  }

  const configFile = buildConfigFileFromDraft(draft)

  return {
    ok: true,
    prompt,
    overrides,
    configFile,
    profiles: { ...draft.profiles },
    ...(draft.criticProfile !== undefined ? { criticProfile: draft.criticProfile } : {}),
  }
}
