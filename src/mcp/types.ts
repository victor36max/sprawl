import { z } from 'zod'
import type { DeadEndOverrideRecord } from '@/store/dead-ends'
import {
  STRUCTURED_FALSIFICATION_VERDICTS,
  type StructuredFalsificationMetadata,
} from '@/store/falsifier'
import {
  PROJECT_MEMORY_ENTRY_KINDS,
  type ForgetProjectFactResult,
  type ProjectMemoryEntry,
  type ProjectMemoryPaths,
  type RememberProjectFactResult,
} from '@/store/memory'
import {
  AGENT_SPECIALIZATIONS,
  type AgentRecord,
  type AgentSpecialization,
  type ChannelKind,
  type ChannelRecord,
  type EliteRecord,
  type MessageRecord,
  type ProposalRecord,
  type RunRecord,
  type UserQuestionRecord,
} from '@/store/types'
import type {
  ApplyPatchToAgentWorkspaceOptions,
  ApplyPatchToWorktreeResult,
  BranchFilePreview,
  CherryPickAgentSandboxOptions,
  CherryPickAgentSharedOptions,
  CherryPickFilesResult,
  CherryPickSharedBranchResult,
  InspectAgentPatchOptions,
  InspectAgentSandboxOptions,
  InspectAgentSharedOptions,
  ParentSnapshotResult,
  SandboxBranchFileInfo,
  SandboxBranchInspectionResult,
  SharedBranchFileInfo,
  SharedBranchInspectionResult,
  WorkspaceDiffStats,
  WorktreePatchInspectionResult,
} from '@/workspace/index'

export const MCP_TOOL_NAMES = [
  'post_message',
  'read_messages',
  'spawn_children',
  'prune_branch',
  'complete_branch',
  'propose_solution',
  'inspect_branch',
  'cherry_pick_branch',
  'remember_fact',
  'forget_fact',
  'record_elite',
  'list_elites',
  'ask_user',
] as const

export type McpToolName = (typeof MCP_TOOL_NAMES)[number]

/**
 * Formats Zod validation issues into a single human-readable error message.
 */
export function formatZodIssues(
  issues: readonly { path: readonly PropertyKey[]; message: string }[],
): string {
  return issues
    .map((issue) => {
      const path = issue.path.map(String).join('.')
      return path.length > 0 ? `${path}: ${issue.message}` : issue.message
    })
    .join('; ')
}

export const LOGICAL_CHANNEL_NAMES = [
  'scoped',
  'children',
  'findings',
  'dead-ends',
  'global',
] as const

export type LogicalChannelName = (typeof LOGICAL_CHANNEL_NAMES)[number]

/**
 * Logical channel targets accepted by `post_message` across both MCP and `sprawl-ctl`.
 * Intentionally includes `global` / `#global` for 1:1 parity with `sprawl-ctl post-message`
 * (Architecture & Contracts §2) via the shared `SprawlToolService`.
 */
export const POST_MESSAGE_CHANNEL_INPUT = z.enum([
  'scoped',
  'children',
  'findings',
  'dead-ends',
  'dead_ends',
  'global',
  '#findings',
  '#dead-ends',
  '#global',
])

export const FALSIFICATION_VERDICT_SCHEMA = z.enum(STRUCTURED_FALSIFICATION_VERDICTS)

export const postMessageInputSchema = z.object({
  channel: POST_MESSAGE_CHANNEL_INPUT,
  body: z.string().trim().min(1, 'body must be non-empty'),
  to: z.array(z.string().trim().min(1, 'to entries must be non-empty')).optional(),
  root_cause: z.string().trim().min(1, 'root_cause must be non-empty').optional(),
  evidence: z.string().trim().min(1, 'evidence must be non-empty').optional(),
  reopen_if: z.string().trim().min(1, 'reopen_if must be non-empty').optional(),
  verdict: FALSIFICATION_VERDICT_SCHEMA.optional(),
  repro_command: z.string().trim().min(1, 'repro_command must be non-empty').optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type PostMessageToolInput = z.infer<typeof postMessageInputSchema>

export const readMessagesInputSchema = z.object({
  channel: z.string().trim().min(1).optional(),
  unread_only: z.boolean().optional(),
  limit: z.number().int().positive().optional(),
})

export type ReadMessagesToolInput = z.infer<typeof readMessagesInputSchema>

export const CHILD_SPECIALIZATION_SCHEMA = z.enum(AGENT_SPECIALIZATIONS)

export type ChildSpecialization = AgentSpecialization

export const spawnChildSpecSchema = z
  .object({
    hypothesis: z.string(),
    angle: z.string(),
    kind: CHILD_SPECIALIZATION_SCHEMA.optional(),
    max_turns: z.number().int().positive().optional(),
    profile: z.string().trim().min(1).optional(),
    capability: z.string().trim().min(1).optional(),
    challenge_agent_id: z.string().trim().min(1).optional(),
    seed_elite_ids: z
      .array(z.string().trim().min(1, 'seed_elite_ids entries must be non-empty'))
      .optional(),
    override_dead_end_id: z
      .union([z.number().int().positive(), z.string().trim().min(1)])
      .optional(),
    override_reason: z.string().optional(),
  })
  .superRefine((child, ctx) => {
    if (child.challenge_agent_id !== undefined && child.kind !== 'falsifier') {
      ctx.addIssue({
        code: 'custom',
        path: ['challenge_agent_id'],
        message: 'challenge_agent_id is only supported when kind is "falsifier"',
      })
    }
  })

export type SpawnChildSpec = z.infer<typeof spawnChildSpecSchema>

export const spawnChildrenInputSchema = z.object({
  children: z.array(spawnChildSpecSchema),
})

export type SpawnChildrenToolInput = z.infer<typeof spawnChildrenInputSchema>

export const pruneBranchInputSchema = z.object({
  child_agent_id: z.string().trim().min(1, 'child_agent_id must be non-empty'),
  reason: z.string().trim().min(1, 'reason must be non-empty'),
  root_cause: z.string().trim().min(1, 'root_cause must be non-empty').optional(),
  evidence: z.string().trim().min(1, 'evidence must be non-empty').optional(),
  reopen_if: z.string().trim().min(1, 'reopen_if must be non-empty').optional(),
})

export type PruneBranchToolInput = z.infer<typeof pruneBranchInputSchema>

export const completeBranchInputSchema = z.object({
  child_agent_id: z.string().trim().min(1, 'child_agent_id must be non-empty').optional(),
  summary: z.string().trim().min(1, 'summary must be non-empty').optional(),
  artifacts: z.array(z.string().trim().min(1, 'artifacts entries must be non-empty')).optional(),
  publish: z.boolean().optional(),
  verdict: FALSIFICATION_VERDICT_SCHEMA.optional(),
  repro_command: z.string().trim().min(1, 'repro_command must be non-empty').optional(),
  evidence: z.string().trim().min(1, 'evidence must be non-empty').optional(),
})

export type CompleteBranchToolInput = z.infer<typeof completeBranchInputSchema>

export const proposeSolutionInputSchema = z.object({
  summary: z.string().trim().min(1, 'summary must be non-empty'),
  artifacts: z.array(z.string().trim().min(1)).optional(),
  source_agent_id: z.string().trim().min(1, 'source_agent_id must be non-empty').optional(),
})

export type ProposeSolutionToolInput = z.infer<typeof proposeSolutionInputSchema>

export const inspectBranchInputSchema = z.object({
  agent_id: z.string().trim().min(1, 'agent_id must be non-empty'),
  paths: z.array(z.string().trim().min(1, 'paths entries must be non-empty')).optional(),
  stat_only: z.boolean().optional(),
  max_bytes: z.number().int().positive().max(1_048_576).optional(),
})

export type InspectBranchToolInput = z.infer<typeof inspectBranchInputSchema>

export const cherryPickBranchInputSchema = z.object({
  source_agent_id: z.string().trim().min(1, 'source_agent_id must be non-empty'),
  paths: z.array(z.string().trim().min(1, 'paths entries must be non-empty')).optional(),
  dry_run: z.boolean().optional(),
  overwrite: z.boolean().optional(),
})

export type CherryPickBranchToolInput = z.infer<typeof cherryPickBranchInputSchema>

export const PROJECT_MEMORY_KIND_SCHEMA = z.enum(PROJECT_MEMORY_ENTRY_KINDS)

export const rememberFactInputSchema = z
  .object({
    kind: PROJECT_MEMORY_KIND_SCHEMA,
    summary: z.string().trim().min(1, 'summary must be non-empty'),
    root_cause: z.string().trim().min(1, 'root_cause must be non-empty').optional(),
    evidence: z.string().trim().min(1, 'evidence must be non-empty').optional(),
    reopen_if: z.string().trim().min(1, 'reopen_if must be non-empty').optional(),
    paths: z.array(z.string().trim().min(1, 'paths entries must be non-empty')).optional(),
  })
  .superRefine((input, ctx) => {
    if (input.kind === 'invariant') {
      if (input.root_cause !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['root_cause'],
          message: 'root_cause is only supported when kind is "dead_end"',
        })
      }
      if (input.reopen_if !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['reopen_if'],
          message: 'reopen_if is only supported when kind is "dead_end"',
        })
      }
    }
  })

export type RememberFactToolInput = z.infer<typeof rememberFactInputSchema>

export const forgetFactInputSchema = z.object({
  id: z.string().trim().min(1, 'id must be non-empty'),
})

export type ForgetFactToolInput = z.infer<typeof forgetFactInputSchema>

export const listMemoryInputSchema = z.object({
  include_expired: z.boolean().optional(),
})

export type ListMemoryToolInput = z.infer<typeof listMemoryInputSchema>

export const recordEliteInputSchema = z.object({
  agent_id: z.string().trim().min(1, 'agent_id must be non-empty'),
  niche: z
    .string()
    .trim()
    .min(1, 'niche must be non-empty')
    .max(120, 'niche must be at most 120 characters'),
  summary: z.string().trim().min(1, 'summary must be non-empty'),
  evidence: z.string().trim().min(1, 'evidence must be non-empty'),
  score: z.number().finite('score must be a finite number').optional(),
  parent_elite_ids: z
    .array(z.string().trim().min(1, 'parent_elite_ids entries must be non-empty'))
    .optional(),
})

export type RecordEliteToolInput = z.infer<typeof recordEliteInputSchema>

export const listElitesInputSchema = z.object({
  niche: z.string().trim().min(1, 'niche must be non-empty').optional(),
  limit: z.number().int().positive('limit must be a positive integer').optional(),
})

export type ListElitesToolInput = z.infer<typeof listElitesInputSchema>

export const userQuestionOptionSchema = z.object({
  label: z.string().trim().min(1, 'option label must be non-empty'),
  description: z.string().trim().min(1, 'option description must be non-empty').optional(),
})

export type UserQuestionOptionInput = z.infer<typeof userQuestionOptionSchema>

export const askUserInputSchema = z.object({
  question: z.string().trim().min(1, 'question must be non-empty'),
  context: z.string().trim().min(1, 'context must be non-empty').optional(),
  options: z
    .array(userQuestionOptionSchema)
    .min(2, 'options must include between 2 and 6 choices')
    .max(6, 'options must include between 2 and 6 choices')
    .optional(),
  default_if_headless: z.string().trim().min(1, 'default_if_headless must be non-empty').optional(),
})

export type AskUserToolInput = z.infer<typeof askUserInputSchema>

export type McpToolErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'AGENT_NOT_ACTIVE'
  | 'CHANNEL_ACCESS_DENIED'
  | 'BRANCH_FACTOR_MISMATCH'
  | 'MAX_DEPTH_EXCEEDED'
  | 'MAX_AGENTS_EXCEEDED'
  | 'DIVERSITY_VIOLATION'
  | 'INVALID_PROFILE'
  | 'OWNERSHIP_VIOLATION'
  | 'ROLE_PERMISSION_DENIED'
  | 'INTERNAL_ERROR'

export class McpToolError extends Error {
  readonly code: McpToolErrorCode
  readonly details: Readonly<Record<string, unknown>> | undefined

  constructor(
    code: McpToolErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'McpToolError'
    this.code = code
    this.details = details
  }

  toJSON(): {
    readonly code: McpToolErrorCode
    readonly message: string
    readonly details?: Readonly<Record<string, unknown>>
  } {
    return {
      code: this.code,
      message: this.message,
      ...(this.details !== undefined ? { details: this.details } : {}),
    }
  }
}

export function normalizeMcpToolError(error: unknown): McpToolError {
  if (error instanceof McpToolError) {
    return error
  }
  if (error instanceof Error) {
    return new McpToolError('INTERNAL_ERROR', error.message, undefined, { cause: error })
  }
  return new McpToolError('INTERNAL_ERROR', String(error))
}

export interface HarnessPoolProfile {
  readonly name: string
  readonly harness: string
  readonly model?: string | null
  readonly capabilities?: readonly string[]
}

export interface DiversityOverlapWarning {
  readonly kind: 'sibling_overlap' | 'existing_child_overlap' | 'dead_end_overlap'
  readonly childIndex: number
  readonly otherIndex?: number
  readonly otherAgentId?: string
  readonly deadEndId?: string
  readonly field: 'combined' | 'hypothesis' | 'angle'
  readonly similarity: number
  readonly sharedTargets?: readonly string[]
  readonly message: string
}

export interface ToolExecutionContext {
  readonly runId: string
  readonly agentId: string
}

export interface MessageWithChannel extends MessageRecord {
  readonly channelName: string
  readonly channelKind: ChannelKind
}

export interface PostMessageToolResult {
  readonly message: MessageRecord
  readonly channel: {
    readonly id: string
    readonly name: string
    readonly kind: ChannelKind
  }
  readonly wakeCandidateAgentIds: readonly string[]
}

export interface ReadMessagesToolResult {
  readonly messages: readonly MessageWithChannel[]
  readonly watermarks: Readonly<Record<string, number>>
  readonly unreadOnly: boolean
}

export interface SpawnChildrenToolResult {
  readonly parent: AgentRecord
  readonly scopedChannel: ChannelRecord
  readonly children: readonly AgentRecord[]
  readonly remainingAgentBudget: number
  readonly deadEndOverrides?: readonly DeadEndOverrideRecord[]
  readonly diversityWarnings?: readonly DiversityOverlapWarning[]
}

export interface PruneBranchToolResult {
  readonly targetAgentId: string
  readonly prunedAgents: readonly AgentRecord[]
  readonly deadEndsMessage: MessageRecord | null
  readonly alreadyPruned: boolean
  readonly reason: string
}

export interface BranchFoldWorkspaceSummary {
  readonly workspaceMode: RunRecord['workspaceMode']
  readonly filesChanged: number
  readonly insertions?: number
  readonly deletions?: number
  readonly changedFiles: readonly string[]
  readonly createdFiles?: readonly string[]
  readonly modifiedFiles?: readonly string[]
}

export interface CompleteBranchToolResult {
  readonly targetAgentId: string
  readonly completedAgents: readonly AgentRecord[]
  readonly alreadyCompleted: boolean
  readonly summary: string | null
  readonly artifacts: readonly string[]
  readonly published: boolean
  readonly foldMessage: MessageRecord | null
  readonly publishedFindingsMessage: MessageRecord | null
  readonly foldedMessageCount: number
  readonly workspaceSummary: BranchFoldWorkspaceSummary | null
  readonly falsification?: StructuredFalsificationMetadata
}

export interface ProposeSolutionToolResult {
  readonly proposal: ProposalRecord
}

export interface InspectWorktreeBranchToolResult {
  readonly agentId: string
  readonly workspaceMode: 'worktree'
  readonly workspacePath: string
  readonly statOnly: boolean
  readonly diffStats: WorkspaceDiffStats
  readonly patch: string | null
  readonly truncated: boolean
  readonly totalBytes: number
}

export interface InspectSandboxBranchToolResult {
  readonly agentId: string
  readonly workspaceMode: 'sandbox'
  readonly workspacePath: string
  readonly statOnly: boolean
  readonly files: readonly SandboxBranchFileInfo[]
  readonly previews: readonly BranchFilePreview[]
  readonly skippedBinaryPaths: readonly string[]
  readonly truncated: boolean
  readonly totalPreviewBytes: number
}

export interface InspectSharedBranchToolResult {
  readonly agentId: string
  readonly workspaceMode: 'shared'
  readonly workspacePath: string
  readonly statOnly: boolean
  readonly files: readonly SharedBranchFileInfo[]
  readonly previews: readonly BranchFilePreview[]
  readonly skippedBinaryPaths: readonly string[]
  readonly truncated: boolean
  readonly totalPreviewBytes: number
  readonly sharedInPlace: true
}

export type InspectBranchToolResult =
  | InspectWorktreeBranchToolResult
  | InspectSandboxBranchToolResult
  | InspectSharedBranchToolResult

export interface CherryPickBranchToolResult {
  readonly sourceAgentId: string
  readonly targetAgentId: string
  readonly workspaceMode: RunRecord['workspaceMode']
  readonly applied: boolean
  readonly dryRun: boolean
  readonly conflict: boolean
  readonly appliedPaths: readonly string[]
  readonly skippedPaths: readonly string[]
  readonly conflictingPaths: readonly string[]
  readonly conflictingHunks: readonly string[]
  readonly sharedInPlace: boolean
  readonly message: string
  readonly errorOutput?: string
}

export type RememberFactToolResult = RememberProjectFactResult

export type ForgetFactToolResult = ForgetProjectFactResult

export interface ListMemoryToolResult {
  readonly rootPath: string
  readonly paths: ProjectMemoryPaths
  readonly exists: boolean
  readonly entries: readonly ProjectMemoryEntry[]
  readonly totalEntries: number
  readonly activeCount: number
  readonly expiredCount: number
  readonly newlyExpiredIds: readonly string[]
}

export interface RecordEliteToolResult {
  readonly elite: EliteRecord
  readonly replaced: EliteRecord | null
  readonly updated: boolean
  readonly workspaceMode: RunRecord['workspaceMode']
  readonly snapshotCaptured: boolean
}

export interface ListElitesToolResult {
  readonly elites: readonly EliteRecord[]
  readonly totalCount: number
}

export interface AskUserWaitingToolResult {
  readonly status: 'waiting_for_user'
  readonly question_id: string
  readonly message: string
  readonly superseded_question_ids?: readonly string[]
}

export interface AskUserHeadlessToolResult {
  readonly status: 'headless_auto_proceed'
  readonly question_id: string
  readonly assumption: string
}

export type AskUserToolResult = AskUserWaitingToolResult | AskUserHeadlessToolResult

export interface UserQuestionRequestedEvent {
  readonly runId: string
  readonly agentId: string
  readonly question: UserQuestionRecord
  readonly autoProceeded: boolean
  readonly supersededQuestionIds: readonly string[]
}

export interface BranchCherryPickedEvent {
  readonly runId: string
  readonly sourceAgentId: string
  readonly targetAgentId: string
  readonly workspaceMode: RunRecord['workspaceMode']
  readonly paths: readonly string[]
  readonly overwrite: boolean
}

export interface MessagePostedEvent {
  readonly runId: string
  readonly agentId: string
  readonly channel: ChannelRecord
  readonly message: MessageRecord
  readonly wakeCandidateAgentIds: readonly string[]
}

export interface ChildrenSpawnedEvent {
  readonly runId: string
  readonly parent: AgentRecord
  readonly scopedChannel: ChannelRecord
  readonly children: readonly AgentRecord[]
  readonly crossVendorByAgentId?: Readonly<Record<string, boolean>>
  readonly seedEliteIdsByAgentId?: Readonly<Record<string, readonly string[]>>
  readonly deadEndOverrides?: readonly DeadEndOverrideRecord[]
}

export interface BranchPrunedEvent {
  readonly runId: string
  readonly parentAgentId: string
  readonly targetAgentId: string
  readonly prunedAgents: readonly AgentRecord[]
  readonly reason: string
  readonly deadEndsMessage: MessageRecord
}

export interface BranchCompletedEvent {
  readonly runId: string
  readonly callerAgentId: string
  readonly parentAgentId: string | null
  readonly targetAgentId: string
  readonly completedAgents: readonly AgentRecord[]
  readonly previousStatuses: Readonly<Record<string, AgentRecord['status']>>
  readonly summary: string | null
  readonly artifacts?: readonly string[]
  readonly published?: boolean
  readonly foldMessageId?: number | null
  readonly publishedFindingsMessageId?: number | null
  readonly foldedMessageCount?: number
}

export interface SolutionProposedEvent {
  readonly runId: string
  readonly agentId: string
  readonly proposal: ProposalRecord
}

export interface ChildWorkspaceRequest {
  readonly run: RunRecord
  readonly parent: AgentRecord
  readonly childId: string
  readonly index: number
  readonly spec: SpawnChildSpec
  readonly profile: HarnessPoolProfile
}

export interface ChildWorkspaceCleanupRequest {
  readonly run: RunRecord
  readonly parent: AgentRecord
  readonly childId: string
  readonly workspacePath: string
}

export interface SprawlToolCallbacks {
  readonly onMessagePosted?: (event: MessagePostedEvent) => void | Promise<void>
  readonly onChildrenSpawned?: (event: ChildrenSpawnedEvent) => void | Promise<void>
  readonly onBranchPruned?: (event: BranchPrunedEvent) => void | Promise<void>
  readonly onBranchCompleted?: (event: BranchCompletedEvent) => void | Promise<void>
  readonly onSolutionProposed?: (event: SolutionProposedEvent) => void | Promise<void>
  readonly onBranchCherryPicked?: (event: BranchCherryPickedEvent) => void | Promise<void>
  readonly onUserQuestionRequested?: (event: UserQuestionRequestedEvent) => void | Promise<void>
  readonly createChildWorkspace?: (request: ChildWorkspaceRequest) => string | Promise<string>
  readonly cleanupChildWorkspace?: (request: ChildWorkspaceCleanupRequest) => void | Promise<void>
  readonly inspectAgentDiff?: (agentId: string) => Promise<WorkspaceDiffStats>
  readonly inspectAgentPatch?: (
    agentId: string,
    options?: InspectAgentPatchOptions,
  ) => Promise<WorktreePatchInspectionResult>
  readonly applyPatchToAgentWorkspace?: (
    targetAgentId: string,
    patch: string,
    options?: ApplyPatchToAgentWorkspaceOptions,
  ) => Promise<ApplyPatchToWorktreeResult>
  readonly inspectAgentSandbox?: (
    agentId: string,
    options?: InspectAgentSandboxOptions,
  ) => Promise<SandboxBranchInspectionResult>
  readonly cherryPickAgentSandbox?: (
    sourceAgentId: string,
    targetAgentId: string,
    options?: CherryPickAgentSandboxOptions,
  ) => Promise<CherryPickFilesResult>
  readonly inspectAgentShared?: (
    agentId: string,
    options?: InspectAgentSharedOptions,
  ) => Promise<SharedBranchInspectionResult>
  readonly cherryPickAgentShared?: (
    sourceAgentId: string,
    targetAgentId: string,
    options?: CherryPickAgentSharedOptions,
  ) => Promise<CherryPickSharedBranchResult>
  readonly snapshotAgentWorkspace?: (agentId: string) => Promise<ParentSnapshotResult>
  readonly terminateAgentSubtree?: (
    agentIds: readonly string[],
    reason: string,
  ) => void | Promise<void>
  readonly stopCompletedAgentSubtree?: (
    agentIds: readonly string[],
    reason: string,
  ) => void | Promise<void>
}
