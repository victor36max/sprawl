import { copyFile, mkdir, readdir, realpath, rm, stat, symlink } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import {
  captureWorktreeSnapshot,
  DEFAULT_GIT_TIMEOUT_MS,
  deleteRefsByPrefix,
  parseNumstatOutput,
  runGit,
  withTempGitIndex,
} from '@/workspace/git'
import { isPathWithin, pathExists } from '@/workspace/paths'
import {
  assertSafeIdentifier,
  buildInternalSnapshotRef,
  isSafeIdentifier,
  resolveDefaultRunDir,
  resolveRunDirectories,
  WorkspaceError,
  type AgentWorkspace,
  type CleanupRunWorkspacesOptions,
  type CleanupRunWorkspacesResult,
  type ParentSnapshotResult,
  type ResolvedWorkspaceMode,
  type RunDirectories,
  type WorkspaceDetection,
  type WorkspaceDiffStats,
  type WorkspaceManagerOptions,
  type WorkspaceOperationOptions,
} from '@/workspace/types'

export const DEFAULT_MAX_SEED_BYTES = 10 * 1024 * 1024 // 10 MiB
export const DEFAULT_MAX_SEED_FILES = 500
export const SHARED_SYMLINK_NAME = '.sprawl-shared'

const SEED_EXCLUDED_NAMES = new Set(['.git', '.sprawl', 'node_modules', SHARED_SYMLINK_NAME])

interface SeedCandidate {
  readonly sourcePath: string
  readonly relativePath: string
  readonly size: number
}

interface SeedCollection {
  readonly files: readonly SeedCandidate[]
  readonly totalBytes: number
  readonly exceededReason: string | null
}

async function collectSeedFiles(options: {
  readonly sourceRoot: string
  readonly excludedAbsolutePaths: readonly string[]
  readonly maxBytes: number
  readonly maxFiles: number
}): Promise<SeedCollection> {
  const files: SeedCandidate[] = []
  let totalBytes = 0

  async function walk(currentDir: string): Promise<string | null> {
    const entries = await readdir(currentDir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      if (SEED_EXCLUDED_NAMES.has(entry.name) || entry.name.startsWith('sprawl-output-')) {
        continue
      }

      const fullPath = join(currentDir, entry.name)
      if (options.excludedAbsolutePaths.some((excluded) => isPathWithin(excluded, fullPath))) {
        continue
      }

      if (entry.isSymbolicLink()) {
        // Never follow symlinks when seeding initial sandboxes to avoid escaping sourceRoot or loops.
        continue
      }

      if (entry.isDirectory()) {
        const exceeded = await walk(fullPath)
        if (exceeded !== null) {
          return exceeded
        }
        continue
      }

      if (entry.isFile()) {
        const fileStat = await stat(fullPath)
        if (files.length + 1 > options.maxFiles) {
          return `file count exceeds maxSeedFiles (${String(options.maxFiles)})`
        }
        if (totalBytes + fileStat.size > options.maxBytes) {
          return `total size exceeds maxSeedBytes (${String(options.maxBytes)} bytes)`
        }
        totalBytes += fileStat.size
        files.push({
          sourcePath: fullPath,
          relativePath: relative(options.sourceRoot, fullPath),
          size: fileStat.size,
        })
      }
    }
    return null
  }

  const exceededReason = await walk(options.sourceRoot)
  return { files, totalBytes, exceededReason }
}

async function copySeedFiles(files: readonly SeedCandidate[], targetDir: string): Promise<void> {
  for (const file of files) {
    const destination = join(targetDir, file.relativePath)
    await mkdir(dirname(destination), { recursive: true })
    await copyFile(file.sourcePath, destination)
  }
}

async function copyDirectoryContents(sourceDir: string, destinationDir: string): Promise<void> {
  const entries = await readdir(sourceDir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === SHARED_SYMLINK_NAME) {
      continue
    }
    const srcPath = join(sourceDir, entry.name)
    const destPath = join(destinationDir, entry.name)
    if (entry.isSymbolicLink()) {
      continue
    }
    if (entry.isDirectory()) {
      await mkdir(destPath, { recursive: true })
      await copyDirectoryContents(srcPath, destPath)
    } else if (entry.isFile()) {
      await copyFile(srcPath, destPath)
    }
  }
}

async function linkSharedDirectory(sandboxPath: string, sharedDir: string): Promise<void> {
  const linkPath = join(sandboxPath, SHARED_SYMLINK_NAME)
  if (await pathExists(linkPath)) {
    return
  }
  await symlink(sharedDir, linkPath, 'dir')
}

export class WorkspaceManager {
  readonly runId: string
  readonly detection: WorkspaceDetection
  readonly directories: RunDirectories

  private readonly maxSeedBytes: number
  private readonly maxSeedFiles: number
  private readonly seedInitialInputs: boolean
  private readonly gitTimeoutMs: number
  private readonly signal: AbortSignal | undefined
  private readonly workspaces = new Map<string, AgentWorkspace>()
  private readonly warningList: string[]
  private initPromise: Promise<RunDirectories> | null = null
  private mutationQueue: Promise<void> = Promise.resolve()

  constructor(options: WorkspaceManagerOptions) {
    this.runId = assertSafeIdentifier(options.runId, 'runId')
    this.detection = options.detection
    const resolvedRunDir =
      options.runDir !== undefined
        ? resolve(options.runDir)
        : resolveDefaultRunDir(options.detection, this.runId, {
            ...(options.preferHomeForNonRepo !== undefined
              ? { preferHomeForNonRepo: options.preferHomeForNonRepo }
              : {}),
            ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
          })
    this.directories = resolveRunDirectories(resolvedRunDir)
    this.maxSeedBytes = options.maxSeedBytes ?? DEFAULT_MAX_SEED_BYTES
    this.maxSeedFiles = options.maxSeedFiles ?? DEFAULT_MAX_SEED_FILES
    this.seedInitialInputs = options.seedInitialInputs ?? true
    this.gitTimeoutMs = options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
    this.signal = options.signal
    this.warningList = [...options.detection.warnings]
  }

  private resolveSignal(callSignal?: AbortSignal): AbortSignal | undefined {
    if (this.signal !== undefined && callSignal !== undefined) {
      return AbortSignal.any([this.signal, callSignal])
    }
    return callSignal ?? this.signal
  }

  private assertNotAborted(signal: AbortSignal | undefined, operation: string): void {
    if (signal?.aborted) {
      throw new WorkspaceError('ABORTED', `${operation} aborted`, {
        operation,
        aborted: true,
        reason: signal.reason,
      })
    }
  }

  get warnings(): readonly string[] {
    return this.warningList
  }

  get workspaceMode(): ResolvedWorkspaceMode {
    return this.detection.workspaceMode
  }

  /**
   * Serializes workspace metadata mutations (worktree add/remove/prune, sandbox creation,
   * and cleanup) so concurrent manager calls cannot race on git worktree locks or duplicate IDs.
   */
  private async runSerialized<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.mutationQueue
    let release!: () => void
    this.mutationQueue = new Promise<void>((resolveRelease) => {
      release = resolveRelease
    })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }

  async init(): Promise<RunDirectories> {
    if (this.initPromise !== null) {
      return this.initPromise
    }
    const pending = (async (): Promise<RunDirectories> => {
      await mkdir(this.directories.runDir, { recursive: true })
      await mkdir(this.directories.sharedDir, { recursive: true })
      await mkdir(this.directories.logsDir, { recursive: true })
      await mkdir(this.directories.resultDir, { recursive: true })
      if (this.detection.workspaceMode === 'worktree') {
        await mkdir(this.directories.worktreesDir, { recursive: true })
      } else if (this.detection.workspaceMode === 'sandbox') {
        await mkdir(this.directories.sandboxesDir, { recursive: true })
      }
      return this.directories
    })()
    this.initPromise = pending
    try {
      return await pending
    } catch (error) {
      this.initPromise = null
      throw error
    }
  }

  getAgentWorkspace(agentId: string): AgentWorkspace | undefined {
    return this.workspaces.get(agentId)
  }

  listAgentWorkspaces(): readonly AgentWorkspace[] {
    return [...this.workspaces.values()]
  }

  getExpectedWorkspacePath(agentId: string): string {
    const safeId = assertSafeIdentifier(agentId, 'agentId')
    if (this.detection.workspaceMode === 'shared') {
      return this.detection.rootPath
    }
    return this.detection.workspaceMode === 'worktree'
      ? join(this.directories.worktreesDir, safeId)
      : join(this.directories.sandboxesDir, safeId)
  }

  private buildAgentWorkspaceRecord(options: {
    readonly agentId: string
    readonly workspacePath: string
    readonly agentSharedDir: string
    readonly baseCommit: string | null
    readonly parentSnapshotRef: string | null
  }): AgentWorkspace {
    const env: Record<string, string> = {
      SPRAWL_WORKSPACE_PATH: options.workspacePath,
      SPRAWL_SHARED_DIR: this.directories.sharedDir,
      SPRAWL_AGENT_SHARED_DIR: options.agentSharedDir,
    }
    return {
      agentId: options.agentId,
      mode: this.detection.mode,
      workspaceMode: this.detection.workspaceMode,
      path: options.workspacePath,
      sharedDir: this.directories.sharedDir,
      agentSharedDir: options.agentSharedDir,
      baseCommit: options.baseCommit,
      parentSnapshotRef: options.parentSnapshotRef,
      env,
      createdAt: new Date().toISOString(),
    }
  }

  async createRootWorkspace(
    agentId: string,
    options?: WorkspaceOperationOptions,
  ): Promise<AgentWorkspace> {
    const signal = this.resolveSignal(options?.signal)
    return this.runSerialized(() => this.createRootWorkspaceUnlocked(agentId, signal))
  }

  private async createRootWorkspaceUnlocked(
    agentId: string,
    signal: AbortSignal | undefined,
  ): Promise<AgentWorkspace> {
    this.assertNotAborted(signal, `createRootWorkspace(${agentId})`)
    const safeAgentId = assertSafeIdentifier(agentId, 'agentId')
    await this.init()

    const workspacePath = this.getExpectedWorkspacePath(safeAgentId)
    const agentSharedDir = join(this.directories.sharedDir, safeAgentId)

    if (this.detection.workspaceMode === 'shared') {
      if (this.workspaces.has(safeAgentId)) {
        throw new WorkspaceError(
          'FILE_EXISTS',
          `Workspace for agent "${safeAgentId}" is already registered in shared mode. Use reconnectAgentWorkspace() to resume.`,
          { agentId: safeAgentId, workspacePath },
        )
      }
      if (!(await pathExists(workspacePath))) {
        throw new WorkspaceError(
          'WORKSPACE_NOT_FOUND',
          `Shared workspace root does not exist at ${workspacePath}.`,
          { agentId: safeAgentId, workspacePath },
        )
      }
      await mkdir(agentSharedDir, { recursive: true })
      const record = this.buildAgentWorkspaceRecord({
        agentId: safeAgentId,
        workspacePath,
        agentSharedDir,
        baseCommit: this.detection.baseCommit,
        parentSnapshotRef: null,
      })
      this.workspaces.set(safeAgentId, record)
      return record
    }

    if (await pathExists(workspacePath)) {
      throw new WorkspaceError(
        'FILE_EXISTS',
        `Workspace for agent "${safeAgentId}" already exists at ${workspacePath}. Use reconnectAgentWorkspace() to resume.`,
        { agentId: safeAgentId, workspacePath },
      )
    }

    await mkdir(agentSharedDir, { recursive: true })
    const signalOpt = signal !== undefined ? { signal } : {}

    if (this.detection.workspaceMode === 'worktree') {
      await runGit(['worktree', 'add', '--detach', workspacePath, this.detection.baseCommit], {
        cwd: this.detection.rootPath,
        timeoutMs: this.gitTimeoutMs,
        ...signalOpt,
      })

      const record = this.buildAgentWorkspaceRecord({
        agentId: safeAgentId,
        workspacePath,
        agentSharedDir,
        baseCommit: this.detection.baseCommit,
        parentSnapshotRef: null,
      })
      this.workspaces.set(safeAgentId, record)
      return record
    }

    await mkdir(workspacePath, { recursive: true })
    if (this.seedInitialInputs) {
      const canonicalRunDir = await realpath(this.directories.runDir)
      const collection = await collectSeedFiles({
        sourceRoot: this.detection.rootPath,
        excludedAbsolutePaths: [canonicalRunDir],
        maxBytes: this.maxSeedBytes,
        maxFiles: this.maxSeedFiles,
      })
      if (collection.exceededReason !== null) {
        const message = `Skipped seeding initial inputs into sandbox for ${safeAgentId}: ${collection.exceededReason}.`
        if (!this.warningList.includes(message)) {
          this.warningList.push(message)
        }
      } else {
        await copySeedFiles(collection.files, workspacePath)
      }
    }
    await linkSharedDirectory(workspacePath, this.directories.sharedDir)

    const record = this.buildAgentWorkspaceRecord({
      agentId: safeAgentId,
      workspacePath,
      agentSharedDir,
      baseCommit: null,
      parentSnapshotRef: null,
    })
    this.workspaces.set(safeAgentId, record)
    return record
  }

  async snapshotParent(
    parentAgentId: string,
    options?: WorkspaceOperationOptions,
  ): Promise<ParentSnapshotResult> {
    const signal = this.resolveSignal(options?.signal)
    return this.runSerialized(() => this.snapshotParentUnlocked(parentAgentId, signal))
  }

  private async snapshotParentUnlocked(
    parentAgentId: string,
    signal: AbortSignal | undefined,
  ): Promise<ParentSnapshotResult> {
    this.assertNotAborted(signal, `snapshotParent(${parentAgentId})`)
    if (this.detection.workspaceMode !== 'worktree') {
      throw new WorkspaceError(
        'MODE_MISMATCH',
        'snapshotParent() is only supported in worktree mode.',
        { mode: this.detection.mode, workspaceMode: this.detection.workspaceMode, parentAgentId },
      )
    }

    const safeParentId = assertSafeIdentifier(parentAgentId, 'parentAgentId')
    const parentPath = this.getExpectedWorkspacePath(safeParentId)
    if (!(await pathExists(parentPath))) {
      throw new WorkspaceError(
        'WORKSPACE_NOT_FOUND',
        `Parent workspace for "${safeParentId}" does not exist at ${parentPath}.`,
        { parentAgentId: safeParentId, parentPath },
      )
    }

    const refName = buildInternalSnapshotRef(this.runId, safeParentId)
    const snapshot = await captureWorktreeSnapshot({
      worktreePath: parentPath,
      repoRoot: this.detection.rootPath,
      message: `sprawl snapshot ${this.runId}/${safeParentId}`,
      refName,
      timeoutMs: this.gitTimeoutMs,
      ...(signal !== undefined ? { signal } : {}),
    })

    return {
      parentAgentId: safeParentId,
      commit: snapshot.commit,
      refName,
      wasDirty: snapshot.wasDirty,
    }
  }

  async createChildWorkspace(
    parentAgentId: string,
    childAgentId: string,
    options?: WorkspaceOperationOptions,
  ): Promise<AgentWorkspace> {
    const [child] = await this.createChildWorkspaces(parentAgentId, [childAgentId], options)
    if (child === undefined) {
      throw new WorkspaceError(
        'WORKSPACE_NOT_FOUND',
        `Failed to create child workspace "${childAgentId}" from "${parentAgentId}".`,
      )
    }
    return child
  }

  async createChildWorkspaces(
    parentAgentId: string,
    childAgentIds: readonly string[],
    options?: WorkspaceOperationOptions,
  ): Promise<readonly AgentWorkspace[]> {
    const signal = this.resolveSignal(options?.signal)
    return this.runSerialized(() =>
      this.createChildWorkspacesUnlocked(parentAgentId, childAgentIds, signal),
    )
  }

  private async createChildWorkspacesUnlocked(
    parentAgentId: string,
    childAgentIds: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<readonly AgentWorkspace[]> {
    this.assertNotAborted(signal, `createChildWorkspaces(${parentAgentId})`)
    const safeParentId = assertSafeIdentifier(parentAgentId, 'parentAgentId')
    const safeChildIds = childAgentIds.map((id) => assertSafeIdentifier(id, 'childAgentId'))
    const uniqueIds = new Set(safeChildIds)
    if (uniqueIds.size !== safeChildIds.length) {
      throw new WorkspaceError(
        'INVALID_ID',
        'Duplicate childAgentId values provided to createChildWorkspaces().',
        { childAgentIds: safeChildIds },
      )
    }
    if (safeChildIds.length === 0) {
      return []
    }

    await this.init()

    const parentPath = this.getExpectedWorkspacePath(safeParentId)
    if (!(await pathExists(parentPath))) {
      throw new WorkspaceError(
        'WORKSPACE_NOT_FOUND',
        `Parent workspace for "${safeParentId}" does not exist at ${parentPath}.`,
        { parentAgentId: safeParentId, parentPath },
      )
    }

    if (this.detection.workspaceMode === 'shared') {
      for (const childId of safeChildIds) {
        if (this.workspaces.has(childId)) {
          throw new WorkspaceError(
            'FILE_EXISTS',
            `Child workspace for "${childId}" is already registered in shared mode.`,
            { childAgentId: childId, childPath: this.detection.rootPath },
          )
        }
      }

      const created: AgentWorkspace[] = []
      try {
        for (const childId of safeChildIds) {
          this.assertNotAborted(signal, `createChildWorkspaces(${parentAgentId})`)
          const agentSharedDir = join(this.directories.sharedDir, childId)
          await mkdir(agentSharedDir, { recursive: true })
          const record = this.buildAgentWorkspaceRecord({
            agentId: childId,
            workspacePath: this.detection.rootPath,
            agentSharedDir,
            baseCommit: this.detection.baseCommit,
            parentSnapshotRef: null,
          })
          this.workspaces.set(childId, record)
          created.push(record)
        }
        return created
      } catch (error) {
        for (const partial of created) {
          this.workspaces.delete(partial.agentId)
        }
        throw error
      }
    }

    for (const childId of safeChildIds) {
      const childPath = this.getExpectedWorkspacePath(childId)
      if (await pathExists(childPath)) {
        throw new WorkspaceError(
          'FILE_EXISTS',
          `Child workspace for "${childId}" already exists at ${childPath}.`,
          { childAgentId: childId, childPath },
        )
      }
    }

    const signalOpt = signal !== undefined ? { signal } : {}
    const created: AgentWorkspace[] = []
    let inProgressChildId: string | null = null
    try {
      if (this.detection.workspaceMode === 'worktree') {
        const snapshot = await this.snapshotParentUnlocked(safeParentId, signal)
        for (const childId of safeChildIds) {
          this.assertNotAborted(signal, `createChildWorkspaces(${parentAgentId})`)
          inProgressChildId = childId
          const childPath = this.getExpectedWorkspacePath(childId)
          const agentSharedDir = join(this.directories.sharedDir, childId)
          await mkdir(agentSharedDir, { recursive: true })
          await runGit(['worktree', 'add', '--detach', childPath, snapshot.commit], {
            cwd: this.detection.rootPath,
            timeoutMs: this.gitTimeoutMs,
            ...signalOpt,
          })

          const record = this.buildAgentWorkspaceRecord({
            agentId: childId,
            workspacePath: childPath,
            agentSharedDir,
            baseCommit: snapshot.commit,
            parentSnapshotRef: snapshot.refName,
          })
          this.workspaces.set(childId, record)
          created.push(record)
          inProgressChildId = null
        }
        return created
      }

      for (const childId of safeChildIds) {
        this.assertNotAborted(signal, `createChildWorkspaces(${parentAgentId})`)
        inProgressChildId = childId
        const childPath = this.getExpectedWorkspacePath(childId)
        const agentSharedDir = join(this.directories.sharedDir, childId)
        await mkdir(childPath, { recursive: true })
        await mkdir(agentSharedDir, { recursive: true })
        await copyDirectoryContents(parentPath, childPath)
        await linkSharedDirectory(childPath, this.directories.sharedDir)

        const record = this.buildAgentWorkspaceRecord({
          agentId: childId,
          workspacePath: childPath,
          agentSharedDir,
          baseCommit: null,
          parentSnapshotRef: null,
        })
        this.workspaces.set(childId, record)
        created.push(record)
        inProgressChildId = null
      }
      return created
    } catch (error) {
      // Never pass an already-aborted signal into rollback cleanup so partial worktrees are always removed.
      if (inProgressChildId !== null) {
        await this.removeAgentWorkspaceUnlocked(inProgressChildId, undefined)
      }
      for (const partial of created) {
        await this.removeAgentWorkspaceUnlocked(partial.agentId, undefined)
      }
      throw error
    }
  }

  async reconnectAgentWorkspace(
    agentId: string,
    options?: WorkspaceOperationOptions,
  ): Promise<AgentWorkspace> {
    const signal = this.resolveSignal(options?.signal)
    return this.runSerialized(() => this.reconnectAgentWorkspaceUnlocked(agentId, signal))
  }

  private async reconnectAgentWorkspaceUnlocked(
    agentId: string,
    signal: AbortSignal | undefined,
  ): Promise<AgentWorkspace> {
    this.assertNotAborted(signal, `reconnectAgentWorkspace(${agentId})`)
    const safeAgentId = assertSafeIdentifier(agentId, 'agentId')
    await this.init()

    const workspacePath = this.getExpectedWorkspacePath(safeAgentId)
    if (!(await pathExists(workspacePath))) {
      throw new WorkspaceError(
        'WORKSPACE_NOT_FOUND',
        `Cannot reconnect workspace for "${safeAgentId}": ${workspacePath} does not exist.`,
        { agentId: safeAgentId, workspacePath },
      )
    }

    const agentSharedDir = join(this.directories.sharedDir, safeAgentId)
    await mkdir(agentSharedDir, { recursive: true })
    const signalOpt = signal !== undefined ? { signal } : {}

    let baseCommit: string | null = null
    if (this.detection.workspaceMode === 'worktree') {
      const head = await runGit(['rev-parse', 'HEAD'], {
        cwd: workspacePath,
        timeoutMs: this.gitTimeoutMs,
        ...signalOpt,
      })
      baseCommit = head.stdout.trim()
    } else if (this.detection.workspaceMode === 'shared') {
      baseCommit = this.detection.baseCommit
    } else {
      await linkSharedDirectory(workspacePath, this.directories.sharedDir)
    }

    const record = this.buildAgentWorkspaceRecord({
      agentId: safeAgentId,
      workspacePath,
      agentSharedDir,
      baseCommit,
      parentSnapshotRef: null,
    })
    this.workspaces.set(safeAgentId, record)
    return record
  }

  async inspectAgentDiff(
    agentId: string,
    options?: WorkspaceOperationOptions,
  ): Promise<WorkspaceDiffStats> {
    const signal = this.resolveSignal(options?.signal)
    this.assertNotAborted(signal, `inspectAgentDiff(${agentId})`)
    if (this.detection.workspaceMode !== 'worktree') {
      throw new WorkspaceError(
        'MODE_MISMATCH',
        'inspectAgentDiff() is only supported in worktree mode.',
        { mode: this.detection.mode, workspaceMode: this.detection.workspaceMode, agentId },
      )
    }

    const safeAgentId = assertSafeIdentifier(agentId, 'agentId')
    const worktreePath = this.getExpectedWorkspacePath(safeAgentId)
    if (!(await pathExists(worktreePath))) {
      throw new WorkspaceError(
        'WORKSPACE_NOT_FOUND',
        `Agent workspace for "${safeAgentId}" does not exist at ${worktreePath}.`,
        { agentId: safeAgentId, worktreePath },
      )
    }

    const signalOpt = signal !== undefined ? { signal } : {}
    const baseCommit = this.detection.baseCommit
    const headResult = await runGit(['rev-parse', 'HEAD'], {
      cwd: worktreePath,
      timeoutMs: this.gitTimeoutMs,
      ...signalOpt,
    })
    const headCommit = headResult.stdout.trim()

    return withTempGitIndex(
      {
        worktreePath,
        baseTreeish: headCommit,
        tempDir: this.directories.runDir,
        timeoutMs: this.gitTimeoutMs,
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
            baseCommit,
          ],
          {
            cwd: worktreePath,
            env: tempIndexEnv,
            timeoutMs: this.gitTimeoutMs,
            ...signalOpt,
          },
        )
        return parseNumstatOutput(numstat.stdout, baseCommit, headCommit)
      },
    )
  }

  async removeAgentWorkspace(
    agentId: string,
    options?: WorkspaceOperationOptions,
  ): Promise<boolean> {
    const signal = this.resolveSignal(options?.signal)
    return this.runSerialized(() => this.removeAgentWorkspaceUnlocked(agentId, signal))
  }

  private async removeAgentWorkspaceUnlocked(
    agentId: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    this.assertNotAborted(signal, `removeAgentWorkspace(${agentId})`)
    const safeAgentId = assertSafeIdentifier(agentId, 'agentId')
    if (this.detection.workspaceMode === 'shared') {
      // Never delete or reset the user's shared working directory; only unregister agent tracking.
      return this.workspaces.delete(safeAgentId)
    }

    const workspacePath = this.getExpectedWorkspacePath(safeAgentId)
    const existedOnDisk = await pathExists(workspacePath)
    const existedInMap = this.workspaces.delete(safeAgentId)
    const signalOpt = signal !== undefined ? { signal } : {}

    if (this.detection.workspaceMode === 'worktree') {
      if (existedOnDisk) {
        await runGit(['worktree', 'remove', '--force', workspacePath], {
          cwd: this.detection.rootPath,
          timeoutMs: this.gitTimeoutMs,
          allowFailure: true,
          ...signalOpt,
        })
        await rm(workspacePath, { recursive: true, force: true })
      }
      await runGit(['worktree', 'prune'], {
        cwd: this.detection.rootPath,
        timeoutMs: this.gitTimeoutMs,
        allowFailure: true,
        ...signalOpt,
      })
      return existedOnDisk || existedInMap
    }

    if (existedOnDisk) {
      await rm(workspacePath, { recursive: true, force: true })
    }
    return existedOnDisk || existedInMap
  }

  async cleanupRunWorkspaces(
    options?: CleanupRunWorkspacesOptions,
  ): Promise<CleanupRunWorkspacesResult> {
    const signal = this.resolveSignal(options?.signal)
    return this.runSerialized(() => this.cleanupRunWorkspacesUnlocked(options, signal))
  }

  private async cleanupRunWorkspacesUnlocked(
    options: CleanupRunWorkspacesOptions | undefined,
    signal: AbortSignal | undefined,
  ): Promise<CleanupRunWorkspacesResult> {
    this.assertNotAborted(signal, 'cleanupRunWorkspaces')
    const signalOpt = signal !== undefined ? { signal } : {}
    const preserveSet = new Set(options?.preserveAgentIds ?? [])
    if (this.detection.workspaceMode === 'shared') {
      // Never touch or delete the user's shared repo/project directory during cleanup.
      const removedAgentIds: string[] = []
      const preservedAgentIds: string[] = []
      for (const agentId of [...this.workspaces.keys()].toSorted((a, b) => a.localeCompare(b))) {
        if (preserveSet.has(agentId)) {
          preservedAgentIds.push(agentId)
          continue
        }
        if (this.workspaces.delete(agentId)) {
          removedAgentIds.push(agentId)
        }
      }
      return {
        removedAgentIds,
        preservedAgentIds,
        removedRefs: [],
      }
    }

    const discoveredIds = new Set<string>(this.workspaces.keys())
    const strayDirPaths: string[] = []

    const containerDir =
      this.detection.workspaceMode === 'worktree'
        ? this.directories.worktreesDir
        : this.directories.sandboxesDir

    if (await pathExists(containerDir)) {
      const entries = await readdir(containerDir, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue
        }
        if (isSafeIdentifier(entry.name)) {
          discoveredIds.add(entry.name)
        } else if (!preserveSet.has(entry.name)) {
          const strayPath = join(containerDir, entry.name)
          if (isPathWithin(containerDir, strayPath) && strayPath !== containerDir) {
            strayDirPaths.push(strayPath)
          }
        }
      }
    }

    const removedAgentIds: string[] = []
    const preservedAgentIds: string[] = []

    for (const agentId of [...discoveredIds].toSorted((a, b) => a.localeCompare(b))) {
      if (preserveSet.has(agentId)) {
        preservedAgentIds.push(agentId)
        continue
      }
      const removed = await this.removeAgentWorkspaceUnlocked(agentId, signal)
      if (removed) {
        removedAgentIds.push(agentId)
      }
    }

    // Cleanly remove stray non-ID directories inside containerDir without aborting cleanup.
    for (const strayPath of strayDirPaths) {
      if (this.detection.workspaceMode === 'worktree') {
        await runGit(['worktree', 'remove', '--force', strayPath], {
          cwd: this.detection.rootPath,
          timeoutMs: this.gitTimeoutMs,
          allowFailure: true,
          ...signalOpt,
        })
      }
      await rm(strayPath, { recursive: true, force: true })
    }

    let removedRefs: string[] = []
    if (this.detection.workspaceMode === 'worktree') {
      await runGit(['worktree', 'prune'], {
        cwd: this.detection.rootPath,
        timeoutMs: this.gitTimeoutMs,
        allowFailure: true,
        ...signalOpt,
      })
      if (options?.removeInternalRefs) {
        removedRefs = await deleteRefsByPrefix({
          repoRoot: this.detection.rootPath,
          refPrefix: `refs/sprawl/${this.runId}`,
          timeoutMs: this.gitTimeoutMs,
          ...signalOpt,
        })
      }
    }

    return {
      removedAgentIds,
      preservedAgentIds,
      removedRefs,
    }
  }
}

export function createWorkspaceManager(options: WorkspaceManagerOptions): WorkspaceManager {
  return new WorkspaceManager(options)
}
