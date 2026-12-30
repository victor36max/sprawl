import { describe, expect, it } from 'vitest'
import { CriticProfileError, VerifyConfigError, VerifyError, truncateText } from '@/verify/types'

describe('verify types & helpers', () => {
  it('constructs typed verification errors with stable codes', () => {
    const base = new VerifyError('CUSTOM', 'boom')
    const configErr = new VerifyConfigError('missing cmd')
    const profileErr = new CriticProfileError('empty pool')

    expect(base.name).toBe('VerifyError')
    expect(base.code).toBe('CUSTOM')
    expect(configErr).toBeInstanceOf(VerifyError)
    expect(configErr.code).toBe('VERIFY_CONFIG_ERROR')
    expect(profileErr).toBeInstanceOf(VerifyError)
    expect(profileErr.code).toBe('CRITIC_PROFILE_ERROR')
  })

  it('truncates text cleanly for head-tail, tail, and small bounds', () => {
    expect(truncateText('short', 20)).toBe('short')
    expect(truncateText('abcdef', 0)).toBe('')
    expect(truncateText('0123456789', 5)).toBe('56789')

    const long = `${'A'.repeat(40)}${'B'.repeat(40)}`
    const headTail = truncateText(long, 50, 'head-tail')
    expect(headTail.length).toBeLessThanOrEqual(50)
    expect(headTail.startsWith('A')).toBe(true)
    expect(headTail.endsWith('B')).toBe(true)
    expect(headTail).toContain('[truncated]')

    const tailOnly = truncateText(long, 50, 'tail')
    expect(tailOnly.length).toBeLessThanOrEqual(50)
    expect(tailOnly.endsWith('B')).toBe(true)
    expect(tailOnly).toContain('[truncated]')
  })
})
