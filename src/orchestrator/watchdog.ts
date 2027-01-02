import { normalizeTextForSimilarity } from '@/mcp/diversity'
import { countWakeEligibleUnreadMessages } from '@/orchestrator/router'
import {
  DEFAULT_LEAD_FRAMING_TURN_BUDGET,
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
  type EventRecord,
  type ProposalRecord,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'

function readNonEmptyStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

function resolveExplicitTurnBudget(agent: Pick<AgentRecord, 'turnBudget'>): number | null {
  if (agent.turnBudget !== null && Number.isInteger(agent.turnBudget) && agent.turnBudget >= 1) {
    return agent.turnBudget
  }
  return null
}

/**
 * Returns `true` when `proposal` is an unaccepted intermediate best-so-far proposal from an
 * unfinished legacy numeric `--verify` run that must not be auto-accepted on `sprawl resume`.
 */
export function isUnacceptedLegacyNumericWinner(run: RunRecord, proposal: ProposalRecord): boolean {
  return (
    run.verifyMode === 'numeric' &&
    proposal.humanDecision !== 'accepted' &&
    run.status !== 'completed'
  )
}

/**
 * Collects proposal IDs that are already excluded from active evaluation or open-proposal
 * tracking based on persisted run events and active follow-up metadata:
 * - Child proposals already routed to root lead `a0` (`child_proposal_routed_to_lead`)
 * - Lead proposals explicitly deferred pending active child tracks (`lead_synthesis_deferred`)
 * - Prior-wave proposals recorded before the latest `follow_up_started` wave (via persisted
 *   `existingProposalIds` / `previousWinnerProposalId`, `solution_proposed` event order, or
 *   earlier creation timestamp for historical databases).
 */
export function collectExcludedProposalIds(params: {
  readonly store: SprawlStore
  readonly run: RunRecord | null
  readonly runId: string
  readonly events?: readonly EventRecord[]
  readonly proposals?: readonly ProposalRecord[]
}): {
  readonly excludedProposalIds: Set<string>
  readonly hasFollowUpWave: boolean
} {
  const excludedProposalIds = new Set<string>()
  const events = params.events ?? params.store.listEvents(params.runId)

  let hasFollowUpWave = false
  let latestFollowUpEvent: EventRecord | undefined

  const activeFollowUp = params.run?.config['activeFollowUp']
  if (
    typeof activeFollowUp === 'object' &&
    activeFollowUp !== null &&
    !Array.isArray(activeFollowUp)
  ) {
    hasFollowUpWave = true
    const followUpEntries = new Map<string, unknown>(Object.entries(activeFollowUp))
    const prevWinner = followUpEntries.get('previousWinnerProposalId')
    if (typeof prevWinner === 'string' && prevWinner.length > 0) {
      excludedProposalIds.add(prevWinner)
    }
    for (const id of readNonEmptyStringArray(followUpEntries.get('existingProposalIds'))) {
      excludedProposalIds.add(id)
    }
  }

  for (const event of events) {
    if (
      event.kind === 'child_proposal_routed_to_lead' ||
      event.kind === 'lead_synthesis_deferred'
    ) {
      const pid = event.payload['proposalId']
      if (typeof pid === 'string' && pid.length > 0) {
        excludedProposalIds.add(pid)
      }
    } else if (event.kind === 'follow_up_started') {
      hasFollowUpWave = true
      latestFollowUpEvent = event
      const prevWinner = event.payload['previousWinnerProposalId']
      if (typeof prevWinner === 'string' && prevWinner.length > 0) {
        excludedProposalIds.add(prevWinner)
      }
      for (const id of readNonEmptyStringArray(event.payload['existingProposalIds'])) {
        excludedProposalIds.add(id)
      }
    }
  }

  if (latestFollowUpEvent !== undefined) {
    for (const event of events) {
      if (event.id >= latestFollowUpEvent.id) {
        break
      }
      if (event.kind === 'solution_proposed') {
        const pid = event.payload['proposalId']
        if (typeof pid === 'string' && pid.length > 0) {
          excludedProposalIds.add(pid)
        }
      }
    }

    const proposals = params.proposals ?? params.store.listProposals(params.runId)
    for (const proposal of proposals) {
      if (proposal.createdAt < latestFollowUpEvent.createdAt) {
        excludedProposalIds.add(proposal.id)
      }
    }
  }

  return { excludedProposalIds, hasFollowUpWave }
}

/**
 * Shared closed-proposal predicate used by both crash recovery (`recoverResumedRunState`)
 * and watchdog stall detection (`SwarmWatchdog.hasOpenProposal`).
 *
 * Returns `true` when `proposal` is already resolved, superseded, excluded, or closed and
 * must neither be re-evaluated on resume nor suppress stall detection:
 * - Explicitly excluded (routed child deliverable, deferred lead synthesis, or prior follow-up wave)
 * - Closed by a non-accepted human decision (`steered`, `expanded`, `rejected`)
 * - Previously accepted in an earlier wave (`humanDecision === 'accepted'` when no longer `run.winnerProposalId`)
 * - Rejected by a legacy Adversarial Critic (`criticVerdict === 'rejected'`)
 * - Failed by a legacy objective verifier (`verifierExitCode !== null && verifierExitCode !== 0`)
 * - Scored as an intermediate unaccepted legacy numeric `--verify` attempt
 *   (`verifierExitCode === 0 && verifierScore !== null && humanDecision === null`)
 */
export function isProposalClosedForRun(
  proposal: ProposalRecord,
  run: RunRecord | null,
  excludedProposalIds?: ReadonlySet<string>,
): boolean {
  if (excludedProposalIds?.has(proposal.id) === true) {
    return true
  }
  if (
    proposal.humanDecision === 'steered' ||
    proposal.humanDecision === 'expanded' ||
    proposal.humanDecision === 'rejected'
  ) {
    return true
  }
  if (
    proposal.humanDecision === 'accepted' &&
    (run === null || run.winnerProposalId !== proposal.id)
  ) {
    return true
  }
  if (proposal.criticVerdict === 'rejected') {
    return true
  }
  if (proposal.verifierExitCode !== null && proposal.verifierExitCode !== 0) {
    return true
  }
  if (
    proposal.verifierExitCode === 0 &&
    proposal.verifierScore !== null &&
    proposal.humanDecision === null
  ) {
    return true
  }
  return false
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
  /** When `true`, root lead `a0` may converse freely and wait idle for human input without tripping stalls. */
  readonly continuousMode?: boolean
}

/**
 * Tracks per-agent progress (novel `#findings`, turns, wall-clock)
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
  private maxTimeMs: number | undefined
  private maxCostUsd: number | undefined
  private readonly startedAtMs: number
  private readonly nowMs: () => number
  private readonly isAgentInTurn: ((agentId: string) => boolean) | undefined
  private readonly continuousMode: boolean

  private readonly trackers = new Map<string, AgentProgressTracker>()
  private readonly seenFindingFingerprints = new Set<string>()
  private readonly ignoredProposalIds = new Set<string>()
  private readonly leadFramingDisabledAgents = new Set<string>()
  private readonly awaitingHumanAgents = new Set<string>()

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
    this.maxTimeMs = options.maxTimeMs
    this.maxCostUsd = options.maxCostUsd
    this.startedAtMs = options.startedAtMs
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.isAgentInTurn = options.isAgentInTurn
    this.continuousMode = options.continuousMode === true
  }

  isContinuousMode(): boolean {
    return this.continuousMode
  }

  /**
   * Marks an agent (typically root lead `a0`) as intentionally idle awaiting human input.
   * While awaiting human input, watchdog stall checks (`time_budget_exceeded`,
   * `turn_budget_exceeded`, `clean_exit_unresolved`) are suppressed for that agent.
   */
  setAwaitingHuman(agentId: string, awaiting: boolean): void {
    if (awaiting) {
      this.awaitingHumanAgents.add(agentId)
      const tracker = this.getOrCreateTracker(agentId)
      const now = this.nowMs()
      tracker.lastProgressMs = now
      tracker.lastActivityMs = now
      tracker.lastSleepingActivityMs = null
      tracker.stallReported = false
      return
    }
    this.awaitingHumanAgents.delete(agentId)
    this.recordProgress(agentId)
  }

  isAwaitingHuman(agentId: string): boolean {
    return this.awaitingHumanAgents.has(agentId)
  }

  hasPendingUserQuestion(): boolean {
    return this.store.isOpen && this.store.getPendingUserQuestion(this.runId) !== null
  }

  private isWaitingOnHumanInput(agentId: string): boolean {
    return (
      this.awaitingHumanAgents.has(agentId) ||
      (agentId === LEAD_COORDINATOR_AGENT_ID && this.hasPendingUserQuestion())
    )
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
    if (this.continuousMode || this.isWaitingOnHumanInput(agent.id)) {
      return false
    }
    if (this.leadFramingDisabledAgents.has(agent.id)) {
      return false
    }
    const run = this.store.getRun(this.runId)
    if (run !== null && (run.maxDepth < 1 || run.maxAgents < 2)) {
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
    if (!this.canDeferForLeadFramingNudge(agent, tracker)) {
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

  getTurnBudgetForAgent(agent: Pick<AgentRecord, 'depth' | 'turnBudget'>): number {
    return resolveExplicitTurnBudget(agent) ?? this.getTurnBudgetForDepth(agent.depth)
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

    // In continuous conversational mode (or while awaiting human input), root lead `a0` may
    // exchange arbitrary back-and-forth turns without calling `propose_solution` or `spawn_children`.
    if (
      this.isWaitingOnHumanInput(agent.id) ||
      (this.continuousMode && isLeadCoordinatorAgent(agent))
    ) {
      const now = this.nowMs()
      tracker.turnsSinceProgress = 0
      tracker.lastProgressMs = now
      tracker.lastActivityMs = now
      tracker.stallReported = false
      return null
    }

    if (this.isUnexpandedLeadCoordinator(agent)) {
      tracker.turnsSinceProgress += 1
      const framingTurns = Math.max(tracker.totalTurns, agent.turnCount)
      if (framingTurns >= this.leadFramingTurnBudget && !tracker.stallReported) {
        if (this.hasOpenProposal(agent.id)) {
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

    const explicitTurnBudget = resolveExplicitTurnBudget(agent)
    const hasExplicitTurnBudget = explicitTurnBudget !== null
    const budget = explicitTurnBudget ?? this.getTurnBudgetForDepth(agent.depth)
    const turnsUsed = hasExplicitTurnBudget
      ? Math.max(tracker.totalTurns, agent.turnCount)
      : tracker.turnsSinceProgress
    if (turnsUsed >= budget && !tracker.stallReported) {
      // Do not flag workers with actively open proposals
      if (this.hasOpenProposal(agent.id)) {
        return null
      }
      tracker.stallReported = true
      const detail = hasExplicitTurnBudget
        ? `Reached per-agent turn budget of ${String(budget)} turn(s) (${String(turnsUsed)} completed) without resolution.`
        : `Completed ${String(tracker.turnsSinceProgress)} turns at depth ${String(agent.depth)} (budget ${String(budget)}) without novel #findings or resolution.`
      return this.resolveStallAction(run, agent, 'turn_budget_exceeded', detail)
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
   * Returns `true` if `agentId` currently has an open proposal awaiting evaluation
   * or finalization in this run.
   */
  hasOpenProposalForAgent(agentId: string): boolean {
    if (this.store.getRun(this.runId) === null) {
      return false
    }
    return this.hasOpenProposal(agentId)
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
   * external work (active child cohorts or an open proposal), without resetting
   * `turnsSinceProgress` or `stallReported`, so wait time never triggers an immediate false
   * `time_budget_exceeded` stall once waiting ends.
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
   * Records concrete progress (novel finding, child spawn, or human steering).
   */
  recordProgress(agentId: string): void {
    const now = this.nowMs()
    const tracker = this.getOrCreateTracker(agentId)
    tracker.turnsSinceProgress = 0
    tracker.lastProgressMs = now
    tracker.lastActivityMs = now
    tracker.lastSleepingActivityMs = null
    tracker.stallReported = false
  }

  /**
   * Records active parent/lead coordination progress (receiving novel child `#findings` or
   * routed deliverables, pruning/completing/failing child tracks, or all-children completion),
   * resetting `turnsSinceProgress` so multi-cohort coordinators are not prematurely killed on
   * turn-budget exhaustion.
   */
  recordCoordinatorProgress(agentId: string): void {
    this.recordProgress(agentId)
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

    if (
      this.isWaitingOnHumanInput(agent.id) ||
      (this.continuousMode && isLeadCoordinatorAgent(agent))
    ) {
      this.refreshWaitClock(agent.id)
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
    if (this.hasOpenProposal(agent.id, deliveryState.excludedProposalIds)) {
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
    if (this.canDeferForLeadFramingNudge(agent, tracker)) {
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
      if (
        (this.awaitingHumanAgents.has(agent.id) && agent.status === 'sleeping') ||
        (isLeadCoordinatorAgent(agent) && this.hasPendingUserQuestion()) ||
        (this.continuousMode &&
          isLeadCoordinatorAgent(agent) &&
          agent.status === 'sleeping' &&
          !this.hasActiveChildren(agent.id))
      ) {
        this.refreshWaitClock(agent.id)
        continue
      }
      if (agent.status === 'sleeping' && this.hasActiveChildren(agent.id)) {
        this.refreshParentWaitClock(agent.id)
        continue
      }
      if (this.hasOpenProposal(agent.id, deliveryState.excludedProposalIds)) {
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
            `Worker "${agent.id}" sat sleeping for ${String(idleForMs)}ms (>= depth-${String(agent.depth)} idle budget ${String(idleBudget)}ms) without novel #findings or an open proposal.`,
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

  private canDeferForLeadFramingNudge(agent: AgentRecord, tracker: AgentProgressTracker): boolean {
    if (!this.isUnexpandedLeadCoordinator(agent) || tracker.stallReported) {
      return false
    }
    if (this.hasOpenProposal(agent.id)) {
      return false
    }
    const { framingTurns, attemptsUsed } = this.getLeadFramingProgress(agent, tracker)
    return framingTurns > 0 && attemptsUsed < this.leadFramingTurnBudget
  }

  private collectDeliveryState(): DeliveryState {
    const deliveredAgentIds = new Set<string>()
    const run = this.store.getRun(this.runId)
    const events = this.store.listEvents(this.runId)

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

    for (const event of events) {
      if (event.kind !== 'child_proposal_routed_to_lead') {
        continue
      }
      if (event.agentId !== null) {
        deliveredAgentIds.add(event.agentId)
      }
      const payloadAgentId = event.payload['agentId']
      if (typeof payloadAgentId === 'string') {
        deliveredAgentIds.add(payloadAgentId)
      }
    }

    const { excludedProposalIds } = collectExcludedProposalIds({
      store: this.store,
      run,
      runId: this.runId,
      events,
    })

    return { deliveredAgentIds, excludedProposalIds }
  }

  private isCoordinatorActive(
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
    if (this.hasOpenProposal(coordinator.id, excludedProposalIds)) {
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
        this.isCoordinatorActive(parent, deliveryState.excludedProposalIds, allowUnreadWake, now)
      ) {
        return true
      }
    }

    const lead = this.store.getAgent(LEAD_COORDINATOR_AGENT_ID)
    if (
      lead !== null &&
      lead.id !== agent.id &&
      lead.id !== agent.parentId &&
      lead.runId === run.id &&
      isLeadCoordinatorAgent(lead) &&
      this.isCoordinatorActive(lead, deliveryState.excludedProposalIds, allowUnreadWake, now)
    ) {
      return true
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

  private hasOpenProposal(agentId: string, excludedProposalIds?: ReadonlySet<string>): boolean {
    const run = this.store.getRun(this.runId)
    if (run === null) {
      return false
    }
    const proposals = this.store.listProposals(this.runId, { agentId })
    if (proposals.length === 0) {
      return false
    }
    const resolvedExcludedIds =
      excludedProposalIds ??
      collectExcludedProposalIds({ store: this.store, run, runId: this.runId, proposals })
        .excludedProposalIds
    return proposals.some(
      (proposal) =>
        !this.ignoredProposalIds.has(proposal.id) &&
        !isProposalClosedForRun(proposal, run, resolvedExcludedIds),
    )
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
    const activeAgents = this.store.countActiveAgents(run.id)
    const remainingBudget = Math.max(0, run.maxAgents - activeAgents)
    const withinDepthCap = agent.depth + 1 <= run.maxDepth
    const withinAgentCap = remainingBudget >= 1
    const withinExpansionLimit = tracker.autoExpansionCount < this.maxAutoExpansionsPerAgent

    if (
      agent.specialization !== 'falsifier' &&
      withinDepthCap &&
      withinAgentCap &&
      withinExpansionLimit
    ) {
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
