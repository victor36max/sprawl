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

function makeErrnoError(code: string, msg: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(msg)
  err.code = code
  return err
}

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

  it('serializes concurrent repo worktree mutations without lock contention or duplicate ID races', async () => {
    const { repoDir } = await createTempGitRepo()
    const detection = await detectWorkspace(repoDir)
    const manager = createWorkspaceManager({
      runId: 'run-repo-concurrent',
      detection,
      runDir: join(repoDir, '.sprawl', 'runs', 'run-repo-concurrent'),
    })

    // 1. Parallel root workspace creations against the same git worktree metadata.
    const roots = await Promise.all([
      manager.createRootWorkspace('a1'),
      manager.createRootWorkspace('a2'),
      manager.createRootWorkspace('a3'),
      manager.createRootWorkspace('a4'),
    ])
    expect(roots.map((r) => r.agentId)).toEqual(['a1', 'a2', 'a3', 'a4'])

    // 2. Concurrent duplicate creation race: exactly one succeeds, one rejects with FILE_EXISTS.
    const duplicateRace = await Promise.allSettled([
      manager.createRootWorkspace('dup-race'),
      manager.createRootWorkspace('dup-race'),
    ])
    const fulfilled = duplicateRace.filter((r) => r.status === 'fulfilled')
    const rejected = duplicateRace.filter((r) => r.status === 'rejected')
    expect(fulfilled.length).toBe(1)
    expect(rejected.length).toBe(1)
    expect(rejected[0]?.reason).toMatchObject({ code: 'FILE_EXISTS' })

    // Mutate parents before parallel child spawning + sibling removal + new root creation.
    await writeFile(join(roots[0].path, 'app.ts'), 'export const version = 10\n', 'utf8')
    await writeFile(join(roots[1].path, 'app.ts'), 'export const version = 20\n', 'utf8')

    const [a1Children, a2Children, removedA3, a5] = await Promise.all([
      manager.createChildWorkspaces('a1', ['a1.1', 'a1.2']),
      manager.createChildWorkspaces('a2', ['a2.1', 'a2.2']),
      manager.removeAgentWorkspace('a3'),
      manager.createRootWorkspace('a5'),
    ])

    expect(a1Children.length).toBe(2)
    expect(a2Children.length).toBe(2)
    expect(removedA3).toBe(true)
    expect(a5.agentId).toBe('a5')
    expect(await readFile(join(a1Children[0]!.path, 'app.ts'), 'utf8')).toBe(
      'export const version = 10\n',
    )
    expect(await readFile(join(a2Children[1]!.path, 'app.ts'), 'utf8')).toBe(
      'export const version = 20\n',
    )
    await expect(lstat(roots[2].path)).rejects.toThrow()

    await manager.cleanupRunWorkspaces({ removeInternalRefs: true })
  })

  it('rolls back partially created child worktrees on mid-batch failure', async () => {
    const { repoDir } = await createTempGitRepo()
    const detection = await detectWorkspace(repoDir)
    const manager = createWorkspaceManager({
      runId: 'run-repo-rollback',
      detection,
      runDir: join(repoDir, '.sprawl', 'runs', 'run-repo-rollback'),
    })

    await manager.createRootWorkspace('root1')
    // Inject a file collision at shared/c2 so c1 succeeds and c2 fails mid-batch.
    await writeFile(join(manager.directories.sharedDir, 'c2'), 'blocking file\n', 'utf8')

    await expect(manager.createChildWorkspaces('root1', ['c1', 'c2'])).rejects.toThrow()

    // c1 must be fully rolled back from disk, git worktree list, and manager registry.
    expect(manager.getAgentWorkspace('c1')).toBeUndefined()
    expect(manager.getAgentWorkspace('c2')).toBeUndefined()
    await expect(lstat(manager.getExpectedWorkspacePath('c1'))).rejects.toThrow()
    await expect(lstat(manager.getExpectedWorkspacePath('c2'))).rejects.toThrow()

    const worktreeList = (await runGit(['worktree', 'list', '--porcelain'], { cwd: repoDir }))
      .stdout
    expect(worktreeList).not.toContain('/c1')
    expect(worktreeList).not.toContain('/c2')

    await manager.cleanupRunWorkspaces({ removeInternalRefs: true })
  })

  it('handles stray non-ID directories in cleanupRunWorkspaces without aborting valid worktree and ref cleanup', async () => {
    const { repoDir } = await createTempGitRepo()
    const detection = await detectWorkspace(repoDir)
    const manager = createWorkspaceManager({
      runId: 'run-repo-stray',
      detection,
      runDir: join(repoDir, '.sprawl', 'runs', 'run-repo-stray'),
    })

    await manager.createRootWorkspace('a1')
    await manager.createRootWorkspace('keep')
    await manager.createChildWorkspace('a1', 'a1.1')

    // Create stray non-ID subdirectories inside worktreesDir (e.g. .tmp, bad..dir).
    const dotTmpDir = join(manager.directories.worktreesDir, '.tmp')
    const badDotsDir = join(manager.directories.worktreesDir, 'bad..dir')
    await mkdir(dotTmpDir, { recursive: true })
    await mkdir(badDotsDir, { recursive: true })
    await writeFile(join(dotTmpDir, 'leftover.txt'), 'stray\n', 'utf8')

    const cleanup = await manager.cleanupRunWorkspaces({
      preserveAgentIds: ['keep'],
      removeInternalRefs: true,
    })

    expect(cleanup.preservedAgentIds).toEqual(['keep'])
    expect(cleanup.removedAgentIds.toSorted()).toEqual(['a1', 'a1.1'])
    expect(cleanup.removedRefs).toEqual(['refs/sprawl/run-repo-stray/a1'])
    await expect(lstat(dotTmpDir)).rejects.toThrow()
    await expect(lstat(badDotsDir)).rejects.toThrow()

    const remainingRefs = (
      await runGit(['for-each-ref', 'refs/sprawl/run-repo-stray'], { cwd: repoDir })
    ).stdout.trim()
    expect(remainingRefs).toBe('')

    await manager.cleanupRunWorkspaces()
  })

  it('threads AbortSignal through WorkspaceManager options and methods and handles color.diff=always in inspectAgentDiff', async () => {
    const { repoDir } = await createTempGitRepo()
    await runGit(['config', 'color.diff', 'always'], { cwd: repoDir })
    await runGit(['config', 'color.ui', 'always'], { cwd: repoDir })

    const detection = await detectWorkspace(repoDir)
    const runDir = join(repoDir, '.sprawl', 'runs', 'run-repo-signal')

    const runController = new AbortController()
    const manager = createWorkspaceManager({
      runId: 'run-repo-signal',
      detection,
      runDir,
      signal: runController.signal,
    })

    const a1 = await manager.createRootWorkspace('a1')
    await writeFile(join(a1.path, 'app.ts'), 'export const version = 42\n', 'utf8')

    // inspectAgentDiff parses numstat cleanly even under color.diff=always / color.ui=always.
    const stats = await manager.inspectAgentDiff('a1')
    expect(stats.filesChanged).toBe(1)
    expect(stats.changedFiles).toEqual(['app.ts'])

    // Per-call AbortSignal cancels an individual operation without aborting the manager.
    const callController = new AbortController()
    callController.abort(new Error('per-call cancel'))
    await expect(
      manager.inspectAgentDiff('a1', { signal: callController.signal }),
    ).rejects.toMatchObject({
      name: 'WorkspaceError',
      code: 'ABORTED',
    })
    await expect(
      manager.cleanupRunWorkspaces({ signal: callController.signal }),
    ).rejects.toMatchObject({
      name: 'WorkspaceError',
      code: 'ABORTED',
    })

    // Aborting the manager's run-level signal rejects subsequent operations cleanly.
    runController.abort(new Error('Ctrl-C'))
    await expect(manager.createRootWorkspace('a2')).rejects.toMatchObject({ code: 'ABORTED' })
    await expect(manager.snapshotParent('a1')).rejects.toMatchObject({ code: 'ABORTED' })
    await expect(manager.createChildWorkspaces('a1', ['a1.1'])).rejects.toMatchObject({
      code: 'ABORTED',
    })
    await expect(manager.reconnectAgentWorkspace('a1')).rejects.toMatchObject({ code: 'ABORTED' })
    await expect(manager.removeAgentWorkspace('a1')).rejects.toMatchObject({ code: 'ABORTED' })

    // A fresh manager without an aborted signal cleans up the worktree cleanly.
    const cleanupManager = createWorkspaceManager({
      runId: 'run-repo-signal',
      detection,
      runDir,
    })
    await cleanupManager.cleanupRunWorkspaces({ removeInternalRefs: true })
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

  it('supports preferHomeForNonRepo, mid-batch child rollback, and stray dir cleanup in non-repo mode', async () => {
    const projectDir = await makeTempDir('sprawl-mgr-nonrepo-extras-')
    const fakeHomeDir = await makeTempDir('sprawl-fake-home-')
    await writeFile(join(projectDir, 'notes.md'), 'initial\n', 'utf8')

    const detection = await detectWorkspace(projectDir)
    const manager = createWorkspaceManager({
      runId: 'run-home-01',
      detection,
      preferHomeForNonRepo: true,
      homeDir: fakeHomeDir,
    })

    expect(manager.directories.runDir).toBe(join(fakeHomeDir, '.sprawl', 'runs', 'run-home-01'))

    await manager.createRootWorkspace('r1')
    // Inject a file collision at shared/c2 so c1 succeeds and c2 fails mid-batch.
    await writeFile(join(manager.directories.sharedDir, 'c2'), 'blocking file\n', 'utf8')

    await expect(manager.createChildWorkspaces('r1', ['c1', 'c2'])).rejects.toThrow()
    expect(manager.getAgentWorkspace('c1')).toBeUndefined()
    expect(manager.getAgentWorkspace('c2')).toBeUndefined()
    await expect(lstat(manager.getExpectedWorkspacePath('c1'))).rejects.toThrow()
    await expect(lstat(manager.getExpectedWorkspacePath('c2'))).rejects.toThrow()

    // Stray non-ID directory inside sandboxesDir must not abort cleanup.
    const strayDir = join(manager.directories.sandboxesDir, '.tmp')
    await mkdir(strayDir, { recursive: true })
    const cleanup = await manager.cleanupRunWorkspaces()
    expect(cleanup.removedAgentIds).toEqual(['r1'])
    await expect(lstat(strayDir)).rejects.toThrow()
  })

  it('provisions shared workspaces in-place without worktrees, preserves dirty/untracked files, and never deletes repo on cleanup', async () => {
    const { repoDir, baseCommit } = await createTempGitRepo()
    // Seed untracked deps, build cache, .env, and dirty WIP
    await mkdir(join(repoDir, 'node_modules', 'dep-a'), { recursive: true })
    await writeFile(join(repoDir, 'node_modules', 'dep-a', 'index.js'), 'module.exports = 42\n')
    await writeFile(join(repoDir, '.env'), 'API_KEY=keep-me\n', 'utf8')
    await writeFile(
      join(repoDir, 'app.ts'),
      'export const version = 99 // uncommitted WIP\n',
      'utf8',
    )

    const detection = await detectWorkspace(repoDir, { workspaceMode: 'shared' })
    expect(detection.mode).toBe('repo')
    expect(detection.workspaceMode).toBe('shared')
    expect(detection.baseCommit).toBe(baseCommit)

    const manager = createWorkspaceManager({
      runId: 'run-shared-01',
      detection,
      runDir: join(repoDir, '.sprawl', 'runs', 'run-shared-01'),
    })
    expect(manager.workspaceMode).toBe('shared')

    await manager.init()
    // Shared mode creates neither worktrees/ nor sandboxes/
    await expect(lstat(manager.directories.worktreesDir)).rejects.toThrow()
    await expect(lstat(manager.directories.sandboxesDir)).rejects.toThrow()
    await expect(lstat(manager.directories.sharedDir)).resolves.toBeDefined()

    const a1 = await manager.createRootWorkspace('a1')
    const a2 = await manager.createRootWorkspace('a2')

    expect(a1.workspaceMode).toBe('shared')
    expect(a1.path).toBe(detection.rootPath)
    expect(a2.path).toBe(detection.rootPath)
    expect(a1.parentSnapshotRef).toBeNull()
    expect(a1.env['SPRAWL_WORKSPACE_PATH']).toBe(detection.rootPath)
    expect(a1.env['SPRAWL_SHARED_DIR']).toBe(manager.directories.sharedDir)
    expect(a1.env['SPRAWL_AGENT_SHARED_DIR']).toBe(join(manager.directories.sharedDir, 'a1'))
    expect(a2.env['SPRAWL_AGENT_SHARED_DIR']).toBe(join(manager.directories.sharedDir, 'a2'))
    await expect(lstat(a1.agentSharedDir)).resolves.toBeDefined()
    await expect(lstat(a2.agentSharedDir)).resolves.toBeDefined()
    // Never pollute user's repo root with .sprawl-shared symlink
    await expect(lstat(join(repoDir, SHARED_SYMLINK_NAME))).rejects.toThrow()

    // Duplicate registration rejects cleanly
    await expect(manager.createRootWorkspace('a1')).rejects.toMatchObject({ code: 'FILE_EXISTS' })

    // Child spawning in shared mode skips snapshots/worktrees and creates per-child shared dirs
    const children = await manager.createChildWorkspaces('a1', ['a1.1', 'a1.2'])
    expect(children).toHaveLength(2)
    expect(children[0]?.path).toBe(detection.rootPath)
    expect(children[1]?.path).toBe(detection.rootPath)
    expect(children[0]?.parentSnapshotRef).toBeNull()
    await expect(lstat(join(manager.directories.sharedDir, 'a1.1'))).resolves.toBeDefined()
    await expect(lstat(join(manager.directories.sharedDir, 'a1.2'))).resolves.toBeDefined()

    // Zero extra git worktrees and zero refs/sprawl/* refs created
    const worktrees = await runGit(['worktree', 'list', '--porcelain'], { cwd: repoDir })
    const worktreeLines = worktrees.stdout
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
    expect(worktreeLines).toHaveLength(1)

    const sprawlRefs = await runGit(['for-each-ref', 'refs/sprawl/'], { cwd: repoDir })
    expect(sprawlRefs.stdout.trim()).toBe('')

    // Worktree-only operations reject cleanly with MODE_MISMATCH
    await expect(manager.snapshotParent('a1')).rejects.toMatchObject({ code: 'MODE_MISMATCH' })
    await expect(manager.inspectAgentDiff('a1')).rejects.toMatchObject({ code: 'MODE_MISMATCH' })

    // Write research note into agent shared dir & reconnect in a fresh manager (resume)
    await writeFile(join(a1.agentSharedDir, 'notes.md'), 'shared note\n', 'utf8')
    const resumed = createWorkspaceManager({
      runId: 'run-shared-01',
      detection,
      runDir: join(repoDir, '.sprawl', 'runs', 'run-shared-01'),
    })
    const reconnected = await resumed.reconnectAgentWorkspace('a1')
    expect(reconnected.path).toBe(detection.rootPath)
    expect(reconnected.workspaceMode).toBe('shared')
    expect(await readFile(join(reconnected.agentSharedDir, 'notes.md'), 'utf8')).toBe(
      'shared note\n',
    )

    // Remove and full cleanup must NEVER delete or reset user's shared repo directory or files
    expect(await manager.removeAgentWorkspace('a2')).toBe(true)
    expect(await manager.removeAgentWorkspace('a2')).toBe(false)
    const cleanup = await manager.cleanupRunWorkspaces({
      preserveAgentIds: ['a1.1'],
      removeInternalRefs: true,
    })
    expect(cleanup.preservedAgentIds).toEqual(['a1.1'])
    expect(cleanup.removedAgentIds).toEqual(['a1', 'a1.2'])
    expect(cleanup.removedRefs).toEqual([])

    // Verify 100% of user files, untracked deps, .env, and WIP are untouched
    expect(await readFile(join(repoDir, 'app.ts'), 'utf8')).toBe(
      'export const version = 99 // uncommitted WIP\n',
    )
    expect(await readFile(join(repoDir, '.env'), 'utf8')).toBe('API_KEY=keep-me\n')
    expect(await readFile(join(repoDir, 'node_modules', 'dep-a', 'index.js'), 'utf8')).toBe(
      'module.exports = 42\n',
    )
    expect(await readFile(join(a1.agentSharedDir, 'notes.md'), 'utf8')).toBe('shared note\n')
  })

  it('supports shared mode on unborn-HEAD repos and forced sandbox mode inside git repos', async () => {
    const unbornRepo = await makeTempDir('sprawl-mgr-unborn-shared-')
    await writeFile(join(unbornRepo, 'draft.txt'), 'unborn draft\n', 'utf8')
    await runGit(['init', '-b', 'main'], { cwd: unbornRepo })

    const sharedDetection = await detectWorkspace(unbornRepo, { workspaceMode: 'shared' })
    const sharedMgr = createWorkspaceManager({
      runId: 'run-unborn-shared',
      detection: sharedDetection,
      runDir: join(unbornRepo, '.sprawl', 'runs', 'run-unborn-shared'),
    })
    const ws = await sharedMgr.createRootWorkspace('a1')
    expect(ws.path).toBe(sharedDetection.rootPath)
    expect(ws.baseCommit).toBeNull()
    await sharedMgr.cleanupRunWorkspaces()
    expect(await readFile(join(unbornRepo, 'draft.txt'), 'utf8')).toBe('unborn draft\n')

    // Forced sandbox mode inside a git repo isolates sandboxes without copying .git
    const { repoDir } = await createTempGitRepo()
    const sandboxDetection = await detectWorkspace(repoDir, { workspaceMode: 'sandbox' })
    expect(sandboxDetection.mode).toBe('non-repo')
    expect(sandboxDetection.workspaceMode).toBe('sandbox')
    const sandboxMgr = createWorkspaceManager({
      runId: 'run-forced-sandbox',
      detection: sandboxDetection,
      runDir: join(repoDir, '.sprawl', 'runs', 'run-forced-sandbox'),
    })
    const sandboxWs = await sandboxMgr.createRootWorkspace('a1')
    expect(sandboxWs.path).toBe(join(sandboxMgr.directories.sandboxesDir, 'a1'))
    expect(await readFile(join(sandboxWs.path, 'app.ts'), 'utf8')).toContain('version = 1')
    await expect(lstat(join(sandboxWs.path, '.git'))).rejects.toThrow()
    await sandboxMgr.cleanupRunWorkspaces()
  })

  it('uses junction on win32, degrades gracefully with warning on symlink EPERM, and protects sharedDir during sandbox cleanup', async () => {
    const projectDir = await makeTempDir('sprawl-mgr-win-junction-')
    await writeFile(join(projectDir, 'notes.md'), 'hello windows\n', 'utf8')
    const detection = await detectWorkspace(projectDir)
    const runDir = join(projectDir, '.sprawl', 'runs', 'run-win-junction')

    // 1. win32 passes 'junction' (never 'dir') to symlink when linking .sprawl-shared.
    const symlinkTypes: Array<string | null | undefined> = []
    const junctionMgr = createWorkspaceManager({
      runId: 'run-win-junction',
      detection,
      runDir,
      platform: 'win32',
      fsOps: {
        symlink: async (target, linkPath, type) => {
          symlinkTypes.push(type)
          // Create a real POSIX dir symlink on macOS/Linux so downstream read/cleanup tests also run live.
          await symlink(target, linkPath, 'dir')
        },
      },
    })

    const a0 = await junctionMgr.createRootWorkspace('a0')
    expect(symlinkTypes).toEqual(['junction'])
    expect(junctionMgr.warnings).toEqual([])
    await writeFile(
      join(a0.agentSharedDir, 'shared-artifact.txt'),
      'must survive cleanup\n',
      'utf8',
    )
    expect(
      await readFile(join(a0.path, SHARED_SYMLINK_NAME, 'a0', 'shared-artifact.txt'), 'utf8'),
    ).toBe('must survive cleanup\n')

    // Child sandbox also uses 'junction' and does not recurse into parent's .sprawl-shared.
    const [child] = await junctionMgr.createChildWorkspaces('a0', ['a0.1'])
    expect(symlinkTypes).toEqual(['junction', 'junction'])
    expect(child?.path).toBeDefined()

    // Cleanup removes sandboxes without deleting any files inside sharedDir.
    await junctionMgr.cleanupRunWorkspaces()
    expect(
      await readFile(join(junctionMgr.directories.sharedDir, 'a0', 'shared-artifact.txt'), 'utf8'),
    ).toBe('must survive cleanup\n')

    // 2. EPERM / EACCES / ENOTSUP / EXDEV fallback records a warning and does NOT crash launch.
    const epermRunDir = join(projectDir, '.sprawl', 'runs', 'run-win-eperm')
    const epermMgr = createWorkspaceManager({
      runId: 'run-win-eperm',
      detection,
      runDir: epermRunDir,
      platform: 'win32',
      fsOps: {
        symlink: async () => {
          const err: NodeJS.ErrnoException = new Error('EPERM: operation not permitted, symlink')
          err.code = 'EPERM'
          throw err
        },
      },
    })

    const fallbackRoot = await epermMgr.createRootWorkspace('a0')
    expect(fallbackRoot.env['SPRAWL_SHARED_DIR']).toBe(epermMgr.directories.sharedDir)
    expect(fallbackRoot.env['SPRAWL_AGENT_SHARED_DIR']).toBe(
      join(epermMgr.directories.sharedDir, 'a0'),
    )
    expect(await readFile(join(fallbackRoot.path, 'notes.md'), 'utf8')).toBe('hello windows\n')
    await expect(lstat(join(fallbackRoot.path, SHARED_SYMLINK_NAME))).rejects.toThrow()
    expect(
      epermMgr.warnings.some((w) => w.includes('EPERM') && w.includes('SPRAWL_SHARED_DIR')),
    ).toBe(true)

    // Child creation & reconnect also succeed cleanly with EPERM fallback without duplicate warnings.
    const [fallbackChild] = await epermMgr.createChildWorkspaces('a0', ['a0.1'])
    expect(fallbackChild?.agentId).toBe('a0.1')
    const reconnected = await epermMgr.reconnectAgentWorkspace('a0')
    expect(reconnected.path).toBe(fallbackRoot.path)
    expect(epermMgr.warnings.filter((w) => w.includes('EPERM'))).toHaveLength(1)

    await epermMgr.cleanupRunWorkspaces()
  })

  it('skips unreadable/locked directories, locked files, and protected NTFS junctions while seeding sandboxes', async () => {
    const userHomeDir = await makeTempDir('sprawl-mgr-win-home-')
    await writeFile(join(userHomeDir, 'readme.md'), 'visible project file\n', 'utf8')
    await writeFile(join(userHomeDir, 'NTUSER.DAT'), 'locked registry hive\n', 'utf8')
    await mkdir(join(userHomeDir, 'Application Data'), { recursive: true })
    await mkdir(join(userHomeDir, 'My Documents'), { recursive: true })
    await writeFile(join(userHomeDir, 'My Documents', 'secret.txt'), 'junction target\n', 'utf8')
    await mkdir(join(userHomeDir, 'sub'), { recursive: true })
    await writeFile(join(userHomeDir, 'sub', 'ok.txt'), 'nested ok\n', 'utf8')

    const detection = await detectWorkspace(userHomeDir)
    const canonicalHome = detection.rootPath
    const runDir = join(canonicalHome, '.sprawl', 'runs', 'run-win-seed')

    const { copyFile, lstat: realLstat, readdir } = await import('node:fs/promises')
    const manager = createWorkspaceManager({
      runId: 'run-win-seed',
      detection,
      runDir,
      platform: 'win32',
      fsOps: {
        readdir: async (dirPath, opts) => {
          if (dirPath === join(canonicalHome, 'Application Data')) {
            throw makeErrnoError('EACCES', 'EACCES: Application Data')
          }
          return readdir(dirPath, opts)
        },
        lstat: async (targetPath) => {
          if (targetPath === join(canonicalHome, 'My Documents')) {
            return {
              size: 0,
              isDirectory: () => false,
              isFile: () => false,
              isSymbolicLink: () => true,
            }
          }
          return realLstat(targetPath)
        },
        copyFile: async (src, dest) => {
          if (src === join(canonicalHome, 'NTUSER.DAT')) {
            throw makeErrnoError('EBUSY', 'EBUSY: resource busy or locked')
          }
          await copyFile(src, dest)
        },
        realpath: async () => {
          throw makeErrnoError('EPERM', 'EPERM: virtual drive realpath blocked')
        },
        symlink: async () => {
          throw makeErrnoError('EPERM', 'EPERM: symlink blocked')
        },
      },
    })

    const ws = await manager.createRootWorkspace('a0')
    expect(await readFile(join(ws.path, 'readme.md'), 'utf8')).toBe('visible project file\n')
    expect(await readFile(join(ws.path, 'sub', 'ok.txt'), 'utf8')).toBe('nested ok\n')
    await expect(lstat(join(ws.path, 'NTUSER.DAT'))).rejects.toThrow()
    await expect(lstat(join(ws.path, 'My Documents'))).rejects.toThrow()
    await expect(lstat(join(ws.path, 'Application Data'))).rejects.toThrow()

    expect(
      manager.warnings.some(
        (w) =>
          w.includes('Skipped 2 unreadable or locked entries') &&
          w.includes('Application Data') &&
          w.includes('NTUSER.DAT'),
      ),
    ).toBe(true)

    await manager.cleanupRunWorkspaces()
  })

  it('supports serialized inspectAgentPatch / applyPatchToAgentWorkspace in worktree mode and sandbox/shared branch helpers with MODE_MISMATCH guards', async () => {
    // 1. Worktree mode
    const { repoDir } = await createTempGitRepo()
    const wtDetection = await detectWorkspace(repoDir, { workspaceMode: 'worktree' })
    const wtMgr = createWorkspaceManager({
      runId: 'run-mgr-branch-wt',
      detection: wtDetection,
      runDir: join(repoDir, '.sprawl', 'runs', 'run-mgr-branch-wt'),
    })
    const a0 = await wtMgr.createRootWorkspace('a0')
    const [a1] = await wtMgr.createChildWorkspaces('a0', ['a1'])
    await writeFile(join(a1!.path, 'feature.ts'), 'export const ok = true\n', 'utf8')

    const inspected = await wtMgr.inspectAgentPatch('a1', { paths: ['feature.ts'] })
    expect(inspected.diffStats.changedFiles).toEqual(['feature.ts'])
    expect(inspected.patch).toContain('export const ok = true')

    const applied = await wtMgr.applyPatchToAgentWorkspace('a0', inspected.patch ?? '')
    expect(applied).toMatchObject({ applied: true, conflict: false })
    expect(await readFile(join(a0.path, 'feature.ts'), 'utf8')).toBe('export const ok = true\n')

    await expect(wtMgr.inspectAgentSandbox('a1')).rejects.toMatchObject({ code: 'MODE_MISMATCH' })
    await expect(wtMgr.inspectAgentShared('a1')).rejects.toMatchObject({ code: 'MODE_MISMATCH' })
    await wtMgr.cleanupRunWorkspaces()

    // 2. Sandbox mode
    const sbDir = await makeTempDir('sprawl-mgr-branch-sb-')
    await writeFile(join(sbDir, 'base.txt'), 'base\n', 'utf8')
    const sbDetection = await detectWorkspace(sbDir, { workspaceMode: 'sandbox' })
    const sbMgr = createWorkspaceManager({
      runId: 'run-mgr-branch-sb',
      detection: sbDetection,
      runDir: join(sbDir, '.sprawl', 'runs', 'run-mgr-branch-sb'),
    })
    const sbA0 = await sbMgr.createRootWorkspace('a0')
    const [sbA1] = await sbMgr.createChildWorkspaces('a0', ['a1'])
    await writeFile(join(sbA1!.path, 'extra.txt'), 'from a1\n', 'utf8')

    const sbInspected = await sbMgr.inspectAgentSandbox('a1')
    expect(sbInspected.files.map((f) => f.path)).toEqual(['extra.txt'])
    const sbPicked = await sbMgr.cherryPickAgentSandbox('a1', 'a0')
    expect(sbPicked).toMatchObject({ applied: true, copiedPaths: ['extra.txt'] })
    expect(await readFile(join(sbA0.path, 'extra.txt'), 'utf8')).toBe('from a1\n')

    await expect(sbMgr.inspectAgentPatch('a1')).rejects.toMatchObject({ code: 'MODE_MISMATCH' })
    await expect(sbMgr.applyPatchToAgentWorkspace('a0', '')).rejects.toMatchObject({
      code: 'MODE_MISMATCH',
    })
    await sbMgr.cleanupRunWorkspaces()

    // 3. Shared mode
    const shDir = await makeTempDir('sprawl-mgr-branch-sh-')
    const shDetection = await detectWorkspace(shDir, { workspaceMode: 'shared' })
    const shMgr = createWorkspaceManager({
      runId: 'run-mgr-branch-sh',
      detection: shDetection,
      runDir: join(shDir, '.sprawl', 'runs', 'run-mgr-branch-sh'),
    })
    const shA0 = await shMgr.createRootWorkspace('a0')
    const [shA1] = await shMgr.createChildWorkspaces('a0', ['a1'])
    await writeFile(join(shA1!.agentSharedDir, 'note.md'), 'shared note\n', 'utf8')

    const shInspected = await shMgr.inspectAgentShared('a1')
    expect(shInspected.files.map((f) => f.path)).toEqual(['note.md'])
    const shPicked = await shMgr.cherryPickAgentShared('a1', 'a0')
    expect(shPicked).toMatchObject({ applied: true, copiedPaths: ['note.md'] })
    expect(await readFile(join(shA0.agentSharedDir, 'note.md'), 'utf8')).toBe('shared note\n')
    await shMgr.cleanupRunWorkspaces()
  })
})
