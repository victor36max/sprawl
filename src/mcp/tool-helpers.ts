import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { formatZodIssues, McpToolError, normalizeMcpToolError } from '@/mcp/types'
import {
  assertSafePathSegment,
  FINDINGS_CHECKPOINT_KIND,
  findLatestNonCheckpointFindingId,
  isLeadCoordinatorAgent,
  shouldChannelMessageWakeAgent,
  type ChannelRecord,
  type DeadEndMetadata,
  type MessageRecord,
  type SprawlStore,
} from '@/store/index'
import {
  StoreError,
  StoreNotFoundError,
  StoreValidationError,
  type AgentRecord,
  type RunRecord,
} from '@/store/types'

export function defaultChildId(parent: AgentRecord, index: number): string {
  const shortSuffix = randomUUID().replace(/-/g, '').slice(0, 8)
  const candidate = `${parent.id}-c${String(index + 1)}-${shortSuffix}`
  if (candidate.length <= 120) {
    return candidate
  }
  return `a-${shortSuffix}-${String(index + 1)}`
}

export function resolveRunDirectoryPath(store: SprawlStore, run: RunRecord): string {
  if (store.runDir !== null) {
    return store.runDir.runDir
  }
  if (store.dbPath !== ':memory:') {
    return dirname(resolve(store.dbPath))
  }
  return join(run.rootPath, '.sprawl', 'runs', run.id)
}

export function defaultChildWorkspacePath(
  store: SprawlStore,
  run: RunRecord,
  childId: string,
): string {
  if (run.workspaceMode === 'shared') {
    return run.rootPath
  }
  if (store.runDir !== null) {
    return run.workspaceMode === 'worktree'
      ? store.runDir.worktreePath(childId)
      : store.runDir.sandboxPath(childId)
  }
  const bucket = run.workspaceMode === 'worktree' ? 'worktrees' : 'sandboxes'
  const safeChildId = assertSafePathSegment(childId, 'agentId')
  return join(resolveRunDirectoryPath(store, run), bucket, safeChildId)
}

export function findChannelWakeCandidates(params: {
  readonly store: SprawlStore
  readonly runId: string
  readonly sender: AgentRecord
  readonly channel: ChannelRecord
  readonly message: MessageRecord
  readonly knownAgentIds: ReadonlySet<string>
  readonly leadAgentId: string | null
}): string[] {
  const { store, runId, sender, channel, message, knownAgentIds, leadAgentId } = params
  if (channel.kind === 'dead_ends' || message.metadata?.['nonWake'] === true) {
    return []
  }

  const sleepingAgents = store.listAgents(runId, { role: 'worker', status: 'sleeping' })
  const candidates: string[] = []
  for (const candidate of sleepingAgents) {
    if (
      shouldChannelMessageWakeAgent({
        candidate,
        channel,
        message,
        sender,
        knownAgentIds,
        leadAgentId,
      })
    ) {
      candidates.push(candidate.id)
    }
  }
  return candidates
}

export function parseOrThrow<T>(
  schema: {
    safeParse(input: unknown):
      | { success: true; data: T }
      | {
          success: false
          error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }
        }
  },
  rawInput: unknown,
): T {
  const parsed = schema.safeParse(rawInput)
  if (!parsed.success) {
    throw new McpToolError('INVALID_INPUT', formatZodIssues(parsed.error.issues))
  }
  return parsed.data
}

export function normalizeStoreError(error: unknown): McpToolError {
  if (error instanceof McpToolError) {
    return error
  }
  if (error instanceof StoreNotFoundError) {
    return new McpToolError('NOT_FOUND', error.message, undefined, { cause: error })
  }
  if (error instanceof StoreValidationError) {
    return new McpToolError('INVALID_INPUT', error.message, undefined, { cause: error })
  }
  if (error instanceof StoreError) {
    return new McpToolError(
      'INTERNAL_ERROR',
      error.message,
      { storeCode: error.code },
      { cause: error },
    )
  }
  return normalizeMcpToolError(error)
}

export function formatSenderLabel(agent: AgentRecord): string {
  return `${agent.id} (${agent.profileName})`
}

export function formatPruneSummary(
  parent: AgentRecord,
  target: AgentRecord,
  prunedAgents: readonly AgentRecord[],
  reason: string,
  deadEnd: DeadEndMetadata,
  explicitFields: {
    readonly rootCause?: string
    readonly evidence?: string
    readonly reopenIf?: string
  },
): string {
  const prunedIds = prunedAgents.map((agent) => agent.id).join(', ')
  const lines = [
    `[Pruned Branch] ${target.id} (pruned by ${parent.id})`,
    `Hypothesis: ${target.hypothesis}`,
    `Angle: ${target.angle}`,
    `Reason: ${reason}`,
  ]
  if (explicitFields.rootCause !== undefined && explicitFields.rootCause !== reason) {
    lines.push(`Root Cause: ${deadEnd.rootCause}`)
  }
  if (deadEnd.evidence !== undefined) {
    lines.push(`Evidence: ${deadEnd.evidence}`)
  }
  if (explicitFields.reopenIf !== undefined) {
    lines.push(`Reopen If: ${deadEnd.reopenIf}`)
  }
  lines.push(`Pruned agents (${String(prunedAgents.length)}): ${prunedIds}`)
  return lines.join('\n')
}

/**
 * Validates and normalizes `metadata.kind === 'findings_checkpoint'` on `post_message`:
 * - Restricted to root lead `a0` targeting `#findings`.
 * - Enforces `nonWake: true` (rejecting explicit `nonWake: false`).
 * - Validates `supersedesUpToMessageId` as a positive integer (defaulting to the latest
 *   non-checkpoint `#findings` message ID when omitted).
 */
export function normalizeFindingsCheckpointMetadata(params: {
  readonly store: SprawlStore
  readonly runId: string
  readonly agent: AgentRecord
  readonly targetChannel: ChannelRecord
  readonly metadata: Readonly<Record<string, unknown>> | undefined
}): Record<string, unknown> | undefined {
  const { store, runId, agent, targetChannel, metadata } = params
  if (metadata?.['kind'] !== FINDINGS_CHECKPOINT_KIND) {
    return metadata ? { ...metadata } : undefined
  }

  if (!isLeadCoordinatorAgent(agent)) {
    throw new McpToolError(
      'ROLE_PERMISSION_DENIED',
      `Agent "${agent.id}" cannot post a findings_checkpoint: only root lead a0 may author #findings compaction checkpoints.`,
      { agentId: agent.id, kind: FINDINGS_CHECKPOINT_KIND },
    )
  }

  if (targetChannel.kind !== 'findings') {
    throw new McpToolError(
      'INVALID_INPUT',
      `metadata.kind="${FINDINGS_CHECKPOINT_KIND}" is only supported when posting to channel "findings".`,
      { channel: targetChannel.name, kind: FINDINGS_CHECKPOINT_KIND },
    )
  }

  if (metadata['nonWake'] === false) {
    throw new McpToolError(
      'INVALID_INPUT',
      'findings_checkpoint messages must set nonWake: true (cannot disable nonWake).',
      { kind: FINDINGS_CHECKPOINT_KIND },
    )
  }

  const existingFindings = store.listChannelMessages(runId, targetChannel.id)
  const latestExistingId = existingFindings.reduce((max, msg) => Math.max(max, msg.id), 0)
  const rawSupersedes =
    metadata['supersedesUpToMessageId'] ?? metadata['supersedes_up_to_message_id']
  let supersedesUpToMessageId: number
  if (rawSupersedes !== undefined) {
    if (
      typeof rawSupersedes !== 'number' ||
      !Number.isInteger(rawSupersedes) ||
      rawSupersedes <= 0
    ) {
      throw new McpToolError(
        'INVALID_INPUT',
        'findings_checkpoint requires metadata.supersedesUpToMessageId to be a positive integer.',
        { supersedesUpToMessageId: rawSupersedes },
      )
    }
    if (latestExistingId === 0) {
      throw new McpToolError(
        'INVALID_INPUT',
        'Cannot post findings_checkpoint on an empty #findings channel.',
        { supersedesUpToMessageId: rawSupersedes },
      )
    }
    if (rawSupersedes > latestExistingId) {
      throw new McpToolError(
        'INVALID_INPUT',
        `findings_checkpoint metadata.supersedesUpToMessageId (${String(rawSupersedes)}) cannot exceed the latest existing #findings message ID (${String(latestExistingId)}).`,
        { supersedesUpToMessageId: rawSupersedes, latestExistingId },
      )
    }
    supersedesUpToMessageId = rawSupersedes
  } else {
    const latestFindingId = findLatestNonCheckpointFindingId(existingFindings)
    if (latestFindingId === null) {
      throw new McpToolError(
        'INVALID_INPUT',
        'Cannot post findings_checkpoint on an empty #findings channel without supersedesUpToMessageId.',
      )
    }
    supersedesUpToMessageId = latestFindingId
  }

  const normalized: Record<string, unknown> = { ...metadata }
  delete normalized['supersedes_up_to_message_id']
  normalized['kind'] = FINDINGS_CHECKPOINT_KIND
  normalized['supersedesUpToMessageId'] = supersedesUpToMessageId
  normalized['nonWake'] = true
  return normalized
}
