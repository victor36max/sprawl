import { describe, expect, it } from 'vitest'
import { ProfileHealthTracker } from '@/orchestrator/profile-health'

describe('ProfileHealthTracker', () => {
  it('marks profiles unhealthy on fatal errors immediately or after reaching consecutive non-fatal threshold', () => {
    const tracker = new ProfileHealthTracker({ failureThreshold: 2 })

    expect(tracker.isUnhealthy('pi')).toBe(false)
    expect(tracker.getRecord('pi')).toBeNull()

    // First non-fatal error keeps profile healthy
    expect(
      tracker.recordProviderFailure('pi', { fatal: false, reason: 'HTTP 429 rate limit' }),
    ).toBe(false)
    expect(tracker.isUnhealthy('pi')).toBe(false)
    expect(tracker.getRecord('pi')?.consecutiveFailures).toBe(1)

    // Second consecutive non-fatal error marks profile unhealthy
    expect(
      tracker.recordProviderFailure('pi', { fatal: false, reason: 'HTTP 429 rate limit' }),
    ).toBe(true)
    expect(tracker.isUnhealthy('pi')).toBe(true)
    expect([...tracker.getUnhealthyProfiles()]).toEqual(['pi'])

    // Fatal error marks another profile unhealthy on the first failure and sanitizes HTML reason
    const rawHtml =
      '403 <!DOCTYPE html><html><head><title>Unable to load site</title><style>body{color:red}</style></head><body><h1>Unable to load site</h1></body></html>'
    expect(tracker.recordProviderFailure('codex', { fatal: true, reason: rawHtml })).toBe(true)
    expect(tracker.isUnhealthy('codex')).toBe(true)
    const codexRecord = tracker.getRecord('codex')
    expect(codexRecord?.lastError).toContain('Unable to load site')
    expect(codexRecord?.lastError).not.toContain('<style>')

    // Success resets consecutive failures and clears unhealthy status
    tracker.recordSuccess('pi')
    expect(tracker.isUnhealthy('pi')).toBe(false)
    expect(tracker.getRecord('pi')?.consecutiveFailures).toBe(0)
    expect([...tracker.getUnhealthyProfiles()]).toEqual(['codex'])
  })

  it('deprioritizes unhealthy profiles while preserving relative order among healthy ones', () => {
    const tracker = new ProfileHealthTracker()
    const pool = [
      { name: 'pi', harness: 'pi' },
      { name: 'agy', harness: 'agy' },
      { name: 'codex', harness: 'codex' },
    ]

    tracker.recordProviderFailure('pi', { fatal: true, reason: 'WAF blocked' })
    const prioritized = tracker.prioritizePool(pool)
    expect(prioritized.map((p) => p.name)).toEqual(['agy', 'codex', 'pi'])

    // If all profiles are unhealthy, original order is preserved
    tracker.recordProviderFailure('agy', { fatal: true, reason: 'down' })
    tracker.recordProviderFailure('codex', { fatal: true, reason: 'down' })
    expect(tracker.prioritizePool(pool).map((p) => p.name)).toEqual(['pi', 'agy', 'codex'])
  })
})
