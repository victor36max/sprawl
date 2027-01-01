import type { MessageRecord } from '@/store/types'

export const FINDINGS_CHECKPOINT_KIND = 'findings_checkpoint' as const
export const FINDINGS_COMPACTION_ENTRY_THRESHOLD = 12
export const FINDINGS_COMPACTION_BYTES_THRESHOLD = 16_384
export const DEFAULT_RECENT_FINDINGS_FALLBACK_LIMIT = 8

export interface FindingsCheckpointMetadata {
  readonly kind: typeof FINDINGS_CHECKPOINT_KIND
  readonly supersedesUpToMessageId: number
  readonly nonWake: true
}

export interface SelectedFindingsContext {
  readonly checkpoint: MessageRecord | null
  readonly supersedesUpToMessageId: number | null
  readonly deltaFindings: readonly MessageRecord[]
  readonly fallbackTruncated: boolean
}

export interface FindingsCompactionThresholds {
  readonly maxEntries?: number
  readonly maxBytes?: number
}

export interface FindingsCompactionEvaluation {
  readonly shouldCompact: boolean
  readonly latestCheckpoint: MessageRecord | null
  readonly uncompactedCount: number
  readonly uncompactedBytes: number
  readonly totalFindingsCount: number
  readonly latestFindingMessageId: number | null
}

function readPositiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
}

export function isFindingsCheckpointMessage(message: Pick<MessageRecord, 'metadata'>): boolean {
  return message.metadata?.['kind'] === FINDINGS_CHECKPOINT_KIND
}

/**
 * Extracts `supersedesUpToMessageId` from a `findings_checkpoint` message, defensively
 * clamped strictly below `message.id` (`Math.max(0, message.id - 1)`) so a malformed or
 * out-of-range pointer can never hide post-checkpoint `#findings`.
 * Falls back to `message.id - 1` (if positive) only for malformed historical rows
 * that carry `kind === 'findings_checkpoint'` without a valid numeric pointer.
 */
export function getFindingsCheckpointSupersedesUpTo(
  message: Pick<MessageRecord, 'id' | 'metadata'>,
): number | null {
  if (!isFindingsCheckpointMessage(message)) {
    return null
  }
  const maxValidSupersedesId = message.id > 1 ? message.id - 1 : 0
  const meta = message.metadata
  const explicit =
    readPositiveInteger(meta?.['supersedesUpToMessageId']) ??
    readPositiveInteger(meta?.['supersedes_up_to_message_id'])
  if (explicit !== null) {
    return Math.min(explicit, maxValidSupersedesId)
  }
  return maxValidSupersedesId
}

/**
 * Returns the highest message ID among non-checkpoint `#findings` entries, or `null`
 * if the channel contains no non-checkpoint findings.
 */
export function findLatestNonCheckpointFindingId(
  findings: readonly MessageRecord[],
): number | null {
  for (let i = findings.length - 1; i >= 0; i -= 1) {
    const msg = findings[i]
    if (msg !== undefined && !isFindingsCheckpointMessage(msg)) {
      return msg.id
    }
  }
  return null
}

/**
 * Finds the latest (highest-ID) `findings_checkpoint` message in chronological `#findings` history.
 */
export function findLatestFindingsCheckpoint(
  findings: readonly MessageRecord[],
): MessageRecord | null {
  let latest: MessageRecord | null = null
  for (const msg of findings) {
    if (!isFindingsCheckpointMessage(msg)) {
      continue
    }
    if (latest === null || msg.id > latest.id) {
      latest = msg
    }
  }
  return latest
}

/**
 * Selects `#findings` entries for worker/lead/synthesizer prompt injection:
 * - When a `findings_checkpoint` exists, returns `[latest checkpoint + all non-checkpoint findings
 *   with id > supersedesUpToMessageId]` so early foundational breakthroughs are never silently
 *   dropped on deep or follow-up spawns.
 * - When no checkpoint exists, falls back to slicing the last `fallbackLimit` (default 8) entries.
 */
export function selectFindingsForPromptContext(
  findings: readonly MessageRecord[],
  fallbackLimit: number = DEFAULT_RECENT_FINDINGS_FALLBACK_LIMIT,
): SelectedFindingsContext {
  const checkpoint = findLatestFindingsCheckpoint(findings)
  if (checkpoint === null) {
    const safeLimit = Math.max(0, Math.floor(fallbackLimit))
    const sliced = safeLimit === 0 ? [] : findings.slice(-safeLimit)
    return {
      checkpoint: null,
      supersedesUpToMessageId: null,
      deltaFindings: sliced,
      fallbackTruncated: findings.length > sliced.length,
    }
  }

  const rawSupersedesUpTo = getFindingsCheckpointSupersedesUpTo(checkpoint) ?? 0
  const maxValidSupersedesId = checkpoint.id > 1 ? checkpoint.id - 1 : 0
  const supersedesUpTo = Math.min(rawSupersedesUpTo, maxValidSupersedesId)
  const deltaFindings = findings.filter(
    (msg) =>
      msg.id > supersedesUpTo && msg.id !== checkpoint.id && !isFindingsCheckpointMessage(msg),
  )

  return {
    checkpoint,
    supersedesUpToMessageId: supersedesUpTo,
    deltaFindings,
    fallbackTruncated: false,
  }
}

/**
 * Evaluates whether `#findings` has crossed the compaction threshold (> 12 uncompacted entries
 * or > 16 KB of uncompacted body bytes since the latest checkpoint) so `a0` receives a subtle
 * compaction hint without nagging immediately after a checkpoint is posted.
 */
export function evaluateFindingsCompactionNeed(
  findings: readonly MessageRecord[],
  thresholds: FindingsCompactionThresholds = {},
): FindingsCompactionEvaluation {
  const maxEntries = thresholds.maxEntries ?? FINDINGS_COMPACTION_ENTRY_THRESHOLD
  const maxBytes = thresholds.maxBytes ?? FINDINGS_COMPACTION_BYTES_THRESHOLD

  const latestCheckpoint = findLatestFindingsCheckpoint(findings)
  const supersedesUpTo =
    latestCheckpoint !== null ? (getFindingsCheckpointSupersedesUpTo(latestCheckpoint) ?? 0) : 0

  const uncompacted =
    latestCheckpoint !== null
      ? findings.filter(
          (msg) =>
            msg.id > supersedesUpTo &&
            msg.id !== latestCheckpoint.id &&
            !isFindingsCheckpointMessage(msg),
        )
      : findings.filter((msg) => !isFindingsCheckpointMessage(msg))

  let uncompactedBytes = 0
  for (const msg of uncompacted) {
    uncompactedBytes += Buffer.byteLength(msg.body, 'utf8')
  }

  const latestFindingMessageId = findLatestNonCheckpointFindingId(findings)

  const shouldCompact =
    uncompacted.length > 0 && (uncompacted.length > maxEntries || uncompactedBytes > maxBytes)

  return {
    shouldCompact,
    latestCheckpoint,
    uncompactedCount: uncompacted.length,
    uncompactedBytes,
    totalFindingsCount: findings.length,
    latestFindingMessageId,
  }
}

/**
 * Formats a concise, optional hint for root lead `a0` when `#findings` crosses the compaction
 * threshold. Returns `null` when compaction is not currently needed.
 */
export function formatFindingsCompactionHint(
  evaluation: FindingsCompactionEvaluation,
): string | null {
  if (!evaluation.shouldCompact || evaluation.latestFindingMessageId === null) {
    return null
  }
  const kb = (evaluation.uncompactedBytes / 1_024).toFixed(1)
  const upToId = evaluation.latestFindingMessageId
  return `Compaction hint: \`#findings\` has ${String(evaluation.uncompactedCount)} uncompacted entries (~${kb} KB). To keep context crisp for newly spawned branches, you may optionally post a compaction checkpoint to \`"findings"\` with \`metadata: { kind: "findings_checkpoint", supersedesUpToMessageId: ${String(upToId)}, nonWake: true }\` distilling all key breakthroughs through \`#${String(upToId)}\` (full immutable history remains preserved in SQLite and \`[2] Findings\`).`
}
