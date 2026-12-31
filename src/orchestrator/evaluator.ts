import type { CliDriver, HarnessKind } from '@/adapters/driver'
import { summarizeErrorMessage } from '@/adapters/error-summary'
import type { ResolvedRunConfig } from '@/config/loader'
import { collectChannelMessagesByName } from '@/orchestrator/finalizer'
import {
  formatChildDeliverableForLeadPrompt,
  formatCriticRejectedNotice,
  formatLeadSynthesisDeferredPrompt,
  formatProposalSubmittedNotice,
  isOpenEndedLeadFramingActive,
  type ChildTrackStatusSummary,
} from '@/orchestrator/prompts'
import type { ProfileHealthTracker } from '@/orchestrator/profile-health'
import type { MessageRouter } from '@/orchestrator/router'
import type { ConcurrencySemaphore } from '@/orchestrator/semaphore'
import {
  OrchestratorError,
  type HumanGateState,
  type OrchestratorEvent,
} from '@/orchestrator/types'
import type { SwarmWatchdog } from '@/orchestrator/watchdog'
import {
  DEFAULT_CHANNEL_NAMES,
  isLeadCoordinatorAgent,
  LEAD_COORDINATOR_AGENT_ID,
  TERMINAL_AGENT_STATUSES,
  nowIso,
  type AgentRecord,
  type ChannelRecord,
  type Clock,
  type MessageRecord,
  type ProposalRecord,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import { runAdversarialCritic } from '@/verify/critic'
import { resolveActiveFollowUpContext } from '@/verify/critic-prompt'
import { runObjectiveVerifier } from '@/verify/objective'
import type { CriticEvaluationResult, CriticFollowUpContext } from '@/verify/types'
import type { WorkspaceManager } from '@/workspace/manager'
import type { RepoPromotionStrategy, WorkspaceDiffStats } from '@/workspace/types'

export interface ProposalEvaluatorCallbacks {
  readonly emit: (event: OrchestratorEvent) => void
  readonly isRunActive: () => boolean
  readonly onScheduleWake: (agentId: string, reason: string, priority: number) => void
  readonly onRequestQuiescenceCheck: () => void
  readonly onImmediateWinner: (params: {
    readonly proposalId: string
    readonly outcome: 'solved' | 'accepted'
    readonly stopReason: string
    readonly promotionStrategy?: RepoPromotionStrategy
    readonly outputDir?: string
  }) => Promise<void>
}

export interface ProposalEvaluatorOptions {
  readonly runId: string
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly drivers: ReadonlyMap<HarnessKind, CliDriver>
  readonly config: ResolvedRunConfig
  readonly semaphore: ConcurrencySemaphore
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly signal: AbortSignal
  readonly autoApproveHumanGate: boolean
  readonly verifierTimeoutMs?: number
  readonly criticTimeoutMs?: number
  readonly profileHealth?: ProfileHealthTracker
  readonly env?: Readonly<Record<string, string>>
  readonly clock?: Clock
  readonly callbacks: ProposalEvaluatorCallbacks
}

/**
 * Orchestrates proposal verification (objective pass/fail & numeric best-of-sprawl,
 * or open-ended Adversarial Critic) and manages the interactive Human Gate (`paused_human`).
 */
export class ProposalEvaluator {
  private readonly runId: string
  private readonly store: SprawlStore
  private readonly workspaceManager: WorkspaceManager
  private readonly drivers: ReadonlyMap<HarnessKind, CliDriver>
  private readonly config: ResolvedRunConfig
  private readonly semaphore: ConcurrencySemaphore
  private readonly router: MessageRouter
  private readonly watchdog: SwarmWatchdog
  private readonly signal: AbortSignal
  private readonly autoApproveHumanGate: boolean
  private readonly verifierTimeoutMs: number | undefined
  private readonly criticTimeoutMs: number | undefined
  private readonly profileHealth: ProfileHealthTracker | undefined
  private readonly env: Readonly<Record<string, string>> | undefined
  private readonly clock: Clock | undefined
  private readonly callbacks: ProposalEvaluatorCallbacks

  private readonly evaluatedProposalIds = new Set<string>()
  private readonly activeEvaluations = new Set<Promise<void>>()
  private readonly queuedHumanGates: Array<{
    readonly proposal: ProposalRecord
    readonly criticResult: CriticEvaluationResult | null
  }> = []
  private pendingHumanGate: HumanGateState | null = null
  private openingHumanGate = false
  private resolvingHumanGate = false
  private activeFollowUp: CriticFollowUpContext | null = null

  constructor(options: ProposalEvaluatorOptions) {
    this.runId = options.runId
    this.store = options.store
    this.workspaceManager = options.workspaceManager
    this.drivers = options.drivers
    this.config = options.config
    this.semaphore = options.semaphore
    this.router = options.router
    this.watchdog = options.watchdog
    this.signal = options.signal
    this.autoApproveHumanGate = options.autoApproveHumanGate
    this.verifierTimeoutMs = options.verifierTimeoutMs
    this.criticTimeoutMs = options.criticTimeoutMs
    this.profileHealth = options.profileHealth
    this.env = options.env
    this.clock = options.clock
    this.callbacks = options.callbacks
  }

  get inFlightCount(): number {
    return this.activeEvaluations.size
  }

  getPendingHumanGate(): HumanGateState | null {
    return this.pendingHumanGate
  }

  hasEvaluated(proposalId: string): boolean {
    return this.evaluatedProposalIds.has(proposalId)
  }

  markEvaluated(proposalId: string): void {
    this.evaluatedProposalIds.add(proposalId)
  }

  setActiveFollowUp(context: CriticFollowUpContext | null): void {
    this.activeFollowUp = context
  }

  getActiveFollowUp(): CriticFollowUpContext | null {
    return this.activeFollowUp
  }

  async waitForAll(): Promise<void> {
    await Promise.allSettled(this.activeEvaluations)
  }

  /**
   * Starts asynchronous evaluation of `proposal` (idempotent per proposal ID).
   */
  triggerEvaluation(proposal: ProposalRecord): void {
    if (!this.callbacks.isRunActive() || this.evaluatedProposalIds.has(proposal.id)) {
      return
    }
    this.evaluatedProposalIds.add(proposal.id)

    const evalPromise = this.evaluateProposal(proposal)
      .catch(() => {
        // Proposal evaluation errors are surfaced via store/events or cancellation.
      })
      .finally(() => {
        this.activeEvaluations.delete(evalPromise)
        this.callbacks.onRequestQuiescenceCheck()
      })
    this.activeEvaluations.add(evalPromise)
  }

  /**
   * Queues a Critic-approved proposal if another Human Gate is already open so concurrent
   * approvals are preserved and presented once the active gate resolves via steer/expand.
   */
  enqueuePendingHumanGate(
    proposal: ProposalRecord,
    criticResult: CriticEvaluationResult | null,
  ): void {
    if (this.pendingHumanGate?.proposal.id === proposal.id) {
      return
    }
    if (this.queuedHumanGates.some((entry) => entry.proposal.id === proposal.id)) {
      return
    }
    this.queuedHumanGates.push({ proposal, criticResult })
  }

  /**
   * Opens the next queued Critic-approved proposal (if any) once no Human Gate is active.
   */
  async openNextQueuedHumanGate(): Promise<boolean> {
    while (
      this.pendingHumanGate === null &&
      !this.openingHumanGate &&
      this.queuedHumanGates.length > 0 &&
      this.callbacks.isRunActive()
    ) {
      const next = this.queuedHumanGates.shift()
      if (next === undefined) {
        return false
      }
      const fresh = this.store.getProposal(next.proposal.id)
      if (
        fresh === null ||
        fresh.criticVerdict !== 'approved' ||
        (fresh.humanDecision !== null && fresh.humanDecision !== 'pending')
      ) {
        continue
      }
      const opened = await this.openHumanGate(fresh, next.criticResult)
      if (opened) {
        return true
      }
    }
    return false
  }

  /**
   * Finalizes an already-verified winning objective proposal on `sprawl resume`
   * (passing `pass-fail` proposal, or `numeric` proposal already meeting `targetScore`).
   */
  async finalizeVerifiedObjectiveWinner(run: RunRecord, proposal: ProposalRecord): Promise<void> {
    this.markEvaluated(proposal.id)
    const stopReason =
      run.verifyMode === 'numeric'
        ? `Resumed with already-verified target-reaching proposal ${proposal.id} from agent ${proposal.agentId} (score: ${String(proposal.verifierScore)}, target: ${String(run.targetScore)})`
        : `Resumed with already-verified passing proposal ${proposal.id} from agent ${proposal.agentId}`
    await this.callbacks.onImmediateWinner({
      proposalId: proposal.id,
      outcome: 'solved',
      stopReason,
    })
  }

  /**
   * Auto-accepts a Critic-approved proposal without opening the interactive Human Gate
   * (used in `--headless` / `autoApproveHumanGate` mode, including on `sprawl resume`).
   */
  async autoAcceptApprovedProposal(proposal: ProposalRecord): Promise<void> {
    this.queuedHumanGates.length = 0
    this.store.transaction(() => {
      this.store.recordProposalHumanDecision(proposal.id, 'accepted')
      this.store.setRunWinnerProposal(this.runId, proposal.id)
    })
    await this.callbacks.onImmediateWinner({
      proposalId: proposal.id,
      outcome: 'accepted',
      stopReason: `Adversarial Critic approved proposal ${proposal.id} (headless auto-accept)`,
    })
  }

  /**
   * Opens the Human Gate for a Critic-approved proposal (also used on crash resume).
   * If a gate is already active, preserves this proposal in a FIFO queue so it is never lost.
   * Returns `true` if this call opened a Human Gate, or `false` if queued/skipped.
   */
  async openHumanGate(
    proposal: ProposalRecord,
    criticResult: CriticEvaluationResult | null,
  ): Promise<boolean> {
    if (this.pendingHumanGate !== null || this.openingHumanGate) {
      this.enqueuePendingHumanGate(proposal, criticResult)
      return false
    }
    const agent = this.store.getAgent(proposal.agentId)
    if (agent === null) {
      return false
    }

    this.openingHumanGate = true
    let gate: HumanGateState
    try {
      this.semaphore.pauseAdmissions()
      this.store.updateRunStatus(this.runId, 'paused_human')

      let diffStats: WorkspaceDiffStats | null = null
      if (this.workspaceManager.detection.workspaceMode === 'worktree') {
        try {
          diffStats = await this.workspaceManager.inspectAgentDiff(agent.id)
        } catch {
          diffStats = null
        }
      }

      if (!this.callbacks.isRunActive()) {
        return false
      }

      const keyFindings = collectChannelMessagesByName(
        this.store,
        this.runId,
        DEFAULT_CHANNEL_NAMES.findings,
      )

      gate = {
        proposal,
        agent,
        criticResult,
        diffStats,
        keyFindings,
        openedAt: nowIso(this.clock),
      }
      this.pendingHumanGate = gate

      this.store.appendEvent({
        runId: this.runId,
        agentId: agent.id,
        kind: 'human_gate_opened',
        payload: {
          proposalId: proposal.id,
          criticVerdict: proposal.criticVerdict,
        },
      })
    } finally {
      this.openingHumanGate = false
    }

    // Emit after try/finally so synchronous listeners chaining into a queued openHumanGate()
    // cannot have the queued gate's openingHumanGate guard reset by this call's finally block.
    this.callbacks.emit({
      type: 'human_gate_opened',
      runId: this.runId,
      timestamp: gate.openedAt,
      gate,
    })
    return true
  }

  async acceptHumanGate(
    proposalId: string,
    options: { readonly strategy?: RepoPromotionStrategy; readonly outputDir?: string } = {},
  ): Promise<void> {
    if (this.resolvingHumanGate) {
      throw new OrchestratorError(
        'INVALID_STATE',
        `Human Gate resolution is already in progress for proposal "${proposalId}"`,
      )
    }
    const gate = this.pendingHumanGate
    if (gate === null || gate.proposal.id !== proposalId) {
      throw new OrchestratorError(
        'HUMAN_GATE_NOT_PENDING',
        `Proposal "${proposalId}" is not the active pending Human Gate proposal`,
      )
    }

    this.resolvingHumanGate = true
    try {
      this.pendingHumanGate = null
      this.queuedHumanGates.length = 0
      this.store.transaction(() => {
        this.store.recordProposalHumanDecision(proposalId, 'accepted')
        this.store.setRunWinnerProposal(this.runId, proposalId)
        this.store.appendEvent({
          runId: this.runId,
          agentId: gate.agent.id,
          kind: 'human_gate_resolved',
          payload: { proposalId, decision: 'accepted' },
        })
      })

      this.callbacks.emit({
        type: 'human_gate_resolved',
        runId: this.runId,
        timestamp: nowIso(this.clock),
        proposalId,
        decision: 'accepted',
      })

      await this.callbacks.onImmediateWinner({
        proposalId,
        outcome: 'accepted',
        stopReason: `Human accepted proposal ${proposalId} from agent ${gate.agent.id}`,
        ...(options.strategy !== undefined ? { promotionStrategy: options.strategy } : {}),
        ...(options.outputDir !== undefined ? { outputDir: options.outputDir } : {}),
      })
    } finally {
      this.resolvingHumanGate = false
    }
  }

  async steerHumanGate(proposalId: string, feedback: string): Promise<void> {
    if (this.resolvingHumanGate) {
      throw new OrchestratorError(
        'INVALID_STATE',
        `Human Gate resolution is already in progress for proposal "${proposalId}"`,
      )
    }
    const gate = this.pendingHumanGate
    if (gate === null || gate.proposal.id !== proposalId) {
      throw new OrchestratorError(
        'HUMAN_GATE_NOT_PENDING',
        `Proposal "${proposalId}" is not the active pending Human Gate proposal`,
      )
    }

    const trimmed = feedback.trim()
    if (trimmed.length === 0) {
      throw new OrchestratorError(
        'INVALID_CONFIG',
        'Human Gate steering feedback must be non-empty',
      )
    }

    this.resolvingHumanGate = true
    try {
      this.pendingHumanGate = null

      const globalChannel = this.store.getChannelByName(this.runId, DEFAULT_CHANNEL_NAMES.global)
      const scopedChannel =
        gate.agent.scopedChannelId !== null
          ? this.store.getChannel(gate.agent.scopedChannelId)
          : null

      let globalMessage: MessageRecord | null = null
      let scopedMessage: MessageRecord | null = null

      this.store.transaction(() => {
        this.store.recordProposalHumanDecision(proposalId, 'steered')
        this.store.updateRunStatus(this.runId, 'running')

        if (globalChannel !== null) {
          globalMessage = this.store.postChannelMessage({
            runId: this.runId,
            channelId: globalChannel.id,
            senderAgentId: null,
            senderLabel: 'human',
            body: `[Human Gate Steer for ${gate.agent.id} / ${proposalId}] ${trimmed}`,
            metadata: { kind: 'human_gate_steer', proposalId, targetAgentId: gate.agent.id },
          })
        }

        if (scopedChannel !== null && scopedChannel.id !== globalChannel?.id) {
          scopedMessage = this.store.postChannelMessage({
            runId: this.runId,
            channelId: scopedChannel.id,
            senderAgentId: null,
            senderLabel: 'human',
            body: `[Human Gate Feedback on ${proposalId}] ${trimmed}`,
            metadata: { kind: 'human_gate_steer', proposalId, targetAgentId: gate.agent.id },
          })
        }

        this.store.appendEvent({
          runId: this.runId,
          agentId: gate.agent.id,
          kind: 'human_gate_resolved',
          payload: { proposalId, decision: 'steered', feedback: trimmed },
        })
      })

      if (globalMessage !== null && globalChannel !== null) {
        this.callbacks.emit({
          type: 'message_posted',
          runId: this.runId,
          timestamp: nowIso(this.clock),
          message: globalMessage,
          channelKind: globalChannel.kind,
          channelName: globalChannel.name,
        })
      }
      if (scopedMessage !== null && scopedChannel !== null) {
        this.callbacks.emit({
          type: 'message_posted',
          runId: this.runId,
          timestamp: nowIso(this.clock),
          message: scopedMessage,
          channelKind: scopedChannel.kind,
          channelName: scopedChannel.name,
        })
      }

      this.callbacks.emit({
        type: 'human_gate_resolved',
        runId: this.runId,
        timestamp: nowIso(this.clock),
        proposalId,
        decision: 'steered',
        feedback: trimmed,
      })

      this.watchdog.recordProgress(gate.agent.id)
      this.router.enqueueDirectPrompt(
        gate.agent.id,
        `Human reviewer steered your proposal (${proposalId}) with the following feedback:\n\n${trimmed}\n\nAddress this feedback thoroughly and submit a revised \`propose_solution\`.`,
        { reason: 'human_gate_steered', priority: 25 },
      )
      this.callbacks.onScheduleWake(gate.agent.id, 'human_gate_steered', 25)

      if (globalMessage !== null && globalChannel !== null) {
        for (const worker of this.store.listAgents(this.runId, { role: 'worker' })) {
          if (worker.id !== gate.agent.id && !TERMINAL_AGENT_STATUSES.has(worker.status)) {
            this.watchdog.recordProgress(worker.id)
          }
        }
        this.router.routeMessagePosted({
          channel: globalChannel,
          message: globalMessage,
          senderAgentId: null,
        })
      }
    } finally {
      this.resolvingHumanGate = false
    }

    const openedNext = await this.openNextQueuedHumanGate()
    if (!openedNext) {
      this.semaphore.resumeAdmissions()
      this.callbacks.onRequestQuiescenceCheck()
    }
  }

  /**
   * Validates that `proposalId` is the active pending Human Gate and resolves a valid
   * non-terminal expansion target within depth/agent caps WITHOUT mutating gate state.
   */
  resolveHumanGateExpansionTarget(proposalId: string): string {
    const run = this.store.getRun(this.runId)
    const gate = this.pendingHumanGate
    if (run === null || gate === null || gate.proposal.id !== proposalId) {
      throw new OrchestratorError(
        'HUMAN_GATE_NOT_PENDING',
        `Proposal "${proposalId}" is not the active pending Human Gate proposal`,
      )
    }

    let targetAgent = this.store.getAgent(gate.agent.id) ?? gate.agent
    if (targetAgent.depth + 1 > run.maxDepth && targetAgent.parentId !== null) {
      const parent = this.store.getAgent(targetAgent.parentId)
      if (parent !== null && !TERMINAL_AGENT_STATUSES.has(parent.status)) {
        targetAgent = parent
      }
    }

    if (TERMINAL_AGENT_STATUSES.has(targetAgent.status)) {
      throw new OrchestratorError(
        'INVALID_STATE',
        `Cannot expand agent "${targetAgent.id}" in terminal status "${targetAgent.status}"`,
      )
    }
    if (targetAgent.depth + 1 > run.maxDepth) {
      throw new OrchestratorError(
        'CAP_EXHAUSTED',
        `Cannot expand "${targetAgent.id}": exceeds max_depth (${String(run.maxDepth)})`,
      )
    }
    const totalAgents = this.store.countAgents(this.runId)
    if (totalAgents + 1 > run.maxAgents) {
      throw new OrchestratorError(
        'CAP_EXHAUSTED',
        `Cannot expand "${targetAgent.id}": exceeds max_agents (${String(run.maxAgents)})`,
      )
    }

    return targetAgent.id
  }

  /**
   * Expands from the active Human Gate, committing `humanDecision = 'expanded'` and
   * clearing the pending gate ONLY after `performExpand` succeeds so failures (such as
   * Diversity Contract rejections or workspace errors) preserve the pending gate cleanly.
   */
  async expandHumanGate<T>(
    proposalId: string,
    performExpand: (targetAgentId: string) => Promise<T>,
  ): Promise<T> {
    if (this.resolvingHumanGate) {
      throw new OrchestratorError(
        'INVALID_STATE',
        `Human Gate resolution is already in progress for proposal "${proposalId}"`,
      )
    }
    const targetAgentId = this.resolveHumanGateExpansionTarget(proposalId)
    this.resolvingHumanGate = true
    let expanded: T
    try {
      expanded = await performExpand(targetAgentId)

      if (this.pendingHumanGate?.proposal.id === proposalId) {
        this.pendingHumanGate = null
        this.store.transaction(() => {
          this.store.recordProposalHumanDecision(proposalId, 'expanded')
          this.store.updateRunStatus(this.runId, 'running')
          this.store.appendEvent({
            runId: this.runId,
            agentId: targetAgentId,
            kind: 'human_gate_resolved',
            payload: { proposalId, decision: 'expanded', expandTargetAgentId: targetAgentId },
          })
        })

        this.callbacks.emit({
          type: 'human_gate_resolved',
          runId: this.runId,
          timestamp: nowIso(this.clock),
          proposalId,
          decision: 'expanded',
        })
      }
    } finally {
      this.resolvingHumanGate = false
    }

    const openedNext = await this.openNextQueuedHumanGate()
    if (!openedNext) {
      this.semaphore.resumeAdmissions()
      this.callbacks.onRequestQuiescenceCheck()
    }
    return expanded
  }

  private async evaluateProposal(proposal: ProposalRecord): Promise<void> {
    if (!this.callbacks.isRunActive()) {
      return
    }
    const run = this.store.getRun(this.runId)
    if (run === null) {
      return
    }

    if (run.verifyCmd !== null) {
      await this.evaluateObjectiveProposal(run, proposal)
    } else {
      await this.evaluateOpenEndedProposal(run, proposal)
    }
  }

  private async evaluateObjectiveProposal(run: RunRecord, proposal: ProposalRecord): Promise<void> {
    const result = await runObjectiveVerifier({
      store: this.store,
      runId: run.id,
      proposalId: proposal.id,
      ...(this.verifierTimeoutMs !== undefined ? { timeoutMs: this.verifierTimeoutMs } : {}),
      ...(this.env !== undefined ? { env: this.env } : {}),
      signal: this.signal,
    })

    if (!this.callbacks.isRunActive()) {
      return
    }

    // Refresh wait clock (lastProgressMs + lastActivityMs, preserving turnsSinceProgress) so
    // verifier execution time never causes an immediate post-evaluation false stall while sleeping.
    this.watchdog.refreshWaitClock(proposal.agentId)

    this.callbacks.emit({
      type: 'proposal_evaluated',
      runId: run.id,
      timestamp: nowIso(this.clock),
      proposal: result.proposal,
      mode: result.mode,
      objectiveResult: result,
    })

    if (result.mode === 'numeric' && result.isNewBest && result.score !== null) {
      this.watchdog.recordProgress(proposal.agentId)
      this.callbacks.emit({
        type: 'score_improved',
        runId: run.id,
        timestamp: nowIso(this.clock),
        proposal: result.proposal,
        score: result.score,
        previousBestScore: result.previousBestScore,
        direction: result.direction ?? 'max',
        targetScoreReached: result.targetScoreReached,
      })

      if (!result.shouldCancelOthers && result.globalAnnouncementMessageId !== null) {
        const globalChannel = this.store.getChannelByName(run.id, DEFAULT_CHANNEL_NAMES.global)
        if (globalChannel !== null) {
          const globalMessages = collectChannelMessagesByName(
            this.store,
            run.id,
            DEFAULT_CHANNEL_NAMES.global,
          )
          const announcement = globalMessages.find(
            (m) => m.id === result.globalAnnouncementMessageId,
          )
          if (announcement !== undefined) {
            this.router.routeMessagePosted({
              channel: globalChannel,
              message: announcement,
              senderAgentId: null,
            })
          }
        }
      }
    }

    if (result.shouldCancelOthers) {
      await this.callbacks.onImmediateWinner({
        proposalId: proposal.id,
        outcome: 'solved',
        stopReason:
          result.mode === 'numeric'
            ? `Target score ${String(result.targetScore)} reached by ${proposal.agentId} (score: ${String(result.score)})`
            : `Objective verifier passed for proposal ${proposal.id} from agent ${proposal.agentId}`,
      })
      return
    }

    if (result.wakeProposer && result.proposerFeedback !== null) {
      this.watchdog.refreshWaitClock(proposal.agentId)
      this.router.enqueueDirectPrompt(proposal.agentId, result.proposerFeedback, {
        reason: 'verifier_failed',
        priority: 18,
      })
      this.callbacks.onScheduleWake(proposal.agentId, 'verifier_failed', 18)
    }
  }

  private resolveActiveLeadCoordinator(run: RunRecord): AgentRecord | null {
    const lead = this.store.getAgent(LEAD_COORDINATOR_AGENT_ID)
    if (!isOpenEndedLeadFramingActive(run, lead, this.config.leadFraming)) {
      return null
    }
    return lead
  }

  private buildLeadChildTrackSummary(
    run: RunRecord,
    lead: AgentRecord,
  ): {
    readonly trackStatuses: readonly ChildTrackStatusSummary[]
    readonly activeUnreportedChildren: readonly AgentRecord[]
  } {
    const directChildren = this.store.getAgentChildren(lead.id)
    const findingsMessages = collectChannelMessagesByName(
      this.store,
      run.id,
      DEFAULT_CHANNEL_NAMES.findings,
    )
    const proposals = this.store.listProposals(run.id)

    const reportedAgentIds = new Set<string>()
    for (const msg of findingsMessages) {
      if (msg.senderAgentId !== null) {
        reportedAgentIds.add(msg.senderAgentId)
      }
      const metaAgentId = msg.metadata?.['agentId']
      if (typeof metaAgentId === 'string') {
        reportedAgentIds.add(metaAgentId)
      }
    }
    for (const prop of proposals) {
      reportedAgentIds.add(prop.agentId)
    }

    const trackStatuses: ChildTrackStatusSummary[] = []
    const activeUnreportedChildren: AgentRecord[] = []

    for (const child of directChildren) {
      const descendants = this.store.getAgentDescendants(child.id)
      const branchAgents = [child, ...descendants]
      const reported =
        TERMINAL_AGENT_STATUSES.has(child.status) ||
        branchAgents.some((agent) => reportedAgentIds.has(agent.id))
      const hasExecutingWork = branchAgents.some(
        (agent) => agent.status === 'running' || agent.status === 'queued',
      )

      trackStatuses.push({
        agentId: child.id,
        status: child.status,
        reported,
        hypothesis: child.hypothesis,
      })

      if (!reported && hasExecutingWork) {
        activeUnreportedChildren.push(child)
      }
    }

    return { trackStatuses, activeUnreportedChildren }
  }

  private proposalExplicitlyNotesRunningTracks(
    summary: string,
    activeUnreportedChildren: readonly AgentRecord[],
  ): boolean {
    const normalized = summary.toLowerCase()
    const explicitRunningPhrase =
      /\b(?:(?:child(?:ren)?|tracks?|branch(?:es)?|agents?|specialists?)\s+(?:are\s+|is\s+)?(?:still[\s-]+(?:running|active|in[\s-]+progress)|in[\s-]+progress|pending|unreported|not\s+yet\s+reported)|(?:still[\s-]+(?:running|active|in[\s-]+progress)|in[\s-]+progress|pending|remaining|active|unreported)\s+(?:child(?:ren)?\s+)?(?:tracks?|branch(?:es)?|agents?|specialists?)|early\s+synthesis|without\s+waiting\s+for\s+(?:the\s+)?(?:remaining|active|pending|other|child(?:ren)?|tracks?|branch(?:es)?|agents?))\b/i
    if (explicitRunningPhrase.test(normalized)) {
      return true
    }
    for (const child of activeUnreportedChildren) {
      const escapedId = child.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const idPattern = new RegExp(`\\b${escapedId}\\b`, 'i')
      if (
        idPattern.test(summary) &&
        /\b(?:running|queued|pending|active|in[\s-]+progress|unreported|remaining|still|omit|skip|early)\b/i.test(
          normalized,
        )
      ) {
        return true
      }
    }
    return false
  }

  private routeChildProposalToLead(
    run: RunRecord,
    proposal: ProposalRecord,
    proposer: AgentRecord,
    lead: AgentRecord,
  ): void {
    const findingsChannel = this.store.getChannelByName(run.id, DEFAULT_CHANNEL_NAMES.findings)
    let postedMessage: MessageRecord | null = null

    if (findingsChannel !== null) {
      const existingFindings = this.store.listChannelMessages(run.id, findingsChannel.id)
      const alreadyPosted = existingFindings.some(
        (msg) =>
          msg.metadata?.['kind'] === 'child_proposal_deliverable' &&
          msg.metadata?.['proposalId'] === proposal.id,
      )
      if (!alreadyPosted) {
        const deliverableParts = [
          `[Branch Deliverable · ${proposer.id} · ${proposal.id}]`,
          `**Hypothesis:** ${proposer.hypothesis}`,
          '',
          proposal.summary.trim(),
        ]
        if (proposal.artifacts.length > 0) {
          deliverableParts.push('', `**Artifacts:** ${proposal.artifacts.join(', ')}`)
        }
        const deliverableBody = deliverableParts.join('\n')

        this.store.transaction(() => {
          postedMessage = this.store.postChannelMessage({
            runId: run.id,
            channelId: findingsChannel.id,
            senderAgentId: proposer.id,
            senderLabel: `${proposer.id} (${proposer.profileName})`,
            body: deliverableBody,
            metadata: {
              kind: 'child_proposal_deliverable',
              proposalId: proposal.id,
              agentId: proposer.id,
              routedToLead: lead.id,
            },
            markReadForSender: true,
          })
          this.store.appendEvent({
            runId: run.id,
            agentId: proposer.id,
            kind: 'child_proposal_routed_to_lead',
            payload: {
              proposalId: proposal.id,
              agentId: proposer.id,
              leadAgentId: lead.id,
              findingsMessageId: postedMessage.id,
            },
          })
        })

        if (postedMessage !== null) {
          const posted: MessageRecord = postedMessage
          this.callbacks.emit({
            type: 'message_posted',
            runId: run.id,
            timestamp: nowIso(this.clock),
            message: posted,
            channelKind: findingsChannel.kind,
            channelName: findingsChannel.name,
          })
          this.watchdog.recordFindingPosted(proposer.id, deliverableBody)
          this.router.routeMessagePosted({
            channel: findingsChannel,
            message: posted,
            senderAgentId: proposer.id,
          })
        }
      }
    } else {
      this.store.appendEvent({
        runId: run.id,
        agentId: proposer.id,
        kind: 'child_proposal_routed_to_lead',
        payload: {
          proposalId: proposal.id,
          agentId: proposer.id,
          leadAgentId: lead.id,
        },
      })
    }

    this.watchdog.recordCoordinatorProgress(lead.id)
    const { trackStatuses, activeUnreportedChildren } = this.buildLeadChildTrackSummary(run, lead)
    const leadPrompt = formatChildDeliverableForLeadPrompt({
      child: proposer,
      proposalId: proposal.id,
      summary: proposal.summary,
      ...(proposal.artifacts.length > 0 ? { artifacts: proposal.artifacts } : {}),
      trackStatuses,
      activeUnreportedIds: activeUnreportedChildren.map((child) => child.id),
    })

    this.router.enqueueDirectPrompt(lead.id, leadPrompt, {
      reason: 'child_proposal_deliverable',
      priority: 16,
    })
    this.callbacks.onScheduleWake(lead.id, 'child_proposal_deliverable', 16)
  }

  private resolveProposalNoticeChannel(
    run: RunRecord,
    proposer: AgentRecord | null,
  ): ChannelRecord | null {
    if (proposer !== null && proposer.scopedChannelId !== null) {
      const scoped = this.store.getChannel(proposer.scopedChannelId)
      if (scoped !== null) {
        return scoped
      }
    }
    return (
      this.store.getChannelByName(run.id, DEFAULT_CHANNEL_NAMES.rootScoped) ??
      this.store.getChannelByName(run.id, DEFAULT_CHANNEL_NAMES.global)
    )
  }

  private postProposalLifecycleNotice(params: {
    readonly run: RunRecord
    readonly proposer: AgentRecord | null
    readonly kind: 'proposal_submitted' | 'critic_rejected' | 'critic_approved' | 'critic_error'
    readonly proposalId: string
    readonly agentId: string
    readonly senderLabel: string
    readonly body: string
    readonly criticAgentId?: string
  }): void {
    const channel = this.resolveProposalNoticeChannel(params.run, params.proposer)
    if (channel === null) {
      return
    }
    const existing = this.store.listChannelMessages(params.run.id, channel.id)
    const alreadyPosted = existing.some(
      (msg) =>
        msg.metadata?.['kind'] === params.kind &&
        msg.metadata?.['proposalId'] === params.proposalId &&
        (params.criticAgentId === undefined ||
          msg.metadata?.['criticAgentId'] === params.criticAgentId),
    )
    if (alreadyPosted) {
      return
    }
    const posted = this.store.postChannelMessage({
      runId: params.run.id,
      channelId: channel.id,
      senderAgentId: null,
      senderLabel: params.senderLabel,
      body: params.body,
      metadata: {
        kind: params.kind,
        nonWake: true,
        proposalId: params.proposalId,
        agentId: params.agentId,
        ...(params.criticAgentId !== undefined ? { criticAgentId: params.criticAgentId } : {}),
      },
    })
    this.callbacks.emit({
      type: 'message_posted',
      runId: params.run.id,
      timestamp: nowIso(this.clock),
      message: posted,
      channelKind: channel.kind,
      channelName: channel.name,
    })
  }

  private async evaluateOpenEndedProposal(run: RunRecord, proposal: ProposalRecord): Promise<void> {
    const proposer = this.store.getAgent(proposal.agentId)
    if (proposer !== null) {
      const activeLead = this.resolveActiveLeadCoordinator(run)
      if (activeLead !== null) {
        if (proposer.depth > 0) {
          this.routeChildProposalToLead(run, proposal, proposer, activeLead)
          return
        }
        if (isLeadCoordinatorAgent(proposer)) {
          const { activeUnreportedChildren } = this.buildLeadChildTrackSummary(run, proposer)
          if (
            activeUnreportedChildren.length > 0 &&
            !this.proposalExplicitlyNotesRunningTracks(proposal.summary, activeUnreportedChildren)
          ) {
            this.store.appendEvent({
              runId: run.id,
              agentId: proposer.id,
              kind: 'lead_synthesis_deferred',
              payload: {
                proposalId: proposal.id,
                leadAgentId: proposer.id,
                activeChildIds: activeUnreportedChildren.map((child) => child.id),
              },
            })
            this.watchdog.refreshWaitClock(proposer.id)
            this.router.enqueueDirectPrompt(
              proposer.id,
              formatLeadSynthesisDeferredPrompt({
                proposalId: proposal.id,
                activeUnreportedChildren,
              }),
              { reason: 'lead_synthesis_deferred', priority: 16 },
            )
            this.callbacks.onScheduleWake(proposer.id, 'lead_synthesis_deferred', 16)
            return
          }
        }
      }
    }

    this.postProposalLifecycleNotice({
      run,
      proposer,
      kind: 'proposal_submitted',
      proposalId: proposal.id,
      agentId: proposal.agentId,
      senderLabel:
        proposer !== null ? `${proposer.id} (${proposer.profileName})` : proposal.agentId,
      body: formatProposalSubmittedNotice(proposal),
    })

    const activeFollowUp = this.activeFollowUp ?? resolveActiveFollowUpContext(this.store, run)
    const deprioritized = this.profileHealth?.getUnhealthyProfiles()
    const result = await runAdversarialCritic({
      store: this.store,
      runId: run.id,
      proposalId: proposal.id,
      drivers: this.drivers,
      pool: this.config.pool.profiles,
      ...(this.config.pool.criticProfile !== undefined
        ? { criticProfile: this.config.pool.criticProfile }
        : {}),
      profilesByName: this.config.pool.allProfiles,
      ...(deprioritized !== undefined && deprioritized.size > 0
        ? { deprioritizedProfiles: deprioritized }
        : {}),
      ...(activeFollowUp !== null ? { followUp: activeFollowUp } : {}),
      runDir: this.workspaceManager.directories.runDir,
      sharedDir: this.workspaceManager.directories.sharedDir,
      mcpEndpointUrl: '',
      ...(this.env !== undefined ? { env: this.env } : {}),
      sandbox: this.config.sandbox,
      ...(this.criticTimeoutMs !== undefined ? { timeoutMs: this.criticTimeoutMs } : {}),
      onProfileFailure: (profile, reason) => {
        this.profileHealth?.recordProviderFailure(profile.name, { fatal: true, reason })
      },
      onProfileSuccess: (profile) => {
        this.profileHealth?.recordSuccess(profile.name)
      },
      signal: this.signal,
    })

    if (!this.callbacks.isRunActive()) {
      return
    }

    this.callbacks.emit({
      type: 'proposal_evaluated',
      runId: run.id,
      timestamp: nowIso(this.clock),
      proposal: result.proposal,
      mode: 'critic',
      criticResult: result,
    })

    if (result.advanceToHumanGate) {
      const criticLabel = `${result.selectedProfile.name}/${result.selectedProfile.harness}`
      this.postProposalLifecycleNotice({
        run,
        proposer,
        kind: 'critic_approved',
        proposalId: proposal.id,
        agentId: proposal.agentId,
        criticAgentId: result.criticAgent.id,
        senderLabel: `critic (${result.selectedProfile.name})`,
        body: `Adversarial Critic (\`${criticLabel}\`) approved \`${proposal.id}\`${this.autoApproveHumanGate ? ' (auto-accepted).' : ' — ready for review.'}`,
      })
      if (this.autoApproveHumanGate) {
        await this.autoAcceptApprovedProposal(result.proposal)
      } else {
        await this.openHumanGate(result.proposal, result)
      }
      return
    }

    if (result.wakeProposer && result.proposerFeedback !== null) {
      this.postProposalLifecycleNotice({
        run,
        proposer,
        kind: 'critic_rejected',
        proposalId: proposal.id,
        agentId: proposal.agentId,
        criticAgentId: result.criticAgent.id,
        senderLabel: `critic (${result.selectedProfile.name})`,
        body: formatCriticRejectedNotice(proposal, result),
      })
      this.watchdog.recordCriticRevisionCycle(proposal.agentId)
      this.router.enqueueDirectPrompt(proposal.agentId, result.proposerFeedback, {
        reason: 'critic_rejected',
        priority: 18,
      })
      this.callbacks.onScheduleWake(proposal.agentId, 'critic_rejected', 18)
      return
    }

    if (result.outcome === 'error' || result.outcome === 'timed_out') {
      this.watchdog.refreshWaitClock(proposal.agentId)
      const cleanReason = summarizeErrorMessage(result.error ?? result.outcome)
      this.postProposalLifecycleNotice({
        run,
        proposer,
        kind: 'critic_error',
        proposalId: proposal.id,
        agentId: proposal.agentId,
        criticAgentId: result.criticAgent.id,
        senderLabel: `critic (${result.selectedProfile.name})`,
        body: `Adversarial Critic could not finish evaluating \`${proposal.id}\` (${cleanReason}); returning to \`${proposal.agentId}\`.`,
      })
      this.router.enqueueDirectPrompt(
        proposal.agentId,
        `Adversarial Critic could not finish evaluating proposal ${proposal.id} (${cleanReason}). You may continue refining or re-submit \`propose_solution\`.`,
        { reason: 'critic_error', priority: 10 },
      )
      this.callbacks.onScheduleWake(proposal.agentId, 'critic_error', 10)
    }
  }
}
