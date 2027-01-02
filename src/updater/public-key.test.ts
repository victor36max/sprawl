import { describe, expect, it } from 'vitest'
import { normalizePublicKey, resolveOtaPublicKey, SPRAWL_OTA_PUBLIC_KEY } from './public-key'

describe('updater/public-key', () => {
  it('defaults SPRAWL_OTA_PUBLIC_KEY to undefined until a release signing key is pinned', () => {
    expect(SPRAWL_OTA_PUBLIC_KEY).toBeUndefined()
    expect(resolveOtaPublicKey()).toBeUndefined()
  })

  it('normalizes non-empty PEM strings with a trailing newline and ignores blank inputs', () => {
    expect(normalizePublicKey(undefined)).toBeUndefined()
    expect(normalizePublicKey('')).toBeUndefined()
    expect(normalizePublicKey('   \n\t  ')).toBeUndefined()

    const pem = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAexample\n-----END PUBLIC KEY-----'
    expect(normalizePublicKey(`  ${pem}  `)).toBe(`${pem}\n`)
    expect(resolveOtaPublicKey(pem)).toBe(`${pem}\n`)
    expect(resolveOtaPublicKey('   ')).toBeUndefined()
  })
})
