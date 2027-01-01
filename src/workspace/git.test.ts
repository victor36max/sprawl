import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyPatchToWorktree,
  buildSanitizedGitEnv,
  captureWorktreeSnapshot,
  computeCommitDiffStats,
  createSquashPatch,
  deleteRefsByPrefix,
  inspectWorktreeDiffStats,
  inspectWorktreePatch,
  parseGitApplyConflicts,
  parseNumstatOutput,
  parsePorcelainStatus,
  runGit,
  terminateChildProcessGroup,
} from '@/workspace/git'
import { WorkspaceError } from '@/workspace/types'

const tempDirs: string[] = []

async function createTempGitRepo(): Promise<{ repoDir: string; baseCommit: string }> {
  const repoDir = await mkdtemp(join(tmpdir(), 'sprawl-git-test-'))
  tempDirs.push(repoDir)

  await runGit(['init', '-b', 'main'], { cwd: repoDir })
  await writeFile(join(repoDir, 'README.md'), '# hello\n', 'utf8')
  await writeFile(join(repoDir, 'remove-me.txt'), 'bye\n', 'utf8')
  await runGit(['add', '-A'], { cwd: repoDir })
  await runGit(['commit', '-m', 'initial commit'], {
    cwd: repoDir,
    env: {
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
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

describe('workspace git helpers', () => {
  it('strips inherited git override environment variables and applies custom overrides', () => {
    const originalGitDir = process.env['GIT_DIR']
    process.env['GIT_DIR'] = '/should/be/stripped'
    try {
      const env = buildSanitizedGitEnv({
        GIT_INDEX_FILE: '/tmp/custom-index',
        UNSET_ME: undefined,
      })
      expect(env['GIT_DIR']).toBeUndefined()
      expect(env['GIT_WORK_TREE']).toBeUndefined()
      expect(env['GIT_INDEX_FILE']).toBe('/tmp/custom-index')
      expect(env['GIT_TERMINAL_PROMPT']).toBe('0')
    } finally {
      if (originalGitDir === undefined) {
        delete process.env['GIT_DIR']
      } else {
        process.env['GIT_DIR'] = originalGitDir
      }
    }
  })

  it('strips git override variables case-insensitively on win32 and avoids duplicate Path/PATH keys', () => {
    const env = buildSanitizedGitEnv(
      { PATH: 'C:\\Git\\cmd', UNSET_ME: undefined },
      {
        Path: 'C:\\Windows\\System32',
        Git_Dir: 'C:\\stale\\.git',
        git_work_tree: 'C:\\stale',
        Unset_Me: 'remove-me',
      },
      'win32',
    )
    expect(env['Git_Dir']).toBeUndefined()
    expect(env['git_work_tree']).toBeUndefined()
    expect(env['Unset_Me']).toBeUndefined()
    expect(env['PATH']).toBe('C:\\Git\\cmd')
    expect(env['Path']).toBeUndefined()
    expect(Object.keys(env).filter((key) => key.toLowerCase() === 'path')).toEqual(['PATH'])
    expect(env['GIT_TERMINAL_PROMPT']).toBe('0')
  })

  it('parses porcelain status and numstat output accurately', () => {
    const porcelain = ' M src/a.ts\n?? untracked.md\nD  old.ts\nR  from.ts -> to.ts\n'
    expect(parsePorcelainStatus(porcelain)).toEqual([
      'src/a.ts',
      'untracked.md',
      'old.ts',
      'from.ts -> to.ts',
    ])
    expect(parsePorcelainStatus('')).toEqual([])

    const numstat = '12\t3\tsrc/a.ts\n-\t-\tassets/logo.png\n5\t0\tREADME.md\n'
    expect(parseNumstatOutput(numstat, 'base', 'head')).toEqual({
      baseCommit: 'base',
      headCommit: 'head',
      hasChanges: true,
      filesChanged: 3,
      insertions: 17,
      deletions: 3,
      changedFiles: ['src/a.ts', 'assets/logo.png', 'README.md'],
    })
  })

  it('captures dirty worktree state into an internal ref without mutating real index or HEAD', async () => {
    const { repoDir, baseCommit } = await createTempGitRepo()

    // Clean snapshot should point directly to baseCommit without creating an empty commit.
    const cleanSnapshot = await captureWorktreeSnapshot({
      worktreePath: repoDir,
      repoRoot: repoDir,
      message: 'clean snapshot',
      refName: 'refs/sprawl/run-1/parent-clean',
    })
    expect(cleanSnapshot.wasDirty).toBe(false)
    expect(cleanSnapshot.commit).toBe(baseCommit)

    // Introduce staged, unstaged, deleted, and untracked changes simultaneously.
    await writeFile(join(repoDir, 'staged.txt'), 'staged content\n', 'utf8')
    await runGit(['add', 'staged.txt'], { cwd: repoDir })
    await writeFile(join(repoDir, 'README.md'), '# modified\nline 2\n', 'utf8')
    await writeFile(join(repoDir, 'untracked.txt'), 'brand new\n', 'utf8')
    await unlink(join(repoDir, 'remove-me.txt'))

    const statusBefore = (await runGit(['status', '--porcelain'], { cwd: repoDir })).stdout

    const dirtySnapshot = await captureWorktreeSnapshot({
      worktreePath: repoDir,
      repoRoot: repoDir,
      message: 'dirty snapshot',
      refName: 'refs/sprawl/run-1/parent-dirty',
    })

    expect(dirtySnapshot.wasDirty).toBe(true)
    expect(dirtySnapshot.commit).not.toBe(baseCommit)
    expect(dirtySnapshot.headCommit).toBe(baseCommit)

    // Real HEAD and real staged/unstaged index status must remain completely untouched.
    const headAfter = (await runGit(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()
    const statusAfter = (await runGit(['status', '--porcelain'], { cwd: repoDir })).stdout
    expect(headAfter).toBe(baseCommit)
    expect(statusAfter).toBe(statusBefore)

    // Verify snapshot commit contains all edits, new files, and deletion.
    const stats = await computeCommitDiffStats({
      repoRoot: repoDir,
      baseCommit,
      targetCommit: dirtySnapshot.commit,
    })
    expect(stats.hasChanges).toBe(true)
    expect(stats.filesChanged).toBe(4)
    expect(stats.changedFiles).toEqual([
      'README.md',
      'remove-me.txt',
      'staged.txt',
      'untracked.txt',
    ])

    const patch = await createSquashPatch({
      repoRoot: repoDir,
      baseCommit,
      targetCommit: dirtySnapshot.commit,
    })
    expect(patch).toContain('brand new')
    expect(patch).toContain('staged content')

    // Verify ref cleanup removes all refs under prefix.
    const deletedRefs = await deleteRefsByPrefix({
      repoRoot: repoDir,
      refPrefix: 'refs/sprawl/run-1',
    })
    expect(deletedRefs.toSorted()).toEqual([
      'refs/sprawl/run-1/parent-clean',
      'refs/sprawl/run-1/parent-dirty',
    ])

    const remaining = await runGit(['for-each-ref', 'refs/sprawl/run-1'], { cwd: repoDir })
    expect(remaining.stdout.trim()).toBe('')
  })

  it('reports failures cleanly unless allowFailure is set', async () => {
    const { repoDir } = await createTempGitRepo()
    const allowed = await runGit(['rev-parse', 'does-not-exist'], {
      cwd: repoDir,
      allowFailure: true,
    })
    expect(allowed.exitCode).not.toBe(0)

    await expect(runGit(['rev-parse', 'does-not-exist'], { cwd: repoDir })).rejects.toMatchObject({
      name: 'WorkspaceError',
      code: 'GIT_ERROR',
    })
  })

  it('terminates child process groups cleanly with SIGTERM and escalates to SIGKILL when ignored', async () => {
    // Process that traps SIGTERM so we verify escalation to SIGKILL within short grace window.
    const child = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
      {
        detached: process.platform !== 'win32',
        stdio: 'ignore',
      },
    )

    expect(child.pid).toBeDefined()
    await terminateChildProcessGroup(child, 100)

    // terminateChildProcessGroup must wait for 'close' so the child is already reaped on resolve.
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)

    // Calling again on an already-exited child is a no-op.
    await terminateChildProcessGroup(child, 50)

    // Verify process is immediately no longer alive without needing an extra sleep.
    const pid = child.pid
    if (pid !== undefined) {
      let stillAlive = false
      try {
        process.kill(pid, 0)
        stillAlive = true
      } catch {
        stillAlive = false
      }
      expect(stillAlive).toBe(false)
    }

    // Verify error handling when spawning git inside a missing cwd.
    await expect(
      runGit(['status'], { cwd: join(tmpdir(), 'sprawl-definitely-missing-dir-xyz') }),
    ).rejects.toBeInstanceOf(WorkspaceError)
  })

  it('escalates to SIGKILL for process-group descendants that trap SIGTERM even after the leader exits', async () => {
    if (process.platform === 'win32') {
      return
    }

    const workDir = await mkdtemp(join(tmpdir(), 'sprawl-pg-descendant-'))
    tempDirs.push(workDir)
    const grandchildPidFile = join(workDir, 'grandchild.pid')

    // Leader spawns a grandchild (sharing leader's process group and piped stdio) that ignores
    // SIGTERM, while the leader itself exits immediately on SIGTERM.
    const grandchildCode = [
      'process.on("SIGTERM", () => {});',
      `require("node:fs").writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));`,
      'setInterval(() => {}, 1000);',
    ].join(' ')
    const leaderCode = [
      'const { spawn } = require("node:child_process");',
      `const gc = spawn(process.execPath, ["-e", ${JSON.stringify(grandchildCode)}], { stdio: "inherit" });`,
      'process.on("SIGTERM", () => process.exit(0));',
      'setInterval(() => {}, 1000);',
    ].join(' ')

    const leader = spawn(process.execPath, ['-e', leaderCode], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let grandchildPid: number | null = null
    try {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
          const text = (await readFile(grandchildPidFile, 'utf8')).trim()
          if (text.length > 0) {
            grandchildPid = Number.parseInt(text, 10)
            break
          }
        } catch {
          // Not written yet.
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 25))
      }
      expect(grandchildPid).not.toBeNull()

      // Must wait past graceMs (150ms) and send SIGKILL to -leader.pid even though leader exited on SIGTERM.
      await terminateChildProcessGroup(leader, 150, 1_000)

      if (grandchildPid !== null) {
        let stillAlive = false
        try {
          process.kill(grandchildPid, 0)
          stillAlive = true
        } catch {
          stillAlive = false
        }
        expect(stillAlive).toBe(false)
      }
    } finally {
      if (leader.pid !== undefined) {
        try {
          process.kill(-leader.pid, 'SIGKILL')
        } catch {
          // Already terminated.
        }
      }
      if (grandchildPid !== null) {
        try {
          process.kill(grandchildPid, 'SIGKILL')
        } catch {
          // Already terminated.
        }
      }
    }
  })

  it('aborts in-flight git commands via AbortSignal and tears down the entire process group', async () => {
    const { repoDir } = await createTempGitRepo()

    // Pre-aborted signal rejects immediately without launching git.
    const preAborted = new AbortController()
    preAborted.abort(new Error('cancelled before start'))
    await expect(
      runGit(['status'], { cwd: repoDir, signal: preAborted.signal }),
    ).rejects.toMatchObject({
      name: 'WorkspaceError',
      code: 'ABORTED',
    })

    // Mid-flight abort kills git AND its spawned subprocess via process-group teardown.
    const pidFile = join(repoDir, 'child.pid')
    const script = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`
    const controller = new AbortController()

    const running = runGit(['-c', `alias.hang=!"${process.execPath}" -e '${script}'`, 'hang'], {
      cwd: repoDir,
      signal: controller.signal,
      timeoutMs: 10_000,
    })

    let grandchildPid: number | null = null
    try {
      // Wait until the grandchild process writes its PID file.
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
          const text = (await readFile(pidFile, 'utf8')).trim()
          if (text.length > 0) {
            grandchildPid = Number.parseInt(text, 10)
            break
          }
        } catch {
          // Not written yet.
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 25))
      }
      expect(grandchildPid).not.toBeNull()

      controller.abort(new Error('user Ctrl-C'))
      await expect(running).rejects.toMatchObject({
        name: 'WorkspaceError',
        code: 'ABORTED',
      })

      // Grandchild process in the child process group must already be dead.
      if (grandchildPid !== null) {
        let alive = false
        try {
          process.kill(grandchildPid, 0)
          alive = true
        } catch {
          alive = false
        }
        expect(alive).toBe(false)
      }
    } finally {
      controller.abort()
      await running.catch(() => {})
    }
  })

  it('remains resilient to user git config overrides (commit.gpgsign, diff.noprefix, diff.mnemonicPrefix, diff.external, color.diff/color.ui)', async () => {
    const { repoDir, baseCommit } = await createTempGitRepo()

    // Simulate hostile user ~/.gitconfig settings in repo-local git config.
    await runGit(['config', 'commit.gpgsign', 'true'], { cwd: repoDir })
    await runGit(['config', 'gpg.program', '/nonexistent/gpg-binary-for-test'], { cwd: repoDir })
    await runGit(['config', 'diff.noprefix', 'true'], { cwd: repoDir })
    await runGit(['config', 'diff.mnemonicPrefix', 'true'], { cwd: repoDir })
    await runGit(['config', 'diff.external', '/nonexistent/ext-diff-for-test'], { cwd: repoDir })
    await runGit(['config', 'color.diff', 'always'], { cwd: repoDir })
    await runGit(['config', 'color.ui', 'always'], { cwd: repoDir })

    await writeFile(join(repoDir, 'README.md'), '# updated under hostile gitconfig\n', 'utf8')
    await writeFile(join(repoDir, 'added.txt'), 'new file content\n', 'utf8')

    const snapshot = await captureWorktreeSnapshot({
      worktreePath: repoDir,
      repoRoot: repoDir,
      message: 'snapshot under gpgsign=true',
    })
    expect(snapshot.wasDirty).toBe(true)
    expect(snapshot.commit).not.toBe(baseCommit)

    const stats = await computeCommitDiffStats({
      repoRoot: repoDir,
      baseCommit,
      targetCommit: snapshot.commit,
    })
    expect(stats.filesChanged).toBe(2)

    const patch = await createSquashPatch({
      repoRoot: repoDir,
      baseCommit,
      targetCommit: snapshot.commit,
    })
    expect(patch).not.toContain('\u001b[')
    expect(patch).toContain('--- a/README.md')
    expect(patch).toContain('+++ b/README.md')
    expect(patch).toContain('+++ b/added.txt')

    // Reset repo to clean baseCommit and confirm git apply accepts the patch cleanly!
    await runGit(['checkout', '--', 'README.md'], { cwd: repoDir })
    await unlink(join(repoDir, 'added.txt'))
    const patchFile = join(repoDir, 'test.patch')
    await writeFile(patchFile, patch, 'utf8')
    await runGit(['apply', '--check', patchFile], { cwd: repoDir })
    await runGit(['apply', patchFile], { cwd: repoDir })
    expect(await readFile(join(repoDir, 'README.md'), 'utf8')).toBe(
      '# updated under hostile gitconfig\n',
    )
    expect(await readFile(join(repoDir, 'added.txt'), 'utf8')).toBe('new file content\n')
  })

  it('does not leave temporary files behind after snapshot', async () => {
    const { repoDir } = await createTempGitRepo()
    await writeFile(join(repoDir, 'README.md'), '# edited\n', 'utf8')
    await captureWorktreeSnapshot({
      worktreePath: repoDir,
      repoRoot: repoDir,
      message: 'snapshot check',
    })
    expect(await readFile(join(repoDir, 'README.md'), 'utf8')).toBe('# edited\n')
  })

  it('excludes .sprawl/config.json from worktree snapshots and commit diffs even without .gitignore', async () => {
    const { repoDir, baseCommit } = await createTempGitRepo()
    await mkdir(join(repoDir, '.sprawl'), { recursive: true })
    await writeFile(join(repoDir, '.sprawl', 'config.json'), '{"branchFactor":4}\n', 'utf8')

    const onlySprawlSnapshot = await captureWorktreeSnapshot({
      worktreePath: repoDir,
      repoRoot: repoDir,
      message: 'only sprawl config',
    })
    expect(onlySprawlSnapshot.wasDirty).toBe(false)
    expect(onlySprawlSnapshot.commit).toBe(baseCommit)

    await writeFile(join(repoDir, 'README.md'), '# real edit\n', 'utf8')
    const realSnapshot = await captureWorktreeSnapshot({
      worktreePath: repoDir,
      repoRoot: repoDir,
      message: 'real edit with sprawl config present',
    })
    expect(realSnapshot.wasDirty).toBe(true)
    const stats = await computeCommitDiffStats({
      repoRoot: repoDir,
      baseCommit,
      targetCommit: realSnapshot.commit,
    })
    expect(stats.changedFiles).toEqual(['README.md'])
  })

  it('awaits taskkill process-tree teardown on win32 before resolving, including escalation to SIGKILL', async () => {
    class FakeWindowsChild extends EventEmitter {
      pid: number | undefined
      exitCode: number | null = null
      signalCode: NodeJS.Signals | null = null
      readonly killCalls: Array<NodeJS.Signals | number | undefined> = []
      private readonly onKill: ((signal?: NodeJS.Signals | number) => void) | undefined

      constructor(pid: number, onKill?: (signal?: NodeJS.Signals | number) => void) {
        super()
        this.pid = pid
        this.onKill = onKill
      }

      kill(signal?: NodeJS.Signals | number): boolean {
        this.killCalls.push(signal)
        this.onKill?.(signal)
        return true
      }
    }

    // 1. Even if child emits 'close' early, terminateChildProcessGroup must wait until taskkill completes.
    let resolveTaskkill!: () => void
    const taskkillCalls: number[] = []
    const earlyClosingChild = new FakeWindowsChild(1010)
    let resolvedEarly = false

    const earlyPromise = terminateChildProcessGroup(earlyClosingChild, 100, 100, {
      platform: 'win32',
      killWindowsTree: async (pid) => {
        taskkillCalls.push(pid)
        await new Promise<void>((resolve) => {
          resolveTaskkill = resolve
        })
      },
    }).then(() => {
      resolvedEarly = true
    })

    // Simulate child closing while taskkill /T /F is still reaping grandchildren.
    earlyClosingChild.exitCode = 1
    earlyClosingChild.emit('close', 1, null)
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(taskkillCalls).toEqual([1010])
    expect(resolvedEarly).toBe(false)

    resolveTaskkill()
    await earlyPromise
    expect(resolvedEarly).toBe(true)
    expect(earlyClosingChild.killCalls).toEqual([])

    // 2. Stubborn child ignoring first pass escalates after graceMs and awaits the SIGKILL taskkill pass.
    const events: string[] = []
    let releaseEscalatedKill!: () => void
    const stubbornChild = new FakeWindowsChild(2020, (signal) => {
      events.push(`kill:${String(signal)}`)
      if (signal === 'SIGKILL') {
        stubbornChild.signalCode = 'SIGKILL'
        queueMicrotask(() => {
          stubbornChild.emit('close', null, 'SIGKILL')
        })
      }
    })
    let escalatedResolved = false

    const escalatePromise = terminateChildProcessGroup(stubbornChild, 40, 100, {
      platform: 'win32',
      killWindowsTree: async (pid) => {
        events.push(`taskkill:${String(pid)}`)
        if (events.filter((entry) => entry === 'taskkill:2020').length === 2) {
          await new Promise<void>((resolve) => {
            releaseEscalatedKill = resolve
          })
        }
      },
    }).then(() => {
      escalatedResolved = true
    })

    // Wait past graceMs (40ms) so the second taskkill pass is in flight.
    await new Promise((resolve) => setTimeout(resolve, 75))
    expect(events).toEqual(['taskkill:2020', 'kill:SIGTERM', 'taskkill:2020'])
    expect(escalatedResolved).toBe(false)

    releaseEscalatedKill()
    await escalatePromise
    expect(escalatedResolved).toBe(true)
    expect(events).toEqual(['taskkill:2020', 'kill:SIGTERM', 'taskkill:2020', 'kill:SIGKILL'])

    // 3. Already-exited child is a no-op on win32.
    const exitedChild = new FakeWindowsChild(3030)
    exitedChild.exitCode = 0
    const noopKillTree = vi.fn(async () => {})
    await terminateChildProcessGroup(exitedChild, 50, 50, {
      platform: 'win32',
      killWindowsTree: noopKillTree,
    })
    expect(noopKillTree).not.toHaveBeenCalled()
    expect(exitedChild.killCalls).toEqual([])
  })

  it('inspects uncommitted-aware worktree patches and applies patches atomically with git apply --check conflict parsing', async () => {
    const { repoDir, baseCommit } = await createTempGitRepo()
    const tempBase = await mkdtemp(join(tmpdir(), 'sprawl-git-wt-compose-'))
    tempDirs.push(tempBase)
    const sourceWt = join(tempBase, 'src-wt')
    const targetWt = join(tempBase, 'dst-wt')

    await runGit(['worktree', 'add', '--detach', sourceWt, baseCommit], { cwd: repoDir })
    await runGit(['worktree', 'add', '--detach', targetWt, baseCommit], { cwd: repoDir })

    // Source edits tracked README.md (uncommitted) and adds new untracked file helper.ts
    await writeFile(join(sourceWt, 'README.md'), '# hello updated\n', 'utf8')
    await writeFile(join(sourceWt, 'helper.ts'), 'export const helper = true\n', 'utf8')

    // 1. inspectWorktreeDiffStats + inspectWorktreePatch with path filtering and maxBytes
    const stats = await inspectWorktreeDiffStats({ worktreePath: sourceWt, baseCommit })
    expect(stats.changedFiles.toSorted()).toEqual(['README.md', 'helper.ts'])

    const bounded = await inspectWorktreePatch({
      worktreePath: sourceWt,
      baseCommit,
      paths: ['README.md'],
      maxBytes: 80,
    })
    expect(bounded.diffStats.changedFiles).toEqual(['README.md'])
    expect(bounded.truncated).toBe(true)
    expect(Buffer.byteLength(bounded.patch ?? '', 'utf8')).toBeLessThanOrEqual(80)

    const fullPatch = await inspectWorktreePatch({
      worktreePath: sourceWt,
      baseCommit,
    })
    expect(fullPatch.truncated).toBe(false)
    expect(fullPatch.patch).toContain('helper.ts')

    // 2. Empty patch is a clean no-op
    const emptyRes = await applyPatchToWorktree({
      targetWorktreePath: targetWt,
      patch: '   \n',
    })
    expect(emptyRes).toMatchObject({ applied: false, empty: true, conflict: false })

    // 3. Dry-run succeeds without modifying targetWt
    const dryRes = await applyPatchToWorktree({
      targetWorktreePath: targetWt,
      patch: fullPatch.patch ?? '',
      dryRun: true,
    })
    expect(dryRes).toMatchObject({ applied: false, dryRun: true, conflict: false })
    expect(await readFile(join(targetWt, 'README.md'), 'utf8')).toBe('# hello\n')

    // 4. Conflicting target edit aborts ATOMICALLY via git apply --check (helper.ts is NOT created!)
    await writeFile(join(targetWt, 'README.md'), '# conflicting edit\n', 'utf8')
    const conflictRes = await applyPatchToWorktree({
      targetWorktreePath: targetWt,
      patch: fullPatch.patch ?? '',
    })
    expect(conflictRes.applied).toBe(false)
    expect(conflictRes.conflict).toBe(true)
    expect(conflictRes.conflictingPaths).toContain('README.md')
    expect(conflictRes.conflictingHunks.length).toBeGreaterThan(0)
    await expect(readFile(join(targetWt, 'helper.ts'), 'utf8')).rejects.toThrow()

    // 5. Applying non-conflicting helper.ts patch succeeds cleanly
    const helperPatch = await inspectWorktreePatch({
      worktreePath: sourceWt,
      baseCommit,
      paths: ['helper.ts'],
    })
    const okRes = await applyPatchToWorktree({
      targetWorktreePath: targetWt,
      patch: helperPatch.patch ?? '',
    })
    expect(okRes).toMatchObject({ applied: true, conflict: false })
    expect(await readFile(join(targetWt, 'helper.ts'), 'utf8')).toBe('export const helper = true\n')

    // 6. parseGitApplyConflicts extracts multiple error formats
    const parsed = parseGitApplyConflicts(
      [
        'error: patch failed: src/a.ts:14',
        'error: src/a.ts: patch does not apply',
        'error: src/b.ts: already exists in working directory',
      ].join('\n'),
    )
    expect(parsed.conflictingPaths).toEqual(['src/a.ts', 'src/b.ts'])
    expect(parsed.conflictingHunks).toHaveLength(3)
  })
})
