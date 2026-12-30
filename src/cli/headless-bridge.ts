import type {
  OrchestratorEvent,
  OrchestratorOutcome,
  OrchestratorRunResult,
  SwarmOrchestrator,
} from '@/orchestrator/index'
import {
  HeadlessRenderer,
  resolveHeadlessExitCode,
  type HeadlessExitCode,
  type HeadlessFormat,
  type HeadlessRendererOptions,
  type SignalTarget,
  type VerifyMode,
} from '@/tui/index'
import type { PromoteResult } from '@/workspace/index'

export interface HeadlessBridgeOptions extends Omit<HeadlessRendererOptions, 'onInterrupt'> {
  readonly renderer?: HeadlessRenderer
  readonly signalTarget?: SignalTarget
  readonly onInterrupt?: () => void | Promise<void>
}

export function formatPromotionTarget(promotion: PromoteResult | null): string | undefined {
  if (promotion === null) {
    return undefined
  }
  if (promotion.mode === 'repo') {
    if (promotion.strategy === 'branch' && promotion.branchName !== null) {
      return `branch ${promotion.branchName}`
    }
    if (promotion.strategy === 'patch' && promotion.patchApplied) {
      return `patch ${promotion.patchPath}`
    }
    return `result ${promotion.patchPath}`
  }
  if (promotion.mode === 'shared') {
    return `in-place (${promotion.outputDir})`
  }
  return `export ${promotion.outputDir}`
}

export function formatScoreDelta(
  score: number,
  previousBest: number | null,
  _direction: 'max' | 'min',
): string {
  if (previousBest === null) {
    return String(score)
  }
  if (previousBest !== 0) {
    const pct = ((score - previousBest) / Math.abs(previousBest)) * 100
    const sign = pct >= 0 ? '+' : ''
    return `${sign}${pct.toFixed(1)}%`
  }
  const diff = score - previousBest
  const sign = diff >= 0 ? '+' : ''
  return `${sign}${diff.toFixed(2)}`
}

export function resolveRunVerifyMode(run: {
  readonly verifyCmd: string | null
  readonly verifyMode: 'pass-fail' | 'numeric' | null
}): VerifyMode {
  if (run.verifyCmd === null) {
    return 'open-ended'
  }
  return run.verifyMode ?? 'pass-fail'
}

export function mapCliFormatToHeadlessFormat(format: 'json' | 'text' | undefined): HeadlessFormat {
  return format === 'text' ? 'text' : 'ndjson'
}

function isWinningOutcome(
  outcome: OrchestratorOutcome,
): outcome is 'solved' | 'accepted' | 'best_of_sprawl' {
  return outcome === 'solved' || outcome === 'accepted' || outcome === 'best_of_sprawl'
}

export class HeadlessOrchestratorBridge {
  readonly renderer: HeadlessRenderer
  private readonly signalTarget: SignalTarget | undefined
  private readonly onInterruptCallback: (() => void | Promise<void>) | undefined
  private runId = ''
  private interrupted = false
  private finalized = false
  private detachOrchestrator: (() => void) | null = null
  private detachSignal: (() => void) | null = null

  constructor(options: HeadlessBridgeOptions = {}) {
    this.signalTarget = options.signalTarget
    this.onInterruptCallback = options.onInterrupt
    this.renderer =
      options.renderer ??
      new HeadlessRenderer({
        ...(options.format !== undefined ? { format: options.format } : {}),
        ...(options.stdout !== undefined ? { stdout: options.stdout } : {}),
        ...(options.now !== undefined ? { now: options.now } : {}),
        onInterrupt: () => this.onInterruptCallback?.(),
      })
  }

  wasInterrupted(): boolean {
    return this.interrupted
  }

  attach(
    orchestrator: Pick<SwarmOrchestrator, 'onEvent' | 'cancel' | 'getRunId'>,
    signalTarget?: SignalTarget,
  ): () => void {
    this.detach()
    this.runId = orchestrator.getRunId() ?? this.runId
    this.detachOrchestrator = orchestrator.onEvent((event) => {
      this.handleEvent(event)
    })

    const target = signalTarget ?? this.signalTarget
    if (target !== undefined) {
      const listener = (): void => {
        if (this.interrupted) {
          return
        }
        this.interrupted = true
        const currentRunId = orchestrator.getRunId() ?? this.runId
        this.renderer.handleSigint(currentRunId)
        void orchestrator.cancel('Interrupted by SIGINT').catch(() => {})
      }
      target.on('SIGINT', listener)
      this.detachSignal = () => {
        target.off('SIGINT', listener)
      }
    }

    return () => {
      this.detach()
    }
  }

  detach(): void {
    this.detachOrchestrator?.()
    this.detachOrchestrator = null
    this.detachSignal?.()
    this.detachSignal = null
  }

  handleEvent(event: OrchestratorEvent): void {
    this.runId = event.runId

    switch (event.type) {
      case 'run_started':
        this.renderer.emit({
          event: 'run_started',
          timestamp: event.timestamp,
          runId: event.runId,
          mode: event.run.mode,
          workspaceMode: event.run.workspaceMode,
          prompt: event.run.prompt,
          branchFactor: event.run.branchFactor,
          maxDepth: event.run.maxDepth,
          maxAgents: event.run.maxAgents,
          maxConcurrent: event.run.maxConcurrent,
          verifyMode: resolveRunVerifyMode(event.run),
        })
        return

      case 'agent_spawned':
        this.renderer.emit({
          event: 'agent_spawned',
          timestamp: event.timestamp,
          runId: event.runId,
          agentId: event.agent.id,
          parentId: event.agent.parentId,
          depth: event.agent.depth,
          harness: event.agent.harness,
          profileName: event.agent.profileName,
          hypothesis: event.agent.hypothesis,
          angle: event.agent.angle,
        })
        return

      case 'message_posted':
        this.renderer.emit({
          event: 'message_posted',
          timestamp: event.timestamp,
          runId: event.runId,
          messageId: event.message.id,
          channelKind: event.channelKind,
          channelName: event.channelName,
          agentId: event.message.senderAgentId,
          senderLabel: event.message.senderLabel,
          body: event.message.body,
        })
        return

      case 'proposal_evaluated': {
        if (event.mode === 'critic') {
          const verdict = event.proposal.criticVerdict === 'approved' ? 'approved' : 'rejected'
          const feedback = event.proposal.criticFeedback ?? event.criticResult?.error ?? undefined
          this.renderer.emit({
            event: 'proposal_evaluated',
            timestamp: event.timestamp,
            runId: event.runId,
            proposalId: event.proposal.id,
            agentId: event.proposal.agentId,
            verdict,
            summary: event.proposal.summary,
            ...(feedback !== undefined ? { feedback } : {}),
          })
          return
        }

        const passed =
          event.objectiveResult?.passed ??
          (event.proposal.verifierExitCode !== null && event.proposal.verifierExitCode === 0)
        const feedback =
          event.objectiveResult?.proposerFeedback ??
          (!passed && event.proposal.verifierOutput ? event.proposal.verifierOutput : undefined)
        this.renderer.emit({
          event: 'proposal_evaluated',
          timestamp: event.timestamp,
          runId: event.runId,
          proposalId: event.proposal.id,
          agentId: event.proposal.agentId,
          verdict: passed ? 'pass' : 'fail',
          ...(event.proposal.verifierScore !== null ? { score: event.proposal.verifierScore } : {}),
          summary: event.proposal.summary,
          ...(feedback !== undefined ? { feedback } : {}),
        })
        return
      }

      case 'score_improved': {
        const deltaLabel = formatScoreDelta(event.score, event.previousBestScore, event.direction)
        this.renderer.emit({
          event: 'score_improved',
          timestamp: event.timestamp,
          runId: event.runId,
          proposalId: event.proposal.id,
          agentId: event.proposal.agentId,
          score: event.score,
          ...(event.previousBestScore !== null ? { previousBest: event.previousBestScore } : {}),
          deltaLabel,
          direction: event.direction,
        })
        return
      }

      default:
        return
    }
  }

  emitFinalResult(result: OrchestratorRunResult, timestamp?: string): HeadlessExitCode {
    if (this.interrupted) {
      this.finalized = true
      return 130
    }
    if (this.finalized) {
      return this.renderer.getExitCode()
    }
    this.finalized = true

    const ts = timestamp ?? new Date().toISOString()

    if (isWinningOutcome(result.outcome)) {
      const promotionTarget = formatPromotionTarget(result.promotion)
      const winnerScore = result.winnerProposal?.verifierScore ?? undefined
      this.renderer.emit({
        event: 'run_completed',
        timestamp: ts,
        runId: result.run.id,
        outcome: result.outcome,
        ...(result.winnerAgent !== null ? { winnerAgentId: result.winnerAgent.id } : {}),
        ...(result.winnerProposal !== null ? { winnerProposalId: result.winnerProposal.id } : {}),
        ...(winnerScore !== undefined ? { score: winnerScore } : {}),
        ...(promotionTarget !== undefined ? { promotionTarget } : {}),
        ...(result.reportPath !== null ? { reportPath: result.reportPath } : {}),
        durationMs: result.durationMs,
      })
      return resolveHeadlessExitCode(result.outcome)
    }

    const reason =
      result.outcome === 'caps_exhausted'
        ? 'caps_exhausted'
        : result.outcome === 'cancelled' && this.interrupted
          ? 'interrupted'
          : 'error'

    this.renderer.emit({
      event: 'run_failed',
      timestamp: ts,
      runId: result.run.id,
      reason,
      message: result.stopReason,
      durationMs: result.durationMs,
    })
    return resolveHeadlessExitCode(reason)
  }

  emitFatalError(runId: string, error: unknown, timestamp?: string): HeadlessExitCode {
    if (this.interrupted) {
      this.finalized = true
      return 130
    }
    if (this.finalized) {
      return this.renderer.getExitCode()
    }
    this.finalized = true
    const message = error instanceof Error ? error.message : String(error)
    this.renderer.emit({
      event: 'run_failed',
      timestamp: timestamp ?? new Date().toISOString(),
      runId: runId || this.runId,
      reason: 'error',
      message,
    })
    return 1
  }
}
