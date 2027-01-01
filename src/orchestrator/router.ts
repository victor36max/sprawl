import { formatUnreadMessagesDigest } from '@/orchestrator/prompts'
import {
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
}

interface AgentRouterState {
  inTurn: boolean
  readonly pendingDirectPrompts: string[]
  spawnedChildrenThisTurn: boolean
}

/**
 * Counts unread messages across all wake-eligible subscribed channels for `agentId`,
 * explicitly excluding `#dead-ends` and informational `nonWake` lifecycle notices
 * (which must never wake sleeping agents or suppress clean-exit stall detection).
 */
export function countWakeEligibleUnreadMessages(store: SprawlStore, agentId: string): number {
  const subscribed = store.getSubscribedChannelsForAgent(agentId)
  const eligibleChannelIds = subscribed
    .filter((channel) => channel.kind !== 'dead_ends')
    .map((channel) => channel.id)
  if (eligibleChannelIds.length === 0) {
    return 0
  }
  const placeholders = eligibleChannelIds.map(() => '?').join(', ')
  const row = store.db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM messages m
       LEFT JOIN message_reads mr
         ON mr.channel_id = m.channel_id AND mr.agent_id = ?
       WHERE m.channel_id IN (${placeholders})
         AND m.id > COALESCE(mr.last_read_message_id, 0)
         AND (m.sender_agent_id IS NULL OR m.sender_agent_id != ?)
         AND COALESCE(json_extract(m.metadata_json, '$.nonWake'), 0) != 1`,
    )
    .get(agentId, ...eligibleChannelIds, agentId)
  return Number(row?.['count'] ?? 0)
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
  router.enqueueDirectPrompt(
    parent.id,
    `All child branches under \`${parent.id}\` have finished (${summary}). Synthesize findings to call \`propose_solution\`, spawn a new cohort if budget permits, or conclude.`,
    { reason: 'all_children_completed', priority: 12 },
  )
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
 *    - Parents wake on child `#findings`, `propose_solution`, child questions in the
 *      parent-children scoped channel, child stalls/completions/failures, or `#global`.
 *    - Workers wake on sibling posts to their scoped channel, `#findings`, or `#global`.
 *    - `#dead-ends` never wakes sleeping agents (read passively on next turn/spawn).
 */
export class MessageRouter {
  private readonly store: SprawlStore
  private readonly runId: string
  private readonly onWakeAgent: (request: WakeRequest) => void
  private readonly states = new Map<string, AgentRouterState>()

  constructor(options: MessageRouterOptions) {
    this.store = options.store
    this.runId = options.runId
    this.onWakeAgent = options.onWakeAgent
  }

  private getOrCreateState(agentId: string): AgentRouterState {
    let state = this.states.get(agentId)
    if (state === undefined) {
      state = {
        inTurn: false,
        pendingDirectPrompts: [],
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
   * auto-wake `a0` before the user enters their redirect).
   */
  clearPendingDirectPrompts(agentId: string): void {
    const state = this.states.get(agentId)
    if (state !== undefined) {
      state.pendingDirectPrompts.length = 0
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

    if (!state.inTurn && agent.status === 'sleeping') {
      this.onWakeAgent({
        agentId,
        reason: options.reason ?? 'direct_notification',
        priority: options.priority ?? 10,
      })
    }
  }

  /**
   * Evaluates wake rules when a new message is posted to `channel`.
   * Returns the list of agent IDs that were requested to wake.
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

    const workers = this.store.listAgents(this.runId, { role: 'worker' })
    const woken: string[] = []

    for (const candidate of workers) {
      if (candidate.id === senderAgentId) {
        continue
      }
      if (TERMINAL_AGENT_STATUSES.has(candidate.status)) {
        continue
      }
      if (candidate.status !== 'sleeping') {
        continue
      }
      if (this.isInTurn(candidate.id)) {
        continue
      }

      const shouldWake = this.shouldChannelWakeAgent(candidate, channel)
      if (!shouldWake) {
        continue
      }

      const priority =
        channel.kind === 'global' ? 15 : channel.ownerAgentId === candidate.id ? 8 : 5
      this.onWakeAgent({
        agentId: candidate.id,
        reason: `message:${channel.name}`,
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

    const directPrompts = state.pendingDirectPrompts.splice(0, state.pendingDirectPrompts.length)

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

    const digestMessages = readResult.messages.filter((msg) => msg.metadata?.['nonWake'] !== true)

    if (directPrompts.length === 0 && digestMessages.length === 0) {
      return { action: 'sleep' }
    }

    const message = formatUnreadMessagesDigest({
      agent,
      messages: digestMessages,
      channelsById,
      directPrompts,
    })

    return {
      action: 'send_turn',
      message,
      unreadMessages: digestMessages,
      directPrompts,
    }
  }

  private shouldChannelWakeAgent(agent: AgentRecord, channel: ChannelRecord): boolean {
    if (channel.kind === 'global' || channel.kind === 'findings') {
      return true
    }
    if (channel.kind === 'scoped') {
      return agent.scopedChannelId === channel.id || channel.ownerAgentId === agent.id
    }
    return false
  }
}
