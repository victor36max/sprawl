import { mkdir, readdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  applyPatchToWorktree,
  captureWorktreeSnapshot,
  DEFAULT_GIT_TIMEOUT_MS,
  deleteRefsByPrefix,
  inspectWorktreeDiffStats,
  inspectWorktreePatch,
  resolveWorktreeForkBaseCommit,
  runGit,
  type ApplyPatchToWorktreeResult,
  type WorktreePatchInspectionResult,
} from '@/workspace/git'
import { areSamePath, canonicalizePath, isPathWithin, pathExists } from '@/workspace/paths'
import {
  cherryPickSandboxBranch,
  cherryPickSharedBranch,
  inspectSandboxBranch,
  inspectSharedBranch,
  type CherryPickFilesResult,
  type CherryPickSharedBranchResult,
  type SandboxBranchInspectionResult,
  type SharedBranchInspectionResult,
} from '@/workspace/sandbox-branch'
import {
  collectSeedFiles,
  copyDirectoryContents,
  copySeedFiles,
  DEFAULT_MAX_SEED_BYTES,
  DEFAULT_MAX_SEED_FILES,
  DEFAULT_WORKSPACE_FS_OPS,
  formatSkippedEntriesWarning,
  linkSharedDirectory,
  removeSharedLinkIfPresent,
  SHARED_SYMLINK_NAME,
  type LinkSharedDirectoryOptions,
  type LinkSharedDirectoryResult,
} from '@/workspace/sandbox-fs'
import {
  assertSafeIdentifier,
  buildInternalSnapshotRef,
  buildSnapshotCommitMessage,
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
  type WorkspaceFsOperations,
  type WorkspaceManagerOptions,
  type WorkspaceOperationOptions,
} from '@/workspace/types'

export {
  DEFAULT_MAX_SEED_BYTES,
  DEFAULT_MAX_SEED_FILES,
  linkSharedDirectory,
  SHARED_SYMLINK_NAME,
  type LinkSharedDirectoryOptions,
  type LinkSharedDirectoryResult,
}

export interface InspectAgentBranchOptions extends WorkspaceOperationOptions {
  readonly paths?: readonly string[]
  readonly statOnly?: boolean
  readonly maxBytes?: number
}

export interface InspectAgentPatchOptions extends InspectAgentBranchOptions {
  readonly baseCommit?: string
  readonly forkBaseCallerAgentId?: string
}

export interface ApplyPatchToAgentWorkspaceOptions extends WorkspaceOperationOptions {
  readonly dryRun?: boolean
}

export type InspectAgentSandboxOptions = InspectAgentBranchOptions

export interface CherryPickAgentBranchOptions extends WorkspaceOperationOptions {
  readonly paths?: readonly string[]
  readonly dryRun?: boolean
  readonly overwrite?: boolean
}

export type CherryPickAgentSandboxOptions = CherryPickAgentBranchOptions

export interface InspectAgentSharedOptions extends InspectAgentBranchOptions {
  readonly declaredArtifacts?: readonly string[]
}

export type CherryPickAgentSharedOptions = CherryPickAgentBranchOptions

export class WorkspaceManager {
  readonly runId: string
  readonly detection: WorkspaceDetection
  readonly directories: RunDirectories

  private readonly maxSeedBytes: number
  private readonly maxSeedFiles: number
  private readonly seedInitialInputs: boolean
  private readonly gitTimeoutMs: number
  private readonly signal: AbortSignal | undefined
  private readonly platform: NodeJS.Platform
  private readonly fsOps: WorkspaceFsOperations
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
    this.platform = options.platform ?? process.platform
    this.fsOps = {
      ...DEFAULT_WORKSPACE_FS_OPS,
      ...options.fsOps,
    }
    this.warningList = [...options.detection.warnings]
  }

  private recordWarning(message: string): void {
    if (!this.warningList.includes(message)) {
      this.warningList.push(message)
    }
  }

  private async linkSharedDirForSandbox(sandboxPath: string): Promise<void> {
    const result = await linkSharedDirectory(sandboxPath, this.directories.sharedDir, {
      platform: this.platform,
      symlinkFn: this.fsOps.symlink,
      lstatFn: this.fsOps.lstat,
    })
    if (result.warning !== null) {
      this.recordWarning(result.warning)
    }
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
      const resolvedRunDir = resolve(this.directories.runDir)
      const canonicalRunDir = await canonicalizePath(resolvedRunDir, this.fsOps.realpath)
      const excludedAbsolutePaths = areSamePath(resolvedRunDir, canonicalRunDir, this.platform)
        ? [canonicalRunDir]
        : [resolvedRunDir, canonicalRunDir]
      const collection = await collectSeedFiles({
        sourceRoot: this.detection.rootPath,
        excludedAbsolutePaths,
        maxBytes: this.maxSeedBytes,
        maxFiles: this.maxSeedFiles,
        platform: this.platform,
        fsOps: this.fsOps,
      })
      let totalSkipped = collection.skippedCount
      const skippedSamples = [...collection.skippedSamples]
      if (collection.exceededReason !== null) {
        this.recordWarning(
          `Skipped seeding initial inputs into sandbox for ${safeAgentId}: ${collection.exceededReason}.`,
        )
      } else {
        const copyResult = await copySeedFiles(collection.files, workspacePath, this.fsOps.copyFile)
        totalSkipped += copyResult.skippedCount
        skippedSamples.push(...copyResult.skippedSamples)
      }
      if (totalSkipped > 0) {
        this.recordWarning(
          formatSkippedEntriesWarning(
            `seeding sandbox for ${safeAgentId}`,
            totalSkipped,
            skippedSamples,
          ),
        )
      }
    }
    await this.linkSharedDirForSandbox(workspacePath)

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
      message: buildSnapshotCommitMessage(this.runId, safeParentId),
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
        const copyResult = await copyDirectoryContents(parentPath, childPath, this.fsOps)
        if (copyResult.skippedCount > 0) {
          this.recordWarning(
            formatSkippedEntriesWarning(
              `cloning sandbox for ${childId}`,
              copyResult.skippedCount,
              copyResult.skippedSamples,
            ),
          )
        }
        await this.linkSharedDirForSandbox(childPath)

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
      await this.linkSharedDirForSandbox(workspacePath)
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

    return inspectWorktreeDiffStats({
      worktreePath,
      baseCommit: this.detection.baseCommit,
      tempDir: this.directories.runDir,
      timeoutMs: this.gitTimeoutMs,
      ...(signal !== undefined ? { signal } : {}),
    })
  }

  async inspectAgentPatch(
    agentId: string,
    options?: InspectAgentPatchOptions,
  ): Promise<WorktreePatchInspectionResult> {
    const signal = this.resolveSignal(options?.signal)
    return this.runSerialized(async () => {
      this.assertNotAborted(signal, `inspectAgentPatch(${agentId})`)
      if (this.detection.workspaceMode !== 'worktree') {
        throw new WorkspaceError(
          'MODE_MISMATCH',
          'inspectAgentPatch() is only supported in worktree mode.',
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

      let baseCommit = options?.baseCommit ?? this.detection.baseCommit
      if (options?.baseCommit === undefined && options?.forkBaseCallerAgentId !== undefined) {
        const safeCallerId = assertSafeIdentifier(
          options.forkBaseCallerAgentId,
          'forkBaseCallerAgentId',
        )
        const targetWorktreePath = this.getExpectedWorkspacePath(safeCallerId)
        const targetExists = await pathExists(targetWorktreePath)
        baseCommit = await resolveWorktreeForkBaseCommit({
          sourceWorktreePath: worktreePath,
          ...(targetExists ? { targetWorktreePath } : {}),
          fallbackBaseCommit: this.detection.baseCommit,
          runId: this.runId,
          callerAgentId: safeCallerId,
          timeoutMs: this.gitTimeoutMs,
          ...(signal !== undefined ? { signal } : {}),
        })
      }

      return inspectWorktreePatch({
        worktreePath,
        baseCommit,
        ...(options?.paths !== undefined ? { paths: options.paths } : {}),
        ...(options?.statOnly !== undefined ? { statOnly: options.statOnly } : {}),
        ...(options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
        tempDir: this.directories.runDir,
        timeoutMs: this.gitTimeoutMs,
        ...(signal !== undefined ? { signal } : {}),
      })
    })
  }

  async applyPatchToAgentWorkspace(
    targetAgentId: string,
    patch: string,
    options?: ApplyPatchToAgentWorkspaceOptions,
  ): Promise<ApplyPatchToWorktreeResult> {
    const signal = this.resolveSignal(options?.signal)
    return this.runSerialized(async () => {
      this.assertNotAborted(signal, `applyPatchToAgentWorkspace(${targetAgentId})`)
      if (this.detection.workspaceMode !== 'worktree') {
        throw new WorkspaceError(
          'MODE_MISMATCH',
          'applyPatchToAgentWorkspace() is only supported in worktree mode.',
          {
            mode: this.detection.mode,
            workspaceMode: this.detection.workspaceMode,
            targetAgentId,
          },
        )
      }

      const safeTargetId = assertSafeIdentifier(targetAgentId, 'targetAgentId')
      const targetWorktreePath = this.getExpectedWorkspacePath(safeTargetId)
      if (!(await pathExists(targetWorktreePath))) {
        throw new WorkspaceError(
          'WORKSPACE_NOT_FOUND',
          `Target agent workspace for "${safeTargetId}" does not exist at ${targetWorktreePath}.`,
          { targetAgentId: safeTargetId, targetWorktreePath },
        )
      }

      return applyPatchToWorktree({
        targetWorktreePath,
        patch,
        ...(options?.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
        tempDir: this.directories.runDir,
        timeoutMs: this.gitTimeoutMs,
        ...(signal !== undefined ? { signal } : {}),
      })
    })
  }

  async inspectAgentSandbox(
    agentId: string,
    options?: InspectAgentSandboxOptions,
  ): Promise<SandboxBranchInspectionResult> {
    const signal = this.resolveSignal(options?.signal)
    return this.runSerialized(async () => {
      this.assertNotAborted(signal, `inspectAgentSandbox(${agentId})`)
      if (this.detection.workspaceMode !== 'sandbox') {
        throw new WorkspaceError(
          'MODE_MISMATCH',
          'inspectAgentSandbox() is only supported in sandbox mode.',
          { mode: this.detection.mode, workspaceMode: this.detection.workspaceMode, agentId },
        )
      }
      const safeAgentId = assertSafeIdentifier(agentId, 'agentId')
      const sandboxPath = this.getExpectedWorkspacePath(safeAgentId)
      return inspectSandboxBranch({
        sandboxPath,
        baselineRootPath: this.seedInitialInputs ? this.detection.rootPath : null,
        ...(options?.paths !== undefined ? { paths: options.paths } : {}),
        ...(options?.statOnly !== undefined ? { statOnly: options.statOnly } : {}),
        ...(options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
      })
    })
  }

  async cherryPickAgentSandbox(
    sourceAgentId: string,
    targetAgentId: string,
    options?: CherryPickAgentSandboxOptions,
  ): Promise<CherryPickFilesResult> {
    const signal = this.resolveSignal(options?.signal)
    return this.runSerialized(async () => {
      this.assertNotAborted(signal, `cherryPickAgentSandbox(${sourceAgentId}->${targetAgentId})`)
      if (this.detection.workspaceMode !== 'sandbox') {
        throw new WorkspaceError(
          'MODE_MISMATCH',
          'cherryPickAgentSandbox() is only supported in sandbox mode.',
          {
            mode: this.detection.mode,
            workspaceMode: this.detection.workspaceMode,
            sourceAgentId,
            targetAgentId,
          },
        )
      }
      const safeSourceId = assertSafeIdentifier(sourceAgentId, 'sourceAgentId')
      const safeTargetId = assertSafeIdentifier(targetAgentId, 'targetAgentId')
      return cherryPickSandboxBranch({
        sourceSandboxPath: this.getExpectedWorkspacePath(safeSourceId),
        targetSandboxPath: this.getExpectedWorkspacePath(safeTargetId),
        baselineRootPath: this.seedInitialInputs ? this.detection.rootPath : null,
        ...(options?.paths !== undefined ? { paths: options.paths } : {}),
        ...(options?.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
        ...(options?.overwrite !== undefined ? { overwrite: options.overwrite } : {}),
      })
    })
  }

  async inspectAgentShared(
    agentId: string,
    options?: InspectAgentSharedOptions,
  ): Promise<SharedBranchInspectionResult> {
    const signal = this.resolveSignal(options?.signal)
    return this.runSerialized(async () => {
      this.assertNotAborted(signal, `inspectAgentShared(${agentId})`)
      if (this.detection.workspaceMode !== 'shared') {
        throw new WorkspaceError(
          'MODE_MISMATCH',
          'inspectAgentShared() is only supported in shared mode.',
          { mode: this.detection.mode, workspaceMode: this.detection.workspaceMode, agentId },
        )
      }
      const safeAgentId = assertSafeIdentifier(agentId, 'agentId')
      return inspectSharedBranch({
        workspacePath: this.detection.rootPath,
        agentSharedDir: join(this.directories.sharedDir, safeAgentId),
        sharedDir: this.directories.sharedDir,
        ...(options?.declaredArtifacts !== undefined
          ? { declaredArtifacts: options.declaredArtifacts }
          : {}),
        ...(options?.paths !== undefined ? { paths: options.paths } : {}),
        ...(options?.statOnly !== undefined ? { statOnly: options.statOnly } : {}),
        ...(options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
      })
    })
  }

  async cherryPickAgentShared(
    sourceAgentId: string,
    targetAgentId: string,
    options?: CherryPickAgentSharedOptions,
  ): Promise<CherryPickSharedBranchResult> {
    const signal = this.resolveSignal(options?.signal)
    return this.runSerialized(async () => {
      this.assertNotAborted(signal, `cherryPickAgentShared(${sourceAgentId}->${targetAgentId})`)
      if (this.detection.workspaceMode !== 'shared') {
        throw new WorkspaceError(
          'MODE_MISMATCH',
          'cherryPickAgentShared() is only supported in shared mode.',
          {
            mode: this.detection.mode,
            workspaceMode: this.detection.workspaceMode,
            sourceAgentId,
            targetAgentId,
          },
        )
      }
      const safeSourceId = assertSafeIdentifier(sourceAgentId, 'sourceAgentId')
      const safeTargetId = assertSafeIdentifier(targetAgentId, 'targetAgentId')
      return cherryPickSharedBranch({
        workspacePath: this.detection.rootPath,
        sourceAgentSharedDir: join(this.directories.sharedDir, safeSourceId),
        targetAgentSharedDir: join(this.directories.sharedDir, safeTargetId),
        ...(options?.paths !== undefined ? { paths: options.paths } : {}),
        ...(options?.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
        ...(options?.overwrite !== undefined ? { overwrite: options.overwrite } : {}),
      })
    })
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
      await removeSharedLinkIfPresent(workspacePath, this.fsOps)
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
          if (
            isPathWithin(containerDir, strayPath, this.platform) &&
            !areSamePath(strayPath, containerDir, this.platform)
          ) {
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
      } else {
        await removeSharedLinkIfPresent(strayPath, this.fsOps)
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
