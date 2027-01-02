export function formatElapsedLabel(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1_000))
  const hours = Math.floor(totalSeconds / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) {
    return `${String(hours)}h ${String(minutes).padStart(2, '0')}m`
  }
  return `${String(minutes)}m ${String(seconds).padStart(2, '0')}s`
}

export function formatRelativeAge(isoTimestamp: string, nowMs: number): string {
  const parsed = Date.parse(isoTimestamp)
  if (Number.isNaN(parsed)) {
    return '0s'
  }
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1_000))
  if (diffSec < 60) {
    return `${String(diffSec)}s`
  }
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) {
    return `${String(diffMin)}m`
  }
  const diffHours = Math.floor(diffMin / 60)
  return `${String(diffHours)}h`
}

export function extractShortClockTime(isoTimestamp: string): string | undefined {
  const match = /T(\d{2}:\d{2})/.exec(isoTimestamp)
  return match?.[1]
}

export function formatClockTime(isoTimestamp: string): string {
  const match = /T(\d{2}:\d{2}:\d{2})/.exec(isoTimestamp)
  return match?.[1] ?? isoTimestamp.slice(0, 8)
}
