import { normalizeStoreError, parseOrThrow } from '@/mcp/tool-helpers'
import {
  askUserInputSchema,
  McpToolError,
  type AskUserToolInput,
  type AskUserToolResult,
  type SprawlToolCallbacks,
  type ToolExecutionContext,
} from '@/mcp/types'
import {
  isLeadCoordinatorAgent,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type RunRecord,
  type SprawlStore,
  type UserQuestionOption,
} from '@/store/index'

export const WAITING_FOR_USER_MESSAGE =
  'Question sent to the user in [1] Chat. End your turn now without calling propose_solution; you will resume automatically once the user replies.'

export const DEFAULT_HEADLESS_ASSUMPTION =
  'Headless run: proceed with your best documented assumption and state it clearly in SPRAWL_REPORT.md.'

function resolveRunAndAgent(
  store: SprawlStore,
  context: ToolExecutionContext,
): { readonly run: RunRecord; readonly agent: AgentRecord } {
  const run = store.getRun(context.runId)
  if (!run) {
    throw new McpToolError('NOT_FOUND', `Run "${context.runId}" not found`)
  }
  const agent = store.getAgent(context.agentId)
  if (!agent) {
    throw new McpToolError('NOT_FOUND', `Agent "${context.agentId}" not found`)
  }
  if (agent.runId !== run.id) {
    throw new McpToolError(
      'CHANNEL_ACCESS_DENIED',
      `Agent "${agent.id}" belongs to run "${agent.runId}", not "${run.id}"`,
    )
  }
  return { run, agent }
}

function assertLeadCanAskUser(agent: AgentRecord): void {
  if (TERMINAL_AGENT_STATUSES.has(agent.status)) {
    throw new McpToolError(
      'AGENT_NOT_ACTIVE',
      `Agent "${agent.id}" cannot call ask_user while in terminal status "${agent.status}"`,
      { agentId: agent.id, status: agent.status },
    )
  }
  if (!isLeadCoordinatorAgent(agent)) {
    throw new McpToolError(
      'ROLE_PERMISSION_DENIED',
      `Agent "${agent.id}" cannot call ask_user: only Lead (a0) may ask the user directly. Escalate clarifying questions to #root / @a0 via post_message instead.`,
      { agentId: agent.id, tool: 'ask_user' },
    )
  }
}

export async function executeAskUser(params: {
  readonly store: SprawlStore
  readonly callbacks: SprawlToolCallbacks
  readonly context: ToolExecutionContext
  readonly rawInput: AskUserToolInput
  readonly isHeadless?: boolean
}): Promise<AskUserToolResult> {
  try {
    const input = parseOrThrow(askUserInputSchema, params.rawInput)

    const optionsList: readonly UserQuestionOption[] | null =
      input.options !== undefined
        ? input.options.map((opt) => ({
            label: opt.label,
            ...(opt.description !== undefined ? { description: opt.description } : {}),
          }))
        : null

    const committed = params.store.transaction(() => {
      const { run, agent } = resolveRunAndAgent(params.store, params.context)
      assertLeadCanAskUser(agent)

      const headless = params.isHeadless ?? run.config['headless'] === true
      if (headless) {
        const assumption = input.default_if_headless ?? DEFAULT_HEADLESS_ASSUMPTION
        const created = params.store.createUserQuestion({
          runId: run.id,
          agentId: agent.id,
          question: input.question,
          context: input.context ?? null,
          options: optionsList,
          status: 'auto_proceeded',
          answer: assumption,
        })
        params.store.touchAgentActivity(agent.id)
        params.store.appendEvent({
          runId: run.id,
          agentId: agent.id,
          kind: 'user_question_requested',
          payload: {
            questionId: created.question.id,
            agentId: agent.id,
            question: created.question.question,
            ...(created.question.context !== null ? { context: created.question.context } : {}),
            ...(created.question.options !== null ? { options: created.question.options } : {}),
            autoProceeded: true,
            assumption,
          },
        })
        return {
          run,
          agent,
          headless: true as const,
          question: created.question,
          assumption,
          dismissedPreviousIds: [] as readonly string[],
        }
      }

      const created = params.store.createUserQuestion({
        runId: run.id,
        agentId: agent.id,
        question: input.question,
        context: input.context ?? null,
        options: optionsList,
        status: 'pending',
      })
      params.store.touchAgentActivity(agent.id)
      params.store.appendEvent({
        runId: run.id,
        agentId: agent.id,
        kind: 'user_question_requested',
        payload: {
          questionId: created.question.id,
          agentId: agent.id,
          question: created.question.question,
          ...(created.question.context !== null ? { context: created.question.context } : {}),
          ...(created.question.options !== null ? { options: created.question.options } : {}),
          autoProceeded: false,
          ...(created.dismissedPreviousIds.length > 0
            ? { supersededQuestionIds: [...created.dismissedPreviousIds] }
            : {}),
        },
      })
      return {
        run,
        agent,
        headless: false as const,
        question: created.question,
        dismissedPreviousIds: created.dismissedPreviousIds,
      }
    })

    await params.callbacks.onUserQuestionRequested?.({
      runId: committed.run.id,
      agentId: committed.agent.id,
      question: committed.question,
      autoProceeded: committed.headless,
      supersededQuestionIds: committed.dismissedPreviousIds,
    })

    if (committed.headless) {
      return {
        status: 'headless_auto_proceed',
        question_id: committed.question.id,
        assumption: committed.assumption,
      }
    }

    return {
      status: 'waiting_for_user',
      question_id: committed.question.id,
      message: WAITING_FOR_USER_MESSAGE,
      ...(committed.dismissedPreviousIds.length > 0
        ? { superseded_question_ids: committed.dismissedPreviousIds }
        : {}),
    }
  } catch (error) {
    throw normalizeStoreError(error)
  }
}
