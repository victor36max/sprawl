import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mergeEnvRecords } from '@/adapters/path-utils'
import { buildSpawnPlan, isProcessGroupAlive, stopWindowsProcessTree } from '@/adapters/process'
import { normalizeBranchPaths, truncateUtf8Bytes } from '@/workspace/paths'
import {
  buildSnapshotCommitMessage,
  WorkspaceError,
  type WorkspaceDiffStats,
} from '@/workspace/types'

export const DEFAULT_GIT_TIMEOUT_MS = 30_000
export const DEFAULT_INSPECT_PATCH_MAX_BYTES = 65_536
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
  readonly baseEnv?: Readonly<Record<string, string | undefined>>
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
  const env = buildSanitizedGitEnv(options.env, options.baseEnv)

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

export interface InspectWorktreeDiffOptions {
  readonly worktreePath: string
  readonly baseCommit: string
  readonly paths?: readonly string[]
  readonly tempDir?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface InspectWorktreePatchOptions extends InspectWorktreeDiffOptions {
  readonly statOnly?: boolean
  readonly maxBytes?: number
}

export interface WorktreePatchInspectionResult {
  readonly diffStats: WorkspaceDiffStats
  readonly patch: string | null
  readonly truncated: boolean
  readonly totalBytes: number
}

export interface ApplyPatchToWorktreeOptions {
  readonly targetWorktreePath: string
  readonly patch: string
  readonly dryRun?: boolean
  readonly tempDir?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface ApplyPatchToWorktreeResult {
  readonly applied: boolean
  readonly dryRun: boolean
  readonly empty: boolean
  readonly conflict: boolean
  readonly conflictingPaths: readonly string[]
  readonly conflictingHunks: readonly string[]
  readonly errorOutput: string | null
}

export interface ResolveWorktreeForkBaseOptions {
  readonly sourceWorktreePath: string
  readonly targetWorktreePath?: string
  readonly fallbackBaseCommit: string
  readonly runId: string
  readonly callerAgentId: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

/**
 * Resolves the effective base commit when cherry-picking `sourceWorktreePath`
 * into `callerAgentId`'s worktree. Prefers the most recent ancestor commit of
 * source `HEAD` (within `fallbackBaseCommit..HEAD`) matching the caller's fork
 * snapshot (`sprawl snapshot <runId>/<callerId>`) or the `merge-base` of caller
 * `HEAD` and source `HEAD` when the caller committed cleanly before spawning,
 * falling back to `fallbackBaseCommit`.
 */
export async function resolveWorktreeForkBaseCommit(
  options: ResolveWorktreeForkBaseOptions,
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const signalOpt = options.signal !== undefined ? { signal: options.signal } : {}
  const expectedSubject = buildSnapshotCommitMessage(options.runId, options.callerAgentId)
  const runProbe = (args: readonly string[], cwd = options.sourceWorktreePath) =>
    runGit(args, { cwd, timeoutMs, allowFailure: true, ...signalOpt })

  const headResult = await runGit(['rev-parse', 'HEAD'], {
    cwd: options.sourceWorktreePath,
    timeoutMs,
    ...signalOpt,
  })
  const sourceHead = headResult.stdout.trim()

  let snapshotCommit: string | null = null
  if (sourceHead !== options.fallbackBaseCommit) {
    const logResult = await runProbe([
      'log',
      '--format=%H%x09%s',
      `${options.fallbackBaseCommit}..${sourceHead}`,
    ])
    if (logResult.exitCode === 0) {
      for (const line of logResult.stdout.split(/\r?\n/)) {
        const tabIndex = line.indexOf('\t')
        if (tabIndex <= 0) {
          continue
        }
        const commitHash = line.slice(0, tabIndex).trim()
        if (line.slice(tabIndex + 1).trim() === expectedSubject && commitHash.length > 0) {
          snapshotCommit = commitHash
          break
        }
      }
    }
  }

  let mergeBaseCommit: string | null = null
  if (options.targetWorktreePath !== undefined) {
    const callerHeadResult = await runProbe(['rev-parse', 'HEAD'], options.targetWorktreePath)
    const callerHead = callerHeadResult.exitCode === 0 ? callerHeadResult.stdout.trim() : ''
    if (callerHead.length > 0 && callerHead !== options.fallbackBaseCommit) {
      const mergeBaseResult = await runProbe(['merge-base', callerHead, sourceHead])
      const candidate = mergeBaseResult.exitCode === 0 ? mergeBaseResult.stdout.trim() : ''
      if (candidate.length > 0 && candidate !== options.fallbackBaseCommit) {
        const ancestorCheck = await runProbe([
          'merge-base',
          '--is-ancestor',
          options.fallbackBaseCommit,
          candidate,
        ])
        if (ancestorCheck.exitCode === 0) {
          mergeBaseCommit = candidate
        }
      }
    }
  }

  if (snapshotCommit !== null && mergeBaseCommit !== null && snapshotCommit !== mergeBaseCommit) {
    const snapshotIsOlder = await runProbe([
      'merge-base',
      '--is-ancestor',
      snapshotCommit,
      mergeBaseCommit,
    ])
    return snapshotIsOlder.exitCode === 0 ? mergeBaseCommit : snapshotCommit
  }

  return snapshotCommit ?? mergeBaseCommit ?? options.fallbackBaseCommit
}

/**
 * Stateless helper computing diffstat (`WorkspaceDiffStats`) for a git worktree
 * against `baseCommit`, capturing committed, staged, unstaged, deleted, and
 * non-ignored untracked changes without mutating the worktree or its index.
 */
export async function inspectWorktreeDiffStats(
  options: InspectWorktreeDiffOptions,
): Promise<WorkspaceDiffStats> {
  const result = await inspectWorktreePatch({
    ...options,
    statOnly: true,
  })
  return result.diffStats
}

/**
 * Stateless helper computing diffstat + uncommitted-aware unified patch for a
 * git worktree against `baseCommit` using an ephemeral `GIT_INDEX_FILE`.
 */
export async function inspectWorktreePatch(
  options: InspectWorktreePatchOptions,
): Promise<WorktreePatchInspectionResult> {
  const normalizedPaths = normalizeBranchPaths(options.paths)
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const signalOpt = options.signal !== undefined ? { signal: options.signal } : {}

  const headResult = await runGit(['rev-parse', 'HEAD'], {
    cwd: options.worktreePath,
    timeoutMs,
    ...signalOpt,
  })
  const headCommit = headResult.stdout.trim()

  const pathArgs = normalizedPaths.length > 0 ? ['--', ...normalizedPaths] : []

  return withTempGitIndex(
    {
      worktreePath: options.worktreePath,
      baseTreeish: headCommit,
      ...(options.tempDir !== undefined ? { tempDir: options.tempDir } : {}),
      timeoutMs,
      ...signalOpt,
    },
    async (tempIndexEnv) => {
      const numstat = await runGit(
        [
          '-c',
          'color.ui=false',
          'diff',
          '--no-color',
          '--no-ext-diff',
          '--no-textconv',
          '--cached',
          '--numstat',
          options.baseCommit,
          ...pathArgs,
        ],
        {
          cwd: options.worktreePath,
          env: tempIndexEnv,
          timeoutMs,
          ...signalOpt,
        },
      )
      const diffStats = parseNumstatOutput(numstat.stdout, options.baseCommit, headCommit)

      if (options.statOnly === true) {
        return {
          diffStats,
          patch: null,
          truncated: false,
          totalBytes: 0,
        }
      }

      const diffResult = await runGit(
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
          '--cached',
          options.baseCommit,
          ...pathArgs,
        ],
        {
          cwd: options.worktreePath,
          env: tempIndexEnv,
          timeoutMs,
          ...signalOpt,
        },
      )

      const rawPatch = diffResult.stdout
      if (options.maxBytes !== undefined) {
        const bounded = truncateUtf8Bytes(rawPatch, options.maxBytes)
        return {
          diffStats,
          patch: bounded.text,
          truncated: bounded.truncated,
          totalBytes: bounded.totalBytes,
        }
      }

      return {
        diffStats,
        patch: rawPatch,
        truncated: false,
        totalBytes: Buffer.byteLength(rawPatch, 'utf8'),
      }
    },
  )
}

/**
 * Extracts structured conflicting file paths and hunk messages from `git apply` stderr.
 */
export function parseGitApplyConflicts(output: string): {
  readonly conflictingPaths: readonly string[]
  readonly conflictingHunks: readonly string[]
} {
  const pathSet = new Set<string>()
  const conflictingPaths: string[] = []
  const hunkSet = new Set<string>()
  const conflictingHunks: string[] = []

  const addPath = (rawPath: string): void => {
    const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '')
    if (cleaned.length > 0 && !pathSet.has(cleaned)) {
      pathSet.add(cleaned)
      conflictingPaths.push(cleaned)
    }
  }

  const addHunk = (message: string): void => {
    const cleaned = message.trim()
    if (cleaned.length > 0 && !hunkSet.has(cleaned)) {
      hunkSet.add(cleaned)
      conflictingHunks.push(cleaned)
    }
  }

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0) {
      continue
    }

    const patchFailedMatch = /^error:\s+patch failed:\s+(.+?):(\d+)\s*$/i.exec(line)
    if (patchFailedMatch?.[1] && patchFailedMatch[2]) {
      addPath(patchFailedMatch[1])
      addHunk(`${patchFailedMatch[1]}:${patchFailedMatch[2]} (patch failed)`)
      continue
    }

    const fileErrorMatch =
      /^error:\s+(.+?):\s+(patch does not apply|already exists in working directory|No such file or directory|does not match index|cannot read the current contents of .*|file type changed|binary patch does not apply|has type \d+, expected \d+.*)$/i.exec(
        line,
      )
    if (fileErrorMatch?.[1] && fileErrorMatch[2]) {
      addPath(fileErrorMatch[1])
      addHunk(`${fileErrorMatch[1]}: ${fileErrorMatch[2]}`)
      continue
    }

    const genericErrorMatch = /^error:\s+(.+)$/i.exec(line)
    if (genericErrorMatch?.[1]) {
      addHunk(genericErrorMatch[1])
    }
  }

  return { conflictingPaths, conflictingHunks }
}

/**
 * Stateless helper that checks a unified patch with `git apply --check` before
 * applying it to `targetWorktreePath`. On any conflict, aborts cleanly without
 * modifying any files in `targetWorktreePath` and returns conflicting paths/hunks.
 */
export async function applyPatchToWorktree(
  options: ApplyPatchToWorktreeOptions,
): Promise<ApplyPatchToWorktreeResult> {
  const dryRun = options.dryRun === true
  if (options.patch.trim().length === 0) {
    return {
      applied: false,
      dryRun,
      empty: true,
      conflict: false,
      conflictingPaths: [],
      conflictingHunks: [],
      errorOutput: null,
    }
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const signalOpt = options.signal !== undefined ? { signal: options.signal } : {}
  const tempPatchPath = join(
    options.tempDir ?? tmpdir(),
    `sprawl-cherry-pick-${randomUUID()}.patch`,
  )

  try {
    await writeFile(tempPatchPath, options.patch, 'utf8')

    const checkResult = await runGit(['apply', '--check', tempPatchPath], {
      cwd: options.targetWorktreePath,
      timeoutMs,
      allowFailure: true,
      ...signalOpt,
    })

    if (checkResult.exitCode !== 0) {
      const errorOutput = checkResult.stderr.trim() || checkResult.stdout.trim()
      const parsed = parseGitApplyConflicts(errorOutput)
      return {
        applied: false,
        dryRun,
        empty: false,
        conflict: true,
        conflictingPaths: parsed.conflictingPaths,
        conflictingHunks: parsed.conflictingHunks,
        errorOutput: errorOutput.length > 0 ? errorOutput : 'git apply --check failed',
      }
    }

    if (dryRun) {
      return {
        applied: false,
        dryRun: true,
        empty: false,
        conflict: false,
        conflictingPaths: [],
        conflictingHunks: [],
        errorOutput: null,
      }
    }

    const applyResult = await runGit(['apply', tempPatchPath], {
      cwd: options.targetWorktreePath,
      timeoutMs,
      allowFailure: true,
      ...signalOpt,
    })

    if (applyResult.exitCode !== 0) {
      const errorOutput = applyResult.stderr.trim() || applyResult.stdout.trim()
      const parsed = parseGitApplyConflicts(errorOutput)
      return {
        applied: false,
        dryRun: false,
        empty: false,
        conflict: true,
        conflictingPaths: parsed.conflictingPaths,
        conflictingHunks: parsed.conflictingHunks,
        errorOutput: errorOutput.length > 0 ? errorOutput : 'git apply failed',
      }
    }

    return {
      applied: true,
      dryRun: false,
      empty: false,
      conflict: false,
      conflictingPaths: [],
      conflictingHunks: [],
      errorOutput: null,
    }
  } finally {
    await rm(tempPatchPath, { force: true })
  }
}
