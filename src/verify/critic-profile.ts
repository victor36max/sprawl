import type { CliDriver, HarnessKind, HarnessProfile } from '@/adapters/driver'
import { isBuiltinHarnessName } from '@/config/pool'
import type { AgentRecord } from '@/store/index'
import {
  CriticProfileError,
  type CriticProfileSelection,
  type SelectCriticProfileOptions,
} from '@/verify/types'

function hasAvailableHarness(
  harness: HarnessKind,
  availableHarnesses: ReadonlySet<HarnessKind> | ReadonlyMap<HarnessKind, CliDriver> | undefined,
): boolean {
  if (availableHarnesses === undefined) {
    return true
  }
  return availableHarnesses.has(harness)
}

function isDiversifiedFrom(
  candidate: HarnessProfile,
  proposingAgent: Pick<AgentRecord, 'profileName' | 'harness' | 'model'>,
): boolean {
  if (candidate.harness !== proposingAgent.harness) {
    return true
  }
  if ((candidate.model ?? null) !== proposingAgent.model) {
    return true
  }
  return candidate.name !== proposingAgent.profileName
}

function pickByAttempt<T>(items: readonly T[], attemptIndex: number): T {
  const safeIndex = Math.abs(Math.trunc(attemptIndex)) % items.length
  const chosen = items[safeIndex]
  if (chosen === undefined) {
    throw new CriticProfileError('Failed to select critic profile from candidate list')
  }
  return chosen
}

function resolveExplicitCriticProfile(
  criticProfile: string | HarnessProfile,
  pool: readonly HarnessProfile[],
  profilesByName: Readonly<Record<string, HarnessProfile>> | undefined,
): HarnessProfile {
  if (typeof criticProfile !== 'string') {
    return criticProfile
  }

  const fromMap = profilesByName?.[criticProfile]
  if (fromMap !== undefined) {
    return fromMap
  }

  const fromPool = pool.find((entry) => entry.name === criticProfile)
  if (fromPool !== undefined) {
    return fromPool
  }

  if (isBuiltinHarnessName(criticProfile)) {
    return { name: criticProfile, harness: criticProfile }
  }

  throw new CriticProfileError(
    `Configured criticProfile "${criticProfile}" was not found in the harness pool or profile registry`,
  )
}

/**
 * Selects the harness profile for an independent Adversarial Critic.
 *
 * Priority:
 * 1. Explicit `criticProfile` override when configured.
 * 2. A pool profile using a different harness than the proposing agent.
 * 3. A pool profile using a different model than the proposing agent (explicit different model preferred).
 * 4. A pool profile using a different profile name than the proposing agent.
 * 5. Fallback to the available pool when only one profile exists.
 */
export function selectCriticProfile(options: SelectCriticProfileOptions): CriticProfileSelection {
  const attemptIndex = options.attemptIndex ?? 0

  if (options.criticProfile !== undefined) {
    const resolved = resolveExplicitCriticProfile(
      options.criticProfile,
      options.pool,
      options.profilesByName,
    )
    if (!hasAvailableHarness(resolved.harness, options.availableHarnesses)) {
      throw new CriticProfileError(
        `Configured criticProfile "${resolved.name}" requires unavailable harness "${resolved.harness}"`,
      )
    }
    return {
      profile: resolved,
      diversified: isDiversifiedFrom(resolved, options.proposingAgent),
      reason: 'explicit_critic_profile',
    }
  }

  if (options.pool.length === 0) {
    throw new CriticProfileError('Cannot select a critic profile: harness pool is empty')
  }

  const eligible = options.pool.filter((profile) =>
    hasAvailableHarness(profile.harness, options.availableHarnesses),
  )
  if (eligible.length === 0) {
    throw new CriticProfileError(
      'Cannot select a critic profile: no harness profile in pool has an available CLI driver',
    )
  }

  const differentHarness = eligible.filter(
    (profile) => profile.harness !== options.proposingAgent.harness,
  )
  if (differentHarness.length > 0) {
    return {
      profile: pickByAttempt(differentHarness, attemptIndex),
      diversified: true,
      reason: 'different_harness',
    }
  }

  const proposerModel = options.proposingAgent.model
  const explicitDifferentModel = eligible.filter(
    (profile) => profile.model !== undefined && profile.model !== proposerModel,
  )
  if (explicitDifferentModel.length > 0) {
    return {
      profile: pickByAttempt(explicitDifferentModel, attemptIndex),
      diversified: true,
      reason: 'different_model',
    }
  }

  const anyDifferentModel = eligible.filter((profile) => (profile.model ?? null) !== proposerModel)
  if (anyDifferentModel.length > 0) {
    return {
      profile: pickByAttempt(anyDifferentModel, attemptIndex),
      diversified: true,
      reason: 'different_model',
    }
  }

  const differentProfile = eligible.filter(
    (profile) => profile.name !== options.proposingAgent.profileName,
  )
  if (differentProfile.length > 0) {
    return {
      profile: pickByAttempt(differentProfile, attemptIndex),
      diversified: true,
      reason: 'different_profile',
    }
  }

  return {
    profile: pickByAttempt(eligible, attemptIndex),
    diversified: false,
    reason: 'fallback_same_profile',
  }
}
