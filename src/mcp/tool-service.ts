import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  assertSpawnDiversity,
  assignProfilesForChildren,
  extractPoolFromRunConfig,
  type DiversityThresholds,
} from '@/mcp/diversity'
import {
  McpToolError,
  postMessageInputSchema,
  proposeSolutionInputSchema,
  pruneBranchInputSchema,
  readMessagesInputSchema,
  spawnChildrenInputSchema,
  type HarnessPoolProfile,
  type MessageWithChannel,
  type PostMessageToolInput,
  type PostMessageToolResult,
  type ProposeSolutionToolInput,
  type ProposeSolutionToolResult,
  type PruneBranchToolInput,
  type PruneBranchToolResult,
  type ReadMessagesToolInput,
  type ReadMessagesToolResult,
  type SpawnChildrenToolInput,
  type SpawnChildrenToolResult,
  type SprawlToolCallbacks,
  type ToolExecutionContext,
} from '@/mcp/types'
import type { SprawlStore } from '@/store/index'
import {
  DEFAULT_CHANNEL_NAMES,
  StoreError,
  StoreNotFoundError,
  StoreValidationError,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type ChannelRecord,
  type RunRecord,
} from '@/store/types'

export interface SprawlToolServiceOptions {
  readonly store: SprawlStore
  readonly callbacks?: SprawlToolCallbacks
  readonly harnessPool?: readonly HarnessPoolProfile[]
  readonly diversityThresholds?: Partial<DiversityThresholds>
  readonly childIdFactory?: (parent: AgentRecord, index: number) => string
}

function defaultChildId(parent: AgentRecord, index: number): string {
  const shortSuffix = randomUUID().replace(/-/g, '').slice(0, 8)
  const candidate = `${parent.id}-c${String(index + 1)}-${shortSuffix}`
  if (candidate.length <= 120) {
    return candidate
  }
  return `a-${shortSuffix}-${String(index + 1)}`
}

function defaultChildWorkspacePath(store: SprawlStore, run: RunRecord, childId: string): string {
  if (store.runDir !== null) {
    return run.mode === 'repo'
      ? store.runDir.worktreePath(childId)
      : store.runDir.sandboxPath(childId)
  }
  const bucket = run.mode === 'repo' ? 'worktrees' : 'sandboxes'
  return join(run.rootPath, '.sprawl', 'runs', run.id, bucket, childId)
}

function formatZodIssueMessage(
  issues: readonly { path: readonly PropertyKey[]; message: string }[],
): string {
  return issues
    .map((issue) => {
      const path = issue.path.map(String).join('.')
      return path.length > 0 ? `${path}: ${issue.message}` : issue.message
    })
    .join('; ')
}

function parseOrThrow<T>(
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
    throw new McpToolError('INVALID_INPUT', formatZodIssueMessage(parsed.error.issues))
  }
  return parsed.data
}

function normalizeStoreError(error: unknown): McpToolError {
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
  if (error instanceof Error) {
    return new McpToolError('INTERNAL_ERROR', error.message, undefined, { cause: error })
  }
  return new McpToolError('INTERNAL_ERROR', String(error))
}

function formatSenderLabel(agent: AgentRecord): string {
  return `${agent.id} (${agent.profileName})`
}

function formatPruneSummary(
  parent: AgentRecord,
  target: AgentRecord,
  prunedAgents: readonly AgentRecord[],
  reason: string,
): string {
  const prunedIds = prunedAgents.map((agent) => agent.id).join(', ') || target.id
  return [
    `[Pruned Branch] ${target.id} (pruned by ${parent.id})`,
    `Hypothesis: ${target.hypothesis}`,
    `Angle: ${target.angle}`,
    `Reason: ${reason}`,
    `Pruned agents (${String(prunedAgents.length)}): ${prunedIds}`,
  ].join('\n')
}

export class SprawlToolService {
  readonly store: SprawlStore
  private readonly callbacks: SprawlToolCallbacks
  private readonly harnessPool: readonly HarnessPoolProfile[] | undefined
  private readonly diversityThresholds: Partial<DiversityThresholds> | undefined
  private readonly childIdFactory: (parent: AgentRecord, index: number) => string

  constructor(options: SprawlToolServiceOptions) {
    this.store = options.store
    this.callbacks = options.callbacks ?? {}
    this.harnessPool = options.harnessPool
    this.diversityThresholds = options.diversityThresholds
    this.childIdFactory = options.childIdFactory ?? defaultChildId
  }

  private resolveRunAndAgent(context: ToolExecutionContext): {
    readonly run: RunRecord
    readonly agent: AgentRecord
  } {
    const run = this.store.getRun(context.runId)
    if (!run) {
      throw new McpToolError('NOT_FOUND', `Run "${context.runId}" not found`)
    }
    const agent = this.store.getAgent(context.agentId)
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

  private assertAgentNotTerminal(agent: AgentRecord, action: string): void {
    if (TERMINAL_AGENT_STATUSES.has(agent.status)) {
      throw new McpToolError(
        'AGENT_NOT_ACTIVE',
        `Agent "${agent.id}" cannot call ${action} while in terminal status "${agent.status}"`,
        { agentId: agent.id, status: agent.status },
      )
    }
  }

  private findOwnedChildrenChannel(runId: string, agentId: string): ChannelRecord | null {
    const scopedChannels = this.store.getChannelsByRun(runId, 'scoped')
    for (let i = scopedChannels.length - 1; i >= 0; i -= 1) {
      const channel = scopedChannels[i]
      if (channel && channel.ownerAgentId === agentId) {
        return channel
      }
    }
    return null
  }

  private resolveChannelForAgent(
    agent: AgentRecord,
    channelSpec: string,
    mode: 'post' | 'read',
  ): ChannelRecord {
    const subscribed = this.store.getSubscribedChannelsForAgent(agent.id)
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
      const owned = this.findOwnedChildrenChannel(agent.runId, agent.id)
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
        throw new McpToolError(
          'NOT_FOUND',
          `Channel "#findings" not found for run "${agent.runId}"`,
        )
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
        throw new McpToolError(
          'NOT_FOUND',
          `Channel "#dead-ends" not found for run "${agent.runId}"`,
        )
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
      const existingById = this.store.getChannel(channelSpec.trim())
      const existingByName = this.store.getChannelByName(agent.runId, channelSpec.trim())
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

  private findWakeCandidates(
    runId: string,
    senderAgentId: string,
    channel: ChannelRecord,
  ): string[] {
    if (channel.kind === 'dead_ends') {
      return []
    }

    const sleepingAgents = this.store.listAgents(runId, { status: 'sleeping' })
    const candidates: string[] = []

    for (const candidate of sleepingAgents) {
      if (candidate.id === senderAgentId) {
        continue
      }
      if (channel.kind === 'findings' || channel.kind === 'global') {
        candidates.push(candidate.id)
        continue
      }
      if (
        channel.kind === 'scoped' &&
        (candidate.scopedChannelId === channel.id || channel.ownerAgentId === candidate.id)
      ) {
        candidates.push(candidate.id)
      }
    }

    return candidates
  }

  async postMessage(
    context: ToolExecutionContext,
    rawInput: PostMessageToolInput,
  ): Promise<PostMessageToolResult> {
    try {
      const input = parseOrThrow(postMessageInputSchema, rawInput)
      const { run, agent } = this.resolveRunAndAgent(context)
      this.assertAgentNotTerminal(agent, 'post_message')

      const channel = this.resolveChannelForAgent(agent, input.channel, 'post')

      const { message, wakeCandidateAgentIds } = this.store.transaction(() => {
        const created = this.store.postChannelMessage({
          runId: run.id,
          channelId: channel.id,
          senderAgentId: agent.id,
          senderLabel: formatSenderLabel(agent),
          body: input.body,
          metadata: input.metadata ?? null,
          markReadForSender: true,
        })

        this.store.touchAgentActivity(agent.id)

        const wakeIds = this.findWakeCandidates(run.id, agent.id, channel)

        this.store.appendEvent({
          runId: run.id,
          agentId: agent.id,
          kind: 'message_posted',
          payload: {
            messageId: created.id,
            channelId: channel.id,
            channelName: channel.name,
            channelKind: channel.kind,
            logicalChannel: input.channel,
            wakeCandidateAgentIds: wakeIds,
          },
        })

        return { message: created, wakeCandidateAgentIds: wakeIds }
      })

      await this.callbacks.onMessagePosted?.({
        runId: run.id,
        agentId: agent.id,
        channel,
        message,
        wakeCandidateAgentIds,
      })

      return {
        message,
        channel: {
          id: channel.id,
          name: channel.name,
          kind: channel.kind,
        },
        wakeCandidateAgentIds,
      }
    } catch (error) {
      throw normalizeStoreError(error)
    }
  }

  readMessages(
    context: ToolExecutionContext,
    rawInput: ReadMessagesToolInput = {},
  ): ReadMessagesToolResult {
    try {
      const input = parseOrThrow(readMessagesInputSchema, rawInput)
      const { agent } = this.resolveRunAndAgent(context)

      const subscribed = this.store.getSubscribedChannelsForAgent(agent.id)
      const channelById = new Map<string, ChannelRecord>()
      for (const ch of subscribed) {
        channelById.set(ch.id, ch)
      }

      const targetChannel =
        input.channel !== undefined
          ? this.resolveChannelForAgent(agent, input.channel, 'read')
          : undefined

      const unreadOnly = input.unread_only ?? true
      const readResult = this.store.readMessages({
        agentId: agent.id,
        ...(targetChannel ? { channelId: targetChannel.id } : {}),
        unreadOnly,
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      })

      const messages: MessageWithChannel[] = readResult.messages.map((message) => {
        const ch = channelById.get(message.channelId)
        return {
          ...message,
          channelName: ch?.name ?? message.channelId,
          channelKind: ch?.kind ?? 'scoped',
        }
      })

      return {
        messages,
        watermarks: readResult.watermarks,
        unreadOnly,
      }
    } catch (error) {
      throw normalizeStoreError(error)
    }
  }

  async spawnChildren(
    context: ToolExecutionContext,
    rawInput: SpawnChildrenToolInput,
  ): Promise<SpawnChildrenToolResult> {
    try {
      const input = parseOrThrow(spawnChildrenInputSchema, rawInput)
      const { run, agent: parentSnapshot } = this.resolveRunAndAgent(context)
      this.assertAgentNotTerminal(parentSnapshot, 'spawn_children')

      if (parentSnapshot.status !== 'running' && parentSnapshot.status !== 'sleeping') {
        throw new McpToolError(
          'AGENT_NOT_ACTIVE',
          `Agent "${parentSnapshot.id}" must be running or sleeping to spawn children (current status: "${parentSnapshot.status}")`,
          { agentId: parentSnapshot.id, status: parentSnapshot.status },
        )
      }

      const pool = this.harnessPool ?? extractPoolFromRunConfig(run.config)
      const initialExistingChildren = this.store.getAgentChildren(parentSnapshot.id)

      // Pre-validate diversity and profile assignments before allocating workspaces
      assertSpawnDiversity({
        run,
        parent: parentSnapshot,
        totalAgentsInRun: this.store.countAgents(run.id),
        existingChildren: initialExistingChildren,
        children: input.children,
        ...(this.diversityThresholds ? { thresholds: this.diversityThresholds } : {}),
      })

      const assignedProfiles = assignProfilesForChildren(
        input.children,
        pool,
        parentSnapshot,
        initialExistingChildren.length,
      )

      // Allocate child IDs and workspaces prior to DB write transaction
      const plannedChildren: Array<{
        readonly id: string
        readonly spec: SpawnChildrenToolInput['children'][number]
        readonly profile: HarnessPoolProfile
        readonly workspacePath: string
      }> = []

      for (let i = 0; i < input.children.length; i += 1) {
        const spec = input.children[i]
        const profile = assignedProfiles[i]
        if (!spec || !profile) {
          continue
        }
        const childId = this.childIdFactory(parentSnapshot, initialExistingChildren.length + i)
        const workspacePath = this.callbacks.createChildWorkspace
          ? await this.callbacks.createChildWorkspace({
              run,
              parent: parentSnapshot,
              childId,
              index: i,
              spec,
              profile,
            })
          : defaultChildWorkspacePath(this.store, run, childId)

        plannedChildren.push({
          id: childId,
          spec,
          profile,
          workspacePath,
        })
      }

      // Atomically re-verify caps/diversity, create cohort channel & children, and sleep parent
      const committed = this.store.transaction(() => {
        const freshParent = this.store.getAgent(parentSnapshot.id)
        if (!freshParent) {
          throw new McpToolError('NOT_FOUND', `Agent "${parentSnapshot.id}" not found`)
        }
        this.assertAgentNotTerminal(freshParent, 'spawn_children')
        if (freshParent.status !== 'running' && freshParent.status !== 'sleeping') {
          throw new McpToolError(
            'AGENT_NOT_ACTIVE',
            `Agent "${freshParent.id}" must be running or sleeping to spawn children (current status: "${freshParent.status}")`,
          )
        }

        const totalAgentsNow = this.store.countAgents(run.id)
        const existingChildrenNow = this.store.getAgentChildren(freshParent.id)

        const remainingAgentBudget = assertSpawnDiversity({
          run,
          parent: freshParent,
          totalAgentsInRun: totalAgentsNow,
          existingChildren: existingChildrenNow,
          children: input.children,
          ...(this.diversityThresholds ? { thresholds: this.diversityThresholds } : {}),
        })

        const scopedChannel =
          this.findOwnedChildrenChannel(run.id, freshParent.id) ??
          this.store.createScopedChannelForParent(run.id, freshParent.id)

        const createdChildren: AgentRecord[] = []
        for (const planned of plannedChildren) {
          const created = this.store.createAgent({
            id: planned.id,
            runId: run.id,
            parentId: freshParent.id,
            depth: freshParent.depth + 1,
            role: 'worker',
            hypothesis: planned.spec.hypothesis.trim(),
            angle: planned.spec.angle.trim(),
            profileName: planned.profile.name,
            harness: planned.profile.harness,
            model: planned.profile.model ?? null,
            status: 'queued',
            workspacePath: planned.workspacePath,
            scopedChannelId: scopedChannel.id,
          })
          createdChildren.push(created)
        }

        const sleepingParent = this.store.transitionAgentStatus(freshParent.id, 'sleeping')

        this.store.appendEvent({
          runId: run.id,
          agentId: freshParent.id,
          kind: 'children_spawned',
          payload: {
            parentId: freshParent.id,
            scopedChannelId: scopedChannel.id,
            depth: freshParent.depth + 1,
            childIds: createdChildren.map((child) => child.id),
            remainingAgentBudget,
          },
        })

        return {
          parent: sleepingParent,
          scopedChannel,
          children: createdChildren,
          remainingAgentBudget,
        }
      })

      await this.callbacks.onChildrenSpawned?.({
        runId: run.id,
        parent: committed.parent,
        scopedChannel: committed.scopedChannel,
        children: committed.children,
      })

      return committed
    } catch (error) {
      throw normalizeStoreError(error)
    }
  }

  async pruneBranch(
    context: ToolExecutionContext,
    rawInput: PruneBranchToolInput,
  ): Promise<PruneBranchToolResult> {
    try {
      const input = parseOrThrow(pruneBranchInputSchema, rawInput)
      const { run, agent: parent } = this.resolveRunAndAgent(context)
      this.assertAgentNotTerminal(parent, 'prune_branch')

      const target = this.store.getAgent(input.child_agent_id)
      if (!target) {
        throw new McpToolError(
          'NOT_FOUND',
          `Target child agent "${input.child_agent_id}" not found`,
        )
      }
      if (target.runId !== run.id) {
        throw new McpToolError(
          'OWNERSHIP_VIOLATION',
          `Agent "${target.id}" belongs to run "${target.runId}", not "${run.id}"`,
        )
      }
      if (!this.store.isAgentDescendant(parent.id, target.id)) {
        throw new McpToolError(
          'OWNERSHIP_VIOLATION',
          `Agent "${parent.id}" cannot prune "${target.id}": a parent may only prune its own descendants.`,
          { callerAgentId: parent.id, targetAgentId: target.id },
        )
      }

      const { prunedAgents, deadEndsMessage } = this.store.transaction(() => {
        const pruned = this.store.pruneAgentSubtree(parent.id, target.id)

        const deadEndsChannel = this.store.getChannelByName(run.id, DEFAULT_CHANNEL_NAMES.deadEnds)
        if (!deadEndsChannel) {
          throw new McpToolError(
            'NOT_FOUND',
            `Channel "${DEFAULT_CHANNEL_NAMES.deadEnds}" not found for run "${run.id}"`,
          )
        }

        const summary = formatPruneSummary(parent, target, pruned, input.reason)
        const posted = this.store.postChannelMessage({
          runId: run.id,
          channelId: deadEndsChannel.id,
          senderAgentId: parent.id,
          senderLabel: formatSenderLabel(parent),
          body: summary,
          metadata: {
            type: 'branch_pruned',
            parentAgentId: parent.id,
            targetAgentId: target.id,
            prunedAgentIds: pruned.map((agent) => agent.id),
            reason: input.reason,
          },
          markReadForSender: true,
        })

        this.store.touchAgentActivity(parent.id)

        this.store.appendEvent({
          runId: run.id,
          agentId: parent.id,
          kind: 'branch_pruned',
          payload: {
            parentAgentId: parent.id,
            targetAgentId: target.id,
            prunedAgentIds: pruned.map((agent) => agent.id),
            reason: input.reason,
            deadEndsMessageId: posted.id,
          },
        })

        return { prunedAgents: pruned, deadEndsMessage: posted }
      })

      const prunedIds = prunedAgents.map((agent) => agent.id)
      if (prunedIds.length > 0) {
        await this.callbacks.terminateAgentSubtree?.(prunedIds, input.reason)
      }

      await this.callbacks.onBranchPruned?.({
        runId: run.id,
        parentAgentId: parent.id,
        targetAgentId: target.id,
        prunedAgents,
        reason: input.reason,
        deadEndsMessage,
      })

      return {
        targetAgentId: target.id,
        prunedAgents,
        deadEndsMessage,
        reason: input.reason,
      }
    } catch (error) {
      throw normalizeStoreError(error)
    }
  }

  async proposeSolution(
    context: ToolExecutionContext,
    rawInput: ProposeSolutionToolInput,
  ): Promise<ProposeSolutionToolResult> {
    try {
      const input = parseOrThrow(proposeSolutionInputSchema, rawInput)
      const { run, agent } = this.resolveRunAndAgent(context)
      this.assertAgentNotTerminal(agent, 'propose_solution')

      const artifacts = input.artifacts ?? []

      const proposal = this.store.transaction(() => {
        const created = this.store.createProposal({
          runId: run.id,
          agentId: agent.id,
          summary: input.summary,
          artifacts,
        })

        this.store.touchAgentActivity(agent.id)

        this.store.appendEvent({
          runId: run.id,
          agentId: agent.id,
          kind: 'solution_proposed',
          payload: {
            proposalId: created.id,
            agentId: agent.id,
            summary: created.summary,
            artifacts: created.artifacts,
          },
        })

        return created
      })

      await this.callbacks.onSolutionProposed?.({
        runId: run.id,
        agentId: agent.id,
        proposal,
      })

      return { proposal }
    } catch (error) {
      throw normalizeStoreError(error)
    }
  }
}
