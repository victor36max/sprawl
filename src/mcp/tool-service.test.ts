import { describe, expect, it, vi } from 'vitest'
import { SprawlToolService } from '@/mcp/tool-service'
import { McpToolError, type HarnessPoolProfile } from '@/mcp/types'
import { SprawlStore } from '@/store/index'

const TEST_POOL: readonly HarnessPoolProfile[] = [
  { name: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
  { name: 'pi-default', harness: 'pi', model: null },
  { name: 'claude-code', harness: 'claude', model: 'claude-sonnet-4' },
]

function createFixture(
  options: { branchFactor?: number; maxDepth?: number; maxAgents?: number } = {},
) {
  let ms = 0
  const clock = () => new Date(Date.UTC(2026, 11, 30, 18, 0, 0, (ms += 10)))
  const store = SprawlStore.open(':memory:', { clock })
  const { run, channels } = store.createRun({
    id: 'run-svc',
    prompt: 'Crack hard systems optimization problem',
    mode: 'repo',
    rootPath: '/repo',
    baseCommit: 'abc1234',
    branchFactor: options.branchFactor ?? 2,
    maxDepth: options.maxDepth ?? 2,
    maxAgents: options.maxAgents ?? 8,
    maxConcurrent: 4,
    config: {
      defaultPool: ['agy-high', 'pi-default', 'claude-code'],
      profiles: {
        'agy-high': { harness: 'agy', model: 'gemini-3-pro' },
        'pi-default': { harness: 'pi' },
        'claude-code': { harness: 'claude', model: 'claude-sonnet-4' },
      },
    },
  })

  const a1 = store.createAgent({
    id: 'a1',
    runId: run.id,
    depth: 0,
    hypothesis: 'Root hypothesis alpha',
    angle: 'Lock-free ring buffer',
    profileName: 'agy-high',
    harness: 'agy',
    model: 'gemini-3-pro',
    status: 'running',
    workspacePath: '/repo/.sprawl/runs/run-svc/worktrees/a1',
    scopedChannelId: channels.rootScoped.id,
  })

  const a2 = store.createAgent({
    id: 'a2',
    runId: run.id,
    depth: 0,
    hypothesis: 'Root hypothesis beta',
    angle: 'Batch vectorized I/O',
    profileName: 'pi-default',
    harness: 'pi',
    status: 'sleeping',
    workspacePath: '/repo/.sprawl/runs/run-svc/worktrees/a2',
    scopedChannelId: channels.rootScoped.id,
  })

  return { store, run, channels, a1, a2 }
}

describe('SprawlToolService stateful lifecycle', () => {
  it('posts messages, advances sender watermark, isolates unread watermarks, and triggers wake callbacks', async () => {
    const { store, run, a1, a2 } = createFixture()
    const onMessagePosted = vi.fn()
    const service = new SprawlToolService({
      store,
      callbacks: { onMessagePosted },
    })

    try {
      // a1 posts to scoped (#root) -> sleeping sibling a2 is a wake candidate
      const scopedPost = await service.postMessage(
        { runId: run.id, agentId: a1.id },
        { channel: 'scoped', body: 'Found bottleneck in serializer', metadata: { step: 1 } },
      )
      expect(scopedPost.channel.kind).toBe('scoped')
      expect(scopedPost.wakeCandidateAgentIds).toEqual([a2.id])
      expect(onMessagePosted).toHaveBeenCalledTimes(1)

      // a1 posts to #dead-ends -> should not trigger automatic wakes
      const deadEndPost = await service.postMessage(
        { runId: run.id, agentId: a1.id },
        { channel: 'dead-ends', body: 'Bloom filter gave too many false positives' },
      )
      expect(deadEndPost.channel.kind).toBe('dead_ends')
      expect(deadEndPost.wakeCandidateAgentIds).toEqual([])

      // a1 reading unread sees nothing (its own messages are already read)
      const a1Unread = service.readMessages({ runId: run.id, agentId: a1.id })
      expect(a1Unread.messages).toHaveLength(0)

      // a2 reading unread sees both messages once, then watermark prevents redelivery
      const a2First = service.readMessages({ runId: run.id, agentId: a2.id })
      expect(a2First.messages.map((m) => m.body)).toEqual([
        'Found bottleneck in serializer',
        'Bloom filter gave too many false positives',
      ])
      expect(a2First.messages.map((m) => m.channelName)).toEqual(['#root', '#dead-ends'])

      const a2Second = service.readMessages({ runId: run.id, agentId: a2.id })
      expect(a2Second.messages).toHaveLength(0)

      // Reading with unread_only: false returns full history
      const a2History = service.readMessages(
        { runId: run.id, agentId: a2.id },
        { channel: 'scoped', unread_only: false },
      )
      expect(a2History.messages).toHaveLength(1)

      // Events table recorded both message_posted events
      const events = store.listEvents(run.id, { kind: 'message_posted' })
      expect(events).toHaveLength(2)
    } finally {
      store.close()
    }
  })

  it('spawns diverse children, isolates cohort channels, enforces subscription boundaries, and prunes descendants only', async () => {
    const { store, run, a1, a2 } = createFixture({ branchFactor: 2, maxDepth: 2, maxAgents: 6 })
    const onChildrenSpawned = vi.fn()
    const onBranchPruned = vi.fn()
    const terminateAgentSubtree = vi.fn()
    const createChildWorkspace = vi.fn(
      ({ childId }: { childId: string }) => `/custom/worktrees/${childId}`,
    )

    let seq = 0
    const service = new SprawlToolService({
      store,
      harnessPool: TEST_POOL,
      childIdFactory: (parent) => `${parent.id}-c${String((seq += 1))}`,
      callbacks: {
        onChildrenSpawned,
        onBranchPruned,
        terminateAgentSubtree,
        createChildWorkspace,
      },
    })

    try {
      // Spawn 2 diverse children under a1
      const spawned = await service.spawnChildren(
        { runId: run.id, agentId: a1.id },
        {
          children: [
            {
              hypothesis: 'Eliminate allocator contention using thread-local slab pools',
              angle: 'Per-worker memory arenas without mutex locks',
            },
            {
              hypothesis: 'Switch wire encoding to columnar binary framing',
              angle: 'Packed struct layout with varint length prefixes',
            },
          ],
        },
      )

      expect(spawned.parent.status).toBe('sleeping')
      expect(spawned.children).toHaveLength(2)
      expect(spawned.remainingAgentBudget).toBe(2)
      expect(spawned.children.map((c) => c.profileName)).toEqual(['pi-default', 'claude-code'])
      expect(spawned.children.map((c) => c.workspacePath)).toEqual([
        '/custom/worktrees/a1-c1',
        '/custom/worktrees/a1-c2',
      ])
      expect(onChildrenSpawned).toHaveBeenCalledTimes(1)

      const child1 = spawned.children[0]!
      const child2 = spawned.children[1]!

      // Parent a1 can message its children via logical channel "children"
      await service.postMessage(
        { runId: run.id, agentId: a1.id },
        { channel: 'children', body: 'Focus benchmarks on 64KB payloads' },
      )

      // Child1 receives parent's message in its scoped channel
      const c1Read = service.readMessages({ runId: run.id, agentId: child1.id })
      expect(c1Read.messages).toHaveLength(1)
      expect(c1Read.messages[0]?.body).toBe('Focus benchmarks on 64KB payloads')

      // Unrelated sibling a2 MUST NOT be able to read a1's private children channel by ID or name
      expect(() =>
        service.readMessages(
          { runId: run.id, agentId: a2.id },
          { channel: spawned.scopedChannel.id },
        ),
      ).toThrow(McpToolError)
      try {
        service.readMessages(
          { runId: run.id, agentId: a2.id },
          { channel: spawned.scopedChannel.name },
        )
        expect.unreachable('Expected CHANNEL_ACCESS_DENIED')
      } catch (error) {
        expect(error).toBeInstanceOf(McpToolError)
        if (error instanceof McpToolError) {
          expect(error.code).toBe('CHANNEL_ACCESS_DENIED')
        }
      }

      // Transition child1 to running and spawn 2 grandchildren (reaches maxAgents = 6)
      store.transitionAgentStatus(child1.id, 'running')
      const grandSpawn = await service.spawnChildren(
        { runId: run.id, agentId: child1.id },
        {
          children: [
            {
              hypothesis: 'Benchmark jemalloc decay intervals under steady traffic',
              angle: 'Kernel madvise dirty page tuning',
            },
            {
              hypothesis: 'Implement fixed-size ring slab for 4KB message frames',
              angle: 'Static preallocated contiguous backing buffer',
            },
          ],
        },
      )
      expect(grandSpawn.remainingAgentBudget).toBe(0)
      expect(grandSpawn.children[0]?.depth).toBe(2)

      // Ownership enforcement: a2 cannot prune a1's child, child2 cannot prune child1, a1 cannot prune itself
      await expect(
        service.pruneBranch(
          { runId: run.id, agentId: a2.id },
          { child_agent_id: child1.id, reason: 'Unauthorized prune attempt' },
        ),
      ).rejects.toMatchObject({ code: 'OWNERSHIP_VIOLATION' })

      await expect(
        service.pruneBranch(
          { runId: run.id, agentId: child2.id },
          { child_agent_id: child1.id, reason: 'Sibling prune attempt' },
        ),
      ).rejects.toMatchObject({ code: 'OWNERSHIP_VIOLATION' })

      await expect(
        service.pruneBranch(
          { runId: run.id, agentId: a1.id },
          { child_agent_id: a1.id, reason: 'Self prune attempt' },
        ),
      ).rejects.toMatchObject({ code: 'OWNERSHIP_VIOLATION' })

      // Authorized prune by a1 prunes child1 AND its 2 grandchildren, posts to #dead-ends, calls teardown
      const pruned = await service.pruneBranch(
        { runId: run.id, agentId: a1.id },
        { child_agent_id: child1.id, reason: 'Slab allocator regressed tail latency by 18%' },
      )
      expect(pruned.prunedAgents.map((a) => a.id)).toEqual([
        child1.id,
        grandSpawn.children[0]!.id,
        grandSpawn.children[1]!.id,
      ])
      expect(pruned.deadEndsMessage.body).toContain('Slab allocator regressed tail latency by 18%')
      expect(terminateAgentSubtree).toHaveBeenCalledWith(
        [child1.id, grandSpawn.children[0]!.id, grandSpawn.children[1]!.id],
        'Slab allocator regressed tail latency by 18%',
      )
      expect(onBranchPruned).toHaveBeenCalledTimes(1)

      // Pruned child can no longer post messages or propose solutions
      await expect(
        service.postMessage(
          { runId: run.id, agentId: child1.id },
          { channel: 'findings', body: 'Late message' },
        ),
      ).rejects.toMatchObject({ code: 'AGENT_NOT_ACTIVE' })

      await expect(
        service.proposeSolution(
          { runId: run.id, agentId: child1.id },
          { summary: 'Late proposal' },
        ),
      ).rejects.toMatchObject({ code: 'AGENT_NOT_ACTIVE' })
    } finally {
      store.close()
    }
  })

  it('records proposals and notifies orchestrator callbacks', async () => {
    const { store, run, a1 } = createFixture()
    const onSolutionProposed = vi.fn()
    const service = new SprawlToolService({
      store,
      callbacks: { onSolutionProposed },
    })

    try {
      const result = await service.proposeSolution(
        { runId: run.id, agentId: a1.id },
        {
          summary: 'Cut p99 latency from 42ms to 11ms with zero-copy ring buffer',
          artifacts: ['bench/results.json', 'docs/notes.md'],
        },
      )

      expect(result.proposal.agentId).toBe(a1.id)
      expect(result.proposal.artifacts).toEqual(['bench/results.json', 'docs/notes.md'])
      expect(store.getProposal(result.proposal.id)?.summary).toContain('42ms to 11ms')
      expect(onSolutionProposed).toHaveBeenCalledTimes(1)

      const events = store.listEvents(run.id, { kind: 'solution_proposed' })
      expect(events).toHaveLength(1)
      expect(events[0]?.payload['proposalId']).toBe(result.proposal.id)
    } finally {
      store.close()
    }
  })
})
