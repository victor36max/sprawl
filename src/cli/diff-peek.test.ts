import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createRunDiffPeekHandler,
  inspectBranchDiffPeek,
  parseUnifiedPatchFileStats,
} from '@/cli/diff-peek'
import { resolveRunDirectory, SprawlStore } from '@/store/index'
import { createWorkspaceManager, detectWorkspace, WINNER_PATCH_FILENAME } from '@/workspace/index'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(repoDir: string): string {
  execFileSync('git', ['init', '-q'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'app.ts'), 'export const value = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: repoDir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir })
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('parseUnifiedPatchFileStats', () => {
  it('parses created, modified, deleted, and binary file statistics cleanly', () => {
    const patch = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 111..222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,3 @@',
      ' line1',
      '-old',
      '+new1',
      '+new2',
      'diff --git a/src/new.ts b/src/new.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/new.ts',
      '@@ -0,0 +1,2 @@',
      '+a',
      '+b',
      'diff --git a/src/gone.ts b/src/gone.ts',
      'deleted file mode 100644',
      '--- a/src/gone.ts',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-bye',
      'diff --git a/logo.png b/logo.png',
      'Binary files /dev/null and b/logo.png differ',
    ].join('\n')

    expect(parseUnifiedPatchFileStats(patch)).toEqual([
      { path: 'src/a.ts', status: 'modified', insertions: 2, deletions: 1 },
      { path: 'src/new.ts', status: 'created', insertions: 2, deletions: 0 },
      { path: 'src/gone.ts', status: 'deleted', insertions: 0, deletions: 1 },
      { path: 'logo.png', status: 'modified', isBinary: true },
    ])
  })
})

describe('inspectBranchDiffPeek', () => {
  it('reuses WorkspaceManager.inspectAgentDiff / inspectAgentPatch in worktree mode for clean, dirty, truncated, and winner.patch fallback states', async () => {
    const repoDir = makeTempDir('sprawl-diff-wt-')
    const baseCommit = initGitRepo(repoDir)
    const runId = 'run-wt-peek'
    const runDir = resolveRunDirectory(runId, { cwd: repoDir, homeDir: repoDir })
    const store = SprawlStore.openForRunDir(runDir)

    const detection = await detectWorkspace(repoDir, { workspaceMode: 'worktree' })
    const manager = createWorkspaceManager({ runId, detection, runDir: runDir.runDir })
    try {
      const wsA0 = await manager.createRootWorkspace('a0')
      store.createRun({
        id: runId,
        prompt: 'Test diff peek',
        mode: 'repo',
        workspaceMode: 'worktree',
        rootPath: repoDir,
        baseCommit,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })
      store.createAgent({
        id: 'a0',
        runId,
        parentId: null,
        depth: 0,
        role: 'worker',
        profileName: 'claude-lead',
        harness: 'claude',
        hypothesis: 'Root branch',
        angle: 'Lead',
        workspacePath: wsA0.path,
      })

      const diffSpy = vi.spyOn(manager, 'inspectAgentDiff')
      const patchSpy = vi.spyOn(manager, 'inspectAgentPatch')

      // 1. Clean worktree -> kind: 'empty', uses single inspectAgentPatch call without duplicate inspectAgentDiff
      const emptyRes = await inspectBranchDiffPeek({
        store,
        runId,
        agentId: 'a0',
        workspaceManager: manager,
        runDir,
      })
      expect(emptyRes.kind).toBe('empty')
      expect(emptyRes.files).toEqual([])
      expect(patchSpy).toHaveBeenCalledTimes(1)
      expect(patchSpy).toHaveBeenCalledWith('a0', { maxBytes: 128 * 1024 })
      expect(diffSpy).not.toHaveBeenCalled()

      // 2. Modified + untracked file -> calls inspectAgentPatch once without duplicate inspectAgentDiff
      writeFileSync(
        join(wsA0.path, 'app.ts'),
        'export const value = 2\nexport const extra = 3\n',
        'utf8',
      )
      writeFileSync(join(wsA0.path, 'notes.txt'), 'hello from branch\n', 'utf8')

      const dirtyRes = await inspectBranchDiffPeek({
        store,
        runId,
        agentId: 'a0',
        workspaceManager: manager,
        runDir,
      })
      expect(dirtyRes.kind).toBe('patch')
      expect(dirtyRes.workspaceMode).toBe('worktree')
      expect(dirtyRes.summary?.filesChanged).toBe(2)
      expect(dirtyRes.summary?.insertions).toBe(3)
      expect(dirtyRes.summary?.deletions).toBe(1)
      expect(dirtyRes.files.map((f) => f.path)).toEqual(['app.ts', 'notes.txt'])
      expect(dirtyRes.patch).toContain('+export const value = 2')
      expect(dirtyRes.patch).toContain('+hello from branch')
      expect(dirtyRes.truncated).toBe(false)
      expect(patchSpy).toHaveBeenCalledTimes(2)
      expect(diffSpy).not.toHaveBeenCalled()

      // 2b. Diff-only WorkspaceManager adapter falls back cleanly to inspectAgentDiff
      const diffOnlyRes = await inspectBranchDiffPeek({
        store,
        runId,
        agentId: 'a0',
        workspaceManager: { inspectAgentDiff: (id) => manager.inspectAgentDiff(id) },
        runDir,
      })
      expect(diffOnlyRes.kind).toBe('patch')
      expect(diffOnlyRes.summary?.filesChanged).toBe(2)
      expect(diffOnlyRes.files.map((f) => f.path)).toEqual(['app.ts', 'notes.txt'])
      expect(diffOnlyRes.patch).toBe('')
      expect(diffSpy).toHaveBeenCalledTimes(1)

      // 3. Truncation with tight maxBytes preserves full file summary
      const truncRes = await inspectBranchDiffPeek({
        store,
        runId,
        agentId: 'a0',
        workspaceManager: manager,
        runDir,
        maxBytes: 90,
      })
      expect(truncRes.kind).toBe('patch')
      expect(truncRes.truncated).toBe(true)
      expect(truncRes.files).toHaveLength(2)
      expect(truncRes.shownBytes ?? 0).toBeLessThanOrEqual(90)

      // 4. Stateless fallback (without WorkspaceManager, e.g. read-only inspect) works directly from store
      const statelessRes = await inspectBranchDiffPeek({
        store,
        runId,
        agentId: 'a0',
        runDir,
      })
      expect(statelessRes.kind).toBe('patch')
      expect(statelessRes.patch).toContain('+export const value = 2')

      // 5. After worktree cleanup, winner.patch fallback serves Deliverable diff cleanly
      await manager.removeAgentWorkspace('a0')
      mkdirSync(runDir.resultDir, { recursive: true })
      writeFileSync(runDir.resultFilePath(WINNER_PATCH_FILENAME), dirtyRes.patch ?? '', 'utf8')

      const fallbackRes = await inspectBranchDiffPeek({
        store,
        runId,
        agentId: 'a0',
        isDeliverable: true,
        workspaceManager: manager,
        runDir,
      })
      expect(fallbackRes.kind).toBe('patch')
      expect(fallbackRes.fallbackSource).toBe('winner-patch')
      expect(fallbackRes.files).toHaveLength(2)
      expect(fallbackRes.patch).toContain('+export const value = 2')

      // Non-deliverable removed branch reports clean unavailable notice
      const unavailableRes = await inspectBranchDiffPeek({
        store,
        runId,
        agentId: 'a0',
        isDeliverable: false,
        workspaceManager: manager,
        runDir,
      })
      expect(unavailableRes.kind).toBe('unavailable')
      expect(unavailableRes.notice).toContain('not on disk')
    } finally {
      await manager.cleanupRunWorkspaces({ removeInternalRefs: true })
      store.close()
    }
  })

  it('inspects sandbox file-change previews (created/modified/empty/binary) cleanly in sandbox mode', async () => {
    const projectDir = makeTempDir('sprawl-diff-sb-')
    writeFileSync(join(projectDir, 'seed.md'), 'original seed\n', 'utf8')
    const runId = 'run-sb-peek'
    const runDir = resolveRunDirectory(runId, { cwd: projectDir, homeDir: projectDir })
    const store = SprawlStore.openForRunDir(runDir)

    const detection = await detectWorkspace(projectDir, { workspaceMode: 'sandbox' })
    const manager = createWorkspaceManager({ runId, detection, runDir: runDir.runDir })
    try {
      const wsA0 = await manager.createRootWorkspace('a0')
      store.createRun({
        id: runId,
        prompt: 'Sandbox diff peek',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
        rootPath: projectDir,
        baseCommit: null,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 4,
        maxConcurrent: 2,
      })
      store.createAgent({
        id: 'a0',
        runId,
        parentId: null,
        depth: 0,
        role: 'worker',
        profileName: 'pi-lead',
        harness: 'pi',
        hypothesis: 'Research',
        angle: 'Lead',
        workspacePath: wsA0.path,
      })

      const handler = createRunDiffPeekHandler({
        store,
        getRunId: () => runId,
        workspaceManager: manager,
        runDir,
      })

      // Clean sandbox -> empty
      const emptyRes = await handler({ agentId: 'a0' })
      expect(emptyRes.kind).toBe('empty')
      expect(emptyRes.workspaceMode).toBe('sandbox')

      // Create & modify files + binary file
      writeFileSync(join(wsA0.path, 'seed.md'), 'updated seed line\n', 'utf8')
      writeFileSync(join(wsA0.path, 'findings.md'), '# Findings\nResult A\n', 'utf8')
      writeFileSync(join(wsA0.path, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff]))

      const changedRes = await handler({ agentId: 'a0', isDeliverable: true })
      expect(changedRes.kind).toBe('sandbox')
      expect(changedRes.isDeliverable).toBe(true)
      expect(changedRes.summary?.filesChanged).toBe(3)
      expect(changedRes.skippedBinaryPaths).toEqual(['bin.dat'])
      expect(changedRes.sandboxPreviews?.map((p) => `${p.path}:${p.status}`)).toEqual([
        'findings.md:created',
        'seed.md:modified',
      ])
      expect(changedRes.sandboxPreviews?.[0]?.content).toContain('# Findings')
    } finally {
      await manager.cleanupRunWorkspaces()
      store.close()
    }
  })

  it('returns clean informative notice in shared workspace mode and when store is closed', async () => {
    const projectDir = makeTempDir('sprawl-diff-shared-')
    const runId = 'run-shared-peek'
    const runDir = resolveRunDirectory(runId, { cwd: projectDir, homeDir: projectDir })
    const store = SprawlStore.openForRunDir(runDir)

    store.createRun({
      id: runId,
      prompt: 'Shared mode peek',
      mode: 'non-repo',
      workspaceMode: 'shared',
      rootPath: projectDir,
      baseCommit: null,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    store.createAgent({
      id: 'a0',
      runId,
      parentId: null,
      depth: 0,
      role: 'worker',
      profileName: 'agy-lead',
      harness: 'agy',
      hypothesis: 'Shared root',
      angle: 'Lead',
      workspacePath: projectDir,
    })

    const sharedRes = await inspectBranchDiffPeek({
      store,
      runId,
      agentId: 'a0',
      runDir,
    })
    expect(sharedRes.kind).toBe('shared')
    expect(sharedRes.workspaceMode).toBe('shared')
    expect(sharedRes.notice).toContain('Shared workspace mode')
    expect(sharedRes.notice).toContain('git diff')

    store.close()
    const closedRes = await inspectBranchDiffPeek({
      store,
      runId,
      agentId: 'a0',
    })
    expect(closedRes.kind).toBe('unavailable')
  })

  it('falls back to saved winner.patch when peeking a promoted source_agent_id whose worktree was removed', async () => {
    const repoDir = makeTempDir('sprawl-diff-promoted-fallback-')
    const baseCommit = initGitRepo(repoDir)
    const runId = 'run-promoted-patch'
    const runDir = resolveRunDirectory(runId, { cwd: repoDir, homeDir: repoDir })
    const store = SprawlStore.openForRunDir(runDir)

    try {
      store.createRun({
        id: runId,
        prompt: 'Inspect promoted child diff',
        mode: 'repo',
        workspaceMode: 'worktree',
        rootPath: repoDir,
        baseCommit,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })
      store.createAgent({
        id: 'a0',
        runId,
        parentId: null,
        depth: 0,
        role: 'worker',
        profileName: 'agy',
        harness: 'agy',
        hypothesis: 'Lead',
        angle: 'Lead',
        status: 'completed',
        workspacePath: join(repoDir, 'removed-a0'),
      })
      store.createAgent({
        id: 'a2',
        runId,
        parentId: 'a0',
        depth: 1,
        role: 'worker',
        profileName: 'codex',
        harness: 'codex',
        hypothesis: 'Child fix',
        angle: 'Direct patch',
        status: 'completed',
        workspacePath: join(repoDir, 'removed-a2'),
      })
      const prop = store.createProposal({
        id: 'prop-a2',
        runId,
        agentId: 'a0',
        sourceAgentId: 'a2',
        summary: 'Promoted a2 directly',
      })
      store.setRunWinnerProposal(runId, prop.id)

      const resultDir = join(runDir.runDir, 'result')
      mkdirSync(resultDir, { recursive: true })
      writeFileSync(
        join(resultDir, WINNER_PATCH_FILENAME),
        [
          'diff --git a/app.ts b/app.ts',
          'index 111..222 100644',
          '--- a/app.ts',
          '+++ b/app.ts',
          '@@ -1 +1 @@',
          '-export const value = 1',
          '+export const value = 99',
          '',
        ].join('\n'),
        'utf8',
      )

      const res = await inspectBranchDiffPeek({
        store,
        runId,
        agentId: 'a2',
        runDir,
      })
      expect(res.kind).toBe('patch')
      expect(res.fallbackSource).toBe('winner-patch')
      expect(res.summary?.filesChanged).toBe(1)
      expect(res.patch).toContain('+export const value = 99')

      // Peeking Lead a0 (isDeliverable: false) must NOT return a2's saved winner.patch
      const leadPeek = await inspectBranchDiffPeek({
        store,
        runId,
        agentId: 'a0',
        isDeliverable: false,
        runDir,
      })
      expect(leadPeek.kind).toBe('unavailable')
      expect(leadPeek.fallbackSource).toBeUndefined()
      expect(leadPeek.patch).toBeUndefined()
      expect(leadPeek.notice).toContain('not on disk')
    } finally {
      store.close()
    }
  })
})
