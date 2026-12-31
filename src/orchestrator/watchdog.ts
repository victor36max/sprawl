import { normalizeTextForSimilarity } from '@/mcp/diversity'
import { countWakeEligibleUnreadMessages } from '@/orchestrator/router'
import {
  DEFAULT_LEAD_FRAMING_TURN_BUDGET,
  DEFAULT_MAX_LEAD_CRITIC_REVISIONS,
  DEFAULT_STALL_IDLE_MS,
  DEFAULT_STALL_TURN_BUDGET,
  type CapKind,
  type StallReason,
  type WatchdogConfig,
} from '@/orchestrator/types'
import {
  DEFAULT_CHANNEL_NAMES,
  isLeadCoordinatorAgent,
  LEAD_COORDINATOR_AGENT_ID,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type ProposalRecord,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import { meetsTargetScore } from '@/verify/numeric-score'

/**
 * Returns `true` when `proposal` has already satisfied an objective run's terminal
 * winning condition (`pass-fail` exit 0, or `numeric` score meeting/beating `targetScore`).
 * Leading `numeric` best-of-sprawl proposals whose target has not been reached return `false`
 * so the swarm continues competing and stall detection stays active.
 */
export function isObjectiveWinningProposal(run: RunRecord, proposal: ProposalRecord): boolean {
  if (run.verifyCmd === null || proposal.verifierExitCode !== 0) {
    return false
  }
  if (run.verifyMode === 'numeric') {
    return (
      proposal.verifierScore !== null &&
      run.targetScore !== null &&
      meetsTargetScore(proposal.verifierScore, run.targetScore, run.verifyDirection ?? 'max')
    )
  }
  return true
}

export interface WatchdogStallDecision {
  readonly agent: AgentRecord
  readonly reason: StallReason
  readonly detail: string
  readonly action: 'wake_parent' | 'auto_expand' | 'mark_exhausted'
  readonly parentAgentId: string | null
}

export interface WatchdogCapViolation {
  readonly cap: CapKind
  readonly detail: string
}

export interface WatchdogSweepResult {
  readonly capViolation: WatchdogCapViolation | null
  readonly stalls: readonly WatchdogStallDecision[]
}

export interface LeadFramingNudgeDecision {
  readonly turnsUsed: number
  readonly budget: number
}

interface AgentProgressTracker {
  turnsSinceProgress: number
  totalTurns: number
  leadFramingNudgesSent: number
  consecutiveCriticRevisions: number
  lastProgressMs: number
  lastActivityMs: number
  lastSleepingActivityMs: number | null
  stallReported: boolean
  autoExpansionCount: number
  deliveredOutput: boolean
}

interface DeliveryState {
  readonly deliveredAgentIds: ReadonlySet<string>
  readonly excludedProposalIds: ReadonlySet<string>
}

export interface SwarmWatchdogOptions {
  readonly store: SprawlStore
  readonly runId: string
  readonly config?: WatchdogConfig
  readonly maxTimeMs?: number
  readonly maxCostUsd?: number
  readonly startedAtMs: number
  readonly nowMs?: () => number
  readonly isAgentInTurn?: (agentId: string) => boolean
}

/**
 * Tracks per-agent progress (novel `#findings`, score improvements, turns, wall-clock)
 * and evaluates stall conditions + run-level caps (`--max-time`, `--max-cost`,
 * `--max-depth`, `--max-agents`).
 */
export class SwarmWatchdog {
  private readonly store: SprawlStore
  private readonly runId: string
  private readonly defaultTurnBudget: number
  private readonly leadFramingTurnBudget: number
  private readonly turnBudgetByDepth: Readonly<Record<number, number>>
  private readonly defaultIdleMs: number
  private readonly idleMsByDepth: Readonly<Record<number, number>>
  private readonly maxAutoExpansionsPerAgent: number
  private readonly maxLeadCriticRevisions: number
  private maxTimeMs: number | undefined
  private maxCostUsd: number | undefined
  private readonly startedAtMs: number
  private readonly nowMs: () => number
  private readonly isAgentInTurn: ((agentId: string) => boolean) | undefined

  private readonly trackers = new Map<string, AgentProgressTracker>()
  private readonly seenFindingFingerprints = new Set<string>()
  private readonly ignoredProposalIds = new Set<string>()
  private readonly leadFramingDisabledAgents = new Set<string>()

  constructor(options: SwarmWatchdogOptions) {
    this.store = options.store
    this.runId = options.runId
    this.defaultTurnBudget = Math.max(
      1,
      options.config?.defaultTurnBudget ?? DEFAULT_STALL_TURN_BUDGET,
    )
    this.leadFramingTurnBudget = Math.max(
      1,
      Math.floor(options.config?.leadFramingTurnBudget ?? DEFAULT_LEAD_FRAMING_TURN_BUDGET),
    )
    this.turnBudgetByDepth = options.config?.turnBudgetByDepth ?? {}
    this.defaultIdleMs = Math.max(1, options.config?.defaultIdleMs ?? DEFAULT_STALL_IDLE_MS)
    this.idleMsByDepth = options.config?.idleMsByDepth ?? {}
    this.maxAutoExpansionsPerAgent = Math.max(0, options.config?.maxAutoExpansionsPerAgent ?? 1)
    this.maxLeadCriticRevisions = Math.max(
      0,
      Math.floor(options.config?.maxLeadCriticRevisions ?? DEFAULT_MAX_LEAD_CRITIC_REVISIONS),
    )
    this.maxTimeMs = options.maxTimeMs
    this.maxCostUsd = options.maxCostUsd
    this.startedAtMs = options.startedAtMs
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.isAgentInTurn = options.isAgentInTurn
  }

  getMaxTimeMs(): number | undefined {
    return this.maxTimeMs
  }

  getMaxCostUsd(): number | undefined {
    return this.maxCostUsd
  }

  updateCaps(caps: {
    readonly maxTimeMs?: number | null
    readonly maxCostUsd?: number | null
  }): void {
    if (caps.maxTimeMs !== undefined) {
      this.maxTimeMs = caps.maxTimeMs === null ? undefined : caps.maxTimeMs
    }
    if (caps.maxCostUsd !== undefined) {
      this.maxCostUsd = caps.maxCostUsd === null ? undefined : caps.maxCostUsd
    }
  }

  ignoreProposals(proposalIds: readonly string[]): void {
    for (const id of proposalIds) {
      this.ignoredProposalIds.add(id)
    }
  }

  disableLeadFramingGuardrail(agentId: string): void {
    this.leadFramingDisabledAgents.add(agentId)
  }

  isUnexpandedLeadCoordinator(agent: AgentRecord): boolean {
    if (this.leadFramingDisabledAgents.has(agent.id)) {
      return false
    }
    return isLeadCoordinatorAgent(agent) && this.store.getAgentChildren(agent.id).length === 0
  }

  /**
   * Evaluates whether a sleeping unexpanded root coordinator `a0` is eligible for a
   * `lead_framing_nudge` wake instead of being treated as stalled/exhausted. Records the
   * nudge attempt when returning a decision so broken 0-turn clean-exit drivers cannot loop.
   */
  consumeLeadFramingNudge(agentId: string): LeadFramingNudgeDecision | null {
    const run = this.store.getRun(this.runId)
    const agent = this.store.getAgent(agentId)
    if (run === null || agent === null || agent.role !== 'worker' || agent.status !== 'sleeping') {
      return null
    }
    const tracker = this.getOrCreateTracker(agent.id)
    if (!this.canDeferForLeadFramingNudge(run, agent, tracker)) {
      return null
    }
    const { framingTurns } = this.getLeadFramingProgress(agent, tracker)
    tracker.leadFramingNudgesSent += 1
    return {
      turnsUsed: framingTurns,
      budget: this.leadFramingTurnBudget,
    }
  }

  getTurnBudgetForDepth(depth: number): number {
    const override = this.turnBudgetByDepth[depth]
    if (override !== undefined && Number.isFinite(override) && override >= 1) {
      return Math.floor(override)
    }
    return this.defaultTurnBudget
  }

  getIdleBudgetForDepth(depth: number): number {
    const override = this.idleMsByDepth[depth]
    if (override !== undefined && Number.isFinite(override) && override >= 1) {
      return override
    }
    return this.defaultIdleMs
  }

  private getOrCreateTracker(agentId: string): AgentProgressTracker {
    let tracker = this.trackers.get(agentId)
    if (tracker === undefined) {
      const now = this.nowMs()
      tracker = {
        turnsSinceProgress: 0,
        totalTurns: 0,
        leadFramingNudgesSent: 0,
        consecutiveCriticRevisions: 0,
        lastProgressMs: now,
        lastActivityMs: now,
        lastSleepingActivityMs: null,
        stallReported: false,
        autoExpansionCount: 0,
        deliveredOutput: false,
      }
      this.trackers.set(agentId, tracker)
    }
    return tracker
  }

  registerAgent(agentId: string): void {
    this.getOrCreateTracker(agentId)
  }

  /**
   * Records a completed turn for `agentId`. Returns a stall decision immediately if
   * the per-depth turn budget has been exceeded without progress.
   */
  recordTurnCompleted(agentId: string): WatchdogStallDecision | null {
    const tracker = this.getOrCreateTracker(agentId)
    tracker.totalTurns += 1
    tracker.lastSleepingActivityMs = null

    const run = this.store.getRun(this.runId)
    const agent = this.store.getAgent(agentId)
    if (run === null || agent === null || agent.role !== 'worker') {
      return null
    }
    if (TERMINAL_AGENT_STATUSES.has(agent.status)) {
      return null
    }

    if (this.isUnexpandedLeadCoordinator(agent)) {
      tracker.turnsSinceProgress += 1
      const framingTurns = Math.max(tracker.totalTurns, agent.turnCount)
      if (framingTurns >= this.leadFramingTurnBudget && !tracker.stallReported) {
        if (this.hasOpenProposal(run, agent.id)) {
          return null
        }
        tracker.stallReported = true
        return this.resolveStallAction(
          run,
          agent,
          'turn_budget_exceeded',
          `Lead coordinator "${agent.id}" completed ${String(framingTurns)} framing turn(s) (budget ${String(this.leadFramingTurnBudget)}) without calling spawn_children or propose_solution.`,
        )
      }
      return null
    }

    // Active parent coordination turns while any descendant is still executing (`running` / `queued`)
    // do not burn `turnsSinceProgress`, so multi-cohort and depth-2+ coordinators (especially depth-0
    // lead `a0`) do not accumulate stalled turns while overseeing active subtrees and die once work finishes.
    if (this.hasExecutingDescendants(agent.id)) {
      const now = this.nowMs()
      tracker.lastProgressMs = now
      tracker.lastActivityMs = now
      return null
    }

    tracker.turnsSinceProgress += 1

    const budget = this.getTurnBudgetForDepth(agent.depth)
    if (tracker.turnsSinceProgress >= budget && !tracker.stallReported) {
      // Do not flag workers with actively open proposals
      if (this.hasOpenProposal(run, agent.id)) {
        return null
      }
      tracker.stallReported = true
      return this.resolveStallAction(
        run,
        agent,
        'turn_budget_exceeded',
        `Completed ${String(tracker.turnsSinceProgress)} turns at depth ${String(agent.depth)} (budget ${String(budget)}) without score improvement or novel #findings.`,
      )
    }

    return null
  }

  /**
   * Records a `#findings` message; resets progress counters only if the finding is novel
   * (non-duplicate normalized text) so repeated boilerplate does not defeat the watchdog.
   * When a child posts a novel finding, also refreshes coordination progress on its active
   * parent and root lead coordinator `a0`.
   */
  recordFindingPosted(agentId: string, body: string): boolean {
    const fingerprint = normalizeTextForSimilarity(body)
    if (fingerprint.length === 0 || this.seenFindingFingerprints.has(fingerprint)) {
      return false
    }
    this.seenFindingFingerprints.add(fingerprint)
    const tracker = this.getOrCreateTracker(agentId)
    tracker.deliveredOutput = true
    this.recordProgress(agentId)

    const sender = this.store.getAgent(agentId)
    if (sender !== null) {
      if (sender.parentId !== null) {
        const parent = this.store.getAgent(sender.parentId)
        if (parent !== null && !TERMINAL_AGENT_STATUSES.has(parent.status)) {
          this.recordCoordinatorProgress(parent.id)
        }
      }
      if (sender.depth > 0 && sender.parentId !== LEAD_COORDINATOR_AGENT_ID) {
        const lead = this.store.getAgent(LEAD_COORDINATOR_AGENT_ID)
        if (
          lead !== null &&
          lead.runId === this.runId &&
          isLeadCoordinatorAgent(lead) &&
          !TERMINAL_AGENT_STATUSES.has(lead.status)
        ) {
          this.recordCoordinatorProgress(lead.id)
        }
      }
    }
    return true
  }

  /**
   * Records a live activity heartbeat for a running worker (e.g., streaming `text`,
   * `tool_call`, `tool_result`, or `post_message`). Prevents false-positive mid-turn
   * idle stalls while preserving `turnsSinceProgress` and `lastProgressMs` for
   * multi-turn budget and sleeping-worker stall detection.
   */
  recordActivity(agentId: string): void {
    const now = this.nowMs()
    const tracker = this.getOrCreateTracker(agentId)
    tracker.lastActivityMs = now
    const agent = this.store.getAgent(agentId)
    if (agent !== null && agent.status === 'sleeping') {
      tracker.lastSleepingActivityMs = now
    } else {
      tracker.lastSleepingActivityMs = null
    }
  }

  /**
   * Returns `true` if `agentId` currently has an open proposal (awaiting verifier,
   * Critic, or Human Gate) in this run.
   */
  hasOpenProposalForAgent(agentId: string): boolean {
    const run = this.store.getRun(this.runId)
    if (run === null) {
      return false
    }
    return this.hasOpenProposal(run, agentId)
  }

  /**
   * Resets progress and activity timers when a worker submits `propose_solution`
   * (without resetting `turnsSinceProgress`, so repeated failing proposals still respect
   * the multi-turn budget once no longer awaiting evaluation).
   */
  recordProposalSubmitted(agentId: string): void {
    const now = this.nowMs()
    const tracker = this.getOrCreateTracker(agentId)
    tracker.lastProgressMs = now
    tracker.lastActivityMs = now
    tracker.lastSleepingActivityMs = null
    tracker.stallReported = false
  }

  /**
   * Advances `lastProgressMs` and `lastActivityMs` while an agent is legitimately waiting on
   * external work (active child cohorts or an open verifier/Critic/Human Gate proposal),
   * without resetting `turnsSinceProgress` or `stallReported`, so wait time never triggers an
   * immediate false `time_budget_exceeded` stall once waiting ends.
   */
  refreshWaitClock(agentId: string): void {
    const now = this.nowMs()
    const tracker = this.getOrCreateTracker(agentId)
    tracker.lastProgressMs = now
    tracker.lastActivityMs = now
    tracker.lastSleepingActivityMs = null
  }

  /**
   * Advances `lastProgressMs` and `lastActivityMs` for a parent coordinator waiting on
   * active children (without resetting `turnsSinceProgress` or `stallReported`) so child
   * runtime does not immediately trigger `time_budget_exceeded` the moment the last child
   * finishes or is pruned.
   */
  refreshParentWaitClock(agentId: string): void {
    this.refreshWaitClock(agentId)
  }

  /**
   * Records concrete progress (score improvement, novel finding, child spawn, or human steering).
   */
  recordProgress(agentId: string): void {
    const now = this.nowMs()
    const tracker = this.getOrCreateTracker(agentId)
    tracker.turnsSinceProgress = 0
    tracker.consecutiveCriticRevisions = 0
    tracker.lastProgressMs = now
    tracker.lastActivityMs = now
    tracker.lastSleepingActivityMs = null
    tracker.stallReported = false
  }

  /**
   * Records active parent/lead coordination progress (receiving novel child `#findings` or
   * routed deliverables, pruning/completing/failing child tracks, or all-children completion),
   * resetting `turnsSinceProgress` and `consecutiveCriticRevisions` so multi-cohort
   * coordinators are not prematurely killed on turn-budget exhaustion.
   */
  recordCoordinatorProgress(agentId: string): void {
    this.recordProgress(agentId)
  }

  /**
   * Handles a Critic rejection feedback cycle for `agentId`.
   * - For root lead coordinator `a0`, resets `turnsSinceProgress` up to `maxLeadCriticRevisions`
   *   consecutive rejections without intervening child spawns/completions or novel `#findings`,
   *   giving `a0` room to revise while preserving a hard safety ceiling against infinite loops.
   * - For non-lead workers (or once the consecutive revision ceiling is exhausted), refreshes
   *   the wait clock only while preserving `turnsSinceProgress`.
   */
  recordCriticRevisionCycle(agentId: string): boolean {
    const agent = this.store.getAgent(agentId)
    if (agent !== null && isLeadCoordinatorAgent(agent)) {
      const tracker = this.getOrCreateTracker(agentId)
      if (tracker.consecutiveCriticRevisions < this.maxLeadCriticRevisions) {
        const now = this.nowMs()
        tracker.consecutiveCriticRevisions += 1
        tracker.turnsSinceProgress = 0
        tracker.lastProgressMs = now
        tracker.lastActivityMs = now
        tracker.lastSleepingActivityMs = null
        tracker.stallReported = false
        return true
      }
    }
    this.refreshWaitClock(agentId)
    return false
  }

  recordAutoExpansion(agentId: string): void {
    const now = this.nowMs()
    const tracker = this.getOrCreateTracker(agentId)
    tracker.autoExpansionCount += 1
    tracker.turnsSinceProgress = 0
    tracker.lastProgressMs = now
    tracker.lastActivityMs = now
    tracker.lastSleepingActivityMs = null
    // Keep stallReported = true until children are actually created (recordProgress resets it),
    // preventing a duplicate stall/exhaustion decision while async synthesis is in flight.
    tracker.stallReported = true
  }

  /**
   * Evaluates whether a worker that exited cleanly (exit code 0) with no open proposal,
   * no active children, and no unread messages should be treated as stalled.
   */
  evaluateCleanExit(agentId: string): WatchdogStallDecision | null {
    const run = this.store.getRun(this.runId)
    const agent = this.store.getAgent(agentId)
    if (run === null || agent === null || agent.role !== 'worker') {
      return null
    }
    if (TERMINAL_AGENT_STATUSES.has(agent.status)) {
      return null
    }

    // If the agent spawned children, it is now a sleeping coordinator, not stalled.
    if (this.hasActiveChildren(agent.id)) {
      return null
    }

    // If the agent has wake-eligible unread messages waiting (excluding #dead-ends),
    // it can still be woken instead of stalled.
    if (countWakeEligibleUnreadMessages(this.store, agent.id) > 0) {
      return null
    }

    // Check if the agent has an actively open or terminal-winning proposal.
    const deliveryState = this.collectDeliveryState()
    if (this.hasOpenProposal(run, agent.id, deliveryState.excludedProposalIds)) {
      return null
    }

    // A depth >= 1 specialist child that already delivered substantive output (#findings or
    // routed child deliverable) and is sleeping while its parent or root lead is actively
    // synthesizing/evaluating is not stalled on clean exit.
    if (
      this.isDeliveredChildAwaitingActiveCoordinator(run, agent, deliveryState, true, this.nowMs())
    ) {
      this.refreshWaitClock(agent.id)
      return null
    }

    const tracker = this.getOrCreateTracker(agent.id)
    if (tracker.stallReported) {
      return null
    }
    // An unexpanded lead coordinator that completed at least one framing turn but still
    // has framing turn budget left defers to the quiescence `lead_framing_nudge` rather
    // than immediately auto-expanding on turn 1 (e.g., on one-shot/clean-exiting drivers).
    if (this.canDeferForLeadFramingNudge(run, agent, tracker)) {
      return null
    }
    tracker.stallReported = true

    return this.resolveStallAction(
      run,
      agent,
      'clean_exit_unresolved',
      `Worker "${agent.id}" exited cleanly without an open proposal, spawned children, or unread messages.`,
    )
  }

  /**
   * Checks run-level wall-clock (`--max-time`) and spend (`--max-cost`) caps.
   */
  checkRunCaps(): WatchdogCapViolation | null {
    const now = this.nowMs()
    if (this.maxTimeMs !== undefined && now - this.startedAtMs >= this.maxTimeMs) {
      return {
        cap: 'max_time',
        detail: `Elapsed run time (${String(now - this.startedAtMs)}ms) reached --max-time cap (${String(this.maxTimeMs)}ms).`,
      }
    }

    if (this.maxCostUsd !== undefined) {
      const agents = this.store.listAgents(this.runId)
      let totalCost = 0
      for (const agent of agents) {
        totalCost += agent.costUsd
      }
      if (totalCost >= this.maxCostUsd) {
        return {
          cap: 'max_cost',
          detail: `Aggregate run cost ($${totalCost.toFixed(4)}) reached --max-cost cap ($${this.maxCostUsd.toFixed(4)}).`,
        }
      }
    }

    return null
  }

  /**
   * Performs a periodic watchdog sweep across all active/sleeping workers.
   */
  sweep(): WatchdogSweepResult {
    const capViolation = this.checkRunCaps()
    if (capViolation !== null) {
      return { capViolation, stalls: [] }
    }

    const run = this.store.getRun(this.runId)
    if (run === null || run.status !== 'running') {
      return { capViolation: null, stalls: [] }
    }

    const now = this.nowMs()
    const workers = this.store.listAgents(this.runId, { role: 'worker' })
    const deliveryState = this.collectDeliveryState()
    const stalls: WatchdogStallDecision[] = []

    for (const agent of workers) {
      if (agent.status !== 'running' && agent.status !== 'sleeping') {
        continue
      }
      if (agent.status === 'sleeping' && this.hasActiveChildren(agent.id)) {
        this.refreshParentWaitClock(agent.id)
        continue
      }
      if (this.hasOpenProposal(run, agent.id, deliveryState.excludedProposalIds)) {
        this.refreshWaitClock(agent.id)
        continue
      }
      if (this.isDeliveredChildAwaitingActiveCoordinator(run, agent, deliveryState, false, now)) {
        this.refreshWaitClock(agent.id)
        continue
      }

      const tracker = this.getOrCreateTracker(agent.id)
      if (tracker.stallReported) {
        continue
      }

      const idleBudget = this.getIdleBudgetForDepth(agent.depth)
      const inLiveTurn = agent.status === 'running' || this.isAgentInTurn?.(agent.id) === true
      if (inLiveTurn) {
        // Actively working (streaming text, calling tools, posting messages, or proposing)
        // workers are never falsely stalled mid-turn; only flag genuinely silent/hung workers.
        const silentForMs = now - tracker.lastActivityMs
        if (silentForMs >= idleBudget) {
          tracker.stallReported = true
          stalls.push(
            this.resolveStallAction(
              run,
              agent,
              'time_budget_exceeded',
              `Worker "${agent.id}" emitted no activity for ${String(silentForMs)}ms (>= depth-${String(agent.depth)} inactivity budget ${String(idleBudget)}ms).`,
            ),
          )
        }
        continue
      }

      if (
        tracker.lastSleepingActivityMs !== null &&
        now - tracker.lastSleepingActivityMs < idleBudget
      ) {
        // Live activity heartbeats arrived while DB status transiently read `sleeping`;
        // distinguish actively streaming workers from genuinely idle sleeping ones.
        continue
      }

      const idleForMs = now - tracker.lastProgressMs
      if (idleForMs >= idleBudget) {
        tracker.stallReported = true
        stalls.push(
          this.resolveStallAction(
            run,
            agent,
            'time_budget_exceeded',
            `Worker "${agent.id}" sat sleeping for ${String(idleForMs)}ms (>= depth-${String(agent.depth)} idle budget ${String(idleBudget)}ms) without score improvement, novel #findings, or an open proposal.`,
          ),
        )
      }
    }

    return { capViolation: null, stalls }
  }

  private getLeadFramingProgress(
    agent: AgentRecord,
    tracker: AgentProgressTracker,
  ): { readonly framingTurns: number; readonly attemptsUsed: number } {
    const framingTurns = Math.max(tracker.totalTurns, agent.turnCount)
    const attemptsUsed =
      framingTurns > 0 ? Math.max(framingTurns, 1 + tracker.leadFramingNudgesSent) : 0
    return { framingTurns, attemptsUsed }
  }

  private canDeferForLeadFramingNudge(
    run: RunRecord,
    agent: AgentRecord,
    tracker: AgentProgressTracker,
  ): boolean {
    if (!this.isUnexpandedLeadCoordinator(agent) || tracker.stallReported) {
      return false
    }
    if (this.hasOpenProposal(run, agent.id)) {
      return false
    }
    const { framingTurns, attemptsUsed } = this.getLeadFramingProgress(agent, tracker)
    return framingTurns > 0 && attemptsUsed < this.leadFramingTurnBudget
  }

  private collectDeliveryState(): DeliveryState {
    const deliveredAgentIds = new Set<string>()
    const excludedProposalIds = new Set<string>()

    for (const [agentId, tracker] of this.trackers) {
      if (tracker.deliveredOutput) {
        deliveredAgentIds.add(agentId)
      }
    }

    const findingsChannel = this.store.getChannelByName(this.runId, DEFAULT_CHANNEL_NAMES.findings)
    if (findingsChannel !== null) {
      for (const message of this.store.listChannelMessages(this.runId, findingsChannel.id)) {
        if (message.senderAgentId !== null) {
          deliveredAgentIds.add(message.senderAgentId)
        }
        const metaAgentId = message.metadata?.['agentId']
        if (typeof metaAgentId === 'string') {
          deliveredAgentIds.add(metaAgentId)
        }
      }
    }

    for (const event of this.store.listEvents(this.runId, {
      kind: 'child_proposal_routed_to_lead',
    })) {
      if (event.agentId !== null) {
        deliveredAgentIds.add(event.agentId)
      }
      const payloadAgentId = event.payload['agentId']
      if (typeof payloadAgentId === 'string') {
        deliveredAgentIds.add(payloadAgentId)
      }
      const payloadProposalId = event.payload['proposalId']
      if (typeof payloadProposalId === 'string') {
        excludedProposalIds.add(payloadProposalId)
      }
    }

    for (const event of this.store.listEvents(this.runId, {
      kind: 'lead_synthesis_deferred',
    })) {
      const payloadProposalId = event.payload['proposalId']
      if (typeof payloadProposalId === 'string') {
        excludedProposalIds.add(payloadProposalId)
      }
    }

    return { deliveredAgentIds, excludedProposalIds }
  }

  private isCoordinatorActive(
    run: RunRecord,
    coordinator: AgentRecord,
    excludedProposalIds: ReadonlySet<string>,
    allowUnreadWake: boolean,
    now: number,
  ): boolean {
    if (TERMINAL_AGENT_STATUSES.has(coordinator.status)) {
      return false
    }
    const tracker = this.trackers.get(coordinator.id)
    if (tracker?.stallReported === true) {
      return false
    }
    if (this.hasOpenProposal(run, coordinator.id, excludedProposalIds)) {
      return true
    }
    if (coordinator.status === 'running') {
      if (
        tracker !== undefined &&
        now - tracker.lastActivityMs >= this.getIdleBudgetForDepth(coordinator.depth)
      ) {
        return false
      }
      return true
    }
    if (coordinator.status === 'queued') {
      return true
    }
    if (allowUnreadWake && countWakeEligibleUnreadMessages(this.store, coordinator.id) > 0) {
      return true
    }
    return false
  }

  private isDeliveredChildAwaitingActiveCoordinator(
    run: RunRecord,
    agent: AgentRecord,
    deliveryState: DeliveryState,
    allowUnreadWake: boolean,
    now: number,
  ): boolean {
    if (agent.depth < 1 || agent.status !== 'sleeping') {
      return false
    }
    if (!deliveryState.deliveredAgentIds.has(agent.id)) {
      return false
    }

    if (agent.parentId !== null) {
      const parent = this.store.getAgent(agent.parentId)
      if (
        parent !== null &&
        this.isCoordinatorActive(
          run,
          parent,
          deliveryState.excludedProposalIds,
          allowUnreadWake,
          now,
        )
      ) {
        return true
      }
    }

    if (run.config['leadFraming'] !== false) {
      const lead = this.store.getAgent(LEAD_COORDINATOR_AGENT_ID)
      if (
        lead !== null &&
        lead.id !== agent.id &&
        lead.id !== agent.parentId &&
        lead.runId === run.id &&
        isLeadCoordinatorAgent(lead) &&
        this.isCoordinatorActive(run, lead, deliveryState.excludedProposalIds, allowUnreadWake, now)
      ) {
        return true
      }
    }

    return false
  }

  private hasExecutingDescendants(agentId: string): boolean {
    const descendants = this.store.getAgentDescendants(agentId)
    return descendants.some(
      (descendant) => descendant.status === 'running' || descendant.status === 'queued',
    )
  }

  private hasActiveChildren(agentId: string): boolean {
    const children = this.store.getAgentChildren(agentId)
    return children.some((child) => !TERMINAL_AGENT_STATUSES.has(child.status))
  }

  private hasOpenProposal(
    run: RunRecord,
    agentId: string,
    excludedProposalIds?: ReadonlySet<string>,
  ): boolean {
    const proposals = this.store.listProposals(this.runId, { agentId })
    const resolvedExcludedIds =
      excludedProposalIds ??
      (run.verifyCmd === null ? this.collectDeliveryState().excludedProposalIds : undefined)
    return proposals.some((proposal) => {
      if (this.ignoredProposalIds.has(proposal.id)) {
        return false
      }
      if (resolvedExcludedIds?.has(proposal.id)) {
        return false
      }
      if (run.verifyCmd !== null) {
        // Pending verifier evaluation (verifierExitCode === null) or terminal-winning
        // objective proposal. Competing numeric best-of-sprawl leaders stay eligible for
        // watchdog stall detection until targetScore is met or caps/exhaustion finalize.
        return proposal.verifierExitCode === null || isObjectiveWinningProposal(run, proposal)
      }
      // Open-ended mode: pending Critic (only while unstarted or critic agent is still
      // non-terminal) or approved proposal awaiting/accepted at the Human Gate.
      if (proposal.criticVerdict === null) {
        return true
      }
      if (proposal.criticVerdict === 'pending') {
        if (proposal.criticAgentId === null) {
          return true
        }
        const criticAgent = this.store.getAgent(proposal.criticAgentId)
        return criticAgent !== null && !TERMINAL_AGENT_STATUSES.has(criticAgent.status)
      }
      return (
        proposal.criticVerdict === 'approved' &&
        (proposal.humanDecision === null ||
          proposal.humanDecision === 'pending' ||
          proposal.humanDecision === 'accepted')
      )
    })
  }

  private resolveStallAction(
    run: RunRecord,
    agent: AgentRecord,
    reason: StallReason,
    detail: string,
  ): WatchdogStallDecision {
    // 1. If the stalled agent has a live parent, wake the parent first to steer/prune/synthesize.
    if (agent.parentId !== null) {
      const parent = this.store.getAgent(agent.parentId)
      if (parent !== null && !TERMINAL_AGENT_STATUSES.has(parent.status)) {
        return {
          agent,
          reason,
          detail,
          action: 'wake_parent',
          parentAgentId: parent.id,
        }
      }
    }

    // 2. Otherwise (root agent or unparented cohort), auto-expand if caps & per-agent limit allow.
    const tracker = this.getOrCreateTracker(agent.id)
    const totalAgents = this.store.countAgents(run.id)
    const remainingBudget = Math.max(0, run.maxAgents - totalAgents)
    const withinDepthCap = agent.depth + 1 <= run.maxDepth
    const withinAgentCap = remainingBudget >= 1
    const withinExpansionLimit = tracker.autoExpansionCount < this.maxAutoExpansionsPerAgent

    if (withinDepthCap && withinAgentCap && withinExpansionLimit) {
      return {
        agent,
        reason,
        detail,
        action: 'auto_expand',
        parentAgentId: null,
      }
    }

    // 3. Caps exhausted: mark the branch exhausted.
    return {
      agent,
      reason,
      detail,
      action: 'mark_exhausted',
      parentAgentId: null,
    }
  }
}
