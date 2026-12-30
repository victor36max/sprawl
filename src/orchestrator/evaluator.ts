import type { CliDriver, HarnessKind } from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import { collectChannelMessagesByName } from '@/orchestrator/finalizer'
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
  TERMINAL_AGENT_STATUSES,
  nowIso,
  type Clock,
  type MessageRecord,
  type ProposalRecord,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import { runAdversarialCritic } from '@/verify/critic'
import { runObjectiveVerifier } from '@/verify/objective'
import type { WorkspaceManager } from '@/workspace/manager'
import type { RepoPromotionStrategy, WorkspaceDiffStats } from '@/workspace/types'

export interface ProposalEvaluatorCallbacks {
  readonly emit: (event: OrchestratorEvent) => void
  readonly getMcpEndpointUrl: (agentId: string) => string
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
  private readonly env: Readonly<Record<string, string>> | undefined
  private readonly clock: Clock | undefined
  private readonly callbacks: ProposalEvaluatorCallbacks

  private readonly evaluatedProposalIds = new Set<string>()
  private readonly activeEvaluations = new Set<Promise<void>>()
  private pendingHumanGate: HumanGateState | null = null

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
   * Opens the Human Gate for a Critic-approved proposal (also used on crash resume).
   */
  async openHumanGate(
    proposal: ProposalRecord,
    criticResult: Awaited<ReturnType<typeof runAdversarialCritic>> | null,
  ): Promise<void> {
    if (this.pendingHumanGate !== null) {
      return
    }
    const agent = this.store.getAgent(proposal.agentId)
    if (agent === null) {
      return
    }

    this.semaphore.pauseAdmissions()
    this.store.updateRunStatus(this.runId, 'paused_human')

    let diffStats: WorkspaceDiffStats | null = null
    if (this.workspaceManager.detection.mode === 'repo') {
      try {
        diffStats = await this.workspaceManager.inspectAgentDiff(agent.id)
      } catch {
        diffStats = null
      }
    }

    const keyFindings = collectChannelMessagesByName(
      this.store,
      this.runId,
      DEFAULT_CHANNEL_NAMES.findings,
    )

    const gate: HumanGateState = {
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

    this.callbacks.emit({
      type: 'human_gate_opened',
      runId: this.runId,
      timestamp: gate.openedAt,
      gate,
    })
  }

  async acceptHumanGate(
    proposalId: string,
    options: { readonly strategy?: RepoPromotionStrategy; readonly outputDir?: string } = {},
  ): Promise<void> {
    const gate = this.pendingHumanGate
    if (gate === null || gate.proposal.id !== proposalId) {
      throw new OrchestratorError(
        'HUMAN_GATE_NOT_PENDING',
        `Proposal "${proposalId}" is not the active pending Human Gate proposal`,
      )
    }

    this.pendingHumanGate = null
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
  }

  async steerHumanGate(proposalId: string, feedback: string): Promise<void> {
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

    this.pendingHumanGate = null

    const globalChannel = this.store.getChannelByName(this.runId, DEFAULT_CHANNEL_NAMES.global)
    const scopedChannel =
      gate.agent.scopedChannelId !== null ? this.store.getChannel(gate.agent.scopedChannelId) : null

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

    this.semaphore.resumeAdmissions()
    this.watchdog.recordProgress(gate.agent.id)
    this.router.enqueueDirectPrompt(
      gate.agent.id,
      `Human reviewer steered your proposal (${proposalId}) with the following feedback:\n\n${trimmed}\n\nAddress this feedback thoroughly and submit a revised \`propose_solution\`.`,
      { reason: 'human_gate_steered', priority: 25 },
    )
    this.callbacks.onScheduleWake(gate.agent.id, 'human_gate_steered', 25)
    this.callbacks.onRequestQuiescenceCheck()
  }

  /**
   * Resolves the Human Gate with `expanded`, resuming admissions and returning the
   * target agent ID that should be expanded into `N` diverse children.
   */
  prepareHumanGateExpansion(proposalId: string): string {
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

    this.pendingHumanGate = null
    this.store.transaction(() => {
      this.store.recordProposalHumanDecision(proposalId, 'expanded')
      this.store.updateRunStatus(this.runId, 'running')
      this.store.appendEvent({
        runId: this.runId,
        agentId: targetAgent.id,
        kind: 'human_gate_resolved',
        payload: { proposalId, decision: 'expanded', expandTargetAgentId: targetAgent.id },
      })
    })

    this.callbacks.emit({
      type: 'human_gate_resolved',
      runId: this.runId,
      timestamp: nowIso(this.clock),
      proposalId,
      decision: 'expanded',
    })

    this.semaphore.resumeAdmissions()
    return targetAgent.id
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
      this.router.enqueueDirectPrompt(proposal.agentId, result.proposerFeedback, {
        reason: 'verifier_failed',
        priority: 18,
      })
      this.callbacks.onScheduleWake(proposal.agentId, 'verifier_failed', 18)
    }
  }

  private async evaluateOpenEndedProposal(run: RunRecord, proposal: ProposalRecord): Promise<void> {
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
      runDir: this.workspaceManager.directories.runDir,
      sharedDir: this.workspaceManager.directories.sharedDir,
      mcpEndpointUrl: this.callbacks.getMcpEndpointUrl(proposal.agentId),
      ...(this.env !== undefined ? { env: this.env } : {}),
      sandbox: this.config.sandbox,
      ...(this.criticTimeoutMs !== undefined ? { timeoutMs: this.criticTimeoutMs } : {}),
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
      if (this.autoApproveHumanGate) {
        this.store.transaction(() => {
          this.store.recordProposalHumanDecision(proposal.id, 'accepted')
          this.store.setRunWinnerProposal(run.id, proposal.id)
        })
        await this.callbacks.onImmediateWinner({
          proposalId: proposal.id,
          outcome: 'accepted',
          stopReason: `Adversarial Critic approved proposal ${proposal.id} (headless auto-accept)`,
        })
      } else {
        await this.openHumanGate(result.proposal, result)
      }
      return
    }

    if (result.wakeProposer && result.proposerFeedback !== null) {
      this.router.enqueueDirectPrompt(proposal.agentId, result.proposerFeedback, {
        reason: 'critic_rejected',
        priority: 18,
      })
      this.callbacks.onScheduleWake(proposal.agentId, 'critic_rejected', 18)
      return
    }

    if (result.outcome === 'error' || result.outcome === 'timed_out') {
      this.router.enqueueDirectPrompt(
        proposal.agentId,
        `Adversarial Critic could not finish evaluating proposal ${proposal.id} (${result.error ?? result.outcome}). You may continue refining or re-submit \`propose_solution\`.`,
        { reason: 'critic_error', priority: 10 },
      )
      this.callbacks.onScheduleWake(proposal.agentId, 'critic_error', 10)
    }
  }
}
