import { describe, expect, it } from 'vitest'
import { buildBridgeLiveSettingsState } from '@/cli/tui-bridge-settings'
import { readPersistedOptionalCap } from '@/cli/tui-projection'
import type { RunRecord } from '@/store/index'

function makeRun(config: Readonly<Record<string, unknown>> = {}): RunRecord {
  return {
    id: 'run-settings',
    prompt: 'Test settings',
    mode: 'repo',
    workspaceMode: 'worktree',
    rootPath: '/tmp/repo',
    baseCommit: 'abc123',
    branchFactor: 3,
    maxDepth: 3,
    maxAgents: 20,
    maxConcurrent: 6,
    verifyCmd: null,
    verifyMode: 'pass-fail',
    verifyDirection: 'max',
    targetScore: null,
    status: 'running',
    winnerProposalId: null,
    config,
    createdAt: '2027-01-02T00:00:00.000Z',
    updatedAt: '2027-01-02T00:00:00.000Z',
  }
}

describe('buildBridgeLiveSettingsState', () => {
  it('merges persisted run caps, live overrides, sandbox flag, and pool names', () => {
    const state = buildBridgeLiveSettingsState({
      run: makeRun({
        maxTimeMs: 300_000,
        maxCost: 12.5,
        sandbox: true,
        pool: ['pi', 'codex', 42],
      }),
      config: undefined,
      guardrailMaxTimeOverride: undefined,
      guardrailMaxCostOverride: 25,
      readPersistedOptionalCap,
      theme: 'dark',
    })

    expect(state).toEqual({
      workspaceMode: 'worktree',
      sandbox: true,
      maxTimeMs: 300_000,
      maxCost: 25,
      activePoolNames: ['pi', 'codex'],
      defaultSaveScope: 'project',
      theme: 'dark',
    })
  })

  it('supports clearing optional caps with null overrides', () => {
    const state = buildBridgeLiveSettingsState({
      run: makeRun({ maxTimeMs: 60_000, maxCost: 5 }),
      config: undefined,
      guardrailMaxTimeOverride: null,
      guardrailMaxCostOverride: null,
      readPersistedOptionalCap,
      theme: 'auto',
    })

    expect(state.maxTimeMs).toBeUndefined()
    expect(state.maxCost).toBeUndefined()
    expect(state.sandbox).toBe(false)
  })
})
