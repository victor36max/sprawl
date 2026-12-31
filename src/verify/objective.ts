import { getEnvComSpec, mergeEnvRecords } from '@/adapters/path-utils'
import { spawnManagedProcess } from '@/adapters/process'
import {
  DEFAULT_CHANNEL_NAMES,
  type ProposalRecord,
  type VerifyDirection,
  type VerifyMode,
} from '@/store/index'
import {
  buildNumericLeaderboard,
  isBetterScore,
  meetsTargetScore,
  parseNumericVerifierOutput,
} from '@/verify/numeric-score'
import {
  DEFAULT_PROPOSER_FEEDBACK_CHARS,
  DEFAULT_VERIFIER_MAX_CAPTURE_BYTES,
  DEFAULT_VERIFIER_MAX_OUTPUT_CHARS,
  DEFAULT_VERIFIER_STOP_GRACE_MS,
  DEFAULT_VERIFIER_TIMEOUT_MS,
  VerifyConfigError,
  truncateText,
  type LeaderboardEntry,
  type ObjectiveVerificationResult,
  type ObjectiveVerifyOutcome,
  type RunObjectiveVerifierOptions,
  type VerifierCommandResult,
} from '@/verify/types'

const EXIT_CODE_TIMEOUT = 124
const EXIT_CODE_ABORTED = 130
const EXIT_CODE_GENERIC_FAILURE = 1

export interface ExecuteVerifierCommandOptions {
  readonly command: string
  readonly workspacePath: string
  readonly timeoutMs?: number
  readonly stopGraceMs?: number
  readonly maxOutputChars?: number
  readonly maxCaptureBytes?: number
  readonly env?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
}

/**
 * Bounded UTF-8 buffer that preserves the tail of a stream when output exceeds
 * `maxBytes`, guaranteeing the final stdout line stays intact for numeric scoring.
 */
class TailPreservingCapture {
  private readonly chunks: Buffer[] = []
  private totalBytes = 0
  private truncated = false
  private readonly maxBytes: number

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(1024, maxBytes)
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) {
      return
    }
    this.chunks.push(chunk)
    this.totalBytes += chunk.length

    while (this.totalBytes > this.maxBytes && this.chunks.length > 1) {
      const removed = this.chunks.shift()
      if (removed === undefined) {
        break
      }
      this.totalBytes -= removed.length
      this.truncated = true
    }

    if (this.totalBytes > this.maxBytes && this.chunks.length === 1) {
      const single = this.chunks[0]
      if (single !== undefined) {
        this.chunks[0] = single.subarray(single.length - this.maxBytes)
        this.totalBytes = this.chunks[0].length
        this.truncated = true
      }
    }
  }

  toString(): string {
    const raw = Buffer.concat(this.chunks).toString('utf8')
    return this.truncated ? `...[earlier output omitted]...\n${raw}` : raw
  }
}

function buildVerifierEnv(
  extraEnv: Readonly<Record<string, string>> | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return mergeEnvRecords(baseEnv, extraEnv)
}

export interface VerifierShellInvocation {
  readonly shell: string
  readonly args: readonly string[]
  readonly windowsVerbatimArguments?: boolean
}

export function buildVerifierShellInvocation(
  command: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): VerifierShellInvocation {
  if (platform === 'win32') {
    const comSpec = getEnvComSpec(env) ?? 'cmd.exe'
    return {
      shell: comSpec,
      args: ['/d', '/s', '/c', `"${command}"`],
      windowsVerbatimArguments: true,
    }
  }
  return { shell: '/bin/sh', args: ['-c', command] }
}

function combineCommandOutput(
  stdout: string,
  stderr: string,
  timedOut: boolean,
  aborted: boolean,
  timeoutMs: number,
  spawnError?: string,
): string {
  const parts: string[] = []
  if (spawnError !== undefined && spawnError.length > 0) {
    parts.push(`[verifier spawn error] ${spawnError}`)
  }
  if (timedOut) {
    parts.push(`[verifier timed out after ${String(timeoutMs)}ms]`)
  }
  if (aborted) {
    parts.push('[verifier aborted]')
  }
  if (stdout.trim().length > 0) {
    parts.push(stderr.trim().length > 0 ? `stdout:\n${stdout.trimEnd()}` : stdout.trimEnd())
  }
  if (stderr.trim().length > 0) {
    parts.push(`stderr:\n${stderr.trimEnd()}`)
  }
  return parts.join('\n\n')
}

export async function executeVerifierCommand(
  options: ExecuteVerifierCommandOptions,
): Promise<VerifierCommandResult> {
  const command = options.command.trim()
  if (command.length === 0) {
    throw new VerifyConfigError('Verifier command must be non-empty')
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_VERIFIER_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new VerifyConfigError(`Verifier timeoutMs must be > 0, received: ${String(timeoutMs)}`)
  }

  const stopGraceMs = options.stopGraceMs ?? DEFAULT_VERIFIER_STOP_GRACE_MS
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_VERIFIER_MAX_OUTPUT_CHARS
  const maxCaptureBytes = options.maxCaptureBytes ?? DEFAULT_VERIFIER_MAX_CAPTURE_BYTES
  const startedAt = Date.now()

  if (options.signal?.aborted) {
    const combinedOutput = '[verifier aborted]'
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: true,
      stdout: '',
      stderr: '',
      combinedOutput,
      truncatedOutput: truncateText(combinedOutput, maxOutputChars),
      durationMs: Date.now() - startedAt,
    }
  }

  const verifierEnv = buildVerifierEnv(options.env)
  const { shell, args, windowsVerbatimArguments } = buildVerifierShellInvocation(
    command,
    verifierEnv,
  )
  const managed = spawnManagedProcess({
    command: shell,
    args,
    cwd: options.workspacePath,
    env: verifierEnv,
    stopGraceMs,
    ...(windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
  })

  const stdoutCapture = new TailPreservingCapture(maxCaptureBytes)
  const stderrCapture = new TailPreservingCapture(maxCaptureBytes)
  managed.child.stdout.on('data', (chunk: Buffer) => stdoutCapture.push(chunk))
  managed.child.stderr.on('data', (chunk: Buffer) => stderrCapture.push(chunk))
  managed.child.stdin.end()

  let timedOut = false
  let aborted = false
  let stopRequested: Promise<unknown> | undefined

  const requestStop = (): void => {
    if (stopRequested === undefined) {
      stopRequested = managed.stop('SIGTERM', { graceMs: stopGraceMs })
    }
  }

  const timeoutTimer = setTimeout(() => {
    timedOut = true
    requestStop()
  }, timeoutMs)
  timeoutTimer.unref()

  const onAbort = (): void => {
    aborted = true
    requestStop()
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  let exitInfo: Awaited<typeof managed.exited>
  try {
    exitInfo = await managed.exited
    if (stopRequested !== undefined) {
      await stopRequested
    }
  } finally {
    clearTimeout(timeoutTimer)
    options.signal?.removeEventListener('abort', onAbort)
    // Ensure no orphaned child process group remains even if the direct shell exited early.
    await managed.stop('SIGTERM', { graceMs: stopGraceMs })
  }

  const stdout = stdoutCapture.toString()
  const stderr = stderrCapture.toString()
  const spawnError = exitInfo.spawnError?.message
  const combinedOutput = combineCommandOutput(
    stdout,
    stderr,
    timedOut,
    aborted,
    timeoutMs,
    spawnError,
  )

  return {
    exitCode: exitInfo.exitCode,
    signal: exitInfo.signal,
    timedOut,
    aborted,
    stdout,
    stderr,
    combinedOutput,
    truncatedOutput: truncateText(combinedOutput, maxOutputChars),
    durationMs: Date.now() - startedAt,
    ...(spawnError !== undefined ? { spawnError } : {}),
  }
}

function resolvePersistedExitCode(result: VerifierCommandResult): number {
  if (result.timedOut) {
    return EXIT_CODE_TIMEOUT
  }
  if (result.aborted) {
    return EXIT_CODE_ABORTED
  }
  if (result.spawnError !== undefined) {
    return EXIT_CODE_GENERIC_FAILURE
  }
  if (result.exitCode !== null) {
    return result.exitCode
  }
  return EXIT_CODE_GENERIC_FAILURE
}

function formatPassFailFeedback(
  proposalId: string,
  exitCode: number,
  result: VerifierCommandResult,
  maxChars: number,
): string {
  const header = result.timedOut
    ? `Objective verifier timed out for proposal ${proposalId} (exit code ${String(exitCode)}).`
    : `Objective verifier failed for proposal ${proposalId} (exit code ${String(exitCode)}).`
  const prefix = `${header}\n\nVerifier output:\n`
  const suffix =
    '\n\nPlease diagnose the failure, iterate on your solution, consult siblings, or call spawn_children to explore distinct approaches.'
  const snippetBudget = Math.max(0, maxChars - prefix.length - suffix.length)
  const snippet = truncateText(
    result.combinedOutput || '(verifier produced no output)',
    snippetBudget,
  )
  return truncateText(`${prefix}${snippet}${suffix}`, maxChars)
}

function formatMalformedNumericFeedback(
  proposalId: string,
  parseError: string,
  result: VerifierCommandResult,
  maxChars: number,
): string {
  const header = `Numeric verifier exited 0 for proposal ${proposalId}, but its score output could not be parsed: ${parseError}`
  const prefix = `${header}\n\nVerifier output:\n`
  const suffix =
    '\n\nEnsure the verifier prints a finite number (e.g. 42.3) or JSON ({"score": 42.3, "metrics": {...}}) on the last non-empty line of stdout.'
  const snippetBudget = Math.max(0, maxChars - prefix.length - suffix.length)
  const snippet = truncateText(
    result.combinedOutput || '(verifier produced no output)',
    snippetBudget,
  )
  return truncateText(`${prefix}${snippet}${suffix}`, maxChars)
}

function formatNewBestGlobalMessage(params: {
  readonly proposal: ProposalRecord
  readonly score: number
  readonly previousBestScore: number | null
  readonly direction: VerifyDirection
  readonly metrics: Readonly<Record<string, unknown>> | null
  readonly targetScore: number | null
  readonly targetScoreReached: boolean
}): string {
  const deltaText =
    params.previousBestScore === null
      ? 'initial benchmark'
      : `previous best ${String(params.previousBestScore)} (${params.direction === 'min' ? 'lower' : 'higher'} is better)`
  const targetSuffix =
    params.targetScoreReached && params.targetScore !== null
      ? ` — TARGET SCORE ${String(params.targetScore)} REACHED`
      : ''
  const metricsLine = params.metrics !== null ? `\nMetrics: ${JSON.stringify(params.metrics)}` : ''

  return (
    [
      `New best score: ${String(params.score)} (${deltaText})${targetSuffix}`,
      `Branch: ${params.proposal.agentId} (proposal ${params.proposal.id})`,
      `Summary: ${params.proposal.summary}`,
    ].join('\n') + metricsLine
  )
}

export async function runObjectiveVerifier(
  options: RunObjectiveVerifierOptions,
): Promise<ObjectiveVerificationResult> {
  const { store, runId, proposalId } = options
  const run = store.getRun(runId)
  if (!run) {
    throw new VerifyConfigError(`Run "${runId}" not found`)
  }

  const proposal = store.getProposal(proposalId)
  if (!proposal) {
    throw new VerifyConfigError(`Proposal "${proposalId}" not found`)
  }
  if (proposal.runId !== runId) {
    throw new VerifyConfigError(`Proposal "${proposalId}" does not belong to run "${runId}"`)
  }

  const proposingAgent = store.getAgent(proposal.agentId)
  if (!proposingAgent) {
    throw new VerifyConfigError(`Proposing agent "${proposal.agentId}" not found`)
  }

  const verifyCmd = (options.verifyCmd ?? run.verifyCmd ?? '').trim()
  if (verifyCmd.length === 0) {
    throw new VerifyConfigError(
      `No objective verify command configured for run "${runId}" (pass verifyCmd or configure runs.verify_cmd)`,
    )
  }

  const mode: VerifyMode = options.verifyMode ?? run.verifyMode ?? 'pass-fail'
  const direction: VerifyDirection | null =
    mode === 'numeric' ? (options.verifyDirection ?? run.verifyDirection ?? 'max') : null
  const targetScore: number | null =
    mode === 'numeric'
      ? options.targetScore !== undefined
        ? options.targetScore
        : run.targetScore
      : null
  const workspacePath = options.workspacePath ?? proposingAgent.workspacePath
  const feedbackMaxChars = options.proposerFeedbackMaxChars ?? DEFAULT_PROPOSER_FEEDBACK_CHARS

  const commandResult = await executeVerifierCommand({
    command: verifyCmd,
    workspacePath,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
    ...(options.maxOutputChars !== undefined ? { maxOutputChars: options.maxOutputChars } : {}),
    ...(options.maxCaptureBytes !== undefined ? { maxCaptureBytes: options.maxCaptureBytes } : {}),
    env: {
      SPRAWL_RUN_ID: runId,
      SPRAWL_AGENT_ID: proposingAgent.id,
      SPRAWL_PROPOSAL_ID: proposal.id,
      SPRAWL_WORKSPACE_PATH: workspacePath,
      ...options.env,
    },
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  })

  if (mode === 'pass-fail') {
    return finalizePassFailResult({
      options,
      proposalId: proposal.id,
      agentId: proposingAgent.id,
      commandResult,
      feedbackMaxChars,
    })
  }

  return finalizeNumericResult({
    options,
    proposalId: proposal.id,
    agentId: proposingAgent.id,
    direction: direction ?? 'max',
    targetScore,
    commandResult,
    feedbackMaxChars,
  })
}

async function finalizePassFailResult(params: {
  readonly options: RunObjectiveVerifierOptions
  readonly proposalId: string
  readonly agentId: string
  readonly commandResult: VerifierCommandResult
  readonly feedbackMaxChars: number
}): Promise<ObjectiveVerificationResult> {
  const { options, proposalId, agentId, commandResult, feedbackMaxChars } = params
  const { store, runId } = options
  const passed =
    !commandResult.timedOut &&
    !commandResult.aborted &&
    commandResult.spawnError === undefined &&
    commandResult.exitCode === 0
  const persistedExitCode = passed ? 0 : resolvePersistedExitCode(commandResult)
  const outcome: ObjectiveVerifyOutcome = passed
    ? 'passed'
    : commandResult.timedOut
      ? 'timed_out'
      : commandResult.aborted
        ? 'aborted'
        : 'failed'

  const txState = store.transaction(() => {
    const persisted = store.recordProposalVerifierResult(proposalId, {
      exitCode: persistedExitCode,
      score: null,
      output: commandResult.truncatedOutput,
    })
    const currentRun = store.getRun(runId)
    const existingWinnerId = currentRun?.winnerProposalId ?? null
    const claimedWinner = passed && existingWinnerId === null
    if (claimedWinner) {
      store.setRunWinnerProposal(runId, proposalId)
    }
    const bestProposal = claimedWinner
      ? persisted
      : existingWinnerId !== null
        ? store.getProposal(existingWinnerId)
        : null

    store.appendEvent({
      runId,
      agentId,
      kind: 'proposal_evaluated',
      payload: {
        proposalId,
        mode: 'pass-fail',
        outcome,
        exitCode: persistedExitCode,
        passed,
        claimedWinner,
        winnerProposalId: claimedWinner ? proposalId : existingWinnerId,
        shouldCancelOthers: claimedWinner,
        durationMs: commandResult.durationMs,
      },
    })
    return { persisted, claimedWinner, bestProposal }
  })

  const wakeProposer = !passed && !commandResult.aborted
  const proposerFeedback = wakeProposer
    ? formatPassFailFeedback(proposalId, persistedExitCode, commandResult, feedbackMaxChars)
    : null

  const result: ObjectiveVerificationResult = {
    mode: 'pass-fail',
    outcome,
    passed,
    proposal: txState.persisted,
    commandResult,
    score: null,
    metrics: null,
    parseError: null,
    direction: null,
    isNewBest: txState.claimedWinner,
    previousBestScore: null,
    bestProposal: txState.bestProposal,
    leaderboard: [],
    targetScore: null,
    targetScoreReached: false,
    shouldCancelOthers: txState.claimedWinner,
    wakeProposer,
    proposerFeedback,
    globalAnnouncementMessageId: null,
  }

  if (txState.claimedWinner && options.onInstantWin !== undefined) {
    await options.onInstantWin(result)
  } else if (!passed && !commandResult.aborted && options.onFailure !== undefined) {
    await options.onFailure(result)
  }

  return result
}

async function finalizeNumericResult(params: {
  readonly options: RunObjectiveVerifierOptions
  readonly proposalId: string
  readonly agentId: string
  readonly direction: VerifyDirection
  readonly targetScore: number | null
  readonly commandResult: VerifierCommandResult
  readonly feedbackMaxChars: number
}): Promise<ObjectiveVerificationResult> {
  const { options, proposalId, agentId, direction, targetScore, commandResult, feedbackMaxChars } =
    params
  const { store, runId } = options

  const commandSucceeded =
    !commandResult.timedOut &&
    !commandResult.aborted &&
    commandResult.spawnError === undefined &&
    commandResult.exitCode === 0

  if (!commandSucceeded) {
    const persistedExitCode = resolvePersistedExitCode(commandResult)
    const outcome: ObjectiveVerifyOutcome = commandResult.timedOut
      ? 'timed_out'
      : commandResult.aborted
        ? 'aborted'
        : 'failed'

    const txState = store.transaction(() => {
      const persisted = store.recordProposalVerifierResult(proposalId, {
        exitCode: persistedExitCode,
        score: null,
        output: commandResult.truncatedOutput,
      })
      const currentRun = store.getRun(runId)
      const bestProposal = store.getBestVerifiedProposal(runId, direction)
      const leaderboard = buildNumericLeaderboard(
        store.listProposals(runId),
        direction,
        currentRun?.winnerProposalId ?? bestProposal?.id ?? null,
      )
      store.appendEvent({
        runId,
        agentId,
        kind: 'proposal_evaluated',
        payload: {
          proposalId,
          mode: 'numeric',
          outcome,
          exitCode: persistedExitCode,
          passed: false,
          direction,
          durationMs: commandResult.durationMs,
        },
      })
      return { persisted, bestProposal, leaderboard }
    })

    const wakeProposer = !commandResult.aborted
    const proposerFeedback = wakeProposer
      ? formatPassFailFeedback(proposalId, persistedExitCode, commandResult, feedbackMaxChars)
      : null

    const result: ObjectiveVerificationResult = {
      mode: 'numeric',
      outcome,
      passed: false,
      proposal: txState.persisted,
      commandResult,
      score: null,
      metrics: null,
      parseError: null,
      direction,
      isNewBest: false,
      previousBestScore: txState.bestProposal?.verifierScore ?? null,
      bestProposal: txState.bestProposal,
      leaderboard: txState.leaderboard,
      targetScore,
      targetScoreReached: false,
      shouldCancelOthers: false,
      wakeProposer,
      proposerFeedback,
      globalAnnouncementMessageId: null,
    }

    if (wakeProposer && options.onFailure !== undefined) {
      await options.onFailure(result)
    }
    return result
  }

  const parsed = parseNumericVerifierOutput(commandResult.stdout)
  if (!parsed.ok) {
    const annotatedOutput = truncateText(
      `[numeric score parse error] ${parsed.error}\n\n${commandResult.combinedOutput}`.trim(),
      options.maxOutputChars ?? DEFAULT_VERIFIER_MAX_OUTPUT_CHARS,
    )

    const txState = store.transaction(() => {
      const persisted = store.recordProposalVerifierResult(proposalId, {
        exitCode: 0,
        score: null,
        output: annotatedOutput,
      })
      const currentRun = store.getRun(runId)
      const bestProposal = store.getBestVerifiedProposal(runId, direction)
      const leaderboard = buildNumericLeaderboard(
        store.listProposals(runId),
        direction,
        currentRun?.winnerProposalId ?? bestProposal?.id ?? null,
      )
      store.appendEvent({
        runId,
        agentId,
        kind: 'proposal_evaluated',
        payload: {
          proposalId,
          mode: 'numeric',
          outcome: 'invalid_output',
          exitCode: 0,
          passed: false,
          direction,
          parseError: parsed.error,
          durationMs: commandResult.durationMs,
        },
      })
      return { persisted, bestProposal, leaderboard }
    })

    const proposerFeedback = formatMalformedNumericFeedback(
      proposalId,
      parsed.error,
      commandResult,
      feedbackMaxChars,
    )

    const result: ObjectiveVerificationResult = {
      mode: 'numeric',
      outcome: 'invalid_output',
      passed: false,
      proposal: txState.persisted,
      commandResult,
      score: null,
      metrics: null,
      parseError: parsed.error,
      direction,
      isNewBest: false,
      previousBestScore: txState.bestProposal?.verifierScore ?? null,
      bestProposal: txState.bestProposal,
      leaderboard: txState.leaderboard,
      targetScore,
      targetScoreReached: false,
      shouldCancelOthers: false,
      wakeProposer: true,
      proposerFeedback,
      globalAnnouncementMessageId: null,
    }

    if (options.onFailure !== undefined) {
      await options.onFailure(result)
    }
    return result
  }

  const { score, metrics } = parsed.value
  const targetScoreReached = targetScore !== null && meetsTargetScore(score, targetScore, direction)
  const outcome: ObjectiveVerifyOutcome = targetScoreReached ? 'target_reached' : 'scored'

  const txState = store.transaction(() => {
    const previousBest = store.getBestVerifiedProposal(runId, direction)
    const previousBestScore = previousBest?.verifierScore ?? null
    const previousTargetReached =
      targetScore !== null &&
      previousBestScore !== null &&
      meetsTargetScore(previousBestScore, targetScore, direction)
    const shouldCancelOthers = targetScoreReached && !previousTargetReached

    const persisted = store.recordProposalVerifierResult(proposalId, {
      exitCode: 0,
      score,
      output: commandResult.truncatedOutput,
    })

    const isNewBest =
      previousBest === null ||
      previousBestScore === null ||
      isBetterScore(score, previousBestScore, direction)

    let winnerProposalId: string
    if (isNewBest) {
      store.setRunWinnerProposal(runId, proposalId)
      winnerProposalId = proposalId
    } else {
      const currentRun = store.getRun(runId)
      if (currentRun?.winnerProposalId) {
        winnerProposalId = currentRun.winnerProposalId
      } else {
        store.setRunWinnerProposal(runId, previousBest.id)
        winnerProposalId = previousBest.id
      }
    }

    let globalAnnouncementMessageId: number | null = null
    if (isNewBest) {
      const globalChannel = store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.global)
      if (globalChannel !== null) {
        const message = store.postChannelMessage({
          runId,
          channelId: globalChannel.id,
          senderAgentId: null,
          senderLabel: 'verifier',
          body: formatNewBestGlobalMessage({
            proposal: persisted,
            score,
            previousBestScore,
            direction,
            metrics,
            targetScore,
            targetScoreReached,
          }),
          metadata: {
            kind: 'score_improved',
            proposalId,
            agentId,
            score,
            previousBestScore,
            direction,
            targetScore,
            targetScoreReached,
            ...(metrics !== null ? { metrics } : {}),
          },
        })
        globalAnnouncementMessageId = message.id
      }

      store.appendEvent({
        runId,
        agentId,
        kind: 'score_improved',
        payload: {
          proposalId,
          score,
          previousBestScore,
          direction,
          targetScore,
          targetScoreReached,
          ...(metrics !== null ? { metrics } : {}),
        },
      })
    }

    store.appendEvent({
      runId,
      agentId,
      kind: 'proposal_evaluated',
      payload: {
        proposalId,
        mode: 'numeric',
        outcome,
        exitCode: 0,
        passed: true,
        score,
        direction,
        isNewBest,
        targetScore,
        targetScoreReached,
        shouldCancelOthers,
        durationMs: commandResult.durationMs,
        ...(metrics !== null ? { metrics } : {}),
      },
    })

    const bestProposal = store.getBestVerifiedProposal(runId, direction)
    const leaderboard: LeaderboardEntry[] = buildNumericLeaderboard(
      store.listProposals(runId),
      direction,
      winnerProposalId,
    )

    return {
      persisted,
      previousBestScore,
      isNewBest,
      shouldCancelOthers,
      bestProposal,
      leaderboard,
      globalAnnouncementMessageId,
    }
  })

  const result: ObjectiveVerificationResult = {
    mode: 'numeric',
    outcome,
    passed: true,
    proposal: txState.persisted,
    commandResult,
    score,
    metrics,
    parseError: null,
    direction,
    isNewBest: txState.isNewBest,
    previousBestScore: txState.previousBestScore,
    bestProposal: txState.bestProposal,
    leaderboard: txState.leaderboard,
    targetScore,
    targetScoreReached,
    shouldCancelOthers: txState.shouldCancelOthers,
    wakeProposer: false,
    proposerFeedback: null,
    globalAnnouncementMessageId: txState.globalAnnouncementMessageId,
  }

  if (result.isNewBest && options.onNewBest !== undefined) {
    await options.onNewBest(result)
  }
  if (result.shouldCancelOthers && options.onInstantWin !== undefined) {
    await options.onInstantWin(result)
  }

  return result
}
