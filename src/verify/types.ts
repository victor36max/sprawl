import type { CliDriver, HarnessKind, HarnessProfile } from '@/adapters/driver'
import type {
  AgentRecord,
  CriticVerdict,
  ProposalRecord,
  RunRecord,
  SprawlStore,
  VerifyDirection,
  VerifyMode,
} from '@/store/index'

export const DEFAULT_VERIFIER_TIMEOUT_MS = 120_000
export const DEFAULT_VERIFIER_STOP_GRACE_MS = 1_000
export const DEFAULT_VERIFIER_MAX_OUTPUT_CHARS = 8_000
export const DEFAULT_VERIFIER_MAX_CAPTURE_BYTES = 1_048_576
export const DEFAULT_PROPOSER_FEEDBACK_CHARS = 4_000

export const DEFAULT_CRITIC_TIMEOUT_MS = 180_000
export const DEFAULT_CRITIC_STOP_GRACE_MS = 1_500
export const DEFAULT_CRITIC_FORMAT_RETRIES = 1
export const DEFAULT_CRITIC_DIFF_MAX_CHARS = 24_000
export const DEFAULT_CRITIC_ARTIFACT_MAX_CHARS = 8_000
export const DEFAULT_CRITIC_DEAD_ENDS_LIMIT = 50

export class VerifyError extends Error {
  readonly code: string

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'VerifyError'
    this.code = code
  }
}

export class VerifyConfigError extends VerifyError {
  constructor(message: string, options?: ErrorOptions) {
    super('VERIFY_CONFIG_ERROR', message, options)
    this.name = 'VerifyConfigError'
  }
}

export class CriticProfileError extends VerifyError {
  constructor(message: string, options?: ErrorOptions) {
    super('CRITIC_PROFILE_ERROR', message, options)
    this.name = 'CriticProfileError'
  }
}

export interface ParsedNumericScore {
  readonly score: number
  readonly metrics: Readonly<Record<string, unknown>> | null
  readonly rawLine: string
}

export type NumericScoreParseResult =
  | { readonly ok: true; readonly value: ParsedNumericScore }
  | { readonly ok: false; readonly error: string; readonly rawLine: string | null }

export interface LeaderboardEntry {
  readonly rank: number
  readonly proposalId: string
  readonly agentId: string
  readonly score: number
  readonly summary: string
  readonly isWinner: boolean
  readonly createdAt: string
}

export interface VerifierCommandResult {
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly timedOut: boolean
  readonly aborted: boolean
  readonly stdout: string
  readonly stderr: string
  readonly combinedOutput: string
  readonly truncatedOutput: string
  readonly durationMs: number
  readonly spawnError?: string
}

export type ObjectiveVerifyOutcome =
  | 'passed'
  | 'failed'
  | 'scored'
  | 'target_reached'
  | 'invalid_output'
  | 'timed_out'
  | 'aborted'

export interface ObjectiveVerificationResult {
  readonly mode: VerifyMode
  readonly outcome: ObjectiveVerifyOutcome
  readonly passed: boolean
  readonly proposal: ProposalRecord
  readonly commandResult: VerifierCommandResult
  readonly score: number | null
  readonly metrics: Readonly<Record<string, unknown>> | null
  readonly parseError: string | null
  readonly direction: VerifyDirection | null
  readonly isNewBest: boolean
  readonly previousBestScore: number | null
  readonly bestProposal: ProposalRecord | null
  readonly leaderboard: readonly LeaderboardEntry[]
  readonly targetScore: number | null
  readonly targetScoreReached: boolean
  readonly shouldCancelOthers: boolean
  readonly wakeProposer: boolean
  readonly proposerFeedback: string | null
  readonly globalAnnouncementMessageId: number | null
}

export interface RunObjectiveVerifierOptions {
  readonly store: SprawlStore
  readonly runId: string
  readonly proposalId: string
  readonly verifyCmd?: string
  readonly verifyMode?: VerifyMode
  readonly verifyDirection?: VerifyDirection
  readonly targetScore?: number | null
  readonly workspacePath?: string
  readonly timeoutMs?: number
  readonly stopGraceMs?: number
  readonly maxOutputChars?: number
  readonly maxCaptureBytes?: number
  readonly proposerFeedbackMaxChars?: number
  readonly env?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
  readonly onInstantWin?: (result: ObjectiveVerificationResult) => Promise<void> | void
  readonly onNewBest?: (result: ObjectiveVerificationResult) => Promise<void> | void
  readonly onFailure?: (result: ObjectiveVerificationResult) => Promise<void> | void
}

export type CriticProfileSelectionReason =
  | 'explicit_critic_profile'
  | 'different_harness'
  | 'different_model'
  | 'different_profile'
  | 'fallback_same_profile'

export interface CriticProfileSelection {
  readonly profile: HarnessProfile
  readonly diversified: boolean
  readonly reason: CriticProfileSelectionReason
}

export interface SelectCriticProfileOptions {
  readonly pool: readonly HarnessProfile[]
  readonly proposingAgent: Pick<AgentRecord, 'profileName' | 'harness' | 'model'>
  readonly criticProfile?: string | HarnessProfile
  readonly profilesByName?: Readonly<Record<string, HarnessProfile>>
  readonly availableHarnesses?: ReadonlySet<HarnessKind> | ReadonlyMap<HarnessKind, CliDriver>
  readonly attemptIndex?: number
  readonly deprioritizedProfiles?: ReadonlySet<string>
}

export interface CriticFailoverAttempt {
  readonly failedCriticAgentId: string
  readonly failedProfile: HarnessProfile
  readonly nextProfile: HarnessProfile
  readonly reason: string
  readonly durationMs: number
}

export interface ParsedCriticVerdict {
  readonly verdict: 'approved' | 'rejected'
  readonly critique: string
  readonly issues: readonly string[]
  readonly strengths: readonly string[]
  readonly confidence: number | null
}

export type CriticVerdictParseResult =
  | { readonly ok: true; readonly value: ParsedCriticVerdict }
  | { readonly ok: false; readonly error: string }

export type CriticVerdictOutcome = 'approved' | 'rejected' | 'error' | 'timed_out' | 'cancelled'

export interface WorkspaceArtifactEvidence {
  readonly path: string
  readonly exists: boolean
  readonly preview: string | null
  readonly note?: string
}

export interface WorkspaceEvidence {
  readonly diff: string | null
  readonly statusSummary: string | null
  readonly artifacts: readonly WorkspaceArtifactEvidence[]
  readonly untrackedFiles?: readonly WorkspaceArtifactEvidence[]
}

export interface CriticEvaluationResult {
  readonly outcome: CriticVerdictOutcome
  readonly verdict: CriticVerdict
  readonly proposal: ProposalRecord
  readonly criticAgent: AgentRecord
  readonly selectedProfile: HarnessProfile
  readonly diversified: boolean
  readonly selectionReason: CriticProfileSelectionReason
  readonly parsedVerdict: ParsedCriticVerdict | null
  readonly feedback: string | null
  readonly rawResponse: string
  readonly advanceToHumanGate: boolean
  readonly wakeProposer: boolean
  readonly proposerFeedback: string | null
  readonly error: string | null
  readonly durationMs: number
  readonly failoverAttempts?: readonly CriticFailoverAttempt[]
}

export interface CriticFollowUpContext {
  readonly message: string
  readonly previousStatus?: RunRecord['status'] | null
  readonly previousWinnerProposalId?: string | null
  readonly previousWinnerSummary?: string | null
}

export interface RunAdversarialCriticOptions {
  readonly store: SprawlStore
  readonly runId: string
  readonly proposalId: string
  readonly drivers: ReadonlyMap<HarnessKind, CliDriver>
  readonly pool: readonly HarnessProfile[]
  readonly criticProfile?: string | HarnessProfile
  readonly profilesByName?: Readonly<Record<string, HarnessProfile>>
  readonly deprioritizedProfiles?: ReadonlySet<string>
  readonly workspacePath?: string
  readonly sharedDir?: string
  readonly runDir?: string
  readonly ephemeralDir?: string
  readonly mcpEndpointUrl?: string
  readonly env?: Readonly<Record<string, string>>
  readonly sandbox?: boolean
  readonly diff?: string | null
  readonly deadEnds?: readonly string[]
  readonly followUp?: CriticFollowUpContext | null
  readonly timeoutMs?: number
  readonly stopGraceMs?: number
  readonly maxFormatRetries?: number
  readonly attemptIndex?: number
  readonly signal?: AbortSignal
  readonly onProfileFailure?: (profile: HarnessProfile, reason: string) => void
  readonly onProfileSuccess?: (profile: HarnessProfile) => void
  readonly onApproved?: (result: CriticEvaluationResult) => Promise<void> | void
  readonly onRejected?: (result: CriticEvaluationResult) => Promise<void> | void
}

export function truncateText(
  text: string,
  maxChars: number,
  strategy: 'tail' | 'head-tail' = 'head-tail',
): string {
  if (maxChars <= 0) {
    return ''
  }
  if (text.length <= maxChars) {
    return text
  }

  const marker = '\n...[truncated]...\n'
  if (maxChars <= marker.length + 4) {
    return text.slice(text.length - maxChars)
  }

  if (strategy === 'tail') {
    const tailLen = maxChars - marker.length
    return `${marker.trimStart()}${text.slice(text.length - tailLen)}`
  }

  const available = maxChars - marker.length
  const headLen = Math.floor(available * 0.4)
  const tailLen = available - headLen
  return `${text.slice(0, headLen)}${marker}${text.slice(text.length - tailLen)}`
}
