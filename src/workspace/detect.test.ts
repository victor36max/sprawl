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
    expect(detected.workspaceMode).toBe('worktree')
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

  it('throws UNBORN_HEAD with --workspace-mode shared hint for an initialized git repo with zero commits in auto or worktree mode', async () => {
    const repoDir = await makeTempDir('sprawl-detect-unborn-')
    await runGit(['init', '-b', 'main'], { cwd: repoDir })

    await expect(detectWorkspace(repoDir)).rejects.toMatchObject({
      name: 'WorkspaceError',
      code: 'UNBORN_HEAD',
      message: expect.stringContaining('--workspace-mode shared'),
    })

    await expect(detectWorkspace(repoDir, { workspaceMode: 'worktree' })).rejects.toMatchObject({
      name: 'WorkspaceError',
      code: 'UNBORN_HEAD',
      message: expect.stringContaining('--workspace-mode shared'),
    })
  })

  it('supports shared and sandbox modes on unborn-HEAD git repos, clean/dirty git repos, and plain directories', async () => {
    const unbornRepo = await makeTempDir('sprawl-detect-unborn-shared-')
    const nestedUnborn = join(unbornRepo, 'src')
    await mkdir(nestedUnborn, { recursive: true })
    await writeFile(join(unbornRepo, '.env'), 'SECRET=1\n', 'utf8')
    await runGit(['init', '-b', 'main'], { cwd: unbornRepo })

    const sharedUnborn = await detectWorkspace(nestedUnborn, { workspaceMode: 'shared' })
    expect(sharedUnborn).toEqual({
      mode: 'repo',
      workspaceMode: 'shared',
      targetPath: await realpath(nestedUnborn),
      rootPath: await realpath(unbornRepo),
      baseCommit: null,
      currentBranch: 'main',
      hasUncommittedChanges: true,
      dirtyFiles: ['.env'],
      warnings: [],
    })

    const sandboxUnborn = await detectWorkspace(nestedUnborn, { workspaceMode: 'sandbox' })
    expect(sandboxUnborn).toEqual({
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      targetPath: await realpath(nestedUnborn),
      rootPath: await realpath(nestedUnborn),
      baseCommit: null,
      currentBranch: null,
      hasUncommittedChanges: false,
      dirtyFiles: [],
      warnings: [],
    })

    // Committed git repo with explicit worktree, shared, and sandbox modes
    const committedRepo = await makeTempDir('sprawl-detect-modes-repo-')
    await writeFile(join(committedRepo, 'index.ts'), 'export const v = 1\n', 'utf8')
    await runGit(['init', '-b', 'main'], { cwd: committedRepo })
    await runGit(['add', '-A'], { cwd: committedRepo })
    await runGit(['commit', '-m', 'init'], {
      cwd: committedRepo,
      env: {
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    })
    const expectedHead = (await runGit(['rev-parse', 'HEAD'], { cwd: committedRepo })).stdout.trim()

    const explicitWorktree = await detectWorkspace(committedRepo, { workspaceMode: 'worktree' })
    expect(explicitWorktree.mode).toBe('repo')
    expect(explicitWorktree.workspaceMode).toBe('worktree')
    expect(explicitWorktree.baseCommit).toBe(expectedHead)

    const sharedCommitted = await detectWorkspace(committedRepo, { workspaceMode: 'shared' })
    expect(sharedCommitted.mode).toBe('repo')
    expect(sharedCommitted.workspaceMode).toBe('shared')
    expect(sharedCommitted.rootPath).toBe(await realpath(committedRepo))
    expect(sharedCommitted.baseCommit).toBe(expectedHead)

    const forcedSandbox = await detectWorkspace(committedRepo, { workspaceMode: 'sandbox' })
    expect(forcedSandbox.mode).toBe('non-repo')
    expect(forcedSandbox.workspaceMode).toBe('sandbox')
    expect(forcedSandbox.baseCommit).toBeNull()

    // Plain directory outside git: worktree fails cleanly; shared succeeds
    const plainDir = await makeTempDir('sprawl-detect-modes-plain-')
    await expect(detectWorkspace(plainDir, { workspaceMode: 'worktree' })).rejects.toMatchObject({
      name: 'WorkspaceError',
      code: 'MODE_MISMATCH',
      message: expect.stringContaining('--workspace-mode shared'),
    })

    const sharedPlain = await detectWorkspace(plainDir, { workspaceMode: 'shared' })
    expect(sharedPlain).toEqual({
      mode: 'non-repo',
      workspaceMode: 'shared',
      targetPath: await realpath(plainDir),
      rootPath: await realpath(plainDir),
      baseCommit: null,
      currentBranch: null,
      hasUncommittedChanges: false,
      dirtyFiles: [],
      warnings: [],
    })
  })

  it('detects a plain directory outside git as non-repo sandbox mode in auto mode', async () => {
    const plainDir = await makeTempDir('sprawl-detect-nonrepo-')
    await writeFile(join(plainDir, 'notes.md'), 'research notes\n', 'utf8')

    const detected = await detectWorkspace(plainDir)
    expect(detected).toEqual({
      mode: 'non-repo',
      workspaceMode: 'sandbox',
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

  it('ignores untracked .sprawl/config.json in both worktree and shared detection even when .sprawl is not gitignored', async () => {
    const repoDir = await makeTempDir('sprawl-detect-sprawl-config-')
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

    await mkdir(join(repoDir, '.sprawl'), { recursive: true })
    await writeFile(join(repoDir, '.sprawl', 'config.json'), '{"branchFactor":4}\n', 'utf8')

    const worktreeDetected = await detectWorkspace(repoDir, { workspaceMode: 'worktree' })
    expect(worktreeDetected.hasUncommittedChanges).toBe(false)
    expect(worktreeDetected.dirtyFiles).toEqual([])
    expect(worktreeDetected.warnings).toEqual([])

    const sharedDetected = await detectWorkspace(repoDir, { workspaceMode: 'shared' })
    expect(sharedDetected.hasUncommittedChanges).toBe(false)
    expect(sharedDetected.dirtyFiles).toEqual([])
    expect(sharedDetected.warnings).toEqual([])
  })

  it('honors custom env when git is absent from PATH even inside a git repository', async () => {
    const repoDir = await makeTempDir('sprawl-detect-env-nogit-')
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

    const autoDetected = await detectWorkspace(repoDir, {
      env: { PATH: '' },
      gitTimeoutMs: 1_500,
    })
    expect(autoDetected.mode).toBe('non-repo')
    expect(autoDetected.workspaceMode).toBe('sandbox')
    expect(autoDetected.warnings).toEqual([
      'git executable not found on PATH; running in non-repo sandbox mode.',
    ])

    await expect(
      detectWorkspace(repoDir, {
        workspaceMode: 'worktree',
        env: { PATH: '' },
        gitTimeoutMs: 1_500,
      }),
    ).rejects.toMatchObject({
      name: 'WorkspaceError',
      code: 'MODE_MISMATCH',
      message: expect.stringContaining('git was not found'),
    })
  })
})
