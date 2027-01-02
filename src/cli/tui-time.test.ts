import { describe, expect, it } from 'vitest'
import {
  extractShortClockTime,
  formatClockTime,
  formatElapsedLabel,
  formatRelativeAge,
} from '@/cli/tui-time'

describe('tui-time helpers', () => {
  it('formats elapsed durations across seconds, minutes, and hours', () => {
    expect(formatElapsedLabel(-100)).toBe('0m 00s')
    expect(formatElapsedLabel(45_000)).toBe('0m 45s')
    expect(formatElapsedLabel(3_660_000)).toBe('1h 01m')
  })

  it('formats relative ages and extracts clock timestamps', () => {
    const now = Date.parse('2027-01-02T12:00:00.000Z')
    expect(formatRelativeAge('invalid', now)).toBe('0s')
    expect(formatRelativeAge('2027-01-02T11:59:30.000Z', now)).toBe('30s')
    expect(formatRelativeAge('2027-01-02T11:50:00.000Z', now)).toBe('10m')
    expect(formatRelativeAge('2027-01-02T09:00:00.000Z', now)).toBe('3h')
    expect(extractShortClockTime('2027-01-02T08:15:42.000Z')).toBe('08:15')
    expect(extractShortClockTime('not-iso')).toBeUndefined()
    expect(formatClockTime('2027-01-02T08:15:42.000Z')).toBe('08:15:42')
    expect(formatClockTime('fallback')).toBe('fallback')
  })
})
