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

export function mapCliFormatToHeadlessFormat(format: 'json' | 'text' | undefined): HeadlessFormat {
  return format === 'text' ? 'text' : 'ndjson'
}

function isWinningOutcome(outcome: OrchestratorOutcome): outcome is 'solved' | 'accepted' {
  return outcome === 'solved' || outcome === 'accepted'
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
          ...(event.crossVendor !== undefined ? { crossVendor: event.crossVendor } : {}),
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
        this.renderer.emit({
          event: 'proposal_evaluated',
          timestamp: event.timestamp,
          runId: event.runId,
          proposalId: event.proposal.id,
          agentId: event.proposal.agentId,
          ...(event.proposal.sourceAgentId !== null
            ? { sourceAgentId: event.proposal.sourceAgentId }
            : {}),
          verdict: event.verdict,
          summary: event.proposal.summary,
        })
        return
      }

      case 'user_question_requested': {
        this.renderer.emit({
          event: 'user_question_requested',
          timestamp: event.timestamp,
          runId: event.runId,
          questionId: event.question.id,
          agentId: event.question.agentId,
          question: event.question.question,
          ...(event.question.context !== null ? { context: event.question.context } : {}),
          ...(event.question.options !== null ? { options: event.question.options } : {}),
          autoProceeded: event.autoProceeded,
          ...(event.question.answer !== null ? { assumption: event.question.answer } : {}),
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
      this.renderer.emit({
        event: 'run_completed',
        timestamp: ts,
        runId: result.run.id,
        outcome: result.outcome,
        ...(result.winnerAgent !== null ? { winnerAgentId: result.winnerAgent.id } : {}),
        ...(result.winnerProposal !== null && result.winnerProposal.sourceAgentId !== null
          ? { sourceAgentId: result.winnerProposal.sourceAgentId }
          : {}),
        ...(result.winnerProposal !== null ? { winnerProposalId: result.winnerProposal.id } : {}),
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
