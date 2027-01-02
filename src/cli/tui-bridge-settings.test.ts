import { describe, expect, it } from 'vitest'
import {
  buildBridgeLiveSettingsState,
  createBridgeCapState,
  recordBridgeCapReached,
  resolveBridgeCapsReached,
} from '@/cli/tui-bridge-settings'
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

  it('tracks live max_agents caps dynamically and clears automatically when live agents finish while keeping time/cost hard caps latched', () => {
    const capState = createBridgeCapState()
    expect(resolveBridgeCapsReached(capState, 2, 4)).toBe(false)
    expect(resolveBridgeCapsReached(capState, 4, 4)).toBe(true)
    expect(resolveBridgeCapsReached(capState, 3, 4)).toBe(false)

    // Recording max_agents cap latches while liveWorkers stays at the same level, then clears as soon as a child finishes
    recordBridgeCapReached(capState, 'max_agents', 4)
    expect(resolveBridgeCapsReached(capState, 4, 4)).toBe(true)
    expect(resolveBridgeCapsReached(capState, 3, 4)).toBe(false)
    expect(capState.agentCapLiveCount).toBeNull()

    // Branch-local max_depth does not latch global caps
    recordBridgeCapReached(capState, 'max_depth', 2)
    expect(resolveBridgeCapsReached(capState, 2, 4)).toBe(false)

    // Hard caps (max_time / max_cost) stay latched even when live workers drop
    recordBridgeCapReached(capState, 'max_cost', 2)
    expect(resolveBridgeCapsReached(capState, 1, 4)).toBe(true)
  })
})
