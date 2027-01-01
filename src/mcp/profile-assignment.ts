import { isBuiltinHarnessName, profileHasCapability } from '@/config/pool'
import { normalizeProfileCapabilities } from '@/config/schema'
import { McpToolError, type HarnessPoolProfile, type SpawnChildSpec } from '@/mcp/types'
import type { AgentRecord } from '@/store/types'

export interface ChallengedAgentInfo {
  readonly agentId: string
  readonly harness: string
}

export interface AssignProfilesOptions {
  /**
   * Optional resolver returning the agent & harness challenged by a `falsifier` child
   * (either `child.challenge_agent_id`, or Lead `a0` when omitted).
   */
  readonly resolveChallengedAgent?: (child: SpawnChildSpec) => ChallengedAgentInfo | null
}

export interface AssignedChildProfile {
  readonly profile: HarnessPoolProfile
  readonly crossVendor: boolean
  readonly challengeAgentId?: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseRawCapabilities(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  const strings = value.filter((item): item is string => typeof item === 'string')
  return normalizeProfileCapabilities(strings)
}

function parsePoolProfileEntry(value: unknown, fallbackName?: string): HarnessPoolProfile | null {
  if (!isPlainRecord(value)) {
    return null
  }
  const rawName =
    typeof value['name'] === 'string' && value['name'].trim().length > 0
      ? value['name'].trim()
      : fallbackName?.trim()
  const rawHarness = value['harness']
  if (!rawName || typeof rawHarness !== 'string' || rawHarness.trim().length === 0) {
    return null
  }
  const model = typeof value['model'] === 'string' ? value['model'] : null
  const capabilities = parseRawCapabilities(value['capabilities'])
  return {
    name: rawName,
    harness: rawHarness.trim(),
    model,
    ...(capabilities !== undefined ? { capabilities } : {}),
  }
}

function collectProfileMap(rawProfiles: unknown, target: Map<string, HarnessPoolProfile>): void {
  if (!isPlainRecord(rawProfiles)) {
    return
  }
  for (const [name, value] of Object.entries(rawProfiles)) {
    const parsed = parsePoolProfileEntry(value, name)
    if (parsed) {
      target.set(name, parsed)
    }
  }
}

function resolvePoolByNames(
  rawNames: unknown,
  profileMap: ReadonlyMap<string, HarnessPoolProfile>,
): HarnessPoolProfile[] | null {
  if (!Array.isArray(rawNames)) {
    return null
  }
  const ordered: HarnessPoolProfile[] = []
  for (const entry of rawNames) {
    if (typeof entry !== 'string') {
      continue
    }
    const trimmed = entry.trim()
    const found = profileMap.get(trimmed)
    if (found) {
      ordered.push(found)
    } else if (isBuiltinHarnessName(trimmed)) {
      ordered.push({ name: trimmed, harness: trimmed, model: null })
    }
  }
  return ordered.length > 0 ? ordered : null
}

/**
 * Extracts a harness pool from `run.config` when explicit pool profiles are not supplied.
 * Supports `ResolvedRunConfig` (`config.pool.profiles`), `MergedRunConfig` (`cliPool`,
 * `configDefaultPool`), and legacy raw config objects (`defaultPool` + `profiles`).
 */
export function extractPoolFromRunConfig(
  config: Readonly<Record<string, unknown>>,
): HarnessPoolProfile[] {
  const rawPool = config['pool']
  if (isPlainRecord(rawPool) && Array.isArray(rawPool['profiles'])) {
    const resolved: HarnessPoolProfile[] = []
    for (const entry of rawPool['profiles']) {
      const parsed = parsePoolProfileEntry(entry)
      if (parsed) {
        resolved.push(parsed)
      }
    }
    if (resolved.length > 0) {
      return resolved
    }
  }

  const profileMap = new Map<string, HarnessPoolProfile>()
  if (isPlainRecord(rawPool)) {
    collectProfileMap(rawPool['allProfiles'], profileMap)
  }
  collectProfileMap(config['profiles'], profileMap)

  for (const key of ['cliPool', 'configDefaultPool', 'defaultPool'] as const) {
    const ordered = resolvePoolByNames(config[key], profileMap)
    if (ordered !== null) {
      return ordered
    }
  }

  return [...profileMap.values()]
}

function selectLeastUsedCandidate(
  candidates: readonly HarnessPoolProfile[],
  usageCounts: ReadonlyMap<string, number>,
  fallback: HarnessPoolProfile,
): HarnessPoolProfile {
  let chosen: HarnessPoolProfile = candidates[0] ?? fallback
  let minCount = Number.POSITIVE_INFINITY
  for (const candidate of candidates) {
    const count = usageCounts.get(candidate.name) ?? 0
    if (count < minCount) {
      minCount = count
      chosen = candidate
    }
  }
  return chosen
}

/**
 * Assigns harness profiles for spawned children with capability routing and automatic
 * cross-vendor `falsifier` assignment, returning both the chosen profile and `crossVendor`
 * metadata for each child.
 *
 * Assignment rules:
 * - Honors valid explicit `profile` overrides against the configured pool.
 * - Prefers healthy profiles (deprioritizing `unhealthyProfileNames`) whenever available.
 * - For `kind: "falsifier"` without an explicit `profile`, prefers a healthy profile from a
 *   different `Harness` family than the challenged branch (or Lead `a0` / parent).
 * - Prefers healthy profiles matching requested `capability`, falling back cleanly to
 *   round-robin rotation across the remaining pool.
 * - Falls back to the parent's profile when no pool is configured.
 */
export function assignProfilesWithDetails(
  children: readonly SpawnChildSpec[],
  pool: readonly HarnessPoolProfile[],
  parent: Pick<AgentRecord, 'profileName' | 'harness' | 'model'>,
  startOffset = 0,
  unhealthyProfileNames?: ReadonlySet<string>,
  options?: AssignProfilesOptions,
): AssignedChildProfile[] {
  const fallbackProfile: HarnessPoolProfile = {
    name: parent.profileName,
    harness: parent.harness,
    model: parent.model,
  }

  const challengedPerChild: Array<ChallengedAgentInfo | null> = children.map((child) => {
    if (child.kind !== 'falsifier') {
      return null
    }
    const resolved = options?.resolveChallengedAgent?.(child) ?? null
    if (resolved !== null) {
      return resolved
    }
    return child.challenge_agent_id !== undefined
      ? { agentId: child.challenge_agent_id, harness: parent.harness }
      : { agentId: '', harness: parent.harness }
  })

  if (pool.length === 0) {
    return children.map((child, idx) => {
      if (child.profile !== undefined && child.profile !== parent.profileName) {
        throw new McpToolError(
          'INVALID_PROFILE',
          `Unknown profile "${child.profile}". No alternate harness pool is configured; available profile: "${parent.profileName}".`,
          { requestedProfile: child.profile, availableProfiles: [parent.profileName] },
        )
      }
      const challenged = challengedPerChild[idx] ?? null
      const refHarness =
        child.kind === 'falsifier' && challenged !== null ? challenged.harness : parent.harness
      const challengeAgentId =
        challenged !== null && challenged.agentId.length > 0 ? challenged.agentId : undefined
      return {
        profile: fallbackProfile,
        crossVendor: fallbackProfile.harness.toLowerCase() !== refHarness.toLowerCase(),
        ...(challengeAgentId !== undefined ? { challengeAgentId } : {}),
      }
    })
  }

  const byName = new Map<string, HarnessPoolProfile>()
  for (const profile of pool) {
    byName.set(profile.name, profile)
  }

  // Prefer healthy profiles for automatic assignment whenever at least one healthy profile exists.
  const healthyPool =
    unhealthyProfileNames !== undefined && unhealthyProfileNames.size > 0
      ? pool.filter((profile) => !unhealthyProfileNames.has(profile.name))
      : pool
  const autoPool = healthyPool.length > 0 ? healthyPool : pool

  // Rotate pool order so we naturally diversify starting after the parent's profile when possible.
  const parentPoolIndex = autoPool.findIndex((profile) => profile.name === parent.profileName)
  const baseRotation =
    parentPoolIndex >= 0
      ? (parentPoolIndex + 1 + startOffset) % autoPool.length
      : startOffset % autoPool.length

  const rotatedPool: HarnessPoolProfile[] = []
  const seenProfileNames = new Set<string>()
  for (let i = 0; i < autoPool.length; i += 1) {
    const candidate = autoPool[(baseRotation + i) % autoPool.length]
    if (candidate && !seenProfileNames.has(candidate.name)) {
      seenProfileNames.add(candidate.name)
      rotatedPool.push(candidate)
    }
  }

  const usageCounts = new Map<string, number>()
  for (const profile of rotatedPool) {
    usageCounts.set(profile.name, 0)
  }

  // First pass: validate and assign explicit overrides, pre-counting their usage so auto-assigned siblings still diversify.
  const assigned: Array<HarnessPoolProfile | undefined> = Array.from(
    { length: children.length },
    () => undefined,
  )
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]
    if (!child || child.profile === undefined) {
      continue
    }
    const explicit = byName.get(child.profile)
    if (!explicit) {
      throw new McpToolError(
        'INVALID_PROFILE',
        `Unknown profile "${child.profile}". Available profiles in pool: ${pool.map((p) => p.name).join(', ')}.`,
        {
          requestedProfile: child.profile,
          availableProfiles: pool.map((p) => p.name),
        },
      )
    }
    assigned[i] = explicit
    usageCounts.set(explicit.name, (usageCounts.get(explicit.name) ?? 0) + 1)
  }

  // Second pass: assign remaining children with cross-vendor falsifier preference, capability preference, and round-robin fallback.
  for (let i = 0; i < children.length; i += 1) {
    if (assigned[i] !== undefined) {
      continue
    }
    const child = children[i]
    const challenged = challengedPerChild[i] ?? null
    const avoidHarness =
      child?.kind === 'falsifier' && challenged !== null
        ? challenged.harness.toLowerCase()
        : undefined
    const wantedCapability = child?.capability?.trim().toLowerCase()

    const diffHarnessCandidates =
      avoidHarness !== undefined
        ? rotatedPool.filter((profile) => profile.harness.toLowerCase() !== avoidHarness)
        : []
    const capabilityCandidates =
      wantedCapability !== undefined && wantedCapability.length > 0
        ? rotatedPool.filter((profile) => profileHasCapability(profile, wantedCapability))
        : []
    const crossVendorCapabilityCandidates =
      diffHarnessCandidates.length > 0 && capabilityCandidates.length > 0
        ? diffHarnessCandidates.filter((profile) => profileHasCapability(profile, wantedCapability))
        : []

    const candidates =
      crossVendorCapabilityCandidates.length > 0
        ? crossVendorCapabilityCandidates
        : diffHarnessCandidates.length > 0
          ? diffHarnessCandidates
          : capabilityCandidates.length > 0
            ? capabilityCandidates
            : rotatedPool

    const chosen = selectLeastUsedCandidate(candidates, usageCounts, fallbackProfile)
    assigned[i] = chosen
    usageCounts.set(chosen.name, (usageCounts.get(chosen.name) ?? 0) + 1)
  }

  return children.map((child, idx) => {
    const profile = assigned[idx] ?? fallbackProfile
    const challenged = challengedPerChild[idx] ?? null
    const refHarness =
      child.kind === 'falsifier' && challenged !== null ? challenged.harness : parent.harness
    const challengeAgentId =
      challenged !== null && challenged.agentId.length > 0 ? challenged.agentId : undefined
    return {
      profile,
      crossVendor: profile.harness.toLowerCase() !== refHarness.toLowerCase(),
      ...(challengeAgentId !== undefined ? { challengeAgentId } : {}),
    }
  })
}

/**
 * Assigns harness profiles for spawned children:
 * - Honors valid explicit `profile` overrides against the configured pool.
 * - Prefers healthy profiles matching requested `capability` and cross-vendor `falsifier`
 *   harnesses, falling back cleanly to round-robin rotation.
 * - Falls back to the parent's profile when no pool is configured.
 */
export function assignProfilesForChildren(
  children: readonly SpawnChildSpec[],
  pool: readonly HarnessPoolProfile[],
  parent: Pick<AgentRecord, 'profileName' | 'harness' | 'model'>,
  startOffset = 0,
  unhealthyProfileNames?: ReadonlySet<string>,
  options?: AssignProfilesOptions,
): HarnessPoolProfile[] {
  return assignProfilesWithDetails(
    children,
    pool,
    parent,
    startOffset,
    unhealthyProfileNames,
    options,
  ).map((entry) => entry.profile)
}
