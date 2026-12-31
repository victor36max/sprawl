import { lstat, realpath } from 'node:fs/promises'
import path, { basename, dirname, join, resolve } from 'node:path'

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
