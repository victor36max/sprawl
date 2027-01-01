import { describe, expect, it } from 'vitest'
import {
  buildPostedDeadEndMetadata,
  buildPrunedDeadEndMetadata,
  collectRunPriorDeadEnds,
  DEFAULT_DEAD_END_REOPEN_IF,
  formatDeadEndAntiPheromoneRule,
  hasStructuredDeadEndMetadata,
  mergeDeadEndMetadata,
  normalizeDeadEndId,
  parseDeadEndMetadata,
} from '@/store/dead-ends'
import type { MessageRecord } from '@/store/types'

function makeMessage(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    id: 42,
    runId: 'run-1',
    channelId: 'ch-dead-ends',
    senderAgentId: 'a1',
    senderLabel: 'a1 (agy)',
    body: 'Static slab allocator regressed p99 tail latency',
    metadata: null,
    createdAt: '2026-12-30T10:00:00.000Z',
    ...overrides,
  }
}

describe('store/dead-ends', () => {
  it('normalizes dead-end IDs across numeric, #-prefixed, and string identifiers', () => {
    expect(normalizeDeadEndId(42)).toBe('42')
    expect(normalizeDeadEndId('42')).toBe('42')
    expect(normalizeDeadEndId('#42')).toBe('42')
    expect(normalizeDeadEndId('  #17  ')).toBe('17')
    expect(normalizeDeadEndId(' a1.2 ')).toBe('a1.2')
  })

  it('builds structured prune metadata with explicit fields and backward-compatible defaults', () => {
    const explicit = buildPrunedDeadEndMetadata({
      target: {
        id: 'a1.1',
        hypothesis: 'Use static slab allocator for request buffers',
        angle: 'Fixed 4KB contiguous slab ring',
      },
      prunedAgentIds: ['a1.1', 'a1.1.1'],
      reason: 'Tail latency regressed at 64 concurrency',
      rootCause: 'Head-of-line blocking on fixed slab exhaustion',
      evidence: 'bench/slab.test.ts failed p99=84ms > 20ms',
      reopenIf: 'Dynamic slab spillover or max concurrency <= 16',
    })

    expect(explicit).toEqual({
      hypothesis: 'Use static slab allocator for request buffers',
      angle: 'Fixed 4KB contiguous slab ring',
      rootCause: 'Head-of-line blocking on fixed slab exhaustion',
      evidence: 'bench/slab.test.ts failed p99=84ms > 20ms',
      reopenIf: 'Dynamic slab spillover or max concurrency <= 16',
      targetAgentId: 'a1.1',
      prunedAgentIds: ['a1.1', 'a1.1.1'],
      source: 'prune_branch',
    })

    const defaulted = buildPrunedDeadEndMetadata({
      target: {
        id: 'a2',
        hypothesis: 'Rewrite parser using backtracking regexes',
        angle: '',
      },
      prunedAgentIds: ['a2'],
      reason: 'Catastrophic backtracking on nested JSON',
      source: 'manual_prune',
    })

    expect(defaulted).toEqual({
      hypothesis: 'Rewrite parser using backtracking regexes',
      rootCause: 'Catastrophic backtracking on nested JSON',
      reopenIf: DEFAULT_DEAD_END_REOPEN_IF,
      targetAgentId: 'a2',
      prunedAgentIds: ['a2'],
      source: 'manual_prune',
    })
  })

  it('builds and merges posted dead-end metadata from explicit args, metadata, and prose body', () => {
    const posted = buildPostedDeadEndMetadata({
      body: 'Bloom filter precheck rejects valid keys at 1M entries',
      rootCause: '10-bit hash window saturated past 12% load factor',
      evidence: 'src/cache.test.ts:118 false-positive rate 19.4%',
      reopenIf: 'Memory budget increases past 256MB for wider bitset',
      existingMetadata: { extra: 'keep' },
    })

    expect(posted).toEqual({
      hypothesis: 'Bloom filter precheck rejects valid keys at 1M entries',
      rootCause: '10-bit hash window saturated past 12% load factor',
      evidence: 'src/cache.test.ts:118 false-positive rate 19.4%',
      reopenIf: 'Memory budget increases past 256MB for wider bitset',
      source: 'post_message',
    })

    const merged = mergeDeadEndMetadata({ extra: 'keep' }, posted)
    expect(merged).toEqual({ extra: 'keep', deadEnd: posted })

    const fallbackFromBody = buildPostedDeadEndMetadata({
      body: [
        '[Dead-End] Redis pubsub event fanout',
        'Root Cause: Dropped notifications during reconnect storm',
        'Evidence: integration/pubsub.test.ts timeout after 5s',
        'Reopen If: Redis Streams consumer groups replace pubsub',
      ].join('\n'),
    })
    expect(fallbackFromBody).toEqual({
      hypothesis: 'Redis pubsub event fanout',
      rootCause: 'Dropped notifications during reconnect storm',
      evidence: 'integration/pubsub.test.ts timeout after 5s',
      reopenIf: 'Redis Streams consumer groups replace pubsub',
      source: 'post_message',
    })
  })

  it('parses both structured and legacy unstructured #dead-ends messages safely', () => {
    const legacyPrune = makeMessage({
      id: 7,
      body: [
        '[Pruned Branch] a1.2 (pruned by a1)',
        'Hypothesis: Use global mutex around WAL writer',
        'Angle: Single-lock serialized writes',
        'Reason: Lock contention stalled parallel workers',
        'Pruned agents (1): a1.2',
      ].join('\n'),
      metadata: {
        type: 'branch_pruned',
        targetAgentId: 'a1.2',
        prunedAgentIds: ['a1.2'],
        reason: 'Lock contention stalled parallel workers',
      },
    })

    expect(hasStructuredDeadEndMetadata(legacyPrune)).toBe(true)
    expect(parseDeadEndMetadata(legacyPrune)).toEqual({
      hypothesis: 'Use global mutex around WAL writer',
      angle: 'Single-lock serialized writes',
      rootCause: 'Lock contention stalled parallel workers',
      reopenIf: DEFAULT_DEAD_END_REOPEN_IF,
      targetAgentId: 'a1.2',
      prunedAgentIds: ['a1.2'],
      source: 'prune_branch',
    })

    const plainProse = makeMessage({
      id: 8,
      body: 'Switching to polling loop spikes idle CPU usage to 40%',
      metadata: null,
    })
    expect(hasStructuredDeadEndMetadata(plainProse)).toBe(false)
    expect(parseDeadEndMetadata(plainProse)).toEqual({
      hypothesis: 'Switching to polling loop spikes idle CPU usage to 40%',
      rootCause: 'Switching to polling loop spikes idle CPU usage to 40%',
      reopenIf: DEFAULT_DEAD_END_REOPEN_IF,
      source: 'post_message',
    })
  })

  it('collects run-wide prior dead-ends linking pruned descendants and orphan pruned agents', () => {
    const deadEndMsg = makeMessage({
      id: 19,
      metadata: {
        type: 'branch_pruned',
        deadEnd: {
          hypothesis: 'Static slab pool for request frames',
          angle: 'Preallocated contiguous arena',
          rootCause: 'OOM under 64 concurrent requests',
          evidence: 'bench/mem.test.ts OOM',
          reopenIf: 'Host memory limit >= 16GB',
          targetAgentId: 'a1',
          prunedAgentIds: ['a1', 'a1.1'],
          source: 'prune_branch',
        },
      },
    })

    const prior = collectRunPriorDeadEnds({
      deadEndMessages: [deadEndMsg],
      prunedAgents: [
        {
          id: 'a1',
          hypothesis: 'Static slab pool for request frames',
          angle: 'Preallocated contiguous arena',
        },
        {
          id: 'a1.1',
          hypothesis: 'Hugepage mmap backing for slab frames',
          angle: 'Linux MAP_HUGETLB allocation',
        },
        {
          id: 'a3',
          hypothesis: 'Disable WAL fsync for throughput',
          angle: 'PRAGMA synchronous=OFF',
        },
      ],
    })

    // a1 is covered by message #19 (no duplicate), a1.1 is linked to message #19, a3 is an orphan pruned agent
    expect(prior).toHaveLength(3)
    expect(prior[0]).toMatchObject({
      id: '19',
      messageId: 19,
      targetAgentId: 'a1',
      reopenIf: 'Host memory limit >= 16GB',
    })
    expect(prior[1]).toMatchObject({
      id: '19',
      messageId: 19,
      targetAgentId: 'a1.1',
      hypothesis: 'Hugepage mmap backing for slab frames',
      reopenIf: 'Host memory limit >= 16GB',
    })
    expect(prior[2]).toMatchObject({
      id: 'a3',
      targetAgentId: 'a3',
      hypothesis: 'Disable WAL fsync for throughput',
      reopenIf: DEFAULT_DEAD_END_REOPEN_IF,
      source: 'pruned_agent',
    })
  })

  it('formats constructive anti-pheromone rules for prompts', () => {
    const structured = makeMessage({
      id: 23,
      senderLabel: 'a0 (agy)',
      metadata: {
        deadEnd: {
          hypothesis: 'Static slab pool',
          rootCause: 'Tail queueing at 64 concurrent requests',
          evidence: 'p99=92ms in bench/slab.ts',
          reopenIf: 'Adaptive spill queue is added',
          source: 'prune_branch',
        },
      },
    })

    expect(formatDeadEndAntiPheromoneRule(structured)).toBe(
      '- [#23 · a0 (agy)] Avoid Static slab pool — Root cause: Tail queueing at 64 concurrent requests — Evidence: p99=92ms in bench/slab.ts — Reopen ONLY if: Adaptive spill queue is added',
    )

    const unstructured = makeMessage({
      id: 24,
      senderLabel: 'a2 (pi)',
      body: 'Regex tokenizer\nfailed on escaped quotes',
      metadata: null,
    })

    expect(formatDeadEndAntiPheromoneRule(unstructured)).toBe(
      `- [#24 · a2 (pi)] Avoid Regex tokenizer — Root cause: Regex tokenizer failed on escaped quotes — Evidence: none cited — Reopen ONLY if: ${DEFAULT_DEAD_END_REOPEN_IF}`,
    )
  })
})
