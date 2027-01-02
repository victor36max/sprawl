import { describe, expect, it } from 'vitest'
import {
  completeAgentSubtree,
  countActiveAgentsByRun,
  countAgentsByRun,
  createAgent,
  getAgent,
  getAgentAncestors,
  getAgentChildren,
  getAgentDescendants,
  isAgentDescendant,
  listAgentsByRun,
  pruneAgentSubtree,
  recordAgentUsage,
  resetOrphanedRunningAgents,
  touchAgentActivity,
  transitionAgentStatus,
  updateAgentScopedChannel,
  updateAgentSession,
} from '@/store/agent-repo'
import { createScopedChannelForParent } from '@/store/channel-message-repo'
import { openDatabase } from '@/store/database'
import { listEvents } from '@/store/proposal-event-repo'
import { createRunWithDefaultChannels } from '@/store/run-repo'
import {
  AGENT_STATUSES,
  InvalidAgentTransitionError,
  NON_TERMINAL_AGENT_STATUSES,
  StoreNotFoundError,
  StoreValidationError,
  TERMINAL_AGENT_STATUSES,
  type AgentStatus,
} from '@/store/types'

function setupRun() {
  const db = openDatabase(':memory:')
  let ms = 0
  const clock = () => new Date(Date.UTC(2026, 11, 30, 14, 0, 0, (ms += 5)))
  const created = createRunWithDefaultChannels(
    db,
    {
      id: 'run-tree',
      prompt: 'Solve hard optimization',
      mode: 'repo',
      rootPath: '/repo',
      branchFactor: 2,
      maxDepth: 3,
      maxAgents: 20,
      maxConcurrent: 4,
    },
    clock,
  )
  return { db, clock, ...created }
}

describe('agent repository: lifecycle, tree queries, pruning, and crash recovery', () => {
  it('enforces state machine transitions, CAS expectedStatus, session/usage updates, and filters', () => {
    const { db, clock, run, channels } = setupRun()
    try {
      const a1 = createAgent(
        db,
        {
          id: 'a1',
          runId: run.id,
          depth: 0,
          hypothesis: 'Vectorize inner loop',
          angle: 'SIMD',
          profileName: 'agy-high',
          harness: 'agy',
          model: 'gemini-pro',
          workspacePath: '/wt/a1',
          scopedChannelId: channels.rootScoped.id,
        },
        clock,
      )

      expect(a1.status).toBe('queued')
      expect(a1.turnCount).toBe(0)

      // queued -> sleeping is invalid
      expect(() => transitionAgentStatus(db, 'a1', 'sleeping', {}, clock)).toThrow(
        InvalidAgentTransitionError,
      )

      // queued -> running with CAS check
      const running = transitionAgentStatus(
        db,
        'a1',
        'running',
        { expectedStatus: 'queued', cliSessionId: 'sess-1' },
        clock,
      )
      expect(running.status).toBe('running')
      expect(running.cliSessionId).toBe('sess-1')

      // CAS mismatch fails cleanly
      expect(() =>
        transitionAgentStatus(db, 'a1', 'sleeping', { expectedStatus: 'queued' }, clock),
      ).toThrow(InvalidAgentTransitionError)

      const used = recordAgentUsage(
        db,
        'a1',
        { turns: 2, tokensIn: 1500, tokensOut: 400, costUsd: 0.042 },
        clock,
      )
      expect(used.turnCount).toBe(2)
      expect(used.tokensIn).toBe(1500)
      expect(used.tokensOut).toBe(400)
      expect(used.costUsd).toBeCloseTo(0.042, 6)

      const usedAgain = recordAgentUsage(db, 'a1', { turns: 1, tokensIn: 200 }, clock)
      expect(usedAgain.turnCount).toBe(3)
      expect(usedAgain.tokensIn).toBe(1700)

      expect(() => recordAgentUsage(db, 'a1', { turns: -1 }, clock)).toThrow(StoreValidationError)

      const updatedSession = updateAgentSession(db, 'a1', 'sess-2', clock)
      expect(updatedSession.cliSessionId).toBe('sess-2')

      const touched = touchAgentActivity(db, 'a1', clock)
      expect(touched.lastActivityAt > updatedSession.lastActivityAt).toBe(true)

      // running -> sleeping -> queued -> running -> completed
      transitionAgentStatus(db, 'a1', 'sleeping', {}, clock)
      transitionAgentStatus(db, 'a1', 'queued', {}, clock)
      transitionAgentStatus(db, 'a1', 'running', {}, clock)
      const completed = transitionAgentStatus(db, 'a1', 'completed', {}, clock)
      expect(completed.status).toBe('completed')

      // Terminal state rejects normal transitions unless forced
      expect(() => transitionAgentStatus(db, 'a1', 'running', {}, clock)).toThrow(
        InvalidAgentTransitionError,
      )
      expect(transitionAgentStatus(db, 'a1', 'cancelled', { force: true }, clock).status).toBe(
        'cancelled',
      )

      expect(countAgentsByRun(db, run.id)).toBe(1)
      expect(countAgentsByRun(db, run.id, { status: ['cancelled', 'completed'] })).toBe(1)
      expect(countAgentsByRun(db, run.id, { status: [] })).toBe(0)
      expect(
        listAgentsByRun(db, run.id, { role: 'worker', parentId: null, depth: 0 }),
      ).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('supports multi-level ancestor/descendant queries and authorized subtree pruning', () => {
    const { db, clock, run, channels } = setupRun()
    try {
      const root1 = createAgent(
        db,
        {
          id: 'r1',
          runId: run.id,
          depth: 0,
          hypothesis: 'Root 1',
          angle: 'Cache',
          profileName: 'agy-high',
          harness: 'agy',
          workspacePath: '/wt/r1',
          scopedChannelId: channels.rootScoped.id,
        },
        clock,
      )
      const root2 = createAgent(
        db,
        {
          id: 'r2',
          runId: run.id,
          depth: 0,
          hypothesis: 'Root 2',
          angle: 'Index',
          profileName: 'pi-default',
          harness: 'pi',
          workspacePath: '/wt/r2',
          scopedChannelId: channels.rootScoped.id,
        },
        clock,
      )

      const cohortR1 = createScopedChannelForParent(db, run.id, root1.id, undefined, clock)
      const c1 = createAgent(
        db,
        {
          id: 'r1.1',
          runId: run.id,
          parentId: root1.id,
          depth: 1,
          hypothesis: 'Child 1',
          angle: 'LRU',
          profileName: 'pi-default',
          harness: 'pi',
          workspacePath: '/wt/r1.1',
          scopedChannelId: cohortR1.id,
        },
        clock,
      )
      const c2 = createAgent(
        db,
        {
          id: 'r1.2',
          runId: run.id,
          parentId: root1.id,
          depth: 1,
          hypothesis: 'Child 2',
          angle: 'LFU',
          profileName: 'agy-high',
          harness: 'agy',
          workspacePath: '/wt/r1.2',
          scopedChannelId: cohortR1.id,
        },
        clock,
      )

      const cohortC1 = createScopedChannelForParent(db, run.id, c1.id, undefined, clock)
      const gc1 = createAgent(
        db,
        {
          id: 'r1.1.1',
          runId: run.id,
          parentId: c1.id,
          depth: 2,
          hypothesis: 'Grandchild 1',
          angle: 'Sharded LRU',
          profileName: 'agy-high',
          harness: 'agy',
          workspacePath: '/wt/r1.1.1',
          scopedChannelId: cohortC1.id,
        },
        clock,
      )
      const gc2 = createAgent(
        db,
        {
          id: 'r1.1.2',
          runId: run.id,
          parentId: c1.id,
          depth: 2,
          hypothesis: 'Grandchild 2',
          angle: 'Clock-Pro',
          profileName: 'pi-default',
          harness: 'pi',
          workspacePath: '/wt/r1.1.2',
          scopedChannelId: cohortC1.id,
        },
        clock,
      )

      // Depth validation rejects mismatch with parent depth + 1
      expect(() =>
        createAgent(db, {
          id: 'bad-depth',
          runId: run.id,
          parentId: root1.id,
          depth: 2,
          hypothesis: 'Wrong depth',
          angle: 'X',
          profileName: 'p',
          harness: 'agy',
          workspacePath: '/wt/bad',
        }),
      ).toThrow(StoreValidationError)

      expect(getAgentChildren(db, root1.id).map((a) => a.id)).toEqual(['r1.1', 'r1.2'])
      expect(getAgentAncestors(db, gc1.id).map((a) => a.id)).toEqual(['r1.1', 'r1'])
      expect(getAgentAncestors(db, root1.id)).toEqual([])
      expect(getAgentDescendants(db, root1.id).map((a) => a.id)).toEqual([
        'r1.1',
        'r1.2',
        'r1.1.1',
        'r1.1.2',
      ])
      expect(getAgentDescendants(db, root2.id)).toEqual([])

      expect(isAgentDescendant(db, root1.id, gc1.id)).toBe(true)
      expect(isAgentDescendant(db, c1.id, gc1.id)).toBe(true)
      expect(isAgentDescendant(db, root2.id, gc1.id)).toBe(false)
      expect(isAgentDescendant(db, root1.id, root1.id)).toBe(false)

      // Mark gc2 as already failed (terminal) and c1/gc1 running
      transitionAgentStatus(db, c1.id, 'running', {}, clock)
      transitionAgentStatus(db, gc1.id, 'running', {}, clock)
      transitionAgentStatus(db, gc2.id, 'running', {}, clock)
      transitionAgentStatus(db, gc2.id, 'failed', {}, clock)

      // Sibling root2 cannot prune root1's child
      expect(() => pruneAgentSubtree(db, root2.id, c1.id, clock)).toThrow(StoreValidationError)

      // root1 prunes c1: c1 and gc1 become pruned, already-failed gc2 stays failed, c2 untouched
      const pruned = pruneAgentSubtree(db, root1.id, c1.id, clock)
      expect(pruned.map((a) => a.id)).toEqual(['r1.1', 'r1.1.1'])
      expect(getAgent(db, c1.id)?.status).toBe('pruned')
      expect(getAgent(db, gc1.id)?.status).toBe('pruned')
      expect(getAgent(db, gc2.id)?.status).toBe('failed')
      expect(getAgent(db, c2.id)?.status).toBe('queued')

      // Re-pruning an already-pruned subtree is a no-op
      expect(pruneAgentSubtree(db, root1.id, c1.id, clock)).toEqual([])

      // Updating scoped channel validates channel ownership
      expect(updateAgentScopedChannel(db, root2.id, cohortR1.id, clock).scopedChannelId).toBe(
        cohortR1.id,
      )
      expect(() => updateAgentScopedChannel(db, root2.id, 'no-such-channel', clock)).toThrow(
        StoreNotFoundError,
      )
    } finally {
      db.close()
    }
  })

  it('recovers orphaned running agents on sprawl resume idempotently without disturbing other statuses', () => {
    const { db, clock, run, channels } = setupRun()
    try {
      const make = (id: string) =>
        createAgent(
          db,
          {
            id,
            runId: run.id,
            depth: 0,
            hypothesis: `H-${id}`,
            angle: `A-${id}`,
            profileName: 'agy-high',
            harness: 'agy',
            workspacePath: `/wt/${id}`,
            scopedChannelId: channels.rootScoped.id,
          },
          clock,
        )

      make('a-running-1')
      make('a-running-2')
      make('a-live-running')
      make('a-sleeping')
      make('a-completed')
      make('a-queued')

      transitionAgentStatus(db, 'a-running-1', 'running', { cliSessionId: 's1' }, clock)
      transitionAgentStatus(db, 'a-running-2', 'running', { cliSessionId: 's2' }, clock)
      transitionAgentStatus(db, 'a-live-running', 'running', { cliSessionId: 's3' }, clock)
      transitionAgentStatus(db, 'a-sleeping', 'running', {}, clock)
      transitionAgentStatus(db, 'a-sleeping', 'sleeping', {}, clock)
      transitionAgentStatus(db, 'a-completed', 'running', {}, clock)
      transitionAgentStatus(db, 'a-completed', 'completed', {}, clock)

      const firstRecovery = resetOrphanedRunningAgents(
        db,
        run.id,
        { excludeAgentIds: ['a-live-running'] },
        clock,
      )

      expect(firstRecovery.resetAgentIds).toEqual(['a-running-1', 'a-running-2'])
      expect(getAgent(db, 'a-running-1')?.status).toBe('queued')
      expect(getAgent(db, 'a-running-1')?.cliSessionId).toBe('s1')
      expect(getAgent(db, 'a-running-2')?.status).toBe('queued')
      expect(getAgent(db, 'a-live-running')?.status).toBe('running')
      expect(getAgent(db, 'a-sleeping')?.status).toBe('sleeping')
      expect(getAgent(db, 'a-completed')?.status).toBe('completed')
      expect(getAgent(db, 'a-queued')?.status).toBe('queued')

      const events = listEvents(db, run.id, { kind: 'orphaned_agents_reset' })
      expect(events).toHaveLength(1)
      expect(events[0]?.payload).toEqual({
        agentIds: ['a-running-1', 'a-running-2'],
        count: 2,
      })

      // Idempotent second call excluding the live agent changes nothing and adds no event
      const secondRecovery = resetOrphanedRunningAgents(
        db,
        run.id,
        { excludeAgentIds: ['a-live-running'] },
        clock,
      )
      expect(secondRecovery.resetAgentIds).toEqual([])
      expect(listEvents(db, run.id, { kind: 'orphaned_agents_reset' })).toHaveLength(1)

      expect(() => resetOrphanedRunningAgents(db, 'missing-run')).toThrow(StoreNotFoundError)
    } finally {
      db.close()
    }
  })

  it('completes a branch subtree cleanly while preserving already-terminal descendants and idempotency', () => {
    const { db, clock, run, channels } = setupRun()
    try {
      const a0 = createAgent(
        db,
        {
          id: 'a0',
          runId: run.id,
          depth: 0,
          hypothesis: 'Lead',
          angle: 'Coord',
          profileName: 'agy',
          harness: 'agy',
          status: 'running',
          workspacePath: '/wt/a0',
          scopedChannelId: channels.rootScoped.id,
        },
        clock,
      )
      const a1 = createAgent(
        db,
        {
          id: 'a1',
          runId: run.id,
          parentId: a0.id,
          depth: 1,
          hypothesis: 'Track 1',
          angle: 'Angle 1',
          profileName: 'pi',
          harness: 'pi',
          status: 'sleeping',
          workspacePath: '/wt/a1',
          scopedChannelId: channels.rootScoped.id,
        },
        clock,
      )
      const a1Child = createAgent(
        db,
        {
          id: 'a1.1',
          runId: run.id,
          parentId: a1.id,
          depth: 2,
          hypothesis: 'Subtrack 1.1',
          angle: 'Angle 1.1',
          profileName: 'pi',
          harness: 'pi',
          status: 'queued',
          workspacePath: '/wt/a1.1',
          scopedChannelId: channels.rootScoped.id,
        },
        clock,
      )
      const a1Pruned = createAgent(
        db,
        {
          id: 'a1.2',
          runId: run.id,
          parentId: a1.id,
          depth: 2,
          hypothesis: 'Pruned subtrack 1.2',
          angle: 'Angle 1.2',
          profileName: 'pi',
          harness: 'pi',
          status: 'pruned',
          workspacePath: '/wt/a1.2',
          scopedChannelId: channels.rootScoped.id,
        },
        clock,
      )

      const completed = completeAgentSubtree(db, a1.id, clock)
      expect(completed.map((a) => a.id)).toEqual([a1.id, a1Child.id])
      expect(getAgent(db, a1.id)?.status).toBe('completed')
      expect(getAgent(db, a1Child.id)?.status).toBe('completed')
      expect(getAgent(db, a1Pruned.id)?.status).toBe('pruned')
      expect(getAgent(db, a0.id)?.status).toBe('running')

      // Idempotent second call returns empty array
      expect(completeAgentSubtree(db, a1.id, clock)).toEqual([])
      expect(() => completeAgentSubtree(db, 'missing-agent', clock)).toThrow(StoreNotFoundError)
    } finally {
      db.close()
    }
  })

  it('persists nullable specialization and turnBudget on agents, filters by specialization, and validates turnBudget', () => {
    const { db, clock, run, channels } = setupRun()
    try {
      const lead = createAgent(
        db,
        {
          id: 'a0',
          runId: run.id,
          depth: 0,
          hypothesis: 'Lead coordinator',
          angle: 'Lead',
          profileName: 'agy',
          harness: 'agy',
          workspacePath: '/wt/a0',
          scopedChannelId: channels.rootScoped.id,
        },
        clock,
      )
      expect(lead.role).toBe('worker')
      expect(lead.specialization).toBeNull()
      expect(lead.turnBudget).toBeNull()

      const falsifier = createAgent(
        db,
        {
          id: 'a1',
          runId: run.id,
          parentId: lead.id,
          depth: 1,
          specialization: 'falsifier',
          turnBudget: 3,
          hypothesis: 'Write failing repro test for auth race',
          angle: 'Adversarial repro harness',
          profileName: 'claude',
          harness: 'claude',
          workspacePath: '/wt/a1',
          scopedChannelId: channels.rootScoped.id,
        },
        clock,
      )
      const synthesizer = createAgent(
        db,
        {
          id: 'a2',
          runId: run.id,
          parentId: lead.id,
          depth: 1,
          specialization: 'synthesizer',
          turnBudget: 5,
          hypothesis: 'Compose verified patches',
          angle: 'Cross-branch integration',
          profileName: 'pi',
          harness: 'pi',
          workspacePath: '/wt/a2',
          scopedChannelId: channels.rootScoped.id,
        },
        clock,
      )
      const explorer = createAgent(
        db,
        {
          id: 'a3',
          runId: run.id,
          parentId: lead.id,
          depth: 1,
          specialization: 'explorer',
          hypothesis: 'Investigate alternative index layout',
          angle: 'Storage structure',
          profileName: 'codex',
          harness: 'codex',
          workspacePath: '/wt/a3',
          scopedChannelId: channels.rootScoped.id,
        },
        clock,
      )

      expect(getAgent(db, falsifier.id)).toMatchObject({
        role: 'worker',
        specialization: 'falsifier',
        turnBudget: 3,
      })
      expect(getAgent(db, synthesizer.id)).toMatchObject({
        role: 'worker',
        specialization: 'synthesizer',
        turnBudget: 5,
      })
      expect(getAgent(db, explorer.id)).toMatchObject({
        role: 'worker',
        specialization: 'explorer',
        turnBudget: null,
      })

      expect(listAgentsByRun(db, run.id, { specialization: 'falsifier' }).map((a) => a.id)).toEqual(
        ['a1'],
      )
      expect(
        listAgentsByRun(db, run.id, { specialization: 'synthesizer' }).map((a) => a.id),
      ).toEqual(['a2'])

      for (const badBudget of [0, -1, 2.5, Number.NaN]) {
        expect(() =>
          createAgent(
            db,
            {
              id: `bad-budget-${String(badBudget)}`,
              runId: run.id,
              parentId: lead.id,
              depth: 1,
              turnBudget: badBudget,
              hypothesis: 'Bad budget',
              angle: 'Validation',
              profileName: 'pi',
              harness: 'pi',
              workspacePath: '/wt/bad',
            },
            clock,
          ),
        ).toThrow(StoreValidationError)
      }
    } finally {
      db.close()
    }
  })

  it('counts only live non-terminal agents via countActiveAgentsByRun while preserving all historical agent records', () => {
    const nonTerminalSet = new Set<AgentStatus>(NON_TERMINAL_AGENT_STATUSES)
    for (const status of AGENT_STATUSES) {
      expect(nonTerminalSet.has(status) !== TERMINAL_AGENT_STATUSES.has(status)).toBe(true)
    }

    const { db, clock, run, channels } = setupRun()
    try {
      const specs: Array<{ id: string; status: (typeof AGENT_STATUSES)[number] }> = [
        { id: 'a0', status: 'running' },
        { id: 'a1', status: 'queued' },
        { id: 'a2', status: 'sleeping' },
        { id: 'a3', status: 'completed' },
        { id: 'a4', status: 'pruned' },
        { id: 'a5', status: 'failed' },
        { id: 'a6', status: 'cancelled' },
      ]

      for (const spec of specs) {
        createAgent(
          db,
          {
            id: spec.id,
            runId: run.id,
            depth: 0,
            hypothesis: `Hypothesis for ${spec.id}`,
            angle: `Angle for ${spec.id}`,
            profileName: 'pi',
            harness: 'pi',
            status: spec.status,
            workspacePath: `/wt/${spec.id}`,
            scopedChannelId: channels.rootScoped.id,
          },
          clock,
        )
      }

      expect(countAgentsByRun(db, run.id)).toBe(7)
      expect(countActiveAgentsByRun(db, run.id)).toBe(3)

      transitionAgentStatus(db, 'a1', 'completed', { force: true }, clock)
      expect(countActiveAgentsByRun(db, run.id)).toBe(2)
      expect(countAgentsByRun(db, run.id)).toBe(7)
      expect(getAgent(db, 'a1')?.status).toBe('completed')

      transitionAgentStatus(db, 'a2', 'pruned', { force: true }, clock)
      expect(countActiveAgentsByRun(db, run.id)).toBe(1)
      expect(countAgentsByRun(db, run.id)).toBe(7)
    } finally {
      db.close()
    }
  })
})
