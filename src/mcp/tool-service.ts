import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { executeCherryPickBranch, executeInspectBranch } from '@/mcp/branch-tools'
import {
  assertSpawnDiversity,
  assertSpawnDiversityWithOverrides,
  assignProfilesForChildren,
  extractPoolFromRunConfig,
  type DiversityThresholds,
} from '@/mcp/diversity'
import {
  completeBranchInputSchema,
  formatZodIssues,
  McpToolError,
  normalizeMcpToolError,
  postMessageInputSchema,
  proposeSolutionInputSchema,
  pruneBranchInputSchema,
  readMessagesInputSchema,
  spawnChildrenInputSchema,
  type CherryPickBranchToolInput,
  type CherryPickBranchToolResult,
  type CompleteBranchToolInput,
  type CompleteBranchToolResult,
  type HarnessPoolProfile,
  type InspectBranchToolInput,
  type InspectBranchToolResult,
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
import {
  assertSafePathSegment,
  buildPostedDeadEndMetadata,
  buildPrunedDeadEndMetadata,
  buildRunAddressingContext,
  collectRunPriorDeadEnds,
  mergeAddressingMetadata,
  mergeDeadEndMetadata,
  resolveMessageAddressing,
  shouldChannelMessageWakeAgent,
  type DeadEndMetadata,
  type DeadEndOverrideRecord,
  type PriorDeadEnd,
  type SprawlStore,
} from '@/store/index'
import {
  DEFAULT_CHANNEL_NAMES,
  isLeadCoordinatorAgent,
  StoreError,
  StoreNotFoundError,
  StoreValidationError,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type ChannelRecord,
  type MessageRecord,
  type RunRecord,
} from '@/store/types'

export interface SprawlToolServiceOptions {
  readonly store: SprawlStore
  readonly callbacks?: SprawlToolCallbacks
  readonly harnessPool?: readonly HarnessPoolProfile[]
  readonly getUnhealthyProfiles?: () => ReadonlySet<string>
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
  if (store.dbPath !== ':memory:') {
    return join(dirname(resolve(store.dbPath)), bucket, safeChildId)
  }
  return join(run.rootPath, '.sprawl', 'runs', run.id, bucket, safeChildId)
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
    throw new McpToolError('INVALID_INPUT', formatZodIssues(parsed.error.issues))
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
  return normalizeMcpToolError(error)
}

function formatSenderLabel(agent: AgentRecord): string {
  return `${agent.id} (${agent.profileName})`
}

function formatPruneSummary(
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

export class SprawlToolService {
  readonly store: SprawlStore
  private readonly callbacks: SprawlToolCallbacks
  private readonly harnessPool: readonly HarnessPoolProfile[] | undefined
  private readonly getUnhealthyProfiles: (() => ReadonlySet<string>) | undefined
  private readonly diversityThresholds: Partial<DiversityThresholds> | undefined
  private readonly childIdFactory: (parent: AgentRecord, index: number) => string

  constructor(options: SprawlToolServiceOptions) {
    this.store = options.store
    this.callbacks = options.callbacks ?? {}
    this.harnessPool = options.harnessPool
    this.getUnhealthyProfiles = options.getUnhealthyProfiles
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

  private assertCanSpawnChildren(agent: AgentRecord): void {
    if (agent.specialization === 'falsifier') {
      throw new McpToolError(
        'ROLE_PERMISSION_DENIED',
        `Agent "${agent.id}" has specialization "falsifier" and cannot call spawn_children. Run repro tests or verification checks directly in your isolated workspace and report your [Falsification Verdict: FALSIFIED | SURVIVED] finding back to a0.`,
        { agentId: agent.id, specialization: agent.specialization, tool: 'spawn_children' },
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

  private collectPriorDeadEndsForRun(runId: string): PriorDeadEnd[] {
    const deadEndsChannel = this.store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.deadEnds)
    const deadEndMessages =
      deadEndsChannel !== null ? this.store.listChannelMessages(runId, deadEndsChannel.id) : []
    const prunedAgents = this.store.listAgents(runId, { status: 'pruned' })
    return collectRunPriorDeadEnds({ deadEndMessages, prunedAgents })
  }

  private findWakeCandidates(
    runId: string,
    sender: AgentRecord,
    channel: ChannelRecord,
    message: MessageRecord,
    knownAgentIds: ReadonlySet<string>,
    leadAgentId: string | null,
  ): string[] {
    if (channel.kind === 'dead_ends' || message.metadata?.['nonWake'] === true) {
      return []
    }

    const sleepingAgents = this.store.listAgents(runId, { role: 'worker', status: 'sleeping' })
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

  async postMessage(
    context: ToolExecutionContext,
    rawInput: PostMessageToolInput,
  ): Promise<PostMessageToolResult> {
    try {
      const input = parseOrThrow(postMessageInputSchema, rawInput)

      const { run, agent, channel, message, wakeCandidateAgentIds } = this.store.transaction(() => {
        const resolved = this.resolveRunAndAgent(context)
        this.assertAgentNotTerminal(resolved.agent, 'post_message')

        const targetChannel = this.resolveChannelForAgent(resolved.agent, input.channel, 'post')
        const hasStructuredDeadEndInput =
          input.root_cause !== undefined ||
          input.evidence !== undefined ||
          input.reopen_if !== undefined
        if (hasStructuredDeadEndInput && targetChannel.kind !== 'dead_ends') {
          throw new McpToolError(
            'INVALID_INPUT',
            'Structured dead-end fields (root_cause, evidence, reopen_if) are only supported when posting to channel "dead-ends".',
          )
        }

        const runAgents = this.store.listAgents(resolved.run.id)
        const { knownAgentIds, leadAgentId } = buildRunAddressingContext(runAgents)
        const addressing = resolveMessageAddressing({
          body: input.body,
          ...(input.to !== undefined ? { to: input.to } : {}),
          ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
          sender: resolved.agent,
          runAgents,
        })
        const addressedMetadata = mergeAddressingMetadata(input.metadata, addressing)
        const deadEnd =
          targetChannel.kind === 'dead_ends'
            ? buildPostedDeadEndMetadata({
                body: input.body,
                ...(input.root_cause !== undefined ? { rootCause: input.root_cause } : {}),
                ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
                ...(input.reopen_if !== undefined ? { reopenIf: input.reopen_if } : {}),
                ...(addressedMetadata !== null ? { existingMetadata: addressedMetadata } : {}),
              })
            : undefined
        const mergedMetadata =
          deadEnd !== undefined
            ? mergeDeadEndMetadata(addressedMetadata, deadEnd)
            : addressedMetadata

        const created = this.store.postChannelMessage({
          runId: resolved.run.id,
          channelId: targetChannel.id,
          senderAgentId: resolved.agent.id,
          senderLabel: formatSenderLabel(resolved.agent),
          body: input.body,
          metadata: mergedMetadata,
          markReadForSender: true,
        })

        this.store.touchAgentActivity(resolved.agent.id)

        const wakeIds = this.findWakeCandidates(
          resolved.run.id,
          resolved.agent,
          targetChannel,
          created,
          knownAgentIds,
          leadAgentId,
        )

        this.store.appendEvent({
          runId: resolved.run.id,
          agentId: resolved.agent.id,
          kind: 'message_posted',
          payload: {
            messageId: created.id,
            channelId: targetChannel.id,
            channelName: targetChannel.name,
            channelKind: targetChannel.kind,
            logicalChannel: input.channel,
            wakeCandidateAgentIds: wakeIds,
            ...(addressing.mentions.length > 0 ? { mentions: [...addressing.mentions] } : {}),
            ...(addressing.wakeTargets.length > 0
              ? { wakeTargets: [...addressing.wakeTargets] }
              : {}),
            ...(addressing.wakeAll ? { wakeAll: true } : {}),
            ...(deadEnd !== undefined ? { deadEnd } : {}),
          },
        })

        return {
          run: resolved.run,
          agent: resolved.agent,
          channel: targetChannel,
          message: created,
          wakeCandidateAgentIds: wakeIds,
        }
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
      this.assertCanSpawnChildren(parentSnapshot)

      if (parentSnapshot.status !== 'running' && parentSnapshot.status !== 'sleeping') {
        throw new McpToolError(
          'AGENT_NOT_ACTIVE',
          `Agent "${parentSnapshot.id}" must be running or sleeping to spawn children (current status: "${parentSnapshot.status}")`,
          { agentId: parentSnapshot.id, status: parentSnapshot.status },
        )
      }

      const pool = this.harnessPool ?? extractPoolFromRunConfig(run.config)
      const initialExistingChildren = this.store.getAgentChildren(parentSnapshot.id)
      const initialPriorDeadEnds = this.collectPriorDeadEndsForRun(run.id)

      // Pre-validate diversity (including cross-tree #dead-ends) and profile assignments before allocating workspaces
      assertSpawnDiversity({
        run,
        parent: parentSnapshot,
        totalAgentsInRun: this.store.countAgents(run.id),
        existingChildren: initialExistingChildren,
        priorDeadEnds: initialPriorDeadEnds,
        children: input.children,
        ...(this.diversityThresholds ? { thresholds: this.diversityThresholds } : {}),
      })

      const assignedProfiles = assignProfilesForChildren(
        input.children,
        pool,
        parentSnapshot,
        initialExistingChildren.length,
        this.getUnhealthyProfiles?.(),
      )

      // Allocate child IDs and workspaces prior to DB write transaction, rolling back created workspaces on failure
      const plannedChildren: Array<{
        readonly id: string
        readonly spec: SpawnChildrenToolInput['children'][number]
        readonly profile: HarnessPoolProfile
        readonly workspacePath: string
      }> = []
      const createdWorkspaces: Array<{ readonly childId: string; readonly workspacePath: string }> =
        []

      let committed: SpawnChildrenToolResult
      try {
        for (let i = 0; i < input.children.length; i += 1) {
          const spec = input.children[i]
          const profile = assignedProfiles[i]
          if (!spec || !profile) {
            continue
          }
          const childId = this.childIdFactory(parentSnapshot, initialExistingChildren.length + i)
          let workspacePath: string
          if (this.callbacks.createChildWorkspace) {
            workspacePath = await this.callbacks.createChildWorkspace({
              run,
              parent: parentSnapshot,
              childId,
              index: i,
              spec,
              profile,
            })
            createdWorkspaces.push({ childId, workspacePath })
          } else {
            workspacePath = defaultChildWorkspacePath(this.store, run, childId)
          }

          plannedChildren.push({
            id: childId,
            spec,
            profile,
            workspacePath,
          })
        }

        // Atomically re-verify caps/diversity and create cohort channel & children while preserving parent status
        committed = this.store.transaction(() => {
          const freshParent = this.store.getAgent(parentSnapshot.id)
          if (!freshParent) {
            throw new McpToolError('NOT_FOUND', `Agent "${parentSnapshot.id}" not found`)
          }
          this.assertAgentNotTerminal(freshParent, 'spawn_children')
          this.assertCanSpawnChildren(freshParent)
          if (freshParent.status !== 'running' && freshParent.status !== 'sleeping') {
            throw new McpToolError(
              'AGENT_NOT_ACTIVE',
              `Agent "${freshParent.id}" must be running or sleeping to spawn children (current status: "${freshParent.status}")`,
            )
          }

          const totalAgentsNow = this.store.countAgents(run.id)
          const existingChildrenNow = this.store.getAgentChildren(freshParent.id)
          const priorDeadEndsNow = this.collectPriorDeadEndsForRun(run.id)

          const { remainingBudgetAfterSpawn: remainingAgentBudget, approvedDeadEndOverrides } =
            assertSpawnDiversityWithOverrides({
              run,
              parent: freshParent,
              totalAgentsInRun: totalAgentsNow,
              existingChildren: existingChildrenNow,
              priorDeadEnds: priorDeadEndsNow,
              children: input.children,
              ...(this.diversityThresholds ? { thresholds: this.diversityThresholds } : {}),
            })

          let scopedChannel = this.findOwnedChildrenChannel(run.id, freshParent.id)
          if (scopedChannel === null) {
            if (isLeadCoordinatorAgent(freshParent)) {
              const rootChannel = this.store.getChannelByName(
                run.id,
                DEFAULT_CHANNEL_NAMES.rootScoped,
              )
              scopedChannel =
                rootChannel !== null
                  ? this.store.setChannelOwner(rootChannel.id, freshParent.id)
                  : this.store.createScopedChannelForParent(run.id, freshParent.id)
            } else {
              scopedChannel = this.store.createScopedChannelForParent(run.id, freshParent.id)
            }
          }

          const createdChildren: AgentRecord[] = []
          for (const planned of plannedChildren) {
            const created = this.store.createAgent({
              id: planned.id,
              runId: run.id,
              parentId: freshParent.id,
              depth: freshParent.depth + 1,
              role: 'worker',
              specialization: planned.spec.kind ?? 'explorer',
              turnBudget: planned.spec.max_turns ?? null,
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

          // Keep an actively running parent in `running` status until its current CLI turn
          // actually settles (`turn_complete` / clean exit in AgentRunner) so mid-turn
          // `spawn_children` never displays SLEEPING or trips the watchdog's `sat sleeping`
          // check. Already-sleeping parents (e.g. `expandBranch` / `auto_expand`) stay `sleeping`.
          const updatedParent = this.store.touchAgentActivity(freshParent.id)

          const recordedDeadEndOverrides: DeadEndOverrideRecord[] =
            approvedDeadEndOverrides.flatMap((override) => {
              const child = createdChildren[override.childIndex]
              if (!child) {
                return []
              }
              return [
                {
                  childAgentId: child.id,
                  deadEndId: override.deadEndId,
                  ...(override.deadEndMessageId !== undefined
                    ? { deadEndMessageId: override.deadEndMessageId }
                    : {}),
                  overrideReason: override.overrideReason,
                  reopenIf: override.reopenIf,
                },
              ]
            })

          for (const overrideRecord of recordedDeadEndOverrides) {
            this.store.appendEvent({
              runId: run.id,
              agentId: freshParent.id,
              kind: 'dead_end_overridden',
              payload: {
                parentId: freshParent.id,
                ...overrideRecord,
              },
            })
          }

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
              ...(recordedDeadEndOverrides.length > 0
                ? { deadEndOverrides: recordedDeadEndOverrides }
                : {}),
            },
          })

          return {
            parent: updatedParent,
            scopedChannel,
            children: createdChildren,
            remainingAgentBudget,
            ...(recordedDeadEndOverrides.length > 0
              ? { deadEndOverrides: recordedDeadEndOverrides }
              : {}),
          }
        })
      } catch (error) {
        if (this.callbacks.cleanupChildWorkspace && createdWorkspaces.length > 0) {
          for (let i = createdWorkspaces.length - 1; i >= 0; i -= 1) {
            const entry = createdWorkspaces[i]
            if (!entry) {
              continue
            }
            try {
              await this.callbacks.cleanupChildWorkspace({
                run,
                parent: parentSnapshot,
                childId: entry.childId,
                workspacePath: entry.workspacePath,
              })
            } catch {
              // Best-effort rollback: preserve original spawn error and continue cleaning remaining workspaces.
            }
          }
        }
        throw error
      }

      await this.callbacks.onChildrenSpawned?.({
        runId: run.id,
        parent: committed.parent,
        scopedChannel: committed.scopedChannel,
        children: committed.children,
        ...(committed.deadEndOverrides !== undefined
          ? { deadEndOverrides: committed.deadEndOverrides }
          : {}),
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

      const outcome = this.store.transaction(() => {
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

        const pruned = this.store.pruneAgentSubtree(parent.id, target.id)
        if (pruned.length === 0) {
          if (target.status === 'pruned') {
            return {
              runId: run.id,
              parentId: parent.id,
              targetId: target.id,
              alreadyPruned: true as const,
              prunedAgents: [] as AgentRecord[],
              deadEndsMessage: null,
            }
          }
          throw new McpToolError(
            'AGENT_NOT_ACTIVE',
            `Cannot prune branch "${target.id}": target is already in terminal status "${target.status}" and has no active descendants.`,
            { targetAgentId: target.id, status: target.status },
          )
        }

        const deadEndsChannel = this.store.getChannelByName(run.id, DEFAULT_CHANNEL_NAMES.deadEnds)
        if (!deadEndsChannel) {
          throw new McpToolError(
            'NOT_FOUND',
            `Channel "${DEFAULT_CHANNEL_NAMES.deadEnds}" not found for run "${run.id}"`,
          )
        }

        const prunedAgentIds = pruned.map((agent) => agent.id)
        const deadEnd = buildPrunedDeadEndMetadata({
          target,
          prunedAgentIds,
          reason: input.reason,
          ...(input.root_cause !== undefined ? { rootCause: input.root_cause } : {}),
          ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
          ...(input.reopen_if !== undefined ? { reopenIf: input.reopen_if } : {}),
          source: 'prune_branch',
        })
        const summary = formatPruneSummary(parent, target, pruned, input.reason, deadEnd, {
          ...(input.root_cause !== undefined ? { rootCause: input.root_cause } : {}),
          ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
          ...(input.reopen_if !== undefined ? { reopenIf: input.reopen_if } : {}),
        })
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
            prunedAgentIds,
            reason: input.reason,
            deadEnd,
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
            prunedAgentIds,
            reason: input.reason,
            deadEnd,
            deadEndsMessageId: posted.id,
          },
        })

        return {
          runId: run.id,
          parentId: parent.id,
          targetId: target.id,
          alreadyPruned: false as const,
          prunedAgents: pruned,
          deadEndsMessage: posted,
        }
      })

      if (outcome.alreadyPruned) {
        return {
          targetAgentId: outcome.targetId,
          prunedAgents: [],
          deadEndsMessage: null,
          alreadyPruned: true,
          reason: input.reason,
        }
      }

      const prunedIds = outcome.prunedAgents.map((agent) => agent.id)
      await this.callbacks.terminateAgentSubtree?.(prunedIds, input.reason)

      await this.callbacks.onBranchPruned?.({
        runId: outcome.runId,
        parentAgentId: outcome.parentId,
        targetAgentId: outcome.targetId,
        prunedAgents: outcome.prunedAgents,
        reason: input.reason,
        deadEndsMessage: outcome.deadEndsMessage,
      })

      return {
        targetAgentId: outcome.targetId,
        prunedAgents: outcome.prunedAgents,
        deadEndsMessage: outcome.deadEndsMessage,
        alreadyPruned: false,
        reason: input.reason,
      }
    } catch (error) {
      throw normalizeStoreError(error)
    }
  }

  async completeBranch(
    context: ToolExecutionContext,
    rawInput: CompleteBranchToolInput = {},
  ): Promise<CompleteBranchToolResult> {
    try {
      const input = parseOrThrow(completeBranchInputSchema, rawInput)
      const summary = input.summary ?? null

      const outcome = this.store.transaction(() => {
        const { run, agent: caller } = this.resolveRunAndAgent(context)
        this.assertAgentNotTerminal(caller, 'complete_branch')

        const targetId = input.child_agent_id ?? caller.id
        const isSelf = targetId === caller.id

        let target: AgentRecord
        if (isSelf) {
          if (caller.depth < 1) {
            throw new McpToolError(
              'INVALID_INPUT',
              `Root agent "${caller.id}" at depth 0 cannot self-complete via complete_branch; call propose_solution to submit the run answer or pass child_agent_id to mark a finished child track complete.`,
              { callerAgentId: caller.id, depth: caller.depth },
            )
          }
          target = caller
        } else {
          const loaded = this.store.getAgent(targetId)
          if (!loaded) {
            throw new McpToolError('NOT_FOUND', `Target child agent "${targetId}" not found`)
          }
          if (loaded.runId !== run.id) {
            throw new McpToolError(
              'OWNERSHIP_VIOLATION',
              `Agent "${loaded.id}" belongs to run "${loaded.runId}", not "${run.id}"`,
            )
          }
          if (!this.store.isAgentDescendant(caller.id, loaded.id)) {
            throw new McpToolError(
              'OWNERSHIP_VIOLATION',
              `Agent "${caller.id}" cannot complete "${loaded.id}": an agent may only complete itself (at depth >= 1) or its own descendants.`,
              { callerAgentId: caller.id, targetAgentId: loaded.id },
            )
          }
          target = loaded
        }

        const subtreeBefore = [target, ...this.store.getAgentDescendants(target.id)]
        const previousStatuses: Record<string, AgentRecord['status']> = {}
        for (const member of subtreeBefore) {
          if (!TERMINAL_AGENT_STATUSES.has(member.status)) {
            previousStatuses[member.id] = member.status
          }
        }

        const completed = this.store.completeAgentSubtree(target.id)
        if (completed.length === 0) {
          if (target.status === 'completed') {
            return {
              runId: run.id,
              callerId: caller.id,
              parentId: target.parentId,
              targetId: target.id,
              isSelf,
              alreadyCompleted: true as const,
              completedAgents: [] as AgentRecord[],
              previousStatuses: {} as Readonly<Record<string, AgentRecord['status']>>,
            }
          }
          throw new McpToolError(
            'AGENT_NOT_ACTIVE',
            `Cannot complete branch "${target.id}": target is already in terminal status "${target.status}" and has no active descendants.`,
            { targetAgentId: target.id, status: target.status },
          )
        }

        if (!isSelf) {
          this.store.touchAgentActivity(caller.id)
        }

        this.store.appendEvent({
          runId: run.id,
          agentId: caller.id,
          kind: 'branch_completed',
          payload: {
            callerAgentId: caller.id,
            parentAgentId: target.parentId,
            targetAgentId: target.id,
            completedAgentIds: completed.map((agent) => agent.id),
            previousStatuses,
            summary,
          },
        })

        return {
          runId: run.id,
          callerId: caller.id,
          parentId: target.parentId,
          targetId: target.id,
          isSelf,
          alreadyCompleted: false as const,
          completedAgents: completed,
          previousStatuses,
        }
      })

      if (outcome.alreadyCompleted) {
        return {
          targetAgentId: outcome.targetId,
          completedAgents: [],
          alreadyCompleted: true,
          summary,
        }
      }

      // Stop non-self completed agents immediately to release concurrency slots while keeping
      // workspaces and #findings intact. If a running child completed itself mid-MCP call, let
      // the HTTP response return cleanly while AgentRunner enforces bounded grace teardown.
      const stopIds = outcome.completedAgents
        .map((agent) => agent.id)
        .filter((id) => !(outcome.isSelf && id === outcome.callerId))
      if (stopIds.length > 0) {
        await this.callbacks.stopCompletedAgentSubtree?.(
          stopIds,
          summary ?? `Branch ${outcome.targetId} completed`,
        )
      }

      await this.callbacks.onBranchCompleted?.({
        runId: outcome.runId,
        callerAgentId: outcome.callerId,
        parentAgentId: outcome.parentId,
        targetAgentId: outcome.targetId,
        completedAgents: outcome.completedAgents,
        previousStatuses: outcome.previousStatuses,
        summary,
      })

      return {
        targetAgentId: outcome.targetId,
        completedAgents: outcome.completedAgents,
        alreadyCompleted: false,
        summary,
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
      const artifacts = input.artifacts ?? []

      const { run, agent, proposal } = this.store.transaction(() => {
        const resolved = this.resolveRunAndAgent(context)
        this.assertAgentNotTerminal(resolved.agent, 'propose_solution')

        const created = this.store.createProposal({
          runId: resolved.run.id,
          agentId: resolved.agent.id,
          summary: input.summary,
          artifacts,
        })

        this.store.touchAgentActivity(resolved.agent.id)

        this.store.appendEvent({
          runId: resolved.run.id,
          agentId: resolved.agent.id,
          kind: 'solution_proposed',
          payload: {
            proposalId: created.id,
            agentId: resolved.agent.id,
            summary: created.summary,
            artifacts: created.artifacts,
          },
        })

        return { run: resolved.run, agent: resolved.agent, proposal: created }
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

  async inspectBranch(
    context: ToolExecutionContext,
    rawInput: InspectBranchToolInput,
  ): Promise<InspectBranchToolResult> {
    return executeInspectBranch({
      store: this.store,
      callbacks: this.callbacks,
      context,
      rawInput,
    })
  }

  async cherryPickBranch(
    context: ToolExecutionContext,
    rawInput: CherryPickBranchToolInput,
  ): Promise<CherryPickBranchToolResult> {
    return executeCherryPickBranch({
      store: this.store,
      callbacks: this.callbacks,
      context,
      rawInput,
    })
  }
}
