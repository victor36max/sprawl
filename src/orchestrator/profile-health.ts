import { summarizeErrorMessage } from '@/adapters/error-summary'

export interface ProfileHealthRecord {
  readonly profileName: string
  readonly consecutiveFailures: number
  readonly totalFailures: number
  readonly unhealthy: boolean
  readonly lastError: string | null
}

export interface ProfileHealthOptions {
  /** Number of consecutive non-fatal provider failures before marking a profile unhealthy. Default 2. */
  readonly failureThreshold?: number
}

interface MutableProfileHealth {
  consecutiveFailures: number
  totalFailures: number
  unhealthy: boolean
  lastError: string | null
}

/**
 * Tracks per-run harness profile health so profiles hitting fatal or repeated zero-token
 * provider errors are deprioritized for subsequent child spawns and Critic evaluations.
 */
export class ProfileHealthTracker {
  private readonly failureThreshold: number
  private readonly records = new Map<string, MutableProfileHealth>()

  constructor(options: ProfileHealthOptions = {}) {
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 2)
  }

  /**
   * Records a provider/infrastructure failure for `profileName`.
   * Returns `true` if the profile is now marked unhealthy.
   */
  recordProviderFailure(
    profileName: string,
    options: { readonly fatal?: boolean; readonly reason?: string } = {},
  ): boolean {
    const existing = this.records.get(profileName) ?? {
      consecutiveFailures: 0,
      totalFailures: 0,
      unhealthy: false,
      lastError: null,
    }
    existing.consecutiveFailures += 1
    existing.totalFailures += 1
    if (options.reason !== undefined && options.reason.trim().length > 0) {
      existing.lastError = summarizeErrorMessage(options.reason)
    }
    if (options.fatal === true || existing.consecutiveFailures >= this.failureThreshold) {
      existing.unhealthy = true
    }
    this.records.set(profileName, existing)
    return existing.unhealthy
  }

  /**
   * Records a successful turn or verdict for `profileName`, clearing consecutive failure state.
   */
  recordSuccess(profileName: string): void {
    const existing = this.records.get(profileName)
    if (existing === undefined) {
      return
    }
    existing.consecutiveFailures = 0
    existing.unhealthy = false
  }

  isUnhealthy(profileName: string): boolean {
    return this.records.get(profileName)?.unhealthy === true
  }

  getUnhealthyProfiles(): ReadonlySet<string> {
    const result = new Set<string>()
    for (const [name, record] of this.records) {
      if (record.unhealthy) {
        result.add(name)
      }
    }
    return result
  }

  getRecord(profileName: string): ProfileHealthRecord | null {
    const existing = this.records.get(profileName)
    if (existing === undefined) {
      return null
    }
    return {
      profileName,
      consecutiveFailures: existing.consecutiveFailures,
      totalFailures: existing.totalFailures,
      unhealthy: existing.unhealthy,
      lastError: existing.lastError,
    }
  }

  /**
   * Orders profiles so healthy profiles come first (preserving relative order),
   * followed by unhealthy profiles (preserving relative order).
   */
  prioritizePool<T extends { readonly name: string }>(pool: readonly T[]): readonly T[] {
    if (pool.length <= 1 || this.records.size === 0) {
      return pool
    }
    const healthy: T[] = []
    const unhealthy: T[] = []
    for (const entry of pool) {
      if (this.isUnhealthy(entry.name)) {
        unhealthy.push(entry)
      } else {
        healthy.push(entry)
      }
    }
    if (unhealthy.length === 0 || healthy.length === 0) {
      return pool
    }
    return [...healthy, ...unhealthy]
  }
}
