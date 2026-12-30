import { describe, expect, it } from 'vitest'
import type { HarnessKind, HarnessProfile } from '@/adapters/driver'
import { selectCriticProfile } from '@/verify/critic-profile'
import { CriticProfileError } from '@/verify/types'

const AGY_HIGH: HarnessProfile = {
  name: 'agy-high',
  harness: 'agy',
  model: 'gemini-3-pro',
  effort: 'high',
}

const AGY_ALT: HarnessProfile = {
  name: 'agy-alt',
  harness: 'agy',
  model: 'gemini-3-flash',
  effort: 'medium',
}

const PI_DEFAULT: HarnessProfile = {
  name: 'pi-default',
  harness: 'pi',
  model: 'claude-sonnet',
  thinking: 'high',
}

const CODEX_FAST: HarnessProfile = {
  name: 'codex-fast',
  harness: 'codex',
  model: 'o3',
}

describe('selectCriticProfile', () => {
  it('prefers a different harness from the pool over same-harness profiles', () => {
    const selection = selectCriticProfile({
      pool: [AGY_HIGH, AGY_ALT, PI_DEFAULT, CODEX_FAST],
      proposingAgent: { profileName: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
      attemptIndex: 0,
    })

    expect(selection).toEqual({
      profile: PI_DEFAULT,
      diversified: true,
      reason: 'different_harness',
    })

    const nextAttempt = selectCriticProfile({
      pool: [AGY_HIGH, AGY_ALT, PI_DEFAULT, CODEX_FAST],
      proposingAgent: { profileName: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
      attemptIndex: 1,
    })
    expect(nextAttempt.profile).toEqual(CODEX_FAST)
    expect(nextAttempt.diversified).toBe(true)
  })

  it('diversifies by profile/model when only one harness kind is available', () => {
    const selection = selectCriticProfile({
      pool: [AGY_HIGH, AGY_ALT],
      proposingAgent: { profileName: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
      availableHarnesses: new Set<HarnessKind>(['agy']),
    })

    expect(selection).toEqual({
      profile: AGY_ALT,
      diversified: true,
      reason: 'different_profile_or_model',
    })
  })

  it('falls back to the same profile when the pool contains only one profile', () => {
    const selection = selectCriticProfile({
      pool: [AGY_HIGH],
      proposingAgent: { profileName: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
    })

    expect(selection).toEqual({
      profile: AGY_HIGH,
      diversified: false,
      reason: 'fallback_same_profile',
    })
  })

  it('honors explicit criticProfile by name, profilesByName map, or HarnessProfile object', () => {
    const byName = selectCriticProfile({
      pool: [AGY_HIGH, PI_DEFAULT],
      proposingAgent: { profileName: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
      criticProfile: 'pi-default',
    })
    expect(byName).toEqual({
      profile: PI_DEFAULT,
      diversified: true,
      reason: 'explicit_critic_profile',
    })

    const byRegistry = selectCriticProfile({
      pool: [AGY_HIGH],
      profilesByName: { 'codex-fast': CODEX_FAST },
      proposingAgent: { profileName: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
      criticProfile: 'codex-fast',
    })
    expect(byRegistry.profile).toEqual(CODEX_FAST)
    expect(byRegistry.reason).toBe('explicit_critic_profile')

    const byObject = selectCriticProfile({
      pool: [AGY_HIGH],
      proposingAgent: { profileName: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
      criticProfile: AGY_HIGH,
    })
    expect(byObject).toEqual({
      profile: AGY_HIGH,
      diversified: false,
      reason: 'explicit_critic_profile',
    })
  })

  it('throws CriticProfileError on unknown criticProfile, empty pool, or missing drivers', () => {
    expect(() =>
      selectCriticProfile({
        pool: [AGY_HIGH],
        proposingAgent: { profileName: 'agy-high', harness: 'agy', model: null },
        criticProfile: 'non-existent',
      }),
    ).toThrow(CriticProfileError)

    expect(() =>
      selectCriticProfile({
        pool: [AGY_HIGH],
        proposingAgent: { profileName: 'agy-high', harness: 'agy', model: null },
        criticProfile: 'agy-high',
        availableHarnesses: new Set<HarnessKind>(['pi']),
      }),
    ).toThrow(CriticProfileError)

    expect(() =>
      selectCriticProfile({
        pool: [],
        proposingAgent: { profileName: 'agy-high', harness: 'agy', model: null },
      }),
    ).toThrow(CriticProfileError)

    expect(() =>
      selectCriticProfile({
        pool: [AGY_HIGH],
        proposingAgent: { profileName: 'agy-high', harness: 'agy', model: null },
        availableHarnesses: new Set<HarnessKind>(['pi']),
      }),
    ).toThrow(CriticProfileError)
  })
})
