import type { SQLOutputValue } from 'node:sqlite'
import {
  AGENT_ROLES,
  AGENT_SPECIALIZATIONS,
  AGENT_STATUSES,
  CHANNEL_KINDS,
  CRITIC_VERDICTS,
  HUMAN_DECISIONS,
  RUN_MODES,
  RUN_STATUSES,
  RUN_WORKSPACE_MODES,
  StoreError,
  USER_QUESTION_STATUSES,
  VERIFY_DIRECTIONS,
  VERIFY_MODES,
  type AgentRecord,
  type ChannelRecord,
  type EliteRecord,
  type EventRecord,
  type MessageReadRecord,
  type MessageRecord,
  type ProposalRecord,
  type RunRecord,
  type UserQuestionOption,
  type UserQuestionRecord,
} from '@/store/types'

export type SqlRow = Record<string, SQLOutputValue>

function readString(row: SqlRow, column: string): string {
  const value = row[column]
  if (typeof value !== 'string') {
    throw new StoreError('CORRUPT_ROW', `Expected string in column "${column}"`)
  }
  return value
}

function readNullableString(row: SqlRow, column: string): string | null {
  const value = row[column]
  if (value === null || value === undefined) {
    return null
  }
  if (typeof value !== 'string') {
    throw new StoreError('CORRUPT_ROW', `Expected nullable string in column "${column}"`)
  }
  return value
}

function readNumber(row: SqlRow, column: string): number {
  const value = row[column]
  if (typeof value !== 'number') {
    throw new StoreError('CORRUPT_ROW', `Expected number in column "${column}"`)
  }
  return value
}

function readNullableNumber(row: SqlRow, column: string): number | null {
  const value = row[column]
  if (value === null || value === undefined) {
    return null
  }
  if (typeof value !== 'number') {
    throw new StoreError('CORRUPT_ROW', `Expected nullable number in column "${column}"`)
  }
  return value
}

function readEnum<T extends string>(row: SqlRow, column: string, allowed: readonly T[]): T {
  const value = readString(row, column)
  for (const candidate of allowed) {
    if (candidate === value) {
      return candidate
    }
  }
  throw new StoreError('CORRUPT_ROW', `Unexpected enum value "${value}" in column "${column}"`)
}

function readNullableEnum<T extends string>(
  row: SqlRow,
  column: string,
  allowed: readonly T[],
): T | null {
  const value = readNullableString(row, column)
  if (value === null) {
    return null
  }
  for (const candidate of allowed) {
    if (candidate === value) {
      return candidate
    }
  }
  throw new StoreError('CORRUPT_ROW', `Unexpected enum value "${value}" in column "${column}"`)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJsonObject(raw: string, column: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new StoreError('CORRUPT_ROW', `Invalid JSON in column "${column}"`, { cause: error })
  }
  if (!isPlainRecord(parsed)) {
    throw new StoreError('CORRUPT_ROW', `Expected JSON object in column "${column}"`)
  }
  return parsed
}

function parseStringArray(raw: string, column: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new StoreError('CORRUPT_ROW', `Invalid JSON in column "${column}"`, { cause: error })
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new StoreError('CORRUPT_ROW', `Expected JSON string array in column "${column}"`)
  }
  return parsed
}

export function mapRunRow(row: SqlRow): RunRecord {
  const mode = readEnum(row, 'mode', RUN_MODES)
  const workspaceMode =
    readNullableEnum(row, 'workspace_mode', RUN_WORKSPACE_MODES) ??
    (mode === 'repo' ? 'worktree' : 'sandbox')

  return {
    id: readString(row, 'id'),
    prompt: readString(row, 'prompt'),
    mode,
    workspaceMode,
    rootPath: readString(row, 'root_path'),
    baseCommit: readNullableString(row, 'base_commit'),
    status: readEnum(row, 'status', RUN_STATUSES),
    branchFactor: readNumber(row, 'branch_factor'),
    maxDepth: readNumber(row, 'max_depth'),
    maxAgents: readNumber(row, 'max_agents'),
    maxConcurrent: readNumber(row, 'max_concurrent'),
    verifyCmd: readNullableString(row, 'verify_cmd'),
    verifyMode: readNullableEnum(row, 'verify_mode', VERIFY_MODES),
    verifyDirection: readNullableEnum(row, 'verify_direction', VERIFY_DIRECTIONS),
    targetScore: readNullableNumber(row, 'target_score'),
    winnerProposalId: readNullableString(row, 'winner_proposal_id'),
    config: parseJsonObject(readString(row, 'config_json'), 'config_json'),
    createdAt: readString(row, 'created_at'),
    updatedAt: readString(row, 'updated_at'),
  }
}

export function mapAgentRow(row: SqlRow): AgentRecord {
  return {
    id: readString(row, 'id'),
    runId: readString(row, 'run_id'),
    parentId: readNullableString(row, 'parent_id'),
    depth: readNumber(row, 'depth'),
    role: readEnum(row, 'role', AGENT_ROLES),
    specialization: readNullableEnum(row, 'specialization', AGENT_SPECIALIZATIONS),
    turnBudget: readNullableNumber(row, 'turn_budget'),
    hypothesis: readString(row, 'hypothesis'),
    angle: readString(row, 'angle'),
    profileName: readString(row, 'profile_name'),
    harness: readString(row, 'harness'),
    model: readNullableString(row, 'model'),
    status: readEnum(row, 'status', AGENT_STATUSES),
    cliSessionId: readNullableString(row, 'cli_session_id'),
    workspacePath: readString(row, 'workspace_path'),
    scopedChannelId: readNullableString(row, 'scoped_channel_id'),
    turnCount: readNumber(row, 'turn_count'),
    tokensIn: readNumber(row, 'tokens_in'),
    tokensOut: readNumber(row, 'tokens_out'),
    costUsd: readNumber(row, 'cost_usd'),
    lastActivityAt: readString(row, 'last_activity_at'),
    createdAt: readString(row, 'created_at'),
    updatedAt: readString(row, 'updated_at'),
  }
}

export function mapChannelRow(row: SqlRow): ChannelRecord {
  return {
    id: readString(row, 'id'),
    runId: readString(row, 'run_id'),
    kind: readEnum(row, 'kind', CHANNEL_KINDS),
    name: readString(row, 'name'),
    ownerAgentId: readNullableString(row, 'owner_agent_id'),
    createdAt: readString(row, 'created_at'),
  }
}

export function mapMessageRow(row: SqlRow): MessageRecord {
  const metadataRaw = readNullableString(row, 'metadata_json')
  return {
    id: readNumber(row, 'id'),
    runId: readString(row, 'run_id'),
    channelId: readString(row, 'channel_id'),
    senderAgentId: readNullableString(row, 'sender_agent_id'),
    senderLabel: readString(row, 'sender_label'),
    body: readString(row, 'body'),
    metadata: metadataRaw === null ? null : parseJsonObject(metadataRaw, 'metadata_json'),
    createdAt: readString(row, 'created_at'),
  }
}

export function mapMessageReadRow(row: SqlRow): MessageReadRecord {
  return {
    agentId: readString(row, 'agent_id'),
    channelId: readString(row, 'channel_id'),
    lastReadMessageId: readNumber(row, 'last_read_message_id'),
  }
}

export function mapProposalRow(row: SqlRow): ProposalRecord {
  return {
    id: readString(row, 'id'),
    runId: readString(row, 'run_id'),
    agentId: readString(row, 'agent_id'),
    sourceAgentId: readNullableString(row, 'source_agent_id'),
    summary: readString(row, 'summary'),
    artifacts: parseStringArray(readString(row, 'artifacts_json'), 'artifacts_json'),
    verifierExitCode: readNullableNumber(row, 'verifier_exit_code'),
    verifierScore: readNullableNumber(row, 'verifier_score'),
    verifierOutput: readNullableString(row, 'verifier_output'),
    criticAgentId: readNullableString(row, 'critic_agent_id'),
    criticVerdict: readNullableEnum(row, 'critic_verdict', CRITIC_VERDICTS),
    criticFeedback: readNullableString(row, 'critic_feedback'),
    humanDecision: readNullableEnum(row, 'human_decision', HUMAN_DECISIONS),
    createdAt: readString(row, 'created_at'),
    updatedAt: readString(row, 'updated_at'),
  }
}

export function mapEventRow(row: SqlRow): EventRecord {
  return {
    id: readNumber(row, 'id'),
    runId: readString(row, 'run_id'),
    agentId: readNullableString(row, 'agent_id'),
    kind: readString(row, 'kind'),
    payload: parseJsonObject(readString(row, 'payload_json'), 'payload_json'),
    createdAt: readString(row, 'created_at'),
  }
}

export function mapEliteRow(row: SqlRow): EliteRecord {
  return {
    id: readString(row, 'id'),
    runId: readString(row, 'run_id'),
    agentId: readString(row, 'agent_id'),
    niche: readString(row, 'niche'),
    harness: readString(row, 'harness'),
    profileName: readString(row, 'profile_name'),
    summary: readString(row, 'summary'),
    evidence: readString(row, 'evidence'),
    score: readNullableNumber(row, 'score'),
    snapshotRef: readNullableString(row, 'snapshot_ref'),
    parentEliteIds: parseStringArray(
      readString(row, 'parent_elite_ids_json'),
      'parent_elite_ids_json',
    ),
    createdAt: readString(row, 'created_at'),
    updatedAt: readString(row, 'updated_at'),
  }
}

function parseUserQuestionOptions(raw: string, column: string): UserQuestionOption[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new StoreError('CORRUPT_ROW', `Invalid JSON in column "${column}"`, { cause: error })
  }
  if (!Array.isArray(parsed)) {
    throw new StoreError('CORRUPT_ROW', `Expected JSON array in column "${column}"`)
  }
  const options: UserQuestionOption[] = []
  for (const item of parsed) {
    if (!isPlainRecord(item) || typeof item['label'] !== 'string') {
      throw new StoreError('CORRUPT_ROW', `Invalid option entry in column "${column}"`)
    }
    const description = item['description']
    if (description !== undefined && typeof description !== 'string') {
      throw new StoreError('CORRUPT_ROW', `Invalid option description in column "${column}"`)
    }
    options.push({
      label: item['label'],
      ...(description !== undefined ? { description } : {}),
    })
  }
  return options
}

export function mapUserQuestionRow(row: SqlRow): UserQuestionRecord {
  const optionsRaw = readNullableString(row, 'options_json')
  return {
    id: readString(row, 'id'),
    runId: readString(row, 'run_id'),
    agentId: readString(row, 'agent_id'),
    question: readString(row, 'question'),
    context: readNullableString(row, 'context'),
    options: optionsRaw === null ? null : parseUserQuestionOptions(optionsRaw, 'options_json'),
    status: readEnum(row, 'status', USER_QUESTION_STATUSES),
    answer: readNullableString(row, 'answer'),
    createdAt: readString(row, 'created_at'),
    answeredAt: readNullableString(row, 'answered_at'),
  }
}
