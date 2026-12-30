import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { canonicalizePath, isPathWithin, pathExists } from '@/workspace/paths'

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
  })
})
