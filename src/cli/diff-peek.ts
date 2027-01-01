import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentRecord, RunDirectory, RunRecord, SprawlStore } from '@/store/index'
import type {
  DiffPeekData,
  DiffPeekFileEntry,
  DiffPeekRequest,
  DiffPeekSandboxPreview,
} from '@/tui/index'
import {
  inspectSandboxBranch,
  inspectWorktreePatch,
  pathExists,
  truncateUtf8Bytes,
  WINNER_PATCH_FILENAME,
  WorkspaceError,
  type WorkspaceDiffStats,
  type WorkspaceManager,
} from '@/workspace/index'

export const DEFAULT_DIFF_PEEK_MAX_BYTES = 128 * 1024

export type DiffPeekWorkspaceManager = Partial<
  Pick<WorkspaceManager, 'inspectAgentDiff' | 'inspectAgentPatch' | 'inspectAgentSandbox'>
>

export interface InspectBranchDiffPeekParams {
  readonly store: SprawlStore
  readonly runId: string
  readonly agentId: string
  readonly isDeliverable?: boolean
  readonly workspaceManager?: DiffPeekWorkspaceManager
  readonly runDir?: RunDirectory
  readonly maxBytes?: number
}

interface ParsedPatchFileStat {
  readonly path: string
  status?: 'created' | 'modified' | 'deleted'
  insertions: number
  deletions: number
  isBinary: boolean
}

function unquoteGitDiffPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function extractDiffGitTargetPath(headerLine: string): string | null {
  const match = /^diff --git (?:"?a\/.+?"?|a\/\S+) (?:"?b\/(.+?)"?|b\/(.+))$/.exec(headerLine)
  const raw = match?.[1] ?? match?.[2]
  if (!raw) {
    return null
  }
  return unquoteGitDiffPath(raw)
}

export function parseUnifiedPatchFileStats(patch: string): readonly DiffPeekFileEntry[] {
  if (patch.trim().length === 0) {
    return []
  }
  const files: ParsedPatchFileStat[] = []
  let current: ParsedPatchFileStat | null = null

  for (const rawLine of patch.split(/\r?\n/)) {
    if (rawLine.startsWith('diff --git ')) {
      const targetPath = extractDiffGitTargetPath(rawLine)
      if (targetPath !== null) {
        current = {
          path: targetPath,
          status: 'modified',
          insertions: 0,
          deletions: 0,
          isBinary: false,
        }
        files.push(current)
      } else {
        current = null
      }
      continue
    }

    if (current === null) {
      continue
    }

    if (rawLine.startsWith('new file mode ')) {
      current.status = 'created'
    } else if (rawLine.startsWith('deleted file mode ')) {
      current.status = 'deleted'
    } else if (rawLine.startsWith('Binary files ') || rawLine.startsWith('GIT binary patch')) {
      current.isBinary = true
    } else if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      current.insertions += 1
    } else if (rawLine.startsWith('-') && !rawLine.startsWith('---')) {
      current.deletions += 1
    }
  }

  return files.map((item) => ({
    path: item.path,
    ...(item.status !== undefined ? { status: item.status } : {}),
    ...(item.isBinary
      ? { isBinary: true }
      : { insertions: item.insertions, deletions: item.deletions }),
  }))
}

function mergeWorktreeFilesWithPatchStats(
  diffStats: WorkspaceDiffStats,
  patch: string | null,
): readonly DiffPeekFileEntry[] {
  const parsedList = patch ? parseUnifiedPatchFileStats(patch) : []
  const byPath = new Map<string, DiffPeekFileEntry>(parsedList.map((entry) => [entry.path, entry]))

  if (diffStats.changedFiles.length === 0) {
    return parsedList
  }

  return diffStats.changedFiles.map((filePath) => {
    const parsed = byPath.get(filePath)
    if (parsed !== undefined) {
      return parsed
    }
    return { path: filePath }
  })
}

function formatAgentLabel(agent: AgentRecord | null, agentId: string): string {
  if (agent === null) {
    return agentId
  }
  const detail = agent.profileName || agent.harness
  return detail ? `${agent.id} (${detail})` : agent.id
}

function resolveWinnerPatchPath(
  store: SprawlStore,
  run: RunRecord,
  runDir: RunDirectory | undefined,
): string | null {
  if (runDir !== undefined) {
    return runDir.resultFilePath(WINNER_PATCH_FILENAME)
  }
  const dbPath = store.dbPath
  if (dbPath && dbPath !== ':memory:') {
    const runDirPath = join(dbPath, '..')
    return join(runDirPath, 'result', WINNER_PATCH_FILENAME)
  }
  return join(run.rootPath, '.sprawl', 'runs', run.id, 'result', WINNER_PATCH_FILENAME)
}

function resolveRunTempDir(
  store: SprawlStore,
  run: RunRecord,
  runDir: RunDirectory | undefined,
): string | undefined {
  if (runDir !== undefined) {
    return runDir.runDir
  }
  if (store.dbPath && store.dbPath !== ':memory:') {
    return join(store.dbPath, '..')
  }
  return join(run.rootPath, '.sprawl', 'runs', run.id)
}

async function tryReadWinnerPatchFallback(params: {
  readonly store: SprawlStore
  readonly run: RunRecord
  readonly agentId: string
  readonly agentLabel: string
  readonly isDeliverable: boolean
  readonly runDir?: RunDirectory
  readonly maxBytes: number
}): Promise<DiffPeekData | null> {
  const { store, run, agentId, agentLabel, isDeliverable, runDir, maxBytes } = params
  const winnerProposal =
    run.winnerProposalId !== null ? store.getProposal(run.winnerProposalId) : null
  const isWinner = isDeliverable || winnerProposal?.agentId === agentId
  if (!isWinner) {
    return null
  }
  const patchPath = resolveWinnerPatchPath(store, run, runDir)
  if (patchPath === null || !(await pathExists(patchPath))) {
    return null
  }
  const rawPatch = await readFile(patchPath, 'utf8')
  const parsedFiles = parseUnifiedPatchFileStats(rawPatch)
  if (rawPatch.trim().length === 0 && parsedFiles.length === 0) {
    return {
      agentId,
      agentLabel,
      ...(isDeliverable ? { isDeliverable: true } : {}),
      workspaceMode: 'worktree',
      kind: 'empty',
      files: [],
      notice: 'Saved winner.patch contains no workspace changes.',
      fallbackSource: 'winner-patch',
    }
  }
  let totalInsertions = 0
  let totalDeletions = 0
  for (const file of parsedFiles) {
    totalInsertions += file.insertions ?? 0
    totalDeletions += file.deletions ?? 0
  }
  const bounded = truncateUtf8Bytes(rawPatch, maxBytes)
  return {
    agentId,
    agentLabel,
    ...(isDeliverable ? { isDeliverable: true } : {}),
    workspaceMode: 'worktree',
    kind: 'patch',
    summary: {
      filesChanged: parsedFiles.length,
      insertions: totalInsertions,
      deletions: totalDeletions,
      ...(run.baseCommit !== null ? { baseCommit: run.baseCommit } : {}),
    },
    files: parsedFiles,
    patch: bounded.text,
    truncated: bounded.truncated,
    totalBytes: bounded.totalBytes,
    shownBytes: Buffer.byteLength(bounded.text, 'utf8'),
    fallbackSource: 'winner-patch',
  }
}

async function inspectWorktreeModeDiff(params: {
  readonly store: SprawlStore
  readonly run: RunRecord
  readonly agent: AgentRecord | null
  readonly agentId: string
  readonly agentLabel: string
  readonly isDeliverable: boolean
  readonly workspaceManager?: DiffPeekWorkspaceManager
  readonly runDir?: RunDirectory
  readonly maxBytes: number
}): Promise<DiffPeekData> {
  const {
    store,
    run,
    agent,
    agentId,
    agentLabel,
    isDeliverable,
    workspaceManager,
    runDir,
    maxBytes,
  } = params

  try {
    if (workspaceManager !== undefined) {
      if (workspaceManager.inspectAgentDiff !== undefined) {
        const diffStats = await workspaceManager.inspectAgentDiff(agentId)
        if (!diffStats.hasChanges) {
          return {
            agentId,
            agentLabel,
            ...(isDeliverable ? { isDeliverable: true } : {}),
            workspaceMode: 'worktree',
            kind: 'empty',
            summary: {
              filesChanged: 0,
              insertions: 0,
              deletions: 0,
              baseCommit: diffStats.baseCommit,
              headCommit: diffStats.headCommit,
            },
            files: [],
            notice: `No workspace changes recorded in ${agentLabel} compared to base commit.`,
          }
        }
        if (workspaceManager.inspectAgentPatch === undefined) {
          return {
            agentId,
            agentLabel,
            ...(isDeliverable ? { isDeliverable: true } : {}),
            workspaceMode: 'worktree',
            kind: 'patch',
            summary: {
              filesChanged: diffStats.filesChanged,
              insertions: diffStats.insertions,
              deletions: diffStats.deletions,
              baseCommit: diffStats.baseCommit,
              headCommit: diffStats.headCommit,
            },
            files: diffStats.changedFiles.map((path) => ({ path })),
            patch: '',
          }
        }
      }

      if (workspaceManager.inspectAgentPatch !== undefined) {
        const inspection = await workspaceManager.inspectAgentPatch(agentId, { maxBytes })
        const { diffStats, patch, truncated, totalBytes } = inspection
        if (!diffStats.hasChanges && (patch === null || patch.trim().length === 0)) {
          return {
            agentId,
            agentLabel,
            ...(isDeliverable ? { isDeliverable: true } : {}),
            workspaceMode: 'worktree',
            kind: 'empty',
            summary: {
              filesChanged: 0,
              insertions: 0,
              deletions: 0,
              baseCommit: diffStats.baseCommit,
              headCommit: diffStats.headCommit,
            },
            files: [],
            notice: `No workspace changes recorded in ${agentLabel} compared to base commit.`,
          }
        }
        const files = mergeWorktreeFilesWithPatchStats(diffStats, patch)
        const patchText = patch ?? ''
        return {
          agentId,
          agentLabel,
          ...(isDeliverable ? { isDeliverable: true } : {}),
          workspaceMode: 'worktree',
          kind: 'patch',
          summary: {
            filesChanged: diffStats.filesChanged,
            insertions: diffStats.insertions,
            deletions: diffStats.deletions,
            baseCommit: diffStats.baseCommit,
            headCommit: diffStats.headCommit,
          },
          files,
          patch: patchText,
          truncated,
          totalBytes,
          shownBytes: Buffer.byteLength(patchText, 'utf8'),
        }
      }
    }

    if (agent !== null && run.baseCommit !== null && (await pathExists(agent.workspacePath))) {
      const tempDir = resolveRunTempDir(store, run, runDir)
      const inspection = await inspectWorktreePatch({
        worktreePath: agent.workspacePath,
        baseCommit: run.baseCommit,
        maxBytes,
        ...(tempDir !== undefined ? { tempDir } : {}),
      })
      const { diffStats, patch, truncated, totalBytes } = inspection
      if (!diffStats.hasChanges && (patch === null || patch.trim().length === 0)) {
        return {
          agentId,
          agentLabel,
          ...(isDeliverable ? { isDeliverable: true } : {}),
          workspaceMode: 'worktree',
          kind: 'empty',
          summary: {
            filesChanged: 0,
            insertions: 0,
            deletions: 0,
            baseCommit: diffStats.baseCommit,
            headCommit: diffStats.headCommit,
          },
          files: [],
          notice: `No workspace changes recorded in ${agentLabel} compared to base commit.`,
        }
      }
      const files = mergeWorktreeFilesWithPatchStats(diffStats, patch)
      const patchText = patch ?? ''
      return {
        agentId,
        agentLabel,
        ...(isDeliverable ? { isDeliverable: true } : {}),
        workspaceMode: 'worktree',
        kind: 'patch',
        summary: {
          filesChanged: diffStats.filesChanged,
          insertions: diffStats.insertions,
          deletions: diffStats.deletions,
          baseCommit: diffStats.baseCommit,
          headCommit: diffStats.headCommit,
        },
        files,
        patch: patchText,
        truncated,
        totalBytes,
        shownBytes: Buffer.byteLength(patchText, 'utf8'),
      }
    }
  } catch (error) {
    if (!(error instanceof WorkspaceError && error.code === 'WORKSPACE_NOT_FOUND')) {
      throw error
    }
  }

  const fallback = await tryReadWinnerPatchFallback({
    store,
    run,
    agentId,
    agentLabel,
    isDeliverable,
    ...(runDir !== undefined ? { runDir } : {}),
    maxBytes,
  })
  if (fallback !== null) {
    return fallback
  }

  return {
    agentId,
    agentLabel,
    ...(isDeliverable ? { isDeliverable: true } : {}),
    workspaceMode: 'worktree',
    kind: 'unavailable',
    files: [],
    notice: `Worktree for ${agentLabel} is not on disk (not yet initialized or already cleaned up).`,
  }
}

async function inspectSandboxModeDiff(params: {
  readonly run: RunRecord
  readonly agent: AgentRecord | null
  readonly agentId: string
  readonly agentLabel: string
  readonly isDeliverable: boolean
  readonly workspaceManager?: DiffPeekWorkspaceManager
  readonly maxBytes: number
}): Promise<DiffPeekData> {
  const { run, agent, agentId, agentLabel, isDeliverable, workspaceManager, maxBytes } = params

  try {
    const inspection =
      workspaceManager?.inspectAgentSandbox !== undefined
        ? await workspaceManager.inspectAgentSandbox(agentId, { maxBytes })
        : agent !== null && (await pathExists(agent.workspacePath))
          ? await inspectSandboxBranch({
              sandboxPath: agent.workspacePath,
              baselineRootPath: run.rootPath,
              maxBytes,
            })
          : null

    if (inspection === null) {
      return {
        agentId,
        agentLabel,
        ...(isDeliverable ? { isDeliverable: true } : {}),
        workspaceMode: 'sandbox',
        kind: 'unavailable',
        files: [],
        notice: `Sandbox workspace for ${agentLabel} is not on disk (not yet initialized or already cleaned up).`,
      }
    }

    if (inspection.files.length === 0) {
      return {
        agentId,
        agentLabel,
        ...(isDeliverable ? { isDeliverable: true } : {}),
        workspaceMode: 'sandbox',
        kind: 'empty',
        summary: { filesChanged: 0 },
        files: [],
        notice: `No created or modified files in ${agentLabel} sandbox yet.`,
      }
    }

    const statusByPath = new Map(inspection.files.map((item) => [item.path, item.status]))
    const files: DiffPeekFileEntry[] = inspection.files.map((item) => ({
      path: item.path,
      status: item.status,
      sizeBytes: item.sizeBytes,
      lineCount: item.lineCount,
      isBinary: item.isBinary,
    }))
    const sandboxPreviews: DiffPeekSandboxPreview[] = inspection.previews.map((preview) => ({
      path: preview.path,
      status: statusByPath.get(preview.path) ?? 'modified',
      content: preview.content,
      truncated: preview.truncated,
      totalBytes: preview.totalBytes,
    }))

    return {
      agentId,
      agentLabel,
      ...(isDeliverable ? { isDeliverable: true } : {}),
      workspaceMode: 'sandbox',
      kind: 'sandbox',
      summary: { filesChanged: inspection.files.length },
      files,
      sandboxPreviews,
      ...(inspection.skippedBinaryPaths.length > 0
        ? { skippedBinaryPaths: inspection.skippedBinaryPaths }
        : {}),
      truncated: inspection.truncated,
      shownBytes: inspection.totalPreviewBytes,
    }
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === 'WORKSPACE_NOT_FOUND') {
      return {
        agentId,
        agentLabel,
        ...(isDeliverable ? { isDeliverable: true } : {}),
        workspaceMode: 'sandbox',
        kind: 'unavailable',
        files: [],
        notice: `Sandbox workspace for ${agentLabel} is not on disk (not yet initialized or already cleaned up).`,
      }
    }
    throw error
  }
}

export async function inspectBranchDiffPeek(
  params: InspectBranchDiffPeekParams,
): Promise<DiffPeekData> {
  const maxBytes = params.maxBytes ?? DEFAULT_DIFF_PEEK_MAX_BYTES
  const isDeliverable = params.isDeliverable === true

  if (!params.store.isOpen) {
    return {
      agentId: params.agentId,
      agentLabel: params.agentId,
      ...(isDeliverable ? { isDeliverable: true } : {}),
      workspaceMode: 'worktree',
      kind: 'unavailable',
      files: [],
      notice: 'Run store is closed; workspace diff inspection is unavailable.',
    }
  }

  const run = params.store.getRun(params.runId)
  const agent = params.store.getAgent(params.agentId)
  const agentLabel = formatAgentLabel(agent, params.agentId)

  if (run === null) {
    return {
      agentId: params.agentId,
      agentLabel,
      ...(isDeliverable ? { isDeliverable: true } : {}),
      workspaceMode: 'worktree',
      kind: 'unavailable',
      files: [],
      notice: `Run "${params.runId}" is still initializing; no workspace changes to inspect yet.`,
    }
  }

  if (run.workspaceMode === 'shared') {
    return {
      agentId: params.agentId,
      agentLabel,
      ...(isDeliverable ? { isDeliverable: true } : {}),
      workspaceMode: 'shared',
      kind: 'shared',
      files: [],
      notice:
        'Shared workspace mode edits the working directory directly without per-branch isolation. Run `git diff` in your terminal to inspect local working-tree changes.',
    }
  }

  if (run.workspaceMode === 'sandbox') {
    return inspectSandboxModeDiff({
      run,
      agent,
      agentId: params.agentId,
      agentLabel,
      isDeliverable,
      ...(params.workspaceManager !== undefined
        ? { workspaceManager: params.workspaceManager }
        : {}),
      maxBytes,
    })
  }

  return inspectWorktreeModeDiff({
    store: params.store,
    run,
    agent,
    agentId: params.agentId,
    agentLabel,
    isDeliverable,
    ...(params.workspaceManager !== undefined ? { workspaceManager: params.workspaceManager } : {}),
    ...(params.runDir !== undefined ? { runDir: params.runDir } : {}),
    maxBytes,
  })
}

export function createRunDiffPeekHandler(options: {
  readonly store: SprawlStore
  readonly getRunId: () => string
  readonly workspaceManager?: DiffPeekWorkspaceManager
  readonly runDir?: RunDirectory
  readonly maxBytes?: number
}): (request: DiffPeekRequest) => Promise<DiffPeekData> {
  return (request: DiffPeekRequest) =>
    inspectBranchDiffPeek({
      store: options.store,
      runId: options.getRunId(),
      agentId: request.agentId,
      ...(request.isDeliverable !== undefined ? { isDeliverable: request.isDeliverable } : {}),
      ...(options.workspaceManager !== undefined
        ? { workspaceManager: options.workspaceManager }
        : {}),
      ...(options.runDir !== undefined ? { runDir: options.runDir } : {}),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    })
}
