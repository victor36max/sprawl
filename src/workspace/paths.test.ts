import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  areSamePath,
  canonicalizePath,
  isPathWithin,
  normalizePathKey,
  normalizeRelativeBranchPath,
  pathExists,
  stripWindowsExtendedPrefix,
  truncateUtf8Bytes,
} from '@/workspace/paths'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('workspace path helpers', () => {
  it('checks path containment accurately including filenames starting with double dots', () => {
    const root = '/workspace/root'
    expect(isPathWithin(root, '/workspace/root')).toBe(true)
    expect(isPathWithin(root, '/workspace/root/file.txt')).toBe(true)
    expect(isPathWithin(root, '/workspace/root/..notes.md')).toBe(true)
    expect(isPathWithin(root, '/workspace/root/...nested/file.txt')).toBe(true)
    expect(isPathWithin(root, '/workspace/root/sub/..hidden')).toBe(true)

    expect(isPathWithin(root, '/workspace')).toBe(false)
    expect(isPathWithin(root, '/workspace/root-sibling/file.txt')).toBe(false)
    expect(isPathWithin(root, '/workspace/root/../other')).toBe(false)
    expect(isPathWithin(root, '/other/path')).toBe(false)
  })

  it('detects existing paths including symlinks and missing paths', async () => {
    const dir = await makeTempDir('sprawl-paths-exists-')
    const file = join(dir, 'present.txt')
    const link = join(dir, 'broken-link')
    await writeFile(file, 'ok', 'utf8')
    await symlink(join(dir, 'does-not-exist'), link)

    expect(await pathExists(file)).toBe(true)
    expect(await pathExists(link)).toBe(true)
    expect(await pathExists(join(dir, 'missing.txt'))).toBe(false)
  })

  it('canonicalizes symlinked paths for both existing and non-existing leaf paths', async () => {
    const base = await makeTempDir('sprawl-paths-canon-')
    const realTarget = join(base, 'real-dir')
    const aliasLink = join(base, 'alias-dir')
    await mkdir(realTarget, { recursive: true })
    await writeFile(join(realTarget, 'file.txt'), 'hello', 'utf8')
    await symlink(realTarget, aliasLink, 'dir')

    const canonicalTarget = await realpath(realTarget)
    expect(await canonicalizePath(join(aliasLink, 'file.txt'))).toBe(
      join(canonicalTarget, 'file.txt'),
    )
    expect(await canonicalizePath(join(aliasLink, 'nested', 'missing.txt'))).toBe(
      join(canonicalTarget, 'nested', 'missing.txt'),
    )

    // Gracefully falls back to resolved path when realpath fails on Windows virtual/UNC mounts.
    const fallback = await canonicalizePath(join(base, 'virtual'), async () => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    })
    expect(fallback).toBe(resolve(join(base, 'virtual')))
  })

  it('handles Windows drive-letter casing, mixed slashes, UNC paths, and extended-length prefixes', () => {
    expect(stripWindowsExtendedPrefix('\\\\?\\C:\\Users\\Alice')).toBe('C:\\Users\\Alice')
    expect(stripWindowsExtendedPrefix('\\\\?\\UNC\\server\\share\\proj')).toBe(
      '\\\\server\\share\\proj',
    )
    expect(stripWindowsExtendedPrefix('/plain/posix/path')).toBe('/plain/posix/path')

    expect(isPathWithin('c:\\Users\\Alice', 'C:\\Users\\alice\\.sprawl\\runs\\r1', 'win32')).toBe(
      true,
    )
    expect(isPathWithin('C:/Users/Alice', 'c:\\users\\alice\\sub\\file.txt', 'win32')).toBe(true)
    expect(
      isPathWithin('\\\\?\\C:\\Users\\Alice', 'C:\\Users\\Alice\\sub\\file.txt', 'win32'),
    ).toBe(true)
    expect(isPathWithin('\\\\server\\share\\root', '\\\\SERVER\\SHARE\\root\\sub', 'win32')).toBe(
      true,
    )
    expect(isPathWithin('C:\\Users\\Alice', 'D:\\Users\\Alice\\file.txt', 'win32')).toBe(false)
    expect(isPathWithin('C:\\Users\\Alice', 'C:\\Users\\Alice-other\\file.txt', 'win32')).toBe(
      false,
    )
    expect(isPathWithin('C:\\Users\\Alice', 'C:\\Users\\Alice\\..\\Bob', 'win32')).toBe(false)
    expect(isPathWithin('\\\\server\\share\\root', '\\\\other\\share\\root\\sub', 'win32')).toBe(
      false,
    )

    expect(areSamePath('c:\\Users\\Alice\\', 'C:\\users\\alice', 'win32')).toBe(true)
    expect(areSamePath('\\\\?\\C:\\Users\\Alice', 'c:/users/alice', 'win32')).toBe(true)
    expect(areSamePath('/Users/Alice', '/users/alice', 'linux')).toBe(false)
    expect(normalizePathKey('C:/Users/Alice', 'win32')).toBe('c:\\users\\alice')
  })

  it('normalizes safe relative branch paths, rejects traversal/internal paths, and truncates UTF-8 on codepoint boundaries', () => {
    expect(normalizeRelativeBranchPath('./src\\app.ts')).toBe('src/app.ts')
    expect(normalizeRelativeBranchPath('src/nested/')).toBe('src/nested')
    expect(() => normalizeRelativeBranchPath('')).toThrow(/empty/i)
    expect(() => normalizeRelativeBranchPath('../escape.ts')).toThrow(/traversal/i)
    expect(() => normalizeRelativeBranchPath('/etc/passwd')).toThrow(/relative/i)
    expect(() => normalizeRelativeBranchPath('C:\\Windows\\win.ini')).toThrow(/relative/i)
    expect(() => normalizeRelativeBranchPath(':(top)src/a.ts')).toThrow(/pathspec/i)
    expect(() => normalizeRelativeBranchPath('.git/config')).toThrow(/internal/i)
    expect(() => normalizeRelativeBranchPath('.sprawl/state.db')).toThrow(/internal/i)
    expect(() => normalizeRelativeBranchPath('.sprawl-shared/a1')).toThrow(/internal/i)

    // Multi-byte UTF-8 truncation never splits a character (🚀 is 4 bytes, é is 2 bytes)
    expect(truncateUtf8Bytes('hello', 10)).toEqual({
      text: 'hello',
      truncated: false,
      totalBytes: 5,
    })
    const cutEmoji = truncateUtf8Bytes('a🚀b', 3)
    expect(cutEmoji.truncated).toBe(true)
    expect(cutEmoji.text).toBe('a')
    expect(Buffer.byteLength(cutEmoji.text, 'utf8')).toBeLessThanOrEqual(3)
    expect(truncateUtf8Bytes('café', 0)).toEqual({
      text: '',
      truncated: true,
      totalBytes: 5,
    })
  })
})
