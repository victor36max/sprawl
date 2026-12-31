import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
  type ThemeMode,
} from '@/config/schema'
import { areSamePath } from '@/workspace/paths'

const RETRYABLE_RENAME_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const DEFAULT_RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100] as const

export interface ReplaceFileSyncOptions {
  readonly platform?: NodeJS.Platform
  readonly renameFn?: (oldPath: string, newPath: string) => void
  readonly retryDelaysMs?: readonly number[]
  readonly sleepFn?: (ms: number) => void
}

function sleepSync(delayMs: number): void {
  if (delayMs <= 0) {
    return
  }
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs)
  } catch {
    const deadline = Date.now() + delayMs
    while (Date.now() < deadline) {
      // Fallback wait when SharedArrayBuffer is unavailable.
    }
  }
}

/**
 * Atomically replaces `targetPath` with `tempPath` via `renameSync`, retrying brief
 * transient `EPERM`/`EBUSY`/`EACCES` locks on Windows (e.g. Defender/Search Indexer
 * scanning freshly written config files right as the Launcher launches a run).
 */
export function replaceFileWithRetrySync(
  tempPath: string,
  targetPath: string,
  options: ReplaceFileSyncOptions = {},
): void {
  const platform = options.platform ?? process.platform
  const renameFn = options.renameFn ?? renameSync
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RENAME_RETRY_DELAYS_MS
  const sleepFn = options.sleepFn ?? sleepSync
  const maxAttempts = platform === 'win32' ? retryDelays.length + 1 : 1

  let attempt = 0
  for (;;) {
    try {
      renameFn(tempPath, targetPath)
      return
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { readonly code?: unknown }).code)
          : undefined
      attempt += 1
      if (attempt >= maxAttempts || code === undefined || !RETRYABLE_RENAME_ERROR_CODES.has(code)) {
        throw error
      }
      try {
        if (statSync(targetPath).isDirectory()) {
          throw error
        }
      } catch (statError) {
        if (statError === error) {
          throw error
        }
      }
      sleepFn(retryDelays[attempt - 1] ?? 25)
    }
  }
}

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

export interface SaveGlobalThemeOptions {
  readonly cwd?: string
  readonly homeDir?: string
}

export interface SaveGlobalThemeResult {
  readonly path: string
  readonly scope: 'user'
  readonly theme: ThemeMode
  readonly clearedProjectTheme: boolean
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

function isInsideGitRepo(dir: string): boolean {
  let current = resolve(dir)
  for (;;) {
    if (existsSync(join(current, '.git'))) {
      return true
    }
    const parent = dirname(current)
    if (parent === current) {
      return false
    }
    current = parent
  }
}

function ensureProjectSprawlGitignore(sprawlDir: string, cwd: string): void {
  if (!isInsideGitRepo(cwd)) {
    return
  }
  const gitignorePath = join(sprawlDir, '.gitignore')
  if (existsSync(gitignorePath)) {
    return
  }
  try {
    writeFileSync(gitignorePath, '*\n', { encoding: 'utf8', mode: 0o644, flag: 'wx' })
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    if (code !== 'EEXIST') {
      throw error
    }
  }
}

export function saveSprawlConfig(
  config: ConfigFile,
  options: SaveSprawlConfigOptions = {},
): SaveSprawlConfigResult {
  const scope: ConfigScope = options.scope ?? 'project'
  const resolvedCwd = resolve(options.cwd ?? process.cwd())
  const resolvedHomeDir = resolve(options.homeDir ?? homedir())
  const targetPath = resolveConfigFilePath({
    scope,
    cwd: resolvedCwd,
    homeDir: resolvedHomeDir,
  })
  const userPath = resolveConfigFilePath({
    scope: 'user',
    cwd: resolvedCwd,
    homeDir: resolvedHomeDir,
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
    if (scope === 'project' && !areSamePath(targetPath, userPath)) {
      ensureProjectSprawlGitignore(dir, resolvedCwd)
    }
    writeFileSync(tempPath, serialized, { encoding: 'utf8', mode: 0o644 })
    replaceFileWithRetrySync(tempPath, targetPath)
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

export function saveScopedRunConfig(
  config: ConfigFile,
  options: SaveSprawlConfigOptions = {},
): SaveSprawlConfigResult {
  const { theme: _omittedTheme, ...runConfigOnly } = config
  const clearKeys =
    options.clearKeys !== undefined ? options.clearKeys.filter((key) => key !== 'theme') : undefined
  return saveSprawlConfig(runConfigOnly, {
    ...options,
    ...(clearKeys !== undefined ? { clearKeys } : {}),
  })
}

export function saveGlobalTheme(
  theme: ThemeMode,
  options: SaveGlobalThemeOptions = {},
): SaveGlobalThemeResult {
  const resolvedCwd = resolve(options.cwd ?? process.cwd())
  const resolvedHomeDir = resolve(options.homeDir ?? homedir())

  const saved = saveSprawlConfig(
    { theme },
    {
      scope: 'user',
      cwd: resolvedCwd,
      homeDir: resolvedHomeDir,
      mergeExisting: true,
    },
  )

  const projectPath = resolveConfigFilePath({
    scope: 'project',
    cwd: resolvedCwd,
    homeDir: resolvedHomeDir,
  })
  let clearedProjectTheme = false

  if (!areSamePath(projectPath, saved.path) && existsSync(projectPath)) {
    let existingProject: ConfigFile | undefined
    try {
      existingProject = readConfigFile(projectPath)
    } catch (error) {
      if (
        !(
          error instanceof ConfigError &&
          (error.code === 'INVALID_JSON' || error.code === 'INVALID_CONFIG')
        )
      ) {
        throw error
      }
    }

    if (existingProject?.theme !== undefined) {
      saveSprawlConfig(
        {},
        {
          scope: 'project',
          cwd: resolvedCwd,
          homeDir: resolvedHomeDir,
          mergeExisting: true,
          clearKeys: ['theme'],
        },
      )
      clearedProjectTheme = true
    }
  }

  return {
    path: saved.path,
    scope: 'user',
    theme,
    clearedProjectTheme,
    config: saved.config,
  }
}

export function loadLauncherConfigDraft(
  options: LoadLauncherConfigDraftOptions = {},
): LauncherConfigDraft {
  const cwd = resolve(options.cwd ?? process.cwd())
  const homeDir = resolve(options.homeDir ?? homedir())
  const userPath = join(homeDir, CONFIG_RELATIVE_PATH)
  const projectPath = join(cwd, CONFIG_RELATIVE_PATH)
  const samePath = areSamePath(userPath, projectPath)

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
