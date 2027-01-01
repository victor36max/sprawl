import { join } from 'node:path'
import { normalizeStoreError, parseOrThrow, resolveRunDirectoryPath } from '@/mcp/tool-helpers'
import {
  listElitesInputSchema,
  McpToolError,
  recordEliteInputSchema,
  type ListElitesToolInput,
  type ListElitesToolResult,
  type RecordEliteToolInput,
  type RecordEliteToolResult,
  type SpawnChildSpec,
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
  buildInternalSnapshotRef,
  buildSnapshotCommitMessage,
  captureWorktreeSnapshot,
  pathExists,
  runGit,
  WorkspaceError,
} from '@/workspace/index'

function normalizeArchiveWorkspaceError(error: unknown): McpToolError {
  if (error instanceof McpToolError) {
    return error
  }
  if (error instanceof WorkspaceError) {
    if (error.code === 'WORKSPACE_NOT_FOUND') {
      return new McpToolError('NOT_FOUND', error.message, error.details, { cause: error })
    }
    if (error.code === 'INVALID_ID' || error.code === 'PATH_TRAVERSAL') {
      return new McpToolError('INVALID_INPUT', error.message, error.details, { cause: error })
    }
    return new McpToolError(
      'INTERNAL_ERROR',
      error.message,
      { workspaceCode: error.code, ...error.details },
      { cause: error },
    )
  }
  return normalizeStoreError(error)
}

function resolveRunAndAgentForArchive(
  store: SprawlStore,
  context: ToolExecutionContext,
): { readonly run: RunRecord; readonly agent: AgentRecord } {
  const run = store.getRun(context.runId)
  if (!run) {
    throw new McpToolError('NOT_FOUND', `Run "${context.runId}" not found`)
  }
  const agent = store.getAgent(context.agentId)
  if (!agent) {
    throw new McpToolError('NOT_FOUND', `Agent "${context.agentId}" not found`)
  }
  if (agent.runId !== run.id) {
    throw new McpToolError(
      'CHANNEL_ACCESS_DENIED',
      `Agent "${agent.id}" belongs to run "${agent.runId}", not "${run.id}"`,
    )
  }
  return { run, agent }
}

function assertLeadCanRecordElite(agent: AgentRecord): void {
  if (TERMINAL_AGENT_STATUSES.has(agent.status)) {
    throw new McpToolError(
      'AGENT_NOT_ACTIVE',
      `Agent "${agent.id}" cannot call record_elite while in terminal status "${agent.status}"`,
      { agentId: agent.id, status: agent.status },
    )
  }
  if (!isLeadCoordinatorAgent(agent)) {
    throw new McpToolError(
      'ROLE_PERMISSION_DENIED',
      `Agent "${agent.id}" cannot call record_elite: the Elite Archive is curated exclusively by Lead (a0). Post verified findings and evidence to #findings so a0 can archive your Branch.`,
      { agentId: agent.id, tool: 'record_elite' },
    )
  }
}

function deduplicateIds(ids: readonly string[] | undefined): string[] {
  if (ids === undefined || ids.length === 0) {
    return []
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (const id of ids) {
    const trimmed = id.trim()
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed)
      result.push(trimmed)
    }
  }
  return result
}

async function captureEliteSnapshotRef(params: {
  readonly store: SprawlStore
  readonly callbacks: SprawlToolCallbacks
  readonly run: RunRecord
  readonly target: AgentRecord
}): Promise<{ readonly snapshotRef: string | null; readonly snapshotCaptured: boolean }> {
  const { store, callbacks, run, target } = params

  if (run.workspaceMode === 'worktree') {
    if (callbacks.snapshotAgentWorkspace !== undefined) {
      const snapshot = await callbacks.snapshotAgentWorkspace(target.id)
      return {
        snapshotRef: snapshot.refName,
        snapshotCaptured: true,
      }
    }

    const refName = buildInternalSnapshotRef(run.id, target.id)
    if (await pathExists(target.workspacePath)) {
      await captureWorktreeSnapshot({
        worktreePath: target.workspacePath,
        repoRoot: run.rootPath,
        message: buildSnapshotCommitMessage(run.id, target.id),
        refName,
      })
      return {
        snapshotRef: refName,
        snapshotCaptured: true,
      }
    }

    const existingRefCheck = await runGit(['rev-parse', '--verify', refName], {
      cwd: run.rootPath,
      allowFailure: true,
    })
    if (existingRefCheck.exitCode === 0) {
      return {
        snapshotRef: refName,
        snapshotCaptured: false,
      }
    }

    throw new WorkspaceError(
      'WORKSPACE_NOT_FOUND',
      `Agent workspace for "${target.id}" does not exist at ${target.workspacePath} and no snapshot ref "${refName}" was found.`,
      { agentId: target.id, workspacePath: target.workspacePath, refName },
    )
  }

  if (run.workspaceMode === 'sandbox') {
    if (!(await pathExists(target.workspacePath))) {
      throw new WorkspaceError(
        'WORKSPACE_NOT_FOUND',
        `Sandbox workspace for "${target.id}" does not exist at ${target.workspacePath}.`,
        { agentId: target.id, workspacePath: target.workspacePath },
      )
    }
    return {
      snapshotRef: target.workspacePath,
      snapshotCaptured: true,
    }
  }

  const safeAgentId = assertSafePathSegment(target.id, 'agentId')
  const agentSharedDir = join(resolveRunDirectoryPath(store, run), 'shared', safeAgentId)
  if (await pathExists(agentSharedDir)) {
    return {
      snapshotRef: agentSharedDir,
      snapshotCaptured: true,
    }
  }
  if (await pathExists(target.workspacePath)) {
    return {
      snapshotRef: target.workspacePath,
      snapshotCaptured: false,
    }
  }

  throw new WorkspaceError(
    'WORKSPACE_NOT_FOUND',
    `Shared workspace for "${target.id}" does not exist at ${target.workspacePath}.`,
    { agentId: target.id, workspacePath: target.workspacePath },
  )
}

/**
 * Validates `seed_elite_ids` referenced on `spawn_children` child specs, verifying that
 * every referenced elite exists in the run's archive (or run history).
 */
export function validateSeedEliteIdsForSpawn(
  store: SprawlStore,
  runId: string,
  children: readonly SpawnChildSpec[],
): readonly (readonly string[])[] {
  return children.map((child) => {
    const ids = deduplicateIds(child.seed_elite_ids)
    for (const eliteId of ids) {
      if (!store.hasEliteInRunHistory(runId, eliteId)) {
        throw new McpToolError(
          'NOT_FOUND',
          `Seed elite "${eliteId}" not found in run "${runId}". Call list_elites to view available archive IDs.`,
          { eliteId, runId },
        )
      }
    }
    return ids
  })
}

export async function executeRecordElite(params: {
  readonly store: SprawlStore
  readonly callbacks: SprawlToolCallbacks
  readonly context: ToolExecutionContext
  readonly rawInput: RecordEliteToolInput
}): Promise<RecordEliteToolResult> {
  try {
    const input = parseOrThrow(recordEliteInputSchema, params.rawInput)
    const { run, agent: caller } = resolveRunAndAgentForArchive(params.store, params.context)
    assertLeadCanRecordElite(caller)

    const target = params.store.getAgent(input.agent_id)
    if (!target) {
      throw new McpToolError('NOT_FOUND', `Target agent "${input.agent_id}" not found`)
    }
    if (target.runId !== run.id) {
      throw new McpToolError(
        'OWNERSHIP_VIOLATION',
        `Agent "${target.id}" belongs to run "${target.runId}", not "${run.id}"`,
      )
    }

    const parentEliteIds = deduplicateIds(input.parent_elite_ids)
    for (const parentEliteId of parentEliteIds) {
      if (!params.store.hasEliteInRunHistory(run.id, parentEliteId)) {
        throw new McpToolError(
          'NOT_FOUND',
          `Parent elite "${parentEliteId}" not found in run "${run.id}".`,
          { parentEliteId, runId: run.id },
        )
      }
    }

    const { snapshotRef, snapshotCaptured } = await captureEliteSnapshotRef({
      store: params.store,
      callbacks: params.callbacks,
      run,
      target,
    })

    const upsertResult = params.store.transaction(() => {
      const freshCaller = params.store.getAgent(caller.id)
      if (!freshCaller) {
        throw new McpToolError('NOT_FOUND', `Agent "${caller.id}" not found`)
      }
      assertLeadCanRecordElite(freshCaller)

      const saved = params.store.upsertElite({
        runId: run.id,
        agentId: target.id,
        niche: input.niche,
        harness: target.harness,
        profileName: target.profileName,
        summary: input.summary,
        evidence: input.evidence,
        ...(input.score !== undefined ? { score: input.score } : { score: null }),
        snapshotRef,
        parentEliteIds,
      })

      params.store.touchAgentActivity(freshCaller.id)
      params.store.appendEvent({
        runId: run.id,
        agentId: freshCaller.id,
        kind: 'elite_recorded',
        payload: {
          eliteId: saved.elite.id,
          agentId: saved.elite.agentId,
          niche: saved.elite.niche,
          harness: saved.elite.harness,
          profileName: saved.elite.profileName,
          summary: saved.elite.summary,
          evidence: saved.elite.evidence,
          score: saved.elite.score,
          snapshotRef: saved.elite.snapshotRef,
          parentEliteIds: [...saved.elite.parentEliteIds],
          updated: saved.updated,
          replacedEliteId: saved.replaced?.id ?? null,
        },
      })

      return saved
    })

    return {
      elite: upsertResult.elite,
      replaced: upsertResult.replaced,
      updated: upsertResult.updated,
      workspaceMode: run.workspaceMode,
      snapshotCaptured,
    }
  } catch (error) {
    throw normalizeArchiveWorkspaceError(error)
  }
}

export function executeListElites(params: {
  readonly store: SprawlStore
  readonly context: ToolExecutionContext
  readonly rawInput?: ListElitesToolInput
}): ListElitesToolResult {
  try {
    const input = parseOrThrow(listElitesInputSchema, params.rawInput ?? {})
    const { run } = resolveRunAndAgentForArchive(params.store, params.context)

    const nicheFilter = input.niche !== undefined ? { niche: input.niche } : undefined
    const allMatching = params.store.listElites(run.id, nicheFilter)
    const elites = input.limit !== undefined ? allMatching.slice(0, input.limit) : allMatching

    return {
      elites,
      totalCount: allMatching.length,
    }
  } catch (error) {
    throw normalizeStoreError(error)
  }
}
