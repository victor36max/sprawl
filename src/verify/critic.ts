import { randomUUID } from 'node:crypto'
import {
  formatErrorMessage,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
} from '@/adapters/driver'
import { selectCriticProfile } from '@/verify/critic-profile'
import {
  buildCriticFormatRepairPrompt,
  buildCriticSystemPrompt,
  buildCriticUserPrompt,
  collectDeadEndMessages,
  collectWorkspaceEvidence,
  formatCriticFeedback,
  formatProposerCritiqueWakeMessage,
  parseCriticVerdict,
} from '@/verify/critic-prompt'
import {
  DEFAULT_CRITIC_FORMAT_RETRIES,
  DEFAULT_CRITIC_STOP_GRACE_MS,
  DEFAULT_CRITIC_TIMEOUT_MS,
  VerifyConfigError,
  type CriticEvaluationResult,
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

        lastError = parsed.error
        if (formatRetriesUsed < maxFormatRetries && !timedOut && !aborted) {
          formatRetriesUsed += 1
          turnBuffer = ''
          turnError = null
          try {
            await session.sendTurn(buildCriticFormatRepairPrompt(parsed.error))
            continue
          } catch (sendError) {
            lastError = `Failed to send critic format-repair turn: ${formatErrorMessage(sendError)}`
            break
          }
        }
        break
      }

      if (event.type === 'exit') {
        if (parsedVerdict === null && turnBuffer.trim().length > 0) {
          lastTurnText = turnBuffer
          const parsed = parseCriticVerdict(turnBuffer)
          if (parsed.ok) {
            parsedVerdict = parsed.value
          } else {
            lastError = turnError ?? parsed.error
          }
        } else if (parsedVerdict === null && lastError === null) {
          lastError = `Critic process exited before producing a verdict (exit code ${String(event.exitCode ?? 'unknown')})`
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
    }
  }

  if (aborted) {
    return {
      parsedVerdict: null,
      rawResponse,
      timedOut: false,
      aborted: true,
      error: 'Critic evaluation was cancelled',
    }
  }

  if (timedOut) {
    return {
      parsedVerdict: null,
      rawResponse,
      timedOut: true,
      aborted: false,
      error: `Adversarial Critic timed out after ${String(timeoutMs)}ms`,
    }
  }

  return {
    parsedVerdict: null,
    rawResponse,
    timedOut: false,
    aborted: false,
    error: lastError ?? 'Adversarial Critic finished without returning a valid verdict',
  }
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
  }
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
  const selection = selectCriticProfile({
    pool: options.pool,
    proposingAgent,
    ...(options.criticProfile !== undefined ? { criticProfile: options.criticProfile } : {}),
    ...(options.profilesByName !== undefined ? { profilesByName: options.profilesByName } : {}),
    availableHarnesses: options.drivers,
    attemptIndex: options.attemptIndex ?? existingCriticCount,
  })

  const driver = options.drivers.get(selection.profile.harness)
  if (!driver) {
    throw new VerifyConfigError(
      `No CLI driver registered for selected critic harness "${selection.profile.harness}"`,
    )
  }

  const workspacePath = options.workspacePath ?? proposingAgent.workspacePath
  const runDir = options.runDir ?? store.runDir?.runDir
  const sharedDir = options.sharedDir ?? store.runDir?.sharedDir
  const criticId = `critic-${randomUUID().slice(0, 8)}`

  const createdCritic = store.createAgent({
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
      persistedFeedback: 'Critic evaluation cancelled before start',
      resultFeedback: null,
      errorDetail: 'Critic evaluation was cancelled',
      rawResponse: '',
      durationMs: Date.now() - startedAt,
    })
  }

  store.transaction(() => {
    store.transitionAgentStatus(createdCritic.id, 'running')
    store.recordProposalCriticVerdict(proposal.id, {
      criticAgentId: createdCritic.id,
      verdict: 'pending',
    })
  })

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
    return persistCriticFailure({
      store,
      runId,
      proposalId: proposal.id,
      proposingAgentId: proposingAgent.id,
      criticAgentId: createdCritic.id,
      selection,
      outcome: 'cancelled',
      terminalAgentStatus: 'cancelled',
      persistedFeedback: 'Critic evaluation cancelled before driver start',
      resultFeedback: null,
      errorDetail: 'Critic evaluation was cancelled',
      rawResponse: '',
      durationMs: Date.now() - startedAt,
    })
  }

  const deadEnds =
    options.deadEnds !== undefined ? options.deadEnds : collectDeadEndMessages(store, runId)

  const systemPrompt = buildCriticSystemPrompt()
  const initialPrompt = buildCriticUserPrompt({
    run,
    proposal,
    proposingAgent,
    evidence,
    deadEnds,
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

  let session: AgentSessionHandle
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
      })
    }
    const message = `Failed to start Adversarial Critic driver "${selection.profile.harness}": ${formatErrorMessage(error)}`
    return persistCriticFailure({
      store,
      runId,
      proposalId: proposal.id,
      proposingAgentId: proposingAgent.id,
      criticAgentId: createdCritic.id,
      selection,
      outcome: 'error',
      terminalAgentStatus: 'failed',
      persistedFeedback: message,
      resultFeedback: message,
      errorDetail: message,
      rawResponse: '',
      durationMs: Date.now() - startedAt,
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

  if (consumption.parsedVerdict !== null) {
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
  const errorDetail = consumption.error ?? 'Adversarial Critic evaluation failed'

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
    includeErrorInEvent: true,
  })
}
