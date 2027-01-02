import path from 'node:path'
import { applyUpdate, checkUpdate, type InstallChannel, type UpdateResult } from 'cli-ota'
import {
  detectInstallChannel,
  SPRAWL_OTA_PRODUCT,
  type DetectInstallChannelOptions,
  type InstallChannelDetection,
} from './channel'
import {
  relaunchUpdatedExecutable,
  resolveRelaunchInvocation,
  runPackageManagerCommand,
  type PackageManagerRunResult,
  type RelaunchExecutableFn,
  type RunPackageManagerFn,
  type RunPackageManagerOptions,
} from './process'
import {
  formatOtaTmpConflictGuidance,
  hasLiveActiveRuns,
  isBinaryDirWritable,
  isOtaTmpConflictError,
  isSemverAtLeast,
  isSemverNewer,
  isUpdatableChannel,
  readUpdateState,
  resolvePassiveUpdateNotice,
  withUpdateLock,
  writeUpdateState,
  type PassiveUpdateNotice,
  type UpdateState,
} from './state'

export {
  isUpdatableChannel,
  relaunchUpdatedExecutable,
  resolveRelaunchInvocation,
  runPackageManagerCommand,
  type PackageManagerRunResult,
  type RelaunchExecutableFn,
  type RunPackageManagerFn,
  type RunPackageManagerOptions,
}

export const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
const DEFAULT_PM_COMMAND_TIMEOUT_MS = 120_000

const AUTO_UPDATE_BLOCKED_COMMANDS = new Set([
  'ctl',
  'status',
  'inspect',
  'update',
  'doctor',
  'version',
])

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
  readonly signal?: AbortSignal
  readonly killGraceMs?: number
}

export interface BackgroundUpdateCheckOptions
  extends Omit<ExecuteUpdateOptions, 'mode'>, AutoUpdateGateOptions {
  readonly force?: boolean
  readonly checkIntervalMs?: number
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

function createAbortableFetch(
  baseFetch: typeof fetch | undefined,
  signal: AbortSignal | undefined,
): typeof fetch | undefined {
  if (signal === undefined) {
    return baseFetch
  }
  const effectiveFetch = baseFetch ?? globalThis.fetch
  const wrapped = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (signal.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error('Update check aborted'),
      )
    }
    const combinedSignal =
      init?.signal !== undefined && init.signal !== null
        ? AbortSignal.any([init.signal, signal])
        : signal
    return effectiveFetch(input, { ...init, signal: combinedSignal })
  }) as typeof fetch
  return wrapped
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
  const channelChanged = patch.channel !== undefined && patch.channel !== previous.channel
  const baseLatest = channelChanged ? null : previous.latest_version
  const baseStaged = channelChanged ? null : previous.staged_version
  const baseError = channelChanged ? null : previous.last_error

  const next: UpdateState = {
    last_checked_at:
      patch.last_checked_at !== undefined ? patch.last_checked_at : previous.last_checked_at,
    latest_version: patch.latest_version !== undefined ? patch.latest_version : baseLatest,
    staged_version: patch.staged_version !== undefined ? patch.staged_version : baseStaged,
    channel: patch.channel !== undefined ? patch.channel : previous.channel,
    last_error: patch.last_error !== undefined ? patch.last_error : baseError,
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

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function buildAbortedResult(
  channel: InstallChannel,
  currentVersion: string,
): UpdateExecutionResult {
  return {
    status: 'skipped',
    channel,
    currentVersion,
    reason: 'Update check aborted',
  }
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
  const fetchImpl = createAbortableFetch(options.fetchImpl, options.signal)
  const channelInfo =
    options.channelInfo ??
    detectInstallChannel({
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      platform,
      ...options.detectChannelOptions,
    })

  const { channel, binaryPath } = channelInfo

  if (isSignalAborted(options.signal)) {
    return buildAbortedResult(channel, options.currentVersion)
  }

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
        ...(fetchImpl !== undefined ? { fetchImpl } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      })
      if (isSignalAborted(options.signal)) {
        return buildAbortedResult(channel, options.currentVersion)
      }
      return mapCheckOnlyResult(result, channel, options.currentVersion)
    } catch (error) {
      if (isSignalAborted(options.signal)) {
        return buildAbortedResult(channel, options.currentVersion)
      }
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
      if (isSignalAborted(options.signal)) {
        return buildAbortedResult(channel, options.currentVersion)
      }

      const checkedAt = new Date(nowMs()).toISOString()
      const existingState = readUpdateState(options.homeDir)
      const alreadyStagedVersion =
        options.mode === 'background' &&
        existingState.channel === channel &&
        existingState.staged_version !== null &&
        isSemverNewer(existingState.staged_version, options.currentVersion)
          ? existingState.staged_version
          : null

      // Windows standalone: checkUpdate only, never attempt binary replacement
      if (channel === 'standalone' && platform === 'win32') {
        try {
          const checkRes = await checkFn({
            ...SPRAWL_OTA_PRODUCT,
            currentVersion: options.currentVersion,
            channel: 'standalone',
            platform,
            arch,
            ...(fetchImpl !== undefined ? { fetchImpl } : {}),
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
          if (isSignalAborted(options.signal)) {
            return buildAbortedResult(channel, options.currentVersion)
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

      // POSIX standalone: writability pre-check -> short-circuit if already staged -> cli-ota.applyUpdate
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
              ...(fetchImpl !== undefined ? { fetchImpl } : {}),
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
            if (isSignalAborted(options.signal)) {
              return buildAbortedResult(channel, options.currentVersion)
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

        // Avoid re-downloading/re-swapping an already-staged version on periodic 4h checks
        if (alreadyStagedVersion !== null) {
          try {
            const checkRes = await checkFn({
              ...SPRAWL_OTA_PRODUCT,
              currentVersion: options.currentVersion,
              channel: 'standalone',
              binaryPath,
              platform,
              arch,
              ...(fetchImpl !== undefined ? { fetchImpl } : {}),
              ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
            })
            if (checkRes.status === 'current') {
              persistStateSafely(options.homeDir, options.currentVersion, {
                last_checked_at: checkedAt,
                latest_version: checkRes.latestVersion ?? options.currentVersion,
                staged_version: null,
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
            if (
              checkRes.latestVersion !== undefined &&
              isSemverAtLeast(alreadyStagedVersion, checkRes.latestVersion)
            ) {
              persistStateSafely(options.homeDir, options.currentVersion, {
                last_checked_at: checkedAt,
                latest_version: alreadyStagedVersion,
                staged_version: alreadyStagedVersion,
                channel,
                last_error: null,
              })
              return {
                status: 'updated',
                channel,
                currentVersion: options.currentVersion,
                latestVersion: alreadyStagedVersion,
                stagedVersion: alreadyStagedVersion,
                ...(checkRes.asset !== undefined ? { asset: checkRes.asset } : {}),
                reason: `v${alreadyStagedVersion} is already staged and ready to reload`,
              }
            }
          } catch (error) {
            if (isSignalAborted(options.signal)) {
              return buildAbortedResult(channel, options.currentVersion)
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

        const baseCanApply =
          options.canApplyFn ??
          (() =>
            !hasLiveActiveRuns({
              ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
              ...(options.isProcessAlive !== undefined
                ? { isProcessAlive: options.isProcessAlive }
                : {}),
            }))
        const canApply = () => (isSignalAborted(options.signal) ? false : baseCanApply())

        // Pre-check idle status before invoking cli-ota.applyUpdate so active runs do not
        // download and verify the full binary only to defer (canApply is still passed for TOCTOU).
        if (options.applyUpdateFn === undefined && !(await canApply())) {
          if (isSignalAborted(options.signal)) {
            return buildAbortedResult(channel, options.currentVersion)
          }
          try {
            const checkRes = await checkFn({
              ...SPRAWL_OTA_PRODUCT,
              currentVersion: options.currentVersion,
              channel: 'standalone',
              binaryPath,
              platform,
              arch,
              ...(fetchImpl !== undefined ? { fetchImpl } : {}),
              ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
            })
            if (isSignalAborted(options.signal)) {
              return buildAbortedResult(channel, options.currentVersion)
            }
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
            // Leave last_checked_at unchanged on deferred so open-TUI polling stages once idle.
            persistStateSafely(options.homeDir, options.currentVersion, {
              ...(latestVersion !== undefined ? { latest_version: latestVersion } : {}),
              channel,
              last_error: null,
            })
            return {
              status: 'deferred',
              channel,
              currentVersion: options.currentVersion,
              ...(latestVersion !== undefined ? { latestVersion } : {}),
              ...(checkRes.asset !== undefined ? { asset: checkRes.asset } : {}),
              reason: 'Active sprawl runs are currently in progress',
            }
          } catch (error) {
            if (isSignalAborted(options.signal)) {
              return buildAbortedResult(channel, options.currentVersion)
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

        try {
          const applied = await applyFn({
            ...SPRAWL_OTA_PRODUCT,
            currentVersion: options.currentVersion,
            channel: 'standalone',
            binaryPath,
            platform,
            arch,
            canApply,
            ...(fetchImpl !== undefined ? { fetchImpl } : {}),
            ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          })

          if (isSignalAborted(options.signal)) {
            return buildAbortedResult(channel, options.currentVersion)
          }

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
            // Leave last_checked_at unchanged on deferred so open-TUI polling stages once idle.
            persistStateSafely(options.homeDir, options.currentVersion, {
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
          if (isSignalAborted(options.signal)) {
            return buildAbortedResult(channel, options.currentVersion)
          }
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
          ...(fetchImpl !== undefined ? { fetchImpl } : {}),
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        })

        if (isSignalAborted(options.signal)) {
          return buildAbortedResult(channel, options.currentVersion)
        }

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

        // Avoid re-running global npm/bun/pnpm install when the same or newer version is already staged
        if (alreadyStagedVersion !== null && isSemverAtLeast(alreadyStagedVersion, latestVersion)) {
          persistStateSafely(options.homeDir, options.currentVersion, {
            last_checked_at: checkedAt,
            latest_version: alreadyStagedVersion,
            staged_version: alreadyStagedVersion,
            channel,
            last_error: null,
          })
          return {
            status: 'updated',
            channel,
            currentVersion: options.currentVersion,
            latestVersion: alreadyStagedVersion,
            stagedVersion: alreadyStagedVersion,
            command: pinnedCommand,
            reason: `v${alreadyStagedVersion} is already staged and ready to reload`,
          }
        }

        const pmRes = await runPmFn(pinnedCommand, {
          ...(options.env !== undefined ? { env: options.env } : {}),
          timeoutMs: options.timeoutMs ?? DEFAULT_PM_COMMAND_TIMEOUT_MS,
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
          ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
        })

        if (isSignalAborted(options.signal)) {
          return buildAbortedResult(channel, options.currentVersion)
        }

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
        if (isSignalAborted(options.signal)) {
          return buildAbortedResult(channel, options.currentVersion)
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

export async function runBackgroundUpdateCheck(
  options: BackgroundUpdateCheckOptions,
): Promise<UpdateExecutionResult | null> {
  if (options.signal?.aborted === true) {
    return null
  }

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
  const channelChanged = state.channel !== null && state.channel !== channelInfo.channel
  if (options.force !== true && !channelChanged && !isUpdateCheckDue(state, nowMs(), intervalMs)) {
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
  const channelInfo =
    options.channelInfo ??
    detectInstallChannel({
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...options.detectChannelOptions,
    })

  const promise = runBackgroundUpdateCheck({ ...options, channelInfo })
    .then((result) => {
      const notice = resolvePassiveUpdateNotice(
        readUpdateState(options.homeDir),
        options.currentVersion,
        channelInfo.channel,
      )
      options.onComplete?.(result, notice)
      return result
    })
    .catch(() => null)
  return promise
}
