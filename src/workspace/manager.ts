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
  type RunDirectories,
  type WorkspaceDetection,
  type WorkspaceDiffStats,
  type WorkspaceManagerOptions,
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
    this.warningList = [...options.detection.warnings]
  }

  get warnings(): readonly string[] {
    return this.warningList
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
      if (this.detection.mode === 'repo') {
        await mkdir(this.directories.worktreesDir, { recursive: true })
      } else {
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
    return this.detection.mode === 'repo'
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
      path: options.workspacePath,
      sharedDir: this.directories.sharedDir,
      agentSharedDir: options.agentSharedDir,
      baseCommit: options.baseCommit,
      parentSnapshotRef: options.parentSnapshotRef,
      env,
      createdAt: new Date().toISOString(),
    }
  }

  async createRootWorkspace(agentId: string): Promise<AgentWorkspace> {
    return this.runSerialized(() => this.createRootWorkspaceUnlocked(agentId))
  }

  private async createRootWorkspaceUnlocked(agentId: string): Promise<AgentWorkspace> {
    const safeAgentId = assertSafeIdentifier(agentId, 'agentId')
    await this.init()

    const workspacePath = this.getExpectedWorkspacePath(safeAgentId)
    if (await pathExists(workspacePath)) {
      throw new WorkspaceError(
        'FILE_EXISTS',
        `Workspace for agent "${safeAgentId}" already exists at ${workspacePath}. Use reconnectAgentWorkspace() to resume.`,
        { agentId: safeAgentId, workspacePath },
      )
    }

    const agentSharedDir = join(this.directories.sharedDir, safeAgentId)
    await mkdir(agentSharedDir, { recursive: true })

    if (this.detection.mode === 'repo') {
      await runGit(['worktree', 'add', '--detach', workspacePath, this.detection.baseCommit], {
        cwd: this.detection.rootPath,
        timeoutMs: this.gitTimeoutMs,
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

  async snapshotParent(parentAgentId: string): Promise<ParentSnapshotResult> {
    return this.runSerialized(() => this.snapshotParentUnlocked(parentAgentId))
  }

  private async snapshotParentUnlocked(parentAgentId: string): Promise<ParentSnapshotResult> {
    if (this.detection.mode !== 'repo') {
      throw new WorkspaceError(
        'MODE_MISMATCH',
        'snapshotParent() is only supported in repo mode.',
        { mode: this.detection.mode, parentAgentId },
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
    })

    return {
      parentAgentId: safeParentId,
      commit: snapshot.commit,
      refName,
      wasDirty: snapshot.wasDirty,
    }
  }

  async createChildWorkspace(parentAgentId: string, childAgentId: string): Promise<AgentWorkspace> {
    const [child] = await this.createChildWorkspaces(parentAgentId, [childAgentId])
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
  ): Promise<readonly AgentWorkspace[]> {
    return this.runSerialized(() =>
      this.createChildWorkspacesUnlocked(parentAgentId, childAgentIds),
    )
  }

  private async createChildWorkspacesUnlocked(
    parentAgentId: string,
    childAgentIds: readonly string[],
  ): Promise<readonly AgentWorkspace[]> {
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

    const created: AgentWorkspace[] = []
    let inProgressChildId: string | null = null
    try {
      if (this.detection.mode === 'repo') {
        const snapshot = await this.snapshotParentUnlocked(safeParentId)
        for (const childId of safeChildIds) {
          inProgressChildId = childId
          const childPath = this.getExpectedWorkspacePath(childId)
          const agentSharedDir = join(this.directories.sharedDir, childId)
          await mkdir(agentSharedDir, { recursive: true })
          await runGit(['worktree', 'add', '--detach', childPath, snapshot.commit], {
            cwd: this.detection.rootPath,
            timeoutMs: this.gitTimeoutMs,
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
      if (inProgressChildId !== null) {
        await this.removeAgentWorkspaceUnlocked(inProgressChildId)
      }
      for (const partial of created) {
        await this.removeAgentWorkspaceUnlocked(partial.agentId)
      }
      throw error
    }
  }

  async reconnectAgentWorkspace(agentId: string): Promise<AgentWorkspace> {
    return this.runSerialized(() => this.reconnectAgentWorkspaceUnlocked(agentId))
  }

  private async reconnectAgentWorkspaceUnlocked(agentId: string): Promise<AgentWorkspace> {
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

    let baseCommit: string | null = null
    if (this.detection.mode === 'repo') {
      const head = await runGit(['rev-parse', 'HEAD'], {
        cwd: workspacePath,
        timeoutMs: this.gitTimeoutMs,
      })
      baseCommit = head.stdout.trim()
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

  async inspectAgentDiff(agentId: string): Promise<WorkspaceDiffStats> {
    if (this.detection.mode !== 'repo') {
      throw new WorkspaceError(
        'MODE_MISMATCH',
        'inspectAgentDiff() is only supported in repo mode.',
        { mode: this.detection.mode, agentId },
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

    const baseCommit = this.detection.baseCommit
    const headResult = await runGit(['rev-parse', 'HEAD'], {
      cwd: worktreePath,
      timeoutMs: this.gitTimeoutMs,
    })
    const headCommit = headResult.stdout.trim()

    return withTempGitIndex(
      {
        worktreePath,
        baseTreeish: headCommit,
        tempDir: this.directories.runDir,
        timeoutMs: this.gitTimeoutMs,
      },
      async (tempIndexEnv) => {
        const numstat = await runGit(
          ['diff', '--no-ext-diff', '--no-textconv', '--cached', '--numstat', baseCommit],
          {
            cwd: worktreePath,
            env: tempIndexEnv,
            timeoutMs: this.gitTimeoutMs,
          },
        )
        return parseNumstatOutput(numstat.stdout, baseCommit, headCommit)
      },
    )
  }

  async removeAgentWorkspace(agentId: string): Promise<boolean> {
    return this.runSerialized(() => this.removeAgentWorkspaceUnlocked(agentId))
  }

  private async removeAgentWorkspaceUnlocked(agentId: string): Promise<boolean> {
    const safeAgentId = assertSafeIdentifier(agentId, 'agentId')
    const workspacePath = this.getExpectedWorkspacePath(safeAgentId)
    const existedOnDisk = await pathExists(workspacePath)
    const existedInMap = this.workspaces.delete(safeAgentId)

    if (this.detection.mode === 'repo') {
      if (existedOnDisk) {
        await runGit(['worktree', 'remove', '--force', workspacePath], {
          cwd: this.detection.rootPath,
          timeoutMs: this.gitTimeoutMs,
          allowFailure: true,
        })
        await rm(workspacePath, { recursive: true, force: true })
      }
      await runGit(['worktree', 'prune'], {
        cwd: this.detection.rootPath,
        timeoutMs: this.gitTimeoutMs,
        allowFailure: true,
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
    return this.runSerialized(() => this.cleanupRunWorkspacesUnlocked(options))
  }

  private async cleanupRunWorkspacesUnlocked(
    options?: CleanupRunWorkspacesOptions,
  ): Promise<CleanupRunWorkspacesResult> {
    const preserveSet = new Set(options?.preserveAgentIds ?? [])
    const discoveredIds = new Set<string>(this.workspaces.keys())
    const strayDirPaths: string[] = []

    const containerDir =
      this.detection.mode === 'repo' ? this.directories.worktreesDir : this.directories.sandboxesDir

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
      const removed = await this.removeAgentWorkspaceUnlocked(agentId)
      if (removed) {
        removedAgentIds.push(agentId)
      }
    }

    // Cleanly remove stray non-ID directories inside containerDir without aborting cleanup.
    for (const strayPath of strayDirPaths) {
      if (this.detection.mode === 'repo') {
        await runGit(['worktree', 'remove', '--force', strayPath], {
          cwd: this.detection.rootPath,
          timeoutMs: this.gitTimeoutMs,
          allowFailure: true,
        })
      }
      await rm(strayPath, { recursive: true, force: true })
    }

    let removedRefs: string[] = []
    if (this.detection.mode === 'repo') {
      await runGit(['worktree', 'prune'], {
        cwd: this.detection.rootPath,
        timeoutMs: this.gitTimeoutMs,
        allowFailure: true,
      })
      if (options?.removeInternalRefs) {
        removedRefs = await deleteRefsByPrefix({
          repoRoot: this.detection.rootPath,
          refPrefix: `refs/sprawl/${this.runId}`,
          timeoutMs: this.gitTimeoutMs,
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
