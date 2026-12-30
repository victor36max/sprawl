import { lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detectWorkspace } from '@/workspace/detect'
import { runGit } from '@/workspace/git'
import { createWorkspaceManager, SHARED_SYMLINK_NAME } from '@/workspace/manager'
import { WorkspaceError } from '@/workspace/types'

const tempDirs: string[] = []

const TEST_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'sprawl-test',
  GIT_AUTHOR_EMAIL: 'test@sprawl.local',
  GIT_COMMITTER_NAME: 'sprawl-test',
  GIT_COMMITTER_EMAIL: 'test@sprawl.local',
} as const

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createTempGitRepo(): Promise<{ repoDir: string; baseCommit: string }> {
  const repoDir = await makeTempDir('sprawl-mgr-repo-')
  await writeFile(join(repoDir, 'app.ts'), 'export const version = 1\n', 'utf8')
  await writeFile(join(repoDir, 'legacy.ts'), 'export const legacy = true\n', 'utf8')
  await writeFile(join(repoDir, '.gitignore'), '.sprawl/\n*.log\n', 'utf8')

  await runGit(['init', '-b', 'main'], { cwd: repoDir })
  await runGit(['add', '-A'], { cwd: repoDir })
  await runGit(['commit', '-m', 'initial commit'], { cwd: repoDir, env: TEST_GIT_IDENTITY })
  const head = await runGit(['rev-parse', 'HEAD'], { cwd: repoDir })
  return { repoDir, baseCommit: head.stdout.trim() }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('WorkspaceManager — repo mode stateful lifecycle', () => {
  it('isolates concurrent root edits, snapshots dirty parents to internal refs for children, and cleans up worktrees safely', async () => {
    const { repoDir, baseCommit } = await createTempGitRepo()

    // User has uncommitted local changes before run starts; sprawl must never mutate them.
    await writeFile(join(repoDir, 'user-wip.txt'), 'do not touch\n', 'utf8')
    await writeFile(join(repoDir, 'app.ts'), 'export const version = 999 // user local\n', 'utf8')

    const detection = await detectWorkspace(repoDir)
    expect(detection.mode).toBe('repo')
    expect(detection.hasUncommittedChanges).toBe(true)

    const runDir = join(repoDir, '.sprawl', 'runs', 'run-repo-01')
    const manager = createWorkspaceManager({
      runId: 'run-repo-01',
      detection,
      runDir,
    })

    await manager.init()
    expect(manager.warnings.length).toBe(1)

    // Step 1: Create two root workspaces and verify both start cleanly at baseCommit.
    const a1 = await manager.createRootWorkspace('a1')
    const a2 = await manager.createRootWorkspace('a2')

    expect(a1.baseCommit).toBe(baseCommit)
    expect(a2.baseCommit).toBe(baseCommit)
    expect(await readFile(join(a1.path, 'app.ts'), 'utf8')).toBe('export const version = 1\n')
    expect(await readFile(join(a2.path, 'app.ts'), 'utf8')).toBe('export const version = 1\n')

    // Concurrent parallel edits in root siblings must not cross-talk or touch user repo.
    await Promise.all([
      (async () => {
        // Parent a1 makes a real commit + staged edit + unstaged edit + deletion + untracked file.
        await writeFile(join(a1.path, 'committed.ts'), 'export const step = 1\n', 'utf8')
        await runGit(['add', 'committed.ts'], { cwd: a1.path })
        await runGit(['commit', '-m', 'a1 checkpoint'], { cwd: a1.path, env: TEST_GIT_IDENTITY })

        await writeFile(join(a1.path, 'staged.ts'), 'export const staged = true\n', 'utf8')
        await runGit(['add', 'staged.ts'], { cwd: a1.path })
        await writeFile(join(a1.path, 'app.ts'), 'export const version = 2 // a1 edit\n', 'utf8')
        await writeFile(join(a1.path, 'untracked.ts'), 'export const fresh = true\n', 'utf8')
        await unlink(join(a1.path, 'legacy.ts'))
      })(),
      (async () => {
        await writeFile(join(a2.path, 'app.ts'), 'export const version = 3 // a2 edit\n', 'utf8')
        await writeFile(join(a2.path, 'a2-only.ts'), 'export const a2 = true\n', 'utf8')
      })(),
    ])

    // Verify isolation between siblings and user repo.
    expect(await readFile(join(a1.path, 'app.ts'), 'utf8')).toContain('// a1 edit')
    expect(await readFile(join(a2.path, 'app.ts'), 'utf8')).toContain('// a2 edit')
    expect(await readFile(join(repoDir, 'app.ts'), 'utf8')).toContain('// user local')
    expect(await readFile(join(repoDir, 'user-wip.txt'), 'utf8')).toBe('do not touch\n')

    // Inspect diff on dirty parent a1 without mutating a1's index or creating refs.
    const a1StatusBefore = (await runGit(['status', '--porcelain'], { cwd: a1.path })).stdout
    const a1Diff = await manager.inspectAgentDiff('a1')
    expect(a1Diff.hasChanges).toBe(true)
    expect(a1Diff.changedFiles).toContain('app.ts')
    expect(a1Diff.changedFiles).toContain('committed.ts')
    expect(a1Diff.changedFiles).toContain('staged.ts')
    expect(a1Diff.changedFiles).toContain('untracked.ts')
    expect(a1Diff.changedFiles).toContain('legacy.ts')
    expect((await runGit(['status', '--porcelain'], { cwd: a1.path })).stdout).toBe(a1StatusBefore)

    // Step 2: Spawn 3 children from dirty parent a1; verify snapshot ref & inheritance.
    const children = await manager.createChildWorkspaces('a1', ['a1.1', 'a1.2', 'a1.3'])
    expect(children.length).toBe(3)
    const [c1, c2, c3] = children
    expect(c1?.parentSnapshotRef).toBe('refs/sprawl/run-repo-01/a1')
    expect(c2?.baseCommit).toBe(c1?.baseCommit)
    expect(c3?.baseCommit).toBe(c1?.baseCommit)

    // Internal ref must exist in repo and parent's own status/index must remain undisturbed.
    const refResolved = await runGit(['rev-parse', 'refs/sprawl/run-repo-01/a1'], { cwd: repoDir })
    expect(refResolved.stdout.trim()).toBe(c1?.baseCommit)
    expect((await runGit(['status', '--porcelain'], { cwd: a1.path })).stdout).toBe(a1StatusBefore)

    // Every child must inherit parent's committed, staged, unstaged, untracked, and deleted state!
    for (const child of children) {
      expect(await readFile(join(child.path, 'app.ts'), 'utf8')).toContain('// a1 edit')
      expect(await readFile(join(child.path, 'committed.ts'), 'utf8')).toBe(
        'export const step = 1\n',
      )
      expect(await readFile(join(child.path, 'staged.ts'), 'utf8')).toBe(
        'export const staged = true\n',
      )
      expect(await readFile(join(child.path, 'untracked.ts'), 'utf8')).toBe(
        'export const fresh = true\n',
      )
      await expect(lstat(join(child.path, 'legacy.ts'))).rejects.toThrow()
    }

    // Concurrent edits inside children stay completely isolated from each other and parent.
    await Promise.all([
      writeFile(join(c1!.path, 'app.ts'), 'export const version = 101\n', 'utf8'),
      writeFile(join(c2!.path, 'app.ts'), 'export const version = 102\n', 'utf8'),
      writeFile(join(c3!.path, 'app.ts'), 'export const version = 103\n', 'utf8'),
    ])
    expect(await readFile(join(c1!.path, 'app.ts'), 'utf8')).toBe('export const version = 101\n')
    expect(await readFile(join(c2!.path, 'app.ts'), 'utf8')).toBe('export const version = 102\n')
    expect(await readFile(join(c3!.path, 'app.ts'), 'utf8')).toBe('export const version = 103\n')
    expect(await readFile(join(a1.path, 'app.ts'), 'utf8')).toContain('// a1 edit')

    // Step 3: Remove a single pruned branch idempotently.
    expect(await manager.removeAgentWorkspace('a1.1')).toBe(true)
    expect(await manager.removeAgentWorkspace('a1.1')).toBe(false)
    await expect(lstat(c1!.path)).rejects.toThrow()

    // Step 4: Simulate crash & resume with a fresh manager instance.
    const resumedManager = createWorkspaceManager({
      runId: 'run-repo-01',
      detection,
      runDir,
    })
    const reconnectedWinner = await resumedManager.reconnectAgentWorkspace('a1.2')
    expect(reconnectedWinner.path).toBe(c2!.path)
    expect(resumedManager.getAgentWorkspace('a1.2')?.path).toBe(c2!.path)
    expect(resumedManager.listAgentWorkspaces().length).toBe(1)

    // Step 5: Cleanup all remaining worktrees except winner 'a1.2' and delete internal refs.
    const cleanup = await resumedManager.cleanupRunWorkspaces({
      preserveAgentIds: ['a1.2'],
      removeInternalRefs: true,
    })
    expect(cleanup.preservedAgentIds).toEqual(['a1.2'])
    expect(cleanup.removedAgentIds.toSorted()).toEqual(['a1', 'a1.3', 'a2'])
    expect(cleanup.removedRefs).toEqual(['refs/sprawl/run-repo-01/a1'])

    // Verify git worktree list only has main repo + preserved winner a1.2.
    const worktreeList = (await runGit(['worktree', 'list', '--porcelain'], { cwd: repoDir }))
      .stdout
    expect(worktreeList).toContain('a1.2')
    expect(worktreeList).not.toContain('a1.1')
    expect(worktreeList).not.toContain('a1.3')
    expect(worktreeList).not.toContain('/a2')

    // Final full cleanup removes winner too and leaves zero dangling worktrees.
    const finalCleanup = await resumedManager.cleanupRunWorkspaces()
    expect(finalCleanup.removedAgentIds).toEqual(['a1.2'])
    const finalList = (await runGit(['worktree', 'list', '--porcelain'], { cwd: repoDir })).stdout
    expect(finalList).not.toContain('worktrees')

    // User working tree remained untouched throughout the entire lifecycle.
    expect(await readFile(join(repoDir, 'app.ts'), 'utf8')).toContain('// user local')
    expect(await readFile(join(repoDir, 'user-wip.txt'), 'utf8')).toBe('do not touch\n')
  })

  it('validates error paths in repo mode (duplicate children, missing parent, existing workspace)', async () => {
    const { repoDir } = await createTempGitRepo()
    const detection = await detectWorkspace(repoDir)
    const manager = createWorkspaceManager({
      runId: 'run-repo-err',
      detection,
      runDir: join(repoDir, '.sprawl', 'runs', 'run-repo-err'),
    })

    await manager.createRootWorkspace('root1')
    await expect(manager.createRootWorkspace('root1')).rejects.toMatchObject({
      code: 'FILE_EXISTS',
    })
    await expect(manager.createChildWorkspaces('root1', ['dup', 'dup'])).rejects.toMatchObject({
      code: 'INVALID_ID',
    })
    await expect(manager.createChildWorkspaces('root1', [])).resolves.toEqual([])
    await expect(manager.createChildWorkspace('missing-parent', 'c1')).rejects.toMatchObject({
      code: 'WORKSPACE_NOT_FOUND',
    })
    await expect(manager.snapshotParent('missing-parent')).rejects.toMatchObject({
      code: 'WORKSPACE_NOT_FOUND',
    })
    await expect(manager.inspectAgentDiff('missing-agent')).rejects.toMatchObject({
      code: 'WORKSPACE_NOT_FOUND',
    })
    await expect(manager.reconnectAgentWorkspace('missing-agent')).rejects.toMatchObject({
      code: 'WORKSPACE_NOT_FOUND',
    })

    await manager.createChildWorkspace('root1', 'c1')
    await expect(manager.createChildWorkspaces('root1', ['c1'])).rejects.toMatchObject({
      code: 'FILE_EXISTS',
    })

    await manager.cleanupRunWorkspaces({ removeInternalRefs: true })
  })
})

describe('WorkspaceManager — non-repo mode stateful lifecycle', () => {
  it('creates isolated sandboxes with seeded inputs, shared directory exchange, child inheritance, and cleanup', async () => {
    const projectDir = await makeTempDir('sprawl-mgr-nonrepo-')
    await writeFile(join(projectDir, 'brief.md'), '# Research Brief\n', 'utf8')
    await mkdir(join(projectDir, 'data'), { recursive: true })
    await writeFile(join(projectDir, 'data', 'sample.csv'), 'a,b\n1,2\n', 'utf8')
    // Excluded directories/symlinks should never be copied into sandboxes.
    await mkdir(join(projectDir, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(projectDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')
    await mkdir(join(projectDir, 'sprawl-output-old'), { recursive: true })
    await writeFile(join(projectDir, 'sprawl-output-old', 'old.md'), 'old\n')
    await symlink(join(projectDir, 'brief.md'), join(projectDir, 'brief-link.md'))

    const detection = await detectWorkspace(projectDir)
    expect(detection.mode).toBe('non-repo')

    const runDir = join(projectDir, '.sprawl', 'runs', 'run-nonrepo-01')
    const manager = createWorkspaceManager({
      runId: 'run-nonrepo-01',
      detection,
      runDir,
    })

    const r1 = await manager.createRootWorkspace('r1')
    const r2 = await manager.createRootWorkspace('r2')

    // Seeded files copied, excluded dirs skipped, symlink to shared exists.
    expect(await readFile(join(r1.path, 'brief.md'), 'utf8')).toBe('# Research Brief\n')
    expect(await readFile(join(r1.path, 'data', 'sample.csv'), 'utf8')).toBe('a,b\n1,2\n')
    await expect(lstat(join(r1.path, 'node_modules'))).rejects.toThrow()
    await expect(lstat(join(r1.path, 'sprawl-output-old'))).rejects.toThrow()
    await expect(lstat(join(r1.path, 'brief-link.md'))).rejects.toThrow()

    const sharedLinkStat = await lstat(join(r1.path, SHARED_SYMLINK_NAME))
    expect(sharedLinkStat.isSymbolicLink()).toBe(true)

    // Mutate r1 sandbox & write to shared/r1; verify r2 and original user dir are unaffected.
    await writeFile(join(r1.path, 'brief.md'), '# Modified by r1\n', 'utf8')
    await writeFile(join(r1.path, 'draft.md'), 'parent draft\n', 'utf8')
    await writeFile(join(r1.agentSharedDir, 'finding.json'), '{"ok":true}\n', 'utf8')

    expect(await readFile(join(projectDir, 'brief.md'), 'utf8')).toBe('# Research Brief\n')
    expect(await readFile(join(r2.path, 'brief.md'), 'utf8')).toBe('# Research Brief\n')
    // r2 can read r1's shared artifact via its .sprawl-shared symlink!
    expect(await readFile(join(r2.path, SHARED_SYMLINK_NAME, 'r1', 'finding.json'), 'utf8')).toBe(
      '{"ok":true}\n',
    )

    // Spawn children from r1; children inherit r1's sandbox files independently.
    const children = await manager.createChildWorkspaces('r1', ['r1.1', 'r1.2'])
    expect(await readFile(join(children[0]!.path, 'draft.md'), 'utf8')).toBe('parent draft\n')
    await writeFile(join(children[0]!.path, 'draft.md'), 'child 1 edit\n', 'utf8')
    expect(await readFile(join(children[1]!.path, 'draft.md'), 'utf8')).toBe('parent draft\n')
    expect(await readFile(join(r1.path, 'draft.md'), 'utf8')).toBe('parent draft\n')

    // Repo-only methods reject cleanly with MODE_MISMATCH.
    await expect(manager.snapshotParent('r1')).rejects.toMatchObject({ code: 'MODE_MISMATCH' })
    await expect(manager.inspectAgentDiff('r1')).rejects.toMatchObject({ code: 'MODE_MISMATCH' })

    // Reconnect and cleanup preserving winner r1.1.
    const resumed = createWorkspaceManager({ runId: 'run-nonrepo-01', detection, runDir })
    await resumed.reconnectAgentWorkspace('r1.1')
    const cleanup = await resumed.cleanupRunWorkspaces({ preserveAgentIds: ['r1.1'] })
    expect(cleanup.preservedAgentIds).toEqual(['r1.1'])
    expect(cleanup.removedAgentIds.toSorted()).toEqual(['r1', 'r1.2', 'r2'])
    expect(await resumed.removeAgentWorkspace('r1.2')).toBe(false)
    expect(await resumed.removeAgentWorkspace('r1.1')).toBe(true)
    expect(await resumed.removeAgentWorkspace('r1.1')).toBe(false)
  })

  it('skips seeding and records warnings when input size or file count limits are exceeded', async () => {
    const projectDir = await makeTempDir('sprawl-mgr-seed-limit-')
    await writeFile(join(projectDir, 'large.bin'), 'x'.repeat(256), 'utf8')
    await writeFile(join(projectDir, 'two.txt'), 'hello', 'utf8')

    const detection = await detectWorkspace(projectDir)
    const sizeLimited = createWorkspaceManager({
      runId: 'run-size-limit',
      detection,
      runDir: join(projectDir, '.sprawl', 'runs', 'run-size-limit'),
      maxSeedBytes: 64,
    })

    const w1 = await sizeLimited.createRootWorkspace('w1')
    await expect(lstat(join(w1.path, 'large.bin'))).rejects.toThrow()
    expect(sizeLimited.warnings.some((w) => w.includes('maxSeedBytes'))).toBe(true)

    const countLimited = createWorkspaceManager({
      runId: 'run-count-limit',
      detection,
      runDir: join(projectDir, '.sprawl', 'runs', 'run-count-limit'),
      maxSeedFiles: 1,
    })

    const w2 = await countLimited.createRootWorkspace('w2')
    await expect(lstat(join(w2.path, 'two.txt'))).rejects.toThrow()
    expect(countLimited.warnings.some((w) => w.includes('maxSeedFiles'))).toBe(true)
    expect(countLimited.warnings.length).toBeGreaterThan(0)
    await expect(countLimited.createRootWorkspace('bad/id')).rejects.toBeInstanceOf(WorkspaceError)
  })
})
