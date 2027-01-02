import { formatUnreadMessagesDigest } from '@/orchestrator/prompts'
import {
  buildRunAddressingContext,
  DEFAULT_CHANNEL_NAMES,
  evaluateFindingsCompactionNeed,
  extractMessageWakeTargeting,
  formatFindingsCompactionHint,
  isAgentSubscribedToChannel,
  isFoldedMessage,
  isLeadCoordinatorAgent,
  shouldChannelMessageWakeAgent,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type ChannelRecord,
  type MessageRecord,
  type SprawlStore,
} from '@/store/index'

export type TurnBoundaryDecision =
  | {
      readonly action: 'send_turn'
      readonly message: string
      readonly unreadMessages: readonly MessageRecord[]
      readonly directPrompts: readonly string[]
    }
  | {
      readonly action: 'sleep'
    }

export interface WakeRequest {
  readonly agentId: string
  readonly reason: string
  readonly priority: number
}

export interface MessageRouterOptions {
  readonly store: SprawlStore
  readonly runId: string
  readonly onWakeAgent: (request: WakeRequest) => void
  readonly consumeLeadDelegationNudge?: () => string | null
}

interface BridgedMessageRead {
  readonly channelId: string
  readonly messageId: number
}

interface AgentRouterState {
  inTurn: boolean
  readonly pendingDirectPrompts: string[]
  readonly pendingBridgedReads: BridgedMessageRead[]
  readonly bridgedMessageIds: Set<number>
  spawnedChildrenThisTurn: boolean
}

function formatCrossBranchMentionPrompt(channel: ChannelRecord, message: MessageRecord): string {
  return `Cross-branch mention from ${message.senderLabel} in ${channel.name} (#${String(message.id)}):\n${message.body.trim()}`
}

/**
 * Counts unread wake-eligible messages for `agentId` across subscribed channels (enforcing
 * selective `#findings` routing while excluding `#dead-ends` and `nonWake: true` notices)
 * plus any unread cross-branch scoped `@mention` / `to` messages targeting `agentId`.
 */
export function countWakeEligibleUnreadMessages(store: SprawlStore, agentId: string): number {
  const agent = store.getAgent(agentId)
  if (agent === null || agent.role !== 'worker' || TERMINAL_AGENT_STATUSES.has(agent.status)) {
    return 0
  }

  let count = 0
  const unread = store.listUnreadChannelMessages(agentId, {
    excludeDeadEnds: true,
    excludeNonWake: true,
    excludeFolded: true,
  })
  if (unread.length > 0) {
    const { agentById, knownAgentIds, leadAgentId } = buildRunAddressingContext(
      store.listAgents(agent.runId),
    )
    for (const { channel, message } of unread) {
      const sender =
        message.senderAgentId !== null ? (agentById.get(message.senderAgentId) ?? null) : null
      if (
        shouldChannelMessageWakeAgent({
          candidate: agent,
          channel,
          message,
          sender,
          knownAgentIds,
          leadAgentId,
        })
      ) {
        count += 1
      }
    }
  }

  const crossBranchMentions = store.listUnreadCrossBranchMentions(agent.runId, {
    agentId: agent.id,
  })
  count += crossBranchMentions.length

  return count
}

/**
 * Wakes a sleeping parent once all of its direct children have reached terminal statuses,
 * enqueuing a synthesis prompt and recording the parent in `notifiedAllChildrenDoneParents`
 * so the notification is emitted at most once per cohort.
 */
export function wakeParentIfAllChildrenTerminal(params: {
  readonly store: SprawlStore
  readonly router: MessageRouter
  readonly parent: AgentRecord
  readonly notifiedAllChildrenDoneParents?: Set<string>
  readonly scheduleWake?: (agentId: string, reason: string, priority: number) => void
}): boolean {
  const { store, router, parent, notifiedAllChildrenDoneParents, scheduleWake } = params
  if (parent.status !== 'sleeping' || notifiedAllChildrenDoneParents?.has(parent.id) === true) {
    return false
  }
  const children = store.getAgentChildren(parent.id)
  if (
    children.length === 0 ||
    !children.every((child) => TERMINAL_AGENT_STATUSES.has(child.status))
  ) {
    return false
  }
  notifiedAllChildrenDoneParents?.add(parent.id)
  const summary = children.map((child) => `${child.id}:${child.status}`).join(', ')
  let prompt = `All child branches under \`${parent.id}\` have finished (${summary}). Synthesize findings to call \`propose_solution\`, spawn a new cohort if budget permits, or conclude.`
  if (isLeadCoordinatorAgent(parent)) {
    const run = store.getRun(parent.runId)
    const remainingBudget =
      run !== null ? Math.max(0, run.maxAgents - store.countAgents(run.id)) : 0
    const canSpawnNextCohort = run !== null && run.maxDepth >= 1 && remainingBudget >= 2
    prompt = canSpawnNextCohort
      ? [
          `All child branches under \`${parent.id}\` have finished (${summary}; ${String(remainingBudget)} agent budget remaining). Decide between:`,
          '1. **Next Cohort (Build / Compete / Falsify / Synthesize):** If Cohort 1 only produced research, diagnosis, or designs and real implementation/verification work remains, spawn Cohort 2 parallel builders/prototypes (or a `kind: "synthesizer"` + rival-model `kind: "falsifier"`) via `spawn_children` instead of implementing solo in `a0`.',
          '2. **Verify & Deliver:** If children already shipped complete, tested diffs/artifacts, inspect via `inspect_branch`, compose via `cherry_pick_branch`, or promote directly via `propose_solution({ summary, source_agent_id })`.',
        ].join('\n')
      : `All child branches under \`${parent.id}\` have finished (${summary}). Inspect real diffs/artifacts via \`inspect_branch\`, compose via \`cherry_pick_branch\` if needed, or promote a verified child branch directly via \`propose_solution({ summary, source_agent_id })\`.`
  }
  router.enqueueDirectPrompt(parent.id, prompt, {
    reason: 'all_children_completed',
    priority: 12,
  })
  scheduleWake?.(parent.id, 'all_children_completed', 12)
  return true
}

/**
 * Coordinates turn-boundary push + MCP pull message delivery and sleeping-agent wakeups.
 *
 * Invariants:
 * 1. Never interrupts an in-flight turn (`inTurn === true`). Incoming messages stay
 *    queued in SQLite (or in `pendingDirectPrompts` for orchestrator notifications).
 * 2. At turn completion, drains unread messages across subscribed channels atomically
 *    (advancing read watermarks via `store.readMessages`) and combines them with any
 *    queued direct notifications into a compact digest for `AgentSessionHandle.sendTurn()`.
 *    If the agent called `spawn_children` during this turn, it always yields its slot
 *    (transitioning to `sleeping`) first to prevent concurrency deadlocks.
 * 3. While `sleeping`, evaluates subscription wake rules:
 *    - `#findings` wakes only the sender's parent, `a0`, and explicitly targeted/`@mentioned`
 *      agents (unless `to: ["all"]` / `@all` / `metadata.wakeAll: true`). Unrelated sleeping
 *      siblings/cousins stay asleep and read `#findings` passively on their next turn.
 *    - Scoped channels (`#root`, `#cohort-*`) wake cohort members + parent owner, and bridge
 *      explicit cross-branch `to`/`@mention` targets via `enqueueDirectPrompt`.
 *    - `#global` wakes all sleeping workers.
 *    - `#dead-ends` and `metadata.nonWake: true` never wake sleeping agents.
 */
export class MessageRouter {
  private readonly store: SprawlStore
  private readonly runId: string
  private readonly onWakeAgent: (request: WakeRequest) => void
  private readonly consumeLeadDelegationNudge: (() => string | null) | undefined
  private readonly states = new Map<string, AgentRouterState>()

  constructor(options: MessageRouterOptions) {
    this.store = options.store
    this.runId = options.runId
    this.onWakeAgent = options.onWakeAgent
    this.consumeLeadDelegationNudge = options.consumeLeadDelegationNudge
  }

  private getOrCreateState(agentId: string): AgentRouterState {
    let state = this.states.get(agentId)
    if (state === undefined) {
      state = {
        inTurn: false,
        pendingDirectPrompts: [],
        pendingBridgedReads: [],
        bridgedMessageIds: new Set<number>(),
        spawnedChildrenThisTurn: false,
      }
      this.states.set(agentId, state)
    }
    return state
  }

  markTurnStarted(agentId: string): void {
    const state = this.getOrCreateState(agentId)
    state.inTurn = true
    state.spawnedChildrenThisTurn = false
  }

  markSpawnedChildrenInTurn(agentId: string): void {
    const state = this.getOrCreateState(agentId)
    state.spawnedChildrenThisTurn = true
  }

  didSpawnChildrenInTurn(agentId: string): boolean {
    return this.states.get(agentId)?.spawnedChildrenThisTurn ?? false
  }

  markTurnEnded(agentId: string): void {
    const state = this.getOrCreateState(agentId)
    state.inTurn = false
  }

  isInTurn(agentId: string): boolean {
    return this.states.get(agentId)?.inTurn ?? false
  }

  hasPendingDirectPrompts(agentId: string): boolean {
    const state = this.states.get(agentId)
    return state !== undefined && state.pendingDirectPrompts.length > 0
  }

  clearAgent(agentId: string): void {
    this.states.delete(agentId)
  }

  /**
   * Drops queued direct prompts for `agentId` while preserving its `inTurn` state
   * (used on explicit user interrupts / hard stops so stale notifications do not
   * auto-wake `a0` before the user enters their redirect). Advances SQLite read
   * watermarks for any discarded bridged cross-branch mentions so dropped prompts
   * neither leave permanent phantom `@` badges nor resurrect on `sprawl resume`.
   */
  clearPendingDirectPrompts(agentId: string): void {
    const state = this.states.get(agentId)
    if (state !== undefined) {
      state.pendingDirectPrompts.length = 0
      const droppedBridged = state.pendingBridgedReads.splice(0, state.pendingBridgedReads.length)
      for (const bridged of droppedBridged) {
        this.store.advanceMessageReadWatermark(agentId, bridged.channelId, bridged.messageId)
        state.bridgedMessageIds.delete(bridged.messageId)
      }
    }
  }

  /**
   * Restores a turn digest at the front of `pendingDirectPrompts` if `sendTurn()` fails
   * on a dying warm handle so the already-watermarked messages are never lost on restart.
   */
  requeueTurnMessage(agentId: string, message: string): void {
    const state = this.getOrCreateState(agentId)
    state.pendingDirectPrompts.unshift(message)
  }

  /**
   * Enqueues a direct orchestrator notification for `agentId` (e.g., human steering,
   * follow-up prompt, child deliverable, child stall alert, or child completion alert).
   *
   * - If the agent is mid-turn (`inTurn === true`), the prompt waits until turn completion.
   * - If the agent is `sleeping`, requests an immediate wake via `onWakeAgent`.
   */
  enqueueDirectPrompt(
    agentId: string,
    prompt: string,
    options: {
      readonly reason?: string
      readonly priority?: number
      readonly front?: boolean
      readonly bridgedRead?: BridgedMessageRead
    } = {},
  ): void {
    const agent = this.store.getAgent(agentId)
    if (agent === null || agent.runId !== this.runId || TERMINAL_AGENT_STATUSES.has(agent.status)) {
      return
    }
    const state = this.getOrCreateState(agentId)
    if (options.front === true) {
      state.pendingDirectPrompts.unshift(prompt)
    } else {
      state.pendingDirectPrompts.push(prompt)
    }
    if (options.bridgedRead !== undefined) {
      state.pendingBridgedReads.push(options.bridgedRead)
    }

    if (!state.inTurn && agent.status === 'sleeping') {
      this.onWakeAgent({
        agentId,
        reason: options.reason ?? 'direct_notification',
        priority: options.priority ?? 10,
      })
    }
  }

  private bridgeCrossBranchMention(params: {
    readonly candidate: AgentRecord
    readonly channel: ChannelRecord
    readonly message: MessageRecord
    readonly notifyWake: boolean
  }): { readonly bridged: boolean; readonly woken: boolean } {
    const { candidate, channel, message, notifyWake } = params
    const state = this.getOrCreateState(candidate.id)
    const alreadyBridged =
      state.bridgedMessageIds.has(message.id) ||
      this.store.getMessageReadWatermark(candidate.id, channel.id) >= message.id
    if (alreadyBridged) {
      return { bridged: false, woken: false }
    }

    state.bridgedMessageIds.add(message.id)
    const prompt = formatCrossBranchMentionPrompt(channel, message)
    const bridgedRead: BridgedMessageRead = { channelId: channel.id, messageId: message.id }

    if (notifyWake) {
      const willWakeNow = candidate.status === 'sleeping' && !this.isInTurn(candidate.id)
      this.enqueueDirectPrompt(candidate.id, prompt, {
        reason: `mention:${channel.name}`,
        priority: 10,
        bridgedRead,
      })
      return { bridged: true, woken: willWakeNow }
    }

    state.pendingDirectPrompts.push(prompt)
    state.pendingBridgedReads.push(bridgedRead)
    return { bridged: true, woken: false }
  }

  /**
   * Re-hydrates unread cross-branch scoped `@mention` / `to` messages from SQLite WAL
   * into `pendingDirectPrompts` (without firing `onWakeAgent` prematurely). Call during
   * `sprawl resume` before the worker wake loop so targeted unsubscribed workers wake
   * cleanly and advance their read watermarks upon delivery.
   */
  rehydrateUnreadCrossBranchMentions(): readonly string[] {
    const unreadMentions = this.store.listUnreadCrossBranchMentions(this.runId)
    if (unreadMentions.length === 0) {
      return []
    }

    const agentsById = new Map<string, AgentRecord>(
      this.store.listAgents(this.runId).map((agent) => [agent.id, agent]),
    )
    const rehydrated = new Set<string>()

    for (const entry of unreadMentions) {
      const candidate = agentsById.get(entry.targetAgentId)
      if (candidate === undefined || TERMINAL_AGENT_STATUSES.has(candidate.status)) {
        continue
      }
      const { bridged } = this.bridgeCrossBranchMention({
        candidate,
        channel: entry.channel,
        message: entry.message,
        notifyWake: false,
      })
      if (bridged) {
        rehydrated.add(candidate.id)
      }
    }

    return [...rehydrated]
  }

  /**
   * Evaluates wake rules when a new message is posted to `channel`.
   * Returns the list of sleeping agent IDs that were requested to wake.
   * For explicit cross-branch `to`/`@mention` targets on scoped channels that the target
   * is not subscribed to, bridges the message via `enqueueDirectPrompt`.
   */
  routeMessagePosted(params: {
    readonly channel: ChannelRecord
    readonly message: MessageRecord
    readonly senderAgentId: string | null
  }): readonly string[] {
    const { channel, message, senderAgentId } = params
    if (channel.kind === 'dead_ends' || message.metadata?.['nonWake'] === true) {
      return []
    }

    const runAgents = this.store.listAgents(this.runId)
    const { agentById, knownAgentIds, leadAgentId } = buildRunAddressingContext(runAgents)
    const effectiveSenderId = senderAgentId ?? message.senderAgentId
    const sender = effectiveSenderId !== null ? (agentById.get(effectiveSenderId) ?? null) : null
    const targeting = extractMessageWakeTargeting(message, sender, knownAgentIds, leadAgentId)

    const workers = runAgents.filter((agent) => agent.role === 'worker')
    const woken: string[] = []

    for (const candidate of workers) {
      if (candidate.id === effectiveSenderId) {
        continue
      }
      if (TERMINAL_AGENT_STATUSES.has(candidate.status)) {
        continue
      }

      const isExplicitTarget = targeting.wakeTargets.has(candidate.id)

      // Bridge explicit cross-branch mentions on scoped channels to unsubscribed agents
      if (
        channel.kind === 'scoped' &&
        isExplicitTarget &&
        !isAgentSubscribedToChannel(candidate, channel)
      ) {
        const result = this.bridgeCrossBranchMention({
          candidate,
          channel,
          message,
          notifyWake: true,
        })
        if (result.woken) {
          woken.push(candidate.id)
        }
        continue
      }

      if (candidate.status !== 'sleeping') {
        continue
      }
      if (this.isInTurn(candidate.id)) {
        continue
      }

      const shouldWake = shouldChannelMessageWakeAgent({
        candidate,
        channel,
        message,
        sender,
        knownAgentIds,
        leadAgentId,
      })
      if (!shouldWake) {
        continue
      }

      const priority =
        channel.kind === 'global'
          ? 15
          : isExplicitTarget
            ? 10
            : channel.ownerAgentId === candidate.id
              ? 8
              : 5
      this.onWakeAgent({
        agentId: candidate.id,
        reason: isExplicitTarget ? `mention:${channel.name}` : `message:${channel.name}`,
        priority,
      })
      woken.push(candidate.id)
    }

    return woken
  }

  /**
   * Called when an agent's active turn completes (`turn_complete`).
   *
   * Decides whether to immediately push the next turn (via `sendTurn`) with a digest of
   * unread messages / queued notifications, or let the agent transition to `sleeping`.
   */
  onTurnComplete(agentId: string): TurnBoundaryDecision {
    const state = this.getOrCreateState(agentId)
    const spawnedChildren = state.spawnedChildrenThisTurn
    state.inTurn = false
    state.spawnedChildrenThisTurn = false

    const agent = this.store.getAgent(agentId)
    if (agent === null || TERMINAL_AGENT_STATUSES.has(agent.status)) {
      state.pendingDirectPrompts.length = 0
      return { action: 'sleep' }
    }

    // If the agent called `spawn_children` during this turn (or is already sleeping in DB),
    // yield the concurrency slot so queued children can run without deadlock.
    // Any pending notifications remain queued and will be delivered when the parent wakes.
    if (spawnedChildren || agent.status === 'sleeping') {
      return { action: 'sleep' }
    }

    return this.buildNextTurnPayload(agent)
  }

  /**
   * Builds a wake digest for a `sleeping` agent that is about to resume execution after
   * re-acquiring a concurrency slot. Atomically advances SQLite read watermarks.
   */
  drainWakeDigest(agentId: string): TurnBoundaryDecision {
    const agent = this.store.getAgent(agentId)
    if (agent === null || TERMINAL_AGENT_STATUSES.has(agent.status)) {
      const state = this.states.get(agentId)
      if (state !== undefined) {
        state.pendingDirectPrompts.length = 0
      }
      return { action: 'sleep' }
    }
    return this.buildNextTurnPayload(agent)
  }

  /**
   * Checks whether `agentId` currently has any wake-eligible unread messages or queued direct
   * prompts without advancing SQLite read watermarks (`#dead-ends` never wakes sleeping agents).
   */
  hasPendingWork(agentId: string): boolean {
    if (this.hasPendingDirectPrompts(agentId)) {
      return true
    }
    const agent = this.store.getAgent(agentId)
    if (agent === null || TERMINAL_AGENT_STATUSES.has(agent.status)) {
      return false
    }
    return countWakeEligibleUnreadMessages(this.store, agentId) > 0
  }

  private buildNextTurnPayload(agent: AgentRecord): TurnBoundaryDecision {
    const state = this.getOrCreateState(agent.id)
    if (
      state.pendingDirectPrompts.length === 0 &&
      countWakeEligibleUnreadMessages(this.store, agent.id) === 0
    ) {
      return { action: 'sleep' }
    }

    // Bridge any unread cross-branch scoped mentions persisted directly in SQLite (e.g., via
    // sprawl-ctl or prior to routing) so turn-boundary delivery and watermark advancement stay
    // consistent with `countWakeEligibleUnreadMessages`.
    const unreadCrossBranch = this.store.listUnreadCrossBranchMentions(this.runId, {
      agentId: agent.id,
    })
    for (const entry of unreadCrossBranch) {
      this.bridgeCrossBranchMention({
        candidate: agent,
        channel: entry.channel,
        message: entry.message,
        notifyWake: false,
      })
    }

    const directPrompts = state.pendingDirectPrompts.splice(0, state.pendingDirectPrompts.length)
    const bridgedReads = state.pendingBridgedReads.splice(0, state.pendingBridgedReads.length)
    for (const bridged of bridgedReads) {
      this.store.advanceMessageReadWatermark(agent.id, bridged.channelId, bridged.messageId)
      state.bridgedMessageIds.delete(bridged.messageId)
    }

    const subscribedChannels = this.store.getSubscribedChannelsForAgent(agent.id)
    const channelsById = new Map<string, ChannelRecord>()
    for (const channel of subscribedChannels) {
      channelsById.set(channel.id, channel)
    }

    const readResult = this.store.readMessages({
      agentId: agent.id,
      unreadOnly: true,
      advanceWatermark: true,
    })

    const digestMessages = readResult.messages.filter(
      (msg) => msg.metadata?.['nonWake'] !== true && !isFoldedMessage(msg),
    )

    if (directPrompts.length === 0 && digestMessages.length === 0) {
      return { action: 'sleep' }
    }

    let findingsCompactionHint: string | undefined
    let delegationNudge: string | undefined
    if (isLeadCoordinatorAgent(agent)) {
      const findingsChannel = this.store.getChannelByName(
        this.runId,
        DEFAULT_CHANNEL_NAMES.findings,
      )
      if (findingsChannel !== null) {
        const allFindings = this.store.listChannelMessages(this.runId, findingsChannel.id)
        const hint = formatFindingsCompactionHint(evaluateFindingsCompactionNeed(allFindings))
        if (hint !== null) {
          findingsCompactionHint = hint
        }
      }
      const nudge = this.consumeLeadDelegationNudge?.()
      if (nudge !== null && nudge !== undefined && nudge.trim().length > 0) {
        delegationNudge = nudge
      }
    }

    const message = formatUnreadMessagesDigest({
      agent,
      messages: digestMessages,
      channelsById,
      directPrompts,
      ...(findingsCompactionHint !== undefined ? { findingsCompactionHint } : {}),
      ...(delegationNudge !== undefined ? { delegationNudge } : {}),
    })

    return {
      action: 'send_turn',
      message,
      unreadMessages: digestMessages,
      directPrompts,
    }
  }

  shouldChannelWakeAgent(
    agent: AgentRecord,
    channel: ChannelRecord,
    message: MessageRecord,
  ): boolean {
    const runAgents = this.store.listAgents(this.runId)
    const { agentById, knownAgentIds, leadAgentId } = buildRunAddressingContext(runAgents)
    const sender =
      message.senderAgentId !== null ? (agentById.get(message.senderAgentId) ?? null) : null
    return shouldChannelMessageWakeAgent({
      candidate: agent,
      channel,
      message,
      sender,
      knownAgentIds,
      leadAgentId,
    })
  }
}
