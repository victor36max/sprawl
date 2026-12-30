import { copyFile, lstat, mkdir, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  captureWorktreeSnapshot,
  computeCommitDiffStats,
  createSquashPatch,
  DEFAULT_GIT_TIMEOUT_MS,
  runGit,
} from '@/workspace/git'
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
  type SprawlReportInput,
} from '@/workspace/types'

export const REPORT_FILENAME = 'SPRAWL_REPORT.md'
export const WINNER_PATCH_FILENAME = 'winner.patch'

interface ResolvedArtifactPlan {
  readonly declaredPath: string
  readonly sourcePath: string
  readonly relativeDestPath: string
  readonly isDirectory: boolean
  readonly files: readonly { readonly sourceFile: string; readonly relativeFile: string }[]
}

function isPathWithin(rootDir: string, candidatePath: string): boolean {
  const rel = relative(rootDir, candidatePath)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && !isAbsolute(rel))
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath)
    return true
  } catch {
    return false
  }
}

async function expandArtifactFiles(
  sourcePath: string,
  baseRelativeDest: string,
): Promise<{
  readonly isDirectory: boolean
  readonly files: { sourceFile: string; relativeFile: string }[]
}> {
  const entryStat = await stat(sourcePath)
  if (!entryStat.isDirectory()) {
    return {
      isDirectory: false,
      files: [{ sourceFile: sourcePath, relativeFile: baseRelativeDest }],
    }
  }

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
        await walk(nextSrc, nextRel)
      } else if (entry.isFile()) {
        collected.push({ sourceFile: nextSrc, relativeFile: nextRel })
      }
    }
  }

  await walk(sourcePath, baseRelativeDest)
  return { isDirectory: true, files: collected }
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

  const candidates: { candidatePath: string; sourceKind: 'sandbox' | 'shared' }[] = []

  if (isAbsolute(trimmed)) {
    const resolvedAbs = resolve(trimmed)
    if (isPathWithin(options.winnerWorkspaceReal, resolvedAbs)) {
      candidates.push({ candidatePath: resolvedAbs, sourceKind: 'sandbox' })
    } else if (options.sharedDirReal !== null && isPathWithin(options.sharedDirReal, resolvedAbs)) {
      candidates.push({ candidatePath: resolvedAbs, sourceKind: 'shared' })
    } else {
      throw new WorkspaceError(
        'PATH_TRAVERSAL',
        `Declared artifact "${trimmed}" escapes the winning sandbox and shared artifacts directory.`,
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
    candidates.push({ candidatePath: inSandbox, sourceKind: 'sandbox' })

    if (options.sharedDirReal !== null) {
      const normalizedSharedPrefix = trimmed.replace(/^shared[/\\]/, '')
      const inShared = resolve(options.sharedDirReal, normalizedSharedPrefix)
      if (isPathWithin(options.sharedDirReal, inShared)) {
        candidates.push({ candidatePath: inShared, sourceKind: 'shared' })
      }
    }
  }

  for (const candidate of candidates) {
    if (!(await pathExists(candidate.candidatePath))) {
      continue
    }
    const realSource = await realpath(candidate.candidatePath)
    const allowedRoot =
      candidate.sourceKind === 'sandbox' ? options.winnerWorkspaceReal : options.sharedDirReal
    if (allowedRoot === null || !isPathWithin(allowedRoot, realSource)) {
      throw new WorkspaceError(
        'PATH_TRAVERSAL',
        `Declared artifact "${trimmed}" follows a symlink outside the allowed workspace boundary.`,
        { declaredPath: trimmed, resolvedPath: realSource },
      )
    }

    const relFromRoot = relative(allowedRoot, realSource)
    if (relFromRoot.length === 0) {
      throw new WorkspaceError(
        'INVALID_ID',
        `Declared artifact "${trimmed}" must reference a file or subdirectory, not the workspace root itself.`,
        { declaredPath: trimmed },
      )
    }

    const relativeDestPath =
      candidate.sourceKind === 'shared' ? join('shared', relFromRoot) : relFromRoot
    const expanded = await expandArtifactFiles(realSource, relativeDestPath)

    return {
      declaredPath: trimmed,
      sourcePath: realSource,
      relativeDestPath,
      isDirectory: expanded.isDirectory,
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
  const safeRunId = assertSafeIdentifier(options.runId, 'runId')
  const safeWinnerId = assertSafeIdentifier(options.winnerAgentId, 'winnerAgentId')
  const timeoutMs = options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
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
  if (exportedReportPath !== null && (await pathExists(exportedReportPath))) {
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
  })
  const winningCommit = snapshot.commit

  const diffStats = await computeCommitDiffStats({
    repoRoot: options.detection.rootPath,
    baseCommit: options.detection.baseCommit,
    targetCommit: winningCommit,
    timeoutMs,
  })

  const patchContent = await createSquashPatch({
    repoRoot: options.detection.rootPath,
    baseCommit: options.detection.baseCommit,
    targetCommit: winningCommit,
    timeoutMs,
  })

  const patchPath = join(dirs.resultDir, WINNER_PATCH_FILENAME)
  await writeFile(patchPath, patchContent, 'utf8')

  let patchApplied = false
  let promotionTarget: string

  if (options.strategy === 'branch' && resolvedBranchName !== null) {
    const branchArgs = options.forceBranch
      ? ['branch', '-f', resolvedBranchName, winningCommit]
      : ['branch', resolvedBranchName, winningCommit]
    await runGit(branchArgs, {
      cwd: options.detection.rootPath,
      timeoutMs,
    })
    promotionTarget = `branch \`${resolvedBranchName}\` (${winningCommit.slice(0, 12)})`
  } else if (options.strategy === 'patch') {
    if (patchContent.length > 0) {
      const checkResult = await runGit(['apply', '--check', patchPath], {
        cwd: options.detection.rootPath,
        timeoutMs,
        allowFailure: true,
      })
      if (checkResult.exitCode !== 0) {
        throw new WorkspaceError(
          'PATCH_CONFLICT',
          `Cannot cleanly apply winning squash patch to ${options.detection.rootPath}: ${checkResult.stderr.trim()}`,
          { patchPath, stderr: checkResult.stderr.trim() },
        )
      }
      await runGit(['apply', patchPath], {
        cwd: options.detection.rootPath,
        timeoutMs,
      })
      patchApplied = true
    }
    promotionTarget = patchApplied
      ? `squash patch applied to working tree (\`${patchPath}\`)`
      : `no file diff to apply (\`${patchPath}\`)`
  } else {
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
  // and reject duplicate destination paths across artifacts / SPRAWL_REPORT.md.
  const reportDestination = join(outputDir, REPORT_FILENAME)
  const plannedDestinations = new Set<string>([reportDestination])
  const collidingPaths: string[] = []

  if (await pathExists(reportDestination)) {
    collidingPaths.push(reportDestination)
  }

  for (const plan of plans) {
    for (const file of plan.files) {
      const destFile = resolve(outputDir, file.relativeFile)
      if (!isPathWithin(outputDir, destFile)) {
        throw new WorkspaceError(
          'PATH_TRAVERSAL',
          `Export destination "${destFile}" escapes target output directory "${outputDir}".`,
          { outputDir, destFile },
        )
      }
      if (plannedDestinations.has(destFile)) {
        throw new WorkspaceError(
          'FILE_EXISTS',
          `Multiple exported files map to the same destination path: ${destFile}`,
          { destinationPath: destFile },
        )
      }
      plannedDestinations.add(destFile)
      if (await pathExists(destFile)) {
        collidingPaths.push(destFile)
      }
    }
  }

  if (collidingPaths.length > 0) {
    throw new WorkspaceError(
      'FILE_EXISTS',
      `Refusing to overwrite ${String(collidingPaths.length)} existing file(s) in ${outputDir}: ${collidingPaths.join(', ')}`,
      { outputDir, collidingPaths },
    )
  }

  await mkdir(dirs.resultDir, { recursive: true })
  await mkdir(outputDir, { recursive: true })

  const exportedArtifacts: ExportedArtifact[] = []
  for (const plan of plans) {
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

function isRepoPromoteOptions(
  options: RepoPromoteOptions | NonRepoPromoteOptions,
): options is RepoPromoteOptions {
  return options.detection.mode === 'repo'
}

export async function promoteResult(
  options: RepoPromoteOptions | NonRepoPromoteOptions,
): Promise<PromoteResult> {
  if (isRepoPromoteOptions(options)) {
    return promoteRepoResult(options)
  }
  return promoteNonRepoResult(options)
}
