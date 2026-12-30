import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/**
 * Checks whether `candidatePath` is equal to or nested inside `rootDir`.
 * Correctly allows filenames starting with `..` (e.g. `..notes.md`) while
 * rejecting parent directory traversal (`..` or `../...`) and cross-root paths.
 */
export function isPathWithin(rootDir: string, candidatePath: string): boolean {
  const rel = relative(resolve(rootDir), resolve(candidatePath))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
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
 * not exist (e.g. macOS `/var` -> `/private/var` symlinked roots).
 */
export async function canonicalizePath(targetPath: string): Promise<string> {
  const resolved = resolve(targetPath)
  try {
    return await realpath(resolved)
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
      const realAncestor = await realpath(current)
      return join(realAncestor, ...trailingSegments)
    } catch {
      // Continue walking up toward the filesystem root.
    }
  }

  return resolved
}
