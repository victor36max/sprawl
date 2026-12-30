import { randomUUID } from 'node:crypto'
import {
  formatErrorMessage,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
} from '@/adapters/driver'
import {
  appendEvent,
  recordProposalCriticVerdict,
  recordProposalHumanDecision,
  transitionAgentStatus,
} from '@/store/index'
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
        lastError = event.text ?? 'Critic driver emitted an unknown error event'
        continue
      }

      if (event.type === 'turn_complete') {
        store.recordAgentUsage(criticAgentId, { turns: 1 })
        lastTurnText = turnBuffer.trim().length > 0 ? turnBuffer : lastTurnText
        const parsed = parseCriticVerdict(turnBuffer)
        if (parsed.ok) {
          parsedVerdict = parsed.value
          break
        }

        lastError = parsed.error
        if (formatRetriesUsed < maxFormatRetries && !timedOut && !aborted) {
          formatRetriesUsed += 1
          turnBuffer = ''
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
            lastError = parsed.error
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
    const cancelledState = store.transaction(() => {
      const updatedCritic = transitionAgentStatus(store.db, createdCritic.id, 'cancelled')
      const updatedProposal = recordProposalCriticVerdict(store.db, proposal.id, {
        criticAgentId: createdCritic.id,
        verdict: 'pending',
        feedback: 'Critic evaluation cancelled before start',
      })
      appendEvent(store.db, {
        runId,
        agentId: createdCritic.id,
        kind: 'proposal_evaluated',
        payload: {
          proposalId: proposal.id,
          proposingAgentId: proposingAgent.id,
          mode: 'critic',
          outcome: 'cancelled',
          criticAgentId: createdCritic.id,
          profileName: selection.profile.name,
          diversified: selection.diversified,
          durationMs: Date.now() - startedAt,
        },
      })
      return { updatedCritic, updatedProposal }
    })

    return {
      outcome: 'cancelled',
      verdict: 'pending',
      proposal: cancelledState.updatedProposal,
      criticAgent: cancelledState.updatedCritic,
      selectedProfile: selection.profile,
      diversified: selection.diversified,
      selectionReason: selection.reason,
      parsedVerdict: null,
      feedback: null,
      rawResponse: '',
      advanceToHumanGate: false,
      wakeProposer: false,
      proposerFeedback: null,
      error: 'Critic evaluation was cancelled',
      durationMs: Date.now() - startedAt,
    }
  }

  store.transaction(() => {
    transitionAgentStatus(store.db, createdCritic.id, 'running')
    recordProposalCriticVerdict(store.db, proposal.id, {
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
  })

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
    const message = `Failed to start Adversarial Critic driver "${selection.profile.harness}": ${formatErrorMessage(error)}`
    const failedState = store.transaction(() => {
      const updatedCritic = transitionAgentStatus(store.db, createdCritic.id, 'failed')
      const updatedProposal = recordProposalCriticVerdict(store.db, proposal.id, {
        criticAgentId: createdCritic.id,
        verdict: 'pending',
        feedback: message,
      })
      appendEvent(store.db, {
        runId,
        agentId: createdCritic.id,
        kind: 'proposal_evaluated',
        payload: {
          proposalId: proposal.id,
          proposingAgentId: proposingAgent.id,
          mode: 'critic',
          outcome: 'error',
          criticAgentId: createdCritic.id,
          profileName: selection.profile.name,
          diversified: selection.diversified,
          error: message,
          durationMs: Date.now() - startedAt,
        },
      })
      return { updatedCritic, updatedProposal }
    })

    return {
      outcome: 'error',
      verdict: 'pending',
      proposal: failedState.updatedProposal,
      criticAgent: failedState.updatedCritic,
      selectedProfile: selection.profile,
      diversified: selection.diversified,
      selectionReason: selection.reason,
      parsedVerdict: null,
      feedback: message,
      rawResponse: '',
      advanceToHumanGate: false,
      wakeProposer: false,
      proposerFeedback: null,
      error: message,
      durationMs: Date.now() - startedAt,
    }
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
      const updatedCritic = transitionAgentStatus(store.db, createdCritic.id, 'completed')
      let updatedProposal = recordProposalCriticVerdict(store.db, proposal.id, {
        criticAgentId: createdCritic.id,
        verdict: parsedVerdict.verdict,
        feedback,
      })
      if (approved) {
        updatedProposal = recordProposalHumanDecision(store.db, proposal.id, 'pending')
      }
      appendEvent(store.db, {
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

  const outcome: CriticVerdictOutcome = consumption.aborted
    ? 'cancelled'
    : consumption.timedOut
      ? 'timed_out'
      : 'error'
  const terminalAgentStatus = consumption.aborted ? 'cancelled' : 'failed'
  const errorDetail = consumption.error ?? 'Adversarial Critic evaluation failed'

  const persisted = store.transaction(() => {
    const updatedCritic = transitionAgentStatus(store.db, createdCritic.id, terminalAgentStatus)
    const updatedProposal = recordProposalCriticVerdict(store.db, proposal.id, {
      criticAgentId: createdCritic.id,
      verdict: 'pending',
      feedback: errorDetail,
    })
    appendEvent(store.db, {
      runId,
      agentId: createdCritic.id,
      kind: 'proposal_evaluated',
      payload: {
        proposalId: proposal.id,
        proposingAgentId: proposingAgent.id,
        mode: 'critic',
        outcome,
        criticAgentId: createdCritic.id,
        profileName: selection.profile.name,
        harness: selection.profile.harness,
        diversified: selection.diversified,
        error: errorDetail,
        durationMs,
      },
    })
    return { updatedCritic, updatedProposal }
  })

  return {
    outcome,
    verdict: 'pending',
    proposal: persisted.updatedProposal,
    criticAgent: persisted.updatedCritic,
    selectedProfile: selection.profile,
    diversified: selection.diversified,
    selectionReason: selection.reason,
    parsedVerdict: null,
    feedback: errorDetail,
    rawResponse: consumption.rawResponse,
    advanceToHumanGate: false,
    wakeProposer: false,
    proposerFeedback: null,
    error: errorDetail,
    durationMs,
  }
}
