import { detectInstallChannel } from './channel'
import { readUpdateState, resolvePassiveUpdateNotice, type PassiveUpdateNotice } from './state'
import { runBackgroundUpdateCheck, type BackgroundUpdateCheckOptions } from './worker'

export const TUI_UPDATE_POLL_INTERVAL_MS = 30 * 60 * 1000

export interface TuiUpdatePollerOptions extends BackgroundUpdateCheckOptions {
  readonly pollIntervalMs?: number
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

  const abortController = new AbortController()
  let stopped = false
  let inFlightPromise: Promise<PassiveUpdateNotice | null> | null = null
  let currentNotice = resolvePassiveUpdateNotice(
    readUpdateState(options.homeDir),
    options.currentVersion,
    channelInfo.channel,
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

  const refreshFromDisk = (): PassiveUpdateNotice | null => {
    const nextNotice = resolvePassiveUpdateNotice(
      readUpdateState(options.homeDir),
      options.currentVersion,
      channelInfo.channel,
    )
    return notifyIfChanged(nextNotice)
  }

  const pollNow = (): Promise<PassiveUpdateNotice | null> => {
    if (stopped) {
      return Promise.resolve(currentNotice)
    }
    refreshFromDisk()
    if (inFlightPromise !== null) {
      return inFlightPromise
    }
    inFlightPromise = (async (): Promise<PassiveUpdateNotice | null> => {
      try {
        await runBackgroundUpdateCheck({
          ...options,
          channelInfo,
          signal: abortController.signal,
        })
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

  // Trigger an initial background check asynchronously if the 4-hour TTL is due.
  void pollNow()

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
