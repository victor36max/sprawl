import type { AgentRecord, MessageRecord } from '@/store/types'

export const DEFAULT_DEAD_END_REOPEN_IF =
  'New evidence or changed constraints invalidate the recorded root cause'

export type DeadEndSource = 'prune_branch' | 'manual_prune' | 'post_message' | 'human'

export interface DeadEndMetadata {
  readonly hypothesis: string
  readonly angle?: string
  readonly rootCause: string
  readonly evidence?: string
  readonly reopenIf: string
  readonly targetAgentId?: string
  readonly prunedAgentIds?: readonly string[]
  readonly source: DeadEndSource
}

export interface DeadEndOverrideRecord {
  readonly childAgentId: string
  readonly deadEndId: string
  readonly deadEndMessageId?: number
  readonly overrideReason: string
  readonly reopenIf?: string
}

export interface PriorDeadEnd {
  /** Canonical identifier: stringified `#dead-ends` message ID (e.g. "42"), or pruned agent ID when no message exists. */
  readonly id: string
  readonly messageId?: number
  readonly hypothesis: string
  readonly angle?: string
  readonly rootCause?: string
  readonly evidence?: string
  readonly reopenIf: string
  readonly targetAgentId?: string
  readonly prunedAgentIds?: readonly string[]
  readonly source: DeadEndSource | 'pruned_agent'
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function normalizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  const items = value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  return items.length > 0 ? items : undefined
}

function collapseInlineText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function extractLabeledFieldFromBody(body: string, labels: readonly string[]): string | undefined {
  const lines = body.split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    for (const label of labels) {
      const prefix = `${label}:`
      if (line.toLowerCase().startsWith(prefix.toLowerCase())) {
        const value = line.slice(prefix.length).trim()
        if (value.length > 0) {
          return value
        }
      }
    }
  }
  return undefined
}

function extractHeadlineFromBody(body: string): string {
  const explicitHypothesis = extractLabeledFieldFromBody(body, ['Hypothesis'])
  if (explicitHypothesis !== undefined) {
    return explicitHypothesis
  }

  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

  for (const line of lines) {
    if (/^\[(?:Pruned Branch|Manual Prune)\]/i.test(line)) {
      continue
    }
    const stripped = line.replace(/^\[Dead[- ]End\]\s*/i, '').trim()
    if (stripped.length > 0) {
      return stripped
    }
  }

  return collapseInlineText(body)
}

/**
 * Normalizes a dead-end reference (numeric message ID, "#42", "42", or pruned agent ID)
 * to its canonical string identifier for override matching.
 */
export function normalizeDeadEndId(raw: string | number): string {
  if (typeof raw === 'number') {
    return String(raw)
  }
  const trimmed = raw.trim()
  if (trimmed.startsWith('#')) {
    return trimmed.slice(1).trim()
  }
  return trimmed
}

/**
 * Builds structured `metadata.deadEnd` for `prune_branch` and manual TUI prunes,
 * backfilling sensible defaults from `target.hypothesis` and `reason`.
 */
export function buildPrunedDeadEndMetadata(params: {
  readonly target: Pick<AgentRecord, 'id' | 'hypothesis' | 'angle'>
  readonly prunedAgentIds: readonly string[]
  readonly reason: string
  readonly rootCause?: string
  readonly evidence?: string
  readonly reopenIf?: string
  readonly source?: 'prune_branch' | 'manual_prune'
}): DeadEndMetadata {
  const hypothesis = params.target.hypothesis.trim() || `Branch ${params.target.id}`
  const angle = normalizeOptionalString(params.target.angle)
  const rootCause = normalizeOptionalString(params.rootCause) ?? params.reason.trim()
  const evidence = normalizeOptionalString(params.evidence)
  const reopenIf = normalizeOptionalString(params.reopenIf) ?? DEFAULT_DEAD_END_REOPEN_IF
  const prunedAgentIds = params.prunedAgentIds.map((id) => id.trim()).filter((id) => id.length > 0)

  return {
    hypothesis,
    ...(angle !== undefined ? { angle } : {}),
    rootCause,
    ...(evidence !== undefined ? { evidence } : {}),
    reopenIf,
    targetAgentId: params.target.id,
    ...(prunedAgentIds.length > 0 ? { prunedAgentIds } : {}),
    source: params.source ?? 'prune_branch',
  }
}

/**
 * Builds structured `metadata.deadEnd` for `post_message` targeting `#dead-ends`,
 * merging explicit tool arguments over any caller-supplied `metadata.deadEnd` and
 * backfilling sensible defaults from `body`.
 */
export function buildPostedDeadEndMetadata(params: {
  readonly body: string
  readonly rootCause?: string
  readonly evidence?: string
  readonly reopenIf?: string
  readonly existingMetadata?: Readonly<Record<string, unknown>> | null
}): DeadEndMetadata {
  const rawExisting = isPlainRecord(params.existingMetadata?.['deadEnd'])
    ? params.existingMetadata['deadEnd']
    : undefined

  const hypothesis =
    normalizeOptionalString(rawExisting?.['hypothesis']) ??
    normalizeOptionalString(params.existingMetadata?.['hypothesis']) ??
    extractHeadlineFromBody(params.body)
  const angle =
    normalizeOptionalString(rawExisting?.['angle']) ??
    normalizeOptionalString(params.existingMetadata?.['angle']) ??
    extractLabeledFieldFromBody(params.body, ['Angle'])
  const rootCause =
    normalizeOptionalString(params.rootCause) ??
    normalizeOptionalString(rawExisting?.['rootCause']) ??
    normalizeOptionalString(rawExisting?.['root_cause']) ??
    extractLabeledFieldFromBody(params.body, ['Root Cause', 'Root cause', 'Reason']) ??
    collapseInlineText(params.body)
  const evidence =
    normalizeOptionalString(params.evidence) ??
    normalizeOptionalString(rawExisting?.['evidence']) ??
    extractLabeledFieldFromBody(params.body, ['Evidence'])
  const reopenIf =
    normalizeOptionalString(params.reopenIf) ??
    normalizeOptionalString(rawExisting?.['reopenIf']) ??
    normalizeOptionalString(rawExisting?.['reopen_if']) ??
    extractLabeledFieldFromBody(params.body, ['Reopen If', 'Reopen if', 'Reopen ONLY if']) ??
    DEFAULT_DEAD_END_REOPEN_IF

  const targetAgentId =
    normalizeOptionalString(rawExisting?.['targetAgentId']) ??
    normalizeOptionalString(params.existingMetadata?.['targetAgentId'])
  const prunedAgentIds =
    normalizeStringArray(rawExisting?.['prunedAgentIds']) ??
    normalizeStringArray(params.existingMetadata?.['prunedAgentIds'])

  return {
    hypothesis,
    ...(angle !== undefined ? { angle } : {}),
    rootCause,
    ...(evidence !== undefined ? { evidence } : {}),
    reopenIf,
    ...(targetAgentId !== undefined ? { targetAgentId } : {}),
    ...(prunedAgentIds !== undefined ? { prunedAgentIds } : {}),
    source: 'post_message',
  }
}

/**
 * Builds structured `metadata.deadEnd` for user-authored `/dead-end <text>` whiteboard notes
 * so the cross-tree `#dead-ends` diversity guard automatically enforces human constraints.
 */
export function buildHumanDeadEndMetadata(text: string): DeadEndMetadata {
  const trimmed = text.trim()
  const hypothesis = extractHeadlineFromBody(trimmed)
  const angle = extractLabeledFieldFromBody(trimmed, ['Angle'])
  const rootCause =
    extractLabeledFieldFromBody(trimmed, ['Root Cause', 'Root cause', 'Reason']) ??
    collapseInlineText(trimmed)
  const evidence = extractLabeledFieldFromBody(trimmed, ['Evidence'])
  const reopenIf =
    extractLabeledFieldFromBody(trimmed, ['Reopen If', 'Reopen if', 'Reopen ONLY if']) ??
    DEFAULT_DEAD_END_REOPEN_IF

  return {
    hypothesis,
    ...(angle !== undefined ? { angle } : {}),
    rootCause,
    ...(evidence !== undefined ? { evidence } : {}),
    reopenIf,
    source: 'human',
  }
}

export function mergeDeadEndMetadata(
  existingMetadata: Readonly<Record<string, unknown>> | null | undefined,
  deadEnd: DeadEndMetadata,
): Record<string, unknown> {
  return {
    ...existingMetadata,
    deadEnd,
  }
}

function parseSource(rawSource: unknown, metaType: unknown): DeadEndSource {
  if (
    rawSource === 'prune_branch' ||
    rawSource === 'manual_prune' ||
    rawSource === 'post_message' ||
    rawSource === 'human'
  ) {
    return rawSource
  }
  if (metaType === 'branch_pruned') {
    return 'prune_branch'
  }
  if (metaType === 'manual_prune') {
    return 'manual_prune'
  }
  if (metaType === 'human_dead_end') {
    return 'human'
  }
  return 'post_message'
}

/**
 * Parses `metadata.deadEnd` from a `#dead-ends` message, gracefully backfilling
 * sensible defaults for legacy unstructured `#dead-ends` messages (zero migration needed).
 */
export function parseDeadEndMetadata(
  message: Pick<MessageRecord, 'id' | 'body' | 'metadata'>,
): DeadEndMetadata {
  const meta = message.metadata
  const raw = isPlainRecord(meta?.['deadEnd']) ? meta['deadEnd'] : undefined

  const hypothesis =
    normalizeOptionalString(raw?.['hypothesis']) ??
    normalizeOptionalString(meta?.['hypothesis']) ??
    extractHeadlineFromBody(message.body)

  const angle =
    normalizeOptionalString(raw?.['angle']) ??
    normalizeOptionalString(meta?.['angle']) ??
    extractLabeledFieldFromBody(message.body, ['Angle'])

  const rootCause =
    normalizeOptionalString(raw?.['rootCause']) ??
    normalizeOptionalString(raw?.['root_cause']) ??
    normalizeOptionalString(meta?.['reason']) ??
    extractLabeledFieldFromBody(message.body, ['Root Cause', 'Root cause', 'Reason']) ??
    collapseInlineText(message.body)

  const evidence =
    normalizeOptionalString(raw?.['evidence']) ??
    extractLabeledFieldFromBody(message.body, ['Evidence'])

  const reopenIf =
    normalizeOptionalString(raw?.['reopenIf']) ??
    normalizeOptionalString(raw?.['reopen_if']) ??
    extractLabeledFieldFromBody(message.body, ['Reopen If', 'Reopen if', 'Reopen ONLY if']) ??
    DEFAULT_DEAD_END_REOPEN_IF

  const targetAgentId =
    normalizeOptionalString(raw?.['targetAgentId']) ??
    normalizeOptionalString(meta?.['targetAgentId'])

  const prunedAgentIds =
    normalizeStringArray(raw?.['prunedAgentIds']) ?? normalizeStringArray(meta?.['prunedAgentIds'])

  const source = parseSource(raw?.['source'], meta?.['type'])

  return {
    hypothesis,
    ...(angle !== undefined ? { angle } : {}),
    rootCause,
    ...(evidence !== undefined ? { evidence } : {}),
    reopenIf,
    ...(targetAgentId !== undefined ? { targetAgentId } : {}),
    ...(prunedAgentIds !== undefined ? { prunedAgentIds } : {}),
    source,
  }
}

/**
 * Checks whether a `#dead-ends` message explicitly carries structured dead-end fields
 * (`metadata.deadEnd` or legacy prune metadata/fields) worth rendering as labeled sections.
 */
export function hasStructuredDeadEndMetadata(message: Pick<MessageRecord, 'metadata'>): boolean {
  const meta = message.metadata
  if (!meta) {
    return false
  }
  if (isPlainRecord(meta['deadEnd'])) {
    return true
  }
  return meta['type'] === 'branch_pruned' || meta['type'] === 'manual_prune'
}

/**
 * Builds the complete run-wide set of prior dead-ends (from `#dead-ends` messages
 * and pruned branches across the entire run, including earlier follow-up waves) for
 * cross-tree diversity guarding.
 */
export function collectRunPriorDeadEnds(params: {
  readonly deadEndMessages: readonly MessageRecord[]
  readonly prunedAgents?: readonly Pick<AgentRecord, 'id' | 'hypothesis' | 'angle'>[]
}): PriorDeadEnd[] {
  const entries: PriorDeadEnd[] = []
  const coveredTargetAgentIds = new Set<string>()
  const messageByPrunedAgentId = new Map<
    string,
    { readonly messageId: number; readonly deadEnd: DeadEndMetadata }
  >()

  for (const msg of params.deadEndMessages) {
    const deadEnd = parseDeadEndMetadata(msg)
    if (deadEnd.hypothesis.trim().length === 0) {
      continue
    }
    const id = String(msg.id)
    entries.push({
      id,
      messageId: msg.id,
      hypothesis: deadEnd.hypothesis,
      ...(deadEnd.angle !== undefined ? { angle: deadEnd.angle } : {}),
      rootCause: deadEnd.rootCause,
      ...(deadEnd.evidence !== undefined ? { evidence: deadEnd.evidence } : {}),
      reopenIf: deadEnd.reopenIf,
      ...(deadEnd.targetAgentId !== undefined ? { targetAgentId: deadEnd.targetAgentId } : {}),
      ...(deadEnd.prunedAgentIds !== undefined ? { prunedAgentIds: deadEnd.prunedAgentIds } : {}),
      source: deadEnd.source,
    })

    if (deadEnd.targetAgentId !== undefined) {
      coveredTargetAgentIds.add(deadEnd.targetAgentId)
      messageByPrunedAgentId.set(deadEnd.targetAgentId, { messageId: msg.id, deadEnd })
    }
    if (deadEnd.prunedAgentIds !== undefined) {
      for (const prunedId of deadEnd.prunedAgentIds) {
        if (!messageByPrunedAgentId.has(prunedId)) {
          messageByPrunedAgentId.set(prunedId, { messageId: msg.id, deadEnd })
        }
      }
    }
  }

  for (const agent of params.prunedAgents ?? []) {
    if (coveredTargetAgentIds.has(agent.id)) {
      continue
    }
    const hypothesis = agent.hypothesis.trim()
    if (hypothesis.length === 0) {
      continue
    }
    const angle = normalizeOptionalString(agent.angle)
    const linked = messageByPrunedAgentId.get(agent.id)
    if (linked !== undefined) {
      entries.push({
        id: String(linked.messageId),
        messageId: linked.messageId,
        hypothesis,
        ...(angle !== undefined ? { angle } : {}),
        rootCause: linked.deadEnd.rootCause,
        ...(linked.deadEnd.evidence !== undefined ? { evidence: linked.deadEnd.evidence } : {}),
        reopenIf: linked.deadEnd.reopenIf,
        targetAgentId: agent.id,
        ...(linked.deadEnd.prunedAgentIds !== undefined
          ? { prunedAgentIds: linked.deadEnd.prunedAgentIds }
          : { prunedAgentIds: [agent.id] }),
        source: linked.deadEnd.source,
      })
    } else {
      entries.push({
        id: agent.id,
        hypothesis,
        ...(angle !== undefined ? { angle } : {}),
        reopenIf: DEFAULT_DEAD_END_REOPEN_IF,
        targetAgentId: agent.id,
        prunedAgentIds: [agent.id],
        source: 'pruned_agent',
      })
    }
  }

  return entries
}

/**
 * Formats a `#dead-ends` message as a constructive anti-pheromone rule for prompts:
 * `- [#<id> · <sender>] Avoid <hypothesis> — Root cause: <...> — Evidence: <...> — Reopen ONLY if: <...>`
 */
export function formatDeadEndAntiPheromoneRule(
  message: Pick<MessageRecord, 'id' | 'senderLabel' | 'body' | 'metadata'>,
): string {
  const deadEnd = parseDeadEndMetadata(message)
  const hypothesis = collapseInlineText(deadEnd.hypothesis)
  const rootCause = collapseInlineText(deadEnd.rootCause)
  const evidence =
    deadEnd.evidence !== undefined ? collapseInlineText(deadEnd.evidence) : 'none cited'
  const reopenIf = collapseInlineText(deadEnd.reopenIf)
  return `- [#${String(message.id)} · ${message.senderLabel}] Avoid ${hypothesis} — Root cause: ${rootCause} — Evidence: ${evidence} — Reopen ONLY if: ${reopenIf}`
}
