import { randomBytes } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  CONFIG_RELATIVE_PATH,
  mergeConfigLayers,
  readConfigFile,
  type ConfigSources,
  type MergedRunConfig,
} from '@/config/loader'
import { detectAvailableHarnesses, isBuiltinHarnessName } from '@/config/pool'
import {
  ConfigError,
  parseConfigObject,
  type AutoDetectHarnessKind,
  type ConfigFile,
  type HarnessProfile,
  type HarnessProfileInput,
} from '@/config/schema'

export type ConfigScope = 'project' | 'user'

export interface ResolveConfigPathOptions {
  readonly scope?: ConfigScope
  readonly cwd?: string
  readonly homeDir?: string
}

export interface SaveSprawlConfigOptions extends ResolveConfigPathOptions {
  /** Merge incoming fields over existing file at the target scope instead of replacing it. */
  readonly mergeExisting?: boolean
  /** Keys to explicitly remove from the existing file when `mergeExisting` is true. */
  readonly clearKeys?: readonly (keyof ConfigFile)[]
  /** When `mergeExisting` is true, replace `profiles` wholesale instead of shallow-merging keys. */
  readonly replaceProfiles?: boolean
}

export interface SaveSprawlConfigResult {
  readonly path: string
  readonly scope: ConfigScope
  readonly config: ConfigFile
}

export interface LoadLauncherConfigDraftOptions {
  readonly cwd?: string
  readonly homeDir?: string
  readonly detectAvailable?: () => readonly AutoDetectHarnessKind[]
}

export interface LauncherConfigDraft {
  readonly merged: MergedRunConfig
  readonly detectedHarnesses: readonly AutoDetectHarnessKind[]
  readonly availableProfiles: Readonly<Record<string, HarnessProfile>>
  readonly activePoolNames: readonly string[]
  readonly criticProfileName?: string
  readonly sources: ConfigSources
  readonly defaultScope: ConfigScope
  readonly configError?: string
}

export function resolveConfigFilePath(options: ResolveConfigPathOptions = {}): string {
  const scope: ConfigScope = options.scope ?? 'project'
  if (scope === 'user') {
    const homeDir = resolve(options.homeDir ?? homedir())
    return join(homeDir, CONFIG_RELATIVE_PATH)
  }
  const cwd = resolve(options.cwd ?? process.cwd())
  return join(cwd, CONFIG_RELATIVE_PATH)
}

function stripUndefinedEntries(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const clean: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      clean[key] = value
    }
  }
  return clean
}

export function profileToConfigInput(profile: HarnessProfile): HarnessProfileInput {
  return {
    harness: profile.harness,
    ...(profile.command !== undefined ? { command: profile.command } : {}),
    ...(profile.model !== undefined ? { model: profile.model } : {}),
    ...(profile.effort !== undefined ? { effort: profile.effort } : {}),
    ...(profile.thinking !== undefined ? { thinking: profile.thinking } : {}),
    ...(profile.extraArgs !== undefined ? { extraArgs: [...profile.extraArgs] } : {}),
  }
}

export function saveSprawlConfig(
  config: ConfigFile,
  options: SaveSprawlConfigOptions = {},
): SaveSprawlConfigResult {
  const scope: ConfigScope = options.scope ?? 'project'
  const targetPath = resolveConfigFilePath({
    scope,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
  })

  let candidate: Record<string, unknown> = stripUndefinedEntries(config)
  if (options.mergeExisting === true) {
    const existing = readConfigFile(targetPath)
    if (existing !== undefined) {
      const mergedProfiles =
        options.replaceProfiles === true
          ? config.profiles
          : existing.profiles !== undefined || config.profiles !== undefined
            ? {
                ...existing.profiles,
                ...config.profiles,
              }
            : undefined
      const mergedCandidate: Record<string, unknown> = {
        ...existing,
        ...config,
        ...(mergedProfiles !== undefined ? { profiles: mergedProfiles } : {}),
      }
      if (options.replaceProfiles === true && config.profiles === undefined) {
        delete mergedCandidate['profiles']
      }
      if (options.clearKeys !== undefined) {
        for (const key of options.clearKeys) {
          delete mergedCandidate[key]
        }
      }
      candidate = stripUndefinedEntries(mergedCandidate)
    }
  }

  const validated = parseConfigObject(candidate, targetPath)
  const serialized = `${JSON.stringify(validated, null, 2)}\n`

  const dir = dirname(targetPath)
  const tempPath = `${targetPath}.tmp-${String(process.pid)}-${randomBytes(4).toString('hex')}`

  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(tempPath, serialized, { encoding: 'utf8', mode: 0o644 })
    renameSync(tempPath, targetPath)
  } catch (error) {
    try {
      rmSync(tempPath, { force: true })
    } catch {
      // Ignore temp file cleanup errors.
    }
    const detail = error instanceof Error ? error.message : String(error)
    throw new ConfigError(
      'WRITE_ERROR',
      `Failed to write config file ${targetPath}: ${detail}`,
      targetPath,
    )
  }

  return {
    path: targetPath,
    scope,
    config: validated,
  }
}

export function loadLauncherConfigDraft(
  options: LoadLauncherConfigDraftOptions = {},
): LauncherConfigDraft {
  const cwd = resolve(options.cwd ?? process.cwd())
  const homeDir = resolve(options.homeDir ?? homedir())
  const userPath = join(homeDir, CONFIG_RELATIVE_PATH)
  const projectPath = join(cwd, CONFIG_RELATIVE_PATH)
  const samePath = userPath === projectPath

  let userConfig: ConfigFile | undefined
  let projectConfig: ConfigFile | undefined
  let configError: string | undefined

  try {
    userConfig = readConfigFile(userPath)
  } catch (error) {
    configError = error instanceof Error ? error.message : String(error)
  }

  if (!samePath) {
    try {
      projectConfig = readConfigFile(projectPath)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      configError = configError ? `${configError}; ${msg}` : msg
    }
  }

  const merged = mergeConfigLayers({
    ...(userConfig !== undefined ? { user: userConfig } : {}),
    ...(projectConfig !== undefined ? { project: projectConfig } : {}),
    deferVerifyValidation: true,
  })

  const detectAvailable = options.detectAvailable ?? (() => detectAvailableHarnesses())
  const detectedHarnesses = detectAvailable()

  const availableProfiles: Record<string, HarnessProfile> = {}
  for (const harness of detectedHarnesses) {
    availableProfiles[harness] = { name: harness, harness }
  }
  for (const [name, profile] of Object.entries(merged.profiles)) {
    availableProfiles[name] = profile
  }

  let activePoolNames: string[]
  if (merged.configDefaultPool !== undefined && merged.configDefaultPool.length > 0) {
    activePoolNames = [...merged.configDefaultPool]
    for (const name of activePoolNames) {
      if (!Object.hasOwn(availableProfiles, name) && isBuiltinHarnessName(name)) {
        availableProfiles[name] = { name, harness: name }
      }
    }
  } else if (Object.keys(merged.profiles).length > 0) {
    activePoolNames = Object.keys(merged.profiles)
  } else {
    activePoolNames = [...detectedHarnesses]
  }

  if (
    merged.criticProfile !== undefined &&
    !Object.hasOwn(availableProfiles, merged.criticProfile) &&
    isBuiltinHarnessName(merged.criticProfile)
  ) {
    availableProfiles[merged.criticProfile] = {
      name: merged.criticProfile,
      harness: merged.criticProfile,
    }
  }

  const sources: ConfigSources = {
    ...(userConfig !== undefined ? { userConfigPath: userPath } : {}),
    ...(projectConfig !== undefined ? { projectConfigPath: projectPath } : {}),
  }

  return {
    merged,
    detectedHarnesses,
    availableProfiles,
    activePoolNames,
    ...(merged.criticProfile !== undefined ? { criticProfileName: merged.criticProfile } : {}),
    sources,
    defaultScope: samePath ? 'user' : 'project',
    ...(configError !== undefined ? { configError } : {}),
  }
}
