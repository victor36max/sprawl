import { formatErrorMessage } from '@/adapters/driver'
import { resolveChatChannelForAgent } from '@/orchestrator/conversation'
import { finalizeRunResult, flushSqliteWal } from '@/orchestrator/finalizer'
import type { MessageRouter } from '@/orchestrator/router'
import type { LeadWaitingHumanReason, OrchestratorEvent } from '@/orchestrator/types'
import { dismissOpenUserQuestions } from '@/orchestrator/user-question'
import type { SwarmWatchdog } from '@/orchestrator/watchdog'
import {
  collectComposedSourceBranches,
  isLeadCoordinatorAgent,
  nowIso,
  resolveProposalPromotionAgentId,
  type AgentRecord,
  type Clock,
  type ProposalRecord,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import type { WorkspaceManager } from '@/workspace/manager'
import { WorkspaceError, type PromoteResult, type RepoPromotionStrategy } from '@/workspace/types'

export function describePromotionTarget(promotion: PromoteResult | null): string | undefined {
  if (promotion === null) {
    return undefined
  }
  if (promotion.mode === 'repo') {
    if (promotion.strategy === 'branch' && promotion.branchName !== null) {
      return `branch ${promotion.branchName}`
    }
    if (promotion.strategy === 'patch') {
      return `patch ${promotion.patchPath}`
    }
    return `result ${promotion.patchPath}`
  }
  if (promotion.mode === 'shared') {
    return `in-place (${promotion.outputDir})`
  }
  return `export ${promotion.outputDir}`
}

export type PublishDeliverableCheckpointResult =
  | {
      readonly ok: true
      readonly promotion: PromoteResult | null
      readonly reportPath: string
    }
  | {
      readonly ok: false
      readonly error: string
      readonly errorCode?: string
    }

/**
 * Promotes a winning `a0` `propose_solution` deliverable in continuous interactive mode,
 * posts a structured Deliverable message into `#root`, emits `deliverable_ready`, and
 * transitions `a0` to awaiting-human WITHOUT tearing down the live session.
 *
 * Promotion runs BEFORE mutating `runs.winner_proposal_id` or accepting the proposal; if
 * promotion fails (e.g. `PATCH_CONFLICT` or `ARTIFACT_NOT_FOUND`), the previous winner stays
 * intact, a clear error is posted to `#root` + emitted as `deliverable_failed`, and `a0`
 * is notified so it can recover or explain the failure.
 */
export async function publishDeliverableCheckpoint(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly run: RunRecord
  readonly proposal: ProposalRecord
  readonly agent: AgentRecord
  readonly checkpointNumber: number
  readonly promotionStrategy: RepoPromotionStrategy
  readonly outputDir?: string
  readonly overwritePromotion: boolean
  readonly startedAtMs: number
  readonly nowMs: () => number
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly scheduleWake: (agentId: string, reason: string, priority: number) => void
  readonly setLeadWaitingHuman: (reason: LeadWaitingHumanReason) => void
}): Promise<PublishDeliverableCheckpointResult> {
  const {
    runId,
    store,
    workspaceManager,
    router,
    watchdog,
    run,
    proposal,
    agent,
    checkpointNumber,
    promotionStrategy,
    outputDir,
    overwritePromotion,
    startedAtMs,
    nowMs,
    clock,
    emit,
    scheduleWake,
    setLeadWaitingHuman,
  } = params

  const completedAt = nowIso(clock)
  const durationMs = Math.max(0, nowMs() - startedAtMs)

  let finalized: { readonly promotion: PromoteResult | null; readonly reportPath: string }
  try {
    finalized = await finalizeRunResult({
      store,
      workspaceManager,
      run: store.getRun(runId) ?? run,
      winnerProposal: proposal,
      winnerAgent: agent,
      completedAt,
      durationMs,
      promotionStrategy,
      ...(outputDir !== undefined ? { outputDir } : {}),
      ...(overwritePromotion ? { overwritePromotion: true } : {}),
    })
  } catch (error) {
    const errorMessage = formatErrorMessage(error)
    const errorCode = error instanceof WorkspaceError ? error.code : undefined
    const failedAt = nowIso(clock)
    watchdog.ignoreProposals([proposal.id])

    const channel = resolveChatChannelForAgent(store, runId, agent)
    if (channel !== null) {
      const posted = store.postChannelMessage({
        runId,
        channelId: channel.id,
        senderAgentId: null,
        senderLabel: 'system',
        body: `Deliverable promotion failed for proposal ${proposal.id}${errorCode !== undefined ? ` (${errorCode})` : ''}: ${errorMessage}`,
        metadata: {
          kind: 'deliverable_failed',
          nonWake: true,
          proposalId: proposal.id,
          agentId: agent.id,
          error: errorMessage,
          ...(errorCode !== undefined ? { errorCode } : {}),
        },
      })
      store.advanceMessageReadWatermark(agent.id, channel.id, posted.id)
      emit({
        type: 'message_posted',
        runId,
        timestamp: failedAt,
        message: posted,
        channelKind: channel.kind,
        channelName: channel.name,
      })
    }

    store.appendEvent({
      runId,
      agentId: agent.id,
      kind: 'deliverable_failed',
      payload: {
        proposalId: proposal.id,
        agentId: agent.id,
        error: errorMessage,
        ...(errorCode !== undefined ? { errorCode } : {}),
      },
    })

    emit({
      type: 'deliverable_failed',
      runId,
      timestamp: failedAt,
      proposal,
      agent,
      error: errorMessage,
      ...(errorCode !== undefined ? { errorCode } : {}),
    })

    router.enqueueDirectPrompt(
      agent.id,
      [
        `[Deliverable Promotion Failed — Proposal ${proposal.id}]`,
        `Error${errorCode !== undefined ? ` (${errorCode})` : ''}: ${errorMessage}`,
        'The deliverable was NOT promoted and previous winner metadata was preserved. Fix the workspace/artifact issue and call `propose_solution` again, or explain the blocker to the user.',
      ].join('\n'),
      { reason: 'deliverable_promotion_failed', priority: 20 },
    )
    const freshAgent = store.getAgent(agent.id)
    if (freshAgent !== null && freshAgent.status === 'sleeping' && !router.isInTurn(agent.id)) {
      scheduleWake(agent.id, 'deliverable_promotion_failed', 20)
    }

    return {
      ok: false,
      error: errorMessage,
      ...(errorCode !== undefined ? { errorCode } : {}),
    }
  }

  let acceptedProposal: ProposalRecord = proposal
  store.transaction(() => {
    acceptedProposal = store.recordProposalHumanDecision(proposal.id, 'accepted')
    store.setRunWinnerProposal(runId, proposal.id)
  })

  emit({
    type: 'proposal_evaluated',
    runId,
    timestamp: completedAt,
    proposal: acceptedProposal,
    verdict: 'accepted',
  })

  const promotionTarget = describePromotionTarget(finalized.promotion)
  const channel = resolveChatChannelForAgent(store, runId, agent)
  if (channel !== null) {
    const bodyParts = [acceptedProposal.summary.trim()]
    if (acceptedProposal.sourceAgentId !== null) {
      bodyParts.push('', `Promoted from: ${acceptedProposal.sourceAgentId}`)
    }
    if (promotionTarget !== undefined) {
      bodyParts.push(
        ...(acceptedProposal.sourceAgentId === null ? [''] : []),
        `Promoted: ${promotionTarget}`,
      )
    }
    bodyParts.push(`Report: ${finalized.reportPath}`)
    if (acceptedProposal.artifacts.length > 0) {
      bodyParts.push(`Artifacts: ${acceptedProposal.artifacts.join(', ')}`)
    }

    const posted = store.postChannelMessage({
      runId,
      channelId: channel.id,
      senderAgentId: agent.id,
      senderLabel: `${agent.id} (${agent.profileName})`,
      body: bodyParts.join('\n'),
      metadata: {
        kind: 'deliverable_ready',
        nonWake: true,
        proposalId: acceptedProposal.id,
        agentId: agent.id,
        ...(acceptedProposal.sourceAgentId !== null
          ? { sourceAgentId: acceptedProposal.sourceAgentId }
          : {}),
        checkpointNumber,
        reportPath: finalized.reportPath,
        ...(promotionTarget !== undefined ? { promotionTarget } : {}),
        ...(acceptedProposal.artifacts.length > 0 ? { artifacts: acceptedProposal.artifacts } : {}),
      },
      markReadForSender: true,
    })

    emit({
      type: 'message_posted',
      runId,
      timestamp: completedAt,
      message: posted,
      channelKind: channel.kind,
      channelName: channel.name,
    })
  }

  const composedFrom = collectComposedSourceBranches(
    store,
    runId,
    resolveProposalPromotionAgentId(acceptedProposal),
  )

  store.appendEvent({
    runId,
    agentId: agent.id,
    kind: 'deliverable_ready',
    payload: {
      proposalId: acceptedProposal.id,
      agentId: agent.id,
      ...(acceptedProposal.sourceAgentId !== null
        ? { sourceAgentId: acceptedProposal.sourceAgentId }
        : {}),
      checkpointNumber,
      reportPath: finalized.reportPath,
      ...(composedFrom.length > 0 ? { composedFrom } : {}),
      ...(promotionTarget !== undefined ? { promotionTarget } : {}),
      ...(finalized.promotion?.mode === 'repo'
        ? {
            branchName: finalized.promotion.branchName,
            patchPath: finalized.promotion.patchPath,
            diffStats: {
              filesChanged: finalized.promotion.diffStats.filesChanged,
              insertions: finalized.promotion.diffStats.insertions,
              deletions: finalized.promotion.diffStats.deletions,
              files: finalized.promotion.diffStats.changedFiles,
            },
          }
        : {}),
    },
  })

  watchdog.ignoreProposals([acceptedProposal.id])
  dismissOpenUserQuestions({
    runId,
    store,
    reason: 'superseded_by_deliverable',
    watchdog,
    ...(clock !== undefined ? { clock } : {}),
    emit,
  })
  flushSqliteWal(store)

  emit({
    type: 'deliverable_ready',
    runId,
    timestamp: completedAt,
    proposal: acceptedProposal,
    agent,
    promotion: finalized.promotion,
    reportPath: finalized.reportPath,
    checkpointNumber,
  })

  if (isLeadCoordinatorAgent(agent)) {
    setLeadWaitingHuman('deliverable_ready')
  }

  return {
    ok: true,
    promotion: finalized.promotion,
    reportPath: finalized.reportPath,
  }
}
