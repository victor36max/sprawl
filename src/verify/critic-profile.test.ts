import { describe, expect, it } from 'vitest'
import type { HarnessKind, HarnessProfile } from '@/adapters/driver'
import { selectCriticProfile, selectCriticProfileCandidates } from '@/verify/critic-profile'
import { CriticProfileError } from '@/verify/types'

const AGY_HIGH: HarnessProfile = {
  name: 'agy-high',
  harness: 'agy',
  model: 'gemini-3-pro',
  effort: 'high',
}

const AGY_ALIAS: HarnessProfile = {
  name: 'agy-alias',
  harness: 'agy',
  model: 'gemini-3-pro',
  effort: 'low',
}

const AGY_DEFAULT_MODEL: HarnessProfile = {
  name: 'agy-default',
  harness: 'agy',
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

  it('prioritizes different model over same-model profile aliases within a single harness', () => {
    const selection = selectCriticProfile({
      pool: [AGY_HIGH, AGY_ALIAS, AGY_ALT],
      proposingAgent: { profileName: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
      availableHarnesses: new Set<HarnessKind>(['agy']),
      attemptIndex: 0,
    })

    expect(selection).toEqual({
      profile: AGY_ALT,
      diversified: true,
      reason: 'different_model',
    })

    // Falls back to harness-default (unset model) over a same-model alias when no explicit alt model exists.
    const defaultModelSelection = selectCriticProfile({
      pool: [AGY_HIGH, AGY_ALIAS, AGY_DEFAULT_MODEL],
      proposingAgent: { profileName: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
      availableHarnesses: new Set<HarnessKind>(['agy']),
      attemptIndex: 0,
    })
    expect(defaultModelSelection).toEqual({
      profile: AGY_DEFAULT_MODEL,
      diversified: true,
      reason: 'different_model',
    })

    // Uses different profile name only when all profiles share both harness and model.
    const sameModelAliasSelection = selectCriticProfile({
      pool: [AGY_HIGH, AGY_ALIAS],
      proposingAgent: { profileName: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
      availableHarnesses: new Set<HarnessKind>(['agy']),
      attemptIndex: 0,
    })
    expect(sameModelAliasSelection).toEqual({
      profile: AGY_ALIAS,
      diversified: true,
      reason: 'different_profile',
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

    const byBuiltinHarness = selectCriticProfile({
      pool: [AGY_HIGH],
      proposingAgent: { profileName: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
      criticProfile: 'pi',
      availableHarnesses: new Set<HarnessKind>(['agy', 'pi']),
    })
    expect(byBuiltinHarness).toEqual({
      profile: { name: 'pi', harness: 'pi' },
      diversified: true,
      reason: 'explicit_critic_profile',
    })
  })

  it('throws CriticProfileError on unknown criticProfile, empty pool, or missing drivers', () => {
    expect(() =>
      selectCriticProfile({
        pool: [AGY_HIGH],
        proposingAgent: { profileName: 'agy-high', harness: 'agy', model: null },
        criticProfile: 'pi',
        availableHarnesses: new Set<HarnessKind>(['agy']),
      }),
    ).toThrow(CriticProfileError)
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

  it('builds ordered fallback candidates ending with fresh-context proposing profile and deprioritizes unhealthy profiles', () => {
    const ordered = selectCriticProfileCandidates({
      pool: [AGY_HIGH, AGY_ALT, PI_DEFAULT, CODEX_FAST],
      proposingAgent: { profileName: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
      attemptIndex: 0,
    })

    expect(ordered.map((c) => `${c.profile.name}:${c.reason}:${String(c.diversified)}`)).toEqual([
      'pi-default:different_harness:true',
      'codex-fast:different_harness:true',
      'agy-alt:different_model:true',
      'agy-high:fallback_same_profile:false',
    ])

    // Deprioritizing unhealthy pi-default moves healthy candidates ahead of it
    const deprioritized = selectCriticProfileCandidates({
      pool: [AGY_HIGH, AGY_ALT, PI_DEFAULT, CODEX_FAST],
      proposingAgent: { profileName: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
      deprioritizedProfiles: new Set(['pi-default']),
      attemptIndex: 0,
    })

    expect(deprioritized.map((c) => c.profile.name)).toEqual([
      'codex-fast',
      'agy-alt',
      'agy-high',
      'pi-default',
    ])

    // Explicit criticProfile still includes pool fallbacks behind it
    const explicitWithFallbacks = selectCriticProfileCandidates({
      pool: [AGY_HIGH, PI_DEFAULT],
      proposingAgent: { profileName: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
      criticProfile: 'pi-default',
    })
    expect(explicitWithFallbacks.map((c) => `${c.profile.name}:${c.reason}`)).toEqual([
      'pi-default:explicit_critic_profile',
      'agy-high:fallback_same_profile',
    ])
  })
})
