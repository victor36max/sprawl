import { describe, expect, it } from 'vitest'
import {
  assignProfilesForChildren,
  assignProfilesWithDetails,
  extractPoolFromRunConfig,
} from '@/mcp/profile-assignment'
import { McpToolError, type HarnessPoolProfile } from '@/mcp/types'

const PARENT_CODEX = {
  profileName: 'codex-main',
  harness: 'codex',
  model: 'gpt-5-codex',
}

describe('mcp/profile-assignment', () => {
  it('extracts capabilities from run config pool profiles', () => {
    const pool = extractPoolFromRunConfig({
      pool: {
        profiles: [
          {
            name: 'codex-edit',
            harness: 'codex',
            model: 'gpt-5-codex',
            capabilities: ['repo-edit', 'Fast-Scout', 'repo-edit'],
          },
          {
            name: 'claude-reason',
            harness: 'claude',
            model: 'claude-opus-4',
            capabilities: ['deep-reasoning', 'falsifier'],
          },
          {
            name: 'agy-default',
            harness: 'agy',
          },
        ],
      },
    })

    expect(pool).toEqual([
      {
        name: 'codex-edit',
        harness: 'codex',
        model: 'gpt-5-codex',
        capabilities: ['repo-edit', 'fast-scout'],
      },
      {
        name: 'claude-reason',
        harness: 'claude',
        model: 'claude-opus-4',
        capabilities: ['deep-reasoning', 'falsifier'],
      },
      {
        name: 'agy-default',
        harness: 'agy',
        model: null,
      },
    ])
  })

  it('routes children by requested capability with healthy filtering and round-robin fallback', () => {
    const pool: HarnessPoolProfile[] = [
      { name: 'codex-main', harness: 'codex', model: 'o3', capabilities: ['repo-edit'] },
      { name: 'agy-scout', harness: 'agy', model: 'gemini-3-flash', capabilities: ['fast-scout'] },
      {
        name: 'claude-deep',
        harness: 'claude',
        model: 'claude-opus-4',
        capabilities: ['deep-reasoning', 'falsifier'],
      },
      {
        name: 'pi-scout',
        harness: 'pi',
        model: 'sonnet-4',
        capabilities: ['fast-scout', 'research'],
      },
    ]

    const assigned = assignProfilesForChildren(
      [
        { hypothesis: 'Scout repo layout', angle: 'AST map', capability: 'fast-scout' },
        { hypothesis: 'Scout benchmarks', angle: 'Latency trace', capability: 'fast-scout' },
        { hypothesis: 'Deep proof', angle: 'Formal invariant', capability: 'deep-reasoning' },
        { hypothesis: 'Unknown cap', angle: 'Fallback test', capability: 'nonexistent-cap' },
      ],
      pool,
      PARENT_CODEX,
    )

    // Two fast-scout requests diversify across agy-scout and pi-scout
    expect(assigned[0]?.name).toBe('agy-scout')
    expect(assigned[1]?.name).toBe('pi-scout')
    expect(assigned[2]?.name).toBe('claude-deep')
    // Nonexistent capability cleanly falls back to least-used profile (codex-main)
    expect(assigned[3]?.name).toBe('codex-main')

    // Unhealthy capability-matched profile is skipped in favor of healthy match
    const healthyOnly = assignProfilesForChildren(
      [{ hypothesis: 'Scout repo layout', angle: 'AST map', capability: 'fast-scout' }],
      pool,
      PARENT_CODEX,
      0,
      new Set(['agy-scout']),
    )
    expect(healthyOnly[0]?.name).toBe('pi-scout')
  })

  it('automatically assigns a different healthy harness family to falsifier children', () => {
    const pool: HarnessPoolProfile[] = [
      { name: 'codex-main', harness: 'codex', model: 'o3', capabilities: ['repo-edit'] },
      { name: 'codex-alt', harness: 'codex', model: 'o4-mini', capabilities: ['falsifier'] },
      { name: 'claude-check', harness: 'claude', model: 'claude-sonnet-4' },
      { name: 'agy-check', harness: 'agy', model: 'gemini-3-pro', capabilities: ['falsifier'] },
    ]

    // Challenging a codex branch avoids BOTH codex-main and codex-alt (same harness family)
    const crossVendor = assignProfilesWithDetails(
      [
        {
          hypothesis: 'Falsify codex branch invariant',
          angle: 'Fuzz boundary repro',
          kind: 'falsifier',
          challenge_agent_id: 'a1',
        },
      ],
      pool,
      { profileName: 'agy-check', harness: 'agy', model: 'gemini-3-pro' },
      0,
      undefined,
      {
        resolveChallengedAgent: () => ({ agentId: 'a1', harness: 'codex' }),
      },
    )

    expect(crossVendor[0]?.profile.harness).not.toBe('codex')
    expect(crossVendor[0]?.crossVendor).toBe(true)
    expect(crossVendor[0]?.challengeAgentId).toBe('a1')

    // With capability: 'falsifier' + cross-vendor, prefers agy-check (different harness + matching capability) over codex-alt
    const crossVendorWithCap = assignProfilesWithDetails(
      [
        {
          hypothesis: 'Falsify codex branch with capability hint',
          angle: 'Adversarial repro suite',
          kind: 'falsifier',
          capability: 'falsifier',
          challenge_agent_id: 'a1',
        },
      ],
      pool,
      PARENT_CODEX,
      0,
      undefined,
      {
        resolveChallengedAgent: () => ({ agentId: 'a1', harness: 'codex' }),
      },
    )

    expect(crossVendorWithCap[0]?.profile.name).toBe('agy-check')
    expect(crossVendorWithCap[0]?.crossVendor).toBe(true)

    // When all other harnesses are unhealthy, gracefully falls back to healthy same-vendor profile with crossVendor: false
    const fallbackUnhealthy = assignProfilesWithDetails(
      [
        {
          hypothesis: 'Falsify when alternate harnesses are unhealthy',
          angle: 'Fallback repro',
          kind: 'falsifier',
          challenge_agent_id: 'a1',
        },
      ],
      pool,
      PARENT_CODEX,
      0,
      new Set(['claude-check', 'agy-check']),
      {
        resolveChallengedAgent: () => ({ agentId: 'a1', harness: 'codex' }),
      },
    )

    expect(fallbackUnhealthy[0]?.profile.harness).toBe('codex')
    expect(fallbackUnhealthy[0]?.crossVendor).toBe(false)
  })

  it('gracefully falls back when only one harness family is configured and honors explicit profile pins', () => {
    const singleVendorPool: HarnessPoolProfile[] = [
      { name: 'codex-1', harness: 'codex', model: 'o3' },
      { name: 'codex-2', harness: 'codex', model: 'o4-mini' },
    ]

    const singleVendor = assignProfilesWithDetails(
      [
        {
          hypothesis: 'Falsify with single-vendor pool',
          angle: 'Adversarial test',
          kind: 'falsifier',
        },
      ],
      singleVendorPool,
      { profileName: 'codex-1', harness: 'codex', model: 'o3' },
    )
    expect(singleVendor[0]?.profile.name).toBe('codex-2')
    expect(singleVendor[0]?.crossVendor).toBe(false)

    // Explicit profile pin overrides cross-vendor auto selection while accurately recording crossVendor
    const multiPool: HarnessPoolProfile[] = [
      { name: 'codex-1', harness: 'codex', model: 'o3' },
      { name: 'claude-1', harness: 'claude', model: 'sonnet' },
    ]
    const pinnedSameVendor = assignProfilesWithDetails(
      [
        {
          hypothesis: 'Pinned falsifier',
          angle: 'Explicit pin',
          kind: 'falsifier',
          profile: 'codex-1',
          challenge_agent_id: 'a1',
        },
      ],
      multiPool,
      { profileName: 'claude-1', harness: 'claude', model: 'sonnet' },
      0,
      undefined,
      {
        resolveChallengedAgent: () => ({ agentId: 'a1', harness: 'codex' }),
      },
    )
    expect(pinnedSameVendor[0]?.profile.name).toBe('codex-1')
    expect(pinnedSameVendor[0]?.crossVendor).toBe(false)

    // Unknown explicit profile still throws INVALID_PROFILE
    expect(() =>
      assignProfilesWithDetails(
        [{ hypothesis: 'Bad pin', angle: 'Unknown', profile: 'missing' }],
        multiPool,
        PARENT_CODEX,
      ),
    ).toThrow(McpToolError)

    // challenge_agent_id on a non-falsifier throws INVALID_INPUT instead of being silently ignored
    expect(() =>
      assignProfilesWithDetails(
        [
          {
            hypothesis: 'Explorer with invalid challenge_agent_id',
            angle: 'Validation check',
            kind: 'explorer',
            challenge_agent_id: 'a1',
          },
        ],
        multiPool,
        PARENT_CODEX,
      ),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }))
  })

  it('treats grok as its own distinct cross-vendor family for falsifier routing', () => {
    const pool: HarnessPoolProfile[] = [
      { name: 'claude-main', harness: 'claude', model: 'claude-opus-5-6' },
      { name: 'grok-fast', harness: 'grok', model: 'grok-4.7' },
      { name: 'grok-deep', harness: 'grok', model: 'grok-5-beta', capabilities: ['falsifier'] },
      { name: 'codex-alt', harness: 'codex', model: 'gpt-6.3-astra' },
    ]

    // Falsifier challenging a claude branch picks grok-deep (cross-vendor + matching capability)
    const challengeClaude = assignProfilesWithDetails(
      [
        {
          hypothesis: 'Try to break the claude patch',
          angle: 'Adversarial edge cases',
          kind: 'falsifier',
          capability: 'falsifier',
          challenge_agent_id: 'a1',
        },
      ],
      pool,
      { profileName: 'claude-main', harness: 'claude', model: 'claude-opus-5-6' },
      0,
      undefined,
      {
        resolveChallengedAgent: () => ({ agentId: 'a1', harness: 'claude' }),
      },
    )
    expect(challengeClaude[0]?.profile.name).toBe('grok-deep')
    expect(challengeClaude[0]?.profile.harness).toBe('grok')
    expect(challengeClaude[0]?.crossVendor).toBe(true)

    // Falsifier challenging a grok branch avoids both grok-fast and grok-deep and routes to a non-grok vendor
    const challengeGrok = assignProfilesWithDetails(
      [
        {
          hypothesis: 'Try to break the grok patch',
          angle: 'Independent verification',
          kind: 'falsifier',
          challenge_agent_id: 'a2',
        },
      ],
      pool,
      { profileName: 'grok-fast', harness: 'grok', model: 'grok-4.7' },
      0,
      undefined,
      {
        resolveChallengedAgent: () => ({ agentId: 'a2', harness: 'grok' }),
      },
    )
    expect(challengeGrok[0]?.profile.harness).not.toBe('grok')
    expect(challengeGrok[0]?.crossVendor).toBe(true)
  })
})
