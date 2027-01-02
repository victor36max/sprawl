import { formatLeadSoloGrindNudge } from '@/orchestrator/prompts'
import { LEAD_COORDINATOR_AGENT_ID, TERMINAL_AGENT_STATUSES, type SprawlStore } from '@/store/index'

export const DEFAULT_SOLO_GRIND_TURN_THRESHOLD = 2
export const DEFAULT_SOLO_GRIND_DURATION_MS = 120_000
export const DEFAULT_SOLO_GRIND_COOLDOWN_TURNS = 2

export interface SoloGrindConfig {
  /** Consecutive solo Lead (`a0`) turns before arming an advisory delegation nudge. Default 2. */
  readonly turnThreshold?: number
  /** Cumulative solo active duration (ms) before arming an advisory nudge. Default 120_000. */
  readonly durationThresholdMs?: number
  /** Minimum solo turns between advisory nudges within the same solo streak. Default 2. */
  readonly cooldownTurns?: number
}

export interface LeadSoloGrindSnapshot {
  readonly consecutiveSoloTurns: number
  readonly cumulativeSoloActiveMs: number
  readonly lastNudgedSoloTurn: number | null
  readonly pendingNudge: boolean
  readonly suppressedForTrivialQa: boolean
}

export interface LeadSoloGrindTrackerOptions {
  readonly store: SprawlStore
  readonly runId: string
  readonly config?: SoloGrindConfig
  readonly nowMs?: () => number
}

export interface RecordLeadTurnCompletedParams {
  readonly hadError: boolean
  readonly spawnedInTurn: boolean
  readonly proposedInTurn: boolean
  readonly hasPendingUserQuestion: boolean
}

const MULTI_STEP_WORK_DIRECTIVE_PATTERN =
  /\b(?:implement|implementation|build|create|write|add|fix|patch|refactor|migrate|optimize|benchmark|prototype|rewrite|redesign|update|modify|change|edit|test|tests|verify|deploy|investigate|debug|compare|analyze|audit|explore|spawn|delegate|falsify|synthesize|integrate|port|extract|split|replace|remove|delete|rename)\b/i

const TRIVIAL_QA_PREFIX_PATTERN =
  /^(?:why|what|where|when|who|which|how|is|are|was|were|did|does|do|can\s+you\s+(?:explain|summarize|clarify|tell)|explain|summarize|summary|recap|clarify|status|thanks|thank\s+you|thx|ok|okay|got\s+it|looks\s+good|lgtm|nice|great|cool)\b/i

/**
 * Classifies whether a short human follow-up message is a trivial direct Q&A, status check,
 * explanation, or acknowledgment where Lead (`a0`) should answer directly without triggering
 * a solo-grind delegation nudge.
 */
export function isTrivialDirectQaPrompt(message: string): boolean {
  const normalized = message.trim().replace(/\s+/g, ' ')
  if (normalized.length === 0 || normalized.length > 240) {
    return false
  }
  if (MULTI_STEP_WORK_DIRECTIVE_PATTERN.test(normalized)) {
    return false
  }
  if (normalized.endsWith('?')) {
    return true
  }
  return TRIVIAL_QA_PREFIX_PATTERN.test(normalized)
}

interface BudgetEligibility {
  readonly maxConcurrent: number
  readonly remainingAgentBudget: number
  readonly maxDepth: number
}

/**
 * Tracks Lead (`a0`) solo-work telemetry and arms a concise, rate-limited, strictly advisory
 * delegation nudge whenever `a0` grinds solo with 0 active children and unused agent/depth
 * budget. Never interrupts, kills, or force-spawns against `a0`'s will.
 */
export class LeadSoloGrindTracker {
  private readonly store: SprawlStore
  private readonly runId: string
  private readonly turnThreshold: number
  private readonly durationThresholdMs: number
  private readonly cooldownTurns: number
  private readonly nowMs: () => number

  private consecutiveSoloTurns = 0
  private cumulativeSoloActiveMs = 0
  private activeTurnStartedAtMs: number | null = null
  private lastNudgedSoloTurn: number | null = null
  private pendingNudge = false
  private suppressedForTrivialQa = false

  constructor(options: LeadSoloGrindTrackerOptions) {
    this.store = options.store
    this.runId = options.runId
    this.turnThreshold = Math.max(
      1,
      Math.floor(options.config?.turnThreshold ?? DEFAULT_SOLO_GRIND_TURN_THRESHOLD),
    )
    this.durationThresholdMs = Math.max(
      1,
      Math.floor(options.config?.durationThresholdMs ?? DEFAULT_SOLO_GRIND_DURATION_MS),
    )
    this.cooldownTurns = Math.max(
      1,
      Math.floor(options.config?.cooldownTurns ?? DEFAULT_SOLO_GRIND_COOLDOWN_TURNS),
    )
    this.nowMs = options.nowMs ?? (() => Date.now())
  }

  getSnapshot(): LeadSoloGrindSnapshot {
    return {
      consecutiveSoloTurns: this.consecutiveSoloTurns,
      cumulativeSoloActiveMs: this.cumulativeSoloActiveMs,
      lastNudgedSoloTurn: this.lastNudgedSoloTurn,
      pendingNudge: this.pendingNudge,
      suppressedForTrivialQa: this.suppressedForTrivialQa,
    }
  }

  /**
   * Resets all solo-grind counters and clears any pending advisory nudge
   * (called whenever `a0` spawns children, any child is active, or `a0` submits a proposal).
   */
  reset(): void {
    this.consecutiveSoloTurns = 0
    this.cumulativeSoloActiveMs = 0
    this.activeTurnStartedAtMs = null
    this.lastNudgedSoloTurn = null
    this.pendingNudge = false
  }

  /**
   * Updates trivial Q&A suppression when the human sends a follow-up or chat message to `a0`.
   */
  recordHumanMessage(message: string): void {
    if (isTrivialDirectQaPrompt(message)) {
      this.suppressedForTrivialQa = true
      this.pendingNudge = false
      return
    }
    this.suppressedForTrivialQa = false
  }

  /**
   * Marks the start of an active Lead (`a0`) turn so solo turn duration can be measured.
   */
  recordLeadTurnStarted(): void {
    if (this.countActiveChildren() > 0) {
      this.reset()
      return
    }
    this.activeTurnStartedAtMs = this.nowMs()
  }

  /**
   * Records completion of a Lead (`a0`) turn and arms an advisory delegation nudge if `a0`
   * crossed the solo-grind turn or duration threshold while respecting rate limits and safety
   * guardrails. Returns `true` if a nudge is now pending.
   */
  recordLeadTurnCompleted(params: RecordLeadTurnCompletedParams): boolean {
    const turnDurationMs =
      this.activeTurnStartedAtMs !== null
        ? Math.max(0, this.nowMs() - this.activeTurnStartedAtMs)
        : 0
    this.activeTurnStartedAtMs = null

    if (params.spawnedInTurn || params.proposedInTurn || this.countActiveChildren() > 0) {
      this.reset()
      return false
    }

    if (params.hadError || params.hasPendingUserQuestion || this.suppressedForTrivialQa) {
      return false
    }

    const eligibility = this.getBudgetEligibility()
    if (eligibility === null) {
      this.pendingNudge = false
      return false
    }

    this.consecutiveSoloTurns += 1
    this.cumulativeSoloActiveMs += turnDurationMs

    const crossedThreshold =
      this.consecutiveSoloTurns >= this.turnThreshold ||
      this.cumulativeSoloActiveMs >= this.durationThresholdMs
    if (!crossedThreshold) {
      return false
    }

    if (
      this.lastNudgedSoloTurn !== null &&
      this.consecutiveSoloTurns - this.lastNudgedSoloTurn < this.cooldownTurns
    ) {
      return false
    }

    this.pendingNudge = true
    return true
  }

  /**
   * Consumes any armed advisory delegation nudge right as `a0`'s next prompt is assembled.
   * Re-checks live child/budget state so stale nudges are never injected if children were
   * spawned, budget dropped, or trivial Q&A suppression became active.
   */
  consumePendingNudge(): string | null {
    if (!this.pendingNudge) {
      return null
    }
    if (this.countActiveChildren() > 0) {
      this.reset()
      return null
    }
    if (this.suppressedForTrivialQa) {
      this.pendingNudge = false
      return null
    }
    const eligibility = this.getBudgetEligibility()
    if (eligibility === null) {
      this.pendingNudge = false
      return null
    }

    this.pendingNudge = false
    this.lastNudgedSoloTurn = this.consecutiveSoloTurns

    return formatLeadSoloGrindNudge({
      maxConcurrent: eligibility.maxConcurrent,
      remainingAgentBudget: eligibility.remainingAgentBudget,
      maxDepth: eligibility.maxDepth,
      consecutiveSoloTurns: this.consecutiveSoloTurns,
    })
  }

  private countActiveChildren(): number {
    if (!this.store.isOpen) {
      return 0
    }
    return this.store
      .listAgents(this.runId, { role: 'worker' })
      .filter(
        (agent) =>
          agent.id !== LEAD_COORDINATOR_AGENT_ID && !TERMINAL_AGENT_STATUSES.has(agent.status),
      ).length
  }

  private getBudgetEligibility(): BudgetEligibility | null {
    if (!this.store.isOpen) {
      return null
    }
    const run = this.store.getRun(this.runId)
    if (run === null || run.maxDepth < 1 || run.maxAgents < 2) {
      return null
    }
    const totalAgents = this.store.countAgents(this.runId)
    const remainingAgentBudget = Math.max(0, run.maxAgents - totalAgents)
    if (remainingAgentBudget < 2) {
      return null
    }
    return {
      maxConcurrent: run.maxConcurrent,
      remainingAgentBudget,
      maxDepth: run.maxDepth,
    }
  }
}
