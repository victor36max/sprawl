import { resolveExecutableOnPathSync } from '@/adapters/path-utils'
import {
  AUTO_DETECT_HARNESSES,
  ConfigError,
  type AutoDetectHarnessKind,
  type HarnessProfile,
} from '@/config/schema'

const BUILTIN_HARNESS_PROFILES: Readonly<Record<AutoDetectHarnessKind, HarnessProfile>> = {
  agy: { name: 'agy', harness: 'agy' },
  pi: { name: 'pi', harness: 'pi' },
  claude: { name: 'claude', harness: 'claude' },
  codex: { name: 'codex', harness: 'codex' },
  opencode: { name: 'opencode', harness: 'opencode' },
  grok: { name: 'grok', harness: 'grok' },
}

export type PoolResolutionSource = 'cli' | 'config' | 'profiles' | 'auto-detect'

export interface ResolvedHarnessPool {
  readonly source: PoolResolutionSource
  readonly profiles: readonly HarnessProfile[]
  readonly allProfiles: Readonly<Record<string, HarnessProfile>>
}

export interface DetectHarnessesOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly pathEntries?: readonly string[]
  readonly pathext?: string
  readonly platform?: NodeJS.Platform
  readonly pathDelimiter?: string
  readonly isExecutable?: (filePath: string) => boolean
}

export interface ResolveHarnessPoolOptions {
  readonly profiles: Readonly<Record<string, HarnessProfile>>
  readonly configuredProfileNames?: readonly string[]
  readonly cliPool?: readonly string[]
  readonly configDefaultPool?: readonly string[]
  readonly detectAvailable?: () => readonly AutoDetectHarnessKind[]
}

export interface CohortProfileRequest {
  readonly requestedProfile?: string
  readonly capability?: string
  readonly preferDifferentHarnessFrom?: string
}

export function profileHasCapability(
  profile: { readonly capabilities?: readonly string[] | undefined },
  capability: string | undefined,
): boolean {
  if (capability === undefined) {
    return false
  }
  const target = capability.trim().toLowerCase()
  if (
    target.length === 0 ||
    profile.capabilities === undefined ||
    profile.capabilities.length === 0
  ) {
    return false
  }
  return profile.capabilities.some((tag) => tag.trim().toLowerCase() === target)
}

/**
 * 4-tier candidate preference cascade shared by pool allocation and MCP profile assignment:
 * 1. Different harness family + matching capability
 * 2. Different harness family
 * 3. Matching capability
 * 4. All candidates (round-robin fallback)
 */
export function selectPoolCandidates<T>(
  items: readonly T[],
  getProfile: (
    item: T,
  ) =>
    | { readonly harness: string; readonly capabilities?: readonly string[] | undefined }
    | undefined,
  options: {
    readonly avoidHarness?: string | undefined
    readonly capability?: string | undefined
  },
): readonly T[] {
  const avoidHarness = options.avoidHarness?.trim().toLowerCase()
  const wantedCapability = options.capability?.trim().toLowerCase()

  const diffHarnessItems =
    avoidHarness !== undefined && avoidHarness.length > 0
      ? items.filter((item) => {
          const profile = getProfile(item)
          return profile !== undefined && profile.harness.toLowerCase() !== avoidHarness
        })
      : []
  const capabilityItems =
    wantedCapability !== undefined && wantedCapability.length > 0
      ? items.filter((item) => {
          const profile = getProfile(item)
          return profile !== undefined && profileHasCapability(profile, wantedCapability)
        })
      : []
  const bothItems =
    diffHarnessItems.length > 0 && capabilityItems.length > 0
      ? diffHarnessItems.filter((item) => {
          const profile = getProfile(item)
          return profile !== undefined && profileHasCapability(profile, wantedCapability)
        })
      : []

  if (bothItems.length > 0) {
    return bothItems
  }
  if (diffHarnessItems.length > 0) {
    return diffHarnessItems
  }
  if (capabilityItems.length > 0) {
    return capabilityItems
  }
  return items
}

export interface CohortAllocationResult {
  readonly profiles: readonly HarnessProfile[]
  readonly nextIndex: number
}

export interface HarnessPoolDistributor {
  readonly pool: ResolvedHarnessPool
  allocate(requests: readonly CohortProfileRequest[]): readonly HarnessProfile[]
  allocateCount(count: number): readonly HarnessProfile[]
}

export function isBuiltinHarnessName(name: string): name is AutoDetectHarnessKind {
  return (AUTO_DETECT_HARNESSES as readonly string[]).includes(name)
}

export function detectAvailableHarnesses(
  options: DetectHarnessesOptions = {},
): readonly AutoDetectHarnessKind[] {
  const detected: AutoDetectHarnessKind[] = []
  for (const harness of AUTO_DETECT_HARNESSES) {
    const resolved = resolveExecutableOnPathSync(harness, {
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.pathEntries !== undefined ? { pathEntries: options.pathEntries } : {}),
      ...(options.pathext !== undefined ? { pathext: options.pathext } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.pathDelimiter !== undefined ? { pathDelimiter: options.pathDelimiter } : {}),
      ...(options.isExecutable !== undefined ? { isExecutable: options.isExecutable } : {}),
    })
    if (resolved !== undefined) {
      detected.push(harness)
    }
  }

  return detected
}

function formatAvailableProfilesHint(
  configuredProfiles: Readonly<Record<string, HarnessProfile>>,
): string {
  const configuredNames = Object.keys(configuredProfiles)
  const builtins = AUTO_DETECT_HARNESSES.join(', ')
  if (configuredNames.length === 0) {
    return `No custom profiles are configured; built-in harness names are: ${builtins}.`
  }
  return `Configured profiles: ${configuredNames.join(', ')} (built-in harness fallbacks: ${builtins}).`
}

function lookupProfile(
  name: string,
  configuredProfiles: Readonly<Record<string, HarnessProfile>>,
): HarnessProfile | undefined {
  if (Object.hasOwn(configuredProfiles, name)) {
    const configured = configuredProfiles[name]
    if (configured !== undefined) {
      return configured
    }
  }
  if (isBuiltinHarnessName(name)) {
    return BUILTIN_HARNESS_PROFILES[name]
  }
  return undefined
}

export function resolveHarnessPool(options: ResolveHarnessPoolOptions): ResolvedHarnessPool {
  const configuredProfiles = options.profiles
  const detectAvailable = options.detectAvailable ?? (() => detectAvailableHarnesses())

  let source: PoolResolutionSource
  let requestedNames: readonly string[]

  const configuredProfileNames = options.configuredProfileNames ?? Object.keys(configuredProfiles)

  if (options.cliPool !== undefined) {
    source = 'cli'
    requestedNames = options.cliPool
  } else if (options.configDefaultPool !== undefined) {
    source = 'config'
    requestedNames = options.configDefaultPool
  } else if (configuredProfileNames.length > 0) {
    source = 'profiles'
    requestedNames = configuredProfileNames
  } else {
    source = 'auto-detect'
    const detected = detectAvailable()
    if (detected.length === 0) {
      throw new ConfigError(
        'NO_HARNESS_AVAILABLE',
        `No harness profiles configured and none of [${AUTO_DETECT_HARNESSES.join(', ')}] were found on PATH. Install a supported CLI or configure profiles in .sprawl/config.json or ~/.sprawl/config.json.`,
      )
    }
    requestedNames = detected
  }

  if (requestedNames.length === 0) {
    throw new ConfigError(
      'INVALID_OPTIONS',
      'Harness pool cannot be empty. Provide at least one profile name.',
    )
  }

  const allProfiles: Record<string, HarnessProfile> = { ...configuredProfiles }
  const resolvedPool: HarnessProfile[] = []

  for (const name of requestedNames) {
    const profile = lookupProfile(name, configuredProfiles)
    if (profile === undefined) {
      throw new ConfigError(
        'UNKNOWN_PROFILE',
        `Unknown harness profile "${name}" in ${source === 'cli' ? '--pool' : 'defaultPool'}. ${formatAvailableProfilesHint(configuredProfiles)}`,
      )
    }
    resolvedPool.push(profile)
    allProfiles[profile.name] = profile
  }

  return {
    source,
    profiles: resolvedPool,
    allProfiles,
  }
}

export function allocateCohortProfiles(
  pool: ResolvedHarnessPool,
  requests: readonly CohortProfileRequest[],
  startIndex = 0,
): CohortAllocationResult {
  const poolSize = pool.profiles.length
  if (poolSize === 0) {
    throw new ConfigError('INVALID_OPTIONS', 'Cannot allocate from an empty harness pool.')
  }

  const normalizedStart = ((startIndex % poolSize) + poolSize) % poolSize
  const slotUsage = Array.from({ length: poolSize }, () => 0)
  const assignments: Array<HarnessProfile | undefined> = Array.from(
    { length: requests.length },
    () => undefined,
  )

  const activePoolProfiles = new Map<string, HarnessProfile>()
  for (const profile of pool.profiles) {
    if (!activePoolProfiles.has(profile.name)) {
      activePoolProfiles.set(profile.name, profile)
    }
  }

  for (let i = 0; i < requests.length; i += 1) {
    const requestedName = requests[i]?.requestedProfile
    if (requestedName === undefined) {
      continue
    }

    const explicitProfile = activePoolProfiles.get(requestedName)
    if (explicitProfile === undefined) {
      const available = [...activePoolProfiles.keys()].join(', ')
      throw new ConfigError(
        'UNKNOWN_PROFILE',
        `Unknown requested profile "${requestedName}" in active pool. Active pool profiles: ${available}.`,
      )
    }

    assignments[i] = explicitProfile

    let matchingSlotIndex = -1
    let matchingSlotUsage = Number.POSITIVE_INFINITY
    for (let slot = 0; slot < poolSize; slot += 1) {
      const candidate = pool.profiles[slot]
      const usage = slotUsage[slot] ?? 0
      if (candidate?.name === explicitProfile.name && usage < matchingSlotUsage) {
        matchingSlotIndex = slot
        matchingSlotUsage = usage
      }
    }
    if (matchingSlotIndex >= 0) {
      slotUsage[matchingSlotIndex] = (slotUsage[matchingSlotIndex] ?? 0) + 1
    }
  }

  const selectLeastUsedSlot = (candidateSlots: readonly number[], fromCursor: number): number => {
    let minUsage = Number.POSITIVE_INFINITY
    for (const slot of candidateSlots) {
      const usage = slotUsage[slot] ?? 0
      if (usage < minUsage) {
        minUsage = usage
      }
    }

    const candidateSet = new Set(candidateSlots)
    for (let offset = 0; offset < poolSize; offset += 1) {
      const slot = (fromCursor + offset) % poolSize
      if (candidateSet.has(slot) && (slotUsage[slot] ?? 0) === minUsage) {
        return slot
      }
    }
    return candidateSlots[0] ?? fromCursor
  }

  const allSlots = Array.from({ length: poolSize }, (_, slot) => slot)
  let cursor = normalizedStart
  for (let i = 0; i < requests.length; i += 1) {
    if (assignments[i] !== undefined) {
      continue
    }

    const request = requests[i]
    const candidateSlots = selectPoolCandidates(allSlots, (slot) => pool.profiles[slot], {
      avoidHarness: request?.preferDifferentHarnessFrom,
      capability: request?.capability,
    })

    const chosenSlot = selectLeastUsedSlot(candidateSlots, cursor)

    const chosenProfile = pool.profiles[chosenSlot]
    if (chosenProfile === undefined) {
      throw new ConfigError('INVALID_OPTIONS', 'Internal pool indexing error.')
    }

    assignments[i] = chosenProfile
    slotUsage[chosenSlot] = (slotUsage[chosenSlot] ?? 0) + 1
    cursor = (chosenSlot + 1) % poolSize
  }

  const finalProfiles = assignments.map((profile) => {
    if (profile === undefined) {
      throw new ConfigError('INVALID_OPTIONS', 'Unassigned cohort slot.')
    }
    return profile
  })

  return {
    profiles: finalProfiles,
    nextIndex: cursor,
  }
}

export function createPoolDistributor(
  pool: ResolvedHarnessPool,
  initialIndex = 0,
): HarnessPoolDistributor {
  let cursor = initialIndex

  return {
    pool,
    allocate(requests: readonly CohortProfileRequest[]): readonly HarnessProfile[] {
      const result = allocateCohortProfiles(pool, requests, cursor)
      cursor = result.nextIndex
      return result.profiles
    },
    allocateCount(count: number): readonly HarnessProfile[] {
      if (!Number.isInteger(count) || count < 0) {
        throw new ConfigError('INVALID_OPTIONS', `Allocation count must be a non-negative integer.`)
      }
      const requests: CohortProfileRequest[] = Array.from({ length: count }, () => ({}))
      return this.allocate(requests)
    },
  }
}
