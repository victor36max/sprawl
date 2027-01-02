import { createPublicKey } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { normalizePublicKey, resolveOtaPublicKey, SPRAWL_OTA_PUBLIC_KEY } from './public-key'

describe('updater/public-key', () => {
  it('pins SPRAWL_OTA_PUBLIC_KEY as a valid Ed25519 SPKI public key', () => {
    expect(SPRAWL_OTA_PUBLIC_KEY.startsWith('-----BEGIN PUBLIC KEY-----\n')).toBe(true)
    expect(SPRAWL_OTA_PUBLIC_KEY.endsWith('\n-----END PUBLIC KEY-----\n')).toBe(true)
    expect(resolveOtaPublicKey()).toBe(SPRAWL_OTA_PUBLIC_KEY)

    const parsed = createPublicKey(SPRAWL_OTA_PUBLIC_KEY)
    expect(parsed.type).toBe('public')
    expect(parsed.asymmetricKeyType).toBe('ed25519')
    expect(parsed.export({ type: 'spki', format: 'pem' })).toBe(SPRAWL_OTA_PUBLIC_KEY)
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
