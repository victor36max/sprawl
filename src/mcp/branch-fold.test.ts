import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCtl } from '@/cli/ctl-core'
import { formatBranchFoldCard, SprawlToolService, type HarnessPoolProfile } from '@/mcp/index'
import { MessageRouter } from '@/orchestrator/router'
import { SprawlStore } from '@/store/index'
import { detectWorkspace, WorkspaceManager } from '@/workspace/index'

const TEST_POOL: readonly HarnessPoolProfile[] = [
  { name: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
  { name: 'pi-default', harness: 'pi', model: 'claude-sonnet-4' },
]

const tempDirs: string[] = []
const openStores: SprawlStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(dir: string): string {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'test@sprawl.local'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'Sprawl Test'], { cwd: dir, stdio: 'pipe' })
  writeFileSync(join(dir, 'app.ts'), 'export const value = 1\n', 'utf8')
  writeFileSync(join(dir, 'README.md'), '# Demo\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'initial'], { cwd: dir, stdio: 'pipe' })
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
}

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('mcp/branch-fold across worktree, sandbox, and shared modes', () => {
  it('generates a Branch Fold card with git diffstat in worktree mode (both callback and sprawl-ctl fallback) and folds raw cohort chatter from parent wake digests', async () => {
    const repoDir = makeTempDir('sprawl-fold-worktree-')
    initGitRepo(repoDir)
    const detection = await detectWorkspace(repoDir, { workspaceMode: 'worktree' })
    const wm = new WorkspaceManager({ runId: 'run-fold-wt', detection })
    await wm.init()

    const dbPath = join(wm.directories.runDir, 'state.db')
    const store = SprawlStore.open(dbPath)
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'run-fold-wt',
      prompt: 'Fix cache bug across branches',
      mode: detection.mode,
      workspaceMode: 'worktree',
      rootPath: detection.rootPath,
      baseCommit: detection.baseCommit,
      branchFactor: 3,
      maxDepth: 3,
      maxAgents: 10,
      maxConcurrent: 4,
    })

    const a0Ws = await wm.createRootWorkspace('a0')
    const a1Ws = await wm.createChildWorkspace('a0', 'a1')
    const a11Ws = await wm.createChildWorkspace('a1', 'a1.1')
    const a2Ws = await wm.createChildWorkspace('a0', 'a2')

    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Root lead',
      angle: 'Coordinate',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: a0Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.setChannelOwner(channels.rootScoped.id, a0.id)

    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Fix eviction race condition',
      angle: 'Atomic LRU lock-free epoch',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'running',
      workspacePath: a1Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Unrelated sibling track',
      angle: 'Benchmark memory pressure',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: a2Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const cohortA1 = store.createScopedChannelForParent(run.id, a1.id)
    const a11 = store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: a1.id,
      depth: 2,
      hypothesis: 'Sub-task verifying eviction boundary',
      angle: 'Unit repro test',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: a11Ws.path,
      scopedChannelId: cohortA1.id,
    })

    // Raw intermediate chatter posted while a0 is sleeping
    const rawRootChatter = store.postChannelMessage({
      runId: run.id,
      channelId: channels.rootScoped.id,
      senderAgentId: a1.id,
      senderLabel: 'a1 (pi-default)',
      body: 'WIP raw chatter: inspecting cache lines...',
    })
    const rawCohortChatter = store.postChannelMessage({
      runId: run.id,
      channelId: cohortA1.id,
      senderAgentId: a11.id,
      senderLabel: 'a1.1 (pi-default)',
      body: 'WIP sub-cohort chatter inside #cohort-a1',
    })

    // Make real edits in a1's worktree (modified + untracked new file)
    writeFileSync(
      join(a1Ws.path, 'app.ts'),
      'export const value = 42\nexport const fixed = true\n',
      'utf8',
    )
    writeFileSync(join(a1Ws.path, 'eviction.test.ts'), 'export const testPassed = true\n', 'utf8')

    const wokenIds: string[] = []
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => wokenIds.push(req.agentId),
    })

    const postedEvents: Array<{
      readonly channelName: string
      readonly wakeIds: readonly string[]
    }> = []
    const service = new SprawlToolService({
      store,
      harnessPool: TEST_POOL,
      callbacks: {
        inspectAgentDiff: (agentId) => wm.inspectAgentDiff(agentId),
        onMessagePosted: (event) => {
          postedEvents.push({
            channelName: event.channel.name,
            wakeIds: event.wakeCandidateAgentIds,
          })
          router.routeMessagePosted({
            channel: event.channel,
            message: event.message,
            senderAgentId: event.agentId,
          })
        },
      },
    })

    const res = await service.completeBranch(
      { runId: run.id, agentId: a1.id },
      {
        summary: 'Fixed eviction race and added regression test',
        artifacts: ['app.ts', 'eviction.test.ts', 'app.ts'],
        publish: true,
      },
    )

    expect(res.alreadyCompleted).toBe(false)
    expect(res.artifacts).toEqual(['app.ts', 'eviction.test.ts'])
    expect(res.published).toBe(true)
    expect(res.foldedMessageCount).toBe(2)
    expect(res.workspaceSummary).toMatchObject({
      workspaceMode: 'worktree',
      filesChanged: 2,
    })
    expect(res.workspaceSummary?.changedFiles).toEqual(
      expect.arrayContaining(['app.ts', 'eviction.test.ts']),
    )

    // Fold card posted to #root AND #findings
    expect(res.foldMessage).not.toBeNull()
    expect(res.foldMessage?.body).toContain('[Branch Fold] a1 (completed)')
    expect(res.foldMessage?.body).toContain('Fixed eviction race and added regression test')
    expect(res.foldMessage?.body).toContain('Artifacts: app.ts, eviction.test.ts')
    expect(res.foldMessage?.body).toContain('Changes (worktree): 2 file(s)')
    expect(res.foldMessage?.body).toContain('Folded subtree (2): a1, a1.1')
    expect(res.publishedFindingsMessage).not.toBeNull()
    expect(res.publishedFindingsMessage?.channelId).toBe(channels.findings.id)

    // Targeted wakeup rules: wakes parent a0, does NOT wake unrelated sleeping sibling a2
    expect(wokenIds).toContain('a0')
    expect(wokenIds).not.toContain('a2')
    expect(postedEvents.every((ev) => !ev.wakeIds.includes('a2'))).toBe(true)

    // Raw chatter in #root and #cohort-a1 is marked with metadata.foldedChildId while staying immutable in SQLite
    const allRootMsgs = store.listChannelMessages(run.id, channels.rootScoped.id)
    const foldedRootRow = allRootMsgs.find((m) => m.id === rawRootChatter.id)
    expect(foldedRootRow?.body).toBe('WIP raw chatter: inspecting cache lines...')
    expect(foldedRootRow?.metadata?.['foldedChildId']).toBe('a1')

    const allCohortMsgs = store.listChannelMessages(run.id, cohortA1.id)
    const foldedCohortRow = allCohortMsgs.find((m) => m.id === rawCohortChatter.id)
    expect(foldedCohortRow?.body).toBe('WIP sub-cohort chatter inside #cohort-a1')
    expect(foldedCohortRow?.metadata?.['foldedChildId']).toBe('a1')

    // Parent a0's wake digest receives ONLY the compact Branch Fold card, excluding raw folded chatter
    const digest = router.drainWakeDigest(a0.id)
    expect(digest.action).toBe('send_turn')
    if (digest.action === 'send_turn') {
      expect(digest.message).toContain('[Branch Fold] a1 (completed)')
      expect(digest.message).not.toContain('WIP raw chatter: inspecting cache lines...')
      expect(digest.message).not.toContain('WIP sub-cohort chatter inside #cohort-a1')
    }

    // Verify stateless sprawl-ctl fallback also computes real git diffstat in worktree mode
    writeFileSync(join(a2Ws.path, 'README.md'), '# Demo updated by a2\n', 'utf8')
    const ctlRes = await runCtl(
      [
        'complete-branch',
        '--summary',
        'Updated README benchmark notes',
        '--artifacts',
        'README.md',
        '--publish',
        '--json',
      ],
      {
        env: {
          SPRAWL_RUN_ID: run.id,
          SPRAWL_AGENT_ID: a2.id,
          SPRAWL_DB_PATH: dbPath,
        },
      },
    )
    expect(ctlRes.exitCode).toBe(0)
    const ctlJson: unknown = JSON.parse(ctlRes.stdout)
    expect(ctlJson).toMatchObject({
      ok: true,
      published: true,
      workspaceSummary: {
        workspaceMode: 'worktree',
        filesChanged: 1,
        changedFiles: ['README.md'],
      },
      foldMessage: {
        body: expect.stringContaining('Changes (worktree): 1 file(s)'),
      },
    })

    await wm.cleanupRunWorkspaces({ removeInternalRefs: true })
  })

  it('generates a Branch Fold card with created and modified files in sandbox mode', async () => {
    const rootDir = makeTempDir('sprawl-fold-sandbox-')
    writeFileSync(join(rootDir, 'seed.txt'), 'original seed\n', 'utf8')
    const detection = await detectWorkspace(rootDir, { workspaceMode: 'sandbox' })
    const wm = new WorkspaceManager({ runId: 'run-fold-sb', detection })
    await wm.init()

    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'run-fold-sb',
      prompt: 'Research analysis in sandbox',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: detection.rootPath,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 3,
    })

    const a0Ws = await wm.createRootWorkspace('a0')
    const a1Ws = await wm.createChildWorkspace('a0', 'a1')

    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead researcher',
      angle: 'Coordinate',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: a0Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.setChannelOwner(channels.rootScoped.id, a0.id)

    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Analyze cohort drivers',
      angle: 'Quantitative memo',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'running',
      workspacePath: a1Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })

    writeFileSync(join(a1Ws.path, 'seed.txt'), 'modified seed content\n', 'utf8')
    writeFileSync(join(a1Ws.path, 'memo.md'), '# Research Memo\nFindings here.\n', 'utf8')

    const service = new SprawlToolService({
      store,
      harnessPool: TEST_POOL,
      callbacks: {
        inspectAgentSandbox: (agentId, opts) => wm.inspectAgentSandbox(agentId, opts),
      },
    })

    const res = await service.completeBranch(
      { runId: run.id, agentId: a1.id },
      { summary: 'Completed quantitative memo', artifacts: ['memo.md'] },
    )

    expect(res.published).toBe(false)
    expect(res.publishedFindingsMessage).toBeNull()
    expect(res.workspaceSummary).toEqual({
      workspaceMode: 'sandbox',
      filesChanged: 2,
      changedFiles: ['memo.md', 'seed.txt'],
      createdFiles: ['memo.md'],
      modifiedFiles: ['seed.txt'],
    })
    expect(res.foldMessage?.body).toContain(
      'Changes (sandbox): 2 file(s) (1 created, 1 modified) — created: memo.md; modified: seed.txt',
    )
    expect(res.foldMessage?.body).toContain('Artifacts: memo.md')
  })

  it('gracefully no-ops workspace diff inspection in shared mode without invoking git', async () => {
    const rootDir = makeTempDir('sprawl-fold-shared-')
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'run-fold-shared',
      prompt: 'Shared mode branch fold',
      mode: 'non-repo',
      workspaceMode: 'shared',
      rootPath: rootDir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 3,
    })

    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Coordinate',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: rootDir,
      scopedChannelId: channels.rootScoped.id,
    })
    store.setChannelOwner(channels.rootScoped.id, a0.id)

    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Draft shared report',
      angle: 'Editorial synthesis',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'running',
      workspacePath: rootDir,
      scopedChannelId: channels.rootScoped.id,
    })

    const service = new SprawlToolService({
      store,
      harnessPool: TEST_POOL,
      callbacks: {
        inspectAgentDiff: () => {
          throw new Error('inspectAgentDiff must not be called in shared mode')
        },
        inspectAgentSandbox: () => {
          throw new Error('inspectAgentSandbox must not be called in shared mode')
        },
      },
    })

    const res = await service.completeBranch(
      { runId: run.id, agentId: a1.id },
      { summary: 'Drafted shared notes', artifacts: ['notes.md'] },
    )

    expect(res.workspaceSummary).toBeNull()
    expect(res.foldMessage).not.toBeNull()
    expect(res.foldMessage?.body).toContain('[Branch Fold] a1 (completed)')
    expect(res.foldMessage?.body).toContain('Summary: Drafted shared notes')
    expect(res.foldMessage?.body).toContain('Artifacts: notes.md')
    expect(res.foldMessage?.body).not.toContain('Changes (')
  })

  it('caps large file lists in formatted Branch Fold cards to stay compact', () => {
    const manyFiles = Array.from({ length: 15 }, (_, idx) => `src/file-${String(idx + 1)}.ts`)
    const card = formatBranchFoldCard({
      target: { id: 'a1', hypothesis: 'Refactor modules', angle: 'Clean split' },
      caller: { id: 'a0' },
      completedAgents: [{ id: 'a1' }],
      summary: null,
      artifacts: [],
      workspaceSummary: {
        workspaceMode: 'worktree',
        filesChanged: 15,
        insertions: 120,
        deletions: 45,
        changedFiles: manyFiles,
      },
    })
    expect(card).toContain('[Branch Fold] a1 (completed by a0)')
    expect(card).toContain('Summary: Completed branch a1.')
    expect(card).toContain('(+3 more)')
  })

  it('folds full subtree channels and parent-channel chatter even when descendants or target are already terminal', async () => {
    const rootDir = makeTempDir('sprawl-fold-terminal-subtree-')
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'run-fold-term',
      prompt: 'Fold full subtree with already-terminal members',
      mode: 'non-repo',
      workspaceMode: 'shared',
      rootPath: rootDir,
      branchFactor: 3,
      maxDepth: 3,
      maxAgents: 10,
      maxConcurrent: 4,
    })

    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Coord',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'running',
      workspacePath: rootDir,
      scopedChannelId: channels.rootScoped.id,
    })
    store.setChannelOwner(channels.rootScoped.id, a0.id)

    // Case 1: active target `a1` with an already-failed descendant `a1.1` that owns `#cohort-a1.1`
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Branch 1',
      angle: 'Angle 1',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'running',
      workspacePath: rootDir,
      scopedChannelId: channels.rootScoped.id,
    })
    const cohortA1 = store.createScopedChannelForParent(run.id, a1.id)
    const a11 = store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: a1.id,
      depth: 2,
      hypothesis: 'Sub-branch 1.1',
      angle: 'Angle 1.1',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'failed',
      workspacePath: rootDir,
      scopedChannelId: cohortA1.id,
    })
    const cohortA11 = store.createScopedChannelForParent(run.id, a11.id)

    const a11RootMsg = store.postChannelMessage({
      runId: run.id,
      channelId: channels.rootScoped.id,
      senderAgentId: a11.id,
      senderLabel: 'a1.1 (pi-default)',
      body: 'Earlier chatter from already-failed descendant in #root',
    })
    const a11CohortMsg = store.postChannelMessage({
      runId: run.id,
      channelId: cohortA11.id,
      senderAgentId: a11.id,
      senderLabel: 'a1.1 (pi-default)',
      body: 'Deep chatter inside #cohort-a1.1 owned by already-failed descendant',
    })

    // Case 2: already-failed target `a2` with an active child `a2.1` and `#cohort-a2` chatter
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Branch 2 (target failed, child active)',
      angle: 'Angle 2',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'failed',
      workspacePath: rootDir,
      scopedChannelId: channels.rootScoped.id,
    })
    const cohortA2 = store.createScopedChannelForParent(run.id, a2.id)
    const a21 = store.createAgent({
      id: 'a2.1',
      runId: run.id,
      parentId: a2.id,
      depth: 2,
      hypothesis: 'Sub-branch 2.1 still running',
      angle: 'Angle 2.1',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'running',
      workspacePath: rootDir,
      scopedChannelId: cohortA2.id,
    })
    const a2RootMsg = store.postChannelMessage({
      runId: run.id,
      channelId: channels.rootScoped.id,
      senderAgentId: a2.id,
      senderLabel: 'a2 (pi-default)',
      body: 'Earlier chatter from already-failed target a2 in #root',
    })
    const a2CohortMsg = store.postChannelMessage({
      runId: run.id,
      channelId: cohortA2.id,
      senderAgentId: a21.id,
      senderLabel: 'a2.1 (pi-default)',
      body: 'Chatter inside #cohort-a2 owned by already-failed target a2',
    })

    const service = new SprawlToolService({ store, harnessPool: TEST_POOL })

    // Complete a1 (with already-failed descendant a1.1)
    const res1 = await service.completeBranch(
      { runId: run.id, agentId: a1.id },
      { summary: 'Branch 1 wrapped up' },
    )
    expect(res1.foldedMessageCount).toBe(2)
    expect(
      store.listChannelMessages(run.id, channels.rootScoped.id).find((m) => m.id === a11RootMsg.id)
        ?.metadata?.['foldedChildId'],
    ).toBe(a1.id)
    expect(
      store.listChannelMessages(run.id, cohortA11.id).find((m) => m.id === a11CohortMsg.id)
        ?.metadata?.['foldedChildId'],
    ).toBe(a1.id)

    // Parent a0 completes a2 (target itself already failed, child a2.1 still running)
    const res2 = await service.completeBranch(
      { runId: run.id, agentId: a0.id },
      { child_agent_id: a2.id, summary: 'Branch 2 wrapped up by lead' },
    )
    expect(res2.completedAgents.map((a) => a.id)).toEqual([a21.id])
    expect(res2.foldedMessageCount).toBe(2)
    expect(
      store.listChannelMessages(run.id, channels.rootScoped.id).find((m) => m.id === a2RootMsg.id)
        ?.metadata?.['foldedChildId'],
    ).toBe(a2.id)
    expect(
      store.listChannelMessages(run.id, cohortA2.id).find((m) => m.id === a2CohortMsg.id)
        ?.metadata?.['foldedChildId'],
    ).toBe(a2.id)
  })
})
