import {
  isLeadCoordinatorAgent,
  LEAD_COORDINATOR_AGENT_ID,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type ChannelRecord,
  type MessageRecord,
} from '@/store/types'

export const SPECIAL_MENTION_TARGETS = new Set(['all', 'parent', 'lead'])

const CANONICAL_AGENT_ID_PATTERN = /^a\d+(?:\.\d+)*(?:-c\d+(?:-[a-z0-9]+)?)?$/i
const BOUNDARY_BEFORE_AT_PATTERN = /[A-Za-z0-9_./-]/
const TOKEN_CHAR_PATTERN = /[A-Za-z0-9._-]/
const TRAILING_PUNCTUATION_PATTERN = /[.,:;!?]+$/

export interface ParsedMentionMatch {
  readonly start: number
  readonly end: number
  readonly raw: string
  readonly token: string
}

export interface ResolvedMessageAddressing {
  readonly mentions: readonly string[]
  readonly wakeTargets: readonly string[]
  readonly wakeAll: boolean
}

export interface ExtractedMessageTargeting {
  readonly wakeTargets: ReadonlySet<string>
  readonly wakeAll: boolean
}

export interface RunAddressingContext {
  readonly agentById: ReadonlyMap<string, AgentRecord>
  readonly knownAgentIds: ReadonlySet<string>
  readonly leadAgentId: string | null
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  const result: string[] = []
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (trimmed.length > 0) {
        result.push(trimmed)
      }
    }
  }
  return result
}

function normalizeTargetToken(raw: string): string {
  const stripped = raw.trim().replace(/^@+/, '').replace(TRAILING_PUNCTUATION_PATTERN, '')
  const lower = stripped.toLowerCase()
  if (SPECIAL_MENTION_TARGETS.has(lower)) {
    return lower
  }
  return stripped
}

function isRecognizedBodyMentionToken(token: string, knownAgentIds?: ReadonlySet<string>): boolean {
  if (token.length === 0) {
    return false
  }
  const lower = token.toLowerCase()
  if (SPECIAL_MENTION_TARGETS.has(lower)) {
    return true
  }
  if (knownAgentIds !== undefined) {
    if (knownAgentIds.has(token)) {
      return true
    }
    return false
  }
  return CANONICAL_AGENT_ID_PATTERN.test(token)
}

/**
 * Finds all recognized `@mention` spans inside a plain text string.
 * Ignores email addresses (`user@host.com`), scoped package names (`@scope/pkg`),
 * and unrecognized `@decorators` when `knownAgentIds` is provided (or outside
 * canonical sprawl agent IDs + `@all`/`@parent`/`@lead`).
 */
export function findMentionMatchesInText(
  text: string,
  knownAgentIds?: ReadonlySet<string>,
  precedingChar?: string,
): ParsedMentionMatch[] {
  const matches: ParsedMentionMatch[] = []
  let i = 0

  while (i < text.length) {
    if (text[i] !== '@') {
      i += 1
      continue
    }

    const prev = i > 0 ? text[i - 1] : precedingChar
    if (prev !== undefined && BOUNDARY_BEFORE_AT_PATTERN.test(prev)) {
      i += 1
      continue
    }

    let j = i + 1
    while (j < text.length && TOKEN_CHAR_PATTERN.test(text[j] ?? '')) {
      j += 1
    }

    if (j === i + 1) {
      i += 1
      continue
    }

    // Ignore scoped package paths such as `@earendil-works/pi-tui`
    if (text[j] === '/') {
      i = j + 1
      continue
    }

    const rawCandidate = text.slice(i + 1, j)
    const stripped = rawCandidate.replace(TRAILING_PUNCTUATION_PATTERN, '')
    const end = i + 1 + stripped.length
    const normalized = normalizeTargetToken(stripped)

    if (stripped.length > 0 && isRecognizedBodyMentionToken(normalized, knownAgentIds)) {
      matches.push({
        start: i,
        end,
        raw: text.slice(i, end),
        token: normalized,
      })
      i = end
      continue
    }

    i = j
  }

  return matches
}

/**
 * Parses deduplicated mention tokens (`all`, `parent`, `lead`, or agent IDs) from a message body.
 */
export function parseMentionsFromBody(body: string, knownAgentIds?: ReadonlySet<string>): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const match of findMentionMatchesInText(body, knownAgentIds)) {
    if (!seen.has(match.token)) {
      seen.add(match.token)
      result.push(match.token)
    }
  }
  return result
}

export function findLeadAgentId(
  agents: readonly Pick<AgentRecord, 'id' | 'parentId' | 'depth' | 'role'>[],
): string | null {
  for (const agent of agents) {
    if (isLeadCoordinatorAgent(agent)) {
      return agent.id
    }
  }
  return null
}

/**
 * Builds the lookup context (`agentById`, `knownAgentIds`, `leadAgentId`) used when
 * resolving message addressing and selective channel wake rules across a run.
 */
export function buildRunAddressingContext(runAgents: readonly AgentRecord[]): RunAddressingContext {
  const agentById = new Map<string, AgentRecord>()
  const knownAgentIds = new Set<string>()
  for (const agent of runAgents) {
    agentById.set(agent.id, agent)
    knownAgentIds.add(agent.id)
  }
  return {
    agentById,
    knownAgentIds,
    leadAgentId: findLeadAgentId(runAgents),
  }
}

type ResolvedTargetToken =
  | { readonly kind: 'none' }
  | { readonly kind: 'all' }
  | { readonly kind: 'agent'; readonly agentId: string }

function resolveTargetToken(
  raw: string,
  sender: Pick<AgentRecord, 'id' | 'parentId'> | null,
  leadAgentId?: string | null,
): ResolvedTargetToken {
  const token = normalizeTargetToken(raw)
  if (token.length === 0) {
    return { kind: 'none' }
  }
  if (token === 'all') {
    return { kind: 'all' }
  }
  if (token === 'parent') {
    const parentId = sender?.parentId
    return parentId ? { kind: 'agent', agentId: parentId } : { kind: 'none' }
  }
  if (token === 'lead') {
    const resolvedLeadId = leadAgentId ?? LEAD_COORDINATOR_AGENT_ID
    if (sender !== null && resolvedLeadId === sender.id) {
      return { kind: 'none' }
    }
    return { kind: 'agent', agentId: resolvedLeadId }
  }
  if (sender !== null && token === sender.id) {
    return { kind: 'none' }
  }
  return { kind: 'agent', agentId: token }
}

/**
 * Resolves explicit `to` targets and inline `@mentions` from `body` (plus any caller-supplied
 * metadata fields) into normalized `mentions`, concrete `wakeTargets`, and `wakeAll`.
 */
export function resolveMessageAddressing(params: {
  readonly body: string
  readonly to?: readonly string[]
  readonly metadata?: Readonly<Record<string, unknown>> | null
  readonly sender: AgentRecord | null
  readonly runAgents: readonly AgentRecord[]
}): ResolvedMessageAddressing {
  const { body, to, metadata, sender, runAgents } = params
  const { agentById, knownAgentIds, leadAgentId } = buildRunAddressingContext(runAgents)
  const mentionList: string[] = []
  const mentionSeen = new Set<string>()

  const addMention = (raw: string): void => {
    const token = normalizeTargetToken(raw)
    if (token.length === 0 || mentionSeen.has(token)) {
      return
    }
    mentionSeen.add(token)
    mentionList.push(token)
  }

  if (to !== undefined) {
    for (const entry of to) {
      addMention(entry)
    }
  }

  for (const bodyToken of parseMentionsFromBody(body, knownAgentIds)) {
    addMention(bodyToken)
  }

  if (metadata !== undefined && metadata !== null) {
    for (const existing of readStringArray(metadata['mentions'])) {
      addMention(existing)
    }
  }

  let wakeAll = metadata?.['wakeAll'] === true
  const wakeTargetList: string[] = []
  const wakeTargetSeen = new Set<string>()

  const addWakeTarget = (agentId: string | null | undefined): void => {
    if (!agentId) {
      return
    }
    if (sender !== null && agentId === sender.id) {
      return
    }
    const target = agentById.get(agentId)
    if (
      target === undefined ||
      target.role !== 'worker' ||
      TERMINAL_AGENT_STATUSES.has(target.status)
    ) {
      return
    }
    if (!wakeTargetSeen.has(target.id)) {
      wakeTargetSeen.add(target.id)
      wakeTargetList.push(target.id)
    }
  }

  const processToken = (token: string): void => {
    const resolved = resolveTargetToken(token, sender, leadAgentId)
    if (resolved.kind === 'all') {
      wakeAll = true
      return
    }
    if (resolved.kind === 'agent') {
      addWakeTarget(resolved.agentId)
    }
  }

  for (const token of mentionList) {
    processToken(token)
  }

  if (metadata !== undefined && metadata !== null) {
    for (const existingTarget of readStringArray(metadata['wakeTargets'])) {
      processToken(existingTarget)
    }
  }

  return {
    mentions: mentionList,
    wakeTargets: wakeTargetList,
    wakeAll,
  }
}

/**
 * Merges resolved addressing fields (`mentions`, `wakeTargets`, `wakeAll`) into message metadata
 * without mutating the caller's object. Returns `null` when both caller metadata and addressing
 * fields are empty so plain messages preserve `metadata_json = NULL`.
 */
export function mergeAddressingMetadata(
  baseMetadata: Readonly<Record<string, unknown>> | null | undefined,
  addressing: ResolvedMessageAddressing,
): Record<string, unknown> | null {
  const hasAddressing =
    addressing.mentions.length > 0 || addressing.wakeTargets.length > 0 || addressing.wakeAll
  if (!hasAddressing) {
    return baseMetadata ? { ...baseMetadata } : null
  }
  const merged: Record<string, unknown> = baseMetadata ? { ...baseMetadata } : {}
  if (addressing.mentions.length > 0) {
    merged['mentions'] = [...addressing.mentions]
  }
  if (addressing.wakeTargets.length > 0) {
    merged['wakeTargets'] = [...addressing.wakeTargets]
  }
  if (addressing.wakeAll) {
    merged['wakeAll'] = true
  }
  return merged
}

export const BRANCH_FOLD_KIND = 'branch_fold' as const
export const FOLDED_CHILD_ID_KEY = 'foldedChildId' as const

/**
 * Returns true if a message has been marked as folded into a Branch Fold summary card
 * via `metadata.foldedChildId`. Folded messages remain immutable in SQLite history but
 * do not trigger wakeups or clutter parent wake digests.
 */
export function isFoldedMessage(message: Pick<MessageRecord, 'metadata'>): boolean {
  const foldedChildId = message.metadata?.[FOLDED_CHILD_ID_KEY]
  return typeof foldedChildId === 'string' && foldedChildId.trim().length > 0
}

/**
 * Extracts effective wake targets and `wakeAll` from a persisted `MessageRecord`,
 * supporting both enriched `metadata_json` (`wakeTargets` / `mentions` / `wakeAll`)
 * and direct `store.postChannelMessage` messages containing inline `@mentions`.
 */
export function extractMessageWakeTargeting(
  message: Pick<MessageRecord, 'body' | 'metadata'>,
  sender: Pick<AgentRecord, 'id' | 'parentId'> | null,
  knownAgentIds?: ReadonlySet<string>,
  leadAgentId?: string | null,
): ExtractedMessageTargeting {
  const meta = message.metadata
  if (
    meta?.['nonWake'] === true ||
    meta?.['kind'] === 'human_follow_up' ||
    isFoldedMessage(message)
  ) {
    return { wakeTargets: new Set<string>(), wakeAll: false }
  }

  let wakeAll = meta?.['wakeAll'] === true
  const wakeTargets = new Set<string>()

  const addResolved = (raw: string): void => {
    const resolved = resolveTargetToken(raw, sender, leadAgentId)
    if (resolved.kind === 'all') {
      wakeAll = true
      return
    }
    if (resolved.kind === 'agent') {
      wakeTargets.add(resolved.agentId)
    }
  }

  // Single-agent human_steer messages are addressed exclusively to `targetAgentId`;
  // never fall back to prose `@mentions` inside the steering body.
  if (meta?.['kind'] === 'human_steer' && meta?.['scope'] === 'agent') {
    const targetAgentId = meta['targetAgentId']
    if (typeof targetAgentId === 'string' && targetAgentId.trim().length > 0) {
      addResolved(targetAgentId)
    }
    return { wakeTargets, wakeAll: false }
  }

  const metaWakeTargets = meta ? readStringArray(meta['wakeTargets']) : []
  const metaMentions = meta ? readStringArray(meta['mentions']) : []

  for (const target of metaWakeTargets) {
    addResolved(target)
  }
  for (const mention of metaMentions) {
    addResolved(mention)
  }

  if (metaWakeTargets.length === 0 && metaMentions.length === 0) {
    for (const token of parseMentionsFromBody(message.body, knownAgentIds)) {
      addResolved(token)
    }
  }

  return { wakeTargets, wakeAll }
}

/**
 * Returns true if `agent` is subscribed to `channel` (global/findings/dead_ends or member/owner of scoped).
 */
export function isAgentSubscribedToChannel(
  agent: Pick<AgentRecord, 'id' | 'scopedChannelId'>,
  channel: Pick<ChannelRecord, 'id' | 'kind' | 'ownerAgentId'>,
): boolean {
  if (channel.kind === 'findings' || channel.kind === 'dead_ends' || channel.kind === 'global') {
    return true
  }
  return agent.scopedChannelId === channel.id || channel.ownerAgentId === agent.id
}

/**
 * Single source of truth for whether a posted message should wake `candidate`.
 * Shared by `SprawlToolService.findWakeCandidates`, `MessageRouter.shouldChannelWakeAgent`,
 * and `countWakeEligibleUnreadMessages` so MCP return values, WAL reconciliation, and
 * turn-boundary checks agree 100%.
 */
export function shouldChannelMessageWakeAgent(params: {
  readonly candidate: Pick<
    AgentRecord,
    'id' | 'parentId' | 'depth' | 'role' | 'status' | 'scopedChannelId'
  >
  readonly channel: Pick<ChannelRecord, 'id' | 'kind' | 'ownerAgentId'>
  readonly message: Pick<MessageRecord, 'senderAgentId' | 'body' | 'metadata'>
  readonly sender: Pick<AgentRecord, 'id' | 'parentId'> | null
  readonly knownAgentIds?: ReadonlySet<string>
  readonly leadAgentId?: string | null
}): boolean {
  const { candidate, channel, message, sender, knownAgentIds, leadAgentId } = params

  if (
    channel.kind === 'dead_ends' ||
    message.metadata?.['nonWake'] === true ||
    isFoldedMessage(message)
  ) {
    return false
  }
  if (candidate.role !== 'worker' || TERMINAL_AGENT_STATUSES.has(candidate.status)) {
    return false
  }
  if (message.senderAgentId !== null && candidate.id === message.senderAgentId) {
    return false
  }

  if (channel.kind === 'global') {
    return true
  }

  const targeting = extractMessageWakeTargeting(message, sender, knownAgentIds, leadAgentId)

  if (channel.kind === 'findings') {
    if (targeting.wakeAll) {
      return true
    }
    if (isLeadCoordinatorAgent(candidate)) {
      return true
    }
    if (sender !== null && sender.parentId === candidate.id) {
      return true
    }
    return targeting.wakeTargets.has(candidate.id)
  }

  if (channel.kind === 'scoped') {
    if (message.metadata?.['kind'] === BRANCH_FOLD_KIND) {
      if (targeting.wakeAll) {
        return true
      }
      if (channel.ownerAgentId === candidate.id) {
        return true
      }
      return targeting.wakeTargets.has(candidate.id)
    }
    if (candidate.scopedChannelId === channel.id || channel.ownerAgentId === candidate.id) {
      return true
    }
    return targeting.wakeTargets.has(candidate.id)
  }

  return false
}
