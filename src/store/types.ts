export const RUN_MODES = ['repo', 'non-repo'] as const
export type RunMode = (typeof RUN_MODES)[number]

export const RUN_WORKSPACE_MODES = ['worktree', 'shared', 'sandbox'] as const
export type RunWorkspaceMode = (typeof RUN_WORKSPACE_MODES)[number]

export const RUN_STATUSES = ['running', 'paused_human', 'completed', 'failed', 'cancelled'] as const
export type RunStatus = (typeof RUN_STATUSES)[number]

export const VERIFY_MODES = ['pass-fail', 'numeric'] as const
export type VerifyMode = (typeof VERIFY_MODES)[number]

export const VERIFY_DIRECTIONS = ['max', 'min'] as const
export type VerifyDirection = (typeof VERIFY_DIRECTIONS)[number]

export const AGENT_ROLES = ['worker', 'critic'] as const
export type AgentRole = (typeof AGENT_ROLES)[number]

export const AGENT_SPECIALIZATIONS = ['explorer', 'falsifier', 'synthesizer'] as const
export type AgentSpecialization = (typeof AGENT_SPECIALIZATIONS)[number]

export const AGENT_STATUSES = [
  'queued',
  'running',
  'sleeping',
  'pruned',
  'completed',
  'failed',
  'cancelled',
] as const
export type AgentStatus = (typeof AGENT_STATUSES)[number]

export const NON_TERMINAL_AGENT_STATUSES = ['queued', 'running', 'sleeping'] as const

export const TERMINAL_AGENT_STATUSES: ReadonlySet<AgentStatus> = new Set<AgentStatus>([
  'pruned',
  'completed',
  'failed',
  'cancelled',
])

export const CHANNEL_KINDS = ['scoped', 'findings', 'dead_ends', 'global'] as const
export type ChannelKind = (typeof CHANNEL_KINDS)[number]

export const DEFAULT_CHANNEL_NAMES = {
  findings: '#findings',
  deadEnds: '#dead-ends',
  global: '#global',
  rootScoped: '#root',
} as const

export const LEAD_COORDINATOR_AGENT_ID = 'a0'

export function isLeadCoordinatorAgent(
  agent: Pick<AgentRecord, 'id' | 'parentId' | 'depth'>,
): boolean {
  return agent.id === LEAD_COORDINATOR_AGENT_ID && agent.parentId === null && agent.depth === 0
}

export const CRITIC_VERDICTS = ['pending', 'approved', 'rejected'] as const
export type CriticVerdict = (typeof CRITIC_VERDICTS)[number]

export const HUMAN_DECISIONS = ['pending', 'accepted', 'steered', 'expanded', 'rejected'] as const
export type HumanDecision = (typeof HUMAN_DECISIONS)[number]

export const USER_QUESTION_STATUSES = [
  'pending',
  'answered',
  'auto_proceeded',
  'dismissed',
] as const
export type UserQuestionStatus = (typeof USER_QUESTION_STATUSES)[number]

export const AGENT_STATUS_TRANSITIONS: Readonly<Record<AgentStatus, readonly AgentStatus[]>> = {
  queued: ['running', 'pruned', 'cancelled', 'failed'],
  running: ['sleeping', 'completed', 'pruned', 'cancelled', 'failed', 'queued'],
  sleeping: ['queued', 'running', 'completed', 'pruned', 'cancelled', 'failed'],
  pruned: [],
  completed: [],
  failed: [],
  cancelled: [],
}

export function isValidAgentStatusTransition(from: AgentStatus, to: AgentStatus): boolean {
  if (from === to) {
    return true
  }
  return AGENT_STATUS_TRANSITIONS[from].includes(to)
}

export const ISO_UTC_MS_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

export type Clock = () => Date

export function formatIsoTimestamp(date: Date = new Date()): string {
  const time = date.getTime()
  if (Number.isNaN(time)) {
    throw new StoreValidationError('Invalid Date passed to formatIsoTimestamp')
  }
  return date.toISOString()
}

export function nowIso(clock?: Clock): string {
  return formatIsoTimestamp(clock ? clock() : new Date())
}

export class StoreError extends Error {
  readonly code: string

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'StoreError'
    this.code = code
  }
}

export class StoreNotFoundError extends StoreError {
  constructor(message: string) {
    super('NOT_FOUND', message)
    this.name = 'StoreNotFoundError'
  }
}

export class StoreValidationError extends StoreError {
  constructor(message: string) {
    super('VALIDATION_ERROR', message)
    this.name = 'StoreValidationError'
  }
}

export class InvalidAgentTransitionError extends StoreError {
  readonly agentId: string
  readonly fromStatus: AgentStatus
  readonly toStatus: AgentStatus

  constructor(agentId: string, fromStatus: AgentStatus, toStatus: AgentStatus) {
    super(
      'INVALID_TRANSITION',
      `Invalid agent status transition for "${agentId}": ${fromStatus} -> ${toStatus}`,
    )
    this.name = 'InvalidAgentTransitionError'
    this.agentId = agentId
    this.fromStatus = fromStatus
    this.toStatus = toStatus
  }
}

export class MigrationError extends StoreError {
  constructor(message: string, options?: ErrorOptions) {
    super('MIGRATION_ERROR', message, options)
    this.name = 'MigrationError'
  }
}

export interface SchemaMigrationRecord {
  readonly version: number
  readonly name: string
  readonly appliedAt: string
}

export interface RunRecord {
  readonly id: string
  readonly prompt: string
  readonly mode: RunMode
  readonly workspaceMode: RunWorkspaceMode
  readonly rootPath: string
  readonly baseCommit: string | null
  readonly status: RunStatus
  readonly branchFactor: number
  readonly maxDepth: number
  readonly maxAgents: number
  readonly maxConcurrent: number
  readonly verifyCmd: string | null
  readonly verifyMode: VerifyMode | null
  readonly verifyDirection: VerifyDirection | null
  readonly targetScore: number | null
  readonly winnerProposalId: string | null
  readonly config: Readonly<Record<string, unknown>>
  readonly createdAt: string
  readonly updatedAt: string
}

export interface AgentRecord {
  readonly id: string
  readonly runId: string
  readonly parentId: string | null
  readonly depth: number
  readonly role: AgentRole
  readonly specialization: AgentSpecialization | null
  readonly turnBudget: number | null
  readonly hypothesis: string
  readonly angle: string
  readonly profileName: string
  readonly harness: string
  readonly model: string | null
  readonly status: AgentStatus
  readonly cliSessionId: string | null
  readonly workspacePath: string
  readonly scopedChannelId: string | null
  readonly turnCount: number
  readonly tokensIn: number
  readonly tokensOut: number
  readonly costUsd: number
  readonly lastActivityAt: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ChannelRecord {
  readonly id: string
  readonly runId: string
  readonly kind: ChannelKind
  readonly name: string
  readonly ownerAgentId: string | null
  readonly createdAt: string
}

export interface MessageRecord {
  readonly id: number
  readonly runId: string
  readonly channelId: string
  readonly senderAgentId: string | null
  readonly senderLabel: string
  readonly body: string
  readonly metadata: Readonly<Record<string, unknown>> | null
  readonly createdAt: string
}

export interface MessageReadRecord {
  readonly agentId: string
  readonly channelId: string
  readonly lastReadMessageId: number
}

export interface ProposalRecord {
  readonly id: string
  readonly runId: string
  readonly agentId: string
  readonly sourceAgentId: string | null
  readonly summary: string
  readonly artifacts: readonly string[]
  readonly verifierExitCode: number | null
  readonly verifierScore: number | null
  readonly verifierOutput: string | null
  readonly criticAgentId: string | null
  readonly criticVerdict: CriticVerdict | null
  readonly criticFeedback: string | null
  readonly humanDecision: HumanDecision | null
  readonly createdAt: string
  readonly updatedAt: string
}

export function resolveProposalPromotionAgentId(
  proposal: Pick<ProposalRecord, 'agentId' | 'sourceAgentId'>,
): string {
  return proposal.sourceAgentId ?? proposal.agentId
}

export interface EventRecord {
  readonly id: number
  readonly runId: string
  readonly agentId: string | null
  readonly kind: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly createdAt: string
}

export interface EliteRecord {
  readonly id: string
  readonly runId: string
  readonly agentId: string
  readonly niche: string
  readonly harness: string
  readonly profileName: string
  readonly summary: string
  readonly evidence: string
  readonly score: number | null
  readonly snapshotRef: string | null
  readonly parentEliteIds: readonly string[]
  readonly createdAt: string
  readonly updatedAt: string
}

export interface UpsertEliteInput {
  readonly id?: string
  readonly runId: string
  readonly agentId: string
  readonly niche: string
  readonly harness?: string
  readonly profileName?: string
  readonly summary: string
  readonly evidence: string
  readonly score?: number | null
  readonly snapshotRef?: string | null
  readonly parentEliteIds?: readonly string[]
}

export interface UpsertEliteResult {
  readonly elite: EliteRecord
  readonly replaced: EliteRecord | null
  readonly updated: boolean
}

export interface ListElitesFilter {
  readonly niche?: string
  readonly agentId?: string
  readonly limit?: number
}

export interface UserQuestionOption {
  readonly label: string
  readonly description?: string
}

export interface UserQuestionRecord {
  readonly id: string
  readonly runId: string
  readonly agentId: string
  readonly question: string
  readonly context: string | null
  readonly options: readonly UserQuestionOption[] | null
  readonly status: UserQuestionStatus
  readonly answer: string | null
  readonly createdAt: string
  readonly answeredAt: string | null
}

export interface CreateUserQuestionInput {
  readonly id?: string
  readonly runId: string
  readonly agentId: string
  readonly question: string
  readonly context?: string | null
  readonly options?: readonly UserQuestionOption[] | null
  readonly status?: UserQuestionStatus
  readonly answer?: string | null
}

export interface CreateUserQuestionResult {
  readonly question: UserQuestionRecord
  readonly dismissedPreviousIds: readonly string[]
}

export interface ListUserQuestionsFilter {
  readonly status?: UserQuestionStatus | readonly UserQuestionStatus[]
  readonly agentId?: string
  readonly limit?: number
}

export interface DefaultRunChannels {
  readonly findings: ChannelRecord
  readonly deadEnds: ChannelRecord
  readonly global: ChannelRecord
  readonly rootScoped: ChannelRecord
}

export interface CreateRunInput {
  readonly id?: string
  readonly prompt: string
  readonly mode: RunMode
  readonly workspaceMode?: RunWorkspaceMode
  readonly rootPath: string
  readonly baseCommit?: string | null
  readonly status?: RunStatus
  readonly branchFactor: number
  readonly maxDepth: number
  readonly maxAgents: number
  readonly maxConcurrent: number
  readonly verifyCmd?: string | null
  readonly verifyMode?: VerifyMode | null
  readonly verifyDirection?: VerifyDirection | null
  readonly targetScore?: number | null
  readonly config?: Readonly<Record<string, unknown>>
}

export interface CreateRunResult {
  readonly run: RunRecord
  readonly channels: DefaultRunChannels
}

export interface UpdateRunConfigInput {
  readonly branchFactor?: number
  readonly maxDepth?: number
  readonly maxAgents?: number
  readonly maxConcurrent?: number
  readonly verifyCmd?: string | null
  readonly verifyMode?: VerifyMode | null
  readonly verifyDirection?: VerifyDirection | null
  readonly targetScore?: number | null
  readonly config?: Readonly<Record<string, unknown>>
}

export interface CreateAgentInput {
  readonly id?: string
  readonly runId: string
  readonly parentId?: string | null
  readonly depth: number
  readonly role?: AgentRole
  readonly specialization?: AgentSpecialization | null
  readonly turnBudget?: number | null
  readonly hypothesis: string
  readonly angle: string
  readonly profileName: string
  readonly harness: string
  readonly model?: string | null
  readonly status?: AgentStatus
  readonly cliSessionId?: string | null
  readonly workspacePath: string
  readonly scopedChannelId?: string | null
}

export interface ListAgentsFilter {
  readonly status?: AgentStatus | readonly AgentStatus[]
  readonly role?: AgentRole
  readonly specialization?: AgentSpecialization
  readonly parentId?: string | null
  readonly depth?: number
}

export interface TransitionAgentStatusOptions {
  readonly expectedStatus?: AgentStatus | readonly AgentStatus[]
  readonly force?: boolean
  readonly cliSessionId?: string | null
  readonly scopedChannelId?: string | null
}

export interface AgentUsageDelta {
  readonly turns?: number
  readonly tokensIn?: number
  readonly tokensOut?: number
  readonly costUsd?: number
}

export interface ResetOrphanedAgentsOptions {
  readonly excludeAgentIds?: readonly string[]
  readonly recordEvent?: boolean
}

export interface ResetOrphanedAgentsResult {
  readonly runId: string
  readonly resetAgentIds: readonly string[]
  readonly resetAgents: readonly AgentRecord[]
}

export interface CreateChannelInput {
  readonly id?: string
  readonly runId: string
  readonly kind: ChannelKind
  readonly name: string
  readonly ownerAgentId?: string | null
}

export interface PostMessageInput {
  readonly runId: string
  readonly channelId: string
  readonly senderAgentId?: string | null
  readonly senderLabel: string
  readonly body: string
  readonly metadata?: Readonly<Record<string, unknown>> | null
  readonly markReadForSender?: boolean
}

export interface ReadMessagesOptions {
  readonly agentId: string
  readonly channelId?: string
  readonly unreadOnly?: boolean
  readonly limit?: number
  readonly advanceWatermark?: boolean
}

export interface ReadMessagesResult {
  readonly messages: readonly MessageRecord[]
  readonly watermarks: Readonly<Record<string, number>>
}

export interface CreateProposalInput {
  readonly id?: string
  readonly runId: string
  readonly agentId: string
  readonly sourceAgentId?: string | null
  readonly summary: string
  readonly artifacts?: readonly string[]
}

export interface RecordVerifierResultInput {
  readonly exitCode: number
  readonly score?: number | null
  readonly output?: string | null
}

export interface RecordCriticVerdictInput {
  readonly criticAgentId: string
  readonly verdict: CriticVerdict
  readonly feedback?: string | null
}

export interface ListProposalsFilter {
  readonly agentId?: string
  readonly criticVerdict?: CriticVerdict
  readonly humanDecision?: HumanDecision
}

export interface AppendEventInput {
  readonly runId: string
  readonly agentId?: string | null
  readonly kind: string
  readonly payload?: Readonly<Record<string, unknown>>
}

export interface ListEventsOptions {
  readonly afterId?: number
  readonly agentId?: string
  readonly kind?: string
  readonly limit?: number
}
