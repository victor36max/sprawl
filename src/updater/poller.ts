import path from 'node:path'
import { shouldAutoCheckUpdate, UPDATE_CHECK_INTERVAL_MS, type AutoUpdateGateOptions } from './auto'
import { detectInstallChannel } from './channel'
import {
  formatDefaultUpgradeHint,
  hasActiveCliOtaWorker,
  isOtaCheckDue,
  isSemverNewer,
  readCliOtaState,
  resolveOtaInstallDir,
  resolveOtaStatePath,
  resolvePassiveUpdateNotice,
  type CliOtaState,
  type PassiveUpdateNotice,
} from './state'
import { executeUpdateOperation, type ExecuteUpdateOptions } from './worker'

export const TUI_UPDATE_POLL_INTERVAL_MS = 30 * 60 * 1000
export const TUI_WORKER_RECONCILE_INTERVAL_MS = 2_000
const WORKER_LAUNCH_GRACE_MS = 30_000

export interface TuiUpdatePollerOptions
  extends Omit<ExecuteUpdateOptions, 'mode'>, AutoUpdateGateOptions {
  readonly pollIntervalMs?: number
  readonly workerPollIntervalMs?: number
  readonly checkIntervalMs?: number
  readonly autoUpdateScheduled?: boolean
  readonly force?: boolean
  readonly onNoticeChange?: (notice: PassiveUpdateNotice | null) => void
}

export interface TuiUpdatePoller {
  getNotice(): PassiveUpdateNotice | null
  refreshFromDisk(): PassiveUpdateNotice | null
  pollNow(): Promise<PassiveUpdateNotice | null>
  stop(): Promise<void>
}

function arePassiveNoticesEqual(
  a: PassiveUpdateNotice | null,
  b: PassiveUpdateNotice | null,
): boolean {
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
    (a.waitingWorker ?? false) === (b.waitingWorker ?? false) &&
    a.upgradeHint === b.upgradeHint
  )
}

function promoteForWaitingWorker(
  notice: PassiveUpdateNotice,
  waitingWorker: boolean,
): PassiveUpdateNotice {
  if (!waitingWorker || notice.kind === 'staged') {
    return notice
  }
  return {
    kind: 'staged',
    version: notice.version,
    channel: notice.channel,
    waitingWorker: true,
  }
}

export function createTuiUpdatePoller(options: TuiUpdatePollerOptions): TuiUpdatePoller {
  const channelInfo =
    options.channelInfo ??
    detectInstallChannel({
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...options.detectChannelOptions,
    })

  const statePath =
    options.statePath ??
    resolveOtaStatePath(channelInfo, {
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
    })
  const installDir =
    options.statePath !== undefined
      ? path.dirname(options.statePath)
      : resolveOtaInstallDir(channelInfo, {
          ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
          ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
        })

  const abortController = new AbortController()
  const nowMs = options.nowMs ?? (() => Date.now())
  const checkIntervalMs = options.checkIntervalMs ?? UPDATE_CHECK_INTERVAL_MS
  const pollIntervalMs = options.pollIntervalMs ?? TUI_UPDATE_POLL_INTERVAL_MS
  const workerPollIntervalMs = options.workerPollIntervalMs ?? TUI_WORKER_RECONCILE_INTERVAL_MS
  let stopped = false
  let inFlightPromise: Promise<PassiveUpdateNotice | null> | null = null
  let lastMemoryCheckMs: number | null = null
  let memoryAvailableNotice: PassiveUpdateNotice | null = null

  const isWorkerActive = (): boolean =>
    hasActiveCliOtaWorker(installDir, {
      nowMs,
      ...(options.isProcessAlive !== undefined ? { isProcessAlive: options.isProcessAlive } : {}),
    })

  const initialDiskState = readCliOtaState(statePath)
  const initialDiskCheckedAt = initialDiskState.checkedAt
  let acknowledgedErrorCheckedAt: number | null =
    initialDiskState.status === 'error' ? initialDiskState.checkedAt : null

  const applyDiskState = (
    diskState: CliOtaState,
    waitingWorker: boolean,
  ): PassiveUpdateNotice | null => {
    if (
      diskState.status === 'current' &&
      diskState.checkedAt !== null &&
      lastMemoryCheckMs !== null &&
      diskState.checkedAt >= lastMemoryCheckMs
    ) {
      memoryAvailableNotice = null
    }
    if (
      !waitingWorker &&
      diskState.status === 'error' &&
      diskState.checkedAt !== null &&
      diskState.checkedAt !== acknowledgedErrorCheckedAt
    ) {
      acknowledgedErrorCheckedAt = diskState.checkedAt
      memoryAvailableNotice = null
    }
    return resolvePassiveUpdateNotice(diskState, options.currentVersion, channelInfo.channel, {
      waitingWorker,
    })
  }

  const resolveEffectiveNotice = (
    diskNotice: PassiveUpdateNotice | null,
    waitingWorker: boolean,
  ): PassiveUpdateNotice | null => {
    if (diskNotice !== null) {
      if (diskNotice.kind === 'staged') {
        return diskNotice
      }
      if (
        memoryAvailableNotice !== null &&
        isSemverNewer(memoryAvailableNotice.version, diskNotice.version)
      ) {
        return promoteForWaitingWorker(memoryAvailableNotice, waitingWorker)
      }
      return promoteForWaitingWorker(diskNotice, waitingWorker)
    }
    if (memoryAvailableNotice !== null) {
      return promoteForWaitingWorker(memoryAvailableNotice, waitingWorker)
    }
    return null
  }

  const initialWorkerActive = isWorkerActive()
  let sawActiveWorker = initialWorkerActive
  let currentNotice = resolveEffectiveNotice(
    applyDiskState(initialDiskState, initialWorkerActive),
    initialWorkerActive,
  )

  const notifyIfChanged = (nextNotice: PassiveUpdateNotice | null): PassiveUpdateNotice | null => {
    if (stopped) {
      return currentNotice
    }
    if (!arePassiveNoticesEqual(currentNotice, nextNotice)) {
      currentNotice = nextNotice
      options.onNoticeChange?.(currentNotice)
    }
    return currentNotice
  }

  let timer: ReturnType<typeof setInterval> | null = null
  let initialWorkerTimer: ReturnType<typeof setTimeout> | null = null
  let workerTimer: ReturnType<typeof setInterval> | null = null
  let workerWatchStartedAtMs: number | null = null

  const stopWorkerWatch = (): void => {
    if (workerTimer !== null) {
      clearInterval(workerTimer)
      workerTimer = null
    }
    workerWatchStartedAtMs = null
  }

  const reconcileWorkerTick = (): void => {
    if (stopped) {
      stopWorkerWatch()
      return
    }
    const waitingWorker = isWorkerActive()
    if (waitingWorker) {
      sawActiveWorker = true
    }
    const diskState = readCliOtaState(statePath)
    const diskNotice = applyDiskState(diskState, waitingWorker)
    notifyIfChanged(resolveEffectiveNotice(diskNotice, waitingWorker))
    if (!waitingWorker) {
      const diskProgressed =
        diskState.checkedAt !== null && diskState.checkedAt !== initialDiskCheckedAt
      const launchTimedOut =
        workerWatchStartedAtMs !== null &&
        nowMs() - workerWatchStartedAtMs >= WORKER_LAUNCH_GRACE_MS
      if (sawActiveWorker || diskNotice !== null || diskProgressed || launchTimedOut) {
        stopWorkerWatch()
      }
    }
  }

  const startWorkerWatch = (): void => {
    if (stopped || workerTimer !== null || pollIntervalMs <= 0 || workerPollIntervalMs <= 0) {
      return
    }
    workerWatchStartedAtMs = nowMs()
    workerTimer = setInterval(() => {
      reconcileWorkerTick()
    }, workerPollIntervalMs)
    workerTimer.unref()
  }

  const refreshFromDisk = (): PassiveUpdateNotice | null => {
    const waitingWorker = isWorkerActive()
    if (waitingWorker) {
      sawActiveWorker = true
      startWorkerWatch()
    } else if (sawActiveWorker) {
      stopWorkerWatch()
    }
    const diskState = readCliOtaState(statePath)
    const diskNotice = applyDiskState(diskState, waitingWorker)
    return notifyIfChanged(resolveEffectiveNotice(diskNotice, waitingWorker))
  }

  const canRunPassiveCheck = (): boolean =>
    shouldAutoCheckUpdate({
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.isTty !== undefined ? { isTty: options.isTty } : {}),
      ...(options.headless !== undefined ? { headless: options.headless } : {}),
      ...(options.command !== undefined ? { command: options.command } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      channel: channelInfo.channel,
    })

  const pollNow = (): Promise<PassiveUpdateNotice | null> => {
    if (stopped) {
      return Promise.resolve(currentNotice)
    }
    const waitingWorker = isWorkerActive()
    if (waitingWorker) {
      sawActiveWorker = true
      startWorkerWatch()
    } else if (sawActiveWorker) {
      stopWorkerWatch()
    }
    const diskState = readCliOtaState(statePath)
    const diskNotice = applyDiskState(diskState, waitingWorker)
    notifyIfChanged(resolveEffectiveNotice(diskNotice, waitingWorker))

    if (diskNotice?.kind === 'staged' || !canRunPassiveCheck()) {
      return Promise.resolve(currentNotice)
    }

    const now = nowMs()
    const diskDue = isOtaCheckDue(diskState, now, checkIntervalMs)
    const memoryDue = lastMemoryCheckMs === null || now - lastMemoryCheckMs >= checkIntervalMs
    const workerNeedsVersionDiscovery =
      (waitingWorker || options.autoUpdateScheduled === true) && memoryAvailableNotice === null
    if (options.force !== true && !workerNeedsVersionDiscovery && (!diskDue || !memoryDue)) {
      return Promise.resolve(currentNotice)
    }

    if (inFlightPromise !== null) {
      return inFlightPromise
    }

    inFlightPromise = (async (): Promise<PassiveUpdateNotice | null> => {
      try {
        const res = await executeUpdateOperation({
          ...options,
          channelInfo,
          mode: 'check',
          signal: abortController.signal,
        })
        if (stopped || abortController.signal.aborted) {
          return currentNotice
        }
        lastMemoryCheckMs = nowMs()
        if (
          (res.status === 'available' || res.status === 'manual_required') &&
          res.latestVersion !== undefined &&
          isSemverNewer(res.latestVersion, options.currentVersion)
        ) {
          const upgradeHint = formatDefaultUpgradeHint(channelInfo.channel, res.latestVersion)
          memoryAvailableNotice = {
            kind: 'available',
            version: res.latestVersion,
            channel: channelInfo.channel,
            ...(upgradeHint !== undefined ? { upgradeHint } : {}),
          }
        } else if (res.status === 'current') {
          memoryAvailableNotice = null
        }
        return refreshFromDisk()
      } catch {
        return refreshFromDisk()
      } finally {
        inFlightPromise = null
      }
    })()

    return inFlightPromise
  }

  if (pollIntervalMs > 0) {
    timer = setInterval(() => {
      void pollNow()
    }, pollIntervalMs)
    timer.unref()
    if (options.autoUpdateScheduled === true || initialWorkerActive) {
      startWorkerWatch()
      if (currentNotice === null && canRunPassiveCheck()) {
        initialWorkerTimer = setTimeout(() => {
          initialWorkerTimer = null
          void pollNow()
        }, 0)
        initialWorkerTimer.unref()
      }
    }
  }

  return {
    getNotice(): PassiveUpdateNotice | null {
      return currentNotice
    },
    refreshFromDisk,
    pollNow,
    async stop(): Promise<void> {
      if (!stopped) {
        stopped = true
        stopWorkerWatch()
        if (initialWorkerTimer !== null) {
          clearTimeout(initialWorkerTimer)
          initialWorkerTimer = null
        }
        if (timer !== null) {
          clearInterval(timer)
          timer = null
        }
        abortController.abort(new Error('Update poller stopped'))
      }
      if (inFlightPromise !== null) {
        try {
          await inFlightPromise
        } catch {
          // Ignore cancellation errors on shutdown.
        }
      }
    },
  }
}
