import { formatErrorMessage } from '@/adapters/driver'
import { collectChannelMessagesByName } from '@/orchestrator/finalizer'
import {
  formatChildDeliverableForLeadPrompt,
  formatLeadSynthesisDeferredPrompt,
  formatProposalSubmittedNotice,
  type ChildTrackStatusSummary,
} from '@/orchestrator/prompts'
import type { MessageRouter } from '@/orchestrator/router'
import type { OrchestratorEvent } from '@/orchestrator/types'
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
import type { RepoPromotionStrategy } from '@/workspace/types'

export type FalsificationVerdict = 'FALSIFIED' | 'SURVIVED'

const EXPLICIT_VERDICT_TAG_REGEX = /\[Falsification\s+Verdict:\s*(FALSIFIED|SURVIVED)\]/i
const LABELED_VERDICT_LINE_REGEX =
  /(?:^|\n)\s*(?:[-*]\s*)?(?:\*\*|__)?(?:falsification\s+)?verdict(?:\*\*|__)?\s*[:\-–—]\s*(?:\*\*|__)?(FALSIFIED|SURVIVED)\b/i
const LEADING_VERDICT_REGEX = /^\s*(?:\*\*|__)?(FALSIFIED|SURVIVED)\b/i
const FALSIFIED_WORD_REGEX = /\bFALSIFIED\b/i
const SURVIVED_WORD_REGEX = /\bSURVIVED\b/i
const COUNTEREVIDENCE_FALLBACK_REGEX =
  /\b(?:counterexample|refuted|disproved|failing\s+(?:test|repro|check)|repro(?:duced)?\s+(?:bug|failure|crash|regression))\b/i

/**
 * Extracts a normalized `[Falsification Verdict: FALSIFIED | SURVIVED]` classification
 * from a `falsifier` child's deliverable summary.
 */
export function extractFalsificationVerdict(summary: string): FalsificationVerdict {
  const tagMatch = EXPLICIT_VERDICT_TAG_REGEX.exec(summary)
  if (tagMatch?.[1]) {
    return tagMatch[1].toUpperCase() === 'FALSIFIED' ? 'FALSIFIED' : 'SURVIVED'
  }
  const lineMatch = LABELED_VERDICT_LINE_REGEX.exec(summary)
  if (lineMatch?.[1]) {
    return lineMatch[1].toUpperCase() === 'FALSIFIED' ? 'FALSIFIED' : 'SURVIVED'
  }
  const leadingMatch = LEADING_VERDICT_REGEX.exec(summary)
  if (leadingMatch?.[1]) {
    return leadingMatch[1].toUpperCase() === 'FALSIFIED' ? 'FALSIFIED' : 'SURVIVED'
  }
  const falsifiedMatch = FALSIFIED_WORD_REGEX.exec(summary)
  const survivedMatch = SURVIVED_WORD_REGEX.exec(summary)
  if (falsifiedMatch !== null && survivedMatch === null) {
    return 'FALSIFIED'
  }
  if (survivedMatch !== null && falsifiedMatch === null) {
    return 'SURVIVED'
  }
  if (falsifiedMatch !== null && survivedMatch !== null) {
    return falsifiedMatch.index <= survivedMatch.index ? 'FALSIFIED' : 'SURVIVED'
  }
  return COUNTEREVIDENCE_FALLBACK_REGEX.test(summary) ? 'FALSIFIED' : 'SURVIVED'
}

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
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly continuousMode?: boolean
  readonly clock?: Clock
  readonly callbacks: ProposalEvaluatorCallbacks
}

/**
 * Handles lead-first proposal routing and direct-to-Result finalization:
 * - Specialist child (`depth >= 1`) proposals while root lead `a0` is active are routed
 *   to `#findings` as branch deliverables to wake `a0` (never ending the run ahead of `a0`).
 * - Root lead `a0` proposals defer if active child tracks have not yet reported (unless `a0`
 *   explicitly notes the running tracks), and otherwise immediately accept, promote, and
 *   deliver the final answer straight to `[5] Result`.
 */
export class ProposalEvaluator {
  private readonly runId: string
  private readonly store: SprawlStore
  private readonly router: MessageRouter
  private readonly watchdog: SwarmWatchdog
  private readonly continuousMode: boolean
  private readonly clock: Clock | undefined
  private readonly callbacks: ProposalEvaluatorCallbacks

  private readonly evaluatedProposalIds = new Set<string>()
  private readonly activeEvaluations = new Set<Promise<void>>()

  constructor(options: ProposalEvaluatorOptions) {
    this.runId = options.runId
    this.store = options.store
    this.router = options.router
    this.watchdog = options.watchdog
    this.continuousMode = options.continuousMode === true
    this.clock = options.clock
    this.callbacks = options.callbacks
  }

  get inFlightCount(): number {
    return this.activeEvaluations.size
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
      .catch((error: unknown) => {
        if (this.callbacks.isRunActive()) {
          this.store.appendEvent({
            runId: this.runId,
            agentId: proposal.agentId,
            kind: 'proposal_evaluation_failed',
            payload: {
              proposalId: proposal.id,
              error: formatErrorMessage(error),
            },
          })
        }
      })
      .finally(() => {
        this.activeEvaluations.delete(evalPromise)
        this.callbacks.onRequestQuiescenceCheck()
      })
    this.activeEvaluations.add(evalPromise)
  }

  /**
   * Immediately accepts and finalizes a proposal (used both on live `a0` `propose_solution`
   * and when finalizing an already-accepted proposal on `sprawl resume`).
   */
  async acceptProposalDirectly(
    run: RunRecord,
    proposal: ProposalRecord,
    proposer: AgentRecord | null,
    stopReason?: string,
  ): Promise<void> {
    if (!this.callbacks.isRunActive()) {
      return
    }

    const resolvedStopReason =
      stopReason ?? `Lead orchestrator ${proposal.agentId} finalized solution (${proposal.id})`

    if (this.continuousMode) {
      // In continuous mode, defer mutating proposal decision / runs.winner_proposal_id and
      // emitting proposal_evaluated until promotion succeeds so promotion failures never leave
      // stale winner metadata or silently disappear.
      await this.callbacks.onImmediateWinner({
        proposalId: proposal.id,
        outcome: 'accepted',
        stopReason: resolvedStopReason,
      })
      return
    }

    this.postProposalSubmittedNotice(run, proposer, proposal)

    let acceptedProposal: ProposalRecord = proposal
    this.store.transaction(() => {
      acceptedProposal = this.store.recordProposalHumanDecision(proposal.id, 'accepted')
      this.store.setRunWinnerProposal(this.runId, proposal.id)
    })

    this.callbacks.emit({
      type: 'proposal_evaluated',
      runId: this.runId,
      timestamp: nowIso(this.clock),
      proposal: acceptedProposal,
      verdict: 'accepted',
    })

    await this.callbacks.onImmediateWinner({
      proposalId: acceptedProposal.id,
      outcome: 'accepted',
      stopReason: resolvedStopReason,
    })
  }

  private async evaluateProposal(proposal: ProposalRecord): Promise<void> {
    if (!this.callbacks.isRunActive()) {
      return
    }
    const run = this.store.getRun(this.runId)
    if (run === null) {
      return
    }

    const proposer = this.store.getAgent(proposal.agentId)
    const activeLead = this.resolveActiveLeadCoordinator(run)

    if (proposer !== null && activeLead !== null) {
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

    await this.acceptProposalDirectly(run, proposal, proposer)
  }

  private resolveActiveLeadCoordinator(run: RunRecord): AgentRecord | null {
    const lead = this.store.getAgent(LEAD_COORDINATOR_AGENT_ID)
    if (
      lead === null ||
      lead.runId !== run.id ||
      !isLeadCoordinatorAgent(lead) ||
      TERMINAL_AGENT_STATUSES.has(lead.status)
    ) {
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
    const falsificationVerdict =
      proposer.specialization === 'falsifier'
        ? extractFalsificationVerdict(proposal.summary)
        : undefined
    let postedMessage: MessageRecord | null = null

    if (findingsChannel !== null) {
      const existingFindings = this.store.listChannelMessages(run.id, findingsChannel.id)
      const alreadyPosted = existingFindings.some(
        (msg) =>
          msg.metadata?.['kind'] === 'child_proposal_deliverable' &&
          msg.metadata?.['proposalId'] === proposal.id,
      )
      if (!alreadyPosted) {
        const deliverableHeader =
          falsificationVerdict !== undefined
            ? `[Falsification Verdict: ${falsificationVerdict}] · ${proposer.id} · ${proposal.id}`
            : `[Branch Deliverable · ${proposer.id} · ${proposal.id}]`
        const deliverableParts = [
          deliverableHeader,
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
              ...(proposer.specialization !== null
                ? { specialization: proposer.specialization }
                : {}),
              ...(falsificationVerdict !== undefined ? { falsificationVerdict } : {}),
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
              ...(proposer.specialization !== null
                ? { specialization: proposer.specialization }
                : {}),
              ...(falsificationVerdict !== undefined ? { falsificationVerdict } : {}),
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
          ...(proposer.specialization !== null ? { specialization: proposer.specialization } : {}),
          ...(falsificationVerdict !== undefined ? { falsificationVerdict } : {}),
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
      ...(falsificationVerdict !== undefined ? { falsificationVerdict } : {}),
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

  private postProposalSubmittedNotice(
    run: RunRecord,
    proposer: AgentRecord | null,
    proposal: ProposalRecord,
  ): void {
    const channel = this.resolveProposalNoticeChannel(run, proposer)
    if (channel === null) {
      return
    }
    const existing = this.store.listChannelMessages(run.id, channel.id)
    const alreadyPosted = existing.some(
      (msg) =>
        msg.metadata?.['kind'] === 'proposal_submitted' &&
        msg.metadata?.['proposalId'] === proposal.id,
    )
    if (alreadyPosted) {
      return
    }
    const posted = this.store.postChannelMessage({
      runId: run.id,
      channelId: channel.id,
      senderAgentId: null,
      senderLabel:
        proposer !== null ? `${proposer.id} (${proposer.profileName})` : proposal.agentId,
      body: formatProposalSubmittedNotice(proposal),
      metadata: {
        kind: 'proposal_submitted',
        nonWake: true,
        proposalId: proposal.id,
        agentId: proposal.agentId,
      },
    })
    this.callbacks.emit({
      type: 'message_posted',
      runId: run.id,
      timestamp: nowIso(this.clock),
      message: posted,
      channelKind: channel.kind,
      channelName: channel.name,
    })
  }
}
