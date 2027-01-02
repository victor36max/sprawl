import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { ChallengedAgentInfo } from '@/mcp/profile-assignment'
import {
  formatZodIssues,
  McpToolError,
  normalizeMcpToolError,
  type SpawnChildSpec,
  type ToolExecutionContext,
} from '@/mcp/types'
import {
  assertSafePathSegment,
  DEFAULT_CHANNEL_NAMES,
  FINDINGS_CHECKPOINT_KIND,
  findLatestNonCheckpointFindingId,
  isLeadCoordinatorAgent,
  LEAD_COORDINATOR_AGENT_ID,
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

/**
 * Resolves the challenged branch (or Lead `a0` fallback) for a `falsifier` child spawn so
 * automatic cross-vendor routing picks a healthy profile from a different `Harness` family.
 */
export function resolveChallengedAgentForFalsifier(params: {
  readonly store: SprawlStore
  readonly runId: string
  readonly parent: AgentRecord
  readonly child: SpawnChildSpec
}): ChallengedAgentInfo | null {
  if (params.child.kind !== 'falsifier') {
    if (params.child.challenge_agent_id !== undefined) {
      throw new McpToolError(
        'INVALID_INPUT',
        'challenge_agent_id is only supported when kind is "falsifier".',
        {
          challengeAgentId: params.child.challenge_agent_id,
          kind: params.child.kind ?? 'explorer',
        },
      )
    }
    return null
  }
  if (params.child.challenge_agent_id !== undefined) {
    const challenged = params.store.getAgent(params.child.challenge_agent_id)
    if (challenged === null || challenged.runId !== params.runId) {
      throw new McpToolError(
        'NOT_FOUND',
        `Challenged agent "${params.child.challenge_agent_id}" not found in run "${params.runId}".`,
        { challengeAgentId: params.child.challenge_agent_id },
      )
    }
    return { agentId: challenged.id, harness: challenged.harness }
  }
  const lead = params.store.getAgent(LEAD_COORDINATOR_AGENT_ID)
  if (lead !== null && lead.runId === params.runId) {
    return { agentId: lead.id, harness: lead.harness }
  }
  return { agentId: params.parent.id, harness: params.parent.harness }
}

export function findOwnedChildrenChannel(
  store: SprawlStore,
  runId: string,
  agentId: string,
): ChannelRecord | null {
  const scopedChannels = store.getChannelsByRun(runId, 'scoped')
  for (let i = scopedChannels.length - 1; i >= 0; i -= 1) {
    const channel = scopedChannels[i]
    if (channel && channel.ownerAgentId === agentId) {
      return channel
    }
  }
  return null
}

export function resolveChannelForAgent(
  store: SprawlStore,
  agent: AgentRecord,
  channelSpec: string,
  mode: 'post' | 'read',
): ChannelRecord {
  const subscribed = store.getSubscribedChannelsForAgent(agent.id)
  const subscribedById = new Map<string, ChannelRecord>()
  for (const channel of subscribed) {
    subscribedById.set(channel.id, channel)
  }

  const normalized = channelSpec.trim().toLowerCase()

  if (normalized === 'scoped') {
    if (!agent.scopedChannelId) {
      throw new McpToolError(
        'NOT_FOUND',
        `Agent "${agent.id}" is not assigned to a scoped cohort channel`,
      )
    }
    const scoped = subscribedById.get(agent.scopedChannelId)
    if (!scoped) {
      throw new McpToolError(
        'CHANNEL_ACCESS_DENIED',
        `Agent "${agent.id}" is not subscribed to scoped channel "${agent.scopedChannelId}"`,
      )
    }
    return scoped
  }

  if (normalized === 'children') {
    const owned = findOwnedChildrenChannel(store, agent.runId, agent.id)
    if (!owned) {
      throw new McpToolError(
        'NOT_FOUND',
        `Agent "${agent.id}" has no spawned children channel yet. Call spawn_children first before targeting "children".`,
      )
    }
    return owned
  }

  if (normalized === 'findings' || normalized === DEFAULT_CHANNEL_NAMES.findings) {
    const findings = subscribed.find((ch) => ch.kind === 'findings')
    if (!findings) {
      throw new McpToolError('NOT_FOUND', `Channel "#findings" not found for run "${agent.runId}"`)
    }
    return findings
  }

  if (
    normalized === 'dead-ends' ||
    normalized === 'dead_ends' ||
    normalized === DEFAULT_CHANNEL_NAMES.deadEnds
  ) {
    const deadEnds = subscribed.find((ch) => ch.kind === 'dead_ends')
    if (!deadEnds) {
      throw new McpToolError('NOT_FOUND', `Channel "#dead-ends" not found for run "${agent.runId}"`)
    }
    return deadEnds
  }

  if (normalized === 'global' || normalized === DEFAULT_CHANNEL_NAMES.global) {
    const globalChannel = subscribed.find((ch) => ch.kind === 'global')
    if (!globalChannel) {
      throw new McpToolError('NOT_FOUND', `Channel "#global" not found for run "${agent.runId}"`)
    }
    return globalChannel
  }

  if (mode === 'read') {
    const bySubscribedId = subscribedById.get(channelSpec.trim())
    if (bySubscribedId) {
      return bySubscribedId
    }
    const bySubscribedName = subscribed.find((ch) => ch.name.toLowerCase() === normalized)
    if (bySubscribedName) {
      return bySubscribedName
    }

    // Check whether the channel exists in the run to return an explicit access-denied error
    const existingById = store.getChannel(channelSpec.trim())
    const existingByName = store.getChannelByName(agent.runId, channelSpec.trim())
    if (existingById || existingByName) {
      throw new McpToolError(
        'CHANNEL_ACCESS_DENIED',
        `Agent "${agent.id}" is not subscribed to channel "${channelSpec}"`,
        { channel: channelSpec },
      )
    }
  }

  throw new McpToolError(
    'INVALID_INPUT',
    `Unknown channel "${channelSpec}". Valid channels: scoped, children, findings, dead-ends, global.`,
  )
}

export function resolveRunAndAgent(
  store: SprawlStore,
  context: ToolExecutionContext,
): { readonly run: RunRecord; readonly agent: AgentRecord } {
  const run = store.getRun(context.runId)
  if (!run) {
    throw new McpToolError('NOT_FOUND', `Run "${context.runId}" not found`)
  }
  const agent = store.getAgent(context.agentId)
  if (!agent) {
    throw new McpToolError('NOT_FOUND', `Agent "${context.agentId}" not found`)
  }
  if (agent.runId !== run.id) {
    throw new McpToolError(
      'CHANNEL_ACCESS_DENIED',
      `Agent "${agent.id}" belongs to run "${agent.runId}", not "${run.id}"`,
    )
  }
  return { run, agent }
}

const PROMOTABLE_SOURCE_AGENT_STATUSES: ReadonlySet<AgentRecord['status']> = new Set([
  'completed',
  'sleeping',
  'running',
])

/**
 * Validates optional `source_agent_id` on `propose_solution`.
 * Only root lead `a0` may specify `source_agent_id`; omitting it or passing `a0`
 * preserves default `a0`-workspace promotion (`null`).
 */
export function resolveProposalSourceAgent(params: {
  readonly store: SprawlStore
  readonly run: RunRecord
  readonly caller: AgentRecord
  readonly sourceAgentId: string | undefined
}): AgentRecord | null {
  const { store, run, caller, sourceAgentId } = params
  if (sourceAgentId === undefined) {
    return null
  }
  if (!isLeadCoordinatorAgent(caller)) {
    throw new McpToolError(
      'ROLE_PERMISSION_DENIED',
      `Agent "${caller.id}" cannot specify source_agent_id on propose_solution: only root lead "${LEAD_COORDINATOR_AGENT_ID}" may promote another branch's workspace.`,
      { agentId: caller.id, sourceAgentId },
    )
  }
  if (sourceAgentId === caller.id) {
    return null
  }
  const target = store.getAgent(sourceAgentId)
  if (!target) {
    throw new McpToolError('NOT_FOUND', `Source agent "${sourceAgentId}" not found.`, {
      sourceAgentId,
    })
  }
  if (target.runId !== run.id) {
    throw new McpToolError(
      'INVALID_INPUT',
      `Source agent "${target.id}" belongs to run "${target.runId}", not "${run.id}".`,
      { sourceAgentId: target.id, runId: run.id, targetRunId: target.runId },
    )
  }
  if (target.status === 'pruned') {
    throw new McpToolError(
      'INVALID_INPUT',
      `Cannot promote pruned source agent "${target.id}": pruned branches have discarded workspaces.`,
      { sourceAgentId: target.id, status: target.status },
    )
  }
  if (!PROMOTABLE_SOURCE_AGENT_STATUSES.has(target.status)) {
    throw new McpToolError(
      'INVALID_INPUT',
      `Cannot promote source agent "${target.id}" with status "${target.status}": only completed, sleeping, or running branches may be promoted.`,
      { sourceAgentId: target.id, status: target.status },
    )
  }
  if (!existsSync(target.workspacePath)) {
    throw new McpToolError(
      'NOT_FOUND',
      `Workspace for source agent "${target.id}" does not exist on disk at ${target.workspacePath}.`,
      { sourceAgentId: target.id, workspacePath: target.workspacePath },
    )
  }
  return target
}
