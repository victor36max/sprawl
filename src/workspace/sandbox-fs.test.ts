import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  collectSeedFiles,
  copyDirectoryContents,
  copySeedFiles,
  DEFAULT_WORKSPACE_FS_OPS,
  formatSkippedEntriesWarning,
  getErrnoCode,
  isNonFatalSymlinkError,
  isSkippableSeedError,
  linkSharedDirectory,
  removeSharedLinkIfPresent,
  SHARED_SYMLINK_NAME,
} from '@/workspace/sandbox-fs'
import type { WorkspaceDirentLike, WorkspaceStatsLike } from '@/workspace/types'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeErrno(code: string, message = code): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(message)
  error.code = code
  return error
}

function makeDirent(name: string, kind: 'file' | 'dir' | 'symlink'): WorkspaceDirentLike {
  return {
    name,
    isDirectory: () => kind === 'dir',
    isFile: () => kind === 'file',
    isSymbolicLink: () => kind === 'symlink',
  }
}

function makeStats(kind: 'file' | 'dir' | 'symlink', size = 16): WorkspaceStatsLike {
  return {
    size,
    isDirectory: () => kind === 'dir',
    isFile: () => kind === 'file',
    isSymbolicLink: () => kind === 'symlink',
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('workspace/sandbox-fs', () => {
  it('classifies errno codes and formats concise skipped-entry warnings', () => {
    expect(getErrnoCode(makeErrno('EPERM'))).toBe('EPERM')
    expect(getErrnoCode(new Error('plain'))).toBeUndefined()
    expect(getErrnoCode('not-an-error')).toBeUndefined()

    expect(isNonFatalSymlinkError(makeErrno('EPERM'))).toBe(true)
    expect(isNonFatalSymlinkError(makeErrno('EACCES'))).toBe(true)
    expect(isNonFatalSymlinkError(makeErrno('ENOTSUP'))).toBe(true)
    expect(isNonFatalSymlinkError(makeErrno('EXDEV'))).toBe(true)
    expect(isNonFatalSymlinkError(makeErrno('ENOENT'))).toBe(false)

    expect(isSkippableSeedError(makeErrno('EPERM'))).toBe(true)
    expect(isSkippableSeedError(makeErrno('EACCES'))).toBe(true)
    expect(isSkippableSeedError(makeErrno('EBUSY'))).toBe(true)
    expect(isSkippableSeedError(makeErrno('ENOENT'))).toBe(true)
    expect(isSkippableSeedError(makeErrno('ELOOP'))).toBe(true)
    expect(isSkippableSeedError(makeErrno('ENOSPC'))).toBe(false)

    expect(formatSkippedEntriesWarning('seeding sandbox for a0', 1, ['NTUSER.DAT'])).toBe(
      'Skipped 1 unreadable or locked entry while seeding sandbox for a0 (NTUSER.DAT).',
    )
    expect(formatSkippedEntriesWarning('seeding sandbox for a0', 5, ['a', 'b', 'c', 'd'])).toBe(
      'Skipped 5 unreadable or locked entries while seeding sandbox for a0 (a, b, c, +2 more).',
    )
  })

  it('uses junction on win32, dir on POSIX, and degrades gracefully on EPERM/EACCES/ENOTSUP/EXDEV', async () => {
    const base = await makeTempDir('sprawl-link-unit-')
    const sandboxPath = join(base, 'sandbox')
    const sharedDir = join(base, 'shared')
    await mkdir(sandboxPath, { recursive: true })
    await mkdir(sharedDir, { recursive: true })

    const calls: Array<{ target: string; linkPath: string; type: unknown }> = []
    const recordingSymlink = vi.fn(
      async (target: string, linkPath: string, type?: 'dir' | 'file' | 'junction' | null) => {
        calls.push({ target, linkPath, type })
      },
    )

    const winResult = await linkSharedDirectory(sandboxPath, sharedDir, {
      platform: 'win32',
      symlinkFn: recordingSymlink,
    })
    expect(winResult).toEqual({ linked: true, warning: null })
    expect(calls[0]).toEqual({
      target: resolve(sharedDir),
      linkPath: join(sandboxPath, SHARED_SYMLINK_NAME),
      type: 'junction',
    })

    const posixResult = await linkSharedDirectory(sandboxPath, sharedDir, {
      platform: 'linux',
      symlinkFn: recordingSymlink,
    })
    expect(posixResult).toEqual({ linked: true, warning: null })
    expect(calls[1]?.type).toBe('dir')

    for (const code of ['EPERM', 'EACCES', 'ENOTSUP', 'EXDEV'] as const) {
      const res = await linkSharedDirectory(sandboxPath, sharedDir, {
        platform: 'win32',
        symlinkFn: async () => {
          throw makeErrno(code, `${code}: symlink blocked`)
        },
      })
      expect(res.linked).toBe(false)
      expect(res.warning).toContain(code)
      expect(res.warning).toContain('SPRAWL_SHARED_DIR')
    }

    // EEXIST race is treated as already linked without warning.
    const eexistRes = await linkSharedDirectory(sandboxPath, sharedDir, {
      platform: 'win32',
      symlinkFn: async () => {
        throw makeErrno('EEXIST')
      },
    })
    expect(eexistRes).toEqual({ linked: true, warning: null })

    // Unexpected errors (e.g. ENOENT) still propagate.
    await expect(
      linkSharedDirectory(sandboxPath, sharedDir, {
        platform: 'win32',
        symlinkFn: async () => {
          throw makeErrno('ENOENT', 'missing parent')
        },
      }),
    ).rejects.toThrow(/missing parent/)
  })

  it('skips unreadable directories, locked files, and reparse-point junctions without recursing', async () => {
    const root = await makeTempDir('sprawl-seed-hardened-')
    const target = await makeTempDir('sprawl-seed-target-')
    const goodFile = join(root, 'notes.txt')
    const lockedCopyFile = join(root, 'NTUSER.DAT')
    const unreadableDir = join(root, 'Application Data')
    const junctionDir = join(root, 'My Documents')
    await writeFile(goodFile, 'readable\n', 'utf8')
    await writeFile(lockedCopyFile, 'locked\n', 'utf8')
    await mkdir(unreadableDir, { recursive: true })
    await mkdir(junctionDir, { recursive: true })
    await writeFile(join(junctionDir, 'inside-junction.txt'), 'must not be read\n', 'utf8')

    let junctionWalked = false
    const collection = await collectSeedFiles({
      sourceRoot: root,
      excludedAbsolutePaths: [],
      maxBytes: 1024 * 1024,
      maxFiles: 100,
      platform: 'win32',
      fsOps: {
        readdir: async (dirPath, opts) => {
          if (dirPath === unreadableDir) {
            throw makeErrno('EPERM', 'EPERM: Application Data')
          }
          if (dirPath === junctionDir) {
            junctionWalked = true
          }
          const realEntries = await DEFAULT_WORKSPACE_FS_OPS.readdir(dirPath, opts)
          if (dirPath === root) {
            // Also inject a file whose lstat fails with EBUSY and a junction whose dirent.isSymbolicLink() is false.
            return [
              ...realEntries,
              makeDirent('busy.tmp', 'file'),
              makeDirent('vanished.tmp', 'file'),
            ]
          }
          return realEntries
        },
        lstat: async (targetPath) => {
          if (targetPath === junctionDir) {
            return makeStats('symlink')
          }
          if (targetPath.endsWith('busy.tmp')) {
            throw makeErrno('EBUSY', 'file locked')
          }
          if (targetPath.endsWith('vanished.tmp')) {
            throw makeErrno('ENOENT', 'file vanished')
          }
          return DEFAULT_WORKSPACE_FS_OPS.lstat(targetPath)
        },
      },
    })

    expect(junctionWalked).toBe(false)
    expect(collection.exceededReason).toBeNull()
    expect(collection.files.map((f) => f.relativePath).toSorted()).toEqual([
      'NTUSER.DAT',
      'notes.txt',
    ])
    expect(collection.skippedCount).toBe(3)
    expect(collection.skippedSamples).toContain('Application Data')

    const copyResult = await copySeedFiles(collection.files, target, async (src, dest) => {
      if (src === lockedCopyFile) {
        throw makeErrno('EBUSY', 'EBUSY: NTUSER.DAT')
      }
      await DEFAULT_WORKSPACE_FS_OPS.copyFile(src, dest)
    })

    expect(copyResult.skippedCount).toBe(1)
    expect(copyResult.skippedSamples).toEqual(['NTUSER.DAT'])
    expect(await readFile(join(target, 'notes.txt'), 'utf8')).toBe('readable\n')
    await expect(lstat(join(target, 'NTUSER.DAT'))).rejects.toThrow()
    await expect(lstat(join(target, 'My Documents'))).rejects.toThrow()
  })

  it('detaches .sprawl-shared links cleanly via unlink or Windows rmdir fallback and skips junctions during copyDirectoryContents', async () => {
    const base = await makeTempDir('sprawl-cleanup-link-')
    const sandbox = join(base, 'sandbox')
    const cloned = join(base, 'cloned')
    const shared = join(base, 'shared')
    await mkdir(sandbox, { recursive: true })
    await mkdir(cloned, { recursive: true })
    await mkdir(shared, { recursive: true })
    await writeFile(join(sandbox, 'work.txt'), 'keep\n', 'utf8')
    await writeFile(join(shared, 'artifact.txt'), 'shared-data\n', 'utf8')

    // Simulate Windows NTFS junction whose unlink returns EPERM and falls back to rmdir.
    const rmdirMock = vi.fn(async () => {})
    await removeSharedLinkIfPresent(sandbox, {
      lstat: async () => makeStats('symlink'),
      unlink: async () => {
        throw makeErrno('EPERM', 'junction requires rmdir')
      },
      rmdir: rmdirMock,
    })
    expect(rmdirMock).toHaveBeenCalledWith(join(sandbox, SHARED_SYMLINK_NAME))
    expect(await readFile(join(shared, 'artifact.txt'), 'utf8')).toBe('shared-data\n')

    // Non-symlink entries are left untouched by removeSharedLinkIfPresent.
    const unlinkMock = vi.fn(async () => {})
    await removeSharedLinkIfPresent(sandbox, {
      lstat: async () => makeStats('dir'),
      unlink: unlinkMock,
      rmdir: rmdirMock,
    })
    expect(unlinkMock).not.toHaveBeenCalled()

    // copyDirectoryContents skips junctions and locked files cleanly.
    const copyRes = await copyDirectoryContents(sandbox, cloned, {
      readdir: async (dirPath, opts) => {
        const real = await DEFAULT_WORKSPACE_FS_OPS.readdir(dirPath, opts)
        return [...real, makeDirent('locked.doc', 'file'), makeDirent('junction-sub', 'dir')]
      },
      lstat: async (targetPath) => {
        if (targetPath.endsWith('junction-sub')) {
          return makeStats('symlink')
        }
        if (targetPath.endsWith('locked.doc')) {
          return makeStats('file', 10)
        }
        return DEFAULT_WORKSPACE_FS_OPS.lstat(targetPath)
      },
      copyFile: async (src, dest) => {
        if (src.endsWith('locked.doc')) {
          throw makeErrno('EACCES', 'locked')
        }
        await DEFAULT_WORKSPACE_FS_OPS.copyFile(src, dest)
      },
    })
    expect(copyRes.skippedCount).toBe(1)
    expect(copyRes.skippedSamples).toEqual(['locked.doc'])
    expect(await readFile(join(cloned, 'work.txt'), 'utf8')).toBe('keep\n')
    await expect(lstat(join(cloned, 'junction-sub'))).rejects.toThrow()
  })
})
