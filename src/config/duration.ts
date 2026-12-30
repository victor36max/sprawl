const UNIT_MULTIPLIERS_MS = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  s: 1_000,
  ms: 1,
} as const

type DurationUnit = keyof typeof UNIT_MULTIPLIERS_MS

const UNIT_ORDER: readonly DurationUnit[] = ['d', 'h', 'm', 's', 'ms']
const DURATION_SEGMENT_RE = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/g

export class DurationParseError extends Error {
  readonly input: string

  constructor(input: string, detail: string) {
    super(
      `Invalid duration "${input}": ${detail}. Expected positive duration like "90s", "60m", "4h", or "1h30m".`,
    )
    this.name = 'DurationParseError'
    this.input = input
  }
}

function isDurationUnit(value: string): value is DurationUnit {
  return value === 'd' || value === 'h' || value === 'm' || value === 's' || value === 'ms'
}

export function parseDurationMs(input: string): number {
  const trimmed = input.trim()
  if (trimmed.length === 0) {
    throw new DurationParseError(input, 'duration cannot be empty')
  }

  let totalMs = 0
  let cursor = 0
  let segmentCount = 0
  let lastUnitIndex = -1
  const seenUnits = new Set<DurationUnit>()

  DURATION_SEGMENT_RE.lastIndex = 0
  for (const match of trimmed.matchAll(DURATION_SEGMENT_RE)) {
    const matchIndex = match.index
    if (matchIndex !== cursor) {
      throw new DurationParseError(input, `unexpected token near "${trimmed.slice(cursor)}"`)
    }

    const rawAmount = match[1]
    const rawUnitToken = match[2]
    if (rawAmount === undefined || rawUnitToken === undefined || !isDurationUnit(rawUnitToken)) {
      throw new DurationParseError(input, 'could not parse duration segment')
    }
    const rawUnit: DurationUnit = rawUnitToken

    if (seenUnits.has(rawUnit)) {
      throw new DurationParseError(input, `duplicate unit "${rawUnit}"`)
    }

    const unitIndex = UNIT_ORDER.indexOf(rawUnit)
    if (unitIndex < lastUnitIndex) {
      throw new DurationParseError(
        input,
        `units must be ordered from largest to smallest (got "${rawUnit}" out of order)`,
      )
    }

    const amount = Number(rawAmount)
    if (!Number.isFinite(amount)) {
      throw new DurationParseError(input, `numeric value "${rawAmount}" is not finite`)
    }

    seenUnits.add(rawUnit)
    lastUnitIndex = unitIndex
    totalMs += amount * UNIT_MULTIPLIERS_MS[rawUnit]
    cursor += match[0].length
    segmentCount += 1
  }

  if (segmentCount === 0 || cursor !== trimmed.length) {
    throw new DurationParseError(
      input,
      `unrecognized duration syntax near "${trimmed.slice(cursor)}"`,
    )
  }

  const roundedMs = Math.round(totalMs)
  if (!Number.isSafeInteger(roundedMs) || roundedMs <= 0) {
    throw new DurationParseError(
      input,
      'duration must be greater than 0ms and within safe integer range',
    )
  }

  return roundedMs
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return '0ms'
  }

  let remaining = Math.round(ms)
  const parts: string[] = []

  for (const unit of UNIT_ORDER) {
    const multiplier = UNIT_MULTIPLIERS_MS[unit]
    if (remaining >= multiplier) {
      const value = Math.floor(remaining / multiplier)
      remaining -= value * multiplier
      parts.push(`${String(value)}${unit}`)
    }
  }

  return parts.length > 0 ? parts.join('') : '0ms'
}
