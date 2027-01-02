import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export type WorkspaceMode = 'repo' | 'non-repo'

export const RESOLVED_WORKSPACE_MODES = ['worktree', 'shared', 'sandbox'] as const
export type ResolvedWorkspaceMode = (typeof RESOLVED_WORKSPACE_MODES)[number]

export const REQUESTED_WORKSPACE_MODES = ['auto', 'worktree', 'shared', 'sandbox'] as const
export type RequestedWorkspaceMode = (typeof REQUESTED_WORKSPACE_MODES)[number]

export type WorkspaceErrorCode =
  | 'INVALID_ID'
  | 'INVALID_ARTIFACT_PATH'
  | 'ABORTED'
  | 'GIT_ERROR'
  | 'UNBORN_HEAD'
  | 'BRANCH_EXISTS'
  | 'PATCH_CONFLICT'
  | 'FILE_EXISTS'
  | 'PATH_TRAVERSAL'
  | 'ARTIFACT_NOT_FOUND'
  | 'MODE_MISMATCH'
  | 'WORKSPACE_NOT_FOUND'

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode
  readonly details: Record<string, unknown> | undefined

  constructor(code: WorkspaceErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'WorkspaceError'
    this.code = code
    this.details = details
  }
}

export interface RepoWorkspaceDetection {
  readonly mode: 'repo'
  readonly workspaceMode: 'worktree'
  readonly targetPath: string
  readonly rootPath: string
  readonly baseCommit: string
  readonly currentBranch: string | null
  readonly hasUncommittedChanges: boolean
  readonly dirtyFiles: readonly string[]
  readonly warnings: readonly string[]
}

export interface SharedWorkspaceDetection {
  readonly mode: 'repo' | 'non-repo'
  readonly workspaceMode: 'shared'
  readonly targetPath: string
  readonly rootPath: string
  readonly baseCommit: string | null
  readonly currentBranch: string | null
  readonly hasUncommittedChanges: boolean
  readonly dirtyFiles: readonly string[]
  readonly warnings: readonly string[]
}

export interface NonRepoWorkspaceDetection {
  readonly mode: 'non-repo'
  readonly workspaceMode: 'sandbox'
  readonly targetPath: string
  readonly rootPath: string
  readonly baseCommit: null
  readonly currentBranch: null
  readonly hasUncommittedChanges: false
  readonly dirtyFiles: readonly string[]
  readonly warnings: readonly string[]
}

export type WorkspaceDetection =
  | RepoWorkspaceDetection
  | SharedWorkspaceDetection
  | NonRepoWorkspaceDetection

export interface RunDirectories {
  readonly runDir: string
  readonly worktreesDir: string
  readonly sandboxesDir: string
  readonly sharedDir: string
  readonly logsDir: string
  readonly resultDir: string
}

export interface AgentWorkspace {
  readonly agentId: string
  readonly mode: WorkspaceMode
  readonly workspaceMode: ResolvedWorkspaceMode
  readonly path: string
  readonly sharedDir: string
  readonly agentSharedDir: string
  readonly baseCommit: string | null
  readonly parentSnapshotRef: string | null
  readonly env: Readonly<Record<string, string>>
  readonly createdAt: string
}

export interface ParentSnapshotResult {
  readonly parentAgentId: string
  readonly commit: string
  readonly refName: string
  readonly wasDirty: boolean
}

export interface WorkspaceDiffStats {
  readonly baseCommit: string
  readonly headCommit: string
  readonly hasChanges: boolean
  readonly filesChanged: number
  readonly insertions: number
  readonly deletions: number
  readonly changedFiles: readonly string[]
}

export interface WorkspaceOperationOptions {
  readonly signal?: AbortSignal
}

export interface WorkspaceDirentLike {
  readonly name: string
  isDirectory(): boolean
  isFile(): boolean
  isSymbolicLink(): boolean
}

export interface WorkspaceStatsLike {
  readonly size: number
  isDirectory(): boolean
  isFile(): boolean
  isSymbolicLink(): boolean
}

export interface WorkspaceFsOperations {
  readonly readdir: (
    dirPath: string,
    options: { readonly withFileTypes: true },
  ) => Promise<readonly WorkspaceDirentLike[]>
  readonly lstat: (targetPath: string) => Promise<WorkspaceStatsLike>
  readonly copyFile: (src: string, dest: string) => Promise<void>
  readonly symlink: (
    target: string,
    path: string,
    type?: 'dir' | 'file' | 'junction' | null,
  ) => Promise<void>
  readonly realpath: (targetPath: string) => Promise<string>
  readonly unlink: (targetPath: string) => Promise<void>
  readonly rmdir: (targetPath: string) => Promise<void>
}

export interface WorkspaceManagerOptions {
  readonly runId: string
  readonly detection: WorkspaceDetection
  readonly runDir?: string
  readonly preferHomeForNonRepo?: boolean
  readonly homeDir?: string
  readonly maxSeedBytes?: number
  readonly maxSeedFiles?: number
  readonly seedInitialInputs?: boolean
  readonly gitTimeoutMs?: number
  readonly signal?: AbortSignal
  readonly platform?: NodeJS.Platform
  readonly fsOps?: Partial<WorkspaceFsOperations>
}

export interface CleanupRunWorkspacesOptions extends WorkspaceOperationOptions {
  readonly preserveAgentIds?: ReadonlySet<string> | readonly string[]
  readonly removeInternalRefs?: boolean
}

export interface CleanupRunWorkspacesResult {
  readonly removedAgentIds: readonly string[]
  readonly preservedAgentIds: readonly string[]
  readonly removedRefs: readonly string[]
}

export type RepoPromotionStrategy = 'branch' | 'patch' | 'result-only'

export interface ReportFinding {
  readonly senderLabel: string
  readonly agentId?: string | null
  readonly body: string
  readonly createdAt?: string
}

export interface ReportDeadEnd {
  readonly senderLabel: string
  readonly agentId?: string | null
  readonly body: string
  readonly createdAt?: string
}

export interface ReportAgentNode {
  readonly id: string
  readonly parentId: string | null
  readonly depth: number
  readonly status: string
  readonly profileName: string
  readonly harness: string
  readonly model?: string | null
  readonly hypothesis: string
}

export interface ReportWinner {
  readonly agentId: string
  readonly profileName: string
  readonly harness: string
  readonly model?: string | null
  readonly hypothesis: string
  readonly angle?: string | null
  readonly summary: string
  readonly promotionTarget?: string | null
  readonly artifacts?: readonly string[]
  readonly promotedFrom?: string | null
  readonly composedFrom?: readonly string[]
}

export interface ReportElite {
  readonly id: string
  readonly niche: string
  readonly agentId: string
  readonly harness: string
  readonly profileName: string
  readonly summary: string
  readonly evidence: string
  readonly score?: number | null
  readonly snapshotRef?: string | null
  readonly parentEliteIds?: readonly string[]
}

export interface SprawlReportInput {
  readonly runId: string
  readonly prompt: string
  readonly mode: WorkspaceMode
  readonly workspaceMode?: ResolvedWorkspaceMode
  readonly rootPath: string
  readonly status: string
  readonly baseCommit?: string | null
  readonly startedAt: string
  readonly completedAt: string
  readonly durationMs?: number
  readonly totalAgents: number
  readonly maxDepthReached: number
  readonly totalTokensIn: number
  readonly totalTokensOut: number
  readonly totalCostUsd: number
  readonly winner?: ReportWinner | null
  readonly elites?: readonly ReportElite[]
  readonly findings: readonly ReportFinding[]
  readonly deadEnds: readonly ReportDeadEnd[]
  readonly agents: readonly ReportAgentNode[]
}

export interface BasePromoteOptions {
  readonly runId: string
  readonly runDir: string
  readonly winnerAgentId: string
  readonly winnerWorkspacePath: string
  readonly outputDir?: string
  readonly overwriteExisting?: boolean
  readonly reportInput: SprawlReportInput
  readonly signal?: AbortSignal
}

export interface RepoPromoteOptions extends BasePromoteOptions {
  readonly detection: RepoWorkspaceDetection
  readonly strategy: RepoPromotionStrategy
  readonly branchName?: string
  readonly forceBranch?: boolean
  readonly gitTimeoutMs?: number
}

export interface RepoPromoteResult {
  readonly mode: 'repo'
  readonly strategy: RepoPromotionStrategy
  readonly baseCommit: string
  readonly winningCommit: string
  readonly branchName: string | null
  readonly patchApplied: boolean
  readonly patchPath: string
  readonly reportPath: string
  readonly exportedReportPath: string | null
  readonly diffStats: WorkspaceDiffStats
}

export interface NonRepoPromoteOptions extends BasePromoteOptions {
  readonly detection: NonRepoWorkspaceDetection
  readonly artifacts: readonly string[]
}

export interface ExportedArtifact {
  readonly declaredPath: string
  readonly sourcePath: string
  readonly destinationPath: string
}

export interface NonRepoPromoteResult {
  readonly mode: 'non-repo'
  readonly outputDir: string
  readonly reportPath: string
  readonly resultReportPath: string
  readonly exportedArtifacts: readonly ExportedArtifact[]
}

export interface SharedPromoteOptions extends BasePromoteOptions {
  readonly detection: SharedWorkspaceDetection
  readonly artifacts: readonly string[]
}

export interface SharedPromoteResult {
  readonly mode: 'shared'
  readonly outputDir: string
  readonly reportPath: string
  readonly resultReportPath: string
  readonly exportedArtifacts: readonly ExportedArtifact[]
}

export type PromoteResult = RepoPromoteResult | SharedPromoteResult | NonRepoPromoteResult

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export function isSafeIdentifier(value: string): boolean {
  return (
    SAFE_ID_RE.test(value) &&
    !value.includes('..') &&
    !value.endsWith('.') &&
    !value.endsWith('.lock')
  )
}

export function assertSafeIdentifier(value: string, label: string): string {
  if (!isSafeIdentifier(value)) {
    throw new WorkspaceError(
      'INVALID_ID',
      `Invalid ${label} "${value}": must start with an alphanumeric character, use only [A-Za-z0-9._-], and avoid "..", trailing ".", or ".lock".`,
      { label, value },
    )
  }
  return value
}

export function buildInternalSnapshotRef(runId: string, parentAgentId: string): string {
  const safeRunId = assertSafeIdentifier(runId, 'runId')
  const safeParentId = assertSafeIdentifier(parentAgentId, 'parentAgentId')
  return `refs/sprawl/${safeRunId}/${safeParentId}`
}

export function buildSnapshotCommitMessage(runId: string, parentAgentId: string): string {
  const safeRunId = assertSafeIdentifier(runId, 'runId')
  const safeParentId = assertSafeIdentifier(parentAgentId, 'parentAgentId')
  return `sprawl snapshot ${safeRunId}/${safeParentId}`
}

export function buildDefaultPromotionBranch(runId: string): string {
  const safeRunId = assertSafeIdentifier(runId, 'runId')
  return `sprawl/${safeRunId}`
}

export function resolveRunDirectories(runDir: string): RunDirectories {
  const resolved = resolve(runDir)
  return {
    runDir: resolved,
    worktreesDir: join(resolved, 'worktrees'),
    sandboxesDir: join(resolved, 'sandboxes'),
    sharedDir: join(resolved, 'shared'),
    logsDir: join(resolved, 'logs'),
    resultDir: join(resolved, 'result'),
  }
}

export function resolveDefaultRunDir(
  detection: WorkspaceDetection,
  runId: string,
  options?: { readonly preferHomeForNonRepo?: boolean; readonly homeDir?: string },
): string {
  const safeRunId = assertSafeIdentifier(runId, 'runId')
  if (detection.mode === 'non-repo' && options?.preferHomeForNonRepo) {
    return join(options.homeDir ?? homedir(), '.sprawl', 'runs', safeRunId)
  }
  return join(detection.rootPath, '.sprawl', 'runs', safeRunId)
}
