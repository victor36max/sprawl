import path from 'node:path'
import { applyUpdate, checkUpdate, type InstallChannel, type UpdateResult } from 'cli-ota'
import { STANDALONE_VERIFY_ARGS } from './auto'
import {
  detectInstallChannel,
  SPRAWL_OTA_PRODUCT,
  type DetectInstallChannelOptions,
  type InstallChannelDetection,
} from './channel'
import { runPackageManagerCommand, type RunPackageManagerFn } from './process'
import { resolveOtaPublicKey } from './public-key'
import {
  acquireExplicitUpdateLock,
  formatOtaTmpConflictGuidance,
  hasActiveCliOtaWorker,
  hasOtherLiveCliOtaSessions,
  isBinaryDirWritable,
  isOtaTmpConflictError,
  isUpdatableChannel,
  resolveOtaInstallDir,
} from './state'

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

type CheckedOutcome =
  | { readonly kind: 'done'; readonly result: UpdateExecutionResult }
  | { readonly kind: 'update'; readonly checkRes: UpdateResult }

async function runCheckedDiscovery(params: {
  readonly checkFn: typeof checkUpdate
  readonly channel: InstallChannel
  readonly currentVersion: string
  readonly binaryPath?: string
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}): Promise<CheckedOutcome> {
  try {
    const checkRes = await params.checkFn({
      ...SPRAWL_OTA_PRODUCT,
      currentVersion: params.currentVersion,
      channel: params.channel,
      ...(params.binaryPath !== undefined ? { binaryPath: params.binaryPath } : {}),
      platform: params.platform,
      arch: params.arch,
      ...(params.fetchImpl !== undefined ? { fetchImpl: params.fetchImpl } : {}),
      ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    })
    if (isSignalAborted(params.signal)) {
      return { kind: 'done', result: buildAbortedResult(params.channel, params.currentVersion) }
    }
    if (checkRes.status === 'current') {
      return {
        kind: 'done',
        result: {
          status: 'current',
          channel: params.channel,
          currentVersion: params.currentVersion,
          latestVersion: checkRes.latestVersion ?? params.currentVersion,
        },
      }
    }
    if (checkRes.status === 'skipped') {
      return {
        kind: 'done',
        result: {
          status: 'skipped',
          channel: params.channel,
          currentVersion: params.currentVersion,
          ...(checkRes.reason !== undefined ? { reason: checkRes.reason } : {}),
        },
      }
    }
    return { kind: 'update', checkRes }
  } catch (error) {
    if (isSignalAborted(params.signal)) {
      return { kind: 'done', result: buildAbortedResult(params.channel, params.currentVersion) }
    }
    return {
      kind: 'done',
      result: {
        status: 'error',
        channel: params.channel,
        currentVersion: params.currentVersion,
        reason: formatErrorMessage(error),
      },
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
    const discovery = await runCheckedDiscovery({
      checkFn,
      channel,
      currentVersion: options.currentVersion,
      ...(binaryPath !== undefined ? { binaryPath } : {}),
      platform,
      arch,
      ...(fetchImpl !== undefined ? { fetchImpl } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })
    if (discovery.kind === 'done') {
      return discovery.result
    }
    return mapCheckOnlyResult(discovery.checkRes, channel, options.currentVersion)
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

  // Windows standalone: read-only checkUpdate only, never mutates or locks
  if (channel === 'standalone' && platform === 'win32') {
    const discovery = await runCheckedDiscovery({
      checkFn,
      channel: 'standalone',
      currentVersion: options.currentVersion,
      platform,
      arch,
      ...(fetchImpl !== undefined ? { fetchImpl } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })
    if (discovery.kind === 'done') {
      return discovery.result
    }
    const { checkRes } = discovery
    const latestVersion = checkRes.latestVersion ?? options.currentVersion
    return {
      status: 'manual_required',
      channel,
      currentVersion: options.currentVersion,
      latestVersion,
      ...(checkRes.asset !== undefined ? { asset: checkRes.asset } : {}),
      reason: checkRes.reason ?? 'Replace the Windows executable manually',
      manualHint: buildReleaseDownloadHint(latestVersion, checkRes.asset),
    }
  }

  if (channel === 'standalone' && binaryPath === undefined) {
    return {
      status: 'manual_required',
      channel,
      currentVersion: options.currentVersion,
      reason: 'Could not determine standalone binary path',
      manualHint: `Download the latest release from https://github.com/${SPRAWL_OTA_PRODUCT.repo}/releases`,
    }
  }

  const installDir =
    options.statePath !== undefined
      ? path.dirname(options.statePath)
      : resolveOtaInstallDir(channelInfo, {
          ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
          ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
        })

  const explicitLockCacheDir =
    options.cacheDir ??
    (options.statePath !== undefined ? path.dirname(path.dirname(options.statePath)) : undefined)

  // Hold an exclusive lock for the entire explicit update (required by cli-ota.applyUpdate
  // and needed to serialize global npm/bun/pnpm upgrades across concurrent `sprawl update` runs).
  const explicitLock = acquireExplicitUpdateLock(channelInfo, {
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(explicitLockCacheDir !== undefined ? { cacheDir: explicitLockCacheDir } : {}),
    ...(options.currentPid !== undefined ? { currentPid: options.currentPid } : {}),
    nowMs,
    ...(options.isProcessAlive !== undefined ? { isProcessAlive: options.isProcessAlive } : {}),
  })
  if (explicitLock === null) {
    return {
      status: 'locked',
      channel,
      currentVersion: options.currentVersion,
      reason: 'Another sprawl update is currently in progress',
    }
  }

  try {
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

    const baseCanApply =
      options.canApplyFn ??
      (() =>
        !hasOtherLiveCliOtaSessions(installDir, {
          ...(options.currentPid !== undefined ? { currentPid: options.currentPid } : {}),
          ...(options.isProcessAlive !== undefined
            ? { isProcessAlive: options.isProcessAlive }
            : {}),
        }))
    const canApply = () => (isSignalAborted(options.signal) ? false : baseCanApply())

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
        const discovery = await runCheckedDiscovery({
          checkFn,
          channel: 'standalone',
          currentVersion: options.currentVersion,
          binaryPath,
          platform,
          arch,
          ...(fetchImpl !== undefined ? { fetchImpl } : {}),
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        })
        if (discovery.kind === 'done') {
          return discovery.result
        }
        const { checkRes } = discovery
        const latestVersion = checkRes.latestVersion
        const dirPath = path.dirname(binaryPath)
        const reason = `Install directory "${dirPath}" is not writable.`
        const manualHint =
          latestVersion !== undefined
            ? `${reason} ${buildReleaseDownloadHint(latestVersion, checkRes.asset)}`
            : `${reason} Update permissions or re-install sprawl manually.`
        return {
          status: 'manual_required',
          channel,
          currentVersion: options.currentVersion,
          ...(latestVersion !== undefined ? { latestVersion } : {}),
          ...(checkRes.asset !== undefined ? { asset: checkRes.asset } : {}),
          reason,
          manualHint,
        }
      }

      // Pre-check idle status before invoking cli-ota.applyUpdate so active sessions do not
      // download the full binary only to defer (canApply is still passed to applyUpdate for TOCTOU).
      if (options.applyUpdateFn === undefined && !(await canApply())) {
        if (isSignalAborted(options.signal)) {
          return buildAbortedResult(channel, options.currentVersion)
        }
        const discovery = await runCheckedDiscovery({
          checkFn,
          channel: 'standalone',
          currentVersion: options.currentVersion,
          binaryPath,
          platform,
          arch,
          ...(fetchImpl !== undefined ? { fetchImpl } : {}),
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        })
        if (discovery.kind === 'done') {
          return discovery.result
        }
        const { checkRes } = discovery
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
          return {
            status: 'current',
            channel,
            currentVersion: options.currentVersion,
            latestVersion: applied.latestVersion ?? options.currentVersion,
          }
        }

        if (applied.status === 'updated') {
          const latestVersion = applied.latestVersion ?? options.currentVersion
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
            ...(applied.latestVersion !== undefined
              ? { latestVersion: applied.latestVersion }
              : {}),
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
    const discovery = await runCheckedDiscovery({
      checkFn,
      channel,
      currentVersion: options.currentVersion,
      platform,
      arch,
      ...(fetchImpl !== undefined ? { fetchImpl } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })
    if (discovery.kind === 'done') {
      return discovery.result
    }
    const { checkRes } = discovery

    const latestVersion = checkRes.latestVersion
    const pinnedCommand = checkRes.command
    if (
      checkRes.status !== 'manual' ||
      latestVersion === undefined ||
      pinnedCommand === undefined ||
      pinnedCommand.length === 0
    ) {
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

    try {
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
  } finally {
    explicitLock.release()
  }
}
