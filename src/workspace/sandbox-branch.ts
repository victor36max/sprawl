import { copyFile, lstat, mkdir, readdir, readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { DEFAULT_INSPECT_PATCH_MAX_BYTES } from '@/workspace/git'
import {
  canonicalizePath,
  isPathWithin,
  normalizeRelativeBranchPath,
  pathExists,
  truncateUtf8Bytes,
} from '@/workspace/paths'
import { SHARED_SYMLINK_NAME } from '@/workspace/sandbox-fs'
import { WorkspaceError } from '@/workspace/types'

const SANDBOX_IGNORED_NAMES = new Set(['.git', '.sprawl', SHARED_SYMLINK_NAME])
const BINARY_SAMPLE_BYTES = 8_192

export interface SandboxBranchFileInfo {
  readonly path: string
  readonly status: 'created' | 'modified' | 'unchanged'
  readonly sizeBytes: number
  readonly lineCount: number | null
  readonly isBinary: boolean
}

export interface BranchFilePreview {
  readonly path: string
  readonly content: string
  readonly truncated: boolean
  readonly totalBytes: number
}

export interface SandboxBranchInspectionResult {
  readonly files: readonly SandboxBranchFileInfo[]
  readonly previews: readonly BranchFilePreview[]
  readonly skippedBinaryPaths: readonly string[]
  readonly truncated: boolean
  readonly totalPreviewBytes: number
}

export interface InspectSandboxBranchOptions {
  readonly sandboxPath: string
  readonly baselineRootPath?: string | null
  readonly paths?: readonly string[]
  readonly statOnly?: boolean
  readonly maxBytes?: number
}

export interface CherryPickSandboxBranchOptions {
  readonly sourceSandboxPath: string
  readonly targetSandboxPath: string
  readonly baselineRootPath?: string | null
  readonly paths?: readonly string[]
  readonly dryRun?: boolean
  readonly overwrite?: boolean
}

export interface CherryPickFilesResult {
  readonly applied: boolean
  readonly dryRun: boolean
  readonly conflict: boolean
  readonly conflictingPaths: readonly string[]
  readonly copiedPaths: readonly string[]
  readonly skippedUnchangedPaths: readonly string[]
}

export interface SharedBranchFileInfo {
  readonly path: string
  readonly source: 'agent_shared_dir' | 'artifact'
  readonly sizeBytes: number
  readonly lineCount: number | null
  readonly isBinary: boolean
}

export interface SharedBranchInspectionResult {
  readonly files: readonly SharedBranchFileInfo[]
  readonly previews: readonly BranchFilePreview[]
  readonly skippedBinaryPaths: readonly string[]
  readonly truncated: boolean
  readonly totalPreviewBytes: number
}

export interface InspectSharedBranchOptions {
  readonly workspacePath: string
  readonly agentSharedDir: string
  readonly sharedDir?: string | null
  readonly declaredArtifacts?: readonly string[]
  readonly paths?: readonly string[]
  readonly statOnly?: boolean
  readonly maxBytes?: number
}

export interface CherryPickSharedBranchOptions {
  readonly workspacePath: string
  readonly sourceAgentSharedDir: string
  readonly targetAgentSharedDir: string
  readonly paths?: readonly string[]
  readonly dryRun?: boolean
  readonly overwrite?: boolean
}

export interface CherryPickSharedBranchResult extends CherryPickFilesResult {
  readonly sharedInPlace: boolean
  readonly message: string
}

export function isBinaryBuffer(buffer: Buffer): boolean {
  if (buffer.length === 0) {
    return false
  }
  const sampleLength = Math.min(buffer.length, BINARY_SAMPLE_BYTES)
  for (let i = 0; i < sampleLength; i += 1) {
    if (buffer[i] === 0) {
      return true
    }
  }

  // Avoid failing fatal UTF-8 decode on a trailing multi-byte sequence cut by BINARY_SAMPLE_BYTES.
  let decodeEnd = sampleLength
  if (sampleLength < buffer.length) {
    while (decodeEnd > 0 && ((buffer[decodeEnd] ?? 0) & 0xc0) === 0x80) {
      decodeEnd -= 1
    }
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, decodeEnd))
    return false
  } catch {
    return true
  }
}

export function countTextLines(text: string): number {
  if (text.length === 0) {
    return 0
  }
  const lines = text.split(/\r?\n/)
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    return lines.length - 1
  }
  return lines.length
}

function toPosixRelative(rootDir: string, fullPath: string): string {
  return relative(rootDir, fullPath).replace(/\\/g, '/')
}

function matchesRequestedPaths(relPath: string, requestedPaths: readonly string[]): boolean {
  return requestedPaths.some(
    (requested) => relPath === requested || relPath.startsWith(`${requested}/`),
  )
}

function normalizeRequestedPaths(paths?: readonly string[]): string[] {
  if (paths === undefined || paths.length === 0) {
    return []
  }
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const raw of paths) {
    const clean = normalizeRelativeBranchPath(raw)
    if (!seen.has(clean)) {
      seen.add(clean)
      normalized.push(clean)
    }
  }
  return normalized
}

interface ScannedRegularFile {
  readonly relativePath: string
  readonly fullPath: string
  readonly sizeBytes: number
}

async function scanRegularFiles(rootDir: string): Promise<ScannedRegularFile[]> {
  const results: ScannedRegularFile[] = []
  if (!(await pathExists(rootDir))) {
    return results
  }

  async function walk(currentDir: string): Promise<void> {
    const entries = [...(await readdir(currentDir, { withFileTypes: true }))]
    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      if (SANDBOX_IGNORED_NAMES.has(entry.name) || entry.isSymbolicLink()) {
        continue
      }
      const fullPath = join(currentDir, entry.name)
      const stat = await lstat(fullPath)
      if (stat.isSymbolicLink()) {
        continue
      }
      if (stat.isDirectory()) {
        await walk(fullPath)
      } else if (stat.isFile()) {
        results.push({
          relativePath: toPosixRelative(rootDir, fullPath),
          fullPath,
          sizeBytes: stat.size,
        })
      }
    }
  }

  await walk(rootDir)
  results.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  return results
}

async function readRegularFileIfPresent(filePath: string): Promise<Buffer | null> {
  try {
    const stat = await lstat(filePath)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return null
    }
    return await readFile(filePath)
  } catch {
    return null
  }
}

async function classifySandboxFile(
  file: ScannedRegularFile,
  baselineRootPath: string | null | undefined,
): Promise<{
  readonly status: 'created' | 'modified' | 'unchanged'
  readonly content: Buffer
}> {
  const content = await readFile(file.fullPath)
  if (!baselineRootPath) {
    return { status: 'created', content }
  }
  const baselinePath = join(baselineRootPath, file.relativePath)
  const baselineContent = await readRegularFileIfPresent(baselinePath)
  if (baselineContent === null) {
    return { status: 'created', content }
  }
  if (baselineContent.length === content.length && baselineContent.equals(content)) {
    return { status: 'unchanged', content }
  }
  return { status: 'modified', content }
}

function buildBoundedPreviews(
  candidates: readonly {
    readonly path: string
    readonly content: Buffer
    readonly isBinary: boolean
  }[],
  options: { readonly statOnly: boolean; readonly maxBytes: number },
): {
  readonly previews: readonly BranchFilePreview[]
  readonly skippedBinaryPaths: readonly string[]
  readonly truncated: boolean
  readonly totalPreviewBytes: number
} {
  const previews: BranchFilePreview[] = []
  const skippedBinaryPaths: string[] = []
  let remainingBytes = Math.max(0, Math.floor(options.maxBytes))
  let truncated = false
  let totalPreviewBytes = 0

  for (const item of candidates) {
    if (item.isBinary) {
      skippedBinaryPaths.push(item.path)
      continue
    }
    if (options.statOnly) {
      continue
    }
    const text = item.content.toString('utf8')
    const fileBytes = Buffer.byteLength(text, 'utf8')
    if (remainingBytes <= 0) {
      if (fileBytes > 0) {
        truncated = true
      }
      continue
    }
    const bounded = truncateUtf8Bytes(text, remainingBytes)
    const previewBytes = Buffer.byteLength(bounded.text, 'utf8')
    previews.push({
      path: item.path,
      content: bounded.text,
      truncated: bounded.truncated,
      totalBytes: bounded.totalBytes,
    })
    remainingBytes = Math.max(0, remainingBytes - previewBytes)
    totalPreviewBytes += previewBytes
    if (bounded.truncated) {
      truncated = true
    }
  }

  return { previews, skippedBinaryPaths, truncated, totalPreviewBytes }
}

/**
 * Inspects a non-git `sandbox` workspace, ignoring `.sprawl-shared` and symlinks,
 * reporting created/modified files relative to `baselineRootPath` with sizes,
 * line counts, and bounded UTF-8 text previews (skipping binaries).
 */
export async function inspectSandboxBranch(
  options: InspectSandboxBranchOptions,
): Promise<SandboxBranchInspectionResult> {
  const resolvedSandbox = resolve(options.sandboxPath)
  if (!(await pathExists(resolvedSandbox))) {
    throw new WorkspaceError(
      'WORKSPACE_NOT_FOUND',
      `Sandbox workspace does not exist at ${resolvedSandbox}.`,
      { sandboxPath: resolvedSandbox },
    )
  }

  const requestedPaths = normalizeRequestedPaths(options.paths)
  const statOnly = options.statOnly === true
  const maxBytes = options.maxBytes ?? DEFAULT_INSPECT_PATCH_MAX_BYTES
  const scanned = await scanRegularFiles(resolvedSandbox)

  const files: SandboxBranchFileInfo[] = []
  const previewCandidates: {
    readonly path: string
    readonly content: Buffer
    readonly isBinary: boolean
  }[] = []

  for (const entry of scanned) {
    if (requestedPaths.length > 0 && !matchesRequestedPaths(entry.relativePath, requestedPaths)) {
      continue
    }
    const { status, content } = await classifySandboxFile(entry, options.baselineRootPath)
    if (requestedPaths.length === 0 && status === 'unchanged') {
      continue
    }

    const isBinary = isBinaryBuffer(content)
    const lineCount = isBinary ? null : countTextLines(content.toString('utf8'))
    files.push({
      path: entry.relativePath,
      status,
      sizeBytes: entry.sizeBytes,
      lineCount,
      isBinary,
    })
    previewCandidates.push({
      path: entry.relativePath,
      content,
      isBinary,
    })
  }

  const previewResult = buildBoundedPreviews(previewCandidates, { statOnly, maxBytes })
  return {
    files,
    ...previewResult,
  }
}

async function hasAncestorConflictInsideRoot(
  rootDir: string,
  targetPath: string,
): Promise<boolean> {
  const resolvedRoot = resolve(rootDir)
  let current = dirname(resolve(targetPath))
  while (current !== resolvedRoot && isPathWithin(resolvedRoot, current)) {
    if (await pathExists(current)) {
      const stat = await lstat(current)
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        return true
      }
    }
    const parent = dirname(current)
    if (parent === current) {
      break
    }
    current = parent
  }
  return false
}

async function resolveSelectedSandboxFiles(
  sourceRoot: string,
  baselineRootPath: string | null | undefined,
  requestedPaths: readonly string[],
): Promise<ScannedRegularFile[]> {
  const canonicalSourceRoot = await canonicalizePath(sourceRoot)

  if (requestedPaths.length === 0) {
    const scanned = await scanRegularFiles(sourceRoot)
    const changed: ScannedRegularFile[] = []
    for (const file of scanned) {
      const { status } = await classifySandboxFile(file, baselineRootPath)
      if (status !== 'unchanged') {
        changed.push(file)
      }
    }
    return changed
  }

  const byRelPath = new Map<string, ScannedRegularFile>()
  for (const rel of requestedPaths) {
    const candidatePath = resolve(sourceRoot, rel)
    if (!isPathWithin(sourceRoot, candidatePath)) {
      throw new WorkspaceError(
        'PATH_TRAVERSAL',
        `Requested path "${rel}" escapes source sandbox.`,
        { path: rel },
      )
    }
    if (!(await pathExists(candidatePath))) {
      throw new WorkspaceError(
        'ARTIFACT_NOT_FOUND',
        `Requested path "${rel}" does not exist in source sandbox.`,
        { path: rel, sourceSandboxPath: sourceRoot },
      )
    }
    const stat = await lstat(candidatePath)
    if (stat.isSymbolicLink()) {
      throw new WorkspaceError(
        'PATH_TRAVERSAL',
        `Requested path "${rel}" is a symbolic link and cannot be cherry-picked.`,
        { path: rel },
      )
    }
    const realCandidate = await realpath(candidatePath)
    if (!isPathWithin(canonicalSourceRoot, realCandidate)) {
      throw new WorkspaceError(
        'PATH_TRAVERSAL',
        `Requested path "${rel}" resolves outside source sandbox.`,
        { path: rel },
      )
    }
    if (stat.isDirectory()) {
      const nested = await scanRegularFiles(candidatePath)
      for (const nestedFile of nested) {
        const joinedRel = `${rel}/${nestedFile.relativePath}`
        byRelPath.set(joinedRel, {
          relativePath: joinedRel,
          fullPath: nestedFile.fullPath,
          sizeBytes: nestedFile.sizeBytes,
        })
      }
    } else if (stat.isFile()) {
      byRelPath.set(rel, {
        relativePath: rel,
        fullPath: candidatePath,
        sizeBytes: stat.size,
      })
    }
  }

  return [...byRelPath.values()].toSorted((a, b) => a.relativePath.localeCompare(b.relativePath))
}

async function copyFilesWithAtomicConflictCheck(options: {
  readonly sourceFiles: readonly ScannedRegularFile[]
  readonly targetRoot: string
  readonly baselineRootPath?: string | null
  readonly dryRun: boolean
  readonly overwrite: boolean
}): Promise<CherryPickFilesResult> {
  const { sourceFiles, targetRoot, baselineRootPath, dryRun, overwrite } = options
  if (sourceFiles.length === 0) {
    return {
      applied: false,
      dryRun,
      conflict: false,
      conflictingPaths: [],
      copiedPaths: [],
      skippedUnchangedPaths: [],
    }
  }

  const conflictingPaths: string[] = []
  const nonOverwritableConflicts: string[] = []
  const filesToCopy: ScannedRegularFile[] = []
  const skippedUnchangedPaths: string[] = []

  // Phase 1: Atomic pre-flight conflict check (zero writes before verification passes).
  for (const sourceFile of sourceFiles) {
    const destPath = resolve(targetRoot, sourceFile.relativePath)
    if (!isPathWithin(targetRoot, destPath)) {
      throw new WorkspaceError(
        'PATH_TRAVERSAL',
        `Destination path "${sourceFile.relativePath}" escapes target workspace.`,
        { path: sourceFile.relativePath },
      )
    }

    if (await hasAncestorConflictInsideRoot(targetRoot, destPath)) {
      conflictingPaths.push(sourceFile.relativePath)
      nonOverwritableConflicts.push(sourceFile.relativePath)
      continue
    }

    if (!(await pathExists(destPath))) {
      filesToCopy.push(sourceFile)
      continue
    }

    const destStat = await lstat(destPath)
    if (!destStat.isFile() || destStat.isSymbolicLink()) {
      conflictingPaths.push(sourceFile.relativePath)
      nonOverwritableConflicts.push(sourceFile.relativePath)
      continue
    }

    const [srcBuf, destBuf] = await Promise.all([readFile(sourceFile.fullPath), readFile(destPath)])
    if (srcBuf.length === destBuf.length && srcBuf.equals(destBuf)) {
      skippedUnchangedPaths.push(sourceFile.relativePath)
      continue
    }

    const baselineBuf = baselineRootPath
      ? await readRegularFileIfPresent(join(baselineRootPath, sourceFile.relativePath))
      : null
    const targetUnmodifiedFromBaseline =
      baselineBuf !== null && baselineBuf.length === destBuf.length && baselineBuf.equals(destBuf)

    if (targetUnmodifiedFromBaseline) {
      filesToCopy.push(sourceFile)
      continue
    }

    conflictingPaths.push(sourceFile.relativePath)
    if (overwrite) {
      filesToCopy.push(sourceFile)
    }
  }

  if (nonOverwritableConflicts.length > 0) {
    return {
      applied: false,
      dryRun,
      conflict: true,
      conflictingPaths: nonOverwritableConflicts,
      copiedPaths: [],
      skippedUnchangedPaths: [],
    }
  }

  if (conflictingPaths.length > 0 && !overwrite) {
    return {
      applied: false,
      dryRun,
      conflict: true,
      conflictingPaths,
      copiedPaths: [],
      skippedUnchangedPaths: [],
    }
  }

  const copiedPaths = filesToCopy.map((file) => file.relativePath)
  if (dryRun) {
    return {
      applied: false,
      dryRun: true,
      conflict: false,
      conflictingPaths: [],
      copiedPaths,
      skippedUnchangedPaths,
    }
  }

  // Phase 2: Copy all verified files cleanly.
  for (const sourceFile of filesToCopy) {
    const destPath = resolve(targetRoot, sourceFile.relativePath)
    await mkdir(dirname(destPath), { recursive: true })
    await copyFile(sourceFile.fullPath, destPath)
  }

  return {
    applied: copiedPaths.length > 0,
    dryRun: false,
    conflict: false,
    conflictingPaths: [],
    copiedPaths,
    skippedUnchangedPaths,
  }
}

/**
 * Copies selected (or all created/modified) files from `sourceSandboxPath` into
 * `targetSandboxPath` with an atomic overwrite-conflict check. If any file in
 * `targetSandboxPath` was modified differently by the target agent, aborts
 * cleanly without writing any files unless `overwrite: true` is passed.
 */
export async function cherryPickSandboxBranch(
  options: CherryPickSandboxBranchOptions,
): Promise<CherryPickFilesResult> {
  const resolvedSource = resolve(options.sourceSandboxPath)
  const resolvedTarget = resolve(options.targetSandboxPath)

  if (!(await pathExists(resolvedSource))) {
    throw new WorkspaceError(
      'WORKSPACE_NOT_FOUND',
      `Source sandbox workspace does not exist at ${resolvedSource}.`,
      { sourceSandboxPath: resolvedSource },
    )
  }
  if (!(await pathExists(resolvedTarget))) {
    throw new WorkspaceError(
      'WORKSPACE_NOT_FOUND',
      `Target sandbox workspace does not exist at ${resolvedTarget}.`,
      { targetSandboxPath: resolvedTarget },
    )
  }

  const requestedPaths = normalizeRequestedPaths(options.paths)
  const sourceFiles = await resolveSelectedSandboxFiles(
    resolvedSource,
    options.baselineRootPath,
    requestedPaths,
  )

  return copyFilesWithAtomicConflictCheck({
    sourceFiles,
    targetRoot: resolvedTarget,
    ...(options.baselineRootPath !== undefined
      ? { baselineRootPath: options.baselineRootPath }
      : {}),
    dryRun: options.dryRun === true,
    overwrite: options.overwrite === true,
  })
}

async function resolveSafeArtifactFile(options: {
  readonly declaredPath: string
  readonly workspaceRootReal: string
  readonly agentSharedDirReal: string
  readonly sharedDirReal: string | null
}): Promise<{ readonly fullPath: string; readonly displayPath: string } | null> {
  const trimmed = options.declaredPath.trim()
  if (trimmed.length === 0) {
    return null
  }

  const candidates: { readonly candidatePath: string; readonly displayPath: string }[] = []
  if (isAbsolute(trimmed)) {
    const resolvedAbs = resolve(trimmed)
    candidates.push({ candidatePath: resolvedAbs, displayPath: trimmed })
  } else {
    const normalized = normalizeRelativeBranchPath(trimmed)
    candidates.push(
      { candidatePath: resolve(options.agentSharedDirReal, normalized), displayPath: normalized },
      { candidatePath: resolve(options.workspaceRootReal, normalized), displayPath: normalized },
    )
    if (options.sharedDirReal !== null) {
      candidates.push({
        candidatePath: resolve(options.sharedDirReal, normalized),
        displayPath: normalized,
      })
    }
  }

  for (const candidate of candidates) {
    if (!(await pathExists(candidate.candidatePath))) {
      continue
    }
    const stat = await lstat(candidate.candidatePath)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      continue
    }
    const real = await realpath(candidate.candidatePath)
    const allowed =
      isPathWithin(options.agentSharedDirReal, real) ||
      isPathWithin(options.workspaceRootReal, real) ||
      (options.sharedDirReal !== null && isPathWithin(options.sharedDirReal, real))
    if (!allowed) {
      continue
    }
    const displayPath = isPathWithin(options.agentSharedDirReal, real)
      ? toPosixRelative(options.agentSharedDirReal, real)
      : isPathWithin(options.workspaceRootReal, real)
        ? toPosixRelative(options.workspaceRootReal, real)
        : candidate.displayPath
    return { fullPath: real, displayPath }
  }

  return null
}

/**
 * Inspects a `shared`-mode branch by scanning `$SPRAWL_AGENT_SHARED_DIR` and
 * declared artifacts without invoking git.
 */
export async function inspectSharedBranch(
  options: InspectSharedBranchOptions,
): Promise<SharedBranchInspectionResult> {
  const requestedPaths = normalizeRequestedPaths(options.paths)
  const statOnly = options.statOnly === true
  const maxBytes = options.maxBytes ?? DEFAULT_INSPECT_PATCH_MAX_BYTES

  const workspaceRootReal = await canonicalizePath(options.workspacePath)
  const agentSharedDirReal = await canonicalizePath(options.agentSharedDir)
  const sharedDirReal = options.sharedDir ? await canonicalizePath(options.sharedDir) : null

  const seenRealPaths = new Set<string>()
  const files: SharedBranchFileInfo[] = []
  const previewCandidates: {
    readonly path: string
    readonly content: Buffer
    readonly isBinary: boolean
  }[] = []

  const addFile = async (
    fullPath: string,
    displayPath: string,
    source: 'agent_shared_dir' | 'artifact',
  ): Promise<void> => {
    if (requestedPaths.length > 0 && !matchesRequestedPaths(displayPath, requestedPaths)) {
      return
    }
    const real = await canonicalizePath(fullPath)
    if (seenRealPaths.has(real)) {
      return
    }
    seenRealPaths.add(real)

    const content = await readFile(real)
    const isBinary = isBinaryBuffer(content)
    const lineCount = isBinary ? null : countTextLines(content.toString('utf8'))
    files.push({
      path: displayPath,
      source,
      sizeBytes: content.byteLength,
      lineCount,
      isBinary,
    })
    previewCandidates.push({
      path: displayPath,
      content,
      isBinary,
    })
  }

  // 1. Scan `$SPRAWL_AGENT_SHARED_DIR` files
  const sharedDirFiles = await scanRegularFiles(options.agentSharedDir)
  for (const file of sharedDirFiles) {
    await addFile(file.fullPath, file.relativePath, 'agent_shared_dir')
  }

  // 2. Inspect declared artifacts (from proposals)
  for (const artifact of options.declaredArtifacts ?? []) {
    try {
      const resolved = await resolveSafeArtifactFile({
        declaredPath: artifact,
        workspaceRootReal,
        agentSharedDirReal,
        sharedDirReal,
      })
      if (resolved !== null) {
        await addFile(resolved.fullPath, resolved.displayPath, 'artifact')
      }
    } catch {
      // Ignore malformed/out-of-bounds declared artifact strings during inspection.
    }
  }

  const previewResult = buildBoundedPreviews(previewCandidates, { statOnly, maxBytes })
  return {
    files,
    ...previewResult,
  }
}

/**
 * In `shared` mode, copies requested (or available) files from the source agent's
 * `$SPRAWL_AGENT_SHARED_DIR` into the target agent's `$SPRAWL_AGENT_SHARED_DIR`
 * with atomic conflict detection, or cleanly reports that workspace files are
 * already shared in place (never invoking git).
 */
export async function cherryPickSharedBranch(
  options: CherryPickSharedBranchOptions,
): Promise<CherryPickSharedBranchResult> {
  const dryRun = options.dryRun === true
  const overwrite = options.overwrite === true
  const requestedPaths = normalizeRequestedPaths(options.paths)
  const sourceSharedExists = await pathExists(options.sourceAgentSharedDir)

  if (sourceSharedExists) {
    const allSharedFiles = await scanRegularFiles(options.sourceAgentSharedDir)
    const matchedSharedFiles =
      requestedPaths.length > 0
        ? allSharedFiles.filter((file) => matchesRequestedPaths(file.relativePath, requestedPaths))
        : allSharedFiles

    if (matchedSharedFiles.length > 0) {
      if (!dryRun) {
        await mkdir(options.targetAgentSharedDir, { recursive: true })
      }
      const copyResult = await copyFilesWithAtomicConflictCheck({
        sourceFiles: matchedSharedFiles,
        targetRoot: resolve(options.targetAgentSharedDir),
        dryRun,
        overwrite,
      })
      const message = copyResult.conflict
        ? `Aborted: ${String(copyResult.conflictingPaths.length)} file(s) already differ in target agent shared directory.`
        : copyResult.dryRun
          ? `Dry run passed: ${String(copyResult.copiedPaths.length)} file(s) ready to copy from agent shared directory.`
          : copyResult.applied
            ? `Copied ${String(copyResult.copiedPaths.length)} file(s) from source agent shared directory.`
            : 'Requested agent shared directory files are already identical in target agent shared directory.'
      return {
        ...copyResult,
        sharedInPlace: false,
        message,
      }
    }
  }

  // If specific paths were requested and not found in `$SPRAWL_AGENT_SHARED_DIR`,
  // verify they exist in the shared workspace root before reporting shared-in-place.
  if (requestedPaths.length > 0) {
    const missingPaths: string[] = []
    for (const rel of requestedPaths) {
      const inWorkspace = resolve(options.workspacePath, rel)
      if (!isPathWithin(options.workspacePath, inWorkspace) || !(await pathExists(inWorkspace))) {
        missingPaths.push(rel)
      }
    }
    if (missingPaths.length > 0) {
      throw new WorkspaceError(
        'ARTIFACT_NOT_FOUND',
        `Requested path(s) not found in agent shared directory or shared workspace: ${missingPaths.join(', ')}.`,
        { missingPaths },
      )
    }
  }

  return {
    applied: false,
    dryRun,
    conflict: false,
    conflictingPaths: [],
    copiedPaths: [],
    skippedUnchangedPaths: [],
    sharedInPlace: true,
    message:
      'Workspace files are already shared in place across agents in shared mode; no patch or copy is required.',
  }
}
