import { isFatalProviderError, summarizeErrorMessage } from '@/adapters/error-summary'
import type { SprawlStore } from '@/store/index'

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
  /** Optional SQLite store for persisting `profile_health` transition events across restarts and `sprawl-ctl`. */
  readonly store?: SprawlStore
  /** Run ID associated with `store` when persisting `profile_health` events. */
  readonly runId?: string
}

interface MutableProfileHealth {
  consecutiveFailures: number
  totalFailures: number
  unhealthy: boolean
  lastError: string | null
}

function isPersistedProviderFailureReason(reason: string): boolean {
  const trimmed = reason.trim()
  if (trimmed.length === 0) {
    return false
  }
  if (
    trimmed.startsWith('Provider fatal error') ||
    trimmed.startsWith('Consecutive zero-token provider errors') ||
    trimmed.startsWith('Failed to start driver ')
  ) {
    return true
  }
  return isFatalProviderError(trimmed)
}

/**
 * Tracks per-run harness profile health so profiles hitting fatal or repeated zero-token
 * provider errors are deprioritized for subsequent child spawns, synthesizer turns, and Critic evaluations.
 *
 * When constructed with `{ store, runId }` (or via `ProfileHealthTracker.fromStore`), health
 * transitions are persisted to the existing SQLite `events` table (`kind = 'profile_health'`) and
 * rehydrated on `sprawl resume` and out-of-process `sprawl-ctl spawn-children` without any schema migration.
 */
export class ProfileHealthTracker {
  private readonly failureThreshold: number
  private readonly store: SprawlStore | undefined
  private readonly runId: string | undefined
  private readonly records = new Map<string, MutableProfileHealth>()

  constructor(options: ProfileHealthOptions = {}) {
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 2)
    this.store = options.store
    this.runId = options.runId
  }

  /**
   * Rehydrates a `ProfileHealthTracker` from persisted SQLite `events` for `runId`.
   * Set `persist: false` for read-only out-of-process lookups (e.g. `sprawl-ctl spawn-children`).
   */
  static fromStore(
    store: SprawlStore,
    runId: string,
    options: { readonly failureThreshold?: number; readonly persist?: boolean } = {},
  ): ProfileHealthTracker {
    const tracker = new ProfileHealthTracker({
      ...(options.failureThreshold !== undefined
        ? { failureThreshold: options.failureThreshold }
        : {}),
      ...(options.persist !== false ? { store, runId } : {}),
    })
    tracker.rehydrateFromStore(store, runId)
    return tracker
  }

  private applyProviderFailure(
    profileName: string,
    options: { readonly fatal?: boolean; readonly reason?: string } = {},
  ): MutableProfileHealth {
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
    return existing
  }

  private applySuccess(profileName: string): boolean {
    const existing = this.records.get(profileName)
    if (existing === undefined) {
      return false
    }
    const hadDegradedOrUnhealthy = existing.unhealthy || existing.consecutiveFailures > 0
    existing.consecutiveFailures = 0
    existing.unhealthy = false
    return hadDegradedOrUnhealthy
  }

  /**
   * Replays persisted SQLite `events` (`profile_health`, `critic_failover`, provider `agent_failed`,
   * and successful Critic `proposal_evaluated` events) in chronological order to restore profile health.
   */
  rehydrateFromStore(store: SprawlStore, runId: string): void {
    this.records.clear()
    const agentProfileById = new Map<string, string>()
    for (const agent of store.listAgents(runId)) {
      agentProfileById.set(agent.id, agent.profileName)
    }

    for (const event of store.listEvents(runId)) {
      if (event.kind === 'profile_health') {
        const profileName =
          typeof event.payload['profileName'] === 'string' ? event.payload['profileName'] : null
        const status = typeof event.payload['status'] === 'string' ? event.payload['status'] : null
        const reason =
          typeof event.payload['reason'] === 'string' ? event.payload['reason'] : undefined
        if (profileName === null || status === null) {
          continue
        }
        if (status === 'healthy') {
          this.applySuccess(profileName)
        } else if (status === 'unhealthy') {
          this.applyProviderFailure(profileName, {
            fatal: true,
            ...(reason !== undefined ? { reason } : {}),
          })
        } else if (status === 'degraded') {
          this.applyProviderFailure(profileName, {
            fatal: false,
            ...(reason !== undefined ? { reason } : {}),
          })
        }
        continue
      }

      if (event.kind === 'critic_failover') {
        const failedProfileName =
          typeof event.payload['failedProfileName'] === 'string'
            ? event.payload['failedProfileName']
            : null
        const reason =
          typeof event.payload['reason'] === 'string' ? event.payload['reason'] : undefined
        if (failedProfileName !== null && !this.isUnhealthy(failedProfileName)) {
          this.applyProviderFailure(failedProfileName, {
            fatal: true,
            ...(reason !== undefined ? { reason } : {}),
          })
        }
        continue
      }

      if (event.kind === 'agent_failed') {
        const reason = typeof event.payload['reason'] === 'string' ? event.payload['reason'] : ''
        const profileName =
          event.agentId !== null ? (agentProfileById.get(event.agentId) ?? null) : null
        if (
          profileName !== null &&
          isPersistedProviderFailureReason(reason) &&
          !this.isUnhealthy(profileName)
        ) {
          this.applyProviderFailure(profileName, { fatal: true, reason })
        }
        continue
      }

      if (event.kind === 'proposal_evaluated') {
        const mode = event.payload['mode']
        const verdict = event.payload['verdict']
        const profileName =
          typeof event.payload['profileName'] === 'string' ? event.payload['profileName'] : null
        if (
          mode === 'critic' &&
          (verdict === 'approved' || verdict === 'rejected') &&
          profileName !== null
        ) {
          this.applySuccess(profileName)
        }
      }
    }
  }

  /**
   * Records a provider/infrastructure failure for `profileName`.
   * Returns `true` if the profile is now marked unhealthy.
   */
  recordProviderFailure(
    profileName: string,
    options: { readonly fatal?: boolean; readonly reason?: string } = {},
  ): boolean {
    const updated = this.applyProviderFailure(profileName, options)
    if (this.store !== undefined && this.runId !== undefined) {
      this.store.appendEvent({
        runId: this.runId,
        agentId: null,
        kind: 'profile_health',
        payload: {
          profileName,
          status: updated.unhealthy ? 'unhealthy' : 'degraded',
          fatal: options.fatal === true,
          consecutiveFailures: updated.consecutiveFailures,
          totalFailures: updated.totalFailures,
          ...(updated.lastError !== null ? { reason: updated.lastError } : {}),
        },
      })
    }
    return updated.unhealthy
  }

  /**
   * Records a successful turn or verdict for `profileName`, clearing consecutive failure state.
   */
  recordSuccess(profileName: string): void {
    const recovered = this.applySuccess(profileName)
    if (recovered && this.store !== undefined && this.runId !== undefined) {
      this.store.appendEvent({
        runId: this.runId,
        agentId: null,
        kind: 'profile_health',
        payload: {
          profileName,
          status: 'healthy',
        },
      })
    }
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
}

/**
 * Convenience reader for out-of-process tools (e.g. `sprawl-ctl spawn-children`)
 * to inspect currently unhealthy profiles from persisted SQLite `events`.
 */
export function readUnhealthyProfilesFromStore(
  store: SprawlStore,
  runId: string,
): ReadonlySet<string> {
  return ProfileHealthTracker.fromStore(store, runId, { persist: false }).getUnhealthyProfiles()
}
