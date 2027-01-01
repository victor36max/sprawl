import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  captureWorktreeSnapshot,
  computeCommitDiffStats,
  createSquashPatch,
  DEFAULT_GIT_TIMEOUT_MS,
  runGit,
} from '@/workspace/git'
import { SHARED_SYMLINK_NAME } from '@/workspace/manager'
import { areSamePath, canonicalizePath, isPathWithin, pathExists } from '@/workspace/paths'
import { writeSprawlReport } from '@/workspace/report'
import {
  assertSafeIdentifier,
  buildDefaultPromotionBranch,
  resolveRunDirectories,
  WorkspaceError,
  type ExportedArtifact,
  type NonRepoPromoteOptions,
  type NonRepoPromoteResult,
  type PromoteResult,
  type RepoPromoteOptions,
  type RepoPromoteResult,
  type SharedPromoteOptions,
  type SharedPromoteResult,
  type SprawlReportInput,
} from '@/workspace/types'

export const REPORT_FILENAME = 'SPRAWL_REPORT.md'
export const WINNER_PATCH_FILENAME = 'winner.patch'

interface ResolvedArtifactPlan {
  readonly declaredPath: string
  readonly sourcePath: string
  readonly relativeDestPath: string
  readonly isDirectory: boolean
  readonly directories: readonly string[]
  readonly files: readonly { readonly sourceFile: string; readonly relativeFile: string }[]
}

function assertNotAborted(signal: AbortSignal | undefined, operation: string): void {
  if (signal?.aborted) {
    throw new WorkspaceError('ABORTED', `${operation} aborted`, {
      operation,
      aborted: true,
      reason: signal.reason,
    })
  }
}

/**
 * Checks `outputDir` and its external ancestors for non-directory conflicts using `stat()`.
 * Follows symlinks to valid directories (e.g. macOS `/tmp` -> `/private/tmp` or a symlinked
 * `--output` target) while still rejecting regular files, symlinks to files, and broken symlinks.
 */
async function findExternalDirectoryConflict(outputDir: string): Promise<string | null> {
  let current = resolve(outputDir)
  for (;;) {
    if (await pathExists(current)) {
      try {
        const targetStat = await stat(current)
        if (!targetStat.isDirectory()) {
          return current
        }
        return null
      } catch {
        // Entry exists via lstat() but stat() failed (e.g. broken/dangling symlink or symlink loop).
        return current
      }
    }
    const parent = dirname(current)
    if (parent === current) {
      return null
    }
    current = parent
  }
}

/**
 * Strictly checks directories nested inside `outputDir` using `lstat()` so symlinks
 * planted inside `outputDir` are never followed and regular files are rejected.
 */
async function findInternalDirectoryConflict(
  outputDir: string,
  targetDir: string,
): Promise<string | null> {
  const normalizedRoot = resolve(outputDir)
  let current = resolve(targetDir)
  while (current !== normalizedRoot && isPathWithin(normalizedRoot, current)) {
    if (await pathExists(current)) {
      const entryStat = await lstat(current)
      if (!entryStat.isDirectory()) {
        return current
      }
    }
    const parent = dirname(current)
    if (parent === current) {
      break
    }
    current = parent
  }
  return null
}

function addAncestorsWithin(rootDir: string, targetPath: string, collector: Set<string>): void {
  const normalizedRoot = resolve(rootDir)
  let current = dirname(resolve(targetPath))
  while (current !== normalizedRoot && isPathWithin(normalizedRoot, current)) {
    collector.add(current)
    const parent = dirname(current)
    if (parent === current) {
      break
    }
    current = parent
  }
}

async function expandArtifactFiles(
  sourcePath: string,
  baseRelativeDest: string,
): Promise<{
  readonly isDirectory: boolean
  readonly directories: string[]
  readonly files: { sourceFile: string; relativeFile: string }[]
}> {
  const entryStat = await stat(sourcePath)
  if (!entryStat.isDirectory()) {
    return {
      isDirectory: false,
      directories: [],
      files: [{ sourceFile: sourcePath, relativeFile: baseRelativeDest }],
    }
  }

  const directories: string[] = [baseRelativeDest]
  const collected: { sourceFile: string; relativeFile: string }[] = []

  async function walk(currentDir: string, currentRel: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue
      }
      const nextSrc = join(currentDir, entry.name)
      const nextRel = join(currentRel, entry.name)
      if (entry.isDirectory()) {
        directories.push(nextRel)
        await walk(nextSrc, nextRel)
      } else if (entry.isFile()) {
        collected.push({ sourceFile: nextSrc, relativeFile: nextRel })
      }
    }
  }

  await walk(sourcePath, baseRelativeDest)
  return { isDirectory: true, directories, files: collected }
}

async function resolveDeclaredArtifact(options: {
  readonly declaredPath: string
  readonly winnerWorkspaceReal: string
  readonly sharedDirReal: string | null
}): Promise<ResolvedArtifactPlan> {
  const trimmed = options.declaredPath.trim()
  if (trimmed.length === 0) {
    throw new WorkspaceError('ARTIFACT_NOT_FOUND', 'Declared artifact path cannot be empty.')
  }

  const sharedSymlinkPath = join(options.winnerWorkspaceReal, SHARED_SYMLINK_NAME)
  const candidates: {
    readonly candidatePath: string
    readonly sourceKind: 'sandbox' | 'shared'
    readonly viaSharedSymlink: boolean
  }[] = []

  if (isAbsolute(trimmed)) {
    const canonicalAbs = await canonicalizePath(trimmed)
    if (options.sharedDirReal !== null && isPathWithin(options.sharedDirReal, canonicalAbs)) {
      candidates.push({
        candidatePath: canonicalAbs,
        sourceKind: 'shared',
        viaSharedSymlink: false,
      })
    } else if (isPathWithin(options.winnerWorkspaceReal, canonicalAbs)) {
      candidates.push({
        candidatePath: canonicalAbs,
        sourceKind: 'sandbox',
        viaSharedSymlink: false,
      })
    } else {
      throw new WorkspaceError(
        'PATH_TRAVERSAL',
        `Declared artifact "${trimmed}" escapes the winning workspace and shared artifacts directory.`,
        { declaredPath: trimmed },
      )
    }
  } else {
    const inSandbox = resolve(options.winnerWorkspaceReal, trimmed)
    if (!isPathWithin(options.winnerWorkspaceReal, inSandbox)) {
      throw new WorkspaceError(
        'PATH_TRAVERSAL',
        `Declared artifact "${trimmed}" resolves outside the winning workspace.`,
        { declaredPath: trimmed },
      )
    }
    const viaSharedSymlink = isPathWithin(sharedSymlinkPath, inSandbox)
    candidates.push({
      candidatePath: inSandbox,
      sourceKind: 'sandbox',
      viaSharedSymlink,
    })

    if (options.sharedDirReal !== null) {
      const normalizedSharedPrefix = trimmed.replace(/^shared[/\\]/, '')
      const inShared = resolve(options.sharedDirReal, normalizedSharedPrefix)
      if (isPathWithin(options.sharedDirReal, inShared)) {
        candidates.push({
          candidatePath: inShared,
          sourceKind: 'shared',
          viaSharedSymlink: false,
        })
      }
    }
  }

  for (const candidate of candidates) {
    if (!(await pathExists(candidate.candidatePath))) {
      continue
    }

    let realSource: string
    try {
      realSource = await realpath(candidate.candidatePath)
    } catch {
      continue
    }

    let resolvedKind: 'sandbox' | 'shared'
    let allowedRoot: string

    if (
      options.sharedDirReal !== null &&
      isPathWithin(options.sharedDirReal, realSource) &&
      (candidate.sourceKind === 'shared' ||
        candidate.viaSharedSymlink ||
        isPathWithin(options.winnerWorkspaceReal, realSource))
    ) {
      resolvedKind = 'shared'
      allowedRoot = options.sharedDirReal
    } else if (
      candidate.sourceKind === 'sandbox' &&
      isPathWithin(options.winnerWorkspaceReal, realSource)
    ) {
      resolvedKind = 'sandbox'
      allowedRoot = options.winnerWorkspaceReal
    } else {
      throw new WorkspaceError(
        'PATH_TRAVERSAL',
        `Declared artifact "${trimmed}" follows a symlink outside the allowed workspace boundary.`,
        { declaredPath: trimmed, resolvedPath: realSource },
      )
    }

    const relFromRoot = relative(allowedRoot, realSource)
    if (relFromRoot.length === 0) {
      throw new WorkspaceError(
        'INVALID_ARTIFACT_PATH',
        `Declared artifact "${trimmed}" must reference a file or subdirectory, not the workspace root itself.`,
        { declaredPath: trimmed },
      )
    }

    const relativeDestPath = resolvedKind === 'shared' ? join('shared', relFromRoot) : relFromRoot
    const expanded = await expandArtifactFiles(realSource, relativeDestPath)

    return {
      declaredPath: trimmed,
      sourcePath: realSource,
      relativeDestPath,
      isDirectory: expanded.isDirectory,
      directories: expanded.directories,
      files: expanded.files,
    }
  }

  throw new WorkspaceError(
    'ARTIFACT_NOT_FOUND',
    `Declared artifact "${trimmed}" was not found in the winning sandbox or shared directory.`,
    { declaredPath: trimmed },
  )
}

function enrichReportWithPromotion(
  reportInput: SprawlReportInput,
  promotionTarget: string,
  artifacts?: readonly string[],
): SprawlReportInput {
  if (reportInput.winner === undefined || reportInput.winner === null) {
    return reportInput
  }
  return {
    ...reportInput,
    winner: {
      ...reportInput.winner,
      promotionTarget: reportInput.winner.promotionTarget ?? promotionTarget,
      ...(artifacts !== undefined ? { artifacts } : {}),
    },
  }
}

export async function promoteRepoResult(options: RepoPromoteOptions): Promise<RepoPromoteResult> {
  assertNotAborted(options.signal, `promoteRepoResult(${options.runId})`)
  const safeRunId = assertSafeIdentifier(options.runId, 'runId')
  const safeWinnerId = assertSafeIdentifier(options.winnerAgentId, 'winnerAgentId')
  const timeoutMs = options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const signalOpt = options.signal !== undefined ? { signal: options.signal } : {}
  const dirs = resolveRunDirectories(options.runDir)

  if (!(await pathExists(options.winnerWorkspacePath))) {
    throw new WorkspaceError(
      'WORKSPACE_NOT_FOUND',
      `Winning agent workspace for "${safeWinnerId}" does not exist at ${options.winnerWorkspacePath}.`,
      { winnerAgentId: safeWinnerId, winnerWorkspacePath: options.winnerWorkspacePath },
    )
  }

  const exportedReportPath =
    options.outputDir !== undefined ? join(resolve(options.outputDir), REPORT_FILENAME) : null
  if (options.outputDir !== undefined) {
    const resolvedOutputDir = resolve(options.outputDir)
    const outputDirConflict = await findExternalDirectoryConflict(resolvedOutputDir)
    if (outputDirConflict !== null) {
      throw new WorkspaceError(
        'FILE_EXISTS',
        `Cannot export report into ${resolvedOutputDir}: ${outputDirConflict} already exists as a non-directory.`,
        { outputDir: resolvedOutputDir, conflictingPath: outputDirConflict },
      )
    }
  }
  if (
    !options.overwriteExisting &&
    exportedReportPath !== null &&
    (await pathExists(exportedReportPath))
  ) {
    throw new WorkspaceError(
      'FILE_EXISTS',
      `Refusing to overwrite existing report file at ${exportedReportPath}.`,
      { destinationPath: exportedReportPath },
    )
  }

  let resolvedBranchName: string | null = null
  if (options.strategy === 'branch') {
    resolvedBranchName = options.branchName ?? buildDefaultPromotionBranch(safeRunId)
    const refFormatCheck = await runGit(['check-ref-format', '--branch', resolvedBranchName], {
      cwd: options.detection.rootPath,
      timeoutMs,
      allowFailure: true,
      ...signalOpt,
    })
    if (refFormatCheck.exitCode !== 0) {
      throw new WorkspaceError(
        'INVALID_ID',
        `Invalid promotion branch name "${resolvedBranchName}".`,
        { branchName: resolvedBranchName },
      )
    }

    const existingBranch = await runGit(
      ['show-ref', '--verify', '--quiet', `refs/heads/${resolvedBranchName}`],
      {
        cwd: options.detection.rootPath,
        timeoutMs,
        allowFailure: true,
        ...signalOpt,
      },
    )
    if (existingBranch.exitCode === 0 && !options.forceBranch) {
      throw new WorkspaceError(
        'BRANCH_EXISTS',
        `Branch "${resolvedBranchName}" already exists. Choose a different branch name or enable forceBranch.`,
        { branchName: resolvedBranchName },
      )
    }
  }

  await mkdir(dirs.resultDir, { recursive: true })

  // Capture winner's full state (committed + uncommitted edits) without mutating winner worktree or user repo.
  const snapshot = await captureWorktreeSnapshot({
    worktreePath: options.winnerWorkspacePath,
    repoRoot: options.detection.rootPath,
    message: `sprawl(${safeRunId}): winning solution from ${safeWinnerId}`,
    timeoutMs,
    ...signalOpt,
  })
  const winningCommit = snapshot.commit

  const diffStats = await computeCommitDiffStats({
    repoRoot: options.detection.rootPath,
    baseCommit: options.detection.baseCommit,
    targetCommit: winningCommit,
    timeoutMs,
    ...signalOpt,
  })

  const patchContent = await createSquashPatch({
    repoRoot: options.detection.rootPath,
    baseCommit: options.detection.baseCommit,
    targetCommit: winningCommit,
    timeoutMs,
    ...signalOpt,
  })

  const patchPath = join(dirs.resultDir, WINNER_PATCH_FILENAME)
  let previousPatchContent: string | null = null
  if (
    options.strategy === 'patch' &&
    options.overwriteExisting === true &&
    (await pathExists(patchPath))
  ) {
    previousPatchContent = await readFile(patchPath, 'utf8')
  }

  let patchApplied = false
  let promotionTarget: string

  if (options.strategy === 'branch' && resolvedBranchName !== null) {
    await writeFile(patchPath, patchContent, 'utf8')
    const branchArgs = options.forceBranch
      ? ['branch', '-f', resolvedBranchName, winningCommit]
      : ['branch', resolvedBranchName, winningCommit]
    await runGit(branchArgs, {
      cwd: options.detection.rootPath,
      timeoutMs,
      ...signalOpt,
    })
    promotionTarget = `branch \`${resolvedBranchName}\` (${winningCommit.slice(0, 12)})`
  } else if (options.strategy === 'patch') {
    const stagedPatchPath = join(dirs.resultDir, `${WINNER_PATCH_FILENAME}.next`)
    try {
      await writeFile(stagedPatchPath, patchContent, 'utf8')
      if (patchContent.length === 0) {
        if (previousPatchContent !== null && previousPatchContent.length > 0) {
          const reverseCheck = await runGit(['apply', '--reverse', '--check', patchPath], {
            cwd: options.detection.rootPath,
            timeoutMs,
            allowFailure: true,
            ...signalOpt,
          })
          if (reverseCheck.exitCode === 0) {
            await runGit(['apply', '--reverse', patchPath], {
              cwd: options.detection.rootPath,
              timeoutMs,
              ...signalOpt,
            })
          }
        }
        await writeFile(patchPath, patchContent, 'utf8')
      } else {
        const directCheck = await runGit(['apply', '--check', stagedPatchPath], {
          cwd: options.detection.rootPath,
          timeoutMs,
          allowFailure: true,
          ...signalOpt,
        })
        if (directCheck.exitCode === 0) {
          await runGit(['apply', stagedPatchPath], {
            cwd: options.detection.rootPath,
            timeoutMs,
            ...signalOpt,
          })
          await writeFile(patchPath, patchContent, 'utf8')
          patchApplied = true
        } else if (previousPatchContent !== null && previousPatchContent.length > 0) {
          const reverseCheck = await runGit(['apply', '--reverse', '--check', patchPath], {
            cwd: options.detection.rootPath,
            timeoutMs,
            allowFailure: true,
            ...signalOpt,
          })
          if (reverseCheck.exitCode === 0 && previousPatchContent === patchContent) {
            patchApplied = true
          } else if (reverseCheck.exitCode === 0) {
            await runGit(['apply', '--reverse', patchPath], {
              cwd: options.detection.rootPath,
              timeoutMs,
              ...signalOpt,
            })
            const retryCheck = await runGit(['apply', '--check', stagedPatchPath], {
              cwd: options.detection.rootPath,
              timeoutMs,
              allowFailure: true,
              ...signalOpt,
            })
            if (retryCheck.exitCode === 0) {
              await runGit(['apply', stagedPatchPath], {
                cwd: options.detection.rootPath,
                timeoutMs,
                ...signalOpt,
              })
              await writeFile(patchPath, patchContent, 'utf8')
              patchApplied = true
            } else {
              await runGit(['apply', patchPath], {
                cwd: options.detection.rootPath,
                timeoutMs,
                allowFailure: true,
                ...signalOpt,
              })
              throw new WorkspaceError(
                'PATCH_CONFLICT',
                `Cannot cleanly apply winning squash patch to ${options.detection.rootPath}: ${retryCheck.stderr.trim()}`,
                { patchPath, stderr: retryCheck.stderr.trim() },
              )
            }
          } else {
            throw new WorkspaceError(
              'PATCH_CONFLICT',
              `Cannot cleanly apply winning squash patch to ${options.detection.rootPath}: ${directCheck.stderr.trim()}`,
              { patchPath, stderr: directCheck.stderr.trim() },
            )
          }
        } else {
          throw new WorkspaceError(
            'PATCH_CONFLICT',
            `Cannot cleanly apply winning squash patch to ${options.detection.rootPath}: ${directCheck.stderr.trim()}`,
            { patchPath, stderr: directCheck.stderr.trim() },
          )
        }
      }
    } finally {
      await rm(stagedPatchPath, { force: true }).catch(() => {})
    }
    promotionTarget = patchApplied
      ? `squash patch applied to working tree (\`${patchPath}\`)`
      : `no file diff to apply (\`${patchPath}\`)`
  } else {
    await writeFile(patchPath, patchContent, 'utf8')
    promotionTarget = `result directory only (\`${patchPath}\`)`
  }

  const reportPath = join(dirs.resultDir, REPORT_FILENAME)
  const reportInput = enrichReportWithPromotion(options.reportInput, promotionTarget)
  await writeSprawlReport(reportPath, reportInput)

  if (exportedReportPath !== null) {
    await writeSprawlReport(exportedReportPath, reportInput)
  }

  return {
    mode: 'repo',
    strategy: options.strategy,
    baseCommit: options.detection.baseCommit,
    winningCommit,
    branchName: resolvedBranchName,
    patchApplied,
    patchPath,
    reportPath,
    exportedReportPath,
    diffStats,
  }
}

export async function promoteNonRepoResult(
  options: NonRepoPromoteOptions,
): Promise<NonRepoPromoteResult> {
  assertNotAborted(options.signal, `promoteNonRepoResult(${options.runId})`)
  const safeRunId = assertSafeIdentifier(options.runId, 'runId')
  const safeWinnerId = assertSafeIdentifier(options.winnerAgentId, 'winnerAgentId')
  const dirs = resolveRunDirectories(options.runDir)

  if (!(await pathExists(options.winnerWorkspacePath))) {
    throw new WorkspaceError(
      'WORKSPACE_NOT_FOUND',
      `Winning agent sandbox for "${safeWinnerId}" does not exist at ${options.winnerWorkspacePath}.`,
      { winnerAgentId: safeWinnerId, winnerWorkspacePath: options.winnerWorkspacePath },
    )
  }

  const winnerWorkspaceReal = await realpath(options.winnerWorkspacePath)
  const sharedDirReal = (await pathExists(dirs.sharedDir)) ? await realpath(dirs.sharedDir) : null

  const outputDir =
    options.outputDir !== undefined
      ? resolve(options.outputDir)
      : join(options.detection.rootPath, `sprawl-output-${safeRunId}`)

  const plans: ResolvedArtifactPlan[] = []
  for (const declaredPath of options.artifacts) {
    plans.push(
      await resolveDeclaredArtifact({
        declaredPath,
        winnerWorkspaceReal,
        sharedDirReal,
      }),
    )
  }

  // Atomic pre-flight collision check: never overwrite any existing file in outputDir,
  // validate intermediate ancestor directories against file-vs-dir collisions, and reject
  // duplicate or conflicting destination paths across artifacts / SPRAWL_REPORT.md.
  const reportDestination = join(outputDir, REPORT_FILENAME)
  const plannedFiles = new Set<string>([reportDestination])
  const plannedDirs = new Set<string>()
  const collidingPaths = new Set<string>()

  for (const plan of plans) {
    for (const dirRel of plan.directories) {
      const destDir = resolve(outputDir, dirRel)
      if (!isPathWithin(outputDir, destDir)) {
        throw new WorkspaceError(
          'PATH_TRAVERSAL',
          `Export destination "${destDir}" escapes target output directory "${outputDir}".`,
          { outputDir, destDir },
        )
      }
      plannedDirs.add(destDir)
      addAncestorsWithin(outputDir, destDir, plannedDirs)
    }

    for (const file of plan.files) {
      const destFile = resolve(outputDir, file.relativeFile)
      if (!isPathWithin(outputDir, destFile)) {
        throw new WorkspaceError(
          'PATH_TRAVERSAL',
          `Export destination "${destFile}" escapes target output directory "${outputDir}".`,
          { outputDir, destFile },
        )
      }
      if (plannedFiles.has(destFile)) {
        throw new WorkspaceError(
          'FILE_EXISTS',
          `Multiple exported files map to the same destination path: ${destFile}`,
          { destinationPath: destFile },
        )
      }
      plannedFiles.add(destFile)
      addAncestorsWithin(outputDir, destFile, plannedDirs)
    }
  }

  for (const destFile of plannedFiles) {
    if (plannedDirs.has(destFile)) {
      throw new WorkspaceError(
        'FILE_EXISTS',
        `Conflicting export paths: ${destFile} is planned as both a file and a directory.`,
        { destinationPath: destFile },
      )
    }
  }

  const outputDirConflict = await findExternalDirectoryConflict(outputDir)
  if (outputDirConflict !== null) {
    collidingPaths.add(outputDirConflict)
  }

  for (const destDir of plannedDirs) {
    const conflict = await findInternalDirectoryConflict(outputDir, destDir)
    if (conflict !== null) {
      collidingPaths.add(conflict)
    }
  }

  if (!options.overwriteExisting) {
    for (const destFile of plannedFiles) {
      if (await pathExists(destFile)) {
        collidingPaths.add(destFile)
      }
    }
  }

  if (collidingPaths.size > 0) {
    const sortedCollisions = [...collidingPaths].toSorted((a, b) => a.localeCompare(b))
    throw new WorkspaceError(
      'FILE_EXISTS',
      `Refusing to overwrite ${String(sortedCollisions.length)} existing path(s) in ${outputDir}: ${sortedCollisions.join(', ')}`,
      { outputDir, collidingPaths: sortedCollisions },
    )
  }

  assertNotAborted(options.signal, `promoteNonRepoResult(${options.runId})`)
  await mkdir(dirs.resultDir, { recursive: true })
  await mkdir(outputDir, { recursive: true })

  const exportedArtifacts: ExportedArtifact[] = []
  for (const plan of plans) {
    for (const dirRel of plan.directories) {
      await mkdir(join(outputDir, dirRel), { recursive: true })
      await mkdir(join(dirs.resultDir, 'artifacts', dirRel), { recursive: true })
    }
    for (const file of plan.files) {
      const destFile = join(outputDir, file.relativeFile)
      const resultCopy = join(dirs.resultDir, 'artifacts', file.relativeFile)
      await mkdir(dirname(destFile), { recursive: true })
      await mkdir(dirname(resultCopy), { recursive: true })
      await copyFile(file.sourceFile, destFile)
      await copyFile(file.sourceFile, resultCopy)
    }
    exportedArtifacts.push({
      declaredPath: plan.declaredPath,
      sourcePath: plan.sourcePath,
      destinationPath: join(outputDir, plan.relativeDestPath),
    })
  }

  const reportInput = enrichReportWithPromotion(
    options.reportInput,
    `exported to \`${outputDir}\``,
    exportedArtifacts.map((artifact) => artifact.destinationPath),
  )

  const resultReportPath = join(dirs.resultDir, REPORT_FILENAME)
  await writeSprawlReport(resultReportPath, reportInput)
  await writeSprawlReport(reportDestination, reportInput)

  return {
    mode: 'non-repo',
    outputDir,
    reportPath: reportDestination,
    resultReportPath,
    exportedArtifacts,
  }
}

export async function promoteSharedResult(
  options: SharedPromoteOptions,
): Promise<SharedPromoteResult> {
  assertNotAborted(options.signal, `promoteSharedResult(${options.runId})`)
  assertSafeIdentifier(options.runId, 'runId')
  const safeWinnerId = assertSafeIdentifier(options.winnerAgentId, 'winnerAgentId')
  const dirs = resolveRunDirectories(options.runDir)

  if (!(await pathExists(options.winnerWorkspacePath))) {
    throw new WorkspaceError(
      'WORKSPACE_NOT_FOUND',
      `Winning agent workspace for "${safeWinnerId}" does not exist at ${options.winnerWorkspacePath}.`,
      { winnerAgentId: safeWinnerId, winnerWorkspacePath: options.winnerWorkspacePath },
    )
  }

  const winnerWorkspaceReal = await realpath(options.winnerWorkspacePath)
  const sharedDirReal = (await pathExists(dirs.sharedDir)) ? await realpath(dirs.sharedDir) : null

  const plans: ResolvedArtifactPlan[] = []
  for (const declaredPath of options.artifacts) {
    plans.push(
      await resolveDeclaredArtifact({
        declaredPath,
        winnerWorkspaceReal,
        sharedDirReal,
      }),
    )
  }

  const resolvedOutputOption = options.outputDir !== undefined ? resolve(options.outputDir) : null
  const hasExplicitOutput =
    resolvedOutputOption !== null && !areSamePath(resolvedOutputOption, dirs.resultDir)
  const outputDir = hasExplicitOutput ? resolvedOutputOption : dirs.resultDir
  const resultReportPath = join(dirs.resultDir, REPORT_FILENAME)
  const reportDestination = hasExplicitOutput ? join(outputDir, REPORT_FILENAME) : resultReportPath

  if (hasExplicitOutput) {
    const plannedFiles = new Set<string>([reportDestination])
    const plannedDirs = new Set<string>()
    const collidingPaths = new Set<string>()

    for (const plan of plans) {
      for (const dirRel of plan.directories) {
        const destDir = resolve(outputDir, dirRel)
        if (!isPathWithin(outputDir, destDir)) {
          throw new WorkspaceError(
            'PATH_TRAVERSAL',
            `Export destination "${destDir}" escapes target output directory "${outputDir}".`,
            { outputDir, destDir },
          )
        }
        plannedDirs.add(destDir)
        addAncestorsWithin(outputDir, destDir, plannedDirs)
      }

      for (const file of plan.files) {
        const destFile = resolve(outputDir, file.relativeFile)
        if (!isPathWithin(outputDir, destFile)) {
          throw new WorkspaceError(
            'PATH_TRAVERSAL',
            `Export destination "${destFile}" escapes target output directory "${outputDir}".`,
            { outputDir, destFile },
          )
        }
        if (plannedFiles.has(destFile)) {
          throw new WorkspaceError(
            'FILE_EXISTS',
            `Multiple exported files map to the same destination path: ${destFile}`,
            { destinationPath: destFile },
          )
        }
        plannedFiles.add(destFile)
        addAncestorsWithin(outputDir, destFile, plannedDirs)
      }
    }

    for (const destFile of plannedFiles) {
      if (plannedDirs.has(destFile)) {
        throw new WorkspaceError(
          'FILE_EXISTS',
          `Conflicting export paths: ${destFile} is planned as both a file and a directory.`,
          { destinationPath: destFile },
        )
      }
    }

    const outputDirConflict = await findExternalDirectoryConflict(outputDir)
    if (outputDirConflict !== null) {
      collidingPaths.add(outputDirConflict)
    }

    for (const destDir of plannedDirs) {
      const conflict = await findInternalDirectoryConflict(outputDir, destDir)
      if (conflict !== null) {
        collidingPaths.add(conflict)
      }
    }

    if (!options.overwriteExisting) {
      for (const destFile of plannedFiles) {
        if (await pathExists(destFile)) {
          collidingPaths.add(destFile)
        }
      }
    }

    if (collidingPaths.size > 0) {
      const sortedCollisions = [...collidingPaths].toSorted((a, b) => a.localeCompare(b))
      throw new WorkspaceError(
        'FILE_EXISTS',
        `Refusing to overwrite ${String(sortedCollisions.length)} existing path(s) in ${outputDir}: ${sortedCollisions.join(', ')}`,
        { outputDir, collidingPaths: sortedCollisions },
      )
    }
  } else {
    const plannedResultFiles = new Set<string>()
    for (const plan of plans) {
      for (const file of plan.files) {
        const resultCopy = resolve(dirs.resultDir, 'artifacts', file.relativeFile)
        if (!isPathWithin(dirs.resultDir, resultCopy)) {
          throw new WorkspaceError(
            'PATH_TRAVERSAL',
            `Export destination "${resultCopy}" escapes result directory "${dirs.resultDir}".`,
            { resultDir: dirs.resultDir, destFile: resultCopy },
          )
        }
        if (plannedResultFiles.has(resultCopy)) {
          throw new WorkspaceError(
            'FILE_EXISTS',
            `Multiple exported files map to the same destination path: ${resultCopy}`,
            { destinationPath: resultCopy },
          )
        }
        plannedResultFiles.add(resultCopy)
      }
    }
  }

  assertNotAborted(options.signal, `promoteSharedResult(${options.runId})`)
  await mkdir(dirs.resultDir, { recursive: true })
  if (hasExplicitOutput) {
    await mkdir(outputDir, { recursive: true })
  }

  const exportedArtifacts: ExportedArtifact[] = []
  for (const plan of plans) {
    for (const dirRel of plan.directories) {
      await mkdir(join(dirs.resultDir, 'artifacts', dirRel), { recursive: true })
      if (hasExplicitOutput) {
        await mkdir(join(outputDir, dirRel), { recursive: true })
      }
    }
    for (const file of plan.files) {
      const resultCopy = join(dirs.resultDir, 'artifacts', file.relativeFile)
      await mkdir(dirname(resultCopy), { recursive: true })
      await copyFile(file.sourceFile, resultCopy)
      if (hasExplicitOutput) {
        const destFile = join(outputDir, file.relativeFile)
        await mkdir(dirname(destFile), { recursive: true })
        await copyFile(file.sourceFile, destFile)
      }
    }
    exportedArtifacts.push({
      declaredPath: plan.declaredPath,
      sourcePath: plan.sourcePath,
      destinationPath: hasExplicitOutput
        ? join(outputDir, plan.relativeDestPath)
        : join(dirs.resultDir, 'artifacts', plan.relativeDestPath),
    })
  }

  const promotionTarget = hasExplicitOutput
    ? `in-place workspace (\`${options.detection.rootPath}\`); report & artifacts exported to \`${outputDir}\``
    : `in-place workspace (\`${options.detection.rootPath}\`); report written to \`${resultReportPath}\``

  const reportInput = enrichReportWithPromotion(
    options.reportInput,
    promotionTarget,
    exportedArtifacts.map((artifact) => artifact.destinationPath),
  )

  await writeSprawlReport(resultReportPath, reportInput)
  if (hasExplicitOutput) {
    await writeSprawlReport(reportDestination, reportInput)
  }

  return {
    mode: 'shared',
    outputDir,
    reportPath: reportDestination,
    resultReportPath,
    exportedArtifacts,
  }
}

function isRepoPromoteOptions(
  options: RepoPromoteOptions | SharedPromoteOptions | NonRepoPromoteOptions,
): options is RepoPromoteOptions {
  return options.detection.workspaceMode === 'worktree'
}

function isSharedPromoteOptions(
  options: RepoPromoteOptions | SharedPromoteOptions | NonRepoPromoteOptions,
): options is SharedPromoteOptions {
  return options.detection.workspaceMode === 'shared'
}

export async function promoteResult(
  options: RepoPromoteOptions | SharedPromoteOptions | NonRepoPromoteOptions,
): Promise<PromoteResult> {
  if (isRepoPromoteOptions(options)) {
    return promoteRepoResult(options)
  }
  if (isSharedPromoteOptions(options)) {
    return promoteSharedResult(options)
  }
  return promoteNonRepoResult(options)
}
