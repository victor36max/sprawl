import type { ResolvedRunConfig } from '@/config/index'
import type { AgentRecord, RunRecord, SprawlStore, UserQuestionRecord } from '@/store/index'
import type {
  ChannelMessageView,
  ExposureThemeMode,
  LiveSettingsState,
  UserQuestionCardView,
} from '@/tui/index'

function extractShortClock(isoTimestamp: string): string | undefined {
  const match = /T(\d{2}:\d{2})/.exec(isoTimestamp)
  return match?.[1]
}

function formatAge(isoTimestamp: string, nowMs: number): string {
  const parsed = Date.parse(isoTimestamp)
  if (Number.isNaN(parsed)) {
    return '0s ago'
  }
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1_000))
  if (diffSec < 60) {
    return `${String(diffSec)}s ago`
  }
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) {
    return `${String(diffMin)}m ago`
  }
  return `${String(Math.floor(diffMin / 60))}h ago`
}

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
    const clockTime = extractShortClock(record.createdAt)
    questionMessages.push({
      id: -(2_000_000 + idx + 1),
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
      ageLabel: formatAge(record.createdAt, params.nowMs),
      ...(clockTime !== undefined ? { clockTime } : {}),
      chatKind: 'user_question',
      userQuestion: card,
    })
  }

  return { questionMessages, pendingQuestion }
}

export function buildBridgeLiveSettingsState(params: {
  readonly run: RunRecord
  readonly config: ResolvedRunConfig | undefined
  readonly guardrailMaxTimeOverride: number | null | undefined
  readonly guardrailMaxCostOverride: number | null | undefined
  readonly readPersistedOptionalCap: (
    persisted: Readonly<Record<string, unknown>>,
    key: string,
    fallback: number | undefined,
  ) => number | undefined
  readonly theme: ExposureThemeMode
}): LiveSettingsState {
  const { run, config, guardrailMaxTimeOverride, guardrailMaxCostOverride, theme } = params
  const hasPersistedConfig = Object.keys(run.config).length > 0
  const persistedMaxTime =
    guardrailMaxTimeOverride !== undefined
      ? (guardrailMaxTimeOverride ?? undefined)
      : params.readPersistedOptionalCap(
          run.config,
          'maxTimeMs',
          hasPersistedConfig ? undefined : config?.maxTimeMs,
        )
  const persistedMaxCost =
    guardrailMaxCostOverride !== undefined
      ? (guardrailMaxCostOverride ?? undefined)
      : params.readPersistedOptionalCap(
          run.config,
          'maxCost',
          hasPersistedConfig ? undefined : config?.maxCost,
        )
  const persistedSandbox =
    typeof run.config['sandbox'] === 'boolean' ? run.config['sandbox'] : (config?.sandbox ?? false)
  const activePoolNames =
    config !== undefined
      ? config.pool.profiles.map((profile) => profile.name)
      : Array.isArray(run.config['pool'])
        ? (run.config['pool'] as unknown[]).filter(
            (entry): entry is string => typeof entry === 'string',
          )
        : []

  return {
    workspaceMode: run.workspaceMode,
    sandbox: persistedSandbox,
    ...(persistedMaxTime !== undefined ? { maxTimeMs: persistedMaxTime } : {}),
    ...(persistedMaxCost !== undefined ? { maxCost: persistedMaxCost } : {}),
    activePoolNames,
    defaultSaveScope: 'project',
    theme,
  }
}
