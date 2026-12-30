import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceError, type WorkspaceDiffStats } from '@/workspace/types'

export const DEFAULT_GIT_TIMEOUT_MS = 30_000
const PROCESS_KILL_GRACE_MS = 3_000

const GIT_ENV_KEYS_TO_STRIP = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_SUPER_PREFIX',
  'GIT_NAMESPACE',
] as const

const SPRAWL_COMMIT_IDENTITY_ENV = {
  GIT_AUTHOR_NAME: 'sprawl',
  GIT_AUTHOR_EMAIL: 'sprawl@local',
  GIT_COMMITTER_NAME: 'sprawl',
  GIT_COMMITTER_EMAIL: 'sprawl@local',
} as const

export interface GitCommandOptions {
  readonly cwd: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly timeoutMs?: number
  readonly allowFailure?: boolean
}

export interface GitCommandResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export function buildSanitizedGitEnv(
  overrides?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of GIT_ENV_KEYS_TO_STRIP) {
    delete env[key]
  }
  // Prevent interactive credential or editor prompts from hanging subprocesses.
  env['GIT_TERMINAL_PROMPT'] = '0'
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) {
        delete env[key]
      } else {
        env[key] = value
      }
    }
  }
  return env
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (pid === undefined) {
    return
  }
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal)
      return
    } catch {
      // Fall through to direct child kill if group does not exist.
    }
  }
  try {
    child.kill(signal)
  } catch {
    // Process already exited.
  }
}

export async function terminateChildProcessGroup(
  child: ChildProcess,
  graceMs = PROCESS_KILL_GRACE_MS,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return
  }

  await new Promise<void>((resolveExit) => {
    let settled = false
    const finish = (): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(escalateTimer)
      resolveExit()
    }

    child.once('close', finish)
    child.once('error', finish)

    killProcessGroup(child, 'SIGTERM')

    const escalateTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        killProcessGroup(child, 'SIGKILL')
      }
      finish()
    }, graceMs)
    escalateTimer.unref()
  })
}

export async function runGit(
  args: readonly string[],
  options: GitCommandOptions,
): Promise<GitCommandResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const env = buildSanitizedGitEnv(options.env)

  return new Promise<GitCommandResult>((resolvePromise, rejectPromise) => {
    const child = spawn('git', [...args], {
      cwd: options.cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let timedOut = false
    let settled = false

    const finalize = (fn: () => void): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      fn()
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk)
    })

    const timer = setTimeout(() => {
      timedOut = true
      void terminateChildProcessGroup(child).then(() => {
        finalize(() => {
          rejectPromise(
            new WorkspaceError(
              'GIT_ERROR',
              `git ${args.join(' ')} timed out after ${String(timeoutMs)}ms`,
              { args, cwd: options.cwd, timeoutMs },
            ),
          )
        })
      })
    }, timeoutMs)
    timer.unref()

    child.once('error', (error: NodeJS.ErrnoException) => {
      finalize(() => {
        rejectPromise(
          new WorkspaceError(
            'GIT_ERROR',
            `Failed to spawn git (${args.join(' ')}): ${error.message}`,
            { args, cwd: options.cwd, errno: error.code },
          ),
        )
      })
    })

    child.once('close', (code) => {
      if (timedOut) {
        return
      }
      const exitCode = code ?? 1
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      finalize(() => {
        if (exitCode !== 0 && !options.allowFailure) {
          rejectPromise(
            new WorkspaceError(
              'GIT_ERROR',
              `git ${args.join(' ')} failed with exit code ${String(exitCode)}: ${stderr.trim() || stdout.trim()}`,
              { args, cwd: options.cwd, exitCode, stdout, stderr },
            ),
          )
          return
        }
        resolvePromise({ exitCode, stdout, stderr })
      })
    })
  })
}

export interface SnapshotCommitResult {
  readonly commit: string
  readonly headCommit: string
  readonly wasDirty: boolean
}

/**
 * Captures the full working-tree state of `worktreePath` (tracked edits, staged edits,
 * deletions, and non-ignored untracked files) into a commit without ever mutating
 * the worktree's working files, real git index, or HEAD.
 */
export async function captureWorktreeSnapshot(options: {
  readonly worktreePath: string
  readonly repoRoot: string
  readonly message: string
  readonly refName?: string
  readonly timeoutMs?: number
}): Promise<SnapshotCommitResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const headResult = await runGit(['rev-parse', 'HEAD'], {
    cwd: options.worktreePath,
    timeoutMs,
  })
  const headCommit = headResult.stdout.trim()

  const headTreeResult = await runGit(['rev-parse', `${headCommit}^{tree}`], {
    cwd: options.worktreePath,
    timeoutMs,
  })
  const headTree = headTreeResult.stdout.trim()

  const statusResult = await runGit(['status', '--porcelain', '--untracked-files=normal'], {
    cwd: options.worktreePath,
    timeoutMs,
  })
  const statusLines = parsePorcelainStatus(statusResult.stdout)

  let snapshotCommit = headCommit
  let wasDirty = false

  if (statusLines.length > 0) {
    const tempIndexPath = join(tmpdir(), `sprawl-git-index-${randomUUID()}`)
    const tempIndexEnv = { GIT_INDEX_FILE: tempIndexPath }
    try {
      await runGit(['read-tree', headCommit], {
        cwd: options.worktreePath,
        env: tempIndexEnv,
        timeoutMs,
      })
      await runGit(['add', '-A'], {
        cwd: options.worktreePath,
        env: tempIndexEnv,
        timeoutMs,
      })
      const treeResult = await runGit(['write-tree'], {
        cwd: options.worktreePath,
        env: tempIndexEnv,
        timeoutMs,
      })
      const snapshotTree = treeResult.stdout.trim()

      if (snapshotTree !== headTree) {
        const commitResult = await runGit(
          ['commit-tree', snapshotTree, '-p', headCommit, '-m', options.message],
          {
            cwd: options.worktreePath,
            env: SPRAWL_COMMIT_IDENTITY_ENV,
            timeoutMs,
          },
        )
        snapshotCommit = commitResult.stdout.trim()
        wasDirty = true
      }
    } finally {
      await rm(tempIndexPath, { force: true })
    }
  }

  if (options.refName !== undefined) {
    await runGit(['update-ref', options.refName, snapshotCommit], {
      cwd: options.repoRoot,
      timeoutMs,
    })
  }

  return {
    commit: snapshotCommit,
    headCommit,
    wasDirty,
  }
}

export function parsePorcelainStatus(porcelainOutput: string): string[] {
  if (porcelainOutput.length === 0) {
    return []
  }
  const files: string[] = []
  for (const rawLine of porcelainOutput.split(/\r?\n/)) {
    if (rawLine.length < 4) {
      continue
    }
    const pathPart = rawLine.slice(3).trim()
    if (pathPart.length > 0) {
      files.push(pathPart)
    }
  }
  return files
}

export function parseNumstatOutput(
  numstatOutput: string,
  baseCommit: string,
  headCommit: string,
): WorkspaceDiffStats {
  let insertions = 0
  let deletions = 0
  const changedFiles: string[] = []

  for (const line of numstatOutput.split(/\r?\n/)) {
    if (line.trim().length === 0) {
      continue
    }
    const parts = line.split('\t')
    if (parts.length < 3) {
      continue
    }
    const added = parts[0]
    const removed = parts[1]
    const filePath = parts.slice(2).join('\t')
    if (added !== undefined && added !== '-') {
      const parsed = Number.parseInt(added, 10)
      if (!Number.isNaN(parsed)) {
        insertions += parsed
      }
    }
    if (removed !== undefined && removed !== '-') {
      const parsed = Number.parseInt(removed, 10)
      if (!Number.isNaN(parsed)) {
        deletions += parsed
      }
    }
    if (filePath.length > 0) {
      changedFiles.push(filePath)
    }
  }

  return {
    baseCommit,
    headCommit,
    hasChanges: changedFiles.length > 0,
    filesChanged: changedFiles.length,
    insertions,
    deletions,
    changedFiles,
  }
}

export async function computeCommitDiffStats(options: {
  readonly repoRoot: string
  readonly baseCommit: string
  readonly targetCommit: string
  readonly timeoutMs?: number
}): Promise<WorkspaceDiffStats> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const numstat = await runGit(['diff', '--numstat', options.baseCommit, options.targetCommit], {
    cwd: options.repoRoot,
    timeoutMs,
  })
  return parseNumstatOutput(numstat.stdout, options.baseCommit, options.targetCommit)
}

export async function createSquashPatch(options: {
  readonly repoRoot: string
  readonly baseCommit: string
  readonly targetCommit: string
  readonly timeoutMs?: number
}): Promise<string> {
  const result = await runGit(['diff', '--binary', options.baseCommit, options.targetCommit], {
    cwd: options.repoRoot,
    timeoutMs: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
  })
  return result.stdout
}

export async function deleteRefsByPrefix(options: {
  readonly repoRoot: string
  readonly refPrefix: string
  readonly timeoutMs?: number
}): Promise<string[]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const listResult = await runGit(['for-each-ref', '--format=%(refname)', options.refPrefix], {
    cwd: options.repoRoot,
    timeoutMs,
  })
  const refs = listResult.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

  for (const ref of refs) {
    await runGit(['update-ref', '-d', ref], {
      cwd: options.repoRoot,
      timeoutMs,
    })
  }
  return refs
}
