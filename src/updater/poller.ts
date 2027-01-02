import { shouldAutoCheckUpdate, UPDATE_CHECK_INTERVAL_MS, type AutoUpdateGateOptions } from './auto'
import { detectInstallChannel } from './channel'
import {
  formatDefaultUpgradeHint,
  isOtaCheckDue,
  isSemverNewer,
  readCliOtaState,
  resolveOtaStatePath,
  resolvePassiveUpdateNotice,
  type PassiveUpdateNotice,
} from './state'
import { executeUpdateOperation, type ExecuteUpdateOptions } from './worker'

export const TUI_UPDATE_POLL_INTERVAL_MS = 30 * 60 * 1000

export interface TuiUpdatePollerOptions
  extends Omit<ExecuteUpdateOptions, 'mode'>, AutoUpdateGateOptions {
  readonly pollIntervalMs?: number
  readonly checkIntervalMs?: number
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
    a.upgradeHint === b.upgradeHint
  )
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

  const abortController = new AbortController()
  const nowMs = options.nowMs ?? (() => Date.now())
  const checkIntervalMs = options.checkIntervalMs ?? UPDATE_CHECK_INTERVAL_MS
  let stopped = false
  let inFlightPromise: Promise<PassiveUpdateNotice | null> | null = null
  let lastMemoryCheckMs: number | null = null
  let memoryAvailableNotice: PassiveUpdateNotice | null = null

  const readDiskNotice = (): PassiveUpdateNotice | null =>
    resolvePassiveUpdateNotice(
      readCliOtaState(statePath),
      options.currentVersion,
      channelInfo.channel,
    )

  const resolveEffectiveNotice = (
    diskNotice: PassiveUpdateNotice | null,
  ): PassiveUpdateNotice | null => {
    if (diskNotice !== null) {
      if (diskNotice.kind === 'staged') {
        return diskNotice
      }
      if (
        memoryAvailableNotice !== null &&
        isSemverNewer(memoryAvailableNotice.version, diskNotice.version)
      ) {
        return memoryAvailableNotice
      }
      return diskNotice
    }
    return memoryAvailableNotice
  }

  let currentNotice = resolveEffectiveNotice(readDiskNotice())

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

  const refreshFromDisk = (): PassiveUpdateNotice | null => {
    const diskNotice = readDiskNotice()
    return notifyIfChanged(resolveEffectiveNotice(diskNotice))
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
    const diskState = readCliOtaState(statePath)
    const diskNotice = resolvePassiveUpdateNotice(
      diskState,
      options.currentVersion,
      channelInfo.channel,
    )
    notifyIfChanged(resolveEffectiveNotice(diskNotice))

    if (diskNotice?.kind === 'staged' || !canRunPassiveCheck()) {
      return Promise.resolve(currentNotice)
    }

    const now = nowMs()
    const diskDue = isOtaCheckDue(diskState, now, checkIntervalMs)
    const memoryDue = lastMemoryCheckMs === null || now - lastMemoryCheckMs >= checkIntervalMs
    if (options.force !== true && (!diskDue || !memoryDue)) {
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

  const pollIntervalMs = options.pollIntervalMs ?? TUI_UPDATE_POLL_INTERVAL_MS
  let timer: ReturnType<typeof setInterval> | null = null
  if (pollIntervalMs > 0) {
    timer = setInterval(() => {
      void pollNow()
    }, pollIntervalMs)
    timer.unref()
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
