import { spawn } from 'node:child_process'
import path from 'node:path'
import { applyUpdate, checkUpdate, type InstallChannel, type UpdateResult } from 'cli-ota'
import {
  detectInstallChannel,
  SPRAWL_OTA_PRODUCT,
  type DetectInstallChannelOptions,
  type InstallChannelDetection,
} from './channel'
import {
  formatOtaTmpConflictGuidance,
  hasLiveActiveRuns,
  isBinaryDirWritable,
  isOtaTmpConflictError,
  isSemverNewer,
  readUpdateState,
  resolvePassiveUpdateNotice,
  withUpdateLock,
  writeUpdateState,
  type PassiveUpdateNotice,
  type UpdateState,
} from './state'

export const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
export const TUI_UPDATE_POLL_INTERVAL_MS = 30 * 60 * 1000
const DEFAULT_PM_COMMAND_TIMEOUT_MS = 120_000
const PROCESS_GROUP_KILL_GRACE_MS = 2_000

const AUTO_UPDATE_BLOCKED_COMMANDS = new Set([
  'ctl',
  'status',
  'inspect',
  'update',
  'doctor',
  'version',
])

export type PackageManagerRunResult = {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export type RunPackageManagerFn = (
  command: readonly string[],
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly timeoutMs: number
  },
) => Promise<PackageManagerRunResult>

export type RelaunchExecutableFn = (
  args: readonly string[],
  options?: {
    readonly cwd?: string
    readonly env?: Readonly<Record<string, string | undefined>>
  },
) => Promise<number>

export type UpdateExecutionStatus =
  | 'current'
  | 'available'
  | 'updated'
  | 'deferred'
  | 'manual_required'
  | 'skipped'
  | 'locked'
  | 'error'

export interface UpdateExecutionResult {
  readonly status: UpdateExecutionStatus
  readonly channel: InstallChannel
  readonly currentVersion: string
  readonly latestVersion?: string
  readonly stagedVersion?: string
  readonly asset?: string
  readonly command?: readonly string[]
  readonly reason?: string
  readonly manualHint?: string
  readonly otaTmpPath?: string
}

export interface AutoUpdateGateOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly isTty?: boolean
  readonly headless?: boolean
  readonly command?: string
  readonly channel?: InstallChannel
}

export interface ExecuteUpdateOptions {
  readonly currentVersion: string
  readonly mode: 'check' | 'background' | 'explicit'
  readonly homeDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly channelInfo?: InstallChannelDetection
  readonly detectChannelOptions?: DetectInstallChannelOptions
  readonly fetchImpl?: typeof fetch
  readonly checkUpdateFn?: typeof checkUpdate
  readonly applyUpdateFn?: typeof applyUpdate
  readonly runPackageManagerFn?: RunPackageManagerFn
  readonly isDirWritableFn?: (binaryPath: string) => boolean
  readonly canApplyFn?: () => boolean | Promise<boolean>
  readonly isProcessAlive?: (pid: number) => boolean
  readonly nowMs?: () => number
  readonly timeoutMs?: number
}

export interface BackgroundUpdateCheckOptions
  extends Omit<ExecuteUpdateOptions, 'mode'>, AutoUpdateGateOptions {
  readonly force?: boolean
  readonly checkIntervalMs?: number
}

export interface TuiUpdatePollerOptions extends BackgroundUpdateCheckOptions {
  readonly pollIntervalMs?: number
  readonly onNoticeChange?: (notice: PassiveUpdateNotice | null) => void
}

export interface TuiUpdatePoller {
  getNotice(): PassiveUpdateNotice | null
  refreshFromDisk(): PassiveUpdateNotice | null
  pollNow(): Promise<PassiveUpdateNotice | null>
  stop(): void
}

function isTruthyEnvFlag(value: string | undefined): boolean {
  if (value === undefined) {
    return false
  }
  const normalized = value.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes'
}

export function isAutoUpdateDisabledByEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return isTruthyEnvFlag(env['SPRAWL_NO_AUTO_UPDATE']) || isTruthyEnvFlag(env['CI'])
}

export function isUpdatableChannel(channel: InstallChannel): boolean {
  return channel === 'standalone' || channel === 'npm' || channel === 'bun' || channel === 'pnpm'
}

export function shouldAutoCheckUpdate(options: AutoUpdateGateOptions = {}): boolean {
  const env = options.env ?? process.env
  if (isAutoUpdateDisabledByEnv(env)) {
    return false
  }
  if (options.headless === true) {
    return false
  }
  if (options.isTty !== true) {
    return false
  }
  if (options.command !== undefined && AUTO_UPDATE_BLOCKED_COMMANDS.has(options.command)) {
    return false
  }
  if (options.channel !== undefined && !isUpdatableChannel(options.channel)) {
    return false
  }
  return true
}

export function isUpdateCheckDue(
  state: UpdateState,
  nowMs: number = Date.now(),
  intervalMs: number = UPDATE_CHECK_INTERVAL_MS,
): boolean {
  if (state.last_checked_at === null) {
    return true
  }
  const lastMs = Date.parse(state.last_checked_at)
  if (Number.isNaN(lastMs)) {
    return true
  }
  return nowMs - lastMs >= intervalMs
}

function killProcessGroup(pid: number, signal: NodeJS.Signals, platform: NodeJS.Platform): void {
  try {
    if (platform !== 'win32') {
      process.kill(-pid, signal)
    } else {
      process.kill(pid, signal)
    }
  } catch {
    try {
      process.kill(pid, signal)
    } catch {
      // Process already exited.
    }
  }
}

export function runPackageManagerCommand(
  command: readonly string[],
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly timeoutMs: number
  },
): Promise<PackageManagerRunResult> {
  const executable = command[0]
  if (executable === undefined || executable.length === 0) {
    return Promise.resolve({
      exitCode: 1,
      stdout: '',
      stderr: 'Empty package manager command',
    })
  }

  return new Promise<PackageManagerRunResult>((resolvePromise) => {
    const platform = process.platform
    const child = spawn(executable, command.slice(1), {
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: platform !== 'win32',
      windowsHide: true,
    })

    let stdout = ''
    let stderr = ''
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const finish = (result: PackageManagerRunResult): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timeoutTimer)
      if (killTimer !== undefined) {
        clearTimeout(killTimer)
      }
      resolvePromise(result)
    }

    const timeoutTimer = setTimeout(() => {
      if (child.pid !== undefined) {
        killProcessGroup(child.pid, 'SIGTERM', platform)
        killTimer = setTimeout(() => {
          if (child.pid !== undefined) {
            killProcessGroup(child.pid, 'SIGKILL', platform)
          }
        }, PROCESS_GROUP_KILL_GRACE_MS)
        killTimer.unref()
      }
      finish({
        exitCode: 124,
        stdout,
        stderr:
          stderr.length > 0 ? stderr : `Command timed out after ${String(options.timeoutMs)}ms`,
      })
    }, options.timeoutMs)
    timeoutTimer.unref()

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 32_768) {
        stdout += chunk
      }
    })

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 32_768) {
        stderr += chunk
      }
    })

    child.once('error', (error) => {
      finish({
        exitCode: 1,
        stdout,
        stderr: error.message,
      })
    })

    child.once('close', (code) => {
      finish({
        exitCode: code ?? 1,
        stdout,
        stderr,
      })
    })
  })
}

function buildReleaseDownloadHint(latestVersion: string, asset?: string): string {
  const url = `https://github.com/${SPRAWL_OTA_PRODUCT.repo}/releases/tag/v${latestVersion}`
  return asset !== undefined
    ? `Download ${asset} from ${url} and replace the executable manually.`
    : `Download v${latestVersion} from ${url} and replace the executable manually.`
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function mergeUpdatedState(
  previous: UpdateState,
  patch: Partial<UpdateState>,
  currentVersion: string,
): UpdateState {
  const next: UpdateState = {
    last_checked_at:
      patch.last_checked_at !== undefined ? patch.last_checked_at : previous.last_checked_at,
    latest_version:
      patch.latest_version !== undefined ? patch.latest_version : previous.latest_version,
    staged_version:
      patch.staged_version !== undefined ? patch.staged_version : previous.staged_version,
    channel: patch.channel !== undefined ? patch.channel : previous.channel,
    last_error: patch.last_error !== undefined ? patch.last_error : previous.last_error,
  }
  if (next.staged_version !== null && !isSemverNewer(next.staged_version, currentVersion)) {
    return {
      ...next,
      staged_version: null,
    }
  }
  return next
}

function persistStateSafely(
  homeDir: string | undefined,
  currentVersion: string,
  patch: Partial<UpdateState>,
): void {
  try {
    const previous = readUpdateState(homeDir)
    const next = mergeUpdatedState(previous, patch, currentVersion)
    writeUpdateState(next, homeDir)
  } catch {
    // State persistence failures should never crash interactive CLI commands.
  }
}

export async function executeUpdateOperation(
  options: ExecuteUpdateOptions,
): Promise<UpdateExecutionResult> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const nowMs = options.nowMs ?? (() => Date.now())
  const checkFn = options.checkUpdateFn ?? checkUpdate
  const applyFn = options.applyUpdateFn ?? applyUpdate
  const runPmFn = options.runPackageManagerFn ?? runPackageManagerCommand
  const isDirWritable = options.isDirWritableFn ?? isBinaryDirWritable
  const channelInfo =
    options.channelInfo ??
    detectInstallChannel({
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      platform,
      ...options.detectChannelOptions,
    })

  const { channel, binaryPath } = channelInfo

  // Read-only --check path (never mutates binaries or runs package managers)
  if (options.mode === 'check') {
    if (!isUpdatableChannel(channel)) {
      return {
        status: 'skipped',
        channel,
        currentVersion: options.currentVersion,
        reason: channelInfo.reason ?? `Automatic updates are disabled for "${channel}" installs.`,
      }
    }
    try {
      const result = await checkFn({
        ...SPRAWL_OTA_PRODUCT,
        currentVersion: options.currentVersion,
        channel,
        ...(binaryPath !== undefined ? { binaryPath } : {}),
        platform,
        arch,
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      })
      return mapCheckOnlyResult(result, channel, options.currentVersion)
    } catch (error) {
      return {
        status: 'error',
        channel,
        currentVersion: options.currentVersion,
        reason: formatErrorMessage(error),
      }
    }
  }

  // Non-updatable channels never mutate anything
  if (!isUpdatableChannel(channel)) {
    return {
      status: channel === 'unknown' && options.mode === 'explicit' ? 'manual_required' : 'skipped',
      channel,
      currentVersion: options.currentVersion,
      reason: channelInfo.reason ?? `Cannot auto-update sprawl installed via "${channel}".`,
      ...(channel === 'unknown'
        ? {
            manualHint:
              'Upgrade sprawl using the package manager or installation method you originally used (e.g. Homebrew, Nix, npm, bun, pnpm, or GitHub Releases).',
          }
        : {}),
    }
  }

  const lockResult = await withUpdateLock(
    async (): Promise<UpdateExecutionResult> => {
      const checkedAt = new Date(nowMs()).toISOString()

      // Windows standalone: checkUpdate only, never attempt binary replacement
      if (channel === 'standalone' && platform === 'win32') {
        try {
          const checkRes = await checkFn({
            ...SPRAWL_OTA_PRODUCT,
            currentVersion: options.currentVersion,
            channel: 'standalone',
            platform,
            arch,
            ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
            ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          })
          if (checkRes.status === 'current') {
            persistStateSafely(options.homeDir, options.currentVersion, {
              last_checked_at: checkedAt,
              latest_version: checkRes.latestVersion ?? options.currentVersion,
              channel,
              last_error: null,
            })
            return {
              status: 'current',
              channel,
              currentVersion: options.currentVersion,
              latestVersion: checkRes.latestVersion ?? options.currentVersion,
            }
          }
          if (checkRes.status === 'skipped') {
            return {
              status: 'skipped',
              channel,
              currentVersion: options.currentVersion,
              ...(checkRes.reason !== undefined ? { reason: checkRes.reason } : {}),
            }
          }
          const latestVersion = checkRes.latestVersion ?? options.currentVersion
          persistStateSafely(options.homeDir, options.currentVersion, {
            last_checked_at: checkedAt,
            latest_version: latestVersion,
            channel,
            last_error: null,
          })
          return {
            status: 'manual_required',
            channel,
            currentVersion: options.currentVersion,
            latestVersion,
            ...(checkRes.asset !== undefined ? { asset: checkRes.asset } : {}),
            reason: checkRes.reason ?? 'Replace the Windows executable manually',
            manualHint: buildReleaseDownloadHint(latestVersion, checkRes.asset),
          }
        } catch (error) {
          const message = formatErrorMessage(error)
          persistStateSafely(options.homeDir, options.currentVersion, {
            last_checked_at: checkedAt,
            channel,
            last_error: message,
          })
          return {
            status: 'error',
            channel,
            currentVersion: options.currentVersion,
            reason: message,
          }
        }
      }

      // POSIX standalone: writability pre-check -> cli-ota.applyUpdate with canApply guard
      if (channel === 'standalone') {
        if (binaryPath === undefined) {
          return {
            status: 'manual_required',
            channel,
            currentVersion: options.currentVersion,
            reason: 'Could not determine standalone binary path',
            manualHint: `Download the latest release from https://github.com/${SPRAWL_OTA_PRODUCT.repo}/releases`,
          }
        }

        if (!isDirWritable(binaryPath)) {
          try {
            const checkRes = await checkFn({
              ...SPRAWL_OTA_PRODUCT,
              currentVersion: options.currentVersion,
              channel: 'standalone',
              binaryPath,
              platform,
              arch,
              ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
              ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
            })
            if (checkRes.status === 'current') {
              persistStateSafely(options.homeDir, options.currentVersion, {
                last_checked_at: checkedAt,
                latest_version: checkRes.latestVersion ?? options.currentVersion,
                channel,
                last_error: null,
              })
              return {
                status: 'current',
                channel,
                currentVersion: options.currentVersion,
                latestVersion: checkRes.latestVersion ?? options.currentVersion,
              }
            }
            const latestVersion = checkRes.latestVersion
            const dirPath = path.dirname(binaryPath)
            const reason = `Install directory "${dirPath}" is not writable.`
            const manualHint =
              latestVersion !== undefined
                ? `${reason} ${buildReleaseDownloadHint(latestVersion, checkRes.asset)}`
                : `${reason} Update permissions or re-install sprawl manually.`
            persistStateSafely(options.homeDir, options.currentVersion, {
              last_checked_at: checkedAt,
              ...(latestVersion !== undefined ? { latest_version: latestVersion } : {}),
              channel,
              last_error: reason,
            })
            return {
              status: 'manual_required',
              channel,
              currentVersion: options.currentVersion,
              ...(latestVersion !== undefined ? { latestVersion } : {}),
              ...(checkRes.asset !== undefined ? { asset: checkRes.asset } : {}),
              reason,
              manualHint,
            }
          } catch (error) {
            const message = formatErrorMessage(error)
            persistStateSafely(options.homeDir, options.currentVersion, {
              last_checked_at: checkedAt,
              channel,
              last_error: message,
            })
            return {
              status: 'error',
              channel,
              currentVersion: options.currentVersion,
              reason: message,
            }
          }
        }

        const canApply =
          options.canApplyFn ??
          (() =>
            !hasLiveActiveRuns({
              ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
              ...(options.isProcessAlive !== undefined
                ? { isProcessAlive: options.isProcessAlive }
                : {}),
            }))

        try {
          const applied = await applyFn({
            ...SPRAWL_OTA_PRODUCT,
            currentVersion: options.currentVersion,
            channel: 'standalone',
            binaryPath,
            platform,
            arch,
            canApply,
            ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
            ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          })

          if (applied.status === 'current') {
            persistStateSafely(options.homeDir, options.currentVersion, {
              last_checked_at: checkedAt,
              latest_version: applied.latestVersion ?? options.currentVersion,
              channel,
              last_error: null,
            })
            return {
              status: 'current',
              channel,
              currentVersion: options.currentVersion,
              latestVersion: applied.latestVersion ?? options.currentVersion,
            }
          }

          if (applied.status === 'updated') {
            const latestVersion = applied.latestVersion ?? options.currentVersion
            persistStateSafely(options.homeDir, options.currentVersion, {
              last_checked_at: checkedAt,
              latest_version: latestVersion,
              staged_version: latestVersion,
              channel,
              last_error: null,
            })
            return {
              status: 'updated',
              channel,
              currentVersion: options.currentVersion,
              latestVersion,
              stagedVersion: latestVersion,
              ...(applied.asset !== undefined ? { asset: applied.asset } : {}),
            }
          }

          if (applied.status === 'deferred') {
            const latestVersion = applied.latestVersion
            persistStateSafely(options.homeDir, options.currentVersion, {
              last_checked_at: checkedAt,
              ...(latestVersion !== undefined ? { latest_version: latestVersion } : {}),
              channel,
              last_error: null,
            })
            return {
              status: 'deferred',
              channel,
              currentVersion: options.currentVersion,
              ...(latestVersion !== undefined ? { latestVersion } : {}),
              ...(applied.asset !== undefined ? { asset: applied.asset } : {}),
              reason: applied.reason ?? 'Active sprawl runs are currently in progress',
            }
          }

          if (applied.status === 'skipped') {
            return {
              status: 'skipped',
              channel,
              currentVersion: options.currentVersion,
              ...(applied.reason !== undefined ? { reason: applied.reason } : {}),
            }
          }

          const latestVersion = applied.latestVersion
          persistStateSafely(options.homeDir, options.currentVersion, {
            last_checked_at: checkedAt,
            ...(latestVersion !== undefined ? { latest_version: latestVersion } : {}),
            channel,
            last_error: applied.reason ?? null,
          })
          return {
            status: 'manual_required',
            channel,
            currentVersion: options.currentVersion,
            ...(latestVersion !== undefined ? { latestVersion } : {}),
            ...(applied.asset !== undefined ? { asset: applied.asset } : {}),
            ...(applied.reason !== undefined ? { reason: applied.reason } : {}),
            ...(latestVersion !== undefined
              ? { manualHint: buildReleaseDownloadHint(latestVersion, applied.asset) }
              : {}),
          }
        } catch (error) {
          if (isOtaTmpConflictError(error, binaryPath)) {
            const guidance = formatOtaTmpConflictGuidance(binaryPath)
            const stagePath = `${binaryPath}.ota.tmp`
            persistStateSafely(options.homeDir, options.currentVersion, {
              last_checked_at: checkedAt,
              channel,
              last_error: guidance,
            })
            return {
              status: 'manual_required',
              channel,
              currentVersion: options.currentVersion,
              reason: `Leftover staging file blocked update (${stagePath})`,
              manualHint: guidance,
              otaTmpPath: stagePath,
            }
          }
          const message = formatErrorMessage(error)
          persistStateSafely(options.homeDir, options.currentVersion, {
            last_checked_at: checkedAt,
            channel,
            last_error: message,
          })
          return {
            status: 'error',
            channel,
            currentVersion: options.currentVersion,
            reason: message,
          }
        }
      }

      // Verified global npm / bun / pnpm
      try {
        const checkRes = await checkFn({
          ...SPRAWL_OTA_PRODUCT,
          currentVersion: options.currentVersion,
          channel,
          platform,
          arch,
          ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        })

        if (checkRes.status === 'current') {
          persistStateSafely(options.homeDir, options.currentVersion, {
            last_checked_at: checkedAt,
            latest_version: checkRes.latestVersion ?? options.currentVersion,
            channel,
            last_error: null,
          })
          return {
            status: 'current',
            channel,
            currentVersion: options.currentVersion,
            latestVersion: checkRes.latestVersion ?? options.currentVersion,
          }
        }

        if (checkRes.status === 'skipped') {
          return {
            status: 'skipped',
            channel,
            currentVersion: options.currentVersion,
            ...(checkRes.reason !== undefined ? { reason: checkRes.reason } : {}),
          }
        }

        const latestVersion = checkRes.latestVersion
        const pinnedCommand = checkRes.command
        if (
          checkRes.status !== 'manual' ||
          latestVersion === undefined ||
          pinnedCommand === undefined ||
          pinnedCommand.length === 0
        ) {
          persistStateSafely(options.homeDir, options.currentVersion, {
            last_checked_at: checkedAt,
            ...(latestVersion !== undefined ? { latest_version: latestVersion } : {}),
            channel,
            last_error: null,
          })
          return {
            status: 'manual_required',
            channel,
            currentVersion: options.currentVersion,
            ...(latestVersion !== undefined ? { latestVersion } : {}),
            ...(checkRes.reason !== undefined ? { reason: checkRes.reason } : {}),
          }
        }

        const pmRes = await runPmFn(pinnedCommand, {
          ...(options.env !== undefined ? { env: options.env } : {}),
          timeoutMs: options.timeoutMs ?? DEFAULT_PM_COMMAND_TIMEOUT_MS,
        })

        if (pmRes.exitCode === 0) {
          persistStateSafely(options.homeDir, options.currentVersion, {
            last_checked_at: checkedAt,
            latest_version: latestVersion,
            staged_version: latestVersion,
            channel,
            last_error: null,
          })
          return {
            status: 'updated',
            channel,
            currentVersion: options.currentVersion,
            latestVersion,
            stagedVersion: latestVersion,
            command: pinnedCommand,
          }
        }

        const failureDetail =
          pmRes.stderr.trim() ||
          pmRes.stdout.trim() ||
          `Package manager exited with code ${String(pmRes.exitCode)}`
        persistStateSafely(options.homeDir, options.currentVersion, {
          last_checked_at: checkedAt,
          latest_version: latestVersion,
          channel,
          last_error: failureDetail,
        })
        return {
          status: 'manual_required',
          channel,
          currentVersion: options.currentVersion,
          latestVersion,
          command: pinnedCommand,
          reason: failureDetail,
          manualHint: `Run "${pinnedCommand.join(' ')}" to upgrade manually.`,
        }
      } catch (error) {
        const message = formatErrorMessage(error)
        persistStateSafely(options.homeDir, options.currentVersion, {
          last_checked_at: checkedAt,
          channel,
          last_error: message,
        })
        return {
          status: 'error',
          channel,
          currentVersion: options.currentVersion,
          reason: message,
        }
      }
    },
    {
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
      ...(options.isProcessAlive !== undefined ? { isProcessAlive: options.isProcessAlive } : {}),
    },
  )

  if (!lockResult.acquired) {
    return {
      status: 'locked',
      channel,
      currentVersion: options.currentVersion,
      reason: 'Another sprawl update is currently in progress',
    }
  }

  return lockResult.value
}

function mapCheckOnlyResult(
  result: UpdateResult,
  channel: InstallChannel,
  currentVersion: string,
): UpdateExecutionResult {
  switch (result.status) {
    case 'current':
      return {
        status: 'current',
        channel,
        currentVersion,
        latestVersion: result.latestVersion ?? currentVersion,
      }
    case 'available':
      return {
        status: 'available',
        channel,
        currentVersion,
        ...(result.latestVersion !== undefined ? { latestVersion: result.latestVersion } : {}),
        ...(result.asset !== undefined ? { asset: result.asset } : {}),
      }
    case 'manual': {
      const manualHint =
        result.command !== undefined && result.command.length > 0
          ? `Run "${result.command.join(' ')}" to upgrade.`
          : result.latestVersion !== undefined
            ? buildReleaseDownloadHint(result.latestVersion, result.asset)
            : result.reason
      return {
        status: 'manual_required',
        channel,
        currentVersion,
        ...(result.latestVersion !== undefined ? { latestVersion: result.latestVersion } : {}),
        ...(result.asset !== undefined ? { asset: result.asset } : {}),
        ...(result.command !== undefined ? { command: result.command } : {}),
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
        ...(manualHint !== undefined ? { manualHint } : {}),
      }
    }
    case 'skipped':
    default:
      return {
        status: 'skipped',
        channel,
        currentVersion,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      }
  }
}

export async function runBackgroundUpdateCheck(
  options: BackgroundUpdateCheckOptions,
): Promise<UpdateExecutionResult | null> {
  const channelInfo =
    options.channelInfo ??
    detectInstallChannel({
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...options.detectChannelOptions,
    })

  if (
    !shouldAutoCheckUpdate({
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.isTty !== undefined ? { isTty: options.isTty } : {}),
      ...(options.headless !== undefined ? { headless: options.headless } : {}),
      ...(options.command !== undefined ? { command: options.command } : {}),
      channel: channelInfo.channel,
    })
  ) {
    return null
  }

  const nowMs = options.nowMs ?? (() => Date.now())
  const intervalMs = options.checkIntervalMs ?? UPDATE_CHECK_INTERVAL_MS
  const state = readUpdateState(options.homeDir)
  if (options.force !== true && !isUpdateCheckDue(state, nowMs(), intervalMs)) {
    return null
  }

  try {
    return await executeUpdateOperation({
      ...options,
      channelInfo,
      mode: 'background',
    })
  } catch {
    return null
  }
}

export function maybeScheduleAutoUpdate(
  options: BackgroundUpdateCheckOptions & {
    readonly onComplete?: (
      result: UpdateExecutionResult | null,
      notice: PassiveUpdateNotice | null,
    ) => void
  },
): Promise<UpdateExecutionResult | null> {
  const promise = runBackgroundUpdateCheck(options)
    .then((result) => {
      const notice = resolvePassiveUpdateNotice(
        readUpdateState(options.homeDir),
        options.currentVersion,
      )
      options.onComplete?.(result, notice)
      return result
    })
    .catch(() => null)
  return promise
}

function areNoticesEqual(a: PassiveUpdateNotice | null, b: PassiveUpdateNotice | null): boolean {
  if (a === b) {
    return true
  }
  if (a === null || b === null) {
    return false
  }
  return (
    a.kind === b.kind &&
    a.version === b.version &&
    a.channel === b.channel &&
    a.upgradeHint === b.upgradeHint
  )
}

export function createTuiUpdatePoller(options: TuiUpdatePollerOptions): TuiUpdatePoller {
  let stopped = false
  let inFlight = false
  let currentNotice = resolvePassiveUpdateNotice(
    readUpdateState(options.homeDir),
    options.currentVersion,
  )

  const notifyIfChanged = (nextNotice: PassiveUpdateNotice | null): PassiveUpdateNotice | null => {
    if (stopped) {
      return currentNotice
    }
    if (!areNoticesEqual(currentNotice, nextNotice)) {
      currentNotice = nextNotice
      options.onNoticeChange?.(currentNotice)
    }
    return currentNotice
  }

  const refreshFromDisk = (): PassiveUpdateNotice | null => {
    const nextNotice = resolvePassiveUpdateNotice(
      readUpdateState(options.homeDir),
      options.currentVersion,
    )
    return notifyIfChanged(nextNotice)
  }

  const pollNow = async (): Promise<PassiveUpdateNotice | null> => {
    if (stopped) {
      return currentNotice
    }
    refreshFromDisk()
    if (inFlight) {
      return currentNotice
    }
    inFlight = true
    try {
      await runBackgroundUpdateCheck(options)
      return refreshFromDisk()
    } finally {
      inFlight = false
    }
  }

  const pollIntervalMs = options.pollIntervalMs ?? TUI_UPDATE_POLL_INTERVAL_MS
  let timer: ReturnType<typeof setInterval> | null = null
  if (pollIntervalMs > 0) {
    timer = setInterval(() => {
      void pollNow()
    }, pollIntervalMs)
    timer.unref()
  }

  // Trigger an initial background check asynchronously if the 4-hour TTL is due.
  void pollNow()

  return {
    getNotice(): PassiveUpdateNotice | null {
      return currentNotice
    },
    refreshFromDisk,
    pollNow,
    stop(): void {
      if (stopped) {
        return
      }
      stopped = true
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    },
  }
}

export function resolveRelaunchInvocation(
  args: readonly string[],
  options: {
    readonly channelInfo?: InstallChannelDetection
    readonly execPath?: string
    readonly argv1?: string
  } = {},
): { readonly command: string; readonly args: readonly string[] } {
  const channelInfo = options.channelInfo ?? detectInstallChannel()
  const execPath = options.execPath ?? process.execPath
  const argv1 = options.argv1 ?? process.argv[1]

  if (channelInfo.channel === 'standalone' && channelInfo.binaryPath !== undefined) {
    return {
      command: channelInfo.binaryPath,
      args: [...args],
    }
  }

  if (argv1 !== undefined && argv1.length > 0) {
    const normalized = argv1.replaceAll('\\', '/').toLowerCase()
    // pnpm global upgrades update the bin symlink to a new .pnpm/sprawl@<ver> directory;
    // re-execing the `sprawl` command on PATH picks up the newly installed version cleanly.
    if (normalized.includes('/.pnpm/')) {
      return {
        command: SPRAWL_OTA_PRODUCT.binaryName,
        args: [...args],
      }
    }
    return {
      command: execPath,
      args: [argv1, ...args],
    }
  }

  return {
    command: SPRAWL_OTA_PRODUCT.binaryName,
    args: [...args],
  }
}

export function relaunchUpdatedExecutable(
  args: readonly string[],
  options: {
    readonly cwd?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly channelInfo?: InstallChannelDetection
  } = {},
): Promise<number> {
  const invocation = resolveRelaunchInvocation(
    args,
    options.channelInfo !== undefined ? { channelInfo: options.channelInfo } : {},
  )
  return new Promise<number>((resolveExit) => {
    const child = spawn(invocation.command, [...invocation.args], {
      cwd: options.cwd ?? process.cwd(),
      env: options.env ?? process.env,
      stdio: 'inherit',
    })
    child.once('error', () => {
      resolveExit(1)
    })
    child.once('close', (code, signal) => {
      if (code !== null) {
        resolveExit(code)
        return
      }
      if (signal === 'SIGINT') {
        resolveExit(130)
        return
      }
      if (signal === 'SIGTERM') {
        resolveExit(143)
        return
      }
      resolveExit(1)
    })
  })
}
