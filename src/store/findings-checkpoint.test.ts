import { describe, expect, it } from 'vitest'
import {
  DEFAULT_RECENT_FINDINGS_FALLBACK_LIMIT,
  evaluateFindingsCompactionNeed,
  FINDINGS_CHECKPOINT_KIND,
  FINDINGS_COMPACTION_BYTES_THRESHOLD,
  FINDINGS_COMPACTION_ENTRY_THRESHOLD,
  findLatestFindingsCheckpoint,
  findLatestNonCheckpointFindingId,
  formatFindingsCompactionHint,
  getFindingsCheckpointSupersedesUpTo,
  isFindingsCheckpointMessage,
  selectFindingsForPromptContext,
} from '@/store/findings-checkpoint'
import type { MessageRecord } from '@/store/types'

function makeFinding(
  id: number,
  body: string,
  metadata: Readonly<Record<string, unknown>> | null = null,
  senderLabel = 'a1 (pi-default)',
): MessageRecord {
  return {
    id,
    runId: 'run-cp',
    channelId: 'ch-findings',
    senderAgentId: senderLabel.startsWith('a0') ? 'a0' : 'a1',
    senderLabel,
    body,
    metadata,
    createdAt: `2027-01-01T00:00:${String(id).padStart(2, '0')}.000Z`,
  }
}

describe('store/findings-checkpoint', () => {
  it('identifies findings_checkpoint messages and extracts supersedesUpToMessageId', () => {
    const plain = makeFinding(1, 'Plain finding')
    const checkpoint = makeFinding(
      5,
      'Distilled checkpoint through #4',
      {
        kind: FINDINGS_CHECKPOINT_KIND,
        supersedesUpToMessageId: 4,
        nonWake: true,
      },
      'a0 (agy-high)',
    )
    const snakeCaseCheckpoint = makeFinding(
      8,
      'Snake-case pointer checkpoint',
      {
        kind: FINDINGS_CHECKPOINT_KIND,
        supersedes_up_to_message_id: 7,
        nonWake: true,
      },
      'a0 (agy-high)',
    )
    const malformedCheckpoint = makeFinding(
      10,
      'Missing pointer fallback',
      { kind: FINDINGS_CHECKPOINT_KIND, nonWake: true },
      'a0 (agy-high)',
    )

    expect(isFindingsCheckpointMessage(plain)).toBe(false)
    expect(getFindingsCheckpointSupersedesUpTo(plain)).toBeNull()

    expect(isFindingsCheckpointMessage(checkpoint)).toBe(true)
    expect(getFindingsCheckpointSupersedesUpTo(checkpoint)).toBe(4)
    expect(getFindingsCheckpointSupersedesUpTo(snakeCaseCheckpoint)).toBe(7)
    expect(getFindingsCheckpointSupersedesUpTo(malformedCheckpoint)).toBe(9)
    expect(findLatestFindingsCheckpoint([plain, checkpoint, snakeCaseCheckpoint])?.id).toBe(8)
  })

  it('falls back to last-8 findings when no checkpoint exists', () => {
    const findings = Array.from({ length: 12 }, (_, idx) =>
      makeFinding(idx + 1, `Finding #${String(idx + 1)}`),
    )
    const selected = selectFindingsForPromptContext(findings)
    expect(selected.checkpoint).toBeNull()
    expect(selected.supersedesUpToMessageId).toBeNull()
    expect(selected.fallbackTruncated).toBe(true)
    expect(selected.deltaFindings).toHaveLength(DEFAULT_RECENT_FINDINGS_FALLBACK_LIMIT)
    expect(selected.deltaFindings.map((m) => m.id)).toEqual([5, 6, 7, 8, 9, 10, 11, 12])
  })

  it('returns [latest checkpoint + all findings after supersedesUpToMessageId] even across >8 delta messages and concurrent arrivals', () => {
    const findings: MessageRecord[] = [
      makeFinding(1, 'Foundational breakthrough #1: root cause in lock ordering'),
      makeFinding(2, 'Breakthrough #2: zero-copy buffer layout'),
      makeFinding(3, 'Breakthrough #3: benchmark baseline'),
      // Earlier checkpoint superseded by a later one
      makeFinding(
        4,
        'Old checkpoint through #3',
        { kind: FINDINGS_CHECKPOINT_KIND, supersedesUpToMessageId: 3, nonWake: true },
        'a0 (agy-high)',
      ),
      makeFinding(5, 'Breakthrough #5: retry jitter math'),
      // Concurrent finding #6 arrived right before a0 posted checkpoint #7 covering up to #5
      makeFinding(6, 'Concurrent finding #6 posted before checkpoint #7'),
      makeFinding(
        7,
        'Latest checkpoint distilling #1-#5 (lock ordering, zero-copy layout, baseline, retry jitter)',
        { kind: FINDINGS_CHECKPOINT_KIND, supersedesUpToMessageId: 5, nonWake: true },
        'a0 (agy-high)',
      ),
      ...Array.from({ length: 10 }, (_, idx) =>
        makeFinding(8 + idx, `Post-checkpoint delta finding #${String(8 + idx)}`),
      ),
    ]

    const selected = selectFindingsForPromptContext(findings)
    expect(selected.checkpoint?.id).toBe(7)
    expect(selected.supersedesUpToMessageId).toBe(5)
    expect(selected.fallbackTruncated).toBe(false)
    // Includes concurrent #6 AND all 10 post-checkpoint findings (#8..#17), excluding #1..#5 and checkpoints #4,#7
    expect(selected.deltaFindings.map((m) => m.id)).toEqual([
      6, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
    ])
  })

  it('triggers compaction hint when uncompacted entries exceed 12 or bytes exceed 16 KB, and resets after checkpoint', () => {
    const twelveSmall = Array.from({ length: FINDINGS_COMPACTION_ENTRY_THRESHOLD }, (_, idx) =>
      makeFinding(idx + 1, `Small finding ${String(idx + 1)}`),
    )
    const atBoundary = evaluateFindingsCompactionNeed(twelveSmall)
    expect(atBoundary.shouldCompact).toBe(false)
    expect(formatFindingsCompactionHint(atBoundary)).toBeNull()

    const thirteenSmall = [...twelveSmall, makeFinding(13, 'Finding 13 crosses entry threshold')]
    const crossedEntries = evaluateFindingsCompactionNeed(thirteenSmall)
    expect(crossedEntries.shouldCompact).toBe(true)
    expect(crossedEntries.uncompactedCount).toBe(13)
    expect(crossedEntries.latestFindingMessageId).toBe(13)
    const hint = formatFindingsCompactionHint(crossedEntries)
    expect(hint).toContain('findings_checkpoint')
    expect(hint).toContain('supersedesUpToMessageId: 13')
    expect(hint).toContain('nonWake: true')

    // Once a0 posts checkpoint superseding through #13, compaction is no longer needed
    const afterCheckpoint = [
      ...thirteenSmall,
      makeFinding(
        14,
        'Compacted summary of #1-#13',
        { kind: FINDINGS_CHECKPOINT_KIND, supersedesUpToMessageId: 13, nonWake: true },
        'a0 (agy-high)',
      ),
    ]
    const postCp = evaluateFindingsCompactionNeed(afterCheckpoint)
    expect(postCp.shouldCompact).toBe(false)
    expect(postCp.uncompactedCount).toBe(0)
    expect(formatFindingsCompactionHint(postCp)).toBeNull()

    // Large payload (> 16 KB) after checkpoint triggers compaction hint again
    const largeBody = 'x'.repeat(FINDINGS_COMPACTION_BYTES_THRESHOLD + 256)
    const afterLargeDelta = [...afterCheckpoint, makeFinding(15, largeBody)]
    const crossedBytes = evaluateFindingsCompactionNeed(afterLargeDelta)
    expect(crossedBytes.shouldCompact).toBe(true)
    expect(crossedBytes.uncompactedCount).toBe(1)
    expect(crossedBytes.latestFindingMessageId).toBe(15)
    expect(formatFindingsCompactionHint(crossedBytes)).toContain('supersedesUpToMessageId: 15')
  })

  it('defensively clamps out-of-range supersedesUpToMessageId below checkpoint.id so future findings are never hidden', () => {
    const f1 = makeFinding(1, 'Early finding #1')
    const badCheckpoint = makeFinding(
      2,
      'Checkpoint with future supersedesUpToMessageId',
      {
        kind: FINDINGS_CHECKPOINT_KIND,
        supersedesUpToMessageId: 999,
        nonWake: true,
      },
      'a0 (agy-high)',
    )
    const selfPointerCheckpoint = makeFinding(
      2,
      'Checkpoint pointing to itself',
      {
        kind: FINDINGS_CHECKPOINT_KIND,
        supersedesUpToMessageId: 2,
        nonWake: true,
      },
      'a0 (agy-high)',
    )
    const idOneCheckpoint = makeFinding(
      1,
      'Checkpoint at message id 1',
      {
        kind: FINDINGS_CHECKPOINT_KIND,
        supersedesUpToMessageId: 50,
        nonWake: true,
      },
      'a0 (agy-high)',
    )
    const f3 = makeFinding(3, 'Post-checkpoint finding #3')
    const f4 = makeFinding(4, 'Post-checkpoint finding #4')

    expect(getFindingsCheckpointSupersedesUpTo(badCheckpoint)).toBe(1)
    expect(getFindingsCheckpointSupersedesUpTo(selfPointerCheckpoint)).toBe(1)
    expect(getFindingsCheckpointSupersedesUpTo(idOneCheckpoint)).toBe(0)

    const selected = selectFindingsForPromptContext([f1, badCheckpoint, f3, f4])
    expect(selected.checkpoint?.id).toBe(2)
    expect(selected.supersedesUpToMessageId).toBe(1)
    expect(selected.deltaFindings.map((m) => m.id)).toEqual([3, 4])

    const compaction = evaluateFindingsCompactionNeed([f1, badCheckpoint, f3, f4])
    expect(compaction.uncompactedCount).toBe(2)
    expect(compaction.latestFindingMessageId).toBe(4)
    expect(findLatestNonCheckpointFindingId([f1, badCheckpoint])).toBe(1)
    expect(findLatestNonCheckpointFindingId([badCheckpoint])).toBeNull()
  })
})
