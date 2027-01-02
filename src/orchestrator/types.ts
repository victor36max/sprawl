import { isRecord, type CliDriver, type HarnessKind, type HarnessProfile } from '@/adapters/driver'
import type { DriverRegistry } from '@/adapters/registry'
import type { ResolvedRunConfig } from '@/config/loader'
import { HARNESS_KINDS } from '@/config/schema'
import type { SpawnChildSpec } from '@/mcp/types'
import type { SoloGrindConfig } from '@/orchestrator/solo-grind'
import type {
  AgentRecord,
  ChannelKind,
  Clock,
  MessageRecord,
  ProposalRecord,
  RunRecord,
  SprawlStore,
  UserQuestionRecord,
} from '@/store/index'
import type { WorkspaceManager } from '@/workspace/manager'
import type { PromoteResult, RepoPromotionStrategy } from '@/workspace/types'

export const DEFAULT_WATCHDOG_INTERVAL_MS = 5_000
export const DEFAULT_STALL_TURN_BUDGET = 8
export const DEFAULT_LEAD_FRAMING_TURN_BUDGET = 2
export const DEFAULT_STALL_IDLE_MS = 180_000
export const DEFAULT_AGENT_STOP_GRACE_MS = 3_000
export const DEFAULT_COMPLETED_SELF_STOP_GRACE_MS = 10_000
export const DEFAULT_SYNTHESIZER_TIMEOUT_MS = 60_000

export type OrchestratorErrorCode =
  | 'INVALID_CONFIG'
  | 'RUN_NOT_FOUND'
  | 'AGENT_NOT_FOUND'
  | 'PROPOSAL_NOT_FOUND'
  | 'INVALID_STATE'
  | 'ROLE_PERMISSION_DENIED'
  | 'CAP_EXHAUSTED'
  | 'ALREADY_STARTED'

export class OrchestratorError extends Error {
  readonly code: OrchestratorErrorCode
  readonly details: Readonly<Record<string, unknown>> | undefined

  constructor(
    code: OrchestratorErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'OrchestratorError'
    this.code = code
    this.details = details
  }
}

export type OrchestratorOutcome =
  | 'solved'
  | 'accepted'
  | 'caps_exhausted'
  | 'unsolved'
  | 'paused'
  | 'cancelled'
  | 'failed'

export type StallReason = 'clean_exit_unresolved' | 'turn_budget_exceeded' | 'time_budget_exceeded'

export type CapKind = 'max_depth' | 'max_agents' | 'max_time' | 'max_cost'

export type OrchestratorSteerTarget =
  | { readonly scope: 'global' }
  | { readonly scope: 'agent'; readonly agentId: string }

export interface HumanQuestionOptionSelection {
  readonly questionId: string
  readonly optionIndex: number
  readonly label?: string
}

export interface SendHumanMessageOptions {
  /** Target agent ID (defaults to `'a0'`, or `'global'` for run-wide broadcast). */
  readonly target?: string
  /**
   * When `true` and the target is currently mid-turn, interrupt its active turn
   * cleanly before delivering this message.
   */
  readonly interrupt?: boolean
  /**
   * Explicit option pill metadata from clicking a Question Card option so numeric
   * labels never collide with 1-based choice parsing and stale clicks are validated.
   */
  readonly questionSelection?: HumanQuestionOptionSelection
}

export type HumanMessageDeliveryMode = 'steered' | 'queued' | 'woke'

export interface SendHumanMessageResult {
  readonly targetAgentId: string | null
  readonly scope: 'agent' | 'global'
  readonly delivery: HumanMessageDeliveryMode
  readonly message: MessageRecord
  readonly activeChildIds: readonly string[]
}

export interface InterruptLeadResult {
  readonly agentId: string
  readonly interrupted: boolean
  readonly activeChildIds: readonly string[]
  readonly markerMessage: MessageRecord | null
}

export interface StopAllActiveResult {
  readonly leadAgentId: string | null
  readonly stoppedChildIds: readonly string[]
  readonly markerMessage: MessageRecord | null
}

export type LeadWaitingHumanReason =
  | 'conversational_reply'
  | 'deliverable_ready'
  | 'interrupted'
  | 'stopped_all'
  | 'user_question'

export interface WatchdogConfig {
  /** Interval between periodic watchdog sweeps in milliseconds. */
  readonly intervalMs?: number
  /** Default max turns without novel #findings before stalling. */
  readonly defaultTurnBudget?: number
  /** Max framing turns for unexpanded root coordinator `a0` before watchdog fallback expansion. Default 2. */
  readonly leadFramingTurnBudget?: number
  /** Optional per-depth turn budget overrides (`depth -> maxTurns`). */
  readonly turnBudgetByDepth?: Readonly<Record<number, number>>
  /** Default max wall-clock milliseconds without progress before stalling. */
  readonly defaultIdleMs?: number
  /** Optional per-depth wall-clock inactivity budget overrides (`depth -> ms`). */
  readonly idleMsByDepth?: Readonly<Record<number, number>>
  /** Max automatic watchdog expansions per agent before marking exhausted. Default 1. */
  readonly maxAutoExpansionsPerAgent?: number
  /** Timeout for optional synthesizer turn when generating diverse children. */
  readonly synthesizerTimeoutMs?: number
}

export interface OrchestratorEventBase {
  readonly runId: string
  readonly timestamp: string
}

export type OrchestratorEvent =
  | (OrchestratorEventBase & {
      readonly type: 'run_started'
      readonly run: RunRecord
      readonly resumed: boolean
      readonly followUp?: boolean
    })
  | (OrchestratorEventBase & {
      readonly type: 'agent_spawned'
      readonly agent: AgentRecord
      readonly crossVendor?: boolean
    })
  | (OrchestratorEventBase & {
      readonly type: 'agent_status_changed'
      readonly agent: AgentRecord
      readonly previousStatus: AgentRecord['status']
    })
  | (OrchestratorEventBase & {
      readonly type: 'agent_output'
      readonly agentId: string
      readonly kind: 'text' | 'tool_call' | 'tool_result' | 'error' | 'system'
      readonly text: string
      readonly toolCallId?: string
      readonly toolName?: string
      readonly toolArgs?: unknown
      readonly toolSummary?: string
      readonly toolOutput?: string
      readonly toolOutputIsJson?: boolean
      readonly isError?: boolean
      readonly turnNumber?: number
    })
  | (OrchestratorEventBase & {
      readonly type: 'agent_turn_completed'
      readonly agentId: string
      readonly turnCount: number
    })
  | (OrchestratorEventBase & {
      readonly type: 'message_posted'
      readonly message: MessageRecord
      readonly channelKind: ChannelKind
      readonly channelName: string
    })
  | (OrchestratorEventBase & {
      readonly type: 'children_spawned'
      readonly parentId: string
      readonly scopedChannelId: string
      readonly children: readonly AgentRecord[]
      readonly source: 'agent' | 'watchdog' | 'manual'
    })
  | (OrchestratorEventBase & {
      readonly type: 'branch_pruned'
      readonly parentAgentId: string | null
      readonly targetAgentId: string
      readonly prunedAgentIds: readonly string[]
      readonly reason: string
    })
  | (OrchestratorEventBase & {
      readonly type: 'branch_completed'
      readonly callerAgentId: string
      readonly parentAgentId: string | null
      readonly targetAgentId: string
      readonly completedAgentIds: readonly string[]
      readonly summary: string | null
    })
  | (OrchestratorEventBase & {
      readonly type: 'proposal_created'
      readonly proposal: ProposalRecord
    })
  | (OrchestratorEventBase & {
      readonly type: 'proposal_evaluated'
      readonly proposal: ProposalRecord
      readonly verdict: 'accepted'
    })
  | (OrchestratorEventBase & {
      readonly type: 'watchdog_stall_detected'
      readonly agentId: string
      readonly reason: StallReason
      readonly action: 'wake_parent' | 'auto_expand' | 'mark_exhausted'
    })
  | (OrchestratorEventBase & {
      readonly type: 'cap_reached'
      readonly cap: CapKind
      readonly detail: string
    })
  | (OrchestratorEventBase & {
      readonly type: 'human_message_steered'
      readonly agentId: string
      readonly message: MessageRecord
    })
  | (OrchestratorEventBase & {
      readonly type: 'human_message_queued'
      readonly agentId: string
      readonly message: MessageRecord
    })
  | (OrchestratorEventBase & {
      readonly type: 'agent_interrupted'
      readonly agentId: string
      readonly reason: string
      readonly activeChildIds: readonly string[]
    })
  | (OrchestratorEventBase & {
      readonly type: 'active_stopped'
      readonly leadAgentId: string | null
      readonly stoppedChildIds: readonly string[]
      readonly reason: string
    })
  | (OrchestratorEventBase & {
      readonly type: 'lead_waiting_human'
      readonly agentId: string
      readonly reason: LeadWaitingHumanReason
    })
  | (OrchestratorEventBase & {
      readonly type: 'user_question_requested'
      readonly question: UserQuestionRecord
      readonly autoProceeded: boolean
    })
  | (OrchestratorEventBase & {
      readonly type: 'user_question_resolved'
      readonly question: UserQuestionRecord
    })
  | (OrchestratorEventBase & {
      readonly type: 'deliverable_ready'
      readonly proposal: ProposalRecord
      readonly agent: AgentRecord
      readonly promotion: PromoteResult | null
      readonly reportPath: string
      readonly checkpointNumber: number
    })
  | (OrchestratorEventBase & {
      readonly type: 'deliverable_failed'
      readonly proposal: ProposalRecord
      readonly agent: AgentRecord
      readonly error: string
      readonly errorCode?: string
    })
  | (OrchestratorEventBase & {
      readonly type: 'run_finished'
      readonly outcome: OrchestratorOutcome
      readonly run: RunRecord
      readonly winnerProposalId: string | null
      readonly reportPath: string | null
      readonly stopReason: string
    })

export type OrchestratorEventListener = (event: OrchestratorEvent) => void

export interface SwarmOrchestratorOptions {
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly drivers: DriverRegistry | ReadonlyMap<HarnessKind, CliDriver>
  readonly config: ResolvedRunConfig
  /** Problem prompt (required when starting a new run; optional when resuming an existing run). */
  readonly prompt?: string
  /** Explicit run ID for a new run, or the existing run ID when `resume: true`. */
  readonly runId?: string
  /** Set `true` to recover and resume an existing persisted run from `state.db`. */
  readonly resume?: boolean
  /**
   * Enable interactive continuous conversation mode for root lead `a0` (replies remain open,
   * watchdog does not stall `a0` while awaiting human input, and `propose_solution` emits
   * non-terminal Deliverable checkpoints without tearing down the session). Ignored when
   * `config.headless === true` to preserve deterministic one-shot `--headless` completion.
   */
  readonly continuous?: boolean
  /** Optional directory containing `sprawl-ctl` binary to prepend to child `PATH`. */
  readonly ctlBinDir?: string
  /** Loopback bind host for LocalMcpServer (default `127.0.0.1`). */
  readonly mcpHost?: string
  /** Loopback bind port for LocalMcpServer (default `0`, ephemeral). */
  readonly mcpPort?: number
  /** Extra environment variables passed to spawned agents. */
  readonly env?: Readonly<Record<string, string>>
  /** Watchdog tuning (intervals, turn/idle budgets). */
  readonly watchdog?: WatchdogConfig
  /** Advisory solo-grind awareness thresholds for Lead (`a0`). */
  readonly soloGrind?: SoloGrindConfig
  /** Grace window before SIGKILL when stopping child agent processes (ms). */
  readonly stopGraceMs?: number
  /** Grace window before stopping a hung live session whose DB status is already `completed` (ms). */
  readonly completedSelfStopGraceMs?: number
  /** Repo mode promotion strategy (default `'branch'`). */
  readonly promotionStrategy?: RepoPromotionStrategy
  /** Optional output directory override for non-repo export / report export. */
  readonly outputDir?: string
  /**
   * Optional hook to synthesize `N` diverse children during watchdog / manual expansion.
   * If omitted, the orchestrator runs a short synthesizer turn (or falls back deterministically).
   */
  readonly synthesizeChildren?: (context: {
    readonly run: RunRecord
    readonly parent: AgentRecord
    readonly existingChildren: readonly AgentRecord[]
    readonly findings: readonly MessageRecord[]
    readonly deadEnds: readonly MessageRecord[]
  }) => Promise<readonly SpawnChildSpec[]> | readonly SpawnChildSpec[]
  /** Optional clock for deterministic timestamps in tests. */
  readonly clock?: Clock
  /** Optional monotonic/wall-clock milliseconds provider for deterministic timers in tests. */
  readonly nowMs?: () => number
  /** Optional event listener invoked synchronously for every orchestrator lifecycle event. */
  readonly onEvent?: OrchestratorEventListener
}

export interface OrchestratorSnapshot {
  readonly run: RunRecord
  readonly agents: readonly AgentRecord[]
  readonly activeSlots: number
  readonly maxConcurrent: number
  readonly queuedCount: number
  readonly totalAgents: number
  readonly maxAgents: number
  readonly maxDepthReached: number
  readonly maxDepth: number
  readonly totalTokensIn: number
  readonly totalTokensOut: number
  readonly totalCostUsd: number
  readonly elapsedMs: number
  readonly mcpBaseUrl: string | null
  /** Live mid-turn steering capability per worker agent ID (`true` when live `steer()` is supported). */
  readonly liveSteerByAgent?: Readonly<Record<string, boolean>>
}

export interface FollowUpOptions {
  /** Optional explicit agent budget top-up (`--add-agents`). */
  readonly addAgents?: number
  /** Override repo promotion strategy for this follow-up turn. */
  readonly promotionStrategy?: RepoPromotionStrategy
  /** Override output directory for this follow-up turn. */
  readonly outputDir?: string
}

export interface OrchestratorRunResult {
  readonly run: RunRecord
  readonly outcome: OrchestratorOutcome
  readonly winnerProposal: ProposalRecord | null
  readonly winnerAgent: AgentRecord | null
  readonly promotion: PromoteResult | null
  readonly reportPath: string | null
  readonly stopReason: string
  readonly durationMs: number
}

export function isHarnessKind(value: string): value is HarnessKind {
  return (HARNESS_KINDS as readonly string[]).includes(value)
}

function isDriverRegistry(
  drivers: DriverRegistry | ReadonlyMap<HarnessKind, CliDriver>,
): drivers is DriverRegistry {
  return !(drivers instanceof Map) && isRecord(drivers) && typeof drivers['list'] === 'function'
}

export function resolveDriverMap(
  drivers: DriverRegistry | ReadonlyMap<HarnessKind, CliDriver>,
): ReadonlyMap<HarnessKind, CliDriver> {
  if (isDriverRegistry(drivers)) {
    const map = new Map<HarnessKind, CliDriver>()
    for (const driver of drivers.list()) {
      map.set(driver.kind, driver)
    }
    return map
  }
  return drivers
}

export function resolveProfileForAgent(
  agent: Pick<AgentRecord, 'profileName' | 'harness' | 'model'>,
  config: ResolvedRunConfig,
): HarnessProfile {
  const fromAll = config.pool.allProfiles[agent.profileName]
  if (fromAll !== undefined) {
    return fromAll
  }
  const fromPool = config.pool.profiles.find((p) => p.name === agent.profileName)
  if (fromPool !== undefined) {
    return fromPool
  }
  const harness: HarnessKind = isHarnessKind(agent.harness) ? agent.harness : 'shell'
  return {
    name: agent.profileName,
    harness,
    ...(agent.model !== null ? { model: agent.model } : {}),
  }
}
