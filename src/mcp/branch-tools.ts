import { dirname, join, resolve } from 'node:path'
import {
  cherryPickBranchInputSchema,
  inspectBranchInputSchema,
  McpToolError,
  type CherryPickBranchToolInput,
  type CherryPickBranchToolResult,
  type InspectBranchToolInput,
  type InspectBranchToolResult,
  type SprawlToolCallbacks,
  type ToolExecutionContext,
} from '@/mcp/types'
import {
  assertSafePathSegment,
  isLeadCoordinatorAgent,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import {
  applyPatchToWorktree,
  cherryPickSandboxBranch,
  cherryPickSharedBranch,
  DEFAULT_INSPECT_PATCH_MAX_BYTES,
  inspectSandboxBranch,
  inspectSharedBranch,
  inspectWorktreePatch,
  pathExists,
  WorkspaceError,
} from '@/workspace/index'

function formatZodIssues(
  issues: readonly { path: readonly PropertyKey[]; message: string }[],
): string {
  return issues
    .map((issue) => {
      const path = issue.path.map(String).join('.')
      return path.length > 0 ? `${path}: ${issue.message}` : issue.message
    })
    .join('; ')
}

function normalizeWorkspaceError(error: unknown): McpToolError {
  if (error instanceof McpToolError) {
    return error
  }
  if (error instanceof WorkspaceError) {
    if (error.code === 'WORKSPACE_NOT_FOUND' || error.code === 'ARTIFACT_NOT_FOUND') {
      return new McpToolError('NOT_FOUND', error.message, error.details, { cause: error })
    }
    if (
      error.code === 'PATH_TRAVERSAL' ||
      error.code === 'INVALID_ARTIFACT_PATH' ||
      error.code === 'INVALID_ID'
    ) {
      return new McpToolError('INVALID_INPUT', error.message, error.details, { cause: error })
    }
    return new McpToolError(
      'INTERNAL_ERROR',
      error.message,
      { workspaceCode: error.code, ...error.details },
      { cause: error },
    )
  }
  if (error instanceof Error) {
    return new McpToolError('INTERNAL_ERROR', error.message, undefined, { cause: error })
  }
  return new McpToolError('INTERNAL_ERROR', String(error))
}

function resolveRunDirectoryPath(store: SprawlStore, run: RunRecord): string {
  if (store.runDir !== null) {
    return store.runDir.runDir
  }
  if (store.dbPath !== ':memory:') {
    return dirname(resolve(store.dbPath))
  }
  return join(run.rootPath, '.sprawl', 'runs', run.id)
}

function resolveAgentSharedDirPath(store: SprawlStore, run: RunRecord, agentId: string): string {
  const safeAgentId = assertSafePathSegment(agentId, 'agentId')
  return join(resolveRunDirectoryPath(store, run), 'shared', safeAgentId)
}

function resolveCallerAndDescendantTarget(params: {
  readonly store: SprawlStore
  readonly context: ToolExecutionContext
  readonly targetAgentId: string
  readonly action: 'inspect_branch' | 'cherry_pick_branch'
}): {
  readonly run: RunRecord
  readonly caller: AgentRecord
  readonly target: AgentRecord
} {
  const { store, context, targetAgentId, action } = params
  const run = store.getRun(context.runId)
  if (!run) {
    throw new McpToolError('NOT_FOUND', `Run "${context.runId}" not found`)
  }
  const caller = store.getAgent(context.agentId)
  if (!caller) {
    throw new McpToolError('NOT_FOUND', `Agent "${context.agentId}" not found`)
  }
  if (caller.runId !== run.id) {
    throw new McpToolError(
      'CHANNEL_ACCESS_DENIED',
      `Agent "${caller.id}" belongs to run "${caller.runId}", not "${run.id}"`,
    )
  }
  if (TERMINAL_AGENT_STATUSES.has(caller.status)) {
    throw new McpToolError(
      'AGENT_NOT_ACTIVE',
      `Agent "${caller.id}" cannot call ${action} while in terminal status "${caller.status}"`,
      { agentId: caller.id, status: caller.status },
    )
  }

  const target = store.getAgent(targetAgentId)
  if (!target) {
    throw new McpToolError('NOT_FOUND', `Target agent "${targetAgentId}" not found`)
  }
  if (target.runId !== run.id) {
    throw new McpToolError(
      'OWNERSHIP_VIOLATION',
      `Agent "${target.id}" belongs to run "${target.runId}", not "${run.id}"`,
    )
  }
  if (target.id === caller.id) {
    throw new McpToolError(
      'OWNERSHIP_VIOLATION',
      `Agent "${caller.id}" cannot call ${action} targeting itself; target a descendant branch instead.`,
      { callerAgentId: caller.id, targetAgentId: target.id },
    )
  }

  const isAllowed = isLeadCoordinatorAgent(caller) || store.isAgentDescendant(caller.id, target.id)
  if (!isAllowed) {
    throw new McpToolError(
      'OWNERSHIP_VIOLATION',
      `Agent "${caller.id}" cannot call ${action} on "${target.id}": only root lead a0 or an ancestor parent may operate on descendant branches.`,
      { callerAgentId: caller.id, targetAgentId: target.id },
    )
  }

  return { run, caller, target }
}

function collectDeclaredArtifactsForAgent(
  store: SprawlStore,
  runId: string,
  agentId: string,
): string[] {
  const proposals = store.listProposals(runId, { agentId })
  const seen = new Set<string>()
  const artifacts: string[] = []
  for (const proposal of proposals) {
    for (const artifact of proposal.artifacts) {
      const trimmed = artifact.trim()
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed)
        artifacts.push(trimmed)
      }
    }
  }
  return artifacts
}

/**
 * Inspects a descendant branch's real changes/files across `worktree`, `sandbox`,
 * and `shared` workspace modes. Uses in-process `WorkspaceManager` callbacks when
 * available, falling back seamlessly to stateless workspace helpers resolved
 * directly from SQLite (`agents.workspace_path`, `runs.base_commit`, `runs.workspace_mode`).
 */
export async function executeInspectBranch(params: {
  readonly store: SprawlStore
  readonly callbacks: SprawlToolCallbacks
  readonly context: ToolExecutionContext
  readonly rawInput: InspectBranchToolInput
}): Promise<InspectBranchToolResult> {
  try {
    const parsed = inspectBranchInputSchema.safeParse(params.rawInput)
    if (!parsed.success) {
      throw new McpToolError('INVALID_INPUT', formatZodIssues(parsed.error.issues))
    }
    const input = parsed.data

    const { run, target } = resolveCallerAndDescendantTarget({
      store: params.store,
      context: params.context,
      targetAgentId: input.agent_id,
      action: 'inspect_branch',
    })

    const statOnly = input.stat_only === true
    const maxBytes = input.max_bytes ?? DEFAULT_INSPECT_PATCH_MAX_BYTES

    if (run.workspaceMode === 'worktree') {
      if (
        statOnly &&
        (input.paths === undefined || input.paths.length === 0) &&
        params.callbacks.inspectAgentDiff !== undefined
      ) {
        const diffStats = await params.callbacks.inspectAgentDiff(target.id)
        return {
          agentId: target.id,
          workspaceMode: 'worktree',
          workspacePath: target.workspacePath,
          statOnly: true,
          diffStats,
          patch: null,
          truncated: false,
          totalBytes: 0,
        }
      }

      const patchResult =
        params.callbacks.inspectAgentPatch !== undefined
          ? await params.callbacks.inspectAgentPatch(target.id, {
              ...(input.paths !== undefined ? { paths: input.paths } : {}),
              statOnly,
              maxBytes,
            })
          : await (async () => {
              if (!run.baseCommit) {
                throw new McpToolError(
                  'INTERNAL_ERROR',
                  `Run "${run.id}" is in worktree mode but missing base_commit in SQLite.`,
                )
              }
              if (!(await pathExists(target.workspacePath))) {
                throw new WorkspaceError(
                  'WORKSPACE_NOT_FOUND',
                  `Agent workspace for "${target.id}" does not exist at ${target.workspacePath}.`,
                  { agentId: target.id, workspacePath: target.workspacePath },
                )
              }
              return inspectWorktreePatch({
                worktreePath: target.workspacePath,
                baseCommit: run.baseCommit,
                ...(input.paths !== undefined ? { paths: input.paths } : {}),
                statOnly,
                maxBytes,
                tempDir: resolveRunDirectoryPath(params.store, run),
              })
            })()

      return {
        agentId: target.id,
        workspaceMode: 'worktree',
        workspacePath: target.workspacePath,
        statOnly,
        diffStats: patchResult.diffStats,
        patch: patchResult.patch,
        truncated: patchResult.truncated,
        totalBytes: patchResult.totalBytes,
      }
    }

    if (run.workspaceMode === 'sandbox') {
      const sandboxResult =
        params.callbacks.inspectAgentSandbox !== undefined
          ? await params.callbacks.inspectAgentSandbox(target.id, {
              ...(input.paths !== undefined ? { paths: input.paths } : {}),
              statOnly,
              maxBytes,
            })
          : await inspectSandboxBranch({
              sandboxPath: target.workspacePath,
              baselineRootPath: run.rootPath,
              ...(input.paths !== undefined ? { paths: input.paths } : {}),
              statOnly,
              maxBytes,
            })

      return {
        agentId: target.id,
        workspaceMode: 'sandbox',
        workspacePath: target.workspacePath,
        statOnly,
        files: sandboxResult.files,
        previews: sandboxResult.previews,
        skippedBinaryPaths: sandboxResult.skippedBinaryPaths,
        truncated: sandboxResult.truncated,
        totalPreviewBytes: sandboxResult.totalPreviewBytes,
      }
    }

    const declaredArtifacts = collectDeclaredArtifactsForAgent(params.store, run.id, target.id)
    const runDirPath = resolveRunDirectoryPath(params.store, run)
    const sharedResult =
      params.callbacks.inspectAgentShared !== undefined
        ? await params.callbacks.inspectAgentShared(target.id, {
            declaredArtifacts,
            ...(input.paths !== undefined ? { paths: input.paths } : {}),
            statOnly,
            maxBytes,
          })
        : await inspectSharedBranch({
            workspacePath: target.workspacePath,
            agentSharedDir: resolveAgentSharedDirPath(params.store, run, target.id),
            sharedDir: join(runDirPath, 'shared'),
            declaredArtifacts,
            ...(input.paths !== undefined ? { paths: input.paths } : {}),
            statOnly,
            maxBytes,
          })

    return {
      agentId: target.id,
      workspaceMode: 'shared',
      workspacePath: target.workspacePath,
      statOnly,
      files: sharedResult.files,
      previews: sharedResult.previews,
      skippedBinaryPaths: sharedResult.skippedBinaryPaths,
      truncated: sharedResult.truncated,
      totalPreviewBytes: sharedResult.totalPreviewBytes,
      sharedInPlace: true,
    }
  } catch (error) {
    throw normalizeWorkspaceError(error)
  }
}

/**
 * Composes changes from a descendant branch into the calling ancestor/lead's
 * workspace safely across `worktree`, `sandbox`, and `shared` workspace modes,
 * recording a `branch_cherry_picked` provenance event in SQLite on success.
 */
export async function executeCherryPickBranch(params: {
  readonly store: SprawlStore
  readonly callbacks: SprawlToolCallbacks
  readonly context: ToolExecutionContext
  readonly rawInput: CherryPickBranchToolInput
}): Promise<CherryPickBranchToolResult> {
  try {
    const parsed = cherryPickBranchInputSchema.safeParse(params.rawInput)
    if (!parsed.success) {
      throw new McpToolError('INVALID_INPUT', formatZodIssues(parsed.error.issues))
    }
    const input = parsed.data
    const dryRun = input.dry_run === true
    const overwrite = input.overwrite === true

    const {
      run,
      caller,
      target: source,
    } = resolveCallerAndDescendantTarget({
      store: params.store,
      context: params.context,
      targetAgentId: input.source_agent_id,
      action: 'cherry_pick_branch',
    })

    let result: CherryPickBranchToolResult

    if (run.workspaceMode === 'worktree') {
      const runDirPath = resolveRunDirectoryPath(params.store, run)
      const patchInspection =
        params.callbacks.inspectAgentPatch !== undefined
          ? await params.callbacks.inspectAgentPatch(source.id, {
              ...(input.paths !== undefined ? { paths: input.paths } : {}),
              statOnly: false,
            })
          : await (async () => {
              if (!run.baseCommit) {
                throw new McpToolError(
                  'INTERNAL_ERROR',
                  `Run "${run.id}" is in worktree mode but missing base_commit in SQLite.`,
                )
              }
              if (!(await pathExists(source.workspacePath))) {
                throw new WorkspaceError(
                  'WORKSPACE_NOT_FOUND',
                  `Source agent workspace for "${source.id}" does not exist at ${source.workspacePath}.`,
                  { agentId: source.id, workspacePath: source.workspacePath },
                )
              }
              return inspectWorktreePatch({
                worktreePath: source.workspacePath,
                baseCommit: run.baseCommit,
                ...(input.paths !== undefined ? { paths: input.paths } : {}),
                statOnly: false,
                tempDir: runDirPath,
              })
            })()

      const patchText = patchInspection.patch ?? ''
      if (patchText.trim().length === 0) {
        result = {
          sourceAgentId: source.id,
          targetAgentId: caller.id,
          workspaceMode: 'worktree',
          applied: false,
          dryRun,
          conflict: false,
          appliedPaths: [],
          skippedPaths: [],
          conflictingPaths: [],
          conflictingHunks: [],
          sharedInPlace: false,
          message:
            input.paths && input.paths.length > 0
              ? `Branch ${source.id} has no diff for requested path(s): ${input.paths.join(', ')}.`
              : `Branch ${source.id} has no changes relative to base commit.`,
        }
      } else {
        const applyResult =
          params.callbacks.applyPatchToAgentWorkspace !== undefined
            ? await params.callbacks.applyPatchToAgentWorkspace(caller.id, patchText, { dryRun })
            : await (async () => {
                if (!(await pathExists(caller.workspacePath))) {
                  throw new WorkspaceError(
                    'WORKSPACE_NOT_FOUND',
                    `Target agent workspace for "${caller.id}" does not exist at ${caller.workspacePath}.`,
                    { agentId: caller.id, workspacePath: caller.workspacePath },
                  )
                }
                return applyPatchToWorktree({
                  targetWorktreePath: caller.workspacePath,
                  patch: patchText,
                  dryRun,
                  tempDir: runDirPath,
                })
              })()

        if (applyResult.conflict) {
          result = {
            sourceAgentId: source.id,
            targetAgentId: caller.id,
            workspaceMode: 'worktree',
            applied: false,
            dryRun,
            conflict: true,
            appliedPaths: [],
            skippedPaths: [],
            conflictingPaths: applyResult.conflictingPaths,
            conflictingHunks: applyResult.conflictingHunks,
            sharedInPlace: false,
            message: `Aborted cherry-pick from ${source.id} into ${caller.id} without modifying target worktree due to patch conflict(s).`,
            ...(applyResult.errorOutput !== null ? { errorOutput: applyResult.errorOutput } : {}),
          }
        } else {
          const appliedPaths = [...patchInspection.diffStats.changedFiles]
          result = {
            sourceAgentId: source.id,
            targetAgentId: caller.id,
            workspaceMode: 'worktree',
            applied: applyResult.applied,
            dryRun,
            conflict: false,
            appliedPaths,
            skippedPaths: [],
            conflictingPaths: [],
            conflictingHunks: [],
            sharedInPlace: false,
            message: dryRun
              ? `Dry run passed: patch from ${source.id} (${String(appliedPaths.length)} file(s)) applies cleanly to ${caller.id}.`
              : `Applied patch from ${source.id} (${String(appliedPaths.length)} file(s)) cleanly into ${caller.id}.`,
          }
        }
      }
    } else if (run.workspaceMode === 'sandbox') {
      const copyResult =
        params.callbacks.cherryPickAgentSandbox !== undefined
          ? await params.callbacks.cherryPickAgentSandbox(source.id, caller.id, {
              ...(input.paths !== undefined ? { paths: input.paths } : {}),
              dryRun,
              overwrite,
            })
          : await cherryPickSandboxBranch({
              sourceSandboxPath: source.workspacePath,
              targetSandboxPath: caller.workspacePath,
              baselineRootPath: run.rootPath,
              ...(input.paths !== undefined ? { paths: input.paths } : {}),
              dryRun,
              overwrite,
            })

      const message = copyResult.conflict
        ? `Aborted cherry-pick from ${source.id} into ${caller.id} without modifying target sandbox: ${String(copyResult.conflictingPaths.length)} file(s) already modified differently in ${caller.id}. Re-run with overwrite=true or narrow paths.`
        : dryRun
          ? `Dry run passed: ${String(copyResult.copiedPaths.length)} file(s) from ${source.id} ready to copy into ${caller.id}.`
          : copyResult.applied
            ? `Copied ${String(copyResult.copiedPaths.length)} file(s) from ${source.id} into ${caller.id}.`
            : copyResult.skippedUnchangedPaths.length > 0
              ? `All ${String(copyResult.skippedUnchangedPaths.length)} requested file(s) from ${source.id} are already identical in ${caller.id}.`
              : `Branch ${source.id} has no new or modified files to copy into ${caller.id}.`

      result = {
        sourceAgentId: source.id,
        targetAgentId: caller.id,
        workspaceMode: 'sandbox',
        applied: copyResult.applied,
        dryRun,
        conflict: copyResult.conflict,
        appliedPaths: copyResult.copiedPaths,
        skippedPaths: copyResult.skippedUnchangedPaths,
        conflictingPaths: copyResult.conflictingPaths,
        conflictingHunks: [],
        sharedInPlace: false,
        message,
      }
    } else {
      const sharedResult =
        params.callbacks.cherryPickAgentShared !== undefined
          ? await params.callbacks.cherryPickAgentShared(source.id, caller.id, {
              ...(input.paths !== undefined ? { paths: input.paths } : {}),
              dryRun,
              overwrite,
            })
          : await cherryPickSharedBranch({
              workspacePath: caller.workspacePath,
              sourceAgentSharedDir: resolveAgentSharedDirPath(params.store, run, source.id),
              targetAgentSharedDir: resolveAgentSharedDirPath(params.store, run, caller.id),
              ...(input.paths !== undefined ? { paths: input.paths } : {}),
              dryRun,
              overwrite,
            })

      result = {
        sourceAgentId: source.id,
        targetAgentId: caller.id,
        workspaceMode: 'shared',
        applied: sharedResult.applied,
        dryRun,
        conflict: sharedResult.conflict,
        appliedPaths: sharedResult.copiedPaths,
        skippedPaths: sharedResult.skippedUnchangedPaths,
        conflictingPaths: sharedResult.conflictingPaths,
        conflictingHunks: [],
        sharedInPlace: sharedResult.sharedInPlace,
        message: sharedResult.message,
      }
    }

    if (result.applied && !dryRun) {
      params.store.transaction(() => {
        params.store.touchAgentActivity(caller.id)
        params.store.appendEvent({
          runId: run.id,
          agentId: caller.id,
          kind: 'branch_cherry_picked',
          payload: {
            sourceAgentId: source.id,
            targetAgentId: caller.id,
            workspaceMode: run.workspaceMode,
            paths: [...result.appliedPaths],
            ...(input.paths !== undefined ? { requestedPaths: [...input.paths] } : {}),
            ...(overwrite ? { overwrite: true } : {}),
          },
        })
      })

      await params.callbacks.onBranchCherryPicked?.({
        runId: run.id,
        sourceAgentId: source.id,
        targetAgentId: caller.id,
        workspaceMode: run.workspaceMode,
        paths: result.appliedPaths,
        overwrite,
      })
    }

    return result
  } catch (error) {
    throw normalizeWorkspaceError(error)
  }
}

/**
 * Extracts ordered, deduplicated source agent IDs composed into `targetAgentId`
 * (or across the run when `targetAgentId` is omitted) from persisted
 * `branch_cherry_picked` SQLite events.
 */
export function collectComposedSourceBranches(
  store: SprawlStore,
  runId: string,
  targetAgentId?: string | null,
): string[] {
  const events = store.listEvents(runId, { kind: 'branch_cherry_picked' })
  const seen = new Set<string>()
  const sources: string[] = []

  for (const event of events) {
    const sourceId = event.payload['sourceAgentId']
    const targetId = event.payload['targetAgentId']
    if (typeof sourceId !== 'string' || sourceId.trim().length === 0) {
      continue
    }
    if (targetAgentId !== undefined && targetAgentId !== null && targetId !== targetAgentId) {
      continue
    }
    if (!seen.has(sourceId)) {
      seen.add(sourceId)
      sources.push(sourceId)
    }
  }

  return sources
}
