import { pruneBranchManually } from '@/orchestrator/controls'
import type { MessageRouter } from '@/orchestrator/router'
import {
  OrchestratorError,
  type HumanMessageDeliveryMode,
  type OrchestratorEvent,
} from '@/orchestrator/types'
import { dismissOpenUserQuestions } from '@/orchestrator/user-question'
import type { SwarmWatchdog } from '@/orchestrator/watchdog'
import { deliverHumanWhiteboardNote, recordHumanTreeNudge } from '@/orchestrator/whiteboard'
import {
  isLeadCoordinatorAgent,
  LEAD_COORDINATOR_AGENT_ID,
  nowIso,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type Clock,
  type MessageRecord,
  type SprawlStore,
} from '@/store/index'

export interface PruneBranchOptions {
  /**
   * Optional user-authored reason typed during inline `p` prune confirmation.
   * When non-empty, logs a human-authored `#dead-ends` hard-constraint entry
   * (reusing ENG-57's whiteboard broadcast path) and records a clickable
   * `[1] Chat` narrative beat.
   */
  readonly humanReason?: string
  /**
   * Record a `human_tree_nudge` story beat even when `humanReason` is omitted
   * (used by TUI 1-key `p` -> `Enter`/`y` prunes).
   */
  readonly recordHumanNudge?: boolean
}

export type LeadBranchNudgeAction = 'challenge' | 'favor'

export interface BranchNudgeResult {
  readonly action: LeadBranchNudgeAction
  readonly agentId: string
  readonly delivery: HumanMessageDeliveryMode
  readonly remainingBudget: number
  readonly maxAgents: number
  readonly eventId: number
}

const INELIGIBLE_NUDGE_STATUSES: ReadonlySet<AgentRecord['status']> = new Set([
  'pruned',
  'failed',
  'cancelled',
])

export function formatChallengeBranchDirectivePrompt(params: {
  readonly target: AgentRecord
  readonly remainingBudget: number
  readonly maxAgents: number
}): string {
  const { target, remainingBudget, maxAgents } = params
  const profilePart = `${target.profileName} (${target.harness})`
  return [
    `[Human Tree Nudge · CHALLENGE ${target.id}]`,
    `The user challenged branch \`${target.id}\` (status: ${target.status}, profile: ${profilePart}).`,
    `Hypothesis: ${target.hypothesis}`,
    ...(target.angle.trim().length > 0 ? [`Angle: ${target.angle}`] : []),
    `Remaining agent budget: ${String(remainingBudget)} of ${String(maxAgents)} (\`max_agents\`).`,
    `Request: Dispatch an isolated cross-vendor Falsifier child via \`spawn_children\` with \`kind: "falsifier"\` and \`challenge_agent_id: "${target.id}"\` to stress-test \`${target.id}\`'s claims and implementation with concrete counterevidence or reproduction tests.`,
    'Select a rival model/vendor profile distinct from the challenged branch whenever your pool allows, and enforce remaining `max_agents` budget discipline.',
  ].join('\n')
}

export function formatFavorBranchDirectivePrompt(params: {
  readonly target: AgentRecord
  readonly remainingBudget: number
  readonly maxAgents: number
}): string {
  const { target, remainingBudget, maxAgents } = params
  const profilePart = `${target.profileName} (${target.harness})`
  return [
    `[Human Tree Nudge · FAVOR ${target.id}]`,
    `The user favored branch \`${target.id}\` (status: ${target.status}, profile: ${profilePart}).`,
    `Hypothesis: ${target.hypothesis}`,
    ...(target.angle.trim().length > 0 ? [`Angle: ${target.angle}`] : []),
    `Remaining agent budget: ${String(remainingBudget)} of ${String(maxAgents)} (\`max_agents\`).`,
    `Request: Prioritize \`${target.id}\`'s direction — inspect its workspace/findings (\`inspect_branch\`), expand around or refine this approach within budget, compose/cherry-pick its strengths (\`cherry_pick_branch\`), or archive it as a top candidate with \`record_elite\`.`,
  ].join('\n')
}

async function deliverDirectiveToLead(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly continuousMode: boolean
  readonly prompt: string
  readonly reason: string
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly steerAgent: (agentId: string, prompt: string) => Promise<boolean>
  readonly clearLeadWaitingHuman: () => void
  readonly scheduleWake: (agentId: string, reason: string, priority: number) => void
  readonly scheduleLaunch: (agentId: string, resumed: boolean, priority: number) => void
}): Promise<HumanMessageDeliveryMode> {
  const {
    runId,
    store,
    router,
    watchdog,
    continuousMode,
    prompt,
    reason,
    clock,
    emit,
    steerAgent,
    clearLeadWaitingHuman,
    scheduleWake,
    scheduleLaunch,
  } = params

  let lead = store.getAgent(LEAD_COORDINATOR_AGENT_ID)
  if (lead === null || lead.runId !== runId) {
    throw new OrchestratorError(
      'AGENT_NOT_FOUND',
      `Lead "${LEAD_COORDINATOR_AGENT_ID}" not found in run "${runId}"`,
    )
  }

  if (TERMINAL_AGENT_STATUSES.has(lead.status)) {
    if (continuousMode && lead.status === 'completed') {
      const previousStatus = lead.status
      lead = store.transitionAgentStatus(lead.id, 'sleeping', { force: true })
      emit({
        type: 'agent_status_changed',
        runId,
        timestamp: nowIso(clock),
        agent: lead,
        previousStatus,
      })
    } else {
      throw new OrchestratorError(
        'INVALID_STATE',
        `Cannot steer Lead "${lead.id}" in terminal status "${lead.status}"`,
      )
    }
  }

  dismissOpenUserQuestions({
    runId,
    store,
    reason: 'superseded_by_human_steer',
    watchdog,
    ...(clock !== undefined ? { clock } : {}),
    emit,
  })
  clearLeadWaitingHuman()

  watchdog.recordProgress(lead.id)

  const isBusy = router.isInTurn(lead.id) || lead.status === 'running'
  if (isBusy) {
    const steered = await steerAgent(lead.id, prompt)
    if (steered) {
      return 'steered'
    }
    router.enqueueDirectPrompt(lead.id, prompt, {
      reason,
      priority: 30,
      front: true,
    })
    const fresh = store.getAgent(lead.id)
    if (fresh !== null && fresh.status === 'sleeping' && !router.isInTurn(lead.id)) {
      scheduleWake(lead.id, reason, 30)
    }
    return 'queued'
  }

  router.enqueueDirectPrompt(lead.id, prompt, {
    reason,
    priority: 30,
    front: true,
  })
  const fresh = store.getAgent(lead.id)
  if (fresh !== null && fresh.status === 'sleeping') {
    scheduleWake(lead.id, reason, 30)
    return 'woke'
  }
  if (fresh !== null && fresh.status === 'queued') {
    scheduleLaunch(lead.id, true, 30)
    return 'woke'
  }
  return 'queued'
}

/**
 * Lead-mediated human tree nudge (`v` Challenge or `f` Favor) on an eligible non-Lead branch.
 * Records a persisted `human_tree_nudge` story beat for `[1] Chat` and immediately wakes/steers
 * `a0` with a high-priority structured directive.
 */
export async function deliverLeadBranchNudge(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly continuousMode: boolean
  readonly action: LeadBranchNudgeAction
  readonly agentId: string
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly steerAgent: (agentId: string, prompt: string) => Promise<boolean>
  readonly clearLeadWaitingHuman: () => void
  readonly scheduleWake: (agentId: string, reason: string, priority: number) => void
  readonly scheduleLaunch: (agentId: string, resumed: boolean, priority: number) => void
}): Promise<BranchNudgeResult> {
  const { runId, store, action, agentId } = params
  const run = store.getRun(runId)
  if (run === null) {
    throw new OrchestratorError('RUN_NOT_FOUND', `Run "${runId}" not found`)
  }
  const target = store.getAgent(agentId)
  if (target === null || target.runId !== runId) {
    throw new OrchestratorError('AGENT_NOT_FOUND', `Agent "${agentId}" not found in run "${runId}"`)
  }
  if (isLeadCoordinatorAgent(target) || target.id === LEAD_COORDINATOR_AGENT_ID) {
    throw new OrchestratorError(
      'INVALID_STATE',
      `Cannot ${action} Lead "${target.id}"; select a child branch instead`,
    )
  }
  if (INELIGIBLE_NUDGE_STATUSES.has(target.status)) {
    throw new OrchestratorError(
      'INVALID_STATE',
      `Cannot ${action} branch "${target.id}" in status "${target.status}"`,
    )
  }
  if (target.specialization === 'falsifier') {
    throw new OrchestratorError('INVALID_STATE', `Cannot ${action} Falsifier branch "${target.id}"`)
  }

  const lead = store.getAgent(LEAD_COORDINATOR_AGENT_ID)
  const leadWillReactivate =
    lead !== null && lead.runId === runId && params.continuousMode && lead.status === 'completed'
  const activeAgents = store.countActiveAgents(runId) + (leadWillReactivate ? 1 : 0)
  const remainingBudget = Math.max(0, run.maxAgents - activeAgents)
  if (action === 'challenge' && remainingBudget <= 0) {
    throw new OrchestratorError(
      'CAP_EXHAUSTED',
      `Cannot challenge "${target.id}": live agent budget exhausted (${String(activeAgents)}/${String(run.maxAgents)}). Raise max_agents in Config to spawn a Falsifier.`,
      { agentId: target.id, activeAgents, maxAgents: run.maxAgents },
    )
  }

  const prompt =
    action === 'challenge'
      ? formatChallengeBranchDirectivePrompt({
          target,
          remainingBudget,
          maxAgents: run.maxAgents,
        })
      : formatFavorBranchDirectivePrompt({
          target,
          remainingBudget,
          maxAgents: run.maxAgents,
        })

  const delivery = await deliverDirectiveToLead({
    ...params,
    prompt,
    reason: action === 'challenge' ? 'human_challenge_branch' : 'human_favor_branch',
  })

  const event = recordHumanTreeNudge({
    store,
    runId,
    payload: {
      action,
      agentId: target.id,
    },
  })

  return {
    action,
    agentId: target.id,
    delivery,
    remainingBudget,
    maxAgents: run.maxAgents,
    eventId: event.id,
  }
}

/**
 * Prunes a branch (and its descendants) from the TUI `p` control, optionally logging a
 * user-authored `#dead-ends` hard-constraint entry (reusing ENG-57's whiteboard broadcast
 * path so `a0` and active siblings immediately learn why it was killed and cannot repeat it)
 * and recording a single clickable `[1] Chat` story beat.
 */
export async function pruneBranchWithHumanReason(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly continuousMode: boolean
  readonly agentId: string
  readonly reason: string
  readonly options?: PruneBranchOptions
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly onEventAppended?: (eventId: number) => void
  readonly terminateAndCleanup: (agentIds: readonly string[], reason: string) => Promise<void>
  readonly requestQuiescenceCheck: () => void
  readonly steerAgent: (agentId: string, prompt: string) => Promise<boolean>
  readonly clearLeadWaitingHuman: () => void
  readonly scheduleWake: (agentId: string, reason: string, priority: number) => void
  readonly scheduleLaunch: (agentId: string, resumed: boolean, priority: number) => void
}): Promise<readonly AgentRecord[]> {
  const humanReason = params.options?.humanReason?.trim() ?? ''
  const hasHumanReason = humanReason.length > 0
  const recordHumanNudge = params.options?.recordHumanNudge === true || hasHumanReason
  const effectiveReason = hasHumanReason ? humanReason : params.reason

  let manualDeadEndMessage: MessageRecord | null = null
  const pruned = await pruneBranchManually({
    runId: params.runId,
    store: params.store,
    router: params.router,
    watchdog: params.watchdog,
    agentId: params.agentId,
    reason: effectiveReason,
    skipDeadEndPost: hasHumanReason,
    onDeadEndPosted: (message) => {
      manualDeadEndMessage = message
    },
    ...(params.clock !== undefined ? { clock: params.clock } : {}),
    emit: params.emit,
    ...(params.onEventAppended !== undefined ? { onEventAppended: params.onEventAppended } : {}),
    terminateAndCleanup: params.terminateAndCleanup,
    requestQuiescenceCheck: params.requestQuiescenceCheck,
  })

  if (pruned.length === 0) {
    return pruned
  }

  if (hasHumanReason) {
    const noteResult = await deliverHumanWhiteboardNote({
      runId: params.runId,
      store: params.store,
      router: params.router,
      watchdog: params.watchdog,
      continuousMode: params.continuousMode,
      kind: 'dead_end',
      body: humanReason,
      prunedTargetAgentId: params.agentId,
      prunedAgentIds: pruned.map((agent) => agent.id),
      skipWhiteboardEvent: true,
      ...(params.clock !== undefined ? { clock: params.clock } : {}),
      emit: params.emit,
      steerAgent: params.steerAgent,
      clearLeadWaitingHuman: params.clearLeadWaitingHuman,
      scheduleWake: params.scheduleWake,
      scheduleLaunch: params.scheduleLaunch,
    })

    const nudgeEvent = recordHumanTreeNudge({
      store: params.store,
      runId: params.runId,
      payload: {
        action: 'prune',
        agentId: params.agentId,
        detail: humanReason,
        loggedToDeadEnds: true,
        deadEndMessageId: noteResult.message.id,
      },
    })
    params.onEventAppended?.(nudgeEvent.id)
    return pruned
  }

  if (recordHumanNudge) {
    const deadEndId = (manualDeadEndMessage as MessageRecord | null)?.id
    const nudgeEvent = recordHumanTreeNudge({
      store: params.store,
      runId: params.runId,
      payload: {
        action: 'prune',
        agentId: params.agentId,
        loggedToDeadEnds: false,
        ...(deadEndId !== undefined ? { deadEndMessageId: deadEndId } : {}),
      },
    })
    params.onEventAppended?.(nudgeEvent.id)
  }

  return pruned
}
