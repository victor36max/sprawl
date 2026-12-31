import type { CliDriver, HarnessKind, HarnessProfile } from '@/adapters/driver'
import { isBuiltinHarnessName } from '@/config/pool'
import type { AgentRecord } from '@/store/index'
import {
  CriticProfileError,
  type CriticProfileSelection,
  type CriticProfileSelectionReason,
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

function rotateByAttempt<T>(items: readonly T[], attemptIndex: number): readonly T[] {
  if (items.length <= 1) {
    return items
  }
  const safeOffset = Math.abs(Math.trunc(attemptIndex)) % items.length
  if (safeOffset === 0) {
    return items
  }
  return [...items.slice(safeOffset), ...items.slice(0, safeOffset)]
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

function appendUniqueTier(
  target: CriticProfileSelection[],
  seenNames: Set<string>,
  profiles: readonly HarnessProfile[],
  attemptIndex: number,
  reason: CriticProfileSelectionReason,
  diversified: boolean,
): void {
  for (const profile of rotateByAttempt(profiles, attemptIndex)) {
    if (seenNames.has(profile.name)) {
      continue
    }
    seenNames.add(profile.name)
    target.push({ profile, diversified, reason })
  }
}

/**
 * Builds the ordered list of candidate harness profiles for an independent Adversarial Critic,
 * supporting automatic failover when the preferred profile hits a provider/transport error.
 *
 * Priority:
 * 1. Explicit `criticProfile` override when configured.
 * 2. Pool profiles using a different harness than the proposing agent.
 * 3. Pool profiles using a different model than the proposing agent (explicit different model preferred).
 * 4. Pool profiles using a different profile name than the proposing agent.
 * 5. Fresh-context fallback on the proposing agent's own harness/profile as a last resort.
 *
 * When `deprioritizedProfiles` is provided, known-healthy profiles are ordered ahead of
 * unhealthy profiles while preserving relative priority within each group.
 */
export function selectCriticProfileCandidates(
  options: SelectCriticProfileOptions,
): readonly CriticProfileSelection[] {
  const attemptIndex = options.attemptIndex ?? 0
  const candidates: CriticProfileSelection[] = []
  const seenNames = new Set<string>()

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
    seenNames.add(resolved.name)
    candidates.push({
      profile: resolved,
      diversified: isDiversifiedFrom(resolved, options.proposingAgent),
      reason: 'explicit_critic_profile',
    })
  } else if (options.pool.length === 0) {
    throw new CriticProfileError('Cannot select a critic profile: harness pool is empty')
  }

  const eligible = options.pool.filter((profile) =>
    hasAvailableHarness(profile.harness, options.availableHarnesses),
  )

  if (eligible.length === 0 && candidates.length === 0) {
    throw new CriticProfileError(
      'Cannot select a critic profile: no harness profile in pool has an available CLI driver',
    )
  }

  const differentHarness = eligible.filter(
    (profile) => profile.harness !== options.proposingAgent.harness,
  )
  appendUniqueTier(candidates, seenNames, differentHarness, attemptIndex, 'different_harness', true)

  const proposerModel = options.proposingAgent.model
  const explicitDifferentModel = eligible.filter(
    (profile) => profile.model !== undefined && profile.model !== proposerModel,
  )
  appendUniqueTier(
    candidates,
    seenNames,
    explicitDifferentModel,
    attemptIndex,
    'different_model',
    true,
  )

  const anyDifferentModel = eligible.filter((profile) => (profile.model ?? null) !== proposerModel)
  appendUniqueTier(candidates, seenNames, anyDifferentModel, attemptIndex, 'different_model', true)

  const differentProfile = eligible.filter(
    (profile) => profile.name !== options.proposingAgent.profileName,
  )
  appendUniqueTier(candidates, seenNames, differentProfile, attemptIndex, 'different_profile', true)

  appendUniqueTier(candidates, seenNames, eligible, attemptIndex, 'fallback_same_profile', false)

  if (options.deprioritizedProfiles !== undefined && options.deprioritizedProfiles.size > 0) {
    const healthy: CriticProfileSelection[] = []
    const unhealthy: CriticProfileSelection[] = []
    for (const candidate of candidates) {
      if (options.deprioritizedProfiles.has(candidate.profile.name)) {
        unhealthy.push(candidate)
      } else {
        healthy.push(candidate)
      }
    }
    if (healthy.length > 0 && unhealthy.length > 0) {
      return [...healthy, ...unhealthy]
    }
  }

  return candidates
}

/**
 * Selects the highest-priority harness profile for an independent Adversarial Critic.
 */
export function selectCriticProfile(options: SelectCriticProfileOptions): CriticProfileSelection {
  const candidates = selectCriticProfileCandidates(options)
  const chosen = candidates[0]
  if (chosen === undefined) {
    throw new CriticProfileError('Failed to select critic profile from candidate list')
  }
  return chosen
}
