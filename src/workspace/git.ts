import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mergeEnvRecords } from '@/adapters/path-utils'
import { buildSpawnPlan, isProcessGroupAlive, stopWindowsProcessTree } from '@/adapters/process'
import { WorkspaceError, type WorkspaceDiffStats } from '@/workspace/types'

export const DEFAULT_GIT_TIMEOUT_MS = 30_000
export const SPRAWL_EXCLUDE_PATHSPEC = ':(top,exclude).sprawl'
const PROCESS_KILL_GRACE_MS = 3_000
const PROCESS_KILL_REAP_FALLBACK_MS = 1_000
const PROCESS_GROUP_POLL_MS = 25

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
  readonly signal?: AbortSignal
}

export interface GitCommandResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export function buildSanitizedGitEnv(
  overrides?: Readonly<Record<string, string | undefined>>,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env = mergeEnvRecords(baseEnv, undefined, { platform })
  const stripSet = new Set<string>(GIT_ENV_KEYS_TO_STRIP.map((key) => key.toLowerCase()))
  for (const key of Object.keys(env)) {
    const matchKey = platform === 'win32' ? key.toLowerCase() : key
    if (
      platform === 'win32'
        ? stripSet.has(matchKey)
        : (GIT_ENV_KEYS_TO_STRIP as readonly string[]).includes(key)
    ) {
      delete env[key]
    }
  }
  // Prevent interactive credential or editor prompts from hanging subprocesses.
  env['GIT_TERMINAL_PROMPT'] = '0'
  if (overrides) {
    const definedOverrides: Record<string, string> = {}
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) {
        if (platform === 'win32') {
          const lower = key.toLowerCase()
          for (const existingKey of Object.keys(env)) {
            if (existingKey.toLowerCase() === lower) {
              delete env[existingKey]
            }
          }
        } else {
          delete env[key]
        }
      } else {
        definedOverrides[key] = value
      }
    }
    return mergeEnvRecords(env, definedOverrides, { platform })
  }
  return env
}

export interface TerminateChildProcessOptions {
  readonly platform?: NodeJS.Platform
  readonly killWindowsTree?: (pid: number) => Promise<void>
}

export interface TerminableChildProcess {
  readonly pid?: number | undefined
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  kill(signal?: NodeJS.Signals | number): boolean
  once(event: 'close' | 'exit' | 'error', listener: () => void): unknown
  off(event: 'close' | 'exit' | 'error', listener: () => void): unknown
}

function killPosixProcessGroup(child: TerminableChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (pid === undefined) {
    return
  }
  try {
    process.kill(-pid, signal)
    return
  } catch {
    // Fall through to direct child kill if group does not exist.
  }
  try {
    child.kill(signal)
  } catch {
    // Process already exited.
  }
}

async function terminateWindowsChildProcess(
  child: TerminableChildProcess,
  graceMs: number,
  reapFallbackMs: number,
  options: TerminateChildProcessOptions,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return
  }

  let closed = false
  const isChildRunning = (): boolean =>
    !closed && child.exitCode === null && child.signalCode === null
  let resolveClosed!: () => void
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })

  const onCloseOrError = (): void => {
    if (closed) {
      return
    }
    closed = true
    resolveClosed()
  }

  child.once('close', onCloseOrError)
  child.once('error', onCloseOrError)

  const waitForCloseOrTimeout = async (ms: number): Promise<void> => {
    if (closed || ms <= 0) {
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms)
      timer.unref()
    })
    try {
      await Promise.race([closedPromise, timeoutPromise])
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
    }
  }

  const treeOptions = {
    ...(options.killWindowsTree !== undefined ? { killTree: options.killWindowsTree } : {}),
    isRunning: isChildRunning,
  }

  try {
    await stopWindowsProcessTree(child, 'SIGTERM', treeOptions)

    if (!closed && isChildRunning()) {
      await waitForCloseOrTimeout(graceMs)
    }

    if (isChildRunning()) {
      await stopWindowsProcessTree(child, 'SIGKILL', treeOptions)
    }

    if (!closed) {
      await waitForCloseOrTimeout(reapFallbackMs)
    }
  } finally {
    child.off('close', onCloseOrError)
    child.off('error', onCloseOrError)
  }
}

export async function terminateChildProcessGroup(
  child: TerminableChildProcess,
  graceMs = PROCESS_KILL_GRACE_MS,
  reapFallbackMs = PROCESS_KILL_REAP_FALLBACK_MS,
  options: TerminateChildProcessOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') {
    await terminateWindowsChildProcess(child, graceMs, reapFallbackMs, options)
    return
  }

  const pid = child.pid
  const groupAliveNow = (): boolean => pid !== undefined && isProcessGroupAlive(pid)

  const initiallyExited = child.exitCode !== null || child.signalCode !== null
  if (initiallyExited && !groupAliveNow()) {
    return
  }

  await new Promise<void>((resolveExit) => {
    let settled = false
    let leaderExited = initiallyExited
    let leaderClosed = initiallyExited
    let reapTimer: ReturnType<typeof setTimeout> | undefined
    let groupPollInterval: ReturnType<typeof setInterval> | undefined

    const finish = (): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(escalateTimer)
      if (reapTimer !== undefined) {
        clearTimeout(reapTimer)
      }
      if (groupPollInterval !== undefined) {
        clearInterval(groupPollInterval)
      }
      child.off('close', onClose)
      child.off('exit', onExit)
      child.off('error', onError)
      resolveExit()
    }

    const scheduleReapFallback = (delayMs: number): void => {
      if (reapTimer === undefined) {
        reapTimer = setTimeout(finish, delayMs)
        reapTimer.unref()
      }
    }

    const maybeFinishOrWait = (): void => {
      if (settled) {
        return
      }
      if (!groupAliveNow()) {
        if (leaderClosed) {
          finish()
          return
        }
        if (leaderExited) {
          // Leader exited and no descendants remain; wait briefly for stdio 'close'.
          scheduleReapFallback(Math.min(reapFallbackMs, 250))
        }
        return
      }
      // Descendants in -pid are still alive (e.g. leader exited while grandchild traps SIGTERM).
      // Keep escalateTimer running and poll so we resolve promptly once descendants exit.
      if (leaderExited && groupPollInterval === undefined) {
        groupPollInterval = setInterval(() => {
          maybeFinishOrWait()
        }, PROCESS_GROUP_POLL_MS)
        groupPollInterval.unref()
      }
    }

    const onClose = (): void => {
      leaderExited = true
      leaderClosed = true
      maybeFinishOrWait()
    }

    const onExit = (): void => {
      leaderExited = true
      maybeFinishOrWait()
    }

    const onError = (): void => {
      leaderExited = true
      leaderClosed = true
      maybeFinishOrWait()
    }

    child.once('close', onClose)
    child.once('exit', onExit)
    child.once('error', onError)

    killPosixProcessGroup(child, 'SIGTERM')

    if (initiallyExited) {
      maybeFinishOrWait()
    }

    const escalateTimer = setTimeout(() => {
      const leaderStillRunning = child.exitCode === null && child.signalCode === null
      if (leaderStillRunning || groupAliveNow()) {
        killPosixProcessGroup(child, 'SIGKILL')
      }
      // Confirm group teardown / reaping with a short safety fallback.
      maybeFinishOrWait()
      scheduleReapFallback(reapFallbackMs)
    }, graceMs)
    escalateTimer.unref()
  })
}

export async function runGit(
  args: readonly string[],
  options: GitCommandOptions,
): Promise<GitCommandResult> {
  if (options.signal?.aborted) {
    throw new WorkspaceError('ABORTED', `git ${args.join(' ')} aborted before launch`, {
      args,
      cwd: options.cwd,
      aborted: true,
      reason: options.signal.reason,
    })
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const env = buildSanitizedGitEnv(options.env)

  return new Promise<GitCommandResult>((resolvePromise, rejectPromise) => {
    const plan = buildSpawnPlan({
      command: 'git',
      args,
      env,
    })
    const child = spawn(plan.command, [...plan.args], {
      cwd: options.cwd,
      env,
      detached: plan.detached,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(plan.windowsHide ? { windowsHide: true } : {}),
      ...(plan.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let timedOut = false
    let aborted = false
    let settled = false

    const finalize = (fn: () => void): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      fn()
    }

    const onAbort = (): void => {
      if (aborted || timedOut || settled) {
        return
      }
      aborted = true
      clearTimeout(timer)
      void terminateChildProcessGroup(child).then(() => {
        finalize(() => {
          rejectPromise(
            new WorkspaceError('ABORTED', `git ${args.join(' ')} aborted`, {
              args,
              cwd: options.cwd,
              aborted: true,
              reason: options.signal?.reason,
            }),
          )
        })
      })
    }

    options.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk)
    })

    const timer = setTimeout(() => {
      if (aborted || settled) {
        return
      }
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
      if (timedOut || aborted) {
        return
      }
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
      if (timedOut || aborted) {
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

export interface TempGitIndexOptions {
  readonly worktreePath: string
  readonly baseTreeish: string
  readonly tempDir?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

/**
 * Stages the full working-tree state of `worktreePath` (tracked edits, deletions,
 * and non-ignored untracked files) into an ephemeral `GIT_INDEX_FILE`, executes
 * `callback` with that environment override, and removes the temporary index file.
 */
export async function withTempGitIndex<T>(
  options: TempGitIndexOptions,
  callback: (tempIndexEnv: Readonly<Record<string, string>>) => Promise<T>,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const signalOpt = options.signal !== undefined ? { signal: options.signal } : {}
  const tempIndexPath = join(options.tempDir ?? tmpdir(), `sprawl-git-index-${randomUUID()}`)
  const tempIndexEnv: Readonly<Record<string, string>> = { GIT_INDEX_FILE: tempIndexPath }

  try {
    await runGit(['read-tree', options.baseTreeish], {
      cwd: options.worktreePath,
      env: tempIndexEnv,
      timeoutMs,
      ...signalOpt,
    })
    await runGit(['add', '-A', '--', '.', SPRAWL_EXCLUDE_PATHSPEC], {
      cwd: options.worktreePath,
      env: tempIndexEnv,
      timeoutMs,
      ...signalOpt,
    })
    return await callback(tempIndexEnv)
  } finally {
    await rm(tempIndexPath, { force: true })
  }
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
  readonly signal?: AbortSignal
}): Promise<SnapshotCommitResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const signalOpt = options.signal !== undefined ? { signal: options.signal } : {}
  const headResult = await runGit(['rev-parse', 'HEAD'], {
    cwd: options.worktreePath,
    timeoutMs,
    ...signalOpt,
  })
  const headCommit = headResult.stdout.trim()

  const headTreeResult = await runGit(['rev-parse', `${headCommit}^{tree}`], {
    cwd: options.worktreePath,
    timeoutMs,
    ...signalOpt,
  })
  const headTree = headTreeResult.stdout.trim()

  const statusResult = await runGit(['status', '--porcelain', '--untracked-files=normal'], {
    cwd: options.worktreePath,
    timeoutMs,
    ...signalOpt,
  })
  const statusLines = parsePorcelainStatus(statusResult.stdout).filter(
    (entry) => !isSprawlInternalPath(entry),
  )

  let snapshotCommit = headCommit
  let wasDirty = false

  if (statusLines.length > 0) {
    await withTempGitIndex(
      {
        worktreePath: options.worktreePath,
        baseTreeish: headCommit,
        timeoutMs,
        ...signalOpt,
      },
      async (tempIndexEnv) => {
        const treeResult = await runGit(['write-tree'], {
          cwd: options.worktreePath,
          env: tempIndexEnv,
          timeoutMs,
          ...signalOpt,
        })
        const snapshotTree = treeResult.stdout.trim()

        if (snapshotTree !== headTree) {
          const commitResult = await runGit(
            [
              '-c',
              'commit.gpgsign=false',
              'commit-tree',
              '--no-gpg-sign',
              snapshotTree,
              '-p',
              headCommit,
              '-m',
              options.message,
            ],
            {
              cwd: options.worktreePath,
              env: SPRAWL_COMMIT_IDENTITY_ENV,
              timeoutMs,
              ...signalOpt,
            },
          )
          snapshotCommit = commitResult.stdout.trim()
          wasDirty = true
        }
      },
    )
  }

  if (options.refName !== undefined) {
    await runGit(['update-ref', options.refName, snapshotCommit], {
      cwd: options.repoRoot,
      timeoutMs,
      ...signalOpt,
    })
  }

  return {
    commit: snapshotCommit,
    headCommit,
    wasDirty,
  }
}

function normalizeGitStatusPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  const unquoted =
    trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
      ? trimmed.slice(1, -1)
      : trimmed
  return unquoted.replace(/\\/g, '/').replace(/^\.\//, '')
}

export function isSprawlInternalPath(rawPath: string): boolean {
  const parts = rawPath.split(' -> ')
  return parts.every((part) => {
    const normalized = normalizeGitStatusPath(part)
    return normalized === '.sprawl' || normalized.startsWith('.sprawl/')
  })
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
  readonly signal?: AbortSignal
}): Promise<WorkspaceDiffStats> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const signalOpt = options.signal !== undefined ? { signal: options.signal } : {}
  const numstat = await runGit(
    [
      '-c',
      'color.ui=false',
      'diff',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--numstat',
      options.baseCommit,
      options.targetCommit,
    ],
    {
      cwd: options.repoRoot,
      timeoutMs,
      ...signalOpt,
    },
  )
  return parseNumstatOutput(numstat.stdout, options.baseCommit, options.targetCommit)
}

export async function createSquashPatch(options: {
  readonly repoRoot: string
  readonly baseCommit: string
  readonly targetCommit: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}): Promise<string> {
  const signalOpt = options.signal !== undefined ? { signal: options.signal } : {}
  const result = await runGit(
    [
      '-c',
      'color.ui=false',
      '-c',
      'diff.noprefix=false',
      '-c',
      'diff.mnemonicPrefix=false',
      'diff',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--binary',
      options.baseCommit,
      options.targetCommit,
    ],
    {
      cwd: options.repoRoot,
      timeoutMs: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
      ...signalOpt,
    },
  )
  return result.stdout
}

export async function deleteRefsByPrefix(options: {
  readonly repoRoot: string
  readonly refPrefix: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}): Promise<string[]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const signalOpt = options.signal !== undefined ? { signal: options.signal } : {}
  const listResult = await runGit(['for-each-ref', '--format=%(refname)', options.refPrefix], {
    cwd: options.repoRoot,
    timeoutMs,
    ...signalOpt,
  })
  const refs = listResult.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

  for (const ref of refs) {
    await runGit(['update-ref', '-d', ref], {
      cwd: options.repoRoot,
      timeoutMs,
      ...signalOpt,
    })
  }
  return refs
}
