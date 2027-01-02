import { describe, expect, it } from 'vitest'
import { createAgent } from '@/store/agent-repo'
import { openDatabase } from '@/store/database'
import {
  appendEvent,
  collectComposedSourceBranches,
  createProposal,
  getBestVerifiedProposal,
  getProposal,
  listEvents,
  listProposalsByRun,
  recordProposalCriticVerdict,
  recordProposalHumanDecision,
  recordProposalVerifierResult,
} from '@/store/proposal-event-repo'
import { createRunWithDefaultChannels } from '@/store/run-repo'
import { StoreNotFoundError, StoreValidationError } from '@/store/types'

function setupStoreFixture() {
  const db = openDatabase(':memory:')
  let ms = 0
  const clock = () => new Date(Date.UTC(2026, 11, 30, 16, 0, 0, (ms += 10)))

  const { run } = createRunWithDefaultChannels(
    db,
    {
      id: 'run-prop',
      prompt: 'Minimize benchmark latency',
      mode: 'repo',
      rootPath: '/repo',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 4,
      verifyCmd: 'bun run bench',
      verifyMode: 'numeric',
      verifyDirection: 'min',
    },
    clock,
  )

  const worker = createAgent(
    db,
    {
      id: 'w1',
      runId: run.id,
      depth: 0,
      role: 'worker',
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy-high',
      harness: 'agy',
      workspacePath: '/wt/w1',
    },
    clock,
  )

  const critic = createAgent(
    db,
    {
      id: 'c1',
      runId: run.id,
      depth: 0,
      role: 'critic',
      hypothesis: 'Verify proposal',
      angle: 'Adversarial review',
      profileName: 'pi-default',
      harness: 'pi',
      workspacePath: '/wt/c1',
    },
    clock,
  )

  return { db, clock, run, worker, critic }
}

describe('proposal and event repository', () => {
  it('tracks proposal verification, best-of-sprawl scoring, critic verdicts, and human decisions', () => {
    const { db, clock, run, worker, critic } = setupStoreFixture()
    try {
      const p1 = createProposal(
        db,
        {
          id: 'p1',
          runId: run.id,
          agentId: worker.id,
          summary: 'Baseline optimization',
          artifacts: ['patch1.diff'],
        },
        clock,
      )
      const p2 = createProposal(
        db,
        {
          id: 'p2',
          runId: run.id,
          agentId: worker.id,
          summary: 'Failed build candidate',
          artifacts: [],
        },
        clock,
      )
      const p3 = createProposal(
        db,
        {
          id: 'p3',
          runId: run.id,
          agentId: worker.id,
          summary: 'Zero-copy parser',
          artifacts: ['patch3.diff', 'bench.json'],
        },
        clock,
      )

      expect(getProposal(db, 'p1')).toEqual(p1)
      expect(getBestVerifiedProposal(db, run.id, 'min')).toBeNull()

      recordProposalVerifierResult(db, p1.id, { exitCode: 0, score: 45.2, output: '45.2\n' }, clock)
      // Non-zero exit code must never win even with a numerically "better" score
      recordProposalVerifierResult(
        db,
        p2.id,
        { exitCode: 1, score: 1.0, output: 'failed test' },
        clock,
      )
      recordProposalVerifierResult(
        db,
        p3.id,
        { exitCode: 0, score: 18.7, output: '{"score": 18.7}' },
        clock,
      )

      expect(getBestVerifiedProposal(db, run.id, 'min')?.id).toBe('p3')
      expect(getBestVerifiedProposal(db, run.id, 'max')?.id).toBe('p1')

      const reviewed = recordProposalCriticVerdict(
        db,
        p3.id,
        {
          criticAgentId: critic.id,
          verdict: 'approved',
          feedback: 'Edge cases verified',
        },
        clock,
      )
      expect(reviewed.criticAgentId).toBe(critic.id)
      expect(reviewed.criticVerdict).toBe('approved')
      expect(reviewed.criticFeedback).toBe('Edge cases verified')

      const accepted = recordProposalHumanDecision(db, p3.id, 'accepted', clock)
      expect(accepted.humanDecision).toBe('accepted')

      expect(listProposalsByRun(db, run.id)).toHaveLength(3)
      expect(
        listProposalsByRun(db, run.id, {
          agentId: worker.id,
          criticVerdict: 'approved',
          humanDecision: 'accepted',
        }).map((p) => p.id),
      ).toEqual(['p3'])

      expect(() => recordProposalVerifierResult(db, 'missing', { exitCode: 0 }, clock)).toThrow(
        StoreNotFoundError,
      )
      expect(() =>
        recordProposalVerifierResult(
          db,
          p1.id,
          { exitCode: 0, score: Number.POSITIVE_INFINITY },
          clock,
        ),
      ).toThrow(StoreValidationError)
      expect(() =>
        recordProposalCriticVerdict(
          db,
          p1.id,
          { criticAgentId: 'missing', verdict: 'rejected' },
          clock,
        ),
      ).toThrow(StoreNotFoundError)
      expect(() => recordProposalHumanDecision(db, 'missing', 'rejected', clock)).toThrow(
        StoreNotFoundError,
      )
    } finally {
      db.close()
    }
  })

  it('appends and filters run/agent events with cursor pagination', () => {
    const { db, clock, run, worker } = setupStoreFixture()
    try {
      const e1 = appendEvent(
        db,
        { runId: run.id, kind: 'run_started', payload: { mode: 'repo' } },
        clock,
      )
      const e2 = appendEvent(
        db,
        {
          runId: run.id,
          agentId: worker.id,
          kind: 'agent_spawned',
          payload: { depth: 0 },
        },
        clock,
      )
      const e3 = appendEvent(
        db,
        {
          runId: run.id,
          agentId: worker.id,
          kind: 'score_improved',
          payload: { score: 18.7 },
        },
        clock,
      )

      expect(listEvents(db, run.id).map((e) => e.id)).toEqual([e1.id, e2.id, e3.id])
      expect(listEvents(db, run.id, { afterId: e1.id, limit: 1 }).map((e) => e.id)).toEqual([e2.id])
      expect(listEvents(db, run.id, { agentId: worker.id, kind: 'score_improved' })).toEqual([e3])

      expect(() => appendEvent(db, { runId: run.id, kind: '   ' })).toThrow(StoreValidationError)
      expect(() => appendEvent(db, { runId: run.id, agentId: 'missing', kind: 'x' })).toThrow(
        StoreNotFoundError,
      )
      expect(() => listEvents(db, run.id, { limit: -1 })).toThrow(StoreValidationError)

      appendEvent(
        db,
        {
          runId: run.id,
          agentId: worker.id,
          kind: 'branch_cherry_picked',
          payload: { sourceAgentId: 'a1', targetAgentId: 'a0', paths: ['a.ts'] },
        },
        clock,
      )
      appendEvent(
        db,
        {
          runId: run.id,
          agentId: worker.id,
          kind: 'branch_cherry_picked',
          payload: { sourceAgentId: 'a2', targetAgentId: 'a0', paths: ['b.ts'] },
        },
        clock,
      )
      appendEvent(
        db,
        {
          runId: run.id,
          agentId: worker.id,
          kind: 'branch_cherry_picked',
          payload: { sourceAgentId: 'a1', targetAgentId: 'a0', paths: ['c.ts'] },
        },
        clock,
      )
      appendEvent(
        db,
        {
          runId: run.id,
          agentId: worker.id,
          kind: 'branch_cherry_picked',
          payload: { sourceAgentId: 'a1.1', targetAgentId: 'a1', paths: ['d.ts'] },
        },
        clock,
      )

      const storeLike = {
        listEvents: (rId: string, opts?: Parameters<typeof listEvents>[2]) =>
          listEvents(db, rId, opts),
      }
      expect(collectComposedSourceBranches(storeLike, run.id, 'a0')).toEqual(['a1', 'a2'])
      expect(collectComposedSourceBranches(storeLike, run.id, 'a1')).toEqual(['a1.1'])
      expect(collectComposedSourceBranches(storeLike, run.id)).toEqual(['a1', 'a2', 'a1.1'])
    } finally {
      db.close()
    }
  })

  it('persists and validates optional sourceAgentId on proposals', () => {
    const { db, clock, run, worker } = setupStoreFixture()
    try {
      const child = createAgent(
        db,
        {
          id: 'a2',
          runId: run.id,
          parentId: worker.id,
          depth: 1,
          hypothesis: 'Child branch fix',
          angle: 'Direct patch',
          profileName: 'pi',
          harness: 'pi',
          status: 'completed',
          workspacePath: '/repo/.sprawl/runs/run-1/worktrees/a2',
        },
        clock,
      )
      const { run: otherRun } = createRunWithDefaultChannels(
        db,
        {
          id: 'run-foreign',
          prompt: 'Other run',
          mode: 'repo',
          rootPath: '/other',
          branchFactor: 2,
          maxDepth: 2,
          maxAgents: 6,
          maxConcurrent: 2,
        },
        clock,
      )
      const foreignAgent = createAgent(
        db,
        {
          id: 'foreign-a1',
          runId: otherRun.id,
          depth: 0,
          hypothesis: 'Other',
          angle: 'Other',
          profileName: 'pi',
          harness: 'pi',
          workspacePath: '/other/a1',
        },
        clock,
      )

      const defaultProp = createProposal(
        db,
        { id: 'prop-default', runId: run.id, agentId: worker.id, summary: 'Default proposal' },
        clock,
      )
      expect(defaultProp.sourceAgentId).toBeNull()

      const promotedProp = createProposal(
        db,
        {
          id: 'prop-source',
          runId: run.id,
          agentId: worker.id,
          sourceAgentId: child.id,
          summary: 'Promoted verified child',
        },
        clock,
      )
      expect(promotedProp.sourceAgentId).toBe('a2')
      expect(getProposal(db, promotedProp.id)?.sourceAgentId).toBe('a2')

      expect(() =>
        createProposal(
          db,
          { runId: run.id, agentId: worker.id, sourceAgentId: '   ', summary: 'Empty source' },
          clock,
        ),
      ).toThrow(StoreValidationError)
      expect(() =>
        createProposal(
          db,
          { runId: run.id, agentId: worker.id, sourceAgentId: 'missing', summary: 'Missing' },
          clock,
        ),
      ).toThrow(StoreNotFoundError)
      expect(() =>
        createProposal(
          db,
          {
            runId: run.id,
            agentId: worker.id,
            sourceAgentId: foreignAgent.id,
            summary: 'Foreign',
          },
          clock,
        ),
      ).toThrow(StoreValidationError)
    } finally {
      db.close()
    }
  })
})
