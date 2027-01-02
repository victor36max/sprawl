import { existsSync } from 'node:fs'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import packageJson from '../../package.json' with { type: 'json' }
import type { CliAvailabilityResult } from '@/adapters/driver'
import {
  getEnvCaseInsensitive,
  mergeEnvRecords,
  resolveExecutableOnPath,
} from '@/adapters/path-utils'
import { probeCliAvailability } from '@/adapters/process'
import { createDriverRegistry, type DriverRegistry } from '@/adapters/registry'
import {
  buildHarnessRemediation,
  formatDoctorReport,
  HARNESS_REMEDIATION,
  type DoctorAuthHint,
  type DoctorCheckStatus,
  type DoctorConfigFileReport,
  type DoctorGitReport,
  type DoctorHarnessReport,
  type DoctorPoolReport,
  type DoctorReport,
  type DoctorRuntimeReport,
  type DoctorSqliteReport,
  type DoctorSymlinkReport,
  type DoctorTerminalReport,
  type DoctorUpdateReport,
  type DoctorWorkspaceReport,
} from '@/cli/doctor-format'
import {
  AUTO_DETECT_HARNESSES,
  CONFIG_RELATIVE_PATH,
  ConfigError,
  DEFAULT_RUN_CONFIG,
  getProfileThinkingLevel,
  isBuiltinHarnessName,
  mergeConfigLayers,
  readConfigFile,
  requiresProfileCommand,
  type ConfigFile,
  type HarnessKind,
  type HarnessProfile,
  type ThemeMode,
} from '@/config/index'
import { resolveExposureAppearance, resolveExposureColorMode } from '@/tui/theme'
import {
  detectInstallChannel,
  executeUpdateOperation,
  isSemverNewer,
  isUpdatableChannel,
  readCliOtaState,
  resolveOtaStatePath,
  type InstallChannelDetection,
} from '@/updater/index'
import { detectWorkspace, type DetectWorkspaceOptions } from '@/workspace/detect'
import { areSamePath } from '@/workspace/paths'
import { getErrnoCode, isNonFatalSymlinkError } from '@/workspace/sandbox-fs'
import { WorkspaceError, type WorkspaceDetection } from '@/workspace/types'

export {
  buildHarnessRemediation,
  formatDoctorReport,
  type DoctorAuthHint,
  type DoctorCheckStatus,
  type DoctorConfigFileReport,
  type DoctorGitReport,
  type DoctorHarnessReport,
  type DoctorPoolReport,
  type DoctorReport,
  type DoctorRuntimeReport,
  type DoctorSqliteReport,
  type DoctorSymlinkReport,
  type DoctorTerminalReport,
  type DoctorUpdateReport,
  type DoctorWorkspaceReport,
}

export interface DoctorOptions {
  readonly cwd?: string
  readonly homeDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly osRelease?: string
  readonly isTty?: boolean
  readonly probeTimeoutMs?: number
  readonly driverRegistry?: DriverRegistry
  readonly probeCommand?: (
    command: string,
    args: readonly string[],
    env: Record<string, string>,
    timeoutMs: number,
  ) => Promise<CliAvailabilityResult>
  readonly resolveExecutable?: (
    command: string,
    env: Record<string, string>,
    platform: NodeJS.Platform,
  ) => Promise<string | undefined>
  readonly checkSqlite?: () => { readonly available: boolean; readonly detail: string }
  readonly checkSymlink?: (platform: NodeJS.Platform) => Promise<DoctorSymlinkReport>
  readonly detectWorkspaceFn?: (
    targetDir: string,
    options?: DetectWorkspaceOptions,
  ) => Promise<WorkspaceDetection>
  readonly mergeConfigLayersFn?: typeof mergeConfigLayers
  readonly checkUpdateStatus?: () => Promise<DoctorUpdateReport>
  readonly currentVersion?: string
  readonly channelInfo?: InstallChannelDetection
  readonly updateFetchImpl?: typeof fetch
  readonly now?: () => Date
}

export interface DoctorCommandResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

const DEFAULT_DOCTOR_PROBE_TIMEOUT_MS = 3_000
const DEFAULT_DOCTOR_UPDATE_TIMEOUT_MS = 2_000
const MIN_NODE_MAJOR = 22
const MIN_NODE_MINOR = 19

async function probeDoctorUpdateStatus(params: {
  readonly currentVersion: string
  readonly homeDir: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly timeoutMs: number
  readonly channelInfo?: InstallChannelDetection
  readonly fetchImpl?: typeof fetch
}): Promise<DoctorUpdateReport> {
  const channelInfo =
    params.channelInfo ??
    detectInstallChannel({
      env: params.env,
      homeDir: params.homeDir,
      platform: params.platform,
    })
  const statePath = resolveOtaStatePath(channelInfo, { homeDir: params.homeDir })
  const state = readCliOtaState(statePath)
  const stagedVersion =
    isUpdatableChannel(channelInfo.channel) &&
    state.status === 'updated' &&
    state.latestVersion !== null &&
    isSemverNewer(state.latestVersion, params.currentVersion)
      ? state.latestVersion
      : null

  if (stagedVersion !== null) {
    return {
      currentVersion: params.currentVersion,
      channel: channelInfo.channel,
      status: 'staged',
      latestVersion: state.latestVersion ?? stagedVersion,
      stagedVersion,
      detail: `sprawl v${params.currentVersion} (${channelInfo.channel}) — v${stagedVersion} staged and ready to reload`,
      upgradeHint: 'Restart sprawl (or press U in the TUI) to run the updated version',
    }
  }

  const checkResult = await executeUpdateOperation({
    currentVersion: params.currentVersion,
    mode: 'check',
    homeDir: params.homeDir,
    env: params.env,
    platform: params.platform,
    arch: params.arch,
    channelInfo,
    timeoutMs: Math.min(params.timeoutMs, DEFAULT_DOCTOR_UPDATE_TIMEOUT_MS),
    ...(params.fetchImpl !== undefined ? { fetchImpl: params.fetchImpl } : {}),
  })

  switch (checkResult.status) {
    case 'current':
      return {
        currentVersion: params.currentVersion,
        channel: checkResult.channel,
        status: 'current',
        latestVersion: checkResult.latestVersion ?? params.currentVersion,
        stagedVersion: null,
        detail: `sprawl v${params.currentVersion} (${checkResult.channel}) — up to date`,
        upgradeHint: null,
      }
    case 'available':
      return {
        currentVersion: params.currentVersion,
        channel: checkResult.channel,
        status: 'available',
        latestVersion: checkResult.latestVersion ?? null,
        stagedVersion: null,
        detail: `sprawl v${params.currentVersion} (${checkResult.channel}) — v${checkResult.latestVersion ?? 'newer'} available`,
        upgradeHint: 'sprawl update',
      }
    case 'manual_required':
      return {
        currentVersion: params.currentVersion,
        channel: checkResult.channel,
        status: 'available',
        latestVersion: checkResult.latestVersion ?? null,
        stagedVersion: null,
        detail: `sprawl v${params.currentVersion} (${checkResult.channel}) — v${checkResult.latestVersion ?? 'newer'} available`,
        upgradeHint:
          checkResult.command !== undefined && checkResult.command.length > 0
            ? `sprawl update (or ${checkResult.command.join(' ')})`
            : (checkResult.manualHint ?? 'sprawl update'),
      }
    case 'skipped':
      return {
        currentVersion: params.currentVersion,
        channel: checkResult.channel,
        status: 'skipped',
        latestVersion: null,
        stagedVersion: null,
        detail: `sprawl v${params.currentVersion} (${checkResult.channel}) — auto-update check skipped`,
        upgradeHint: null,
      }
    default:
      return {
        currentVersion: params.currentVersion,
        channel: checkResult.channel,
        status: 'offline',
        latestVersion:
          isUpdatableChannel(channelInfo.channel) &&
          state.latestVersion !== null &&
          isSemverNewer(state.latestVersion, params.currentVersion)
            ? state.latestVersion
            : null,
        stagedVersion: null,
        detail: `sprawl v${params.currentVersion} (${checkResult.channel}) — update check unavailable (${checkResult.reason ?? 'offline'})`,
        upgradeHint: null,
      }
  }
}

export function isNodeVersionCompatible(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)/.exec(version.trim())
  if (match === null) {
    return false
  }
  const major = Number(match[1])
  const minor = Number(match[2])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) {
    return false
  }
  return major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR)
}

export function probeSqliteAvailability(): {
  readonly available: boolean
  readonly detail: string
} {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(':memory:')
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
    const row = db.prepare('SELECT sqlite_version() AS version').get() as
      | { readonly version?: unknown }
      | undefined
    const version = typeof row?.version === 'string' ? row.version : 'unknown'
    return {
      available: true,
      detail: `node:sqlite ready (SQLite ${version})`,
    }
  } catch (error) {
    return {
      available: false,
      detail: `node:sqlite unavailable: ${error instanceof Error ? error.message : String(error)}`,
    }
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close errors after probe failure.
    }
  }
}

export async function probeDirectoryLinkSupport(
  platform: NodeJS.Platform = process.platform,
): Promise<DoctorSymlinkReport> {
  const isWin32 = platform === 'win32'
  const linkKind: 'junction' | 'symlink' = isWin32 ? 'junction' : 'symlink'
  const linkType: 'junction' | 'dir' = isWin32 ? 'junction' : 'dir'

  let probeRoot: string | undefined
  try {
    probeRoot = await mkdtemp(path.join(os.tmpdir(), 'sprawl-doctor-link-'))
    const targetDir = await mkdtemp(path.join(probeRoot, 'target-'))
    const linkPath = path.join(probeRoot, 'link')
    await symlink(targetDir, linkPath, linkType)
    return {
      applicable: isWin32,
      supported: true,
      kind: linkKind,
      detail: isWin32
        ? 'Windows directory junctions supported for Sandbox shared links'
        : 'Directory symlinks supported for Sandbox shared links',
    }
  } catch (error) {
    const code = isNonFatalSymlinkError(error)
      ? (getErrnoCode(error) ?? 'EPERM')
      : error instanceof Error
        ? error.message
        : String(error)
    return {
      applicable: isWin32,
      supported: false,
      kind: linkKind,
      detail: isWin32
        ? `Windows junction/symlink probe failed (${code}); Sandbox runs fall back to SPRAWL_SHARED_DIR`
        : `Directory symlink probe failed (${code}); Sandbox runs fall back to SPRAWL_SHARED_DIR`,
    }
  } finally {
    if (probeRoot !== undefined) {
      await rm(probeRoot, { recursive: true, force: true }).catch(() => {})
    }
  }
}

function hasNonEmptyEnvVar(
  env: Readonly<Record<string, string | undefined>>,
  names: readonly string[],
): string | undefined {
  for (const name of names) {
    const value = getEnvCaseInsensitive(env, name)?.trim()
    if (value !== undefined && value.length > 0) {
      return name
    }
  }
  return undefined
}

function firstExistingPath(candidates: readonly string[]): string | undefined {
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return undefined
}

/**
 * Strictly read-only, non-destructive auth/readiness hint.
 * Never mutates any config file and never reads or logs credential values.
 */
export function detectHarnessAuthHint(
  harness: HarnessKind,
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
): DoctorAuthHint {
  switch (harness) {
    case 'agy': {
      const envKey = hasNonEmptyEnvVar(env, ['GEMINI_API_KEY', 'GOOGLE_API_KEY'])
      if (envKey !== undefined) {
        return { status: 'detected', detail: `env ${envKey} set` }
      }
      const configDir = firstExistingPath([
        path.join(homeDir, '.gemini', 'antigravity-cli'),
        path.join(homeDir, '.gemini'),
        path.join(homeDir, '.config', 'antigravity-cli'),
      ])
      if (configDir !== undefined) {
        return { status: 'detected', detail: 'local config directory found' }
      }
      return {
        status: 'unknown',
        detail: `not detected locally; run "${HARNESS_REMEDIATION.agy.login}" if not signed in`,
      }
    }

    case 'pi': {
      const piAgentDir =
        getEnvCaseInsensitive(env, 'PI_CODING_AGENT_DIR')?.trim() ||
        path.join(homeDir, '.pi', 'agent')
      const authFile = firstExistingPath([
        path.join(piAgentDir, 'auth.json'),
        path.join(piAgentDir, 'models.json'),
      ])
      if (authFile !== undefined) {
        return { status: 'detected', detail: `credentials file found (${path.basename(authFile)})` }
      }
      const envKey = hasNonEmptyEnvVar(env, [
        'ANTHROPIC_API_KEY',
        'OPENAI_API_KEY',
        'GEMINI_API_KEY',
        'OPENROUTER_API_KEY',
        'PI_API_KEY',
      ])
      if (envKey !== undefined) {
        return { status: 'detected', detail: `env ${envKey} set` }
      }
      return {
        status: 'unknown',
        detail: `not detected locally; run "${HARNESS_REMEDIATION.pi.login}" or set a provider API key`,
      }
    }

    case 'claude': {
      const envKey = hasNonEmptyEnvVar(env, ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'])
      if (envKey !== undefined) {
        return { status: 'detected', detail: `env ${envKey} set` }
      }
      const claudeConfigDir =
        getEnvCaseInsensitive(env, 'CLAUDE_CONFIG_DIR')?.trim() || path.join(homeDir, '.claude')
      const existing = firstExistingPath([
        path.join(claudeConfigDir, '.credentials.json'),
        path.join(claudeConfigDir, 'settings.json'),
        path.join(homeDir, '.claude.json'),
      ])
      if (existing !== undefined) {
        return { status: 'detected', detail: 'local Claude config found' }
      }
      return {
        status: 'unknown',
        detail: `not detected locally; run "${HARNESS_REMEDIATION.claude.login}" if not signed in`,
      }
    }

    case 'codex': {
      const envKey = hasNonEmptyEnvVar(env, ['OPENAI_API_KEY', 'CODEX_API_KEY'])
      if (envKey !== undefined) {
        return { status: 'detected', detail: `env ${envKey} set` }
      }
      const codexHome =
        getEnvCaseInsensitive(env, 'CODEX_HOME')?.trim() || path.join(homeDir, '.codex')
      const existing = firstExistingPath([
        path.join(codexHome, 'auth.json'),
        path.join(codexHome, 'config.toml'),
      ])
      if (existing !== undefined) {
        return {
          status: 'detected',
          detail: `local Codex config found (${path.basename(existing)})`,
        }
      }
      return {
        status: 'unknown',
        detail: `not detected locally; run "${HARNESS_REMEDIATION.codex.login}" or set OPENAI_API_KEY`,
      }
    }

    case 'opencode': {
      const envKey = hasNonEmptyEnvVar(env, [
        'ANTHROPIC_API_KEY',
        'OPENAI_API_KEY',
        'GEMINI_API_KEY',
        'OPENROUTER_API_KEY',
      ])
      if (envKey !== undefined) {
        return { status: 'detected', detail: `env ${envKey} set` }
      }
      const existing = firstExistingPath([
        path.join(homeDir, '.local', 'share', 'opencode', 'auth.json'),
        path.join(homeDir, '.config', 'opencode', 'opencode.json'),
        path.join(homeDir, '.config', 'opencode'),
      ])
      if (existing !== undefined) {
        return { status: 'detected', detail: 'local OpenCode config found' }
      }
      return {
        status: 'unknown',
        detail: `not detected locally; run "${HARNESS_REMEDIATION.opencode.login}" or set a provider API key`,
      }
    }

    case 'grok': {
      const envKey = hasNonEmptyEnvVar(env, ['XAI_API_KEY'])
      if (envKey !== undefined) {
        return { status: 'detected', detail: `env ${envKey} set` }
      }
      const grokHome =
        getEnvCaseInsensitive(env, 'GROK_HOME')?.trim() || path.join(homeDir, '.grok')
      const authFile = firstExistingPath([
        path.join(grokHome, 'auth.json'),
        path.join(grokHome, 'config.toml'),
      ])
      if (authFile !== undefined) {
        return {
          status: 'detected',
          detail:
            path.basename(authFile) === 'auth.json'
              ? 'credentials file found (auth.json)'
              : `local Grok config found (${path.basename(authFile)})`,
        }
      }
      return {
        status: 'unknown',
        detail: `not detected locally; run "grok login" or set XAI_API_KEY`,
      }
    }

    case 'acp':
      return { status: 'not_applicable', detail: 'custom ACP profile' }

    case 'shell':
    default:
      return { status: 'not_applicable', detail: 'custom shell profile' }
  }
}

function inspectConfigFiles(
  cwd: string,
  homeDir: string,
): {
  readonly reports: DoctorConfigFileReport[]
  readonly userConfig?: ConfigFile
  readonly projectConfig?: ConfigFile
  readonly invalidErrors: string[]
} {
  const userPath = path.join(homeDir, CONFIG_RELATIVE_PATH)
  const projectPath = path.join(cwd, CONFIG_RELATIVE_PATH)
  const samePath = areSamePath(userPath, projectPath)

  const reports: DoctorConfigFileReport[] = []
  const invalidErrors: string[] = []
  let userConfig: ConfigFile | undefined
  let projectConfig: ConfigFile | undefined

  const readOne = (scope: 'user' | 'project', filePath: string): ConfigFile | undefined => {
    const exists = existsSync(filePath)
    if (!exists) {
      reports.push({
        scope,
        path: filePath,
        exists: false,
        status: 'missing',
      })
      return undefined
    }
    try {
      const parsed = readConfigFile(filePath)
      const profileCount = parsed?.profiles ? Object.keys(parsed.profiles).length : 0
      reports.push({
        scope,
        path: filePath,
        exists: true,
        status: 'valid',
        profileCount,
        ...(parsed?.defaultPool !== undefined ? { defaultPool: [...parsed.defaultPool] } : {}),
      })
      return parsed
    } catch (error) {
      const message =
        error instanceof ConfigError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error)
      reports.push({
        scope,
        path: filePath,
        exists: true,
        status: 'invalid',
        error: message,
      })
      invalidErrors.push(message)
      return undefined
    }
  }

  userConfig = readOne('user', userPath)
  if (samePath) {
    reports.push({
      scope: 'project',
      path: projectPath,
      exists: existsSync(projectPath),
      status: 'same_as_user',
    })
  } else {
    projectConfig = readOne('project', projectPath)
  }

  return {
    reports,
    ...(userConfig !== undefined ? { userConfig } : {}),
    ...(projectConfig !== undefined ? { projectConfig } : {}),
    invalidErrors,
  }
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const cwd = path.resolve(options.cwd ?? process.cwd())
  const homeDir = path.resolve(options.homeDir ?? os.homedir())
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const osRelease = options.osRelease ?? os.release()
  const env = mergeEnvRecords(options.env ?? process.env, undefined, { platform })
  const timeoutMs = options.probeTimeoutMs ?? DEFAULT_DOCTOR_PROBE_TIMEOUT_MS
  const now = options.now ?? (() => new Date())

  const resolveExec =
    options.resolveExecutable ??
    ((command: string, execEnv: Record<string, string>, targetPlatform: NodeJS.Platform) =>
      resolveExecutableOnPath(command, { env: execEnv, platform: targetPlatform }))

  const probeCmd =
    options.probeCommand ??
    ((command: string, args: readonly string[], execEnv: Record<string, string>, ms: number) =>
      probeCliAvailability(command, { versionArgs: args, env: execEnv, timeoutMs: ms, cwd }))

  const registry =
    options.driverRegistry ??
    createDriverRegistry({
      env,
      probeTimeoutMs: timeoutMs,
    })

  // 1. Inspect config files (non-destructive, tolerates invalid config so doctor can report it)
  const configInspection = inspectConfigFiles(cwd, homeDir)
  const mergeFn = options.mergeConfigLayersFn ?? mergeConfigLayers
  const configMergeErrors: string[] = []
  let mergedConfig: ReturnType<typeof mergeConfigLayers> | undefined
  try {
    mergedConfig = mergeFn({
      ...(configInspection.userConfig !== undefined ? { user: configInspection.userConfig } : {}),
      ...(configInspection.projectConfig !== undefined
        ? { project: configInspection.projectConfig }
        : {}),
    })
  } catch (error) {
    mergedConfig = undefined
    const message =
      error instanceof ConfigError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error)
    configMergeErrors.push(message)
  }

  const effectiveThemeMode: ThemeMode = mergedConfig?.theme ?? DEFAULT_RUN_CONFIG.theme
  const effectiveWorkspaceMode = mergedConfig?.workspaceMode ?? DEFAULT_RUN_CONFIG.workspaceMode

  // 2. Runtime & terminal environment
  const sqliteCheck = (options.checkSqlite ?? probeSqliteAvailability)()
  const bunVersion =
    typeof (process.versions as Record<string, string | undefined>)['bun'] === 'string'
      ? ((process.versions as Record<string, string | undefined>)['bun'] ?? null)
      : null
  const nodeVersion = process.versions.node
  const runtimeKind: 'bun' | 'node' = bunVersion !== null ? 'bun' : 'node'
  const runtimeVersion = bunVersion ?? nodeVersion
  const nodeCompatible = bunVersion !== null || isNodeVersionCompatible(nodeVersion)

  const noColorRaw = getEnvCaseInsensitive(env, 'NO_COLOR')
  const noColor = noColorRaw !== undefined && noColorRaw !== ''
  const colorFgBg = getEnvCaseInsensitive(env, 'COLORFGBG')?.trim() ?? null
  const term = getEnvCaseInsensitive(env, 'TERM')?.trim() ?? null
  const colorMode = resolveExposureColorMode({ env })
  const resolvedAppearance = resolveExposureAppearance({ mode: effectiveThemeMode, env })
  const isTty = options.isTty ?? Object.is(process.stdout.isTTY, true)

  const runtimeReport: DoctorRuntimeReport = {
    runtime: runtimeKind,
    runtimeVersion,
    nodeVersion,
    bunVersion,
    nodeCompatible,
    platform,
    arch,
    osRelease,
    sqlite: {
      status: sqliteCheck.available ? 'ok' : 'fail',
      available: sqliteCheck.available,
      detail: sqliteCheck.detail,
    },
    terminal: {
      isTty,
      colorMode,
      themeMode: effectiveThemeMode,
      resolvedAppearance,
      noColor,
      colorFgBg,
      term,
    },
  }

  // 3. Build list of built-in harnesses + configured custom profiles to probe in parallel
  const configuredProfiles: readonly HarnessProfile[] = mergedConfig
    ? Object.values(mergedConfig.profiles)
    : []
  const configuredByName = new Map<string, HarnessProfile>(
    configuredProfiles.map((profile) => [profile.name, profile] as const),
  )

  interface ProbeTarget {
    readonly name: string
    readonly harness: HarnessKind
    readonly kind: 'builtin' | 'profile'
    readonly command: string
    readonly model: string | null
    readonly thinking: string | null
    readonly useRegistryDriver: boolean
  }

  const probeTargets: ProbeTarget[] = []
  for (const builtin of AUTO_DETECT_HARNESSES) {
    const override = configuredByName.get(builtin)
    const harness: HarnessKind = override?.harness ?? builtin
    const command = override?.command ?? harness
    probeTargets.push({
      name: builtin,
      harness,
      kind: override !== undefined ? 'profile' : 'builtin',
      command,
      model: override?.model ?? null,
      thinking: override !== undefined ? (getProfileThinkingLevel(override) ?? null) : null,
      useRegistryDriver: override?.command === undefined && !requiresProfileCommand(harness),
    })
  }

  for (const profile of configuredProfiles) {
    if (isBuiltinHarnessName(profile.name)) {
      continue
    }
    const command = profile.command ?? profile.harness
    probeTargets.push({
      name: profile.name,
      harness: profile.harness,
      kind: 'profile',
      command,
      model: profile.model ?? null,
      thinking: getProfileThinkingLevel(profile) ?? null,
      useRegistryDriver: profile.command === undefined && !requiresProfileCommand(profile.harness),
    })
  }

  // Cache command probes so duplicate profiles sharing the same harness command don't spawn twice.
  const driverProbeCache = new Map<HarnessKind, Promise<CliAvailabilityResult>>()
  const customProbeCache = new Map<string, Promise<CliAvailabilityResult>>()

  const runHarnessProbe = (target: ProbeTarget): Promise<CliAvailabilityResult> => {
    if (target.useRegistryDriver && registry.has(target.harness)) {
      const existing = driverProbeCache.get(target.harness)
      if (existing !== undefined) {
        return existing
      }
      const promise = registry.get(target.harness).checkAvailable()
      driverProbeCache.set(target.harness, promise)
      return promise
    }

    if (requiresProfileCommand(target.harness)) {
      const cacheKey = `${target.harness}:${target.command}`
      const existing = customProbeCache.get(cacheKey)
      if (existing !== undefined) {
        return existing
      }
      const promise = resolveExec(target.command, env, platform).then(
        (resolved): CliAvailabilityResult =>
          resolved !== undefined
            ? { available: true, version: resolved }
            : { available: false, reason: `Command "${target.command}" not found on PATH` },
      )
      customProbeCache.set(cacheKey, promise)
      return promise
    }

    const cacheKey = `cmd:${target.command}`
    const existing = customProbeCache.get(cacheKey)
    if (existing !== undefined) {
      return existing
    }
    const promise = probeCmd(target.command, ['--version'], env, timeoutMs)
    customProbeCache.set(cacheKey, promise)
    return promise
  }

  const probeGit = async (): Promise<DoctorGitReport> => {
    const resolvedGit = await resolveExec('git', env, platform)
    if (resolvedGit === undefined) {
      return {
        available: false,
        resolvedPath: null,
        version: null,
        reason: 'Command "git" not found on PATH',
      }
    }
    const result = await probeCmd(resolvedGit, ['--version'], env, timeoutMs)
    return {
      available: result.available,
      resolvedPath: resolvedGit,
      version: result.version ?? null,
      reason: result.available ? null : (result.reason ?? 'git version check failed'),
    }
  }

  const detectWs = options.detectWorkspaceFn ?? detectWorkspace
  const checkSymlinkFn = options.checkSymlink ?? probeDirectoryLinkSupport
  const currentVersion = options.currentVersion ?? packageJson.version
  const checkUpdateFn =
    options.checkUpdateStatus ??
    (() =>
      probeDoctorUpdateStatus({
        currentVersion,
        homeDir,
        env,
        platform,
        arch,
        timeoutMs,
        ...(options.channelInfo !== undefined ? { channelInfo: options.channelInfo } : {}),
        ...(options.updateFetchImpl !== undefined ? { fetchImpl: options.updateFetchImpl } : {}),
      }))

  const [harnessReports, gitReport, symlinkReport, workspaceOutcome, updateReport] =
    await Promise.all([
      Promise.all(
        probeTargets.map(async (target): Promise<DoctorHarnessReport> => {
          const [resolvedPath, availability] = await Promise.all([
            resolveExec(target.command, env, platform),
            runHarnessProbe(target),
          ])
          const authHint = detectHarnessAuthHint(target.harness, env, homeDir)
          const remediation = buildHarnessRemediation(
            target.harness,
            target.command,
            platform,
            availability.available,
            authHint,
          )
          const status: DoctorCheckStatus = availability.available
            ? 'ok'
            : target.kind === 'profile'
              ? 'fail'
              : 'warn'

          return {
            name: target.name,
            harness: target.harness,
            kind: target.kind,
            command: target.command,
            resolvedPath: resolvedPath ?? null,
            available: availability.available,
            status,
            version: availability.version ?? null,
            reason: availability.available ? null : (availability.reason ?? 'Unavailable'),
            model: target.model,
            thinking: target.thinking,
            authHint,
            remediation,
          }
        }),
      ),
      probeGit(),
      checkSymlinkFn(platform),
      (async () => {
        try {
          const detected = await detectWs(cwd, {
            workspaceMode: effectiveWorkspaceMode,
            gitTimeoutMs: timeoutMs,
            env,
          })
          return { ok: true as const, detected }
        } catch (error) {
          const message =
            error instanceof WorkspaceError
              ? error.message
              : error instanceof Error
                ? error.message
                : String(error)
          return { ok: false as const, error: message }
        }
      })(),
      checkUpdateFn(),
    ])

  // 4. Pool & readiness evaluation (mirrors resolveHarnessPool tiering: config -> profiles -> auto-detected)
  const harnessByName = new Map<string, DoctorHarnessReport>(
    harnessReports.map((entry) => [entry.name, entry] as const),
  )

  const configuredDefaultPool = mergedConfig?.configDefaultPool
  let poolReport: DoctorPoolReport
  if (configuredDefaultPool !== undefined && configuredDefaultPool.length > 0) {
    const healthyProfiles: string[] = []
    const missingProfiles: string[] = []
    const unknownProfiles: string[] = []
    for (const profileName of configuredDefaultPool) {
      const isKnown = configuredByName.has(profileName) || isBuiltinHarnessName(profileName)
      if (!isKnown) {
        unknownProfiles.push(profileName)
        continue
      }
      const report = harnessByName.get(profileName)
      if (report?.available) {
        healthyProfiles.push(profileName)
      } else {
        missingProfiles.push(profileName)
      }
    }
    poolReport = {
      source: 'config',
      profiles: [...configuredDefaultPool],
      healthyProfiles,
      missingProfiles,
      unknownProfiles,
    }
  } else if (configuredProfiles.length > 0) {
    const profileNames = configuredProfiles.map((profile) => profile.name)
    const healthyProfiles: string[] = []
    const missingProfiles: string[] = []
    for (const profileName of profileNames) {
      const report = harnessByName.get(profileName)
      if (report?.available) {
        healthyProfiles.push(profileName)
      } else {
        missingProfiles.push(profileName)
      }
    }
    poolReport = {
      source: 'profiles',
      profiles: profileNames,
      healthyProfiles,
      missingProfiles,
      unknownProfiles: [],
    }
  } else {
    const autoDetected = harnessReports
      .filter((entry) => entry.available)
      .map((entry) => entry.name)
    poolReport = {
      source: autoDetected.length > 0 ? 'auto-detected' : 'none',
      profiles: autoDetected,
      healthyProfiles: autoDetected,
      missingProfiles: [],
      unknownProfiles: [],
    }
  }

  // 5. Workspace report
  const workspaceWarnings: string[] = []
  let workspaceReport: DoctorWorkspaceReport
  if (workspaceOutcome.ok) {
    const detected = workspaceOutcome.detected
    workspaceWarnings.push(...detected.warnings)
    if (detected.workspaceMode === 'sandbox' && !symlinkReport.supported) {
      workspaceWarnings.push(symlinkReport.detail)
    }
    workspaceReport = {
      cwd,
      status: workspaceWarnings.length > 0 ? 'warn' : 'ok',
      mode: detected.mode,
      workspaceMode: detected.workspaceMode,
      rootPath: detected.rootPath,
      currentBranch: detected.currentBranch,
      baseCommit: detected.baseCommit,
      hasUncommittedChanges: detected.hasUncommittedChanges,
      dirtyFileCount: detected.dirtyFiles.length,
      git: gitReport,
      symlinkCheck: symlinkReport,
      warnings: workspaceWarnings,
      error: null,
    }
  } else {
    workspaceReport = {
      cwd,
      status: 'fail',
      mode: 'unknown',
      workspaceMode: 'unknown',
      rootPath: null,
      currentBranch: null,
      baseCommit: null,
      hasUncommittedChanges: false,
      dirtyFileCount: 0,
      git: gitReport,
      symlinkCheck: symlinkReport,
      warnings: [],
      error: workspaceOutcome.error,
    }
  }

  // 6. Blocking issues & warnings
  const blockingIssues: string[] = []
  const warnings: string[] = []

  if (!runtimeReport.sqlite.available) {
    blockingIssues.push(runtimeReport.sqlite.detail)
  }
  if (!runtimeReport.nodeCompatible) {
    warnings.push(
      `Node.js ${runtimeReport.nodeVersion} is below recommended >=${String(MIN_NODE_MAJOR)}.${String(MIN_NODE_MINOR)}.0.`,
    )
  }

  for (const configErr of configInspection.invalidErrors) {
    blockingIssues.push(configErr)
  }
  for (const mergeErr of configMergeErrors) {
    blockingIssues.push(mergeErr)
  }

  if (workspaceReport.status === 'fail' && workspaceReport.error !== null) {
    blockingIssues.push(`Workspace not ready: ${workspaceReport.error}`)
  } else {
    warnings.push(...workspaceReport.warnings)
  }

  for (const unknownProfile of new Set(poolReport.unknownProfiles)) {
    blockingIssues.push(
      `Unknown harness profile "${unknownProfile}" in defaultPool (UNKNOWN_PROFILE). Define it in profiles or use a built-in Harness (${AUTO_DETECT_HARNESSES.join(', ')}).`,
    )
  }

  const healthyHarnessCount = harnessReports.filter((entry) => entry.available).length
  if (poolReport.source === 'config' || poolReport.source === 'profiles') {
    if (poolReport.healthyProfiles.length === 0) {
      const poolLabel = poolReport.source === 'config' ? 'Configured Pool' : 'Configured Profiles'
      blockingIssues.push(
        `${poolLabel} (${poolReport.profiles.join(', ')}) has no healthy Profiles available.`,
      )
    } else if (poolReport.missingProfiles.length > 0) {
      warnings.push(
        `Some configured Pool Profiles are unavailable: ${poolReport.missingProfiles.join(', ')}.`,
      )
    }
  } else if (healthyHarnessCount === 0) {
    blockingIssues.push(
      `No healthy Harness found on PATH (${AUTO_DETECT_HARNESSES.join(', ')}). Install at least one CLI harness before starting a Run.`,
    )
  }

  const ok = blockingIssues.length === 0
  return {
    ok,
    exitCode: ok ? 0 : 1,
    checkedAt: now().toISOString(),
    runtime: runtimeReport,
    update: updateReport,
    harnesses: harnessReports,
    pool: poolReport,
    workspace: workspaceReport,
    configs: configInspection.reports,
    blockingIssues,
    warnings,
  }
}

export async function handleDoctorCommand(
  command: { readonly json: boolean },
  options: DoctorOptions = {},
): Promise<DoctorCommandResult> {
  const report = await runDoctor(options)
  if (command.json) {
    return {
      exitCode: report.exitCode,
      stdout: `${JSON.stringify(report, null, 2)}\n`,
      stderr: '',
    }
  }
  return {
    exitCode: report.exitCode,
    stdout: formatDoctorReport(report),
    stderr: '',
  }
}
