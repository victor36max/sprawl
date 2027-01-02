import {
  LEAD_COORDINATOR_AGENT_ID,
  nowIso,
  type AgentRecord,
  type Clock,
  type SprawlStore,
  type UserQuestionRecord,
} from '@/store/index'
import {
  OrchestratorError,
  type HumanQuestionOptionSelection,
  type OrchestratorEvent,
} from '@/orchestrator/types'
import type { SwarmWatchdog } from '@/orchestrator/watchdog'

export interface ResolvedUserQuestionAnswer {
  readonly answerText: string
  readonly selectedOptionIndex?: number
  readonly selectedOptionLabel?: string
}

/**
 * Resolves a user's reply against a pending `UserQuestionRecord`.
 * When `explicitSelection` is provided (from clicking an option pill), directly selects the
 * matching 1-based option index without re-parsing numeric option labels. Otherwise, if
 * `question.options` are defined and `rawInput` is a 1-based choice index (`"1".."N"`),
 * maps the numeric choice to the corresponding option label.
 */
export function resolveUserQuestionAnswerText(
  question: Pick<UserQuestionRecord, 'options'>,
  rawInput: string,
  explicitSelection?: Pick<HumanQuestionOptionSelection, 'optionIndex' | 'label'>,
): ResolvedUserQuestionAnswer {
  const options = question.options
  if (explicitSelection !== undefined && options !== null && options.length > 0) {
    const idx = explicitSelection.optionIndex
    if (Number.isInteger(idx) && idx >= 1 && idx <= options.length) {
      const selected = options[idx - 1]
      if (selected !== undefined) {
        return {
          answerText: selected.label,
          selectedOptionIndex: idx,
          selectedOptionLabel: selected.label,
        }
      }
    }
  }

  const trimmed = rawInput.trim()
  if (options !== null && options.length > 0 && /^\d+$/.test(trimmed)) {
    const choiceNum = Number(trimmed)
    if (Number.isInteger(choiceNum) && choiceNum >= 1 && choiceNum <= options.length) {
      const selected = options[choiceNum - 1]
      if (selected !== undefined) {
        return {
          answerText: selected.label,
          selectedOptionIndex: choiceNum,
          selectedOptionLabel: selected.label,
        }
      }
    }
  }
  return { answerText: trimmed }
}

/**
 * Formats an explicit Q&A resume prompt delivered to Lead `a0` once the user answers
 * a pending `ask_user` question (including any active child agents manifest).
 */
export function formatUserQuestionAnswerPrompt(params: {
  readonly question: UserQuestionRecord
  readonly answer: string
  readonly selectedOptionIndex?: number
  readonly activeChildren: readonly Pick<
    AgentRecord,
    'id' | 'status' | 'depth' | 'profileName' | 'hypothesis'
  >[]
}): string {
  const { question, answer, selectedOptionIndex, activeChildren } = params
  const lines: string[] = [
    `## User Answer to Your Question (\`${question.id}\`)`,
    `- **Question:** ${question.question}`,
  ]
  if (question.context !== null && question.context.trim().length > 0) {
    lines.push(`- **Context:** ${question.context.trim()}`)
  }
  if (selectedOptionIndex !== undefined) {
    lines.push(`- **User Choice (#${String(selectedOptionIndex)}):** ${answer}`)
  } else {
    lines.push(`- **User Reply:** ${answer}`)
  }
  lines.push(
    '',
    'Resume directly from this answer (frame, spawn children if needed, verify against workspace evidence, and deliver your solution).',
  )

  if (activeChildren.length > 0) {
    lines.push('', `## Currently Active Child Agents (${String(activeChildren.length)})`)
    for (const child of activeChildren) {
      lines.push(
        `- \`${child.id}\` (${child.status}, depth ${String(child.depth)}, profile: ${child.profileName}): ${child.hypothesis}`,
      )
    }
  }

  return lines.join('\n')
}

/**
 * Formats a direct prompt delivered to Lead `a0` when a paused run with a pending
 * `ask_user` question is resumed in `--headless` mode so execution continues without hanging.
 */
export function formatHeadlessResumeQuestionPrompt(params: {
  readonly question: UserQuestionRecord
  readonly assumption: string
}): string {
  const lines: string[] = [
    `## Headless Resume — Auto-Proceeded Question (\`${params.question.id}\`)`,
    `- **Question:** ${params.question.question}`,
    `- **Assumption:** ${params.assumption}`,
    '',
    'This run was resumed in `--headless` mode with no interactive user present. Proceed directly using the assumption above, document it clearly in `SPRAWL_REPORT.md`, and complete the run.',
  ]
  return lines.join('\n')
}

export function validateQuestionSelection(params: {
  readonly pendingQuestion: UserQuestionRecord | null
  readonly isLeadTarget: boolean
  readonly questionSelection: HumanQuestionOptionSelection
}): void {
  const { pendingQuestion, isLeadTarget, questionSelection } = params
  if (!isLeadTarget) {
    throw new OrchestratorError(
      'INVALID_STATE',
      'Question option selections must target Lead agent a0',
    )
  }
  if (pendingQuestion === null || pendingQuestion.id !== questionSelection.questionId) {
    throw new OrchestratorError(
      'INVALID_STATE',
      `Question "${questionSelection.questionId}" is no longer pending`,
    )
  }
  if (
    pendingQuestion.options === null ||
    !Number.isInteger(questionSelection.optionIndex) ||
    questionSelection.optionIndex < 1 ||
    questionSelection.optionIndex > pendingQuestion.options.length
  ) {
    throw new OrchestratorError(
      'INVALID_CONFIG',
      `Invalid option index ${String(questionSelection.optionIndex)} for question "${pendingQuestion.id}"`,
    )
  }
}

export function answerPendingUserQuestionForLead(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly pendingQuestion: UserQuestionRecord | null
  readonly isLeadTarget: boolean
  readonly rawBody: string
  readonly questionSelection?: HumanQuestionOptionSelection
  readonly activeChildren: readonly Pick<
    AgentRecord,
    'id' | 'status' | 'depth' | 'profileName' | 'hypothesis'
  >[]
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
}): {
  readonly answeredQuestionId: string
  readonly postedBody: string
  readonly deliveredPrompt: string
} | null {
  const { pendingQuestion, isLeadTarget, questionSelection } = params

  if (questionSelection !== undefined) {
    validateQuestionSelection({ pendingQuestion, isLeadTarget, questionSelection })
  }

  if (pendingQuestion === null || !isLeadTarget) {
    return null
  }

  const resolvedAnswer = resolveUserQuestionAnswerText(
    pendingQuestion,
    params.rawBody,
    questionSelection,
  )
  const answered = params.store.answerUserQuestion(pendingQuestion.id, resolvedAnswer.answerText)
  params.store.appendEvent({
    runId: params.runId,
    agentId: answered.agentId,
    kind: 'user_question_resolved',
    payload: {
      questionId: answered.id,
      status: answered.status,
      answer: resolvedAnswer.answerText,
      ...(resolvedAnswer.selectedOptionIndex !== undefined
        ? { selectedOptionIndex: resolvedAnswer.selectedOptionIndex }
        : {}),
    },
  })
  params.emit({
    type: 'user_question_resolved',
    runId: params.runId,
    timestamp: nowIso(params.clock),
    question: answered,
  })
  const deliveredPrompt = formatUserQuestionAnswerPrompt({
    question: answered,
    answer: resolvedAnswer.answerText,
    ...(resolvedAnswer.selectedOptionIndex !== undefined
      ? { selectedOptionIndex: resolvedAnswer.selectedOptionIndex }
      : {}),
    activeChildren: params.activeChildren,
  })

  return {
    answeredQuestionId: answered.id,
    postedBody: resolvedAnswer.answerText,
    deliveredPrompt,
  }
}

/**
 * Dismisses any open `pending` user questions for `runId`, recording a `user_question_resolved`
 * store event and emitting the matching orchestrator event so the TUI clears `NEEDS INPUT`.
 */
export function dismissOpenUserQuestions(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly reason: string
  readonly watchdog?: Pick<SwarmWatchdog, 'setAwaitingHuman'>
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
}): readonly UserQuestionRecord[] {
  const dismissed = params.store.dismissPendingUserQuestions(params.runId)
  if (dismissed.length === 0) {
    return []
  }
  params.watchdog?.setAwaitingHuman(LEAD_COORDINATOR_AGENT_ID, false)
  const timestamp = nowIso(params.clock)
  for (const question of dismissed) {
    params.store.appendEvent({
      runId: params.runId,
      agentId: question.agentId,
      kind: 'user_question_resolved',
      payload: {
        questionId: question.id,
        status: question.status,
        reason: params.reason,
      },
    })
    params.emit({
      type: 'user_question_resolved',
      runId: params.runId,
      timestamp,
      question,
    })
  }
  return dismissed
}
