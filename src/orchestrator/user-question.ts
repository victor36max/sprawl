import {
  nowIso,
  type AgentRecord,
  type Clock,
  type SprawlStore,
  type UserQuestionRecord,
} from '@/store/index'
import type { OrchestratorEvent } from '@/orchestrator/types'

export interface ResolvedUserQuestionAnswer {
  readonly answerText: string
  readonly selectedOptionIndex?: number
  readonly selectedOptionLabel?: string
}

/**
 * Resolves a user's reply against a pending `UserQuestionRecord`.
 * If `question.options` are defined and `rawInput` is a 1-based choice index (`"1".."N"`),
 * maps the numeric choice to the corresponding option label so Lead `a0` and Chat receive
 * unambiguous human-readable selection text.
 */
export function resolveUserQuestionAnswerText(
  question: Pick<UserQuestionRecord, 'options'>,
  rawInput: string,
): ResolvedUserQuestionAnswer {
  const trimmed = rawInput.trim()
  const options = question.options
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
 * a pending `ask_user` question (including any active child specialists manifest).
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
    lines.push('', `## Currently Active Child Specialists (${String(activeChildren.length)})`)
    for (const child of activeChildren) {
      lines.push(
        `- \`${child.id}\` (${child.status}, depth ${String(child.depth)}, profile: ${child.profileName}): ${child.hypothesis}`,
      )
    }
  }

  return lines.join('\n')
}

/**
 * Dismisses any open `pending` user questions for `runId`, recording a `user_question_resolved`
 * store event and emitting the matching orchestrator event so the TUI clears `NEEDS INPUT`.
 */
export function dismissOpenUserQuestions(params: {
  readonly runId: string
  readonly store: SprawlStore
  readonly reason: string
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
}): readonly UserQuestionRecord[] {
  const dismissed = params.store.dismissPendingUserQuestions(params.runId)
  if (dismissed.length === 0) {
    return []
  }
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
