import { describe, expect, it } from 'vitest'
import { DurationParseError, formatDurationMs, parseDurationMs } from '@/config/duration'

describe('parseDurationMs', () => {
  it('parses single-unit durations across ms, s, m, h, and d', () => {
    expect(parseDurationMs('500ms')).toBe(500)
    expect(parseDurationMs('90s')).toBe(90_000)
    expect(parseDurationMs('60m')).toBe(3_600_000)
    expect(parseDurationMs('4h')).toBe(14_400_000)
    expect(parseDurationMs('1d')).toBe(86_400_000)
  })

  it('parses fractional and compound durations and trims outer whitespace', () => {
    expect(parseDurationMs('1.5h')).toBe(5_400_000)
    expect(parseDurationMs(' 1h30m ')).toBe(5_400_000)
    expect(parseDurationMs('2m30s')).toBe(150_000)
    expect(parseDurationMs('1d2h3m4s5ms')).toBe(93_784_005)
  })

  it('rejects empty, zero, negative, unitless, duplicate, out-of-order, or malformed inputs', () => {
    const invalidInputs = [
      '',
      '   ',
      '0s',
      '0m',
      '-5m',
      '60',
      '10w',
      'abc',
      '1h2h',
      '30s1m',
      '1h 30m',
      '1h-30m',
      '99999999999999999999d',
    ]

    for (const input of invalidInputs) {
      expect(() => parseDurationMs(input)).toThrow(DurationParseError)
    }
  })

  it('provides actionable examples in error messages', () => {
    expect(() => parseDurationMs('bogus')).toThrow(/Invalid duration "bogus".*90s.*60m.*4h/)
  })
})

describe('formatDurationMs', () => {
  it('formats durations into compact unit strings', () => {
    expect(formatDurationMs(500)).toBe('500ms')
    expect(formatDurationMs(90_000)).toBe('1m30s')
    expect(formatDurationMs(3_600_000)).toBe('1h')
    expect(formatDurationMs(93_784_005)).toBe('1d2h3m4s5ms')
    expect(formatDurationMs(0)).toBe('0ms')
    expect(formatDurationMs(-10)).toBe('0ms')
  })
})
