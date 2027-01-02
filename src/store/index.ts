import type { DatabaseSync } from 'node:sqlite'
import {
  completeAgentSubtree,
  countActiveAgentsByRun,
  countAgentsByRun,
  createAgent,
  getAgent,
  getAgentAncestors,
  getAgentChildren,
  getAgentDescendants,
  isAgentDescendant,
  listAgentsByRun,
  pruneAgentSubtree,
  recordAgentUsage,
  resetOrphanedRunningAgents,
  touchAgentActivity,
  transitionAgentStatus,
  updateAgentScopedChannel,
  updateAgentSession,
} from '@/store/agent-repo'
import {
  getElite,
  getEliteByNiche,
  getElitesByIds,
  getSeededEliteAgentIdsForAgent,
  getSeededEliteIdsForAgent,
  hasEliteInRunHistory,
  listElitesByRun,
  resolveSeededElitesForAgent,
  upsertElite,
} from '@/store/archive-repo'
import {
  advanceMessageReadWatermark,
  countUnreadMentionsForAgents,
  countUnreadMessages,
  createChannel,
  createScopedChannelForParent,
  getChannel,
  getChannelByName,
  getChannelsByRun,
  getMessageReadWatermark,
  getSubscribedChannelsForAgent,
  listChannelMessages,
  listUnreadChannelMessages,
  listUnreadCrossBranchMentions,
  markChannelMessagesFolded,
  postMessage,
  readMessages,
  setChannelOwner,
  type MarkMessagesFoldedOptions,
  type UnreadChannelMessage,
  type UnreadCrossBranchMention,
} from '@/store/channel-message-repo'
import {
  getDatabasePragmas,
  openDatabase,
  withTransaction,
  type DatabasePragmaState,
  type OpenDatabaseOptions,
  type TransactionMode,
} from '@/store/database'
import { getAppliedMigrations, getCurrentSchemaVersion } from '@/store/migrations'
import {
  appendEvent,
  createProposal,
  getBestVerifiedProposal,
  getProposal,
  listEvents,
  listProposalsByRun,
  recordProposalCriticVerdict,
  recordProposalHumanDecision,
  recordProposalVerifierResult,
} from '@/store/proposal-event-repo'
import type { RunDirectory } from '@/store/run-dir'
import {
  createRunWithDefaultChannels,
  getRun,
  listRuns,
  setRunWinnerProposal,
  updateRunConfig,
  updateRunStatus,
} from '@/store/run-repo'
import {
  answerUserQuestion,
  autoProceedUserQuestion,
  createUserQuestion,
  dismissPendingUserQuestions,
  dismissUserQuestion,
  getPendingUserQuestion,
  getUserQuestion,
  listUserQuestionsByRun,
} from '@/store/user-question-repo'
import type {
  AgentRecord,
  AgentStatus,
  AgentUsageDelta,
  AppendEventInput,
  ChannelKind,
  ChannelRecord,
  Clock,
  CreateAgentInput,
  CreateChannelInput,
  CreateProposalInput,
  CreateRunInput,
  CreateRunResult,
  CreateUserQuestionInput,
  CreateUserQuestionResult,
  EliteRecord,
  EventRecord,
  HumanDecision,
  ListAgentsFilter,
  ListElitesFilter,
  ListEventsOptions,
  ListProposalsFilter,
  ListUserQuestionsFilter,
  MessageReadRecord,
  MessageRecord,
  PostMessageInput,
  ProposalRecord,
  ReadMessagesOptions,
  ReadMessagesResult,
  RecordCriticVerdictInput,
  RecordVerifierResultInput,
  ResetOrphanedAgentsOptions,
  ResetOrphanedAgentsResult,
  RunRecord,
  RunStatus,
  SchemaMigrationRecord,
  TransitionAgentStatusOptions,
  UpdateRunConfigInput,
  UpsertEliteInput,
  UpsertEliteResult,
  UserQuestionRecord,
  VerifyDirection,
} from '@/store/types'

export class SprawlStore implements Disposable {
  readonly db: DatabaseSync
  readonly dbPath: string
  readonly runDir: RunDirectory | null
  private readonly clock: Clock | undefined

  constructor(
    db: DatabaseSync,
    dbPath: string,
    options: { readonly runDir?: RunDirectory; readonly clock?: Clock } = {},
  ) {
    this.db = db
    this.dbPath = dbPath
    this.runDir = options.runDir ?? null
    this.clock = options.clock
  }

  static open(dbPath: string, options: OpenDatabaseOptions = {}): SprawlStore {
    const db = openDatabase(dbPath, options)
    return new SprawlStore(db, dbPath, options.clock ? { clock: options.clock } : {})
  }

  static openForRunDir(runDir: RunDirectory, options: OpenDatabaseOptions = {}): SprawlStore {
    if (!options.readOnly) {
      runDir.ensure()
    }
    const db = openDatabase(runDir.stateDbPath, options)
    return new SprawlStore(db, runDir.stateDbPath, {
      runDir,
      ...(options.clock ? { clock: options.clock } : {}),
    })
  }

  get isOpen(): boolean {
    return this.db.isOpen
  }

  close(): void {
    if (this.db.isOpen) {
      this.db.close()
    }
  }

  [Symbol.dispose](): void {
    this.close()
  }

  getPragmas(): DatabasePragmaState {
    return getDatabasePragmas(this.db)
  }

  getAppliedMigrations(): SchemaMigrationRecord[] {
    return getAppliedMigrations(this.db)
  }

  getSchemaVersion(): number {
    return getCurrentSchemaVersion(this.db)
  }

  transaction<T>(fn: () => T, mode: TransactionMode = 'IMMEDIATE'): T {
    return withTransaction(this.db, fn, mode)
  }

  createRun(input: CreateRunInput): CreateRunResult {
    return createRunWithDefaultChannels(this.db, input, this.clock)
  }

  getRun(runId: string): RunRecord | null {
    return getRun(this.db, runId)
  }

  listRuns(options?: { readonly status?: RunStatus }): RunRecord[] {
    return listRuns(this.db, options)
  }

  updateRunStatus(runId: string, status: RunStatus): RunRecord {
    return updateRunStatus(this.db, runId, status, this.clock)
  }

  updateRunConfig(runId: string, input: UpdateRunConfigInput): RunRecord {
    return updateRunConfig(this.db, runId, input, this.clock)
  }

  setRunWinnerProposal(runId: string, proposalId: string | null): RunRecord {
    return setRunWinnerProposal(this.db, runId, proposalId, this.clock)
  }

  createAgent(input: CreateAgentInput): AgentRecord {
    return createAgent(this.db, input, this.clock)
  }

  getAgent(agentId: string): AgentRecord | null {
    return getAgent(this.db, agentId)
  }

  listAgents(runId: string, filter?: ListAgentsFilter): AgentRecord[] {
    return listAgentsByRun(this.db, runId, filter)
  }

  countAgents(runId: string, filter?: ListAgentsFilter): number {
    return countAgentsByRun(this.db, runId, filter)
  }

  countActiveAgents(runId: string, filter?: Omit<ListAgentsFilter, 'status'>): number {
    return countActiveAgentsByRun(this.db, runId, filter)
  }

  transitionAgentStatus(
    agentId: string,
    nextStatus: AgentStatus,
    options?: TransitionAgentStatusOptions,
  ): AgentRecord {
    return transitionAgentStatus(this.db, agentId, nextStatus, options, this.clock)
  }

  updateAgentSession(agentId: string, cliSessionId: string | null): AgentRecord {
    return updateAgentSession(this.db, agentId, cliSessionId, this.clock)
  }

  updateAgentScopedChannel(agentId: string, scopedChannelId: string | null): AgentRecord {
    return updateAgentScopedChannel(this.db, agentId, scopedChannelId, this.clock)
  }

  recordAgentUsage(agentId: string, delta: AgentUsageDelta): AgentRecord {
    return recordAgentUsage(this.db, agentId, delta, this.clock)
  }

  touchAgentActivity(agentId: string): AgentRecord {
    return touchAgentActivity(this.db, agentId, this.clock)
  }

  getAgentChildren(parentId: string): AgentRecord[] {
    return getAgentChildren(this.db, parentId)
  }

  getAgentAncestors(agentId: string): AgentRecord[] {
    return getAgentAncestors(this.db, agentId)
  }

  getAgentDescendants(agentId: string): AgentRecord[] {
    return getAgentDescendants(this.db, agentId)
  }

  isAgentDescendant(ancestorId: string, candidateDescendantId: string): boolean {
    return isAgentDescendant(this.db, ancestorId, candidateDescendantId)
  }

  pruneAgentSubtree(parentId: string, targetChildId: string): AgentRecord[] {
    return pruneAgentSubtree(this.db, parentId, targetChildId, this.clock)
  }

  completeAgentSubtree(targetAgentId: string): AgentRecord[] {
    return completeAgentSubtree(this.db, targetAgentId, this.clock)
  }

  resetOrphanedRunningAgents(
    runId: string,
    options?: ResetOrphanedAgentsOptions,
  ): ResetOrphanedAgentsResult {
    return resetOrphanedRunningAgents(this.db, runId, options, this.clock)
  }

  createChannel(input: CreateChannelInput): ChannelRecord {
    return createChannel(this.db, input, this.clock)
  }

  createScopedChannelForParent(runId: string, parentAgentId: string, name?: string): ChannelRecord {
    return createScopedChannelForParent(this.db, runId, parentAgentId, name, this.clock)
  }

  setChannelOwner(channelId: string, ownerAgentId: string | null): ChannelRecord {
    return setChannelOwner(this.db, channelId, ownerAgentId)
  }

  getChannel(channelId: string): ChannelRecord | null {
    return getChannel(this.db, channelId)
  }

  getChannelByName(runId: string, name: string): ChannelRecord | null {
    return getChannelByName(this.db, runId, name)
  }

  getChannelsByRun(runId: string, kind?: ChannelKind): ChannelRecord[] {
    return getChannelsByRun(this.db, runId, kind)
  }

  getSubscribedChannelsForAgent(agentId: string): ChannelRecord[] {
    return getSubscribedChannelsForAgent(this.db, agentId)
  }

  getMessageReadWatermark(agentId: string, channelId: string): number {
    return getMessageReadWatermark(this.db, agentId, channelId)
  }

  advanceMessageReadWatermark(
    agentId: string,
    channelId: string,
    lastReadMessageId: number,
  ): MessageReadRecord {
    return advanceMessageReadWatermark(this.db, agentId, channelId, lastReadMessageId)
  }

  postChannelMessage(input: PostMessageInput): MessageRecord {
    return postMessage(this.db, input, this.clock)
  }

  countUnreadMessages(agentId: string, channelId?: string): number {
    return countUnreadMessages(this.db, agentId, channelId)
  }

  readMessages(options: ReadMessagesOptions): ReadMessagesResult {
    return readMessages(this.db, options)
  }

  listChannelMessages(runId: string, channelId: string): MessageRecord[] {
    return listChannelMessages(this.db, runId, channelId)
  }

  listUnreadChannelMessages(
    agentId: string,
    options?: {
      readonly excludeDeadEnds?: boolean
      readonly excludeNonWake?: boolean
      readonly excludeFolded?: boolean
    },
  ): UnreadChannelMessage[] {
    return listUnreadChannelMessages(this.db, agentId, options)
  }

  markMessagesFolded(options: MarkMessagesFoldedOptions): number[] {
    return markChannelMessagesFolded(this.db, options)
  }

  countUnreadMentionsForAgents(runId: string, agentIds: readonly string[]): Map<string, number> {
    return countUnreadMentionsForAgents(this.db, runId, agentIds)
  }

  listUnreadCrossBranchMentions(
    runId: string,
    options?: { readonly agentId?: string },
  ): UnreadCrossBranchMention[] {
    return listUnreadCrossBranchMentions(this.db, runId, options)
  }

  createProposal(input: CreateProposalInput): ProposalRecord {
    return createProposal(this.db, input, this.clock)
  }

  getProposal(proposalId: string): ProposalRecord | null {
    return getProposal(this.db, proposalId)
  }

  listProposals(runId: string, filter?: ListProposalsFilter): ProposalRecord[] {
    return listProposalsByRun(this.db, runId, filter)
  }

  recordProposalVerifierResult(
    proposalId: string,
    input: RecordVerifierResultInput,
  ): ProposalRecord {
    return recordProposalVerifierResult(this.db, proposalId, input, this.clock)
  }

  recordProposalCriticVerdict(proposalId: string, input: RecordCriticVerdictInput): ProposalRecord {
    return recordProposalCriticVerdict(this.db, proposalId, input, this.clock)
  }

  recordProposalHumanDecision(proposalId: string, decision: HumanDecision): ProposalRecord {
    return recordProposalHumanDecision(this.db, proposalId, decision, this.clock)
  }

  getBestVerifiedProposal(runId: string, direction: VerifyDirection): ProposalRecord | null {
    return getBestVerifiedProposal(this.db, runId, direction)
  }

  appendEvent(input: AppendEventInput): EventRecord {
    return appendEvent(this.db, input, this.clock)
  }

  listEvents(runId: string, options?: ListEventsOptions): EventRecord[] {
    return listEvents(this.db, runId, options)
  }

  upsertElite(input: UpsertEliteInput): UpsertEliteResult {
    return upsertElite(this.db, input, this.clock)
  }

  getElite(eliteId: string): EliteRecord | null {
    return getElite(this.db, eliteId)
  }

  getEliteByNiche(runId: string, niche: string): EliteRecord | null {
    return getEliteByNiche(this.db, runId, niche)
  }

  getElitesByIds(runId: string, eliteIds: readonly string[]): EliteRecord[] {
    return getElitesByIds(this.db, runId, eliteIds)
  }

  listElites(runId: string, filter?: ListElitesFilter): EliteRecord[] {
    return listElitesByRun(this.db, runId, filter)
  }

  hasEliteInRunHistory(runId: string, eliteId: string): boolean {
    return hasEliteInRunHistory(this.db, runId, eliteId)
  }

  getSeededEliteIdsForAgent(runId: string, agentId: string): string[] {
    return getSeededEliteIdsForAgent(this.db, runId, agentId)
  }

  resolveSeededElitesForAgent(runId: string, agentId: string): EliteRecord[] {
    return resolveSeededElitesForAgent(this.db, runId, agentId)
  }

  getSeededEliteAgentIdsForAgent(runId: string, agentId: string): string[] {
    return getSeededEliteAgentIdsForAgent(this.db, runId, agentId)
  }

  createUserQuestion(input: CreateUserQuestionInput): CreateUserQuestionResult {
    return createUserQuestion(this.db, input, this.clock)
  }

  getUserQuestion(questionId: string): UserQuestionRecord | null {
    return getUserQuestion(this.db, questionId)
  }

  getPendingUserQuestion(runId: string): UserQuestionRecord | null {
    return getPendingUserQuestion(this.db, runId)
  }

  listUserQuestions(runId: string, filter?: ListUserQuestionsFilter): UserQuestionRecord[] {
    return listUserQuestionsByRun(this.db, runId, filter)
  }

  answerUserQuestion(questionId: string, answer: string): UserQuestionRecord {
    return answerUserQuestion(this.db, questionId, answer, this.clock)
  }

  autoProceedUserQuestion(questionId: string, assumption: string): UserQuestionRecord {
    return autoProceedUserQuestion(this.db, questionId, assumption, this.clock)
  }

  dismissUserQuestion(questionId: string): UserQuestionRecord | null {
    return dismissUserQuestion(this.db, questionId, this.clock)
  }

  dismissPendingUserQuestions(runId: string): UserQuestionRecord[] {
    return dismissPendingUserQuestions(this.db, runId, this.clock)
  }
}

export * from '@/store/agent-repo'
export * from '@/store/archive-repo'
export * from '@/store/channel-message-repo'
export * from '@/store/database'
export * from '@/store/dead-ends'
export * from '@/store/falsifier'
export * from '@/store/findings-checkpoint'
export * from '@/store/memory'
export * from '@/store/mentions'
export * from '@/store/migrations'
export * from '@/store/proposal-event-repo'
export * from '@/store/row-mappers'
export * from '@/store/run-dir'
export * from '@/store/run-repo'
export * from '@/store/types'
export * from '@/store/user-question-repo'
