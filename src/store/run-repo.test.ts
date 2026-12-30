import { describe, expect, it } from 'vitest'
import { createAgent } from '@/store/agent-repo'
import { getChannelsByRun } from '@/store/channel-message-repo'
import { openDatabase } from '@/store/database'
import { createProposal } from '@/store/proposal-event-repo'
import {
  createRunWithDefaultChannels,
  getRun,
  listRuns,
  setRunWinnerProposal,
  updateRunConfig,
  updateRunStatus,
} from '@/store/run-repo'
import {
  DEFAULT_CHANNEL_NAMES,
  ISO_UTC_MS_REGEX,
  StoreNotFoundError,
  StoreValidationError,
} from '@/store/types'

describe('run repository', () => {
  it('atomically creates a run and its 4 default channels with ISO-8601 UTC ms timestamps', () => {
    const db = openDatabase(':memory:')
    let tick = 0
    const clock = () => new Date(Date.UTC(2026, 11, 30, 10, 0, 0, tick++))

    try {
      const { run, channels } = createRunWithDefaultChannels(
        db,
        {
          id: 'run-1',
          prompt: 'Optimize query planner latency',
          mode: 'repo',
          rootPath: '/repo',
          baseCommit: 'deadbeef',
          branchFactor: 3,
          maxDepth: 3,
          maxAgents: 20,
          maxConcurrent: 6,
          verifyCmd: 'bun run bench',
          verifyMode: 'numeric',
          verifyDirection: 'min',
          targetScore: 12.5,
          config: { pool: ['agy-high', 'pi-default'] },
        },
        clock,
      )

      expect(run.id).toBe('run-1')
      expect(run.status).toBe('running')
      expect(run.verifyMode).toBe('numeric')
      expect(run.verifyDirection).toBe('min')
      expect(run.targetScore).toBe(12.5)
      expect(run.config).toEqual({ pool: ['agy-high', 'pi-default'] })
      expect(run.createdAt).toMatch(ISO_UTC_MS_REGEX)
      expect(run.updatedAt).toBe(run.createdAt)

      expect(channels.findings.name).toBe(DEFAULT_CHANNEL_NAMES.findings)
      expect(channels.findings.kind).toBe('findings')
      expect(channels.deadEnds.name).toBe(DEFAULT_CHANNEL_NAMES.deadEnds)
      expect(channels.deadEnds.kind).toBe('dead_ends')
      expect(channels.global.name).toBe(DEFAULT_CHANNEL_NAMES.global)
      expect(channels.global.kind).toBe('global')
      expect(channels.rootScoped.name).toBe(DEFAULT_CHANNEL_NAMES.rootScoped)
      expect(channels.rootScoped.kind).toBe('scoped')
      expect(channels.rootScoped.ownerAgentId).toBeNull()

      expect(getChannelsByRun(db, 'run-1')).toHaveLength(4)
      expect(getRun(db, 'run-1')).toEqual(run)
      expect(getRun(db, 'missing')).toBeNull()
    } finally {
      db.close()
    }
  })

  it('validates run inputs, updates status, lists by status, and verifies winner proposal ownership', () => {
    const db = openDatabase(':memory:')
    let ms = 0
    const clock = () => new Date(Date.UTC(2026, 11, 30, 12, 0, 0, (ms += 10)))

    try {
      expect(() =>
        createRunWithDefaultChannels(db, {
          prompt: '   ',
          mode: 'repo',
          rootPath: '/repo',
          branchFactor: 3,
          maxDepth: 3,
          maxAgents: 20,
          maxConcurrent: 6,
        }),
      ).toThrow(StoreValidationError)

      expect(() =>
        createRunWithDefaultChannels(db, {
          prompt: 'ok',
          mode: 'repo',
          rootPath: '/repo',
          branchFactor: 0,
          maxDepth: 3,
          maxAgents: 20,
          maxConcurrent: 6,
        }),
      ).toThrow(StoreValidationError)

      expect(() =>
        createRunWithDefaultChannels(db, {
          prompt: 'ok',
          mode: 'repo',
          rootPath: '/repo',
          branchFactor: 3,
          maxDepth: -1,
          maxAgents: 20,
          maxConcurrent: 6,
        }),
      ).toThrow(StoreValidationError)

      const runA = createRunWithDefaultChannels(
        db,
        {
          id: 'run-a',
          prompt: 'Task A',
          mode: 'repo',
          rootPath: '/repo-a',
          branchFactor: 3,
          maxDepth: 2,
          maxAgents: 10,
          maxConcurrent: 4,
        },
        clock,
      ).run

      const runB = createRunWithDefaultChannels(
        db,
        {
          id: 'run-b',
          prompt: 'Task B',
          mode: 'non-repo',
          rootPath: '/dir-b',
          branchFactor: 2,
          maxDepth: 2,
          maxAgents: 8,
          maxConcurrent: 2,
        },
        clock,
      ).run

      const updatedA = updateRunStatus(db, runA.id, 'paused_human', clock)
      expect(updatedA.status).toBe('paused_human')
      expect(updatedA.updatedAt > runA.updatedAt).toBe(true)

      expect(listRuns(db).map((r) => r.id)).toEqual(['run-b', 'run-a'])
      expect(listRuns(db, { status: 'paused_human' }).map((r) => r.id)).toEqual(['run-a'])
      expect(() => updateRunStatus(db, 'unknown', 'failed')).toThrow(StoreNotFoundError)

      const agentA = createAgent(
        db,
        {
          id: 'agent-a',
          runId: runA.id,
          depth: 0,
          hypothesis: 'H1',
          angle: 'A1',
          profileName: 'agy-high',
          harness: 'agy',
          workspacePath: '/w/a',
        },
        clock,
      )
      const proposalA = createProposal(
        db,
        { id: 'prop-a', runId: runA.id, agentId: agentA.id, summary: 'Done' },
        clock,
      )

      const withWinner = setRunWinnerProposal(db, runA.id, proposalA.id, clock)
      expect(withWinner.winnerProposalId).toBe('prop-a')

      // Cross-run winner proposal must be rejected
      expect(() => setRunWinnerProposal(db, runB.id, proposalA.id, clock)).toThrow(
        StoreValidationError,
      )
      expect(() => setRunWinnerProposal(db, runA.id, 'missing-prop', clock)).toThrow(
        StoreNotFoundError,
      )
      expect(() => setRunWinnerProposal(db, 'missing-run', null, clock)).toThrow(StoreNotFoundError)

      const cleared = setRunWinnerProposal(db, runA.id, null, clock)
      expect(cleared.winnerProposalId).toBeNull()

      const reconfigured = updateRunConfig(
        db,
        runA.id,
        {
          branchFactor: 4,
          maxDepth: 5,
          maxAgents: 30,
          maxConcurrent: 8,
          verifyCmd: 'bun run bench',
          verifyMode: 'numeric',
          verifyDirection: 'min',
          targetScore: 10.5,
          config: { headless: true, targetScore: 10.5 },
        },
        clock,
      )
      expect(reconfigured.branchFactor).toBe(4)
      expect(reconfigured.maxDepth).toBe(5)
      expect(reconfigured.maxAgents).toBe(30)
      expect(reconfigured.maxConcurrent).toBe(8)
      expect(reconfigured.verifyCmd).toBe('bun run bench')
      expect(reconfigured.verifyMode).toBe('numeric')
      expect(reconfigured.verifyDirection).toBe('min')
      expect(reconfigured.targetScore).toBe(10.5)
      expect(reconfigured.config).toEqual({ headless: true, targetScore: 10.5 })
      expect(reconfigured.updatedAt > cleared.updatedAt).toBe(true)

      // Partial update preserves unspecified fields
      const partial = updateRunConfig(db, runA.id, { targetScore: 7.5 }, clock)
      expect(partial.targetScore).toBe(7.5)
      expect(partial.maxAgents).toBe(30)
      expect(partial.verifyCmd).toBe('bun run bench')

      expect(() => updateRunConfig(db, runA.id, { branchFactor: 0 })).toThrow(StoreValidationError)
      expect(() => updateRunConfig(db, runA.id, { maxDepth: -1 })).toThrow(StoreValidationError)
      expect(() => updateRunConfig(db, 'missing-run', { maxAgents: 5 })).toThrow(StoreNotFoundError)
    } finally {
      db.close()
    }
  })
})
