import path from 'node:path'
import { applyUpdate, checkUpdate, type InstallChannel, type UpdateResult } from 'cli-ota'
import {
  isAutoUpdateDisabledByEnv,
  shouldAutoCheckUpdate,
  STANDALONE_VERIFY_ARGS,
  UPDATE_CHECK_INTERVAL_MS,
  type AutoUpdateGateOptions,
} from './auto'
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
import { resolveOtaPublicKey } from './public-key'
import {
  formatOtaTmpConflictGuidance,
  hasActiveCliOtaWorker,
  hasOtherLiveCliOtaSessions,
  isBinaryDirWritable,
  isOtaTmpConflictError,
  isUpdatableChannel,
  resolveOtaInstallDir,
  resolveOtaStatePath,
  writeCliOtaState,
  type CliOtaStateStatus,
} from './state'

export {
  isAutoUpdateDisabledByEnv,
  isUpdatableChannel,
  relaunchUpdatedExecutable,
  resolveRelaunchInvocation,
  runPackageManagerCommand,
  shouldAutoCheckUpdate,
  UPDATE_CHECK_INTERVAL_MS,
  type AutoUpdateGateOptions,
  type PackageManagerRunResult,
  type RelaunchExecutableFn,
  type RunPackageManagerFn,
  type RunPackageManagerOptions,
}

const DEFAULT_PM_COMMAND_TIMEOUT_MS = 120_000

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

export interface ExecuteUpdateOptions {
  readonly currentVersion: string
  readonly mode: 'check' | 'explicit'
  readonly homeDir?: string
  readonly cacheDir?: string
  readonly statePath?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly publicKey?: string
  readonly verifyArgs?: readonly string[]
  readonly channelInfo?: InstallChannelDetection
  readonly detectChannelOptions?: DetectInstallChannelOptions
  readonly fetchImpl?: typeof fetch
  readonly checkUpdateFn?: typeof checkUpdate
  readonly applyUpdateFn?: typeof applyUpdate
  readonly runPackageManagerFn?: RunPackageManagerFn
  readonly isDirWritableFn?: (binaryPath: string) => boolean
  readonly canApplyFn?: () => boolean | Promise<boolean>
  readonly isProcessAlive?: (pid: number) => boolean
  readonly currentPid?: number
  readonly nowMs?: () => number
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly killGraceMs?: number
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

function persistCliOtaStateSafely(
  statePath: string | null,
  checkedAt: number,
  status: CliOtaStateStatus,
  latestVersion: string | null,
  reason: string | null = null,
): void {
  if (statePath === null) {
    return
  }
  try {
    writeCliOtaState(statePath, {
      checkedAt,
      status,
      latestVersion,
      reason,
    })
  } catch {
    // State persistence failures must never crash explicit update commands.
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
      status: channel === 'unknown' ? 'manual_required' : 'skipped',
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

  const installDir = resolveOtaInstallDir(channelInfo, {
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
  })
  const statePath =
    options.statePath ??
    resolveOtaStatePath(channelInfo, {
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
    })

  // Respect an active detached cli-ota worker reservation rather than colliding with it.
  if (
    hasActiveCliOtaWorker(installDir, {
      nowMs,
      ...(options.isProcessAlive !== undefined ? { isProcessAlive: options.isProcessAlive } : {}),
    })
  ) {
    return {
      status: 'locked',
      channel,
      currentVersion: options.currentVersion,
      reason: 'Another sprawl update is currently in progress',
    }
  }

  const checkedAt = nowMs()
  const baseCanApply =
    options.canApplyFn ??
    (() =>
      !hasOtherLiveCliOtaSessions(installDir, {
        ...(options.currentPid !== undefined ? { currentPid: options.currentPid } : {}),
        ...(options.isProcessAlive !== undefined ? { isProcessAlive: options.isProcessAlive } : {}),
      }))
  const canApply = () => (isSignalAborted(options.signal) ? false : baseCanApply())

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
      if (isSignalAborted(options.signal)) {
        return buildAbortedResult(channel, options.currentVersion)
      }
      if (checkRes.status === 'current') {
        persistCliOtaStateSafely(
          statePath,
          checkedAt,
          'current',
          checkRes.latestVersion ?? options.currentVersion,
        )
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
      persistCliOtaStateSafely(statePath, checkedAt, 'manual', latestVersion)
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
      return {
        status: 'error',
        channel,
        currentVersion: options.currentVersion,
        reason: formatErrorMessage(error),
      }
    }
  }

  // POSIX standalone: writability pre-check -> idle check -> cli-ota.applyUpdate with verifyArgs & publicKey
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
        if (isSignalAborted(options.signal)) {
          return buildAbortedResult(channel, options.currentVersion)
        }
        if (checkRes.status === 'current') {
          persistCliOtaStateSafely(
            statePath,
            checkedAt,
            'current',
            checkRes.latestVersion ?? options.currentVersion,
          )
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
        if (latestVersion !== undefined) {
          persistCliOtaStateSafely(statePath, checkedAt, 'manual', latestVersion)
        }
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
        return {
          status: 'error',
          channel,
          currentVersion: options.currentVersion,
          reason: formatErrorMessage(error),
        }
      }
    }

    // Pre-check idle status before invoking cli-ota.applyUpdate so active sessions do not
    // download the full binary only to defer (canApply is still passed to applyUpdate for TOCTOU).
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
          persistCliOtaStateSafely(
            statePath,
            checkedAt,
            'current',
            checkRes.latestVersion ?? options.currentVersion,
          )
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
        return {
          status: 'deferred',
          channel,
          currentVersion: options.currentVersion,
          ...(checkRes.latestVersion !== undefined
            ? { latestVersion: checkRes.latestVersion }
            : {}),
          ...(checkRes.asset !== undefined ? { asset: checkRes.asset } : {}),
          reason: 'Active sprawl sessions are currently running',
        }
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

    const publicKey = resolveOtaPublicKey(options.publicKey)
    const verifyArgs = [...(options.verifyArgs ?? STANDALONE_VERIFY_ARGS)]

    try {
      const applied = await applyFn({
        ...SPRAWL_OTA_PRODUCT,
        currentVersion: options.currentVersion,
        channel: 'standalone',
        binaryPath,
        verifyArgs,
        ...(publicKey !== undefined ? { publicKey } : {}),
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
        persistCliOtaStateSafely(
          statePath,
          checkedAt,
          'current',
          applied.latestVersion ?? options.currentVersion,
        )
        return {
          status: 'current',
          channel,
          currentVersion: options.currentVersion,
          latestVersion: applied.latestVersion ?? options.currentVersion,
        }
      }

      if (applied.status === 'updated') {
        const latestVersion = applied.latestVersion ?? options.currentVersion
        persistCliOtaStateSafely(statePath, checkedAt, 'updated', latestVersion)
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
        return {
          status: 'deferred',
          channel,
          currentVersion: options.currentVersion,
          ...(applied.latestVersion !== undefined ? { latestVersion: applied.latestVersion } : {}),
          ...(applied.asset !== undefined ? { asset: applied.asset } : {}),
          reason: applied.reason ?? 'Active sprawl sessions are currently running',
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
      if (latestVersion !== undefined) {
        persistCliOtaStateSafely(statePath, checkedAt, 'manual', latestVersion)
      }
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
        return {
          status: 'manual_required',
          channel,
          currentVersion: options.currentVersion,
          reason: `Leftover staging file blocked update (${stagePath})`,
          manualHint: guidance,
          otaTmpPath: stagePath,
        }
      }
      return {
        status: 'error',
        channel,
        currentVersion: options.currentVersion,
        reason: formatErrorMessage(error),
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
      persistCliOtaStateSafely(
        statePath,
        checkedAt,
        'current',
        checkRes.latestVersion ?? options.currentVersion,
      )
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
      if (latestVersion !== undefined) {
        persistCliOtaStateSafely(statePath, checkedAt, 'manual', latestVersion)
      }
      return {
        status: 'manual_required',
        channel,
        currentVersion: options.currentVersion,
        ...(latestVersion !== undefined ? { latestVersion } : {}),
        ...(checkRes.reason !== undefined ? { reason: checkRes.reason } : {}),
      }
    }

    if (!(await canApply())) {
      if (isSignalAborted(options.signal)) {
        return buildAbortedResult(channel, options.currentVersion)
      }
      return {
        status: 'deferred',
        channel,
        currentVersion: options.currentVersion,
        latestVersion,
        command: pinnedCommand,
        reason: 'Active sprawl sessions are currently running',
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
      persistCliOtaStateSafely(statePath, checkedAt, 'updated', latestVersion)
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
    persistCliOtaStateSafely(statePath, checkedAt, 'manual', latestVersion)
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
    return {
      status: 'error',
      channel,
      currentVersion: options.currentVersion,
      reason: formatErrorMessage(error),
    }
  }
}
