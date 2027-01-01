import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SprawlToolService } from '@/mcp/tool-service'
import {
  collectComposedSourceBranches,
  LEAD_COORDINATOR_AGENT_ID,
  SprawlStore,
} from '@/store/index'
import {
  createWorkspaceManager,
  detectWorkspace,
  runGit,
  SHARED_SYMLINK_NAME,
} from '@/workspace/index'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function initGitRepo(): Promise<string> {
  const repoDir = await makeTempDir('sprawl-branch-tools-git-')
  await runGit(['init', '-b', 'main'], { cwd: repoDir })
  await runGit(['config', 'user.name', 'Test User'], { cwd: repoDir })
  await runGit(['config', 'user.email', 'test@example.com'], { cwd: repoDir })
  await writeFile(
    join(repoDir, 'math.ts'),
    ['export function add(a: number, b: number): number {', '  return a - b', '}', ''].join('\n'),
    'utf8',
  )
  await writeFile(join(repoDir, 'README.md'), '# Demo Project\n\nInitial version.\n', 'utf8')
  await runGit(['add', '.'], { cwd: repoDir })
  await runGit(['commit', '-m', 'initial'], { cwd: repoDir })
  return repoDir
}

afterEach(async () => {
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('inspect_branch & cherry_pick_branch multi-branch composition', () => {
  it('supports git worktree inspection (including uncommitted edits), composing a1 fix + a2 tests into a0, atomic conflict abort, gating, and SQLite provenance', async () => {
    const repoDir = await initGitRepo()
    const detection = await detectWorkspace(repoDir, { workspaceMode: 'worktree' })
    expect(detection.workspaceMode).toBe('worktree')
    if (detection.workspaceMode !== 'worktree') {
      throw new Error('Expected worktree detection')
    }

    const runId = 'run-wt-compose'
    const runDir = join(repoDir, '.sprawl', 'runs', runId)
    const manager = createWorkspaceManager({ runId, detection, runDir })
    await manager.init()

    const a0Ws = await manager.createRootWorkspace(LEAD_COORDINATOR_AGENT_ID)
    const [a1Ws, a2Ws] = await manager.createChildWorkspaces(LEAD_COORDINATOR_AGENT_ID, [
      'a1',
      'a2',
    ])
    if (!a1Ws || !a2Ws) {
      throw new Error('Expected child workspaces')
    }
    const [a11Ws] = await manager.createChildWorkspaces('a1', ['a1.1'])
    if (!a11Ws) {
      throw new Error('Expected grandchild workspace')
    }

    const store = SprawlStore.open(join(runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: runId,
      prompt: 'Fix add() and write tests',
      mode: 'repo',
      workspaceMode: 'worktree',
      rootPath: detection.rootPath,
      baseCommit: detection.baseCommit,
      branchFactor: 2,
      maxDepth: 3,
      maxAgents: 10,
      maxConcurrent: 4,
    })

    store.createAgent({
      id: LEAD_COORDINATOR_AGENT_ID,
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead orchestrator',
      angle: 'Coordinate and compose',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: a0Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'Fix add bug in math.ts',
      angle: 'Implementation fix',
      profileName: 'codex',
      harness: 'codex',
      status: 'completed',
      workspacePath: a1Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'Add comprehensive math unit tests',
      angle: 'Test suite',
      profileName: 'agy',
      harness: 'agy',
      status: 'completed',
      workspacePath: a2Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: 'a1',
      depth: 2,
      hypothesis: 'Add overflow guard note',
      angle: 'Edge case audit',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: a11Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })

    // Child a1 fixes math.ts (uncommitted edit!) + writes an extra scratch file
    await writeFile(
      join(a1Ws.path, 'math.ts'),
      ['export function add(a: number, b: number): number {', '  return a + b', '}', ''].join('\n'),
      'utf8',
    )
    await writeFile(join(a1Ws.path, 'a1-notes.txt'), 'scratch note\n', 'utf8')

    // Child a2 adds math.test.ts (untracked file!) AND edits math.ts differently (conflict test!)
    await writeFile(
      join(a2Ws.path, 'math.test.ts'),
      'import { add } from "./math"\nconsole.assert(add(2, 3) === 5)\n',
      'utf8',
    )
    await writeFile(
      join(a2Ws.path, 'math.ts'),
      [
        'export function add(a: number, b: number): number {',
        '  return Number(a) + Number(b)',
        '}',
        '',
      ].join('\n'),
      'utf8',
    )

    // Grandchild a1.1 adds edge-case doc
    await writeFile(join(a11Ws.path, 'edge-cases.md'), '# Edge Cases\n', 'utf8')

    const onCherryPicked = vi.fn()
    const inProcessService = new SprawlToolService({
      store,
      callbacks: {
        inspectAgentDiff: (id) => manager.inspectAgentDiff(id),
        inspectAgentPatch: (id, opts) => manager.inspectAgentPatch(id, opts),
        applyPatchToAgentWorkspace: (id, patch, opts) =>
          manager.applyPatchToAgentWorkspace(id, patch, opts),
        onBranchCherryPicked: onCherryPicked,
      },
    })

    // 1. Gating: sibling/self/parent access is denied; ancestor over descendant is allowed
    const a1Active = store.createAgent({
      id: 'a3',
      runId: run.id,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'Active sibling branch',
      angle: 'Audit sibling gating',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: a2Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    await expect(
      inProcessService.inspectBranch({ runId: run.id, agentId: a1Active.id }, { agent_id: 'a1' }),
    ).rejects.toMatchObject({ code: 'OWNERSHIP_VIOLATION' })
    await expect(
      inProcessService.inspectBranch(
        { runId: run.id, agentId: a1Active.id },
        { agent_id: LEAD_COORDINATOR_AGENT_ID },
      ),
    ).rejects.toMatchObject({ code: 'OWNERSHIP_VIOLATION' })
    await expect(
      inProcessService.cherryPickBranch(
        { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
        { source_agent_id: LEAD_COORDINATOR_AGENT_ID },
      ),
    ).rejects.toMatchObject({ code: 'OWNERSHIP_VIOLATION' })
    // Terminal caller (a1 is completed) is rejected
    await expect(
      inProcessService.inspectBranch({ runId: run.id, agentId: 'a1' }, { agent_id: 'a1.1' }),
    ).rejects.toMatchObject({ code: 'AGENT_NOT_ACTIVE' })

    // 2. a0 inspects a1 stat_only (reusing inspectAgentDiff) and full bounded patch
    const statRes = await inProcessService.inspectBranch(
      { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      { agent_id: 'a1', stat_only: true },
    )
    expect(statRes.workspaceMode).toBe('worktree')
    if (statRes.workspaceMode !== 'worktree') throw new Error('expected worktree')
    expect(statRes.patch).toBeNull()
    expect(statRes.diffStats.changedFiles.toSorted()).toEqual(['a1-notes.txt', 'math.ts'])

    const patchRes = await inProcessService.inspectBranch(
      { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      { agent_id: 'a1', paths: ['math.ts'], max_bytes: 120 },
    )
    if (patchRes.workspaceMode !== 'worktree') throw new Error('expected worktree')
    expect(patchRes.diffStats.changedFiles).toEqual(['math.ts'])
    expect(patchRes.patch).toContain('math.ts')
    expect(patchRes.truncated).toBe(true)

    // 3. a0 dry-runs cherry-picking math.ts from a1 (no files written, no provenance event yet)
    const dryRes = await inProcessService.cherryPickBranch(
      { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      { source_agent_id: 'a1', paths: ['math.ts'], dry_run: true },
    )
    expect(dryRes).toMatchObject({
      applied: false,
      dryRun: true,
      conflict: false,
      appliedPaths: ['math.ts'],
    })
    expect(await readFile(join(a0Ws.path, 'math.ts'), 'utf8')).toContain('return a - b')
    expect(collectComposedSourceBranches(store, run.id, LEAD_COORDINATOR_AGENT_ID)).toEqual([])

    // 4. a0 cherry-picks math.ts from a1 -> cleanly applied into a0's worktree
    const pickA1 = await inProcessService.cherryPickBranch(
      { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      { source_agent_id: 'a1', paths: ['math.ts'] },
    )
    expect(pickA1).toMatchObject({
      applied: true,
      dryRun: false,
      conflict: false,
      appliedPaths: ['math.ts'],
    })
    expect(await readFile(join(a0Ws.path, 'math.ts'), 'utf8')).toContain('return a + b')
    expect(onCherryPicked).toHaveBeenCalledTimes(1)

    // 5. a0 attempts to cherry-pick ALL of a2 (which includes conflicting math.ts + new math.test.ts)
    //    -> Atomic git apply --check MUST abort cleanly without creating math.test.ts or dirtying math.ts!
    const conflictRes = await inProcessService.cherryPickBranch(
      { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      { source_agent_id: 'a2' },
    )
    expect(conflictRes).toMatchObject({
      applied: false,
      conflict: true,
      appliedPaths: [],
    })
    expect(conflictRes.conflictingPaths).toContain('math.ts')
    expect(conflictRes.conflictingHunks.length).toBeGreaterThan(0)
    // Verify a0's worktree was NOT dirtied: math.ts is still a1's version and math.test.ts does NOT exist
    expect(await readFile(join(a0Ws.path, 'math.ts'), 'utf8')).toContain('return a + b')
    await expect(readFile(join(a0Ws.path, 'math.test.ts'), 'utf8')).rejects.toThrow()

    // 6. Out-of-process (SQLite-only, NO WorkspaceManager callbacks) service cherry-picks math.test.ts from a2!
    const statelessService = new SprawlToolService({ store })
    const pickA2 = await statelessService.cherryPickBranch(
      { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      { source_agent_id: 'a2', paths: ['math.test.ts'] },
    )
    expect(pickA2).toMatchObject({
      applied: true,
      conflict: false,
      appliedPaths: ['math.test.ts'],
    })
    expect(await readFile(join(a0Ws.path, 'math.test.ts'), 'utf8')).toContain('add(2, 3) === 5')

    // 7. Verify SQLite provenance events and ordered deduplicated composition list
    expect(collectComposedSourceBranches(store, run.id, LEAD_COORDINATOR_AGENT_ID)).toEqual([
      'a1',
      'a2',
    ])
    const events = store.listEvents(run.id, { kind: 'branch_cherry_picked' })
    expect(events).toHaveLength(2)
    expect(events[0]?.payload).toMatchObject({
      sourceAgentId: 'a1',
      targetAgentId: 'a0',
      paths: ['math.ts'],
    })
    expect(events[1]?.payload).toMatchObject({
      sourceAgentId: 'a2',
      targetAgentId: 'a0',
      paths: ['math.test.ts'],
    })
  })

  it('supports non-git sandbox mode composition, binary skipping, .sprawl-shared ignoring, and atomic overwrite conflict detection', async () => {
    const projectDir = await makeTempDir('sprawl-branch-tools-sandbox-')
    await writeFile(join(projectDir, 'seed.txt'), 'initial seed\n', 'utf8')

    const detection = await detectWorkspace(projectDir, { workspaceMode: 'sandbox' })
    expect(detection.workspaceMode).toBe('sandbox')
    const runId = 'run-sandbox-compose'
    const runDir = join(projectDir, '.sprawl', 'runs', runId)
    const manager = createWorkspaceManager({ runId, detection, runDir })
    await manager.init()

    const a0Ws = await manager.createRootWorkspace(LEAD_COORDINATOR_AGENT_ID)
    const [a1Ws, a2Ws] = await manager.createChildWorkspaces(LEAD_COORDINATOR_AGENT_ID, [
      'a1',
      'a2',
    ])
    if (!a1Ws || !a2Ws) throw new Error('Expected sandboxes')

    const store = SprawlStore.open(join(runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: runId,
      prompt: 'Draft report and benchmarks',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: projectDir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 3,
    })

    store.createAgent({
      id: LEAD_COORDINATOR_AGENT_ID,
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Compose',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: a0Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'Write findings memo',
      angle: 'Memo',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: a1Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'Write benchmark table',
      angle: 'Benchmarks',
      profileName: 'codex',
      harness: 'codex',
      status: 'completed',
      workspacePath: a2Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })

    // Seed shared file to verify .sprawl-shared is ignored
    await writeFile(join(manager.directories.sharedDir, 'global-scratch.txt'), 'ignore\n', 'utf8')
    // Ensure .sprawl-shared exists in a1
    if (
      !(await readFile(join(a1Ws.path, SHARED_SYMLINK_NAME, 'global-scratch.txt')).catch(
        () => null,
      ))
    ) {
      await symlink(
        manager.directories.sharedDir,
        join(a1Ws.path, SHARED_SYMLINK_NAME),
        'dir',
      ).catch(() => {})
    }

    await writeFile(join(a0Ws.path, 'seed.txt'), 'a0 modified seed\n', 'utf8')
    await writeFile(join(a1Ws.path, 'memo.md'), '# Memo from a1\n', 'utf8')
    await writeFile(join(a1Ws.path, 'diagram.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]))
    await writeFile(join(a2Ws.path, 'seed.txt'), 'a2 conflicting seed\n', 'utf8')
    await writeFile(join(a2Ws.path, 'bench.csv'), 'metric,val\nops,42\n', 'utf8')

    // Test via stateless service (same code path as out-of-process sprawl-ctl)
    const service = new SprawlToolService({ store })

    const inspectedA1 = await service.inspectBranch(
      { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      { agent_id: 'a1' },
    )
    expect(inspectedA1.workspaceMode).toBe('sandbox')
    if (inspectedA1.workspaceMode !== 'sandbox') throw new Error('expected sandbox')
    expect(inspectedA1.files.map((f) => f.path)).toEqual(['diagram.png', 'memo.md'])
    expect(inspectedA1.skippedBinaryPaths).toEqual(['diagram.png'])
    expect(inspectedA1.previews.map((p) => p.path)).toEqual(['memo.md'])

    const pickA1 = await service.cherryPickBranch(
      { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      { source_agent_id: 'a1', paths: ['memo.md'] },
    )
    expect(pickA1).toMatchObject({ applied: true, conflict: false, appliedPaths: ['memo.md'] })

    const conflictA2 = await service.cherryPickBranch(
      { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      { source_agent_id: 'a2' },
    )
    expect(conflictA2).toMatchObject({
      applied: false,
      conflict: true,
      conflictingPaths: ['seed.txt'],
    })
    await expect(readFile(join(a0Ws.path, 'bench.csv'), 'utf8')).rejects.toThrow()

    const forceA2 = await service.cherryPickBranch(
      { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      { source_agent_id: 'a2', overwrite: true },
    )
    expect(forceA2).toMatchObject({
      applied: true,
      conflict: false,
      appliedPaths: ['bench.csv', 'seed.txt'],
    })
    expect(await readFile(join(a0Ws.path, 'seed.txt'), 'utf8')).toBe('a2 conflicting seed\n')
    expect(collectComposedSourceBranches(store, run.id, LEAD_COORDINATOR_AGENT_ID)).toEqual([
      'a1',
      'a2',
    ])
  })

  it('handles shared mode gracefully without ever throwing GIT_ERROR', async () => {
    const projectDir = await makeTempDir('sprawl-branch-tools-shared-')
    const runId = 'run-shared-compose'
    const runDir = join(projectDir, '.sprawl', 'runs', runId)
    const a1SharedDir = join(runDir, 'shared', 'a1')
    const a0SharedDir = join(runDir, 'shared', LEAD_COORDINATOR_AGENT_ID)
    await mkdir(a1SharedDir, { recursive: true })
    await mkdir(a0SharedDir, { recursive: true })

    await writeFile(join(projectDir, 'deliverable.md'), 'Shared deliverable in place\n', 'utf8')
    await writeFile(join(a1SharedDir, 'notes.md'), 'a1 research notes\n', 'utf8')

    const store = SprawlStore.open(join(runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: runId,
      prompt: 'Shared workspace research',
      mode: 'non-repo',
      workspaceMode: 'shared',
      rootPath: projectDir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })

    store.createAgent({
      id: LEAD_COORDINATOR_AGENT_ID,
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Shared lead',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: projectDir,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'Investigate',
      angle: 'Research',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: projectDir,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createProposal({
      runId: run.id,
      agentId: 'a1',
      summary: 'Produced deliverable.md',
      artifacts: ['deliverable.md'],
    })

    const service = new SprawlToolService({ store })

    const inspected = await service.inspectBranch(
      { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      { agent_id: 'a1' },
    )
    expect(inspected.workspaceMode).toBe('shared')
    if (inspected.workspaceMode !== 'shared') throw new Error('expected shared')
    expect(inspected.sharedInPlace).toBe(true)
    expect(inspected.files.map((f) => f.path)).toEqual(['notes.md', 'deliverable.md'])

    // Copy from $SPRAWL_AGENT_SHARED_DIR
    const copiedShared = await service.cherryPickBranch(
      { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      { source_agent_id: 'a1', paths: ['notes.md'] },
    )
    expect(copiedShared).toMatchObject({
      applied: true,
      sharedInPlace: false,
      appliedPaths: ['notes.md'],
    })
    expect(await readFile(join(a0SharedDir, 'notes.md'), 'utf8')).toBe('a1 research notes\n')

    // Shared workspace file reports sharedInPlace cleanly without GIT_ERROR
    const inPlace = await service.cherryPickBranch(
      { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      { source_agent_id: 'a1', paths: ['deliverable.md'] },
    )
    expect(inPlace).toMatchObject({
      applied: false,
      sharedInPlace: true,
      conflict: false,
    })
  })

  it('resolves caller fork snapshot base in worktree mode for ancestor parents, multi-wave a0 composition, committed parents, and post-spawn conflict detection (in-process & stateless)', async () => {
    const repoDir = await initGitRepo()
    const detection = await detectWorkspace(repoDir, { workspaceMode: 'worktree' })
    if (detection.workspaceMode !== 'worktree') {
      throw new Error('Expected worktree detection')
    }

    const runId = 'run-wt-fork-base'
    const runDir = join(repoDir, '.sprawl', 'runs', runId)
    const manager = createWorkspaceManager({ runId, detection, runDir })
    await manager.init()

    const a0Ws = await manager.createRootWorkspace(LEAD_COORDINATOR_AGENT_ID)
    const [a1Ws] = await manager.createChildWorkspaces(LEAD_COORDINATOR_AGENT_ID, ['a1'])
    if (!a1Ws) throw new Error('Expected a1 workspace')

    const store = SprawlStore.open(join(runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: runId,
      prompt: 'Multi-wave and ancestor composition regression test',
      mode: 'repo',
      workspaceMode: 'worktree',
      rootPath: detection.rootPath,
      baseCommit: detection.baseCommit,
      branchFactor: 2,
      maxDepth: 3,
      maxAgents: 10,
      maxConcurrent: 4,
    })

    store.createAgent({
      id: LEAD_COORDINATOR_AGENT_ID,
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Compose',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: a0Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'Parent branch editing core.ts',
      angle: 'Core',
      profileName: 'codex',
      harness: 'codex',
      status: 'running',
      workspacePath: a1Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const inProcessService = new SprawlToolService({
      store,
      callbacks: {
        inspectAgentDiff: (id) => manager.inspectAgentDiff(id),
        inspectAgentPatch: (id, opts) => manager.inspectAgentPatch(id, opts),
        applyPatchToAgentWorkspace: (id, patch, opts) =>
          manager.applyPatchToAgentWorkspace(id, patch, opts),
      },
    })
    const statelessService = new SprawlToolService({ store })

    // Scenario (i): Ancestor parent a1 edits core.ts (uncommitted), then spawns a1.1 -> a1.1 adds helper.ts
    await writeFile(join(a1Ws.path, 'core.ts'), 'export const core = "from-a1"\n', 'utf8')
    const [a11Ws] = await manager.createChildWorkspaces('a1', ['a1.1'])
    if (!a11Ws) throw new Error('Expected a1.1 workspace')
    store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: 'a1',
      depth: 2,
      hypothesis: 'Add helper.ts on top of a1',
      angle: 'Helper',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: a11Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    await writeFile(join(a11Ws.path, 'helper.ts'), 'export const helper = 42\n', 'utf8')

    // a1 cherry-picks a1.1 WITHOUT paths filter -> must NOT spuriously conflict on a1's own core.ts!
    const pickA11 = await inProcessService.cherryPickBranch(
      { runId: run.id, agentId: 'a1' },
      { source_agent_id: 'a1.1' },
    )
    expect(pickA11).toMatchObject({
      applied: true,
      conflict: false,
      appliedPaths: ['helper.ts'],
    })
    expect(await readFile(join(a1Ws.path, 'core.ts'), 'utf8')).toBe(
      'export const core = "from-a1"\n',
    )
    expect(await readFile(join(a1Ws.path, 'helper.ts'), 'utf8')).toBe('export const helper = 42\n')

    // True post-spawn conflict detection: a1 edits README.md AFTER spawning a1.2, and a1.2 also edits README.md
    const [a12Ws] = await manager.createChildWorkspaces('a1', ['a1.2'])
    if (!a12Ws) throw new Error('Expected a1.2 workspace')
    store.createAgent({
      id: 'a1.2',
      runId: run.id,
      parentId: 'a1',
      depth: 2,
      hypothesis: 'Conflicting README edit',
      angle: 'Docs',
      profileName: 'agy',
      harness: 'agy',
      status: 'completed',
      workspacePath: a12Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    await writeFile(join(a1Ws.path, 'README.md'), '# Demo Project\n\na1 post-spawn edit.\n', 'utf8')
    await writeFile(
      join(a12Ws.path, 'README.md'),
      '# Demo Project\n\na1.2 conflict edit.\n',
      'utf8',
    )
    await writeFile(join(a12Ws.path, 'extra.txt'), 'must not leak on conflict\n', 'utf8')

    const postSpawnConflict = await inProcessService.cherryPickBranch(
      { runId: run.id, agentId: 'a1' },
      { source_agent_id: 'a1.2' },
    )
    expect(postSpawnConflict).toMatchObject({
      applied: false,
      conflict: true,
    })
    expect(postSpawnConflict.conflictingPaths).toContain('README.md')
    await expect(readFile(join(a1Ws.path, 'extra.txt'), 'utf8')).rejects.toThrow()

    // Scenario (ii): Multi-wave a0 composition: a0 cherry-picks a1 (core.ts + helper.ts),
    // then spawns wave-2 a2 (snapshot of dirty a0), a2 adds wave2.test.ts -> a0 cherry-picks a2 cleanly!
    const pickWave1 = await inProcessService.cherryPickBranch(
      { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      { source_agent_id: 'a1', paths: ['core.ts', 'helper.ts'] },
    )
    expect(pickWave1).toMatchObject({
      applied: true,
      conflict: false,
      appliedPaths: ['core.ts', 'helper.ts'],
    })

    const [a2Ws] = await manager.createChildWorkspaces(LEAD_COORDINATOR_AGENT_ID, ['a2'])
    if (!a2Ws) throw new Error('Expected wave-2 a2 workspace')
    store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'Wave 2 tests on top of composed a0',
      angle: 'Verification tests',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: a2Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    await writeFile(
      join(a2Ws.path, 'wave2.test.ts'),
      'import { core } from "./core"\nconsole.assert(core === "from-a1")\n',
      'utf8',
    )

    // Test out-of-process stateless service (same path as sprawl-ctl) on wave-2 a2!
    const pickWave2 = await statelessService.cherryPickBranch(
      { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      { source_agent_id: 'a2' },
    )
    expect(pickWave2).toMatchObject({
      applied: true,
      conflict: false,
      appliedPaths: ['wave2.test.ts'],
    })
    expect(await readFile(join(a0Ws.path, 'wave2.test.ts'), 'utf8')).toContain('core === "from-a1"')

    // Scenario (iii): Parent commits cleanly before spawning child -> merge-base avoids replaying parent's commit
    await runGit(['add', 'core.ts', 'helper.ts', 'wave2.test.ts'], { cwd: a0Ws.path })
    await runGit(['commit', '-m', 'a0 commits wave1+wave2'], { cwd: a0Ws.path })
    const [a3Ws] = await manager.createChildWorkspaces(LEAD_COORDINATOR_AGENT_ID, ['a3'])
    if (!a3Ws) throw new Error('Expected wave-3 a3 workspace')
    store.createAgent({
      id: 'a3',
      runId: run.id,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'Wave 3 docs on top of clean committed a0',
      angle: 'Docs',
      profileName: 'agy',
      harness: 'agy',
      status: 'completed',
      workspacePath: a3Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    await writeFile(join(a3Ws.path, 'CHANGELOG.md'), '# Changelog\n- composed\n', 'utf8')

    const pickWave3 = await inProcessService.cherryPickBranch(
      { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      { source_agent_id: 'a3' },
    )
    expect(pickWave3).toMatchObject({
      applied: true,
      conflict: false,
      appliedPaths: ['CHANGELOG.md'],
    })
    expect(await readFile(join(a0Ws.path, 'CHANGELOG.md'), 'utf8')).toContain('- composed')
    expect(collectComposedSourceBranches(store, run.id, LEAD_COORDINATOR_AGENT_ID)).toEqual([
      'a1',
      'a2',
      'a3',
    ])
  })
})
