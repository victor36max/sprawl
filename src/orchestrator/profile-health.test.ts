import { afterEach, describe, expect, it } from 'vitest'
import { ProfileHealthTracker, readUnhealthyProfilesFromStore } from '@/orchestrator/profile-health'
import { SprawlStore } from '@/store/index'

const openStores: SprawlStore[] = []

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
})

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

  it('persists profile_health transitions and rehydrates from SQLite events across restarts without schema migration', () => {
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'health-rehydrate-1',
      prompt: 'Rehydration test',
      mode: 'non-repo',
      rootPath: '/tmp/health-rehydrate',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })

    const writer = ProfileHealthTracker.fromStore(store, run.id)
    // Healthy success with no prior failure does not spam profile_health events
    writer.recordSuccess('agy')
    expect(store.listEvents(run.id, { kind: 'profile_health' })).toHaveLength(0)

    // Fatal failure persists unhealthy event
    writer.recordProviderFailure('pi', { fatal: true, reason: 'HTTP 403 Cloudflare WAF blocked' })
    // Single non-fatal failure persists degraded event (not unhealthy yet)
    writer.recordProviderFailure('codex', { fatal: false, reason: 'HTTP 429 rate limit' })

    expect([...readUnhealthyProfilesFromStore(store, run.id)]).toEqual(['pi'])

    // Rehydrated instance recovers exact unhealthy + degraded state
    const resumed = ProfileHealthTracker.fromStore(store, run.id)
    expect(resumed.isUnhealthy('pi')).toBe(true)
    expect(resumed.isUnhealthy('codex')).toBe(false)
    expect(resumed.getRecord('codex')?.consecutiveFailures).toBe(1)

    // Second non-fatal failure on resumed instance pushes codex over threshold
    resumed.recordProviderFailure('codex', { fatal: false, reason: 'HTTP 503 overloaded' })
    expect(resumed.isUnhealthy('codex')).toBe(true)
    expect([...readUnhealthyProfilesFromStore(store, run.id)].toSorted()).toEqual(['codex', 'pi'])

    // Recovery persists healthy event and clears unhealthy on subsequent rehydration
    resumed.recordSuccess('codex')
    expect([...readUnhealthyProfilesFromStore(store, run.id)]).toEqual(['pi'])

    // Legacy / direct critic_failover and provider agent_failed events also rehydrate cleanly
    const aClaude = store.createAgent({
      id: 'a-claude',
      runId: run.id,
      depth: 0,
      hypothesis: 'H',
      angle: 'A',
      profileName: 'claude',
      harness: 'claude',
      status: 'failed',
      workspacePath: '/tmp/health-rehydrate/a-claude',
      scopedChannelId: channels.rootScoped.id,
    })
    const aNonProvider = store.createAgent({
      id: 'a-agy',
      runId: run.id,
      depth: 0,
      hypothesis: 'H2',
      angle: 'A2',
      profileName: 'agy',
      harness: 'agy',
      status: 'failed',
      workspacePath: '/tmp/health-rehydrate/a-agy',
      scopedChannelId: channels.rootScoped.id,
    })
    store.appendEvent({
      runId: run.id,
      agentId: aClaude.id,
      kind: 'agent_failed',
      payload: { reason: 'Provider fatal error (0 tokens): HTTP 401 Unauthorized' },
    })
    // Non-provider failure (e.g. workspace IO error) must NOT mark agy unhealthy
    store.appendEvent({
      runId: run.id,
      agentId: aNonProvider.id,
      kind: 'agent_failed',
      payload: { reason: 'Failed to create child workspace: ENOSPC' },
    })
    // Post-token CLI non-zero exit whose message mentions 403 must NOT mark agy unhealthy on rehydration
    store.appendEvent({
      runId: run.id,
      agentId: aNonProvider.id,
      kind: 'agent_failed',
      payload: { reason: 'CLI exited with code 1: curl returned HTTP 403 Forbidden from test URL' },
    })
    store.appendEvent({
      runId: run.id,
      agentId: null,
      kind: 'critic_failover',
      payload: { failedProfileName: 'custom-prof', reason: 'HTTP 403 Forbidden' },
    })

    expect([...readUnhealthyProfilesFromStore(store, run.id)].toSorted()).toEqual([
      'claude',
      'custom-prof',
      'pi',
    ])

    // Subsequent successful Critic verdict clears custom-prof unhealthy state
    store.appendEvent({
      runId: run.id,
      agentId: null,
      kind: 'proposal_evaluated',
      payload: { mode: 'critic', verdict: 'approved', profileName: 'custom-prof' },
    })
    expect([...readUnhealthyProfilesFromStore(store, run.id)].toSorted()).toEqual(['claude', 'pi'])
  })
})
