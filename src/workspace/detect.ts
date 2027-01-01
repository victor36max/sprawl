import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { resolveExecutableOnPath } from '@/adapters/path-utils'
import {
  DEFAULT_GIT_TIMEOUT_MS,
  isSprawlInternalPath,
  parsePorcelainStatus,
  runGit,
} from '@/workspace/git'
import { canonicalizePath } from '@/workspace/paths'
import {
  WorkspaceError,
  type NonRepoWorkspaceDetection,
  type RepoWorkspaceDetection,
  type RequestedWorkspaceMode,
  type SharedWorkspaceDetection,
  type WorkspaceDetection,
} from '@/workspace/types'

export interface DetectWorkspaceOptions {
  readonly workspaceMode?: RequestedWorkspaceMode
  readonly gitTimeoutMs?: number
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly signal?: AbortSignal
}

const MAX_DIRTY_PREVIEW = 5

function formatUncommittedWarning(dirtyFiles: readonly string[], baseCommit: string): string {
  const shortCommit = baseCommit.slice(0, 12)
  const preview = dirtyFiles.slice(0, MAX_DIRTY_PREVIEW).join(', ')
  const remainder =
    dirtyFiles.length > MAX_DIRTY_PREVIEW
      ? ` (+${String(dirtyFiles.length - MAX_DIRTY_PREVIEW)} more)`
      : ''
  return (
    `Detected ${String(dirtyFiles.length)} uncommitted change(s) in working tree (${preview}${remainder}). ` +
    `Agent worktrees will branch cleanly from HEAD (${shortCommit}); your working tree will not be mutated during the run.`
  )
}

export async function detectWorkspace(
  targetDir: string,
  options: DetectWorkspaceOptions & { readonly workspaceMode: 'worktree' },
): Promise<RepoWorkspaceDetection>
export async function detectWorkspace(
  targetDir: string,
  options: DetectWorkspaceOptions & { readonly workspaceMode: 'shared' },
): Promise<SharedWorkspaceDetection>
export async function detectWorkspace(
  targetDir: string,
  options: DetectWorkspaceOptions & { readonly workspaceMode: 'sandbox' },
): Promise<NonRepoWorkspaceDetection>
export async function detectWorkspace(
  targetDir: string,
  options?: DetectWorkspaceOptions & { readonly workspaceMode?: 'auto' },
): Promise<RepoWorkspaceDetection | NonRepoWorkspaceDetection>
export async function detectWorkspace(
  targetDir: string,
  options?: DetectWorkspaceOptions,
): Promise<WorkspaceDetection>
export async function detectWorkspace(
  targetDir: string,
  options?: DetectWorkspaceOptions,
): Promise<WorkspaceDetection> {
  const requestedMode: RequestedWorkspaceMode = options?.workspaceMode ?? 'auto'
  const timeoutMs = options?.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const baseEnvOpt = options?.env !== undefined ? { baseEnv: options.env } : {}
  const signalOpt = options?.signal !== undefined ? { signal: options.signal } : {}
  if (options?.signal?.aborted) {
    throw new WorkspaceError('ABORTED', `detectWorkspace(${targetDir}) aborted before start`, {
      targetPath: targetDir,
      aborted: true,
      reason: options.signal.reason,
    })
  }
  const resolvedTarget = resolve(targetDir)

  let targetStat
  try {
    targetStat = await stat(resolvedTarget)
  } catch (error) {
    throw new WorkspaceError(
      'WORKSPACE_NOT_FOUND',
      `Target directory does not exist: ${resolvedTarget}`,
      { targetPath: resolvedTarget, cause: error instanceof Error ? error.message : String(error) },
    )
  }

  if (!targetStat.isDirectory()) {
    throw new WorkspaceError(
      'WORKSPACE_NOT_FOUND',
      `Target path is not a directory: ${resolvedTarget}`,
      { targetPath: resolvedTarget },
    )
  }

  const canonicalTarget = await canonicalizePath(resolvedTarget)

  if (requestedMode === 'sandbox') {
    const sandboxDetection: NonRepoWorkspaceDetection = {
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      targetPath: canonicalTarget,
      rootPath: canonicalTarget,
      baseCommit: null,
      currentBranch: null,
      hasUncommittedChanges: false,
      dirtyFiles: [],
      warnings: [],
    }
    return sandboxDetection
  }

  let topLevelResult
  let gitMissing = false
  if (options?.env !== undefined) {
    const resolvedGit = await resolveExecutableOnPath('git', { env: options.env })
    if (resolvedGit === undefined) {
      gitMissing = true
    }
  }
  if (!gitMissing) {
    try {
      topLevelResult = await runGit(['rev-parse', '--show-toplevel'], {
        cwd: canonicalTarget,
        timeoutMs,
        allowFailure: true,
        ...baseEnvOpt,
        ...signalOpt,
      })
    } catch (error) {
      if (
        error instanceof WorkspaceError &&
        error.code === 'GIT_ERROR' &&
        error.details?.['errno'] === 'ENOENT'
      ) {
        gitMissing = true
      } else {
        throw error
      }
    }
  }

  const topLevelStdout =
    !gitMissing && topLevelResult !== undefined && topLevelResult.exitCode === 0
      ? topLevelResult.stdout.trim()
      : ''

  if (topLevelStdout.length === 0) {
    if (requestedMode === 'worktree') {
      throw new WorkspaceError(
        'MODE_MISMATCH',
        gitMissing
          ? `Workspace mode "worktree" requires git on PATH and a git repository, but git was not found. Use --workspace-mode shared or --workspace-mode sandbox instead.`
          : `Workspace mode "worktree" requires a git repository, but ${canonicalTarget} is not inside a git repository. Use --workspace-mode shared or --workspace-mode sandbox instead.`,
        { targetPath: canonicalTarget, requestedMode, gitMissing },
      )
    }

    if (requestedMode === 'shared') {
      const sharedNonRepo: SharedWorkspaceDetection = {
        mode: 'non-repo',
        workspaceMode: 'shared',
        targetPath: canonicalTarget,
        rootPath: canonicalTarget,
        baseCommit: null,
        currentBranch: null,
        hasUncommittedChanges: false,
        dirtyFiles: [],
        warnings: [],
      }
      return sharedNonRepo
    }

    const nonRepo: NonRepoWorkspaceDetection = {
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      targetPath: canonicalTarget,
      rootPath: canonicalTarget,
      baseCommit: null,
      currentBranch: null,
      hasUncommittedChanges: false,
      dirtyFiles: [],
      warnings: gitMissing
        ? ['git executable not found on PATH; running in non-repo sandbox mode.']
        : [],
    }
    return nonRepo
  }

  const repoRoot = await canonicalizePath(topLevelStdout)

  const headResult = await runGit(['rev-parse', '--verify', 'HEAD'], {
    cwd: repoRoot,
    timeoutMs,
    allowFailure: true,
    ...baseEnvOpt,
    ...signalOpt,
  })
  const hasValidHead = headResult.exitCode === 0 && headResult.stdout.trim().length > 0

  if (requestedMode === 'shared') {
    const baseCommit = hasValidHead ? headResult.stdout.trim() : null
    const branchResult = await runGit(['symbolic-ref', '--short', 'HEAD'], {
      cwd: repoRoot,
      timeoutMs,
      allowFailure: true,
      ...baseEnvOpt,
      ...signalOpt,
    })
    const currentBranch =
      branchResult.exitCode === 0 && branchResult.stdout.trim().length > 0
        ? branchResult.stdout.trim()
        : null

    const statusResult = await runGit(['status', '--porcelain', '--untracked-files=normal'], {
      cwd: repoRoot,
      timeoutMs,
      allowFailure: true,
      ...baseEnvOpt,
      ...signalOpt,
    })
    const dirtyFiles =
      statusResult.exitCode === 0
        ? parsePorcelainStatus(statusResult.stdout).filter((file) => !isSprawlInternalPath(file))
        : []
    const hasUncommittedChanges = dirtyFiles.length > 0

    const sharedRepo: SharedWorkspaceDetection = {
      mode: 'repo',
      workspaceMode: 'shared',
      targetPath: canonicalTarget,
      rootPath: repoRoot,
      baseCommit,
      currentBranch,
      hasUncommittedChanges,
      dirtyFiles,
      warnings: [],
    }
    return sharedRepo
  }

  if (!hasValidHead) {
    throw new WorkspaceError(
      'UNBORN_HEAD',
      `Git repository at ${repoRoot} has no commits yet (unborn HEAD). Create an initial commit before running sprawl in worktree mode, or run with --workspace-mode shared.`,
      { rootPath: repoRoot, stderr: headResult.stderr.trim() },
    )
  }

  const baseCommit = headResult.stdout.trim()

  const branchResult = await runGit(['symbolic-ref', '--short', 'HEAD'], {
    cwd: repoRoot,
    timeoutMs,
    allowFailure: true,
    ...baseEnvOpt,
    ...signalOpt,
  })
  const currentBranch =
    branchResult.exitCode === 0 && branchResult.stdout.trim().length > 0
      ? branchResult.stdout.trim()
      : null

  const statusResult = await runGit(['status', '--porcelain', '--untracked-files=normal'], {
    cwd: repoRoot,
    timeoutMs,
    ...baseEnvOpt,
    ...signalOpt,
  })
  const dirtyFiles = parsePorcelainStatus(statusResult.stdout).filter(
    (file) => !isSprawlInternalPath(file),
  )
  const hasUncommittedChanges = dirtyFiles.length > 0
  const warnings = hasUncommittedChanges ? [formatUncommittedWarning(dirtyFiles, baseCommit)] : []

  const repoDetection: RepoWorkspaceDetection = {
    mode: 'repo',
    workspaceMode: 'worktree',
    targetPath: canonicalTarget,
    rootPath: repoRoot,
    baseCommit,
    currentBranch,
    hasUncommittedChanges,
    dirtyFiles,
    warnings,
  }
  return repoDetection
}
