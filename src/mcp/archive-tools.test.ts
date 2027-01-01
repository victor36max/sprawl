import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { McpToolError } from '@/mcp/types'
import { SprawlToolService } from '@/mcp/tool-service'
import { LEAD_COORDINATOR_AGENT_ID, SprawlStore } from '@/store/index'
import { detectWorkspace } from '@/workspace/detect'
import { runGit } from '@/workspace/git'
import { createWorkspaceManager } from '@/workspace/manager'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function initGitRepo(dir: string): Promise<void> {
  writeFileSync(join(dir, 'README.md'), '# test repo\n', 'utf8')
  writeFileSync(join(dir, 'ring.ts'), 'export const ring = 1\n', 'utf8')
  writeFileSync(join(dir, 'simd.ts'), 'export const simd = 1\n', 'utf8')
  await runGit(['init', '-b', 'main'], { cwd: dir })
  await runGit(['config', 'user.email', 'test@sprawl.local'], { cwd: dir })
  await runGit(['config', 'user.name', 'Sprawl Test'], { cwd: dir })
  await runGit(['add', '.'], { cwd: dir })
  await runGit(['commit', '-m', 'initial'], { cwd: dir })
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

describe('mcp/archive-tools & multi-cohort evolutionary crossover', () => {
  it('enforces a0 gating, captures git snapshot refs, supports seeded crossover inspect/cherry-pick, and rejects unknown seed_elite_ids', async () => {
    const repoDir = makeTempDir('sprawl-archive-git-')
    await initGitRepo(repoDir)

    const detection = await detectWorkspace(repoDir)
    expect(detection.workspaceMode).toBe('worktree')
    const wm = createWorkspaceManager({ runId: 'run-evo-git', detection })
    await wm.init()
    const a0Ws = await wm.createRootWorkspace(LEAD_COORDINATOR_AGENT_ID)

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'run-evo-git',
      prompt: 'Maximize ring buffer throughput across islands',
      mode: detection.mode,
      workspaceMode: detection.workspaceMode,
      rootPath: detection.rootPath,
      baseCommit: detection.baseCommit,
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 4,
    })

    const a0 = store.createAgent({
      id: LEAD_COORDINATOR_AGENT_ID,
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead orchestrator',
      angle: 'Coordinate evolutionary cohorts',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: a0Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const service = new SprawlToolService({
      store,
      harnessPool: [
        { name: 'claude-opus', harness: 'claude' },
        { name: 'codex-high', harness: 'codex' },
        { name: 'agy-pro', harness: 'agy' },
      ],
      callbacks: {
        createChildWorkspace: async (req) => {
          const ws = await wm.createChildWorkspace(req.parent.id, req.childId)
          return ws.path
        },
        cleanupChildWorkspace: async (req) => {
          await wm.removeAgentWorkspace(req.childId)
        },
        inspectAgentDiff: (agentId) => wm.inspectAgentDiff(agentId),
        inspectAgentPatch: (agentId, opts) => wm.inspectAgentPatch(agentId, opts),
        applyPatchToAgentWorkspace: (targetId, patch, opts) =>
          wm.applyPatchToAgentWorkspace(targetId, patch, opts),
        snapshotAgentWorkspace: (agentId) => wm.snapshotParent(agentId),
      },
    })

    // Cohort 1: spawn a1 (claude) and a2 (codex)
    const cohort1 = await service.spawnChildren(
      { runId: run.id, agentId: a0.id },
      {
        children: [
          {
            hypothesis: 'Implement cache-aligned lock-free ring cursor layout',
            angle: 'Memory ordering and padding optimization',
            profile: 'claude-opus',
          },
          {
            hypothesis: 'Vectorize batch drain using unrolled SIMD lanes',
            angle: 'Data-parallel batch throughput optimization',
            profile: 'codex-high',
          },
        ],
      },
    )
    const a1 = cohort1.children[0]!
    const a2 = cohort1.children[1]!
    store.transitionAgentStatus(a1.id, 'running')
    store.transitionAgentStatus(a2.id, 'running')

    // Distinct complementary edits in rival harness worktrees
    writeFileSync(join(a1.workspacePath, 'ring.ts'), 'export const ring = 420000\n', 'utf8')
    writeFileSync(join(a2.workspacePath, 'simd.ts'), 'export const simd = 390000\n', 'utf8')

    // Child a1 is denied record_elite
    await expect(
      service.recordElite(
        { runId: run.id, agentId: a1.id },
        {
          agent_id: a1.id,
          niche: 'lock-free-ring',
          summary: 'Unauthorized child write',
          evidence: 'Self-reported',
        },
      ),
    ).rejects.toMatchObject({ code: 'ROLE_PERMISSION_DENIED' })

    // Lead a0 records a1 via callback snapshot and a2 via stateless fallback service (testing both paths!)
    const e1Res = await service.recordElite(
      { runId: run.id, agentId: a0.id },
      {
        agent_id: a1.id,
        niche: 'lock-free-ring',
        summary: 'Cache-padded SPSC ring cursor layout',
        evidence: 'bench: 420k ops/s; vitest 18/18 pass',
        score: 420_000,
      },
    )
    expect(e1Res.snapshotCaptured).toBe(true)
    expect(e1Res.workspaceMode).toBe('worktree')
    expect(e1Res.elite.snapshotRef).toBe(`refs/sprawl/${run.id}/${a1.id}`)
    expect(e1Res.elite.harness).toBe('claude')
    expect(e1Res.elite.profileName).toBe('claude-opus')

    // Verify git ref points to a commit containing a1's uncommitted ring.ts edit
    const refContentA1 = await runGit(['show', `${e1Res.elite.snapshotRef}:ring.ts`], {
      cwd: repoDir,
    })
    expect(refContentA1.stdout.trim()).toBe('export const ring = 420000')

    // Stateless fallback service (no snapshotAgentWorkspace callback, matching sprawl-ctl)
    const statelessService = new SprawlToolService({ store })
    const e2Res = await statelessService.recordElite(
      { runId: run.id, agentId: a0.id },
      {
        agent_id: a2.id,
        niche: 'simd-vectorized',
        summary: 'Unrolled SIMD lane batch drain',
        evidence: 'bench: 390k ops/s; vitest 18/18 pass',
        score: 390_000,
      },
    )
    expect(e2Res.snapshotCaptured).toBe(true)
    expect(e2Res.elite.snapshotRef).toBe(`refs/sprawl/${run.id}/${a2.id}`)
    const refContentA2 = await runGit(['show', `${e2Res.elite.snapshotRef}:simd.ts`], {
      cwd: repoDir,
    })
    expect(refContentA2.stdout.trim()).toBe('export const simd = 390000')

    // list_elites is readable by both a0 and child agents
    const childList = service.listElites({ runId: run.id, agentId: a1.id })
    expect(childList.totalCount).toBe(2)
    expect(childList.elites.map((e) => e.niche)).toEqual(['simd-vectorized', 'lock-free-ring'])
    const filteredList = service.listElites(
      { runId: run.id, agentId: a0.id },
      { niche: 'lock-free-ring', limit: 1 },
    )
    expect(filteredList.elites).toHaveLength(1)
    expect(filteredList.elites[0]?.id).toBe(e1Res.elite.id)

    // Unknown seed_elite_ids fails fast BEFORE allocating workspaces
    await expect(
      service.spawnChildren(
        { runId: run.id, agentId: a0.id },
        {
          children: [
            {
              hypothesis: 'Try seeding from invalid archive id',
              angle: 'Validation check',
              seed_elite_ids: ['elite-doesnotexist'],
            },
          ],
        },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })

    // Cohort 2: spawn seeded Synthesizer (a3) + unseeded Explorer (a4)
    const cohort2 = await service.spawnChildren(
      { runId: run.id, agentId: a0.id },
      {
        children: [
          {
            kind: 'synthesizer',
            hypothesis: 'Combine cache-padded ring cursors with SIMD batch drain',
            angle: 'Cross-harness evolutionary crossover synthesis',
            profile: 'agy-pro',
            seed_elite_ids: [e1Res.elite.id, e2Res.elite.id],
          },
          {
            kind: 'explorer',
            hypothesis: 'Explore independent arena slab allocator without ring buffer',
            angle: 'Orthogonal slab memory architecture',
            profile: 'claude-opus',
          },
        ],
      },
    )
    const a3 = cohort2.children[0]!
    const a4 = cohort2.children[1]!
    store.transitionAgentStatus(a3.id, 'running')
    store.transitionAgentStatus(a4.id, 'running')

    // Seeded child a3 can inspect_branch and cherry_pick_branch from BOTH e1 (a1) and e2 (a2)
    const inspectedA1 = await service.inspectBranch(
      { runId: run.id, agentId: a3.id },
      { agent_id: a1.id },
    )
    expect(inspectedA1.workspaceMode).toBe('worktree')
    if (inspectedA1.workspaceMode === 'worktree') {
      expect(inspectedA1.diffStats.changedFiles).toEqual(['ring.ts'])
    }

    const pickA1 = await service.cherryPickBranch(
      { runId: run.id, agentId: a3.id },
      { source_agent_id: a1.id },
    )
    expect(pickA1.applied).toBe(true)
    const pickA2 = await service.cherryPickBranch(
      { runId: run.id, agentId: a3.id },
      { source_agent_id: a2.id },
    )
    expect(pickA2.applied).toBe(true)
    expect(readFileSync(join(a3.workspacePath, 'ring.ts'), 'utf8').trim()).toBe(
      'export const ring = 420000',
    )
    expect(readFileSync(join(a3.workspacePath, 'simd.ts'), 'utf8').trim()).toBe(
      'export const simd = 390000',
    )

    // Unseeded sibling a4 is STILL denied inspect_branch on a1
    await expect(
      service.inspectBranch({ runId: run.id, agentId: a4.id }, { agent_id: a1.id }),
    ).rejects.toMatchObject({ code: 'OWNERSHIP_VIOLATION' })

    // Lead a0 records crossover winner a3 replacing 'lock-free-ring' with parent_elite_ids lineage
    const e3Res = await service.recordElite(
      { runId: run.id, agentId: a0.id },
      {
        agent_id: a3.id,
        niche: 'lock-free-ring',
        summary: 'Crossover SPSC ring + SIMD batch drain',
        evidence: 'bench: 640k ops/s; vitest 24/24 pass',
        score: 640_000,
        parent_elite_ids: [e1Res.elite.id, e2Res.elite.id],
      },
    )
    expect(e3Res.replaced?.id).toBe(e1Res.elite.id)
    expect(e3Res.elite.parentEliteIds).toEqual([e1Res.elite.id, e2Res.elite.id])
    expect(e3Res.elite.snapshotRef).toBe(`refs/sprawl/${run.id}/${a3.id}`)
  })

  it('records sandbox paths cleanly in sandbox mode and agentSharedDir cleanly in shared mode', async () => {
    // 1. Sandbox mode
    const sandboxRoot = makeTempDir('sprawl-archive-sandbox-')
    writeFileSync(join(sandboxRoot, 'spec.md'), '# initial\n', 'utf8')
    const sbDetection = await detectWorkspace(sandboxRoot)
    expect(sbDetection.workspaceMode).toBe('sandbox')
    const sbWm = createWorkspaceManager({ runId: 'run-evo-sb', detection: sbDetection })
    const sbA0Ws = await sbWm.createRootWorkspace(LEAD_COORDINATOR_AGENT_ID)
    const sbA1Ws = await sbWm.createChildWorkspace(LEAD_COORDINATOR_AGENT_ID, 'a1')

    const sbStore = SprawlStore.open(join(sbWm.directories.runDir, 'state.db'))
    openStores.push(sbStore)
    const { run: sbRun, channels: sbCh } = sbStore.createRun({
      id: 'run-evo-sb',
      prompt: 'Design protocol',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: sandboxRoot,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    sbStore.createAgent({
      id: LEAD_COORDINATOR_AGENT_ID,
      runId: sbRun.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: sbA0Ws.path,
      scopedChannelId: sbCh.rootScoped.id,
    })
    sbStore.createAgent({
      id: 'a1',
      runId: sbRun.id,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'CRDT delta log',
      angle: 'State-based merge',
      profileName: 'claude',
      harness: 'claude',
      status: 'completed',
      workspacePath: sbA1Ws.path,
      scopedChannelId: sbCh.rootScoped.id,
    })

    const sbService = new SprawlToolService({ store: sbStore })
    const sbElite = await sbService.recordElite(
      { runId: sbRun.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      {
        agent_id: 'a1',
        niche: 'delta-crdt',
        summary: 'Delta-state CRDT sync memo',
        evidence: 'Reviewed convergence proofs in spec.md',
      },
    )
    expect(sbElite.workspaceMode).toBe('sandbox')
    expect(sbElite.snapshotCaptured).toBe(true)
    expect(sbElite.elite.snapshotRef).toBe(sbA1Ws.path)
    expect(sbElite.elite.score).toBeNull()

    // 2. Shared mode
    const sharedRoot = makeTempDir('sprawl-archive-shared-')
    const sharedRunDir = join(sharedRoot, '.sprawl', 'runs', 'run-evo-shared')
    const sharedAgentDir = join(sharedRunDir, 'shared', 'a1')
    mkdirSync(sharedAgentDir, { recursive: true })
    writeFileSync(join(sharedAgentDir, 'proposal.md'), '# Shared artifact\n', 'utf8')

    const shStore = SprawlStore.open(join(sharedRunDir, 'state.db'))
    openStores.push(shStore)
    const { run: shRun, channels: shCh } = shStore.createRun({
      id: 'run-evo-shared',
      prompt: 'Shared mode design',
      mode: 'non-repo',
      workspaceMode: 'shared',
      rootPath: sharedRoot,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    shStore.createAgent({
      id: LEAD_COORDINATOR_AGENT_ID,
      runId: shRun.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: sharedRoot,
      scopedChannelId: shCh.rootScoped.id,
    })
    shStore.createAgent({
      id: 'a1',
      runId: shRun.id,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'Shared artifact design',
      angle: 'Minimal patch',
      profileName: 'agy',
      harness: 'agy',
      status: 'completed',
      workspacePath: sharedRoot,
      scopedChannelId: shCh.rootScoped.id,
    })

    const shService = new SprawlToolService({ store: shStore })
    const shElite = await shService.recordElite(
      { runId: shRun.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      {
        agent_id: 'a1',
        niche: 'minimal-patch',
        summary: 'Minimal shared proposal',
        evidence: 'Verified proposal.md artifact',
      },
    )
    expect(shElite.workspaceMode).toBe('shared')
    expect(shElite.snapshotCaptured).toBe(true)
    expect(shElite.elite.snapshotRef).toBe(sharedAgentDir)

    // Unknown parent_elite_ids is rejected cleanly
    await expect(
      shService.recordElite(
        { runId: shRun.id, agentId: LEAD_COORDINATOR_AGENT_ID },
        {
          agent_id: 'a1',
          niche: 'minimal-patch',
          summary: 'Bad parent ref',
          evidence: 'Check',
          parent_elite_ids: ['elite-missing'],
        },
      ),
    ).rejects.toBeInstanceOf(McpToolError)
  })
})
