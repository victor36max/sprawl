import { lstat, realpath } from 'node:fs/promises'
import path, { basename, dirname, join, resolve } from 'node:path'
import { WorkspaceError } from '@/workspace/types'

const FORBIDDEN_BRANCH_PATH_ROOTS = new Set(['.git', '.sprawl', '.sprawl-shared'])

/**
 * Normalizes and validates a workspace-relative POSIX path for branch inspection
 * or cherry-picking. Rejects absolute paths, path traversal (`..`), NUL bytes,
 * git pathspec magic (`:(...)`), and sprawl/git internal directories.
 */
export function normalizeRelativeBranchPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) {
    throw new WorkspaceError('INVALID_ARTIFACT_PATH', 'Branch path cannot be empty.', {
      rawPath,
    })
  }
  if (trimmed.includes('\0')) {
    throw new WorkspaceError(
      'INVALID_ARTIFACT_PATH',
      `Branch path contains NUL byte: "${rawPath}".`,
      {
        rawPath,
      },
    )
  }
  if (trimmed.startsWith(':(')) {
    throw new WorkspaceError(
      'INVALID_ARTIFACT_PATH',
      `Git pathspec magic is not allowed in branch path "${rawPath}".`,
      { rawPath },
    )
  }

  const posix = trimmed.replace(/\\/g, '/')
  if (posix.startsWith('/') || /^[A-Za-z]:/.test(posix)) {
    throw new WorkspaceError(
      'PATH_TRAVERSAL',
      `Branch path "${rawPath}" must be relative to the workspace root.`,
      { rawPath },
    )
  }

  let stripped = posix
  while (stripped.startsWith('./')) {
    stripped = stripped.slice(2)
  }
  stripped = stripped.replace(/\/+$/, '')

  if (stripped.length === 0 || stripped === '.') {
    throw new WorkspaceError('INVALID_ARTIFACT_PATH', `Invalid branch path "${rawPath}".`, {
      rawPath,
    })
  }

  const segments = stripped.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.') {
      continue
    }
    if (segment === '..') {
      throw new WorkspaceError(
        'PATH_TRAVERSAL',
        `Branch path "${rawPath}" must not contain parent directory traversal ("..").`,
        { rawPath },
      )
    }
  }

  const normalizedSegments = segments.filter((segment) => segment.length > 0 && segment !== '.')
  if (normalizedSegments.length === 0) {
    throw new WorkspaceError('INVALID_ARTIFACT_PATH', `Invalid branch path "${rawPath}".`, {
      rawPath,
    })
  }

  const first = normalizedSegments[0]
  if (first !== undefined && FORBIDDEN_BRANCH_PATH_ROOTS.has(first)) {
    throw new WorkspaceError(
      'INVALID_ARTIFACT_PATH',
      `Branch path "${rawPath}" targets internal directory "${first}".`,
      { rawPath },
    )
  }

  return normalizedSegments.join('/')
}

/**
 * Normalizes and deduplicates an optional list of workspace-relative POSIX
 * branch paths while preserving order.
 */
export function normalizeBranchPaths(paths?: readonly string[]): string[] {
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

/**
 * Truncates a UTF-8 string to at most `maxBytes` bytes without splitting a
 * multi-byte UTF-8 codepoint.
 */
export function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean; readonly totalBytes: number } {
  const buf = Buffer.from(text, 'utf8')
  const totalBytes = buf.byteLength
  const limit = Math.max(0, Math.floor(maxBytes))
  if (totalBytes <= limit) {
    return { text, truncated: false, totalBytes }
  }
  if (limit === 0) {
    return { text: '', truncated: true, totalBytes }
  }

  let cut = limit
  // Walk back past UTF-8 continuation bytes (10xxxxxx) to find a leading byte.
  while (cut > 0 && ((buf[cut] ?? 0) & 0xc0) === 0x80) {
    cut -= 1
  }
  return {
    text: buf.subarray(0, cut).toString('utf8'),
    truncated: true,
    totalBytes,
  }
}

/**
 * Strips Windows extended-length path prefixes (`\\?\` and `\\?\UNC\`) so path
 * comparisons and `path.win32.relative` treat canonical `realpath` output and
 * standard drive/UNC paths uniformly.
 */
export function stripWindowsExtendedPrefix(filePath: string): string {
  if (/^\\\\\?\\UNC\\/i.test(filePath)) {
    return `\\\\${filePath.slice(8)}`
  }
  if (/^\\\\\?\\[A-Za-z]:/.test(filePath)) {
    return filePath.slice(4)
  }
  return filePath
}

/**
 * Returns a stable key for deduplicating or comparing resolved filesystem paths.
 * On Windows (`win32`), strips extended-length prefixes, normalizes separators,
 * and folds case so drive-letter and directory casing differences match cleanly.
 */
export function normalizePathKey(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    return path.win32.resolve(stripWindowsExtendedPrefix(filePath)).toLowerCase()
  }
  return path.posix.resolve(filePath)
}

/**
 * Checks whether two filesystem paths refer to the same resolved location,
 * accounting for Windows case-insensitivity and extended-length prefixes.
 */
export function areSamePath(
  firstPath: string,
  secondPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return normalizePathKey(firstPath, platform) === normalizePathKey(secondPath, platform)
}

/**
 * Checks whether `candidatePath` is equal to or nested inside `rootDir`.
 * Correctly allows filenames starting with `..` (e.g. `..notes.md`) while
 * rejecting parent directory traversal (`..` or `../...`) and cross-root paths.
 * On Windows (`win32`), handles drive-letter/directory case-insensitivity,
 * mixed slashes, UNC paths, and `\\?\` extended-length prefixes.
 */
export function isPathWithin(
  rootDir: string,
  candidatePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32') {
    const normalizedRoot = path.win32.resolve(stripWindowsExtendedPrefix(rootDir))
    const normalizedCandidate = path.win32.resolve(stripWindowsExtendedPrefix(candidatePath))
    const rel = path.win32.relative(normalizedRoot, normalizedCandidate)
    return (
      rel === '' ||
      (rel !== '..' && !rel.startsWith(`..${path.win32.sep}`) && !path.win32.isAbsolute(rel))
    )
  }
  const rel = path.posix.relative(path.posix.resolve(rootDir), path.posix.resolve(candidatePath))
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.posix.sep}`) && !path.posix.isAbsolute(rel))
  )
}

/**
 * Returns true if a filesystem entry (including a symlink) exists at `targetPath`.
 */
export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath)
    return true
  } catch {
    return false
  }
}

/**
 * Canonicalizes `targetPath` via `realpath`, falling back to canonicalizing the
 * nearest existing ancestor and re-attaching trailing segments when the leaf does
 * not exist (e.g. macOS `/var` -> `/private/var` symlinked roots) or when `realpath`
 * fails on Windows virtual/subst/UNC mounts.
 */
export async function canonicalizePath(
  targetPath: string,
  realpathFn: (p: string) => Promise<string> = realpath,
): Promise<string> {
  const resolved = resolve(targetPath)
  try {
    return await realpathFn(resolved)
  } catch {
    // Fall back to resolving symlinks on the nearest existing ancestor.
  }

  const trailingSegments: string[] = []
  let current = resolved
  for (;;) {
    const parent = dirname(current)
    if (parent === current) {
      break
    }
    trailingSegments.unshift(basename(current))
    current = parent
    try {
      const realAncestor = await realpathFn(current)
      return join(realAncestor, ...trailingSegments)
    } catch {
      // Continue walking up toward the filesystem root.
    }
  }

  return resolved
}
