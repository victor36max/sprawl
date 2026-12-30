import type { RunMode, VerifyMode } from './types'

export type HeadlessFormat = 'ndjson' | 'text'

export type HeadlessExitCode = 0 | 1 | 130

export type HeadlessOutcome =
  | 'solved'
  | 'accepted'
  | 'best_of_sprawl'
  | 'error'
  | 'unsolved'
  | 'caps_exhausted'
  | 'interrupted'

export interface HeadlessEventBase {
  readonly timestamp: string
  readonly runId: string
}

export interface RunStartedEvent extends HeadlessEventBase {
  readonly event: 'run_started'
  readonly mode: RunMode
  readonly workspaceMode?: 'worktree' | 'shared' | 'sandbox'
  readonly prompt: string
  readonly branchFactor: number
  readonly maxDepth: number
  readonly maxAgents: number
  readonly maxConcurrent: number
  readonly verifyMode: VerifyMode
}

export interface AgentSpawnedEvent extends HeadlessEventBase {
  readonly event: 'agent_spawned'
  readonly agentId: string
  readonly parentId: string | null
  readonly depth: number
  readonly harness: string
  readonly profileName?: string
  readonly hypothesis: string
  readonly angle?: string
}

export interface MessagePostedEvent extends HeadlessEventBase {
  readonly event: 'message_posted'
  readonly messageId: number
  readonly channelKind: 'scoped' | 'findings' | 'dead_ends' | 'global'
  readonly channelName: string
  readonly agentId?: string | null
  readonly senderLabel: string
  readonly body: string
}

export interface ProposalEvaluatedEvent extends HeadlessEventBase {
  readonly event: 'proposal_evaluated'
  readonly proposalId: string
  readonly agentId: string
  readonly verdict: 'pass' | 'fail' | 'approved' | 'rejected'
  readonly score?: number
  readonly summary: string
  readonly feedback?: string
}

export interface ScoreImprovedEvent extends HeadlessEventBase {
  readonly event: 'score_improved'
  readonly proposalId: string
  readonly agentId: string
  readonly score: number
  readonly previousBest?: number
  readonly deltaLabel?: string
  readonly direction: 'max' | 'min'
}

export interface RunCompletedEvent extends HeadlessEventBase {
  readonly event: 'run_completed'
  readonly outcome: 'solved' | 'accepted' | 'best_of_sprawl'
  readonly winnerAgentId?: string
  readonly winnerProposalId?: string
  readonly score?: number
  readonly promotionTarget?: string
  readonly reportPath?: string
  readonly durationMs?: number
}

export interface RunFailedEvent extends HeadlessEventBase {
  readonly event: 'run_failed'
  readonly reason: 'error' | 'caps_exhausted' | 'interrupted'
  readonly message: string
  readonly durationMs?: number
}

export type HeadlessEvent =
  | RunStartedEvent
  | AgentSpawnedEvent
  | MessagePostedEvent
  | ProposalEvaluatedEvent
  | ScoreImprovedEvent
  | RunCompletedEvent
  | RunFailedEvent

export function resolveHeadlessExitCode(outcome: HeadlessOutcome): HeadlessExitCode {
  switch (outcome) {
    case 'solved':
    case 'accepted':
    case 'best_of_sprawl':
      return 0
    case 'interrupted':
      return 130
    case 'error':
    case 'unsolved':
    case 'caps_exhausted':
    default:
      return 1
  }
}

function sanitizeSingleLine(input: string): string {
  return input.replace(/[\r\n\t]+/g, ' ').trim()
}

export function formatHeadlessEvent(
  event: HeadlessEvent,
  format: HeadlessFormat = 'ndjson',
): string {
  if (format === 'ndjson') {
    return `${JSON.stringify(event)}\n`
  }

  const ts = event.timestamp
  switch (event.event) {
    case 'run_started':
      return `[${ts}] RUN_STARTED run=${event.runId} mode=${event.mode} verify=${event.verifyMode} n=${String(event.branchFactor)} depth=${String(event.maxDepth)} max_agents=${String(event.maxAgents)} max_concurrent=${String(event.maxConcurrent)} prompt="${sanitizeSingleLine(event.prompt)}"\n`
    case 'agent_spawned': {
      const parent = event.parentId ?? 'root'
      return `[${ts}] AGENT_SPAWNED run=${event.runId} agent=${event.agentId} parent=${parent} depth=${String(event.depth)} harness=${event.harness} hypothesis="${sanitizeSingleLine(event.hypothesis)}"\n`
    }
    case 'message_posted':
      return `[${ts}] MESSAGE_POSTED run=${event.runId} channel=${event.channelName} sender=${event.senderLabel} body="${sanitizeSingleLine(event.body)}"\n`
    case 'proposal_evaluated': {
      const scorePart = event.score !== undefined ? ` score=${String(event.score)}` : ''
      const feedbackPart = event.feedback ? ` feedback="${sanitizeSingleLine(event.feedback)}"` : ''
      return `[${ts}] PROPOSAL_EVALUATED run=${event.runId} proposal=${event.proposalId} agent=${event.agentId} verdict=${event.verdict}${scorePart} summary="${sanitizeSingleLine(event.summary)}"${feedbackPart}\n`
    }
    case 'score_improved': {
      const prevPart = event.previousBest !== undefined ? ` prev=${String(event.previousBest)}` : ''
      const deltaPart = event.deltaLabel ? ` delta=${event.deltaLabel}` : ''
      return `[${ts}] SCORE_IMPROVED run=${event.runId} proposal=${event.proposalId} agent=${event.agentId} score=${String(event.score)}${prevPart}${deltaPart} dir=${event.direction}\n`
    }
    case 'run_completed': {
      const winnerPart = event.winnerAgentId ? ` winner=${event.winnerAgentId}` : ''
      const scorePart = event.score !== undefined ? ` score=${String(event.score)}` : ''
      const promoPart = event.promotionTarget
        ? ` promoted="${sanitizeSingleLine(event.promotionTarget)}"`
        : ''
      const reportPart = event.reportPath ? ` report="${sanitizeSingleLine(event.reportPath)}"` : ''
      return `[${ts}] RUN_COMPLETED run=${event.runId} outcome=${event.outcome}${winnerPart}${scorePart}${promoPart}${reportPart}\n`
    }
    case 'run_failed':
    default:
      return `[${ts}] RUN_FAILED run=${event.runId} reason=${event.reason} message="${sanitizeSingleLine(event.message)}"\n`
  }
}

export interface HeadlessRendererOptions {
  readonly format?: HeadlessFormat
  readonly stdout?: Pick<NodeJS.WriteStream, 'write'>
  readonly now?: () => string
  readonly onInterrupt?: () => void | Promise<void>
}

export interface SignalTarget {
  on(event: 'SIGINT', listener: () => void): unknown
  off(event: 'SIGINT', listener: () => void): unknown
}

export class HeadlessRenderer {
  private readonly format: HeadlessFormat
  private readonly stdout: Pick<NodeJS.WriteStream, 'write'>
  private readonly now: () => string
  private readonly onInterrupt: (() => void | Promise<void>) | undefined
  private readonly emitted: HeadlessEvent[] = []
  private lastRunId = ''
  private exitCode: HeadlessExitCode = 1

  constructor(options: HeadlessRendererOptions = {}) {
    this.format = options.format ?? 'ndjson'
    this.stdout = options.stdout ?? process.stdout
    this.now = options.now ?? (() => new Date().toISOString())
    this.onInterrupt = options.onInterrupt
  }

  emit(event: HeadlessEvent): void {
    this.lastRunId = event.runId
    this.emitted.push(event)

    if (event.event === 'run_completed') {
      this.exitCode = resolveHeadlessExitCode(event.outcome)
    } else if (event.event === 'run_failed') {
      this.exitCode = resolveHeadlessExitCode(event.reason)
    }

    const line = formatHeadlessEvent(event, this.format)
    this.stdout.write(line)
  }

  getExitCode(): HeadlessExitCode {
    return this.exitCode
  }

  getEmittedEvents(): readonly HeadlessEvent[] {
    return this.emitted
  }

  handleSigint(runId?: string): HeadlessExitCode {
    const resolvedRunId = runId ?? this.lastRunId
    this.emit({
      event: 'run_failed',
      timestamp: this.now(),
      runId: resolvedRunId,
      reason: 'interrupted',
      message: 'Interrupted by SIGINT',
    })
    const result = this.onInterrupt?.()
    if (result && typeof result.catch === 'function') {
      void result.catch(() => {
        // Interrupt cleanup error handled by caller.
      })
    }
    return this.exitCode
  }

  attachSigintHandler(target: SignalTarget = process, runId?: string): () => void {
    const listener = (): void => {
      this.handleSigint(runId)
    }
    target.on('SIGINT', listener)
    return () => {
      target.off('SIGINT', listener)
    }
  }
}
