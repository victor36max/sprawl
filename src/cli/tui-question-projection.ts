import { extractShortClockTime, formatRelativeAge } from '@/cli/tui-time'
import type { AgentRecord, SprawlStore, UserQuestionRecord } from '@/store/index'
import type { ChannelMessageView, UserQuestionCardView } from '@/tui/index'

export function toUserQuestionCardView(record: UserQuestionRecord): UserQuestionCardView {
  return {
    id: record.id,
    agentId: record.agentId,
    question: record.question,
    ...(record.context !== null ? { context: record.context } : {}),
    ...(record.options !== null && record.options.length > 0 ? { options: record.options } : {}),
    status: record.status,
    ...(record.answer !== null ? { answer: record.answer } : {}),
    createdAt: record.createdAt,
    ...(record.answeredAt !== null ? { answeredAt: record.answeredAt } : {}),
  }
}

export function projectStoreUserQuestions(params: {
  readonly store: SprawlStore
  readonly runId: string
  readonly workerById: ReadonlyMap<string, AgentRecord>
  readonly nowMs: number
}): {
  readonly questionMessages: readonly ChannelMessageView[]
  readonly pendingQuestion: UserQuestionCardView | null
} {
  const records = params.store.listUserQuestions(params.runId)
  let pendingQuestion: UserQuestionCardView | null = null
  const questionMessages: ChannelMessageView[] = []

  for (let idx = 0; idx < records.length; idx += 1) {
    const record = records[idx]
    if (!record) {
      continue
    }
    const card = toUserQuestionCardView(record)
    if (record.status === 'pending') {
      pendingQuestion = card
    }
    const sender = params.workerById.get(record.agentId)
    const clockTime = extractShortClockTime(record.createdAt)
    questionMessages.push({
      id: -(5_000_000 + idx + 1),
      channelKind: 'scoped',
      agentId: record.agentId,
      senderLabel: sender ? `${sender.id} (${sender.profileName})` : record.agentId,
      ...(sender !== undefined ? { harness: sender.harness } : {}),
      badge: 'QUESTION',
      statusTag:
        record.status === 'pending'
          ? 'NEEDS INPUT'
          : record.status === 'answered'
            ? 'ANSWERED'
            : record.status === 'auto_proceeded'
              ? 'AUTO-PROCEEDED'
              : 'DISMISSED',
      highlighted: record.status === 'pending',
      body: record.question,
      createdAt: record.createdAt,
      ageLabel: `${formatRelativeAge(record.createdAt, params.nowMs)} ago`,
      ...(clockTime !== undefined ? { clockTime } : {}),
      chatKind: 'user_question',
      userQuestion: card,
    })
  }

  return { questionMessages, pendingQuestion }
}
