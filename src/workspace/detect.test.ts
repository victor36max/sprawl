import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detectWorkspace } from '@/workspace/detect'
import { runGit } from '@/workspace/git'
import { WorkspaceError } from '@/workspace/types'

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

describe('detectWorkspace', () => {
  it('detects a clean git repo, resolves top-level from subdirectories, and captures baseCommit', async () => {
    const repoDir = await makeTempDir('sprawl-detect-repo-')
    const nestedDir = join(repoDir, 'packages', 'core')
    await mkdir(nestedDir, { recursive: true })
    await writeFile(join(repoDir, 'index.ts'), 'export const x = 1\n', 'utf8')

    await runGit(['init', '-b', 'main'], { cwd: repoDir })
    await runGit(['add', '-A'], { cwd: repoDir })
    await runGit(['commit', '-m', 'init'], {
      cwd: repoDir,
      env: {
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    })
    const expectedHead = (await runGit(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()

    const detected = await detectWorkspace(nestedDir)
    expect(detected.mode).toBe('repo')
    if (detected.mode === 'repo') {
      expect(detected.rootPath).toBe(await realpath(repoDir))
      expect(detected.targetPath).toBe(await realpath(nestedDir))
      expect(detected.baseCommit).toBe(expectedHead)
      expect(detected.currentBranch).toBe('main')
      expect(detected.hasUncommittedChanges).toBe(false)
      expect(detected.dirtyFiles).toEqual([])
      expect(detected.warnings).toEqual([])
    }
  })

  it('warns on uncommitted user changes without mutating the working tree and supports detached HEAD', async () => {
    const repoDir = await makeTempDir('sprawl-detect-dirty-')
    await writeFile(join(repoDir, 'app.ts'), 'const a = 1\n', 'utf8')
    await runGit(['init', '-b', 'main'], { cwd: repoDir })
    await runGit(['add', '-A'], { cwd: repoDir })
    await runGit(['commit', '-m', 'init'], {
      cwd: repoDir,
      env: {
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    })
    await runGit(['checkout', '--detach', 'HEAD'], { cwd: repoDir })

    // Create 6 dirty files so warning preview truncation (+1 more) is exercised too.
    await writeFile(join(repoDir, 'app.ts'), 'const a = 2\n', 'utf8')
    for (let i = 1; i <= 5; i += 1) {
      await writeFile(join(repoDir, `note-${String(i)}.txt`), `draft ${String(i)}\n`, 'utf8')
    }

    const statusBefore = (await runGit(['status', '--porcelain'], { cwd: repoDir })).stdout
    const detected = await detectWorkspace(repoDir)
    const statusAfter = (await runGit(['status', '--porcelain'], { cwd: repoDir })).stdout

    expect(statusAfter).toBe(statusBefore)
    expect(detected.mode).toBe('repo')
    if (detected.mode === 'repo') {
      expect(detected.currentBranch).toBeNull()
      expect(detected.hasUncommittedChanges).toBe(true)
      expect(detected.dirtyFiles.length).toBe(6)
      expect(detected.warnings.length).toBe(1)
      expect(detected.warnings[0]).toContain('6 uncommitted change(s)')
      expect(detected.warnings[0]).toContain('(+1 more)')
      expect(detected.warnings[0]).toContain('will not be mutated')
    }
  })

  it('throws UNBORN_HEAD for an initialized git repository with zero commits', async () => {
    const repoDir = await makeTempDir('sprawl-detect-unborn-')
    await runGit(['init', '-b', 'main'], { cwd: repoDir })

    await expect(detectWorkspace(repoDir)).rejects.toMatchObject({
      name: 'WorkspaceError',
      code: 'UNBORN_HEAD',
    })
  })

  it('detects a plain directory outside git as non-repo mode', async () => {
    const plainDir = await makeTempDir('sprawl-detect-nonrepo-')
    await writeFile(join(plainDir, 'notes.md'), 'research notes\n', 'utf8')

    const detected = await detectWorkspace(plainDir)
    expect(detected).toEqual({
      mode: 'non-repo',
      targetPath: await realpath(plainDir),
      rootPath: await realpath(plainDir),
      baseCommit: null,
      currentBranch: null,
      hasUncommittedChanges: false,
      dirtyFiles: [],
      warnings: [],
    })
  })

  it('throws WORKSPACE_NOT_FOUND for missing paths or non-directory files', async () => {
    const dir = await makeTempDir('sprawl-detect-missing-')
    const filePath = join(dir, 'file.txt')
    await writeFile(filePath, 'hello\n', 'utf8')

    await expect(detectWorkspace(join(dir, 'does-not-exist'))).rejects.toMatchObject({
      code: 'WORKSPACE_NOT_FOUND',
    })
    await expect(detectWorkspace(filePath)).rejects.toBeInstanceOf(WorkspaceError)
  })

  it('honors AbortSignal cancellation during workspace detection', async () => {
    const dir = await makeTempDir('sprawl-detect-abort-')
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))

    await expect(detectWorkspace(dir, { signal: controller.signal })).rejects.toMatchObject({
      name: 'WorkspaceError',
      code: 'ABORTED',
    })
  })
})
