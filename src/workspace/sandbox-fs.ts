import { copyFile, lstat, mkdir, readdir, realpath, rmdir, symlink, unlink } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { isPathWithin } from '@/workspace/paths'
import type { WorkspaceFsOperations, WorkspaceStatsLike } from '@/workspace/types'

export const DEFAULT_MAX_SEED_BYTES = 10 * 1024 * 1024 // 10 MiB
export const DEFAULT_MAX_SEED_FILES = 500
export const SHARED_SYMLINK_NAME = '.sprawl-shared'

const SEED_EXCLUDED_NAMES = new Set(['.git', '.sprawl', 'node_modules', SHARED_SYMLINK_NAME])
const NON_FATAL_SYMLINK_ERROR_CODES = new Set(['EPERM', 'EACCES', 'ENOTSUP', 'EXDEV'])
const SKIPPABLE_SEED_ERROR_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOENT', 'ELOOP'])
const MAX_SKIPPED_WARNING_SAMPLES = 3

export const DEFAULT_WORKSPACE_FS_OPS: WorkspaceFsOperations = {
  readdir: (dirPath, options) => readdir(dirPath, options),
  lstat: (targetPath) => lstat(targetPath),
  copyFile: (src, dest) => copyFile(src, dest),
  symlink: (target, linkPath, type) => symlink(target, linkPath, type),
  realpath: (targetPath) => realpath(targetPath),
  unlink: (targetPath) => unlink(targetPath),
  rmdir: (targetPath) => rmdir(targetPath),
}

export function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { readonly code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

export function isSkippableSeedError(error: unknown): boolean {
  const code = getErrnoCode(error)
  return code !== undefined && SKIPPABLE_SEED_ERROR_CODES.has(code)
}

export function isNonFatalSymlinkError(error: unknown): boolean {
  const code = getErrnoCode(error)
  return code !== undefined && NON_FATAL_SYMLINK_ERROR_CODES.has(code)
}

export function formatSkippedEntriesWarning(
  operation: string,
  skippedCount: number,
  samples: readonly string[],
): string {
  const noun = skippedCount === 1 ? 'entry' : 'entries'
  const uniqueSamples = [...new Set(samples)].slice(0, MAX_SKIPPED_WARNING_SAMPLES)
  const preview =
    uniqueSamples.length > 0
      ? ` (${uniqueSamples.join(', ')}${skippedCount > uniqueSamples.length ? `, +${String(skippedCount - uniqueSamples.length)} more` : ''})`
      : ''
  return `Skipped ${String(skippedCount)} unreadable or locked ${noun} while ${operation}${preview}.`
}

export interface SeedCandidate {
  readonly sourcePath: string
  readonly relativePath: string
  readonly size: number
}

export interface SeedCollection {
  readonly files: readonly SeedCandidate[]
  readonly totalBytes: number
  readonly exceededReason: string | null
  readonly skippedCount: number
  readonly skippedSamples: readonly string[]
}

export interface CopySeedResult {
  readonly skippedCount: number
  readonly skippedSamples: readonly string[]
}

export interface LinkSharedDirectoryOptions {
  readonly platform?: NodeJS.Platform
  readonly symlinkFn?: WorkspaceFsOperations['symlink']
  readonly lstatFn?: WorkspaceFsOperations['lstat']
}

export interface LinkSharedDirectoryResult {
  readonly linked: boolean
  readonly warning: string | null
}

export async function collectSeedFiles(options: {
  readonly sourceRoot: string
  readonly excludedAbsolutePaths: readonly string[]
  readonly maxBytes: number
  readonly maxFiles: number
  readonly platform: NodeJS.Platform
  readonly fsOps: Pick<WorkspaceFsOperations, 'readdir' | 'lstat'>
}): Promise<SeedCollection> {
  const files: SeedCandidate[] = []
  const skippedSamples: string[] = []
  let totalBytes = 0
  let skippedCount = 0

  const recordSkipped = (fullPath: string): void => {
    skippedCount += 1
    if (skippedSamples.length < MAX_SKIPPED_WARNING_SAMPLES) {
      const rel = relative(options.sourceRoot, fullPath)
      skippedSamples.push(rel.length > 0 ? rel : '.')
    }
  }

  async function walk(currentDir: string): Promise<string | null> {
    let entries
    try {
      entries = [...(await options.fsOps.readdir(currentDir, { withFileTypes: true }))]
    } catch (error) {
      if (isSkippableSeedError(error)) {
        recordSkipped(currentDir)
        return null
      }
      throw error
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      if (SEED_EXCLUDED_NAMES.has(entry.name) || entry.name.startsWith('sprawl-output-')) {
        continue
      }

      const fullPath = join(currentDir, entry.name)
      if (
        options.excludedAbsolutePaths.some((excluded) =>
          isPathWithin(excluded, fullPath, options.platform),
        )
      ) {
        continue
      }

      if (entry.isSymbolicLink()) {
        // Never follow symlinks or NTFS junctions when seeding initial sandboxes to avoid escaping sourceRoot or loops.
        continue
      }

      let entryStat: WorkspaceStatsLike
      try {
        entryStat = await options.fsOps.lstat(fullPath)
      } catch (error) {
        if (isSkippableSeedError(error)) {
          recordSkipped(fullPath)
          continue
        }
        throw error
      }

      if (entryStat.isSymbolicLink()) {
        // Catch Windows NTFS junctions / reparse points even when dirent.isSymbolicLink() is false.
        continue
      }

      if (entryStat.isDirectory()) {
        const exceeded = await walk(fullPath)
        if (exceeded !== null) {
          return exceeded
        }
        continue
      }

      if (entryStat.isFile()) {
        if (files.length + 1 > options.maxFiles) {
          return `file count exceeds maxSeedFiles (${String(options.maxFiles)})`
        }
        if (totalBytes + entryStat.size > options.maxBytes) {
          return `total size exceeds maxSeedBytes (${String(options.maxBytes)} bytes)`
        }
        totalBytes += entryStat.size
        files.push({
          sourcePath: fullPath,
          relativePath: relative(options.sourceRoot, fullPath),
          size: entryStat.size,
        })
      }
    }
    return null
  }

  const exceededReason = await walk(options.sourceRoot)
  return { files, totalBytes, exceededReason, skippedCount, skippedSamples }
}

export async function copySeedFiles(
  files: readonly SeedCandidate[],
  targetDir: string,
  copyFileFn: WorkspaceFsOperations['copyFile'],
): Promise<CopySeedResult> {
  let skippedCount = 0
  const skippedSamples: string[] = []

  for (const file of files) {
    const destination = join(targetDir, file.relativePath)
    try {
      await mkdir(dirname(destination), { recursive: true })
      await copyFileFn(file.sourcePath, destination)
    } catch (error) {
      if (isSkippableSeedError(error)) {
        skippedCount += 1
        if (skippedSamples.length < MAX_SKIPPED_WARNING_SAMPLES) {
          skippedSamples.push(file.relativePath)
        }
        continue
      }
      throw error
    }
  }

  return { skippedCount, skippedSamples }
}

export async function copyDirectoryContents(
  sourceDir: string,
  destinationDir: string,
  fsOps: Pick<WorkspaceFsOperations, 'readdir' | 'lstat' | 'copyFile'>,
): Promise<CopySeedResult> {
  let skippedCount = 0
  const skippedSamples: string[] = []

  const recordSkipped = (fullPath: string): void => {
    skippedCount += 1
    if (skippedSamples.length < MAX_SKIPPED_WARNING_SAMPLES) {
      const rel = relative(sourceDir, fullPath)
      skippedSamples.push(rel.length > 0 ? rel : '.')
    }
  }

  async function walkCopy(currentSrc: string, currentDest: string): Promise<void> {
    let entries
    try {
      entries = await fsOps.readdir(currentSrc, { withFileTypes: true })
    } catch (error) {
      if (isSkippableSeedError(error)) {
        recordSkipped(currentSrc)
        return
      }
      throw error
    }

    for (const entry of entries) {
      if (entry.name === SHARED_SYMLINK_NAME || entry.isSymbolicLink()) {
        continue
      }
      const srcPath = join(currentSrc, entry.name)
      const destPath = join(currentDest, entry.name)

      let entryStat: WorkspaceStatsLike
      try {
        entryStat = await fsOps.lstat(srcPath)
      } catch (error) {
        if (isSkippableSeedError(error)) {
          recordSkipped(srcPath)
          continue
        }
        throw error
      }

      if (entryStat.isSymbolicLink()) {
        // Never recurse into symlinks or Windows NTFS junctions.
        continue
      }

      if (entryStat.isDirectory()) {
        await mkdir(destPath, { recursive: true })
        await walkCopy(srcPath, destPath)
      } else if (entryStat.isFile()) {
        try {
          await fsOps.copyFile(srcPath, destPath)
        } catch (error) {
          if (isSkippableSeedError(error)) {
            recordSkipped(srcPath)
            continue
          }
          throw error
        }
      }
    }
  }

  await walkCopy(sourceDir, destinationDir)
  return { skippedCount, skippedSamples }
}

export async function linkSharedDirectory(
  sandboxPath: string,
  sharedDir: string,
  options: LinkSharedDirectoryOptions = {},
): Promise<LinkSharedDirectoryResult> {
  const linkPath = join(sandboxPath, SHARED_SYMLINK_NAME)
  const lstatFn = options.lstatFn ?? DEFAULT_WORKSPACE_FS_OPS.lstat
  try {
    await lstatFn(linkPath)
    return { linked: true, warning: null }
  } catch {
    // Link does not exist yet; proceed to create it.
  }

  const platform = options.platform ?? process.platform
  const symlinkFn = options.symlinkFn ?? DEFAULT_WORKSPACE_FS_OPS.symlink
  const linkType: 'junction' | 'dir' = platform === 'win32' ? 'junction' : 'dir'
  const resolvedTarget = resolve(sharedDir)

  try {
    await symlinkFn(resolvedTarget, linkPath, linkType)
    return { linked: true, warning: null }
  } catch (error) {
    const code = getErrnoCode(error)
    if (code === 'EEXIST') {
      return { linked: true, warning: null }
    }
    if (isNonFatalSymlinkError(error)) {
      return {
        linked: false,
        warning: `Could not link ${SHARED_SYMLINK_NAME} in sandbox (${code ?? 'unknown error'}); continuing without link (agents can still use SPRAWL_SHARED_DIR and SPRAWL_AGENT_SHARED_DIR).`,
      }
    }
    throw error
  }
}

export async function removeSharedLinkIfPresent(
  sandboxPath: string,
  fsOps: Pick<WorkspaceFsOperations, 'lstat' | 'unlink' | 'rmdir'>,
): Promise<void> {
  const linkPath = join(sandboxPath, SHARED_SYMLINK_NAME)
  let linkStat: WorkspaceStatsLike
  try {
    linkStat = await fsOps.lstat(linkPath)
  } catch {
    return
  }
  if (!linkStat.isSymbolicLink()) {
    return
  }
  try {
    await fsOps.unlink(linkPath)
  } catch (error) {
    const code = getErrnoCode(error)
    if (code === 'ENOENT') {
      return
    }
    // On some Windows environments, removing an NTFS directory junction requires rmdir().
    if (code === 'EPERM' || code === 'EISDIR' || code === 'EACCES') {
      await fsOps.rmdir(linkPath).catch(() => {})
      return
    }
    throw error
  }
}
