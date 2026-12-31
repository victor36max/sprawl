import { runAdversarialCritic } from '@/verify/critic'
import { runObjectiveVerifier } from '@/verify/objective'
import {
  VerifyConfigError,
  type CriticEvaluationResult,
  type ObjectiveVerificationResult,
  type RunAdversarialCriticOptions,
  type RunObjectiveVerifierOptions,
} from '@/verify/types'

export {
  CriticProfileError,
  DEFAULT_CRITIC_ARTIFACT_MAX_CHARS,
  DEFAULT_CRITIC_DEAD_ENDS_LIMIT,
  DEFAULT_CRITIC_DIFF_MAX_CHARS,
  DEFAULT_CRITIC_FORMAT_RETRIES,
  DEFAULT_CRITIC_STOP_GRACE_MS,
  DEFAULT_CRITIC_TIMEOUT_MS,
  DEFAULT_PROPOSER_FEEDBACK_CHARS,
  DEFAULT_VERIFIER_MAX_CAPTURE_BYTES,
  DEFAULT_VERIFIER_MAX_OUTPUT_CHARS,
  DEFAULT_VERIFIER_STOP_GRACE_MS,
  DEFAULT_VERIFIER_TIMEOUT_MS,
  truncateText,
  VerifyConfigError,
  VerifyError,
  type CriticEvaluationResult,
  type CriticFailoverAttempt,
  type CriticFollowUpContext,
  type CriticProfileSelection,
  type CriticProfileSelectionReason,
  type CriticVerdictOutcome,
  type CriticVerdictParseResult,
  type LeaderboardEntry,
  type NumericScoreParseResult,
  type ObjectiveVerificationResult,
  type ObjectiveVerifyOutcome,
  type ParsedCriticVerdict,
  type ParsedNumericScore,
  type RunAdversarialCriticOptions,
  type RunObjectiveVerifierOptions,
  type SelectCriticProfileOptions,
  type VerifierCommandResult,
  type WorkspaceArtifactEvidence,
  type WorkspaceEvidence,
} from '@/verify/types'

export {
  buildNumericLeaderboard,
  extractLastNonEmptyLine,
  isBetterScore,
  meetsTargetScore,
  parseNumericVerifierOutput,
} from '@/verify/numeric-score'

export {
  executeVerifierCommand,
  runObjectiveVerifier,
  type ExecuteVerifierCommandOptions,
} from '@/verify/objective'

export { selectCriticProfile, selectCriticProfileCandidates } from '@/verify/critic-profile'

export {
  buildCriticFormatRepairPrompt,
  buildCriticSystemPrompt,
  buildCriticUserPrompt,
  collectDeadEndMessages,
  collectWorkspaceEvidence,
  formatCriticFeedback,
  formatProposerCritiqueWakeMessage,
  parseCriticVerdict,
  resolveActiveFollowUpContext,
  type BuildCriticSystemPromptOptions,
  type CollectWorkspaceEvidenceOptions,
  type CriticPromptContext,
} from '@/verify/critic-prompt'

export { runAdversarialCritic } from '@/verify/critic'

export type EvaluateProposalResult =
  | { readonly kind: 'objective'; readonly result: ObjectiveVerificationResult }
  | { readonly kind: 'critic'; readonly result: CriticEvaluationResult }

export interface EvaluateProposalOptions {
  readonly objective?: Omit<RunObjectiveVerifierOptions, 'store' | 'runId' | 'proposalId'>
  readonly critic?: Omit<RunAdversarialCriticOptions, 'store' | 'runId' | 'proposalId'>
  readonly store: RunObjectiveVerifierOptions['store']
  readonly runId: string
  readonly proposalId: string
}

/**
 * Evaluates a proposal using Objective Mode when the run has `verifyCmd` (or an explicit
 * `objective.verifyCmd` override) and Open-Ended Adversarial Critic Mode otherwise.
 */
export async function evaluateProposal(
  options: EvaluateProposalOptions,
): Promise<EvaluateProposalResult> {
  const run = options.store.getRun(options.runId)
  if (!run) {
    throw new VerifyConfigError(`Run "${options.runId}" not found`)
  }

  const verifyCmd = (options.objective?.verifyCmd ?? run.verifyCmd ?? '').trim()
  if (verifyCmd.length > 0) {
    const result = await runObjectiveVerifier({
      ...options.objective,
      store: options.store,
      runId: options.runId,
      proposalId: options.proposalId,
      verifyCmd,
    })
    return { kind: 'objective', result }
  }

  if (options.critic === undefined) {
    throw new VerifyConfigError(
      `Run "${options.runId}" is in open-ended mode (no verifyCmd); critic options (drivers and pool) are required`,
    )
  }

  const result = await runAdversarialCritic({
    ...options.critic,
    store: options.store,
    runId: options.runId,
    proposalId: options.proposalId,
  })
  return { kind: 'critic', result }
}
