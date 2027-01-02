import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SprawlToolService } from '@/mcp/tool-service'
import { McpToolError, type HarnessPoolProfile } from '@/mcp/types'
import { createRunDirectory, SprawlStore } from '@/store/index'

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
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })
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

      expect(spawned.parent.status).toBe('running')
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
      expect(pruned.alreadyPruned).toBe(false)
      expect(pruned.deadEndsMessage?.body).toContain('Slab allocator regressed tail latency by 18%')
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

  it('derives default child workspace paths from dirname(store.dbPath) when store.runDir is null', async () => {
    const tempBase = mkdtempSync(join(tmpdir(), 'sprawl-ws-path-'))
    tempDirs.push(tempBase)
    const externalProjectRoot = join(tempBase, 'unrelated-project-dir')
    const customRunsBase = join(tempBase, 'custom-runs-base')

    for (const mode of ['non-repo', 'repo'] as const) {
      const runId = `run-path-${mode}`
      const runDir = createRunDirectory(runId, { baseDir: customRunsBase })
      const setupStore = SprawlStore.openForRunDir(runDir)
      try {
        const { run, channels } = setupStore.createRun({
          id: runId,
          prompt: `Verify default child path in ${mode} mode`,
          mode,
          rootPath: externalProjectRoot,
          ...(mode === 'repo' ? { baseCommit: 'abc1234' } : {}),
          branchFactor: 2,
          maxDepth: 2,
          maxAgents: 4,
          maxConcurrent: 2,
        })
        setupStore.createAgent({
          id: 'a1',
          runId: run.id,
          depth: 0,
          hypothesis: 'Root hypothesis',
          angle: 'Baseline architecture',
          profileName: 'pi-default',
          harness: 'pi',
          status: 'running',
          workspacePath: mode === 'repo' ? runDir.worktreePath('a1') : runDir.sandboxPath('a1'),
          scopedChannelId: channels.rootScoped.id,
        })
      } finally {
        setupStore.close()
      }

      // Open via SprawlStore.open(stateDbPath) like sprawl-ctl (store.runDir === null)
      const directStore = SprawlStore.open(runDir.stateDbPath)
      try {
        expect(directStore.runDir).toBeNull()
        const service = new SprawlToolService({ store: directStore })
        const spawned = await service.spawnChildren(
          { runId, agentId: 'a1' },
          {
            children: [
              {
                hypothesis: 'Build vectorized column scanner for parquet pages',
                angle: 'SIMD dictionary decoding',
              },
              {
                hypothesis: 'Implement adaptive prefetch queue for disk blocks',
                angle: 'Async io_uring ring submission',
              },
            ],
          },
        )

        for (const child of spawned.children) {
          const expected =
            mode === 'repo' ? runDir.worktreePath(child.id) : runDir.sandboxPath(child.id)
          expect(child.workspacePath).toBe(expected)
          expect(child.workspacePath).not.toContain(externalProjectRoot)
        }
      } finally {
        directStore.close()
      }
    }
  })

  it('handles prune_branch idempotently on already-pruned targets and rejects completed/failed descendants', async () => {
    const { store, run, a1 } = createFixture({ branchFactor: 2, maxDepth: 2, maxAgents: 6 })
    const terminateAgentSubtree = vi.fn()
    const onBranchPruned = vi.fn()
    let seq = 0
    const service = new SprawlToolService({
      store,
      harnessPool: TEST_POOL,
      childIdFactory: (parent) => `${parent.id}-c${String((seq += 1))}`,
      callbacks: { terminateAgentSubtree, onBranchPruned },
    })

    try {
      const spawned = await service.spawnChildren(
        { runId: run.id, agentId: a1.id },
        {
          children: [
            {
              hypothesis: 'Evaluate lock-free skip list for ordered index',
              angle: 'Compare-and-swap tower pointers',
            },
            {
              hypothesis: 'Evaluate adaptive radix tree for string keys',
              angle: 'SIMD node256 prefix compression',
            },
          ],
        },
      )

      const child1 = spawned.children[0]!
      const child2 = spawned.children[1]!

      // First prune succeeds and logs once
      const firstPrune = await service.pruneBranch(
        { runId: run.id, agentId: a1.id },
        { child_agent_id: child1.id, reason: 'Memory footprint exceeded target' },
      )
      expect(firstPrune.alreadyPruned).toBe(false)
      expect(firstPrune.prunedAgents.map((a) => a.id)).toEqual([child1.id])
      expect(firstPrune.deadEndsMessage).not.toBeNull()
      expect(terminateAgentSubtree).toHaveBeenCalledTimes(1)
      expect(onBranchPruned).toHaveBeenCalledTimes(1)

      // Repeat prune on already-pruned child is idempotent: no duplicate #dead-ends post, event, or callbacks
      const repeatPrune = await service.pruneBranch(
        { runId: run.id, agentId: a1.id },
        { child_agent_id: child1.id, reason: 'Retry prune after timeout' },
      )
      expect(repeatPrune).toEqual({
        targetAgentId: child1.id,
        prunedAgents: [],
        deadEndsMessage: null,
        alreadyPruned: true,
        reason: 'Retry prune after timeout',
      })
      expect(terminateAgentSubtree).toHaveBeenCalledTimes(1)
      expect(onBranchPruned).toHaveBeenCalledTimes(1)

      const deadEndsChannel = store.getChannelByName(run.id, '#dead-ends')!
      const deadEndsBeforeCompleted = store.readMessages({
        agentId: a1.id,
        channelId: deadEndsChannel.id,
        unreadOnly: false,
      }).messages
      expect(deadEndsBeforeCompleted).toHaveLength(1)
      expect(store.listEvents(run.id, { kind: 'branch_pruned' })).toHaveLength(1)

      // Transition child2 to running -> completed; pruning a completed branch rejects with AGENT_NOT_ACTIVE
      store.transitionAgentStatus(child2.id, 'running')
      store.transitionAgentStatus(child2.id, 'completed')

      await expect(
        service.pruneBranch(
          { runId: run.id, agentId: a1.id },
          { child_agent_id: child2.id, reason: 'Too late to prune' },
        ),
      ).rejects.toMatchObject({
        code: 'AGENT_NOT_ACTIVE',
        details: { targetAgentId: child2.id, status: 'completed' },
      })

      // Verify zero side effects from rejected prune
      const deadEndsAfter = store.readMessages({
        agentId: a1.id,
        channelId: deadEndsChannel.id,
        unreadOnly: false,
      }).messages
      expect(deadEndsAfter).toHaveLength(1)
      expect(store.listEvents(run.id, { kind: 'branch_pruned' })).toHaveLength(1)
      expect(terminateAgentSubtree).toHaveBeenCalledTimes(1)
      expect(onBranchPruned).toHaveBeenCalledTimes(1)
    } finally {
      store.close()
    }
  })

  it('enforces max_agents atomically on concurrent spawn_children races and rolls back loser workspaces', async () => {
    const { store, run, a1, a2 } = createFixture({ branchFactor: 2, maxDepth: 2, maxAgents: 4 })
    store.transitionAgentStatus(a2.id, 'running')

    let waitingAtBarrier = 0
    let releaseBarrier!: () => void
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve
    })

    const cleanedWorkspaces: string[] = []
    const onChildrenSpawned = vi.fn()

    let seq = 0
    const service = new SprawlToolService({
      store,
      harnessPool: TEST_POOL,
      childIdFactory: (parent) => `${parent.id}-race-${String((seq += 1))}`,
      callbacks: {
        async createChildWorkspace({ childId, index }) {
          if (index === 0) {
            waitingAtBarrier += 1
            if (waitingAtBarrier === 2) {
              releaseBarrier()
            }
            await barrier
          }
          return `/race-ws/${childId}`
        },
        cleanupChildWorkspace({ workspacePath }) {
          cleanedWorkspaces.push(workspacePath)
        },
        onChildrenSpawned,
      },
    })

    try {
      const [res1, res2] = await Promise.allSettled([
        service.spawnChildren(
          { runId: run.id, agentId: a1.id },
          {
            children: [
              {
                hypothesis: 'Apply roaring bitmap compression to inverted index postings',
                angle: 'Bitwise SIMD intersection loops',
              },
              {
                hypothesis: 'Partition query shards by tenant hash prefix',
                angle: 'Consistent ring routing table',
              },
            ],
          },
        ),
        service.spawnChildren(
          { runId: run.id, agentId: a2.id },
          {
            children: [
              {
                hypothesis: 'Introduce write-ahead log group commit batching',
                angle: 'Fsync coalescing ring buffer',
              },
              {
                hypothesis: 'Move bloom filter checks into shared read cache',
                angle: 'Cache-line aligned block filters',
              },
            ],
          },
        ),
      ])

      const fulfilled = [res1, res2].filter((r) => r.status === 'fulfilled')
      const rejected = [res1, res2].filter((r) => r.status === 'rejected')

      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect(rejected[0]?.reason).toBeInstanceOf(McpToolError)
      expect(rejected[0]?.reason).toMatchObject({
        code: 'MAX_AGENTS_EXCEEDED',
        details: { remainingBudget: 0 },
      })

      // Total agents strictly respected max_agents=4; loser's 2 pre-allocated workspaces rolled back
      expect(store.countAgents(run.id)).toBe(4)
      expect(cleanedWorkspaces).toHaveLength(2)
      expect(onChildrenSpawned).toHaveBeenCalledTimes(1)

      const a1Fresh = store.getAgent(a1.id)!
      const a2Fresh = store.getAgent(a2.id)!
      expect([a1Fresh.status, a2Fresh.status].toSorted()).toEqual(['running', 'running'])
      expect(
        [store.getAgentChildren(a1.id).length, store.getAgentChildren(a2.id).length].toSorted(
          (a, b) => a - b,
        ),
      ).toEqual([0, 2])
    } finally {
      store.close()
    }
  })

  it('rolls back already-created workspaces and commits zero rows on mid-loop createChildWorkspace failure', async () => {
    const { store, run, a1 } = createFixture({ branchFactor: 3, maxDepth: 2, maxAgents: 8 })
    const cleaned: Array<{ childId: string; workspacePath: string }> = []
    const onChildrenSpawned = vi.fn()
    let seq = 0

    const service = new SprawlToolService({
      store,
      harnessPool: TEST_POOL,
      childIdFactory: (parent) => `${parent.id}-fail-${String((seq += 1))}`,
      callbacks: {
        createChildWorkspace({ childId, index }) {
          if (index === 2) {
            throw new Error('git worktree add failed: disk full')
          }
          return `/tmp-ws/${childId}`
        },
        cleanupChildWorkspace({ childId, workspacePath }) {
          cleaned.push({ childId, workspacePath })
          if (cleaned.length === 1) {
            throw new Error('transient unlink warning')
          }
        },
        onChildrenSpawned,
      },
    })

    try {
      await expect(
        service.spawnChildren(
          { runId: run.id, agentId: a1.id },
          {
            children: [
              {
                hypothesis: 'Build zero-allocation HTTP header scanner',
                angle: 'Flat byte slice cursor state machine',
              },
              {
                hypothesis: 'Add connection-level HPACK dynamic table pooling',
                angle: 'Bounded LRU header atom interner',
              },
              {
                hypothesis: 'Offload TLS record encryption onto worker pool',
                angle: 'Vectored scatter-gather crypto buffers',
              },
            ],
          },
        ),
      ).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'git worktree add failed: disk full',
      })

      // Both previously created workspaces (index 1, then index 0) were cleaned in reverse order despite cleanup warning
      expect(cleaned).toEqual([
        { childId: 'a1-fail-2', workspacePath: '/tmp-ws/a1-fail-2' },
        { childId: 'a1-fail-1', workspacePath: '/tmp-ws/a1-fail-1' },
      ])
      expect(store.getAgentChildren(a1.id)).toHaveLength(0)
      expect(store.getAgent(a1.id)?.status).toBe('running')
      expect(store.listEvents(run.id, { kind: 'children_spawned' })).toHaveLength(0)
      expect(onChildrenSpawned).not.toHaveBeenCalled()
    } finally {
      store.close()
    }
  })

  it('validates terminal agent status inside BEGIN IMMEDIATE for postMessage, pruneBranch, and proposeSolution', async () => {
    const { store, run, a1 } = createFixture({ branchFactor: 2, maxDepth: 2, maxAgents: 6 })
    const onMessagePosted = vi.fn()
    const onBranchPruned = vi.fn()
    const onSolutionProposed = vi.fn()
    const terminateAgentSubtree = vi.fn()
    let seq = 0

    const service = new SprawlToolService({
      store,
      harnessPool: TEST_POOL,
      childIdFactory: (parent) => `${parent.id}-tx-${String((seq += 1))}`,
      callbacks: {
        onMessagePosted,
        onBranchPruned,
        onSolutionProposed,
        terminateAgentSubtree,
      },
    })

    try {
      const spawned = await service.spawnChildren(
        { runId: run.id, agentId: a1.id },
        {
          children: [
            {
              hypothesis: 'Evaluate ring-buffered lock-free queue',
              angle: 'Single-producer single-consumer cache line padding',
            },
            {
              hypothesis: 'Evaluate epoll edge-triggered batch poller',
              angle: 'Amortized syscall event draining',
            },
          ],
        },
      )
      const child1 = spawned.children[0]!
      const child2 = spawned.children[1]!
      store.transitionAgentStatus(child1.id, 'running')
      store.transitionAgentStatus(child2.id, 'running')

      // Simulate a concurrent cross-process WAL writer cancelling/pruning the calling agent
      // right as each operation enters `store.transaction(...)` (after any pre-transaction code would have run).
      const originalTransaction = store.transaction.bind(store)
      let cancelOnNextTransactionAgentId: string | null = null
      vi.spyOn(store, 'transaction').mockImplementation((fn, mode) => {
        if (cancelOnNextTransactionAgentId !== null) {
          const targetId = cancelOnNextTransactionAgentId
          cancelOnNextTransactionAgentId = null
          store.transitionAgentStatus(targetId, 'cancelled')
        }
        return originalTransaction(fn, mode)
      })

      // 1. postMessage sees cancelled status inside transaction and commits zero messages/events
      cancelOnNextTransactionAgentId = child1.id
      await expect(
        service.postMessage(
          { runId: run.id, agentId: child1.id },
          { channel: 'findings', body: 'Should be rejected after concurrent cancel' },
        ),
      ).rejects.toMatchObject({
        code: 'AGENT_NOT_ACTIVE',
        details: { agentId: child1.id, status: 'cancelled' },
      })
      expect(store.listEvents(run.id, { kind: 'message_posted' })).toHaveLength(0)
      expect(onMessagePosted).not.toHaveBeenCalled()

      // 2. proposeSolution sees cancelled status inside transaction and commits zero proposals/events
      cancelOnNextTransactionAgentId = child2.id
      await expect(
        service.proposeSolution(
          { runId: run.id, agentId: child2.id },
          { summary: 'Late proposal racing with cancel' },
        ),
      ).rejects.toMatchObject({
        code: 'AGENT_NOT_ACTIVE',
        details: { agentId: child2.id, status: 'cancelled' },
      })
      expect(store.listProposals(run.id)).toHaveLength(0)
      expect(store.listEvents(run.id, { kind: 'solution_proposed' })).toHaveLength(0)
      expect(onSolutionProposed).not.toHaveBeenCalled()

      // 3. pruneBranch sees parent cancelled inside transaction and leaves descendants untouched
      const grandchild = store.createAgent({
        id: 'a1-tx-grand',
        runId: run.id,
        parentId: a1.id,
        depth: 1,
        hypothesis: 'Active sibling descendant',
        angle: 'Unrelated branch still running',
        profileName: 'pi-default',
        harness: 'pi',
        status: 'running',
        workspacePath: '/repo/.sprawl/runs/run-svc/worktrees/a1-tx-grand',
        scopedChannelId: spawned.scopedChannel.id,
      })

      cancelOnNextTransactionAgentId = a1.id
      await expect(
        service.pruneBranch(
          { runId: run.id, agentId: a1.id },
          { child_agent_id: grandchild.id, reason: 'Parent cancelled mid-flight' },
        ),
      ).rejects.toMatchObject({
        code: 'AGENT_NOT_ACTIVE',
        details: { agentId: a1.id, status: 'cancelled' },
      })
      expect(store.getAgent(grandchild.id)?.status).toBe('running')
      expect(store.listEvents(run.id, { kind: 'branch_pruned' })).toHaveLength(0)
      expect(terminateAgentSubtree).not.toHaveBeenCalled()
      expect(onBranchPruned).not.toHaveBeenCalled()
    } finally {
      vi.restoreAllMocks()
      store.close()
    }
  })

  it('assigns run.rootPath as default child workspacePath when spawning children in shared mode', async () => {
    const store = SprawlStore.open(':memory:')
    try {
      const { run, channels } = store.createRun({
        id: 'run-shared-ctl',
        prompt: 'Analyze shared repo',
        mode: 'repo',
        workspaceMode: 'shared',
        rootPath: '/tmp/shared-repo',
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 8,
        maxConcurrent: 4,
      })
      const a1 = store.createAgent({
        id: 'a1',
        runId: run.id,
        depth: 0,
        hypothesis: 'Root analysis',
        angle: 'Static inspection',
        profileName: 'agy-high',
        harness: 'agy',
        status: 'running',
        workspacePath: run.rootPath,
        scopedChannelId: channels.rootScoped.id,
      })

      const service = new SprawlToolService({
        store,
        harnessPool: TEST_POOL,
      })
      const spawned = await service.spawnChildren(
        { runId: run.id, agentId: a1.id },
        {
          children: [
            {
              hypothesis: 'Inspect database locking behavior under load',
              angle: 'SQLite WAL contention analysis',
            },
            {
              hypothesis: 'Audit network transport retry backoff semantics',
              angle: 'HTTP stream timeout profiling',
            },
          ],
        },
      )

      expect(spawned.children).toHaveLength(2)
      expect(spawned.children.every((child) => child.workspacePath === '/tmp/shared-repo')).toBe(
        true,
      )
    } finally {
      store.close()
    }
  })

  it('supports dynamic fan-out (1..maxBranch), remainingBudget < maxBranch, and reuses #root for a0', async () => {
    const store = SprawlStore.open(':memory:')
    try {
      const { run, channels } = store.createRun({
        id: 'run-a0-dynamic',
        prompt: 'Investigate distributed lock contention',
        mode: 'non-repo',
        rootPath: '/tmp/a0-dynamic',
        branchFactor: 4,
        maxDepth: 2,
        maxAgents: 4,
        maxConcurrent: 4,
      })

      const a0 = store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Frame the problem space and fan out bespoke specialist hypotheses',
        angle: 'Root framing coordinator',
        profileName: 'agy-high',
        harness: 'agy',
        status: 'running',
        workspacePath: '/tmp/a0-dynamic/a0',
        scopedChannelId: channels.rootScoped.id,
      })

      let seq = 0
      const service = new SprawlToolService({
        store,
        harnessPool: TEST_POOL,
        childIdFactory: (parent) =>
          parent.id === 'a0' ? `a${String((seq += 1))}` : `${parent.id}.${String((seq += 1))}`,
      })

      // Rejects 0 children with maxBranch & remainingBudget details
      await expect(
        service.spawnChildren({ runId: run.id, agentId: a0.id }, { children: [] }),
      ).rejects.toMatchObject({
        code: 'BRANCH_FACTOR_MISMATCH',
        details: { maxBranch: 4, remainingBudget: 3 },
      })

      // Rejects near-duplicates when spawning >= 2 children
      await expect(
        service.spawnChildren(
          { runId: run.id, agentId: a0.id },
          {
            children: [
              {
                hypothesis: 'Replace global mutex with striped rwlock buckets',
                angle: 'Per-shard lock partitioning',
              },
              {
                hypothesis: 'Replacing global mutex with striped rwlock bucket',
                angle: 'Cache-line aligned shard table',
              },
            ],
          },
        ),
      ).rejects.toMatchObject({
        code: 'DIVERSITY_VIOLATION',
      })

      // Succeeds with parent-chosen 2 children (< maxBranch=4) and reuses #root owned by a0
      const firstSpawn = await service.spawnChildren(
        { runId: run.id, agentId: a0.id },
        {
          children: [
            {
              hypothesis: 'Replace global mutex with striped rwlock buckets',
              angle: 'Per-shard lock partitioning',
            },
            {
              hypothesis: 'Eliminate cross-thread writes using actor mailbox queues',
              angle: 'Single-writer message passing architecture',
            },
          ],
        },
      )

      expect(firstSpawn.scopedChannel.id).toBe(channels.rootScoped.id)
      expect(firstSpawn.scopedChannel.name).toBe('#root')
      expect(firstSpawn.scopedChannel.ownerAgentId).toBe('a0')
      expect(firstSpawn.children.map((c) => c.id)).toEqual(['a1', 'a2'])
      expect(firstSpawn.children.every((c) => c.scopedChannelId === channels.rootScoped.id)).toBe(
        true,
      )
      expect(firstSpawn.parent.status).toBe('running')
      expect(firstSpawn.remainingAgentBudget).toBe(1)

      // Already-sleeping parent (e.g. expandBranch / auto_expand) stays sleeping on spawn
      const a1 = firstSpawn.children[0]!
      store.transitionAgentStatus(a1.id, 'running')
      store.transitionAgentStatus(a1.id, 'sleeping')
      const budgetFit = await service.spawnChildren(
        { runId: run.id, agentId: a1.id },
        {
          children: [
            {
              hypothesis: 'Benchmark reader-writer spinlock backoff tuning',
              angle: 'Hardware pause-loop contention profiling',
            },
          ],
        },
      )
      expect(budgetFit.parent.status).toBe('sleeping')
      expect(budgetFit.children).toHaveLength(1)
      expect(budgetFit.remainingAgentBudget).toBe(0)
    } finally {
      store.close()
    }
  })

  it('supports completeBranch for child self-completion and parent completion without posting to #dead-ends or removing workspaces', async () => {
    const store = SprawlStore.open(':memory:')
    const { run, channels } = store.createRun({
      id: 'run-complete-branch-1',
      prompt: 'Complete specialist branches cleanly',
      mode: 'non-repo',
      rootPath: '/tmp/complete-branch',
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 4,
    })
    const stopCompletedAgentSubtree = vi.fn()
    const cleanupChildWorkspace = vi.fn()
    const onBranchCompleted = vi.fn()

    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Root lead',
      angle: 'Frame and synthesize',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/a0',
      scopedChannelId: channels.rootScoped.id,
    })
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Track 1',
      angle: 'Angle 1',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Track 2',
      angle: 'Angle 2',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a2',
      scopedChannelId: channels.rootScoped.id,
    })
    const a2Child = store.createAgent({
      id: 'a2.1',
      runId: run.id,
      parentId: a2.id,
      depth: 2,
      hypothesis: 'Subtrack 2.1',
      angle: 'Angle 2.1',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a2.1',
      scopedChannelId: channels.rootScoped.id,
    })

    const service = new SprawlToolService({
      store,
      harnessPool: TEST_POOL,
      callbacks: {
        stopCompletedAgentSubtree,
        cleanupChildWorkspace,
        onBranchCompleted,
      },
    })

    try {
      // 1. Root agent (depth 0) cannot self-complete via complete_branch
      await expect(
        service.completeBranch({ runId: run.id, agentId: a0.id }, {}),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

      // 2. Sibling cannot complete another sibling
      await expect(
        service.completeBranch({ runId: run.id, agentId: a1.id }, { child_agent_id: a2.id }),
      ).rejects.toMatchObject({ code: 'OWNERSHIP_VIOLATION' })

      // 3. Depth-1 child self-completes cleanly (no immediate SIGTERM on self mid-turn)
      const selfRes = await service.completeBranch(
        { runId: run.id, agentId: a1.id },
        { summary: 'Posted verified tolerances to #findings' },
      )
      expect(selfRes.alreadyCompleted).toBe(false)
      expect(selfRes.targetAgentId).toBe('a1')
      expect(selfRes.completedAgents.map((a) => a.id)).toEqual(['a1'])
      expect(store.getAgent('a1')?.status).toBe('completed')
      expect(stopCompletedAgentSubtree).not.toHaveBeenCalled()
      expect(onBranchCompleted).toHaveBeenCalledTimes(1)

      // 4. Parent a0 completes sleeping child a2 (and its descendant a2.1), stopping idle processes immediately
      const parentRes = await service.completeBranch(
        { runId: run.id, agentId: a0.id },
        { child_agent_id: a2.id, summary: 'Integrated into final synthesis' },
      )
      expect(parentRes.alreadyCompleted).toBe(false)
      expect(parentRes.targetAgentId).toBe('a2')
      expect(parentRes.completedAgents.map((a) => a.id)).toEqual(['a2', 'a2.1'])
      expect(store.getAgent('a2')?.status).toBe('completed')
      expect(store.getAgent(a2Child.id)?.status).toBe('completed')
      expect(stopCompletedAgentSubtree).toHaveBeenCalledWith(
        ['a2', 'a2.1'],
        'Integrated into final synthesis',
      )

      // 5. Idempotent re-call on already-completed child
      const idemRes = await service.completeBranch(
        { runId: run.id, agentId: a0.id },
        { child_agent_id: a2.id },
      )
      expect(idemRes.alreadyCompleted).toBe(true)
      expect(idemRes.completedAgents).toEqual([])

      // 6. Zero #dead-ends posts and zero workspace removals
      expect(store.listChannelMessages(run.id, channels.deadEnds.id)).toEqual([])
      expect(cleanupChildWorkspace).not.toHaveBeenCalled()
    } finally {
      store.close()
    }
  })

  it('persists structured #dead-ends metadata (root_cause, evidence, reopen_if) with backward-compatible defaults and rejects them on non-dead-end channels', async () => {
    const { store, run, a1 } = createFixture()
    const service = new SprawlToolService({ store })

    try {
      // 1. Spawn a child under a1 so we can prune it with explicit structured fields
      const spawn1 = await service.spawnChildren(
        { runId: run.id, agentId: a1.id },
        {
          children: [
            {
              hypothesis: 'Use fixed static slab pool for request frames',
              angle: 'Contiguous 4KB preallocated buffer',
            },
            {
              hypothesis: 'Compress wire frames with custom Huffman table',
              angle: 'Frequency-coded frame dictionary',
            },
          ],
        },
      )
      const slabChild = spawn1.children[0]!
      const huffmanChild = spawn1.children[1]!

      const prunedStructured = await service.pruneBranch(
        { runId: run.id, agentId: a1.id },
        {
          child_agent_id: slabChild.id,
          reason: 'p99 latency regressed under load',
          root_cause: 'Slab pool exhaustion causes head-of-line queueing past 64 requests',
          evidence: 'bench/slab.test.ts p99=88ms vs 18ms baseline',
          reopen_if: 'Dynamic spillover allocator is added or concurrency <= 16',
        },
      )
      expect(prunedStructured.deadEndsMessage?.metadata).toMatchObject({
        type: 'branch_pruned',
        deadEnd: {
          hypothesis: 'Use fixed static slab pool for request frames',
          angle: 'Contiguous 4KB preallocated buffer',
          rootCause: 'Slab pool exhaustion causes head-of-line queueing past 64 requests',
          evidence: 'bench/slab.test.ts p99=88ms vs 18ms baseline',
          reopenIf: 'Dynamic spillover allocator is added or concurrency <= 16',
          targetAgentId: slabChild.id,
          source: 'prune_branch',
        },
      })
      expect(prunedStructured.deadEndsMessage?.body).toContain('Root Cause:')
      expect(prunedStructured.deadEndsMessage?.body).toContain('Evidence:')
      expect(prunedStructured.deadEndsMessage?.body).toContain('Reopen If:')

      // 2. Backward-compatible prune_branch omitting optional structured fields backfills defaults
      const prunedDefault = await service.pruneBranch(
        { runId: run.id, agentId: a1.id },
        {
          child_agent_id: huffmanChild.id,
          reason: 'CPU overhead exceeded bandwidth savings',
        },
      )
      expect(prunedDefault.deadEndsMessage?.metadata).toMatchObject({
        deadEnd: {
          hypothesis: 'Compress wire frames with custom Huffman table',
          rootCause: 'CPU overhead exceeded bandwidth savings',
          source: 'prune_branch',
        },
      })

      // 3. post_message to dead-ends persists structured fields in metadata.deadEnd
      const postedDeadEnd = await service.postMessage(
        { runId: run.id, agentId: a1.id },
        {
          channel: 'dead-ends',
          body: 'Bloom filter precheck fails at 1M entries',
          root_cause: '10-bit hash saturates above 12% load factor',
          evidence: 'src/bloom.test.ts false-positive rate 19%',
          reopen_if: 'Memory budget raised above 256MB',
        },
      )
      expect(postedDeadEnd.message.metadata).toMatchObject({
        deadEnd: {
          hypothesis: 'Bloom filter precheck fails at 1M entries',
          rootCause: '10-bit hash saturates above 12% load factor',
          evidence: 'src/bloom.test.ts false-positive rate 19%',
          reopenIf: 'Memory budget raised above 256MB',
          source: 'post_message',
        },
      })

      // 4. Structured dead-end fields on non-dead-ends channels are rejected with INVALID_INPUT
      await expect(
        service.postMessage(
          { runId: run.id, agentId: a1.id },
          {
            channel: 'findings',
            body: 'Valid finding',
            root_cause: 'Should not be accepted on findings',
          },
        ),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    } finally {
      store.close()
    }
  })

  it('blocks cross-tree cousin and follow-up wave duplicates against #dead-ends and records explicit overrides', async () => {
    const { store, run, a1, a2 } = createFixture({ maxDepth: 3, maxAgents: 12 })
    const onChildrenSpawned = vi.fn()
    const service = new SprawlToolService({
      store,
      callbacks: { onChildrenSpawned },
    })

    try {
      // Wave 1: a1 spawns a1.1 -> a1.1 spawns a1.1.1 -> a1 prunes a1.1 (taking a1.1.1 down too)
      const a1Spawn = await service.spawnChildren(
        { runId: run.id, agentId: a1.id },
        {
          children: [
            {
              hypothesis: 'Use fixed static slab pool for request frames',
              angle: 'Contiguous 4KB preallocated arena',
            },
          ],
        },
      )
      const a1Child = a1Spawn.children[0]!
      store.transitionAgentStatus(a1Child.id, 'running')

      const grandSpawn = await service.spawnChildren(
        { runId: run.id, agentId: a1Child.id },
        {
          children: [
            {
              hypothesis: 'Pin hugepage mmap buffers for slab storage',
              angle: 'Linux MAP_HUGETLB backing',
            },
          ],
        },
      )
      expect(grandSpawn.children).toHaveLength(1)

      const pruneRes = await service.pruneBranch(
        { runId: run.id, agentId: a1.id },
        {
          child_agent_id: a1Child.id,
          reason: 'Slab pool regressed p99 tail latency',
          root_cause: 'Fixed slab pool exhausts under 64 concurrent requests',
          evidence: 'bench/slab.test.ts p99=91ms',
          reopen_if: 'Dynamic spillover queue is added or concurrency <= 16',
        },
      )
      const deadEndMsgId = pruneRes.deadEndsMessage!.id

      // Parallel cousin a2 tries to duplicate pruned a1.1 -> rejected with DIVERSITY_VIOLATION citing dead-end ID and reopen_if
      await expect(
        service.spawnChildren(
          { runId: run.id, agentId: a2.id },
          {
            children: [
              {
                hypothesis: 'Use fixed static slab pool for request frames',
                angle: 'Preallocated frame memory cache',
              },
            ],
          },
        ),
      ).rejects.toMatchObject({
        code: 'DIVERSITY_VIOLATION',
        message: expect.stringContaining(`#${String(deadEndMsgId)}`),
      })

      // Parallel cousin a2 tries to duplicate pruned descendant a1.1.1 -> ALSO rejected citing parent prune dead-end ID
      await expect(
        service.spawnChildren(
          { runId: run.id, agentId: a2.id },
          {
            children: [
              {
                hypothesis: 'Pin hugepage mmap buffers for slab storage',
                angle: 'Kernel hugepage table allocation',
              },
            ],
          },
        ),
      ).rejects.toMatchObject({
        code: 'DIVERSITY_VIOLATION',
        message: expect.stringContaining('Dynamic spillover queue is added or concurrency <= 16'),
      })

      // Cousin a2 explicitly overrides dead-end #deadEndMsgId with non-empty override_reason -> succeeds & records override event/metadata
      const overrideSpawn = await service.spawnChildren(
        { runId: run.id, agentId: a2.id },
        {
          children: [
            {
              hypothesis: 'Use fixed static slab pool for request frames',
              angle: 'Hybrid slab pool with overflow heap fallback',
              override_dead_end_id: deadEndMsgId,
              override_reason: 'Overflow heap fallback added so concurrency > 64 no longer queues',
            },
          ],
        },
      )
      expect(overrideSpawn.children).toHaveLength(1)
      const reopenedChildId = overrideSpawn.children[0]!.id
      expect(overrideSpawn.deadEndOverrides).toEqual([
        {
          childAgentId: reopenedChildId,
          deadEndId: String(deadEndMsgId),
          deadEndMessageId: deadEndMsgId,
          overrideReason: 'Overflow heap fallback added so concurrency > 64 no longer queues',
          reopenIf: 'Dynamic spillover queue is added or concurrency <= 16',
        },
      ])

      const overrideEvents = store.listEvents(run.id, { kind: 'dead_end_overridden' })
      expect(overrideEvents).toHaveLength(1)
      expect(overrideEvents[0]?.payload).toMatchObject({
        parentId: a2.id,
        childAgentId: reopenedChildId,
        deadEndId: String(deadEndMsgId),
        deadEndMessageId: deadEndMsgId,
        overrideReason: 'Overflow heap fallback added so concurrency > 64 no longer queues',
      })

      const spawnEvents = store.listEvents(run.id, { kind: 'children_spawned' })
      const latestSpawnEvent = spawnEvents[spawnEvents.length - 1]
      expect(latestSpawnEvent?.payload['deadEndOverrides']).toEqual(overrideSpawn.deadEndOverrides)

      // Earlier-wave post_message dead-end also blocks later-wave spawns
      const wave1Post = await service.postMessage(
        { runId: run.id, agentId: a1.id },
        {
          channel: 'dead-ends',
          body: 'Use bloom filter precheck for SQLite key lookup',
          root_cause: 'False positive rate exceeded 15% at 1M rows',
          reopen_if: 'Memory cap increases past 512MB',
        },
      )
      await expect(
        service.spawnChildren(
          { runId: run.id, agentId: a2.id },
          {
            children: [
              {
                hypothesis: 'Use bloom filter precheck for SQLite key lookup',
                angle: 'Bitset probabilistic index filter',
              },
            ],
          },
        ),
      ).rejects.toMatchObject({
        code: 'DIVERSITY_VIOLATION',
        message: expect.stringContaining(`#${String(wave1Post.message.id)}`),
      })
    } finally {
      store.close()
    }
  })

  it('avoids override deadlock across (a) worker post_message + parent prune_branch and (b) override -> second prune -> second override', async () => {
    const { store, run, a1, a2 } = createFixture({ maxDepth: 3, maxAgents: 16 })
    const service = new SprawlToolService({ store })

    try {
      // (a) a1 spawns a1.1; worker a1.1 posts #dead-ends (#postId) AND parent a1 prunes a1.1 (#firstPruneId) on the same hypothesis
      const initialSpawn = await service.spawnChildren(
        { runId: run.id, agentId: a1.id },
        {
          children: [
            {
              hypothesis: 'Use static slab pool allocator for request frames',
              angle: 'Fixed 4KB contiguous slab ring',
            },
          ],
        },
      )
      const firstChild = initialSpawn.children[0]!
      store.transitionAgentStatus(firstChild.id, 'running')

      const workerPost = await service.postMessage(
        { runId: run.id, agentId: firstChild.id },
        {
          channel: 'dead-ends',
          body: 'Use static slab pool allocator for request frames',
          root_cause: 'Worker observed queue stalls at 64 concurrent requests',
          evidence: 'bench/slab.test.ts p99=84ms',
          reopen_if: 'Spillover queue added',
        },
      )
      const firstPrune = await service.pruneBranch(
        { runId: run.id, agentId: a1.id },
        {
          child_agent_id: firstChild.id,
          reason: 'Confirmed tail latency regression under concurrency',
          root_cause: 'Fixed slab pool exhausts past 64 concurrent requests',
          evidence: 'bench/slab.test.ts p99=88ms',
          reopen_if: 'Dynamic spillover queue is added or max concurrency <= 16',
        },
      )
      const workerPostId = workerPost.message.id
      const firstPruneId = firstPrune.deadEndsMessage!.id
      expect(firstPruneId).toBeGreaterThan(workerPostId)

      // Un-overridden spawn cites the latest authoritative dead-end (#firstPruneId)
      await expect(
        service.spawnChildren(
          { runId: run.id, agentId: a2.id },
          {
            children: [
              {
                hypothesis: 'Use static slab pool allocator for request frames',
                angle: 'Hybrid spillover slab pool with 16-request cap',
              },
            ],
          },
        ),
      ).rejects.toMatchObject({
        code: 'DIVERSITY_VIOLATION',
        message: expect.stringContaining(`#${String(firstPruneId)}`),
      })

      // Passing stale worker post ID (#workerPostId) is rejected citing #firstPruneId
      await expect(
        service.spawnChildren(
          { runId: run.id, agentId: a2.id },
          {
            children: [
              {
                hypothesis: 'Use static slab pool allocator for request frames',
                angle: 'Hybrid spillover slab pool with 16-request cap',
                override_dead_end_id: workerPostId,
                override_reason: 'Stale override targeting earlier worker post',
              },
            ],
          },
        ),
      ).rejects.toMatchObject({
        code: 'DIVERSITY_VIOLATION',
        message: expect.stringContaining(`#${String(firstPruneId)}`),
      })

      // Passing latest ID (#firstPruneId) supersedes #workerPostId and succeeds
      const firstOverrideSpawn = await service.spawnChildren(
        { runId: run.id, agentId: a1.id },
        {
          children: [
            {
              hypothesis: 'Use static slab pool allocator for request frames',
              angle: 'Hybrid spillover slab pool with 16-request cap',
              override_dead_end_id: firstPruneId,
              override_reason: 'Dynamic spillover queue implemented for >16 concurrency',
            },
          ],
        },
      )
      expect(firstOverrideSpawn.children).toHaveLength(1)
      expect(firstOverrideSpawn.deadEndOverrides?.[0]?.deadEndMessageId).toBe(firstPruneId)
      const secondAttemptChild = firstOverrideSpawn.children[0]!
      store.transitionAgentStatus(secondAttemptChild.id, 'running')

      // (b) Second attempt also fails and is pruned with a NEW reopen_if -> #secondPruneId
      const secondPrune = await service.pruneBranch(
        { runId: run.id, agentId: a1.id },
        {
          child_agent_id: secondAttemptChild.id,
          reason: 'Spillover slabs still fragmented after 10-minute soak',
          root_cause: 'Uncompacted spillover chunks exhaust arena pages',
          evidence: 'soak/slab-frag.test.ts RSS +420MB',
          reopen_if: 'Per-worker arena compaction is implemented',
        },
      )
      const secondPruneId = secondPrune.deadEndsMessage!.id
      expect(secondPruneId).toBeGreaterThan(firstPruneId)

      // Stale override using #firstPruneId is rejected citing #secondPruneId and its new reopen_if
      await expect(
        service.spawnChildren(
          { runId: run.id, agentId: a1.id },
          {
            children: [
              {
                hypothesis: 'Use static slab pool allocator for request frames',
                angle: 'Compacting per-worker slab arena',
                override_dead_end_id: firstPruneId,
                override_reason: 'Reusing stale first prune ID',
              },
            ],
          },
        ),
      ).rejects.toMatchObject({
        code: 'DIVERSITY_VIOLATION',
        message: expect.stringContaining(`#${String(secondPruneId)}`),
      })

      // Second override using #secondPruneId succeeds under the SAME parent (skipping both pruned children)
      const secondOverrideSpawn = await service.spawnChildren(
        { runId: run.id, agentId: a1.id },
        {
          children: [
            {
              hypothesis: 'Use static slab pool allocator for request frames',
              angle: 'Compacting per-worker slab arena',
              override_dead_end_id: secondPruneId,
              override_reason: 'Per-worker arena compaction added and verified under soak test',
            },
          ],
        },
      )
      expect(secondOverrideSpawn.children).toHaveLength(1)
      expect(secondOverrideSpawn.deadEndOverrides).toEqual([
        {
          childAgentId: secondOverrideSpawn.children[0]!.id,
          deadEndId: String(secondPruneId),
          deadEndMessageId: secondPruneId,
          overrideReason: 'Per-worker arena compaction added and verified under soak test',
          reopenIf: 'Per-worker arena compaction is implemented',
        },
      ])
      expect(store.listEvents(run.id, { kind: 'dead_end_overridden' })).toHaveLength(2)
    } finally {
      store.close()
    }
  })

  it('persists child kind (defaulting to explorer) and max_turns, isolates falsifier workspaces, and rejects falsifier spawn_children with ROLE_PERMISSION_DENIED', async () => {
    const store = SprawlStore.open(':memory:')
    try {
      const { run, channels } = store.createRun({
        id: 'run-role-contracts',
        prompt: 'Verify on-demand role contracts',
        mode: 'repo',
        workspaceMode: 'worktree',
        rootPath: '/tmp/repo',
        baseCommit: 'abc123',
        branchFactor: 3,
        maxDepth: 3,
        maxAgents: 12,
        maxConcurrent: 4,
      })

      const a0 = store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Root lead coordinator',
        angle: 'Coordination',
        profileName: 'agy-high',
        harness: 'agy',
        status: 'running',
        workspacePath: '/tmp/repo/.sprawl/runs/run-role-contracts/worktrees/a0',
        scopedChannelId: channels.rootScoped.id,
      })

      const createdWorkspaceRequests: Array<{ childId: string; kind: string | undefined }> = []
      const service = new SprawlToolService({
        store,
        harnessPool: [
          { name: 'agy-high', harness: 'agy', model: 'gemini-pro' },
          { name: 'claude-sonnet', harness: 'claude', model: 'claude-sonnet' },
          { name: 'pi-default', harness: 'pi', model: null },
        ],
        callbacks: {
          createChildWorkspace: (req) => {
            createdWorkspaceRequests.push({ childId: req.childId, kind: req.spec.kind })
            return `/tmp/repo/.sprawl/runs/run-role-contracts/worktrees/${req.childId}`
          },
        },
      })

      // Invalid kind and non-positive / fractional max_turns rejected cleanly
      const invalidKindInput: Parameters<SprawlToolService['spawnChildren']>[1] = JSON.parse(
        JSON.stringify({
          children: [
            {
              hypothesis: 'Invalid role check',
              angle: 'Schema validation',
              kind: 'critic',
            },
          ],
        }),
      )
      await expect(
        service.spawnChildren({ runId: run.id, agentId: a0.id }, invalidKindInput),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

      await expect(
        service.spawnChildren(
          { runId: run.id, agentId: a0.id },
          {
            children: [
              {
                hypothesis: 'Zero max turns check',
                angle: 'Schema validation',
                max_turns: 0,
              },
            ],
          },
        ),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

      // Spawn explorer (default omitted kind), falsifier (with max_turns=2), and synthesizer (with max_turns=4)
      const spawned = await service.spawnChildren(
        { runId: run.id, agentId: a0.id },
        {
          children: [
            {
              hypothesis: 'Benchmark query planner cache layout',
              angle: 'Micro-benchmarking and flamegraph profiling',
            },
            {
              hypothesis: 'Construct failing reproducer for concurrent lock-free ring eviction',
              angle: 'Adversarial stress harness and race reproduction',
              kind: 'falsifier',
              max_turns: 2,
            },
            {
              hypothesis: 'Merge verified planner patch with regression test suite',
              angle: 'Cross-branch diff integration and consistency audit',
              kind: 'synthesizer',
              max_turns: 4,
            },
          ],
        },
      )

      expect(spawned.children).toHaveLength(3)
      const [explorer, falsifier, synthesizer] = spawned.children
      expect(explorer?.specialization).toBe('explorer')
      expect(explorer?.turnBudget).toBeNull()
      expect(falsifier?.specialization).toBe('falsifier')
      expect(falsifier?.turnBudget).toBe(2)
      expect(synthesizer?.specialization).toBe('synthesizer')
      expect(synthesizer?.turnBudget).toBe(4)

      // Falsifier receives its own isolated worktree distinct from a0's workspace
      expect(falsifier?.workspacePath).not.toBe(a0.workspacePath)
      expect(createdWorkspaceRequests).toHaveLength(3)
      expect(createdWorkspaceRequests[1]?.kind).toBe('falsifier')

      // Falsifier cannot call spawn_children (rejected before allocating workspaces or writing DB rows)
      store.transitionAgentStatus(falsifier!.id, 'running')
      const countBeforeFalsifierSpawn = store.countAgents(run.id)
      await expect(
        service.spawnChildren(
          { runId: run.id, agentId: falsifier!.id },
          {
            children: [
              {
                hypothesis: 'Sub-falsifier fanout attempt',
                angle: 'Recursive verification split',
              },
            ],
          },
        ),
      ).rejects.toMatchObject({
        code: 'ROLE_PERMISSION_DENIED',
        details: {
          agentId: falsifier!.id,
          specialization: 'falsifier',
          tool: 'spawn_children',
        },
      })
      expect(store.countAgents(run.id)).toBe(countBeforeFalsifierSpawn)
      expect(createdWorkspaceRequests).toHaveLength(3)

      // Explorer and synthesizer remain allowed to call spawn_children
      store.transitionAgentStatus(synthesizer!.id, 'running')
      const subSpawn = await service.spawnChildren(
        { runId: run.id, agentId: synthesizer!.id },
        {
          children: [
            {
              hypothesis: 'Verify integrated patch under strict TypeScript build',
              angle: 'Automated typecheck and artifact audit',
            },
          ],
        },
      )
      expect(subSpawn.children).toHaveLength(1)
      expect(subSpawn.children[0]?.specialization).toBe('explorer')

      // Falsifier #findings posts are normalized with [Falsification Verdict: ...] and tagged in metadata + events
      const falsifiedFinding = await service.postMessage(
        { runId: run.id, agentId: falsifier!.id },
        {
          channel: 'findings',
          body: 'Verdict: FALSIFIED — race reproducer failed at ring.ts:42.',
        },
      )
      expect(falsifiedFinding.message.body).toBe(
        '[Falsification Verdict: FALSIFIED] Verdict: FALSIFIED — race reproducer failed at ring.ts:42.',
      )
      expect(falsifiedFinding.message.metadata).toMatchObject({
        specialization: 'falsifier',
        falsificationVerdict: 'FALSIFIED',
      })

      const survivedFinding = await service.postMessage(
        { runId: run.id, agentId: falsifier!.id },
        {
          channel: 'findings',
          body: 'Could not be falsified; all 42 stress tests passed.',
        },
      )
      expect(survivedFinding.message.body).toBe(
        '[Falsification Verdict: SURVIVED] Could not be falsified; all 42 stress tests passed.',
      )
      expect(survivedFinding.message.metadata).toMatchObject({
        specialization: 'falsifier',
        falsificationVerdict: 'SURVIVED',
      })

      // Inconclusive / ungrounded falsifier reports must NOT fabricate SURVIVED
      const inconclusiveFinding = await service.postMessage(
        { runId: run.id, agentId: falsifier!.id },
        {
          channel: 'findings',
          body: 'Timed out before running stress checks.',
        },
      )
      expect(inconclusiveFinding.message.body).toBe('Timed out before running stress checks.')
      expect(inconclusiveFinding.message.metadata).toMatchObject({
        specialization: 'falsifier',
      })
      expect(inconclusiveFinding.message.metadata?.['falsificationVerdict']).toBeUndefined()

      // Non-#findings falsifier messages and non-falsifier #findings messages remain unmodified
      const scopedNote = await service.postMessage(
        { runId: run.id, agentId: falsifier!.id },
        {
          channel: 'scoped',
          body: 'Running stress harness now.',
        },
      )
      expect(scopedNote.message.body).toBe('Running stress harness now.')
      expect(scopedNote.message.metadata?.['falsificationVerdict']).toBeUndefined()

      store.transitionAgentStatus(explorer!.id, 'running')
      const explorerFinding = await service.postMessage(
        { runId: run.id, agentId: explorer!.id },
        {
          channel: 'findings',
          body: 'Benchmark p99 dropped 18%.',
        },
      )
      expect(explorerFinding.message.body).toBe('Benchmark p99 dropped 18%.')
      expect(explorerFinding.message.metadata?.['falsificationVerdict']).toBeUndefined()

      const postedEvents = store.listEvents(run.id, { kind: 'message_posted' })
      expect(
        postedEvents.find((ev) => ev.payload['messageId'] === falsifiedFinding.message.id)?.payload,
      ).toMatchObject({
        specialization: 'falsifier',
        falsificationVerdict: 'FALSIFIED',
      })
      expect(
        postedEvents.find((ev) => ev.payload['messageId'] === inconclusiveFinding.message.id)
          ?.payload['falsificationVerdict'],
      ).toBeUndefined()
    } finally {
      store.close()
    }
  })

  it('validates and normalizes lead-authored #findings compaction checkpoints with nonWake: true', async () => {
    const store = SprawlStore.open(':memory:')
    const { run, channels } = store.createRun({
      id: 'run-findings-checkpoint-mcp',
      prompt: 'Test findings_checkpoint MCP rules',
      mode: 'non-repo',
      rootPath: '/tmp/findings-checkpoint',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 3,
    })

    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead coordinator',
      angle: 'Coordinate',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/a0',
      scopedChannelId: channels.rootScoped.id,
    })
    store.setChannelOwner(channels.rootScoped.id, a0.id)

    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Worker track',
      angle: 'Explore',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })

    const service = new SprawlToolService({ store, harnessPool: TEST_POOL })

    try {
      // Empty #findings without explicit supersedesUpToMessageId fails fast
      await expect(
        service.postMessage(
          { runId: run.id, agentId: a0.id },
          {
            channel: 'findings',
            body: 'Empty checkpoint',
            metadata: { kind: 'findings_checkpoint' },
          },
        ),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

      const f1 = await service.postMessage(
        { runId: run.id, agentId: a1.id },
        { channel: 'findings', body: 'Breakthrough #1: identified root cause.' },
      )
      const f2 = await service.postMessage(
        { runId: run.id, agentId: a1.id },
        { channel: 'findings', body: 'Breakthrough #2: benchmarked fix.' },
      )

      // Non-lead worker cannot post findings_checkpoint
      await expect(
        service.postMessage(
          { runId: run.id, agentId: a1.id },
          {
            channel: 'findings',
            body: 'Unauthorized worker checkpoint',
            metadata: { kind: 'findings_checkpoint', supersedesUpToMessageId: f2.message.id },
          },
        ),
      ).rejects.toMatchObject({ code: 'ROLE_PERMISSION_DENIED' })

      // findings_checkpoint rejected on non-findings channels
      await expect(
        service.postMessage(
          { runId: run.id, agentId: a0.id },
          {
            channel: 'scoped',
            body: 'Wrong channel checkpoint',
            metadata: { kind: 'findings_checkpoint', supersedesUpToMessageId: f2.message.id },
          },
        ),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

      // Rejects explicit nonWake: false and invalid supersedesUpToMessageId
      await expect(
        service.postMessage(
          { runId: run.id, agentId: a0.id },
          {
            channel: 'findings',
            body: 'Bad nonWake checkpoint',
            metadata: {
              kind: 'findings_checkpoint',
              supersedesUpToMessageId: f2.message.id,
              nonWake: false,
            },
          },
        ),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

      await expect(
        service.postMessage(
          { runId: run.id, agentId: a0.id },
          {
            channel: 'findings',
            body: 'Bad pointer checkpoint',
            metadata: { kind: 'findings_checkpoint', supersedesUpToMessageId: 0 },
          },
        ),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

      // Rejects supersedesUpToMessageId above the latest existing #findings message ID
      await expect(
        service.postMessage(
          { runId: run.id, agentId: a0.id },
          {
            channel: 'findings',
            body: 'Future pointer checkpoint',
            metadata: { kind: 'findings_checkpoint', supersedesUpToMessageId: f2.message.id + 1 },
          },
        ),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

      // Valid lead checkpoint defaults supersedesUpToMessageId to latest finding and forces nonWake: true
      const cp = await service.postMessage(
        { runId: run.id, agentId: a0.id },
        {
          channel: 'findings',
          body: 'Checkpoint summarizing breakthroughs #1 and #2.',
          to: ['all'],
          metadata: { kind: 'findings_checkpoint' },
        },
      )
      expect(cp.message.metadata).toMatchObject({
        kind: 'findings_checkpoint',
        supersedesUpToMessageId: f2.message.id,
        nonWake: true,
      })
      expect(cp.wakeCandidateAgentIds).toEqual([])

      // Full immutable history remains intact in SQLite
      const allFindings = store.listChannelMessages(run.id, channels.findings.id)
      expect(allFindings.map((m) => m.id)).toEqual([f1.message.id, f2.message.id, cp.message.id])
    } finally {
      store.close()
    }
  })

  it('supports capability routing, cross-vendor falsifier auto-assignment with agent_spawned metadata, and structured falsification verdicts', async () => {
    const store = SprawlStore.open(':memory:')
    const { run, channels } = store.createRun({
      id: 'run-bet3-lifecycle',
      prompt: 'Fix subtle JWT session cache race condition',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: '/tmp/bet3',
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 4,
    })

    const lead = store.createAgent({
      id: 'a0',
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Root lead',
      angle: 'Coordinate and verify',
      profileName: 'agy-lead',
      harness: 'agy',
      model: 'gemini-3-pro',
      status: 'running',
      workspacePath: '/tmp/bet3/a0',
      scopedChannelId: channels.rootScoped.id,
    })
    store.setChannelOwner(channels.rootScoped.id, lead.id)

    const taggedPool: readonly HarnessPoolProfile[] = [
      { name: 'agy-lead', harness: 'agy', model: 'gemini-3-pro', capabilities: ['deep-reasoning'] },
      { name: 'codex-edit', harness: 'codex', model: 'gpt-5-codex', capabilities: ['repo-edit'] },
      {
        name: 'claude-falsifier',
        harness: 'claude',
        model: 'claude-opus-4',
        capabilities: ['falsifier', 'deep-reasoning'],
      },
      { name: 'pi-scout', harness: 'pi', model: 'sonnet-4', capabilities: ['fast-scout'] },
    ]

    const onChildrenSpawned = vi.fn()
    const service = new SprawlToolService({
      store,
      harnessPool: taggedPool,
      callbacks: { onChildrenSpawned },
      childIdFactory: (_parent, idx) => `a${String(idx + 1)}`,
    })

    try {
      // 1. Spawn Explorer via capability routing (`repo-edit` -> codex-edit) and another via `fast-scout` (-> pi-scout)
      const explorers = await service.spawnChildren(
        { runId: run.id, agentId: lead.id },
        {
          children: [
            {
              hypothesis:
                'Introduce monotonic token version guard in src/auth/refresh.ts via refreshTokenStore',
              angle: 'Atomic compare-and-swap on refreshTokenStore',
              capability: 'repo-edit',
            },
            {
              hypothesis: 'Audit concurrent refresh timing across test suite logs',
              angle: 'Static callgraph and trace scan',
              capability: 'fast-scout',
            },
          ],
        },
      )

      const codexExplorer = explorers.children[0]!
      const piScout = explorers.children[1]!
      expect(codexExplorer.profileName).toBe('codex-edit')
      expect(codexExplorer.harness).toBe('codex')
      expect(piScout.profileName).toBe('pi-scout')
      expect(piScout.harness).toBe('pi')

      // 2. Spawn a Falsifier challenging the codex Explorer while citing its exact file, symbol,
      // and mechanism — must NOT falsely trip DIVERSITY_VIOLATION and auto-selects non-codex harness
      const falsifierSpawn = await service.spawnChildren(
        { runId: run.id, agentId: lead.id },
        {
          children: [
            {
              hypothesis:
                'Falsify monotonic token version guard in src/auth/refresh.ts on refreshTokenStore',
              angle:
                'Adversarial 64-worker race repro targeting compare-and-swap on refreshTokenStore',
              kind: 'falsifier',
              challenge_agent_id: codexExplorer.id,
              capability: 'falsifier',
            },
          ],
        },
      )
      const falsifier = falsifierSpawn.children[0]!
      expect(falsifier.specialization).toBe('falsifier')
      expect(falsifier.profileName).toBe('claude-falsifier')
      expect(falsifier.harness).toBe('claude')
      expect(falsifier.harness).not.toBe(codexExplorer.harness)

      const spawnedEvents = store.listEvents(run.id, { kind: 'agent_spawned' })
      const falsifierEvent = spawnedEvents.find((ev) => ev.agentId === falsifier.id)
      expect(falsifierEvent?.payload).toMatchObject({
        agentId: falsifier.id,
        crossVendor: true,
        challengeAgentId: codexExplorer.id,
        capability: 'falsifier',
      })
      expect(onChildrenSpawned).toHaveBeenLastCalledWith(
        expect.objectContaining({
          crossVendorByAgentId: { [falsifier.id]: true },
        }),
      )

      // 3. Unknown challenge_agent_id fails fast with NOT_FOUND, and challenge_agent_id on a
      // non-falsifier child fails fast with INVALID_INPUT
      await expect(
        service.spawnChildren(
          { runId: run.id, agentId: lead.id },
          {
            children: [
              {
                hypothesis: 'Challenge unknown branch id',
                angle: 'Invalid target check',
                kind: 'falsifier',
                challenge_agent_id: 'a999',
              },
            ],
          },
        ),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })

      await expect(
        service.spawnChildren(
          { runId: run.id, agentId: lead.id },
          {
            children: [
              {
                hypothesis: 'Explorer should not accept challenge_agent_id',
                angle: 'Non-falsifier validation check',
                kind: 'explorer',
                challenge_agent_id: codexExplorer.id,
              },
            ],
          },
        ),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

      // 4. Falsifier posts structured verdict to #findings and completes branch with structured verdict
      store.transitionAgentStatus(falsifier.id, 'running')
      const posted = await service.postMessage(
        { runId: run.id, agentId: falsifier.id },
        {
          channel: 'findings',
          body: 'All unit tests passed locally, but concurrent refresh test failed with duplicate nonce.',
          verdict: 'FALSIFIED',
          repro_command: 'bun test src/auth/refresh.repro.test.ts',
          evidence: 'Duplicate refresh token accepted under 64 parallel requests (line 142)',
        },
      )
      expect(posted.message.metadata).toMatchObject({
        specialization: 'falsifier',
        falsificationVerdict: 'FALSIFIED',
        falsification: {
          verdict: 'FALSIFIED',
          repro_command: 'bun test src/auth/refresh.repro.test.ts',
          evidence: 'Duplicate refresh token accepted under 64 parallel requests (line 142)',
        },
      })
      expect(posted.message.body).toMatch(/^\[Falsification Verdict: FALSIFIED\] /)

      const completed = await service.completeBranch(
        { runId: run.id, agentId: falsifier.id },
        {
          summary: 'Reproduced duplicate refresh token race under 64 parallel workers.',
          publish: true,
          verdict: 'FALSIFIED',
          repro_command: 'bun test src/auth/refresh.repro.test.ts',
          evidence: '1/64 race failures in refresh.repro.test.ts',
        },
      )
      expect(completed.falsification).toEqual({
        verdict: 'FALSIFIED',
        repro_command: 'bun test src/auth/refresh.repro.test.ts',
        evidence: '1/64 race failures in refresh.repro.test.ts',
      })
      expect(completed.foldMessage?.metadata).toMatchObject({
        falsificationVerdict: 'FALSIFIED',
        falsification: completed.falsification,
      })
      expect(completed.foldMessage?.body).toContain('[Falsification Verdict: FALSIFIED]')
      expect(completed.foldMessage?.body).toContain(
        'Repro Command: bun test src/auth/refresh.repro.test.ts',
      )
      expect(completed.publishedFindingsMessage?.metadata).toMatchObject({
        falsificationVerdict: 'FALSIFIED',
        falsification: completed.falsification,
      })

      // 5. Single-harness pool gracefully falls back with crossVendor: false
      const singleService = new SprawlToolService({
        store,
        harnessPool: [{ name: 'agy-lead', harness: 'agy', model: 'gemini-3-pro' }],
        childIdFactory: (_parent, idx) => `a-single-${String(idx + 1)}`,
      })
      const singleSpawn = await singleService.spawnChildren(
        { runId: run.id, agentId: lead.id },
        {
          children: [
            {
              hypothesis: 'Verify fallback when pool has only a single harness family',
              angle: 'Deterministic single-vendor stress probe',
              kind: 'falsifier',
            },
          ],
        },
      )
      const singleChild = singleSpawn.children[0]!
      const singleEvent = store
        .listEvents(run.id, { kind: 'agent_spawned' })
        .find((ev) => ev.agentId === singleChild.id)
      expect(singleEvent?.payload).toMatchObject({
        agentId: singleChild.id,
        challengeAgentId: lead.id,
        crossVendor: false,
      })
    } finally {
      store.close()
    }
  })

  it('validates Lead-only propose_solution({ source_agent_id }) and preserves default a0 behavior', async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), 'sprawl-prop-src-'))
    const wsA0 = join(tmpBase, 'a0')
    const wsA1 = join(tmpBase, 'a1')
    const wsA2 = join(tmpBase, 'a2')
    const wsA3 = join(tmpBase, 'a3')
    const wsA4Missing = join(tmpBase, 'a4-missing')
    mkdirSync(wsA0, { recursive: true })
    mkdirSync(wsA1, { recursive: true })
    mkdirSync(wsA2, { recursive: true })
    mkdirSync(wsA3, { recursive: true })

    const store = SprawlStore.open(':memory:')
    try {
      const { run, channels } = store.createRun({
        id: 'run-prop-src',
        prompt: 'Promote verified child branch directly',
        mode: 'repo',
        rootPath: tmpBase,
        baseCommit: 'abc1234',
        branchFactor: 3,
        maxDepth: 2,
        maxAgents: 10,
        maxConcurrent: 4,
      })
      const a0 = store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Lead',
        angle: 'Lead',
        profileName: 'agy-high',
        harness: 'agy',
        status: 'running',
        workspacePath: wsA0,
        scopedChannelId: channels.rootScoped.id,
      })
      const a1 = store.createAgent({
        id: 'a1',
        runId: run.id,
        parentId: a0.id,
        depth: 1,
        hypothesis: 'Branch 1',
        angle: 'Angle 1',
        profileName: 'pi-default',
        harness: 'pi',
        status: 'completed',
        workspacePath: wsA1,
        scopedChannelId: channels.rootScoped.id,
      })
      const a2 = store.createAgent({
        id: 'a2',
        runId: run.id,
        parentId: a0.id,
        depth: 1,
        specialization: 'synthesizer',
        hypothesis: 'Synthesizer branch',
        angle: 'Compose best parts',
        profileName: 'claude-code',
        harness: 'claude',
        status: 'sleeping',
        workspacePath: wsA2,
        scopedChannelId: channels.rootScoped.id,
      })
      const a3Pruned = store.createAgent({
        id: 'a3',
        runId: run.id,
        parentId: a0.id,
        depth: 1,
        hypothesis: 'Pruned branch',
        angle: 'Dead end',
        profileName: 'pi-default',
        harness: 'pi',
        status: 'pruned',
        workspacePath: wsA3,
        scopedChannelId: channels.rootScoped.id,
      })
      store.createAgent({
        id: 'a4',
        runId: run.id,
        parentId: a0.id,
        depth: 1,
        hypothesis: 'Missing workspace branch',
        angle: 'Deleted dir',
        profileName: 'pi-default',
        harness: 'pi',
        status: 'running',
        workspacePath: wsA4Missing,
        scopedChannelId: channels.rootScoped.id,
      })

      const { run: otherRun, channels: otherChannels } = store.createRun({
        id: 'run-other',
        prompt: 'Foreign run',
        mode: 'repo',
        rootPath: tmpBase,
        baseCommit: 'abc1234',
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })
      const foreignAgent = store.createAgent({
        id: 'foreign-a1',
        runId: otherRun.id,
        depth: 0,
        hypothesis: 'Foreign',
        angle: 'Foreign',
        profileName: 'agy-high',
        harness: 'agy',
        status: 'completed',
        workspacePath: wsA1,
        scopedChannelId: otherChannels.rootScoped.id,
      })

      const service = new SprawlToolService({ store })

      // 1. Omitting source_agent_id or passing 'a0' preserves exact default behavior (sourceAgentId = null)
      const defaultRes = await service.proposeSolution(
        { runId: run.id, agentId: a0.id },
        { summary: 'Default lead workspace' },
      )
      expect(defaultRes.proposal.sourceAgentId).toBeNull()

      const selfRes = await service.proposeSolution(
        { runId: run.id, agentId: a0.id },
        { summary: 'Explicit a0 workspace', source_agent_id: 'a0' },
      )
      expect(selfRes.proposal.sourceAgentId).toBeNull()

      // 2. Lead a0 promotes completed (a1) or sleeping Synthesizer (a2) branch directly
      const promotedA1 = await service.proposeSolution(
        { runId: run.id, agentId: a0.id },
        { summary: 'Verified a1 fix directly', source_agent_id: a1.id },
      )
      expect(promotedA1.proposal.agentId).toBe('a0')
      expect(promotedA1.proposal.sourceAgentId).toBe('a1')

      const promotedA2 = await service.proposeSolution(
        { runId: run.id, agentId: a0.id },
        { summary: 'Verified Synthesizer a2', source_agent_id: a2.id },
      )
      expect(promotedA2.proposal.sourceAgentId).toBe('a2')
      const proposedEvents = store.listEvents(run.id, { kind: 'solution_proposed' })
      expect(proposedEvents[proposedEvents.length - 1]?.payload).toMatchObject({
        proposalId: promotedA2.proposal.id,
        agentId: 'a0',
        sourceAgentId: 'a2',
      })

      // 3. Non-lead child passing source_agent_id is rejected with ROLE_PERMISSION_DENIED
      await expect(
        service.proposeSolution(
          { runId: run.id, agentId: a2.id },
          { summary: 'Child trying to promote sibling', source_agent_id: a1.id },
        ),
      ).rejects.toMatchObject({ code: 'ROLE_PERMISSION_DENIED' })

      // 4. Missing, foreign-run, pruned, and missing-workspace targets fail cleanly
      await expect(
        service.proposeSolution(
          { runId: run.id, agentId: a0.id },
          { summary: 'Missing target', source_agent_id: 'a99' },
        ),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })

      await expect(
        service.proposeSolution(
          { runId: run.id, agentId: a0.id },
          { summary: 'Foreign target', source_agent_id: foreignAgent.id },
        ),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

      await expect(
        service.proposeSolution(
          { runId: run.id, agentId: a0.id },
          { summary: 'Pruned target', source_agent_id: a3Pruned.id },
        ),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

      await expect(
        service.proposeSolution(
          { runId: run.id, agentId: a0.id },
          { summary: 'Missing dir target', source_agent_id: 'a4' },
        ),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    } finally {
      store.close()
      rmSync(tmpBase, { recursive: true, force: true })
    }
  })

  it('frees max_agents slots immediately when children complete, are pruned, fail, or cancel while preserving monotonic IDs and historical records (ENG-64)', async () => {
    const store = SprawlStore.open(':memory:')
    const { run, channels } = store.createRun({
      id: 'run-live-slots',
      prompt: 'Multi-cohort live slot reuse',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: '/tmp/live-slots',
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 3,
      maxConcurrent: 3,
    })
    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Root coordinator for multi-cohort exploration',
      angle: 'Coordinate specialist cohorts',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/live-slots/a0',
      scopedChannelId: channels.rootScoped.id,
    })

    const service = new SprawlToolService({
      store,
      harnessPool: TEST_POOL,
      childIdFactory: (_parent, index) => `a${String(index + 1)}`,
    })

    try {
      // 1. Fill all 3/3 live slots (a0 + a1 + a2)
      const wave1 = await service.spawnChildren(
        { runId: run.id, agentId: a0.id },
        {
          children: [
            {
              hypothesis: 'Use lock-free ring buffer for telemetry queue',
              angle: 'Atomic head/tail cursors with cache padding',
            },
            {
              hypothesis: 'Batch WAL writes across concurrent worker transactions',
              angle: 'Group-commit coalescing flush loop',
            },
          ],
        },
      )
      expect(wave1.children.map((c) => c.id)).toEqual(['a1', 'a2'])
      expect(wave1.remainingAgentBudget).toBe(0)
      expect(store.countActiveAgents(run.id)).toBe(3)
      expect(store.countAgents(run.id)).toBe(3)

      // 2. Over-cap while all 3 agents are live still rejects with MAX_AGENTS_EXCEEDED
      await expect(
        service.spawnChildren(
          { runId: run.id, agentId: a0.id },
          {
            children: [
              {
                hypothesis: 'Replace JSON parser with SIMD tape tokenizer',
                angle: 'Vectorized structural byte indexing',
              },
            ],
          },
        ),
      ).rejects.toMatchObject({
        code: 'MAX_AGENTS_EXCEEDED',
        message: expect.stringContaining('active agents would reach 4, exceeding max_agents (3)'),
      })

      // 3. Complete a1 via complete_branch -> immediately frees 1 live slot; a3 gets fresh monotonic ID while a1 stays intact
      await service.completeBranch(
        { runId: run.id, agentId: a0.id },
        { child_agent_id: 'a1', summary: 'Ring buffer benchmarked and archived' },
      )
      expect(store.countActiveAgents(run.id)).toBe(2)

      const wave2 = await service.spawnChildren(
        { runId: run.id, agentId: a0.id },
        {
          children: [
            {
              hypothesis: 'Replace JSON parser with SIMD tape tokenizer',
              angle: 'Vectorized structural byte indexing',
            },
          ],
        },
      )
      expect(wave2.children.map((c) => c.id)).toEqual(['a3'])
      expect(wave2.remainingAgentBudget).toBe(0)
      expect(store.countActiveAgents(run.id)).toBe(3)
      expect(store.countAgents(run.id)).toBe(4)
      expect(store.getAgent('a1')?.status).toBe('completed')

      // 4. Prune a2 via prune_branch -> immediately frees 1 live slot; a4 gets fresh monotonic ID while a2 stays intact
      await service.pruneBranch(
        { runId: run.id, agentId: a0.id },
        { child_agent_id: 'a2', reason: 'Group commit added tail latency' },
      )
      expect(store.countActiveAgents(run.id)).toBe(2)

      const wave3 = await service.spawnChildren(
        { runId: run.id, agentId: a0.id },
        {
          children: [
            {
              hypothesis: 'Introduce incremental arena allocator for AST nodes',
              angle: 'Bump-pointer slab reuse per compilation unit',
            },
          ],
        },
      )
      expect(wave3.children.map((c) => c.id)).toEqual(['a4'])
      expect(wave3.remainingAgentBudget).toBe(0)
      expect(store.getAgent('a2')?.status).toBe('pruned')

      // 5. Failed and cancelled children also immediately free their slots
      store.transitionAgentStatus('a3', 'failed')
      store.transitionAgentStatus('a4', 'cancelled')
      expect(store.countActiveAgents(run.id)).toBe(1)

      const wave4 = await service.spawnChildren(
        { runId: run.id, agentId: a0.id },
        {
          children: [
            {
              hypothesis: 'Compile regex matchers into deterministic byte automata',
              angle: 'Ahead-of-time DFA table generation',
            },
            {
              hypothesis: 'Stream compressed parquet column chunks lazily',
              angle: 'Predicate pushdown row-group skipping',
            },
          ],
        },
      )
      expect(wave4.children.map((c) => c.id)).toEqual(['a5', 'a6'])
      expect(wave4.remainingAgentBudget).toBe(0)
      expect(store.countActiveAgents(run.id)).toBe(3)
      expect(store.countAgents(run.id)).toBe(7)
    } finally {
      store.close()
    }
  })
})
