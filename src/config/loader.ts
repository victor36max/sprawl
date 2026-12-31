import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseDurationMs } from '@/config/duration'
import { isBuiltinHarnessName, resolveHarnessPool, type ResolvedHarnessPool } from '@/config/pool'
import {
  AUTO_DETECT_HARNESSES,
  ConfigError,
  DEFAULT_RUN_CONFIG,
  applyProfileThinkingLevel,
  getThinkingLevelsForHarness,
  isValidThinkingLevelForHarness,
  normalizeHarnessProfile,
  parseConfigObject,
  type AutoDetectHarnessKind,
  type ConfigFile,
  type HarnessProfile,
  type ThemeMode,
  type VerifyDirection,
  type VerifyMode,
  type WorkspaceModeOption,
} from '@/config/schema'
import { areSamePath } from '@/workspace/paths'

export const CONFIG_RELATIVE_PATH = join('.sprawl', 'config.json')

export interface CliConfigOverrides {
  readonly branchFactor?: number
  readonly leadFraming?: boolean
  readonly maxDepth?: number
  readonly maxAgents?: number
  readonly maxConcurrent?: number
  readonly maxTimeMs?: number
  readonly maxCost?: number
  readonly verify?: string
  readonly verifyMode?: VerifyMode
  readonly targetScore?: number
  readonly direction?: VerifyDirection
  readonly workspaceMode?: WorkspaceModeOption
  readonly theme?: ThemeMode
  readonly pool?: readonly string[]
  readonly modelOverrides?: Readonly<Record<string, string>>
  readonly thinkingOverrides?: Readonly<Record<string, string>>
  readonly sandbox?: boolean
  readonly headless?: boolean
  readonly output?: string
}

export interface ConfigSources {
  readonly userConfigPath?: string
  readonly projectConfigPath?: string
}

export interface MergedRunConfig {
  readonly branchFactor: number
  readonly leadFraming: boolean
  readonly maxDepth: number
  readonly maxAgents: number
  readonly maxConcurrent: number
  readonly maxTimeMs?: number
  readonly maxCost?: number
  readonly verify?: string
  readonly verifyMode: VerifyMode
  readonly targetScore?: number
  readonly direction: VerifyDirection
  readonly workspaceMode: WorkspaceModeOption
  readonly theme: ThemeMode
  readonly sandbox: boolean
  readonly headless: boolean
  readonly output?: string
  readonly profiles: Readonly<Record<string, HarnessProfile>>
  readonly configDefaultPool?: readonly string[]
  readonly cliPool?: readonly string[]
  readonly criticProfile?: string
}

export interface ResolvedRunConfig extends MergedRunConfig {
  readonly pool: ResolvedHarnessPool
  readonly sources: ConfigSources
}

export interface LoadRunConfigOptions {
  readonly cwd?: string
  readonly homeDir?: string
  readonly cli?: CliConfigOverrides
  readonly detectAvailable?: () => readonly AutoDetectHarnessKind[]
  readonly deferVerifyValidation?: boolean
}

export function validateVerificationConfig(config: {
  readonly verify?: string
  readonly verifyMode: VerifyMode
  readonly targetScore?: number
}): void {
  if (config.targetScore !== undefined && config.verify === undefined) {
    throw new ConfigError(
      'INVALID_OPTIONS',
      '--target-score requires --verify <cmd> with --verify-mode numeric.',
    )
  }

  if (config.targetScore !== undefined && config.verifyMode !== 'numeric') {
    throw new ConfigError(
      'INVALID_OPTIONS',
      `--target-score requires --verify-mode numeric (got "${config.verifyMode}").`,
    )
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}

export function readConfigFile(filePath: string): ConfigFile | undefined {
  let rawText: string
  try {
    rawText = readFileSync(filePath, 'utf8')
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return undefined
    }
    const detail = error instanceof Error ? error.message : String(error)
    throw new ConfigError(
      'READ_ERROR',
      `Failed to read config file ${filePath}: ${detail}`,
      filePath,
    )
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawText) as unknown
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new ConfigError(
      'INVALID_JSON',
      `Invalid JSON in config file ${filePath}: ${detail}`,
      filePath,
    )
  }

  return parseConfigObject(parsedJson, filePath)
}

function mergeProfileMaps(
  userConfig?: ConfigFile,
  projectConfig?: ConfigFile,
): Record<string, HarnessProfile> {
  const merged: Record<string, HarnessProfile> = {}

  if (userConfig?.profiles !== undefined) {
    for (const [name, profile] of Object.entries(userConfig.profiles)) {
      merged[name] = normalizeHarnessProfile(name, profile)
    }
  }

  if (projectConfig?.profiles !== undefined) {
    for (const [name, profile] of Object.entries(projectConfig.profiles)) {
      merged[name] = normalizeHarnessProfile(name, profile)
    }
  }

  return merged
}

function formatOverrideProfilesHint(profiles: Readonly<Record<string, HarnessProfile>>): string {
  const configured = Object.keys(profiles)
  const builtins = AUTO_DETECT_HARNESSES.join(', ')
  if (configured.length === 0) {
    return `Built-in harness names: ${builtins}.`
  }
  return `Configured profiles: ${configured.join(', ')} (built-in harness names: ${builtins}).`
}

function resolveOverrideTargetProfile(
  profileName: string,
  profiles: Readonly<Record<string, HarnessProfile>>,
  flagLabel: string,
): HarnessProfile {
  if (Object.hasOwn(profiles, profileName)) {
    const existing = profiles[profileName]
    if (existing !== undefined) {
      return existing
    }
  }
  if (isBuiltinHarnessName(profileName)) {
    return { name: profileName, harness: profileName }
  }
  throw new ConfigError(
    'UNKNOWN_PROFILE',
    `Unknown harness profile "${profileName}" in ${flagLabel}. ${formatOverrideProfilesHint(profiles)}`,
  )
}

function applyCliProfileOverrides(
  baseProfiles: Record<string, HarnessProfile>,
  cli?: CliConfigOverrides,
): Readonly<Record<string, HarnessProfile>> {
  const profiles: Record<string, HarnessProfile> = { ...baseProfiles }

  if (cli?.modelOverrides !== undefined) {
    for (const [rawName, rawModel] of Object.entries(cli.modelOverrides)) {
      const profileName = rawName.trim()
      const model = rawModel.trim()
      if (profileName.length === 0 || model.length === 0) {
        throw new ConfigError(
          'INVALID_OPTIONS',
          'Invalid --model override: expected "<profile>=<model>" with non-empty profile and model.',
        )
      }
      const target = resolveOverrideTargetProfile(profileName, profiles, '--model')
      profiles[profileName] = {
        ...target,
        model,
      }
    }
  }

  if (cli?.thinkingOverrides !== undefined) {
    for (const [rawName, rawLevel] of Object.entries(cli.thinkingOverrides)) {
      const profileName = rawName.trim()
      const level = rawLevel.trim()
      if (profileName.length === 0 || level.length === 0) {
        throw new ConfigError(
          'INVALID_OPTIONS',
          'Invalid --thinking/--effort override: expected "<profile>=<level>" with non-empty profile and level.',
        )
      }
      const target = resolveOverrideTargetProfile(profileName, profiles, '--thinking/--effort')
      if (!isValidThinkingLevelForHarness(target.harness, level)) {
        const valid = getThinkingLevelsForHarness(target.harness).join(', ')
        throw new ConfigError(
          'INVALID_OPTIONS',
          `Invalid thinking/effort level "${level}" for profile "${profileName}" (harness: ${target.harness}). Valid levels: ${valid}.`,
        )
      }
      profiles[profileName] = applyProfileThinkingLevel(target, level)
    }
  }

  return profiles
}

export function mergeConfigLayers(layers: {
  readonly user?: ConfigFile
  readonly project?: ConfigFile
  readonly cli?: CliConfigOverrides
  readonly deferVerifyValidation?: boolean
}): MergedRunConfig {
  const { user, project, cli, deferVerifyValidation = false } = layers

  const branchFactor =
    cli?.branchFactor ??
    project?.branchFactor ??
    user?.branchFactor ??
    DEFAULT_RUN_CONFIG.branchFactor
  const leadFraming =
    cli?.leadFraming ?? project?.leadFraming ?? user?.leadFraming ?? DEFAULT_RUN_CONFIG.leadFraming
  const maxDepth =
    cli?.maxDepth ?? project?.maxDepth ?? user?.maxDepth ?? DEFAULT_RUN_CONFIG.maxDepth
  const maxAgents =
    cli?.maxAgents ?? project?.maxAgents ?? user?.maxAgents ?? DEFAULT_RUN_CONFIG.maxAgents
  const maxConcurrent =
    cli?.maxConcurrent ??
    project?.maxConcurrent ??
    user?.maxConcurrent ??
    DEFAULT_RUN_CONFIG.maxConcurrent

  const configMaxTimeRaw = project?.maxTime ?? user?.maxTime
  const maxTimeMs =
    cli?.maxTimeMs ??
    (configMaxTimeRaw !== undefined ? parseDurationMs(configMaxTimeRaw) : undefined)

  const maxCost = cli?.maxCost ?? project?.maxCost ?? user?.maxCost
  const verify = cli?.verify ?? project?.verify ?? user?.verify
  const verifyMode =
    cli?.verifyMode ?? project?.verifyMode ?? user?.verifyMode ?? DEFAULT_RUN_CONFIG.verifyMode
  const targetScore = cli?.targetScore ?? project?.targetScore ?? user?.targetScore
  const direction =
    cli?.direction ?? project?.direction ?? user?.direction ?? DEFAULT_RUN_CONFIG.direction
  const workspaceMode =
    cli?.workspaceMode ??
    project?.workspaceMode ??
    user?.workspaceMode ??
    DEFAULT_RUN_CONFIG.workspaceMode
  const theme = cli?.theme ?? project?.theme ?? user?.theme ?? DEFAULT_RUN_CONFIG.theme
  const sandbox = cli?.sandbox ?? project?.sandbox ?? user?.sandbox ?? DEFAULT_RUN_CONFIG.sandbox
  const headless =
    cli?.headless ?? project?.headless ?? user?.headless ?? DEFAULT_RUN_CONFIG.headless
  const output = cli?.output ?? project?.output ?? user?.output

  const configDefaultPool = project?.defaultPool ?? user?.defaultPool
  const criticProfile = project?.criticProfile ?? user?.criticProfile
  const profiles = applyCliProfileOverrides(mergeProfileMaps(user, project), cli)

  if (deferVerifyValidation) {
    if (
      cli?.targetScore !== undefined &&
      cli.verifyMode !== undefined &&
      cli.verifyMode !== 'numeric'
    ) {
      throw new ConfigError(
        'INVALID_OPTIONS',
        `--target-score requires --verify-mode numeric (got "${cli.verifyMode}").`,
      )
    }
  } else {
    validateVerificationConfig({
      ...(verify !== undefined ? { verify } : {}),
      verifyMode,
      ...(targetScore !== undefined ? { targetScore } : {}),
    })
  }

  return {
    branchFactor,
    leadFraming,
    maxDepth,
    maxAgents,
    maxConcurrent,
    ...(maxTimeMs !== undefined ? { maxTimeMs } : {}),
    ...(maxCost !== undefined ? { maxCost } : {}),
    ...(verify !== undefined ? { verify } : {}),
    verifyMode,
    ...(targetScore !== undefined ? { targetScore } : {}),
    direction,
    workspaceMode,
    theme,
    sandbox,
    headless,
    ...(output !== undefined ? { output } : {}),
    profiles,
    ...(configDefaultPool !== undefined ? { configDefaultPool: [...configDefaultPool] } : {}),
    ...(cli?.pool !== undefined ? { cliPool: [...cli.pool] } : {}),
    ...(criticProfile !== undefined ? { criticProfile } : {}),
  }
}

export function loadRunConfig(options: LoadRunConfigOptions = {}): ResolvedRunConfig {
  const cwd = resolve(options.cwd ?? process.cwd())
  const homeDir = resolve(options.homeDir ?? homedir())

  const userPath = join(homeDir, CONFIG_RELATIVE_PATH)
  const projectPath = join(cwd, CONFIG_RELATIVE_PATH)
  const samePath = areSamePath(userPath, projectPath)

  const userConfig = readConfigFile(userPath)
  const projectConfig = samePath ? undefined : readConfigFile(projectPath)

  const merged = mergeConfigLayers({
    ...(userConfig !== undefined ? { user: userConfig } : {}),
    ...(projectConfig !== undefined ? { project: projectConfig } : {}),
    ...(options.cli !== undefined ? { cli: options.cli } : {}),
    ...(options.deferVerifyValidation !== undefined
      ? { deferVerifyValidation: options.deferVerifyValidation }
      : {}),
  })

  const configuredProfileNames = Object.keys(mergeProfileMaps(userConfig, projectConfig))

  const pool = resolveHarnessPool({
    profiles: merged.profiles,
    configuredProfileNames,
    ...(merged.cliPool !== undefined ? { cliPool: merged.cliPool } : {}),
    ...(merged.configDefaultPool !== undefined
      ? { configDefaultPool: merged.configDefaultPool }
      : {}),
    ...(merged.criticProfile !== undefined ? { criticProfile: merged.criticProfile } : {}),
    ...(options.detectAvailable !== undefined ? { detectAvailable: options.detectAvailable } : {}),
  })

  const sources: ConfigSources = {
    ...(userConfig !== undefined ? { userConfigPath: userPath } : {}),
    ...(projectConfig !== undefined ? { projectConfigPath: projectPath } : {}),
  }

  return {
    ...merged,
    pool,
    sources,
  }
}
