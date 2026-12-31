import { randomUUID } from 'node:crypto'
import {
  formatErrorMessage,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
} from '@/adapters/driver'
import {
  isFatalProviderError,
  isHtmlErrorPayload,
  summarizeErrorMessage,
} from '@/adapters/error-summary'
import { selectCriticProfileCandidates } from '@/verify/critic-profile'
import {
  buildCriticFormatRepairPrompt,
  buildCriticSystemPrompt,
  buildCriticUserPrompt,
  collectDeadEndMessages,
  collectWorkspaceEvidence,
  formatCriticFeedback,
  formatProposerCritiqueWakeMessage,
  parseCriticVerdict,
  resolveActiveFollowUpContext,
} from '@/verify/critic-prompt'
import {
  DEFAULT_CRITIC_FORMAT_RETRIES,
  DEFAULT_CRITIC_STOP_GRACE_MS,
  DEFAULT_CRITIC_TIMEOUT_MS,
  VerifyConfigError,
  type CriticEvaluationResult,
  type CriticFailoverAttempt,
  type CriticProfileSelection,
  type CriticVerdictOutcome,
  type ParsedCriticVerdict,
  type RunAdversarialCriticOptions,
} from '@/verify/types'

interface SessionConsumptionOutcome {
  readonly parsedVerdict: ParsedCriticVerdict | null
  readonly rawResponse: string
  readonly timedOut: boolean
  readonly aborted: boolean
  readonly error: string | null
  readonly sawErrorEvent: boolean
  readonly exitedWithoutVerdict: boolean
  readonly tokensOut: number
}

async function consumeCriticSession(params: {
  readonly session: AgentSessionHandle
  readonly criticAgentId: string
  readonly store: RunAdversarialCriticOptions['store']
  readonly timeoutMs: number
  readonly maxFormatRetries: number
  readonly signal?: AbortSignal
}): Promise<SessionConsumptionOutcome> {
  const { session, criticAgentId, store, timeoutMs, maxFormatRetries, signal } = params

  if (signal?.aborted) {
    await session.stop('SIGTERM').catch(() => {})
    return {
      parsedVerdict: null,
      rawResponse: '',
      timedOut: false,
      aborted: true,
      error: 'Critic evaluation was cancelled',
      sawErrorEvent: false,
      exitedWithoutVerdict: false,
      tokensOut: 0,
    }
  }

  let timedOut = false
  let aborted = false
  let stopPromise: Promise<void> | undefined
  let cancelWaiterResolve: (() => void) | undefined
  const cancelWaiter = new Promise<'cancelled'>((resolve) => {
    cancelWaiterResolve = () => resolve('cancelled')
  })

  const triggerStop = (): Promise<void> => {
    if (stopPromise === undefined) {
      stopPromise = session.stop('SIGTERM').catch(() => {})
    }
    return stopPromise
  }

  const timeoutTimer = setTimeout(() => {
    timedOut = true
    void triggerStop()
    cancelWaiterResolve?.()
  }, timeoutMs)
  timeoutTimer.unref()

  const onAbort = (): void => {
    aborted = true
    void triggerStop()
    cancelWaiterResolve?.()
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  let turnBuffer = ''
  let lastTurnText = ''
  let parsedVerdict: ParsedCriticVerdict | null = null
  let lastError: string | null = null
  let turnError: string | null = null
  let sawErrorEvent = false
  let exitedWithoutVerdict = false
  let totalTokensOut = 0
  let formatRetriesUsed = 0

  const iterator = session.events()[Symbol.asyncIterator]()

  try {
    for (;;) {
      if (timedOut || aborted) {
        break
      }
      const nextStep = await Promise.race([
        iterator.next().then((res) => ({ kind: 'event' as const, res })),
        cancelWaiter.then(() => ({ kind: 'cancelled' as const })),
      ])

      if (nextStep.kind === 'cancelled' || nextStep.res.done) {
        break
      }

      const event: AgentTurnEvent = nextStep.res.value

      if (event.type === 'session' && event.sessionId !== undefined && event.sessionId.length > 0) {
        store.updateAgentSession(criticAgentId, event.sessionId)
        continue
      }

      if (event.type === 'text' && event.text !== undefined) {
        turnBuffer += event.text
        continue
      }

      if (event.type === 'usage') {
        const tokensIn =
          event.tokensIn !== undefined && Number.isInteger(event.tokensIn) && event.tokensIn >= 0
            ? event.tokensIn
            : 0
        const tokensOut =
          event.tokensOut !== undefined && Number.isInteger(event.tokensOut) && event.tokensOut >= 0
            ? event.tokensOut
            : 0
        const costUsd =
          event.costUsd !== undefined && Number.isFinite(event.costUsd) && event.costUsd >= 0
            ? event.costUsd
            : 0
        totalTokensOut += tokensOut
        if (tokensIn > 0 || tokensOut > 0 || costUsd > 0) {
          store.recordAgentUsage(criticAgentId, { tokensIn, tokensOut, costUsd })
        }
        continue
      }

      if (event.type === 'error') {
        const errorMessage =
          event.text !== undefined && event.text.length > 0
            ? event.text
            : 'Critic driver emitted an unknown error event'
        sawErrorEvent = true
        lastError = errorMessage
        turnError = errorMessage
        continue
      }

      if (event.type === 'turn_complete') {
        store.recordAgentUsage(criticAgentId, { turns: 1 })
        const turnText = turnBuffer.trim().length > 0 ? turnBuffer : (event.text ?? '')
        lastTurnText = turnText.trim().length > 0 ? turnText : lastTurnText
        const parsed = parseCriticVerdict(turnText)
        if (parsed.ok) {
          parsedVerdict = parsed.value
          break
        }

        if (turnError !== null) {
          lastError = turnError
          break
        }

        if (
          isHtmlErrorPayload(turnText) ||
          (totalTokensOut === 0 && isFatalProviderError(turnText))
        ) {
          sawErrorEvent = true
          lastError = turnText
          break
        }

        lastError = parsed.error
        if (
          formatRetriesUsed < maxFormatRetries &&
          !timedOut &&
          !aborted &&
          turnText.trim().length > 0
        ) {
          formatRetriesUsed += 1
          turnBuffer = ''
          turnError = null
          try {
            await session.sendTurn(buildCriticFormatRepairPrompt(parsed.error))
            continue
          } catch (sendError) {
            sawErrorEvent = true
            lastError = `Failed to send critic format-repair turn: ${formatErrorMessage(sendError)}`
            break
          }
        }
        break
      }

      if (event.type === 'exit') {
        const abnormalExit = event.exitCode !== 0
        if (parsedVerdict === null && turnBuffer.trim().length > 0) {
          lastTurnText = turnBuffer
          const parsed = parseCriticVerdict(turnBuffer)
          if (parsed.ok) {
            parsedVerdict = parsed.value
          } else {
            const isProviderTextError =
              isHtmlErrorPayload(turnBuffer) ||
              (totalTokensOut === 0 && isFatalProviderError(turnBuffer))
            if (abnormalExit || turnError !== null || isProviderTextError) {
              exitedWithoutVerdict = true
            }
            lastError = turnError ?? (isProviderTextError ? turnBuffer : parsed.error)
          }
        } else if (parsedVerdict === null) {
          exitedWithoutVerdict = true
          if (lastError === null) {
            lastError = `Critic process exited before producing a verdict (exit code ${String(event.exitCode ?? 'unknown')})`
          }
        }
        break
      }
    }
  } finally {
    clearTimeout(timeoutTimer)
    signal?.removeEventListener('abort', onAbort)
    await triggerStop()
    if (typeof iterator.return === 'function') {
      await iterator.return().catch(() => {})
    }
  }

  const rawResponse = lastTurnText.length > 0 ? lastTurnText : turnBuffer

  if (parsedVerdict !== null) {
    return {
      parsedVerdict,
      rawResponse,
      timedOut: false,
      aborted: false,
      error: null,
      sawErrorEvent: false,
      exitedWithoutVerdict: false,
      tokensOut: totalTokensOut,
    }
  }

  if (aborted) {
    return {
      parsedVerdict: null,
      rawResponse,
      timedOut: false,
      aborted: true,
      error: 'Critic evaluation was cancelled',
      sawErrorEvent,
      exitedWithoutVerdict,
      tokensOut: totalTokensOut,
    }
  }

  if (timedOut) {
    return {
      parsedVerdict: null,
      rawResponse,
      timedOut: true,
      aborted: false,
      error: `Adversarial Critic timed out after ${String(timeoutMs)}ms`,
      sawErrorEvent,
      exitedWithoutVerdict,
      tokensOut: totalTokensOut,
    }
  }

  return {
    parsedVerdict: null,
    rawResponse,
    timedOut: false,
    aborted: false,
    error: lastError ?? 'Adversarial Critic finished without returning a valid verdict',
    sawErrorEvent,
    exitedWithoutVerdict,
    tokensOut: totalTokensOut,
  }
}

function isCriticFailoverEligible(consumption: SessionConsumptionOutcome): boolean {
  if (consumption.aborted || consumption.timedOut || consumption.parsedVerdict !== null) {
    return false
  }
  if (consumption.sawErrorEvent || consumption.exitedWithoutVerdict) {
    return true
  }
  if (consumption.tokensOut === 0 && consumption.rawResponse.trim().length === 0) {
    return true
  }
  if (consumption.tokensOut === 0 && isFatalProviderError(consumption.rawResponse)) {
    return true
  }
  return isHtmlErrorPayload(consumption.rawResponse)
}

function persistCriticFailure(params: {
  readonly store: RunAdversarialCriticOptions['store']
  readonly runId: string
  readonly proposalId: string
  readonly proposingAgentId: string
  readonly criticAgentId: string
  readonly selection: CriticProfileSelection
  readonly outcome: Exclude<CriticVerdictOutcome, 'approved' | 'rejected'>
  readonly terminalAgentStatus: 'cancelled' | 'failed'
  readonly persistedFeedback: string
  readonly resultFeedback: string | null
  readonly errorDetail: string
  readonly rawResponse: string
  readonly durationMs: number
  readonly failoverAttempts: readonly CriticFailoverAttempt[]
  readonly includeErrorInEvent?: boolean
}): CriticEvaluationResult {
  const persisted = params.store.transaction(() => {
    const updatedCritic = params.store.transitionAgentStatus(
      params.criticAgentId,
      params.terminalAgentStatus,
    )
    const updatedProposal = params.store.recordProposalCriticVerdict(params.proposalId, {
      criticAgentId: params.criticAgentId,
      verdict: 'pending',
      feedback: params.persistedFeedback,
    })
    params.store.appendEvent({
      runId: params.runId,
      agentId: params.criticAgentId,
      kind: 'proposal_evaluated',
      payload: {
        proposalId: params.proposalId,
        proposingAgentId: params.proposingAgentId,
        mode: 'critic',
        outcome: params.outcome,
        criticAgentId: params.criticAgentId,
        profileName: params.selection.profile.name,
        harness: params.selection.profile.harness,
        diversified: params.selection.diversified,
        ...(params.failoverAttempts.length > 0
          ? { failoverCount: params.failoverAttempts.length }
          : {}),
        ...(params.includeErrorInEvent ? { error: params.errorDetail } : {}),
        durationMs: params.durationMs,
      },
    })
    return { updatedCritic, updatedProposal }
  })

  return {
    outcome: params.outcome,
    verdict: 'pending',
    proposal: persisted.updatedProposal,
    criticAgent: persisted.updatedCritic,
    selectedProfile: params.selection.profile,
    diversified: params.selection.diversified,
    selectionReason: params.selection.reason,
    parsedVerdict: null,
    feedback: params.resultFeedback,
    rawResponse: params.rawResponse,
    advanceToHumanGate: false,
    wakeProposer: false,
    proposerFeedback: null,
    error: params.errorDetail,
    durationMs: params.durationMs,
    ...(params.failoverAttempts.length > 0 ? { failoverAttempts: params.failoverAttempts } : {}),
  }
}

function recordCriticFailover(params: {
  readonly store: RunAdversarialCriticOptions['store']
  readonly runId: string
  readonly proposalId: string
  readonly proposingAgentId: string
  readonly failedCriticAgentId: string
  readonly selection: CriticProfileSelection
  readonly nextSelection: CriticProfileSelection
  readonly attempt: number
  readonly totalCandidates: number
  readonly reason: string
  readonly durationMs: number
  readonly failoverAttempts: CriticFailoverAttempt[]
}): void {
  params.store.transaction(() => {
    params.store.transitionAgentStatus(params.failedCriticAgentId, 'failed')
    params.store.appendEvent({
      runId: params.runId,
      agentId: params.failedCriticAgentId,
      kind: 'critic_failover',
      payload: {
        proposalId: params.proposalId,
        proposingAgentId: params.proposingAgentId,
        failedCriticAgentId: params.failedCriticAgentId,
        failedProfileName: params.selection.profile.name,
        failedHarness: params.selection.profile.harness,
        nextProfileName: params.nextSelection.profile.name,
        nextHarness: params.nextSelection.profile.harness,
        attempt: params.attempt,
        totalCandidates: params.totalCandidates,
        reason: params.reason,
        durationMs: params.durationMs,
      },
    })
  })
  params.failoverAttempts.push({
    failedCriticAgentId: params.failedCriticAgentId,
    failedProfile: params.selection.profile,
    nextProfile: params.nextSelection.profile,
    reason: params.reason,
    durationMs: params.durationMs,
  })
}

export async function runAdversarialCritic(
  options: RunAdversarialCriticOptions,
): Promise<CriticEvaluationResult> {
  const { store, runId, proposalId } = options
  const startedAt = Date.now()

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

  const timeoutMs = options.timeoutMs ?? DEFAULT_CRITIC_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new VerifyConfigError(`Critic timeoutMs must be > 0, received: ${String(timeoutMs)}`)
  }

  const stopGraceMs = options.stopGraceMs ?? DEFAULT_CRITIC_STOP_GRACE_MS
  const maxFormatRetries = Math.max(0, options.maxFormatRetries ?? DEFAULT_CRITIC_FORMAT_RETRIES)

  const existingCriticCount = store.countAgents(runId, { role: 'critic' })
  const candidates = selectCriticProfileCandidates({
    pool: options.pool,
    proposingAgent,
    ...(options.criticProfile !== undefined ? { criticProfile: options.criticProfile } : {}),
    ...(options.profilesByName !== undefined ? { profilesByName: options.profilesByName } : {}),
    ...(options.deprioritizedProfiles !== undefined
      ? { deprioritizedProfiles: options.deprioritizedProfiles }
      : {}),
    availableHarnesses: options.drivers,
    attemptIndex: options.attemptIndex ?? existingCriticCount,
  })

  const firstSelection = candidates[0]
  if (firstSelection === undefined) {
    throw new VerifyConfigError('No eligible critic profile candidates could be resolved')
  }

  const workspacePath = options.workspacePath ?? proposingAgent.workspacePath
  const runDir = options.runDir ?? store.runDir?.runDir
  const sharedDir = options.sharedDir ?? store.runDir?.sharedDir

  const createCriticAgentRow = (selection: CriticProfileSelection) => {
    const criticId = `critic-${randomUUID().slice(0, 8)}`
    return store.createAgent({
      id: criticId,
      runId,
      parentId: null,
      depth: 0,
      role: 'critic',
      hypothesis: `Adversarial critique of proposal ${proposal.id}`,
      angle: `Independent refutation via ${selection.profile.name} (${selection.profile.harness})`,
      profileName: selection.profile.name,
      harness: selection.profile.harness,
      model: selection.profile.model ?? null,
      status: 'queued',
      workspacePath,
    })
  }

  if (options.signal?.aborted) {
    const createdCritic = createCriticAgentRow(firstSelection)
    return persistCriticFailure({
      store,
      runId,
      proposalId: proposal.id,
      proposingAgentId: proposingAgent.id,
      criticAgentId: createdCritic.id,
      selection: firstSelection,
      outcome: 'cancelled',
      terminalAgentStatus: 'cancelled',
      persistedFeedback: 'Critic evaluation cancelled before start',
      resultFeedback: null,
      errorDetail: 'Critic evaluation was cancelled',
      rawResponse: '',
      durationMs: Date.now() - startedAt,
      failoverAttempts: [],
    })
  }

  const evidence = await collectWorkspaceEvidence({
    mode: run.mode,
    workspacePath,
    baseCommit: run.baseCommit,
    ...(sharedDir !== undefined ? { sharedDir } : {}),
    artifacts: proposal.artifacts,
    ...(options.diff !== undefined ? { diffOverride: options.diff } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  })

  if (options.signal?.aborted) {
    const createdCritic = createCriticAgentRow(firstSelection)
    return persistCriticFailure({
      store,
      runId,
      proposalId: proposal.id,
      proposingAgentId: proposingAgent.id,
      criticAgentId: createdCritic.id,
      selection: firstSelection,
      outcome: 'cancelled',
      terminalAgentStatus: 'cancelled',
      persistedFeedback: 'Critic evaluation cancelled before driver start',
      resultFeedback: null,
      errorDetail: 'Critic evaluation was cancelled',
      rawResponse: '',
      durationMs: Date.now() - startedAt,
      failoverAttempts: [],
    })
  }

  const deadEnds =
    options.deadEnds !== undefined ? options.deadEnds : collectDeadEndMessages(store, runId)
  const activeFollowUp =
    options.followUp !== undefined ? options.followUp : resolveActiveFollowUpContext(store, run)

  const systemPrompt = buildCriticSystemPrompt({ isFollowUp: activeFollowUp !== null })
  const initialPrompt = buildCriticUserPrompt({
    run,
    proposal,
    proposingAgent,
    evidence,
    deadEnds,
    ...(activeFollowUp !== null ? { followUp: activeFollowUp } : {}),
  })

  const failoverAttempts: CriticFailoverAttempt[] = []

  for (let candidateIdx = 0; candidateIdx < candidates.length; candidateIdx += 1) {
    const selection = candidates[candidateIdx]
    if (selection === undefined) {
      continue
    }
    const driver = options.drivers.get(selection.profile.harness)
    if (!driver) {
      throw new VerifyConfigError(
        `No CLI driver registered for selected critic harness "${selection.profile.harness}"`,
      )
    }

    const attemptStartedAt = Date.now()
    const createdCritic = createCriticAgentRow(selection)

    store.transaction(() => {
      store.transitionAgentStatus(createdCritic.id, 'running')
      store.recordProposalCriticVerdict(proposal.id, {
        criticAgentId: createdCritic.id,
        verdict: 'pending',
      })
    })

    const startOptions: AgentStartOptions = {
      agentId: createdCritic.id,
      runId,
      workspacePath,
      systemPrompt,
      initialPrompt,
      mcpEndpointUrl: options.mcpEndpointUrl ?? '',
      env: {
        SPRAWL_PROPOSAL_ID: proposal.id,
        SPRAWL_AGENT_ROLE: 'critic',
        ...options.env,
      },
      sandbox: options.sandbox ?? false,
      stopGraceMs,
      ...(runDir !== undefined ? { runDir } : {}),
      ...(options.ephemeralDir !== undefined ? { ephemeralDir: options.ephemeralDir } : {}),
    }

    let session: AgentSessionHandle | null = null
    let startErrorDetail: string | null = null
    try {
      session = await driver.start(startOptions, selection.profile)
    } catch (error) {
      if (options.signal?.aborted) {
        return persistCriticFailure({
          store,
          runId,
          proposalId: proposal.id,
          proposingAgentId: proposingAgent.id,
          criticAgentId: createdCritic.id,
          selection,
          outcome: 'cancelled',
          terminalAgentStatus: 'cancelled',
          persistedFeedback: 'Critic evaluation cancelled during driver start',
          resultFeedback: null,
          errorDetail: 'Critic evaluation was cancelled',
          rawResponse: '',
          durationMs: Date.now() - startedAt,
          failoverAttempts,
        })
      }
      startErrorDetail = summarizeErrorMessage(
        `Failed to start Adversarial Critic driver "${selection.profile.harness}": ${formatErrorMessage(error)}`,
      )
    }

    if (session === null) {
      const attemptDurationMs = Date.now() - attemptStartedAt
      const errorDetail =
        startErrorDetail ??
        `Failed to start Adversarial Critic driver "${selection.profile.harness}"`
      options.onProfileFailure?.(selection.profile, errorDetail)

      const nextSelection = candidates[candidateIdx + 1]
      if (nextSelection !== undefined && !options.signal?.aborted) {
        recordCriticFailover({
          store,
          runId,
          proposalId: proposal.id,
          proposingAgentId: proposingAgent.id,
          failedCriticAgentId: createdCritic.id,
          selection,
          nextSelection,
          attempt: candidateIdx + 1,
          totalCandidates: candidates.length,
          reason: errorDetail,
          durationMs: attemptDurationMs,
          failoverAttempts,
        })
        continue
      }

      return persistCriticFailure({
        store,
        runId,
        proposalId: proposal.id,
        proposingAgentId: proposingAgent.id,
        criticAgentId: createdCritic.id,
        selection,
        outcome: 'error',
        terminalAgentStatus: 'failed',
        persistedFeedback: errorDetail,
        resultFeedback: errorDetail,
        errorDetail,
        rawResponse: '',
        durationMs: Date.now() - startedAt,
        failoverAttempts,
        includeErrorInEvent: true,
      })
    }

    const consumption = await consumeCriticSession({
      session,
      criticAgentId: createdCritic.id,
      store,
      timeoutMs,
      maxFormatRetries,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })

    const durationMs = Date.now() - startedAt
    const attemptDurationMs = Date.now() - attemptStartedAt

    if (consumption.parsedVerdict !== null) {
      options.onProfileSuccess?.(selection.profile)
      const parsedVerdict = consumption.parsedVerdict
      const feedback = formatCriticFeedback(parsedVerdict)
      const approved = parsedVerdict.verdict === 'approved'

      const persisted = store.transaction(() => {
        const updatedCritic = store.transitionAgentStatus(createdCritic.id, 'completed')
        let updatedProposal = store.recordProposalCriticVerdict(proposal.id, {
          criticAgentId: createdCritic.id,
          verdict: parsedVerdict.verdict,
          feedback,
        })
        if (approved) {
          updatedProposal = store.recordProposalHumanDecision(proposal.id, 'pending')
        }
        store.appendEvent({
          runId,
          agentId: createdCritic.id,
          kind: 'proposal_evaluated',
          payload: {
            proposalId: proposal.id,
            proposingAgentId: proposingAgent.id,
            mode: 'critic',
            outcome: parsedVerdict.verdict,
            verdict: parsedVerdict.verdict,
            criticAgentId: createdCritic.id,
            profileName: selection.profile.name,
            harness: selection.profile.harness,
            diversified: selection.diversified,
            selectionReason: selection.reason,
            advanceToHumanGate: approved,
            wakeProposer: !approved,
            issuesCount: parsedVerdict.issues.length,
            ...(failoverAttempts.length > 0 ? { failoverCount: failoverAttempts.length } : {}),
            ...(parsedVerdict.confidence !== null ? { confidence: parsedVerdict.confidence } : {}),
            durationMs,
          },
        })
        return { updatedCritic, updatedProposal }
      })

      const proposerFeedback = approved
        ? null
        : formatProposerCritiqueWakeMessage(
            persisted.updatedProposal,
            persisted.updatedCritic,
            parsedVerdict,
          )

      const result: CriticEvaluationResult = {
        outcome: parsedVerdict.verdict,
        verdict: parsedVerdict.verdict,
        proposal: persisted.updatedProposal,
        criticAgent: persisted.updatedCritic,
        selectedProfile: selection.profile,
        diversified: selection.diversified,
        selectionReason: selection.reason,
        parsedVerdict,
        feedback,
        rawResponse: consumption.rawResponse,
        advanceToHumanGate: approved,
        wakeProposer: !approved,
        proposerFeedback,
        error: null,
        durationMs,
        ...(failoverAttempts.length > 0 ? { failoverAttempts } : {}),
      }

      if (approved && options.onApproved !== undefined) {
        await options.onApproved(result)
      } else if (!approved && options.onRejected !== undefined) {
        await options.onRejected(result)
      }

      return result
    }

    const outcome: Exclude<CriticVerdictOutcome, 'approved' | 'rejected'> = consumption.aborted
      ? 'cancelled'
      : consumption.timedOut
        ? 'timed_out'
        : 'error'
    const terminalAgentStatus = consumption.aborted ? 'cancelled' : 'failed'
    const rawError = consumption.error ?? 'Adversarial Critic evaluation failed'
    const errorDetail = summarizeErrorMessage(rawError)

    const failoverEligible = isCriticFailoverEligible(consumption)
    if (failoverEligible) {
      options.onProfileFailure?.(selection.profile, errorDetail)
    }

    const nextSelection = candidates[candidateIdx + 1]
    if (failoverEligible && nextSelection !== undefined && !options.signal?.aborted) {
      recordCriticFailover({
        store,
        runId,
        proposalId: proposal.id,
        proposingAgentId: proposingAgent.id,
        failedCriticAgentId: createdCritic.id,
        selection,
        nextSelection,
        attempt: candidateIdx + 1,
        totalCandidates: candidates.length,
        reason: errorDetail,
        durationMs: attemptDurationMs,
        failoverAttempts,
      })
      continue
    }

    return persistCriticFailure({
      store,
      runId,
      proposalId: proposal.id,
      proposingAgentId: proposingAgent.id,
      criticAgentId: createdCritic.id,
      selection,
      outcome,
      terminalAgentStatus,
      persistedFeedback: errorDetail,
      resultFeedback: errorDetail,
      errorDetail,
      rawResponse: consumption.rawResponse,
      durationMs,
      failoverAttempts,
      includeErrorInEvent: true,
    })
  }

  throw new VerifyConfigError('Adversarial Critic exhausted candidates without result')
}
