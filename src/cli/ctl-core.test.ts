import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { CTL_NAME, CTL_VERSION, formatCtlHelp, main, runCtl } from '@/cli/ctl-core'
import { ProposalEvaluator } from '@/orchestrator/evaluator'
import { ProfileHealthTracker } from '@/orchestrator/profile-health'
import { reconcileStoreEvents } from '@/orchestrator/recovery'
import { MessageRouter, type WakeRequest } from '@/orchestrator/router'
import { SwarmWatchdog } from '@/orchestrator/watchdog'
import { LEAD_COORDINATOR_AGENT_ID, SprawlStore } from '@/store/index'
import { createWorkspaceManager, detectWorkspace, runGit } from '@/workspace/index'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []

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

describe('ctl-core', () => {
  it('exposes side-effect-free ctl library helpers safe to bundle into cli.js', async () => {
    expect(formatCtlHelp()).toContain(`${CTL_NAME} ${CTL_VERSION}`)

    const version = await runCtl(['--version'])
    expect(version).toEqual({
      exitCode: 0,
      stdout: `${CTL_NAME} ${CTL_VERSION}\n`,
      stderr: '',
    })

    let stdout = ''
    let stderr = ''
    const code = await main(['--help'], {
      stdout: {
        write(chunk: string) {
          stdout += chunk
          return true
        },
      },
      stderr: {
        write(chunk: string) {
          stderr += chunk
          return true
        },
      },
    })
    expect(code).toBe(0)
    expect(stdout).toContain('post-message')
    expect(stderr).toBe('')
  })

  it('deprioritizes persisted unhealthy profiles when running out-of-process sprawl-ctl spawn-children', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sprawl-ctl-health-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'state.db')

    const store = SprawlStore.open(dbPath)
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'ctl-health-run',
      prompt: 'Out-of-process spawn-children profile health test',
      mode: 'non-repo',
      rootPath: dir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 4,
      config: {
        pool: {
          profiles: [
            { name: 'pi', harness: 'pi' },
            { name: 'agy', harness: 'agy' },
          ],
        },
      },
    })

    store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Root approach',
      angle: 'Baseline lens',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: join(dir, 'a1'),
      scopedChannelId: channels.rootScoped.id,
    })

    // Persist unhealthy status for pi via ProfileHealthTracker (same SQLite WAL events table)
    const health = ProfileHealthTracker.fromStore(store, run.id)
    health.recordProviderFailure('pi', {
      fatal: true,
      reason: 'HTTP 403 Cloudflare WAF blocked',
    })

    const childrenJson = JSON.stringify([
      {
        hypothesis: 'Empirical primary-source baseline measurement',
        angle: 'Archival dataset triangulation',
      },
      {
        hypothesis: 'Contrarian pre-mortem adversarial stress analysis',
        angle: 'Tail-risk falsification scenarios',
      },
    ])

    const res = await runCtl(['spawn-children', '--children', childrenJson, '--json'], {
      env: {
        SPRAWL_DB_PATH: dbPath,
        SPRAWL_RUN_ID: run.id,
        SPRAWL_AGENT_ID: 'a1',
      },
    })

    expect(res.exitCode).toBe(0)
    const parsed: unknown = JSON.parse(res.stdout)
    expect(parsed).toMatchObject({ ok: true })
    const children = store.getAgentChildren('a1')
    expect(children).toHaveLength(2)
    // Both spawned children must avoid unhealthy `pi` and prefer healthy `agy`
    expect(children.map((c) => c.profileName)).toEqual(['agy', 'agy'])
  })

  it('allocates a1..aK on #root when a0 runs sprawl-ctl spawn-children with dynamic fan-out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sprawl-ctl-a0-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'state.db')

    const store = SprawlStore.open(dbPath)
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'ctl-a0-run',
      prompt: 'Dynamic fan-out from a0 via sprawl-ctl',
      mode: 'non-repo',
      rootPath: dir,
      branchFactor: 4,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 4,
      config: {
        pool: {
          profiles: [
            { name: 'agy', harness: 'agy' },
            { name: 'pi', harness: 'pi' },
          ],
        },
      },
    })

    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Frame the problem space and fan out bespoke specialist hypotheses',
      angle: 'Root framing coordinator',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: join(dir, 'a0'),
      scopedChannelId: channels.rootScoped.id,
    })

    const childrenJson = JSON.stringify([
      {
        hypothesis: 'Empirical telemetry audit of lock wait histograms',
        angle: 'Production flamegraph profiling',
      },
      {
        hypothesis: 'Redesign state transitions with immutable snapshot swap',
        angle: 'Copy-on-write lock-free reads',
      },
    ])

    const res = await runCtl(['spawn-children', '--children', childrenJson, '--json'], {
      env: {
        SPRAWL_DB_PATH: dbPath,
        SPRAWL_RUN_ID: run.id,
        SPRAWL_AGENT_ID: 'a0',
      },
    })

    expect(res.exitCode).toBe(0)
    const children = store.getAgentChildren('a0')
    expect(children.map((c) => c.id)).toEqual(['a1', 'a2'])
    expect(children.every((c) => c.depth === 1)).toBe(true)
    expect(children.every((c) => c.scopedChannelId === channels.rootScoped.id)).toBe(true)
    expect(store.getChannel(channels.rootScoped.id)?.ownerAgentId).toBe('a0')
    expect(formatCtlHelp()).toContain('1..maxBranch')
    expect(formatCtlHelp()).toContain('complete-branch')
  })

  it('supports sprawl-ctl complete-branch for child self-completion and parent retirement without posting to #dead-ends', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sprawl-ctl-complete-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'state.db')

    const store = SprawlStore.open(dbPath)
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'ctl-complete-run',
      prompt: 'Complete specialist branches via sprawl-ctl',
      mode: 'non-repo',
      rootPath: dir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 3,
    })

    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Root lead',
      angle: 'Coord',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: join(dir, 'a0'),
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Track 1',
      angle: 'Angle 1',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: join(dir, 'a1'),
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Track 2',
      angle: 'Angle 2',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: join(dir, 'a2'),
      scopedChannelId: channels.rootScoped.id,
    })

    // Child a1 self-completes via sprawl-ctl complete-branch with artifacts + publish
    const selfRes = await runCtl(
      [
        'complete-branch',
        '--summary',
        'Verified findings posted',
        '--artifacts',
        'bench.json',
        'summary.md',
        '--publish',
        '--json',
      ],
      {
        env: {
          SPRAWL_DB_PATH: dbPath,
          SPRAWL_RUN_ID: run.id,
          SPRAWL_AGENT_ID: 'a1',
        },
      },
    )
    expect(selfRes.exitCode).toBe(0)
    expect(JSON.parse(selfRes.stdout)).toMatchObject({
      ok: true,
      targetAgentId: 'a1',
      alreadyCompleted: false,
      summary: 'Verified findings posted',
      artifacts: ['bench.json', 'summary.md'],
      published: true,
    })
    expect(store.getAgent('a1')?.status).toBe('completed')
    const findingsAfterPublish = store.listChannelMessages(run.id, channels.findings.id)
    expect(findingsAfterPublish).toHaveLength(1)
    expect(findingsAfterPublish[0]?.body).toContain('[Branch Fold] a1 (completed)')
    expect(findingsAfterPublish[0]?.body).toContain('Artifacts: bench.json, summary.md')

    // Parent a0 completes sleeping child a2 cleanly
    const parentRes = await runCtl(
      ['complete-branch', '--child', 'a2', '--summary', 'Integrated'],
      {
        env: {
          SPRAWL_DB_PATH: dbPath,
          SPRAWL_RUN_ID: run.id,
          SPRAWL_AGENT_ID: 'a0',
        },
      },
    )
    expect(parentRes.exitCode).toBe(0)
    expect(parentRes.stdout).toContain('Completed a2')
    expect(parentRes.stdout).toContain('fold #')
    expect(store.getAgent('a2')?.status).toBe('completed')

    // Idempotent second call succeeds cleanly
    const idemRes = await runCtl(['complete-branch', '--child', 'a2'], {
      env: {
        SPRAWL_DB_PATH: dbPath,
        SPRAWL_RUN_ID: run.id,
        SPRAWL_AGENT_ID: 'a0',
      },
    })
    expect(idemRes.exitCode).toBe(0)
    expect(idemRes.stdout).toContain('already completed')

    // Root a0 cannot self-complete
    const rootErr = await runCtl(['complete-branch', '--json'], {
      env: {
        SPRAWL_DB_PATH: dbPath,
        SPRAWL_RUN_ID: run.id,
        SPRAWL_AGENT_ID: 'a0',
      },
    })
    expect(rootErr.exitCode).toBe(1)
    expect(JSON.parse(rootErr.stderr)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    })

    // Zero #dead-ends entries created
    expect(store.listChannelMessages(run.id, channels.deadEnds.id)).toEqual([])
  })

  it('supports sprawl-ctl post-message --to with 100% WAL reconciliation parity with MessageRouter including cross-branch bridging', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sprawl-ctl-mentions-'))
    tempDirs.push(dir)
    const detection = await detectWorkspace(dir)
    const wm = createWorkspaceManager({ runId: 'ctl-mentions-run', detection })
    await wm.init()
    const dbPath = join(wm.directories.runDir, 'state.db')

    const store = SprawlStore.open(dbPath)
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'ctl-mentions-run',
      prompt: 'Cross-branch WAL mention reconciliation',
      mode: 'non-repo',
      rootPath: dir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 4,
    })

    store.createAgent({
      id: 'a0',
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Coord',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: join(dir, 'a0'),
      scopedChannelId: channels.rootScoped.id,
    })
    store.setChannelOwner(channels.rootScoped.id, 'a0')

    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Branch 1',
      angle: 'Angle 1',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: join(dir, 'a1'),
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Branch 2',
      angle: 'Angle 2',
      profileName: 'claude',
      harness: 'claude',
      status: 'sleeping',
      workspacePath: join(dir, 'a2'),
      scopedChannelId: channels.rootScoped.id,
    })
    const chA2 = store.createScopedChannelForParent(run.id, 'a2')
    store.createAgent({
      id: 'a2.1',
      runId: run.id,
      parentId: 'a2',
      depth: 2,
      hypothesis: 'Cousin 2.1',
      angle: 'Cousin angle 2.1',
      profileName: 'codex',
      harness: 'codex',
      status: 'sleeping',
      workspacePath: join(dir, 'a2.1'),
      scopedChannelId: chA2.id,
    })
    store.createAgent({
      id: 'a2.2',
      runId: run.id,
      parentId: 'a2',
      depth: 2,
      hypothesis: 'Cousin 2.2',
      angle: 'Cousin angle 2.2',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: join(dir, 'a2.2'),
      scopedChannelId: chA2.id,
    })

    const wakes: WakeRequest[] = []
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => wakes.push(req),
    })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const evaluator = new ProposalEvaluator({
      runId: run.id,
      store,
      router,
      watchdog: wd,
      callbacks: {
        emit: () => {},
        isRunActive: () => true,
        onScheduleWake: () => {},
        onRequestQuiescenceCheck: () => {},
        onImmediateWinner: async () => {},
      },
    })

    let lastEventId = 0
    const envA1 = {
      SPRAWL_DB_PATH: dbPath,
      SPRAWL_RUN_ID: run.id,
      SPRAWL_AGENT_ID: 'a1',
    }

    const postResultSchema = z.object({
      ok: z.boolean(),
      wakeCandidateAgentIds: z.array(z.string()),
      message: z.object({
        metadata: z.record(z.string(), z.unknown()).nullable(),
      }),
    })

    // 1. Out-of-process sprawl-ctl post-message to #findings with --to a2.1
    const res1 = await runCtl(
      [
        'post-message',
        '--channel',
        'findings',
        '--to',
        'a2.1',
        '--body',
        'Benchmark invariant verified',
        '--json',
      ],
      { env: envA1 },
    )
    expect(res1.exitCode).toBe(0)
    const parsed1 = postResultSchema.parse(JSON.parse(res1.stdout))
    expect(parsed1.ok).toBe(true)
    expect(parsed1.message.metadata).toEqual({
      mentions: ['a2.1'],
      wakeTargets: ['a2.1'],
    })
    expect(parsed1.wakeCandidateAgentIds.toSorted()).toEqual(['a0', 'a2.1'])

    wakes.length = 0
    lastEventId = await reconcileStoreEvents({
      runId: run.id,
      store,
      workspaceManager: wm,
      router,
      watchdog: wd,
      evaluator,
      handledEventIds: new Set<number>(),
      lastProcessedEventId: lastEventId,
      scheduleLaunch: () => {},
      terminatePruned: async () => {},
    })
    expect(wakes.map((w) => w.agentId).toSorted()).toEqual(parsed1.wakeCandidateAgentIds.toSorted())

    // 2. Out-of-process cross-branch scoped post --to a2.1 bridges to unsubscribed a2.1 via WAL reconciliation
    const res2 = await runCtl(
      [
        'post-message',
        '--channel',
        'scoped',
        '--to',
        'a2.1',
        '--body',
        'Please check #root framing note',
        '--json',
      ],
      { env: envA1 },
    )
    expect(res2.exitCode).toBe(0)
    const parsed2 = postResultSchema.parse(JSON.parse(res2.stdout))
    expect(parsed2.wakeCandidateAgentIds.toSorted()).toEqual(['a0', 'a2', 'a2.1'])

    wakes.length = 0
    lastEventId = await reconcileStoreEvents({
      runId: run.id,
      store,
      workspaceManager: wm,
      router,
      watchdog: wd,
      evaluator,
      handledEventIds: new Set<number>(),
      lastProcessedEventId: lastEventId,
      scheduleLaunch: () => {},
      terminatePruned: async () => {},
    })
    expect(wakes.map((w) => w.agentId).toSorted()).toEqual(parsed2.wakeCandidateAgentIds.toSorted())
    expect(router.hasPendingDirectPrompts('a2.1')).toBe(true)

    // 3. Comma-separated --to a2.1,a2.2 and help output check
    const res3 = await runCtl(
      [
        'post-message',
        '--channel',
        'findings',
        '--to=a2.1,a2.2',
        '--body',
        'Both cousins check this',
        '--json',
      ],
      { env: envA1 },
    )
    expect(res3.exitCode).toBe(0)
    const parsed3 = postResultSchema.parse(JSON.parse(res3.stdout))
    expect(parsed3.wakeCandidateAgentIds.toSorted()).toEqual(['a0', 'a2.1', 'a2.2'])
    expect(formatCtlHelp()).toContain('--to <target...>')

    // Empty comma-only --to fails cleanly
    const badTo = await runCtl(
      ['post-message', '--channel', 'findings', '--to=,', '--body', 'hi', '--json'],
      { env: envA1 },
    )
    expect(badTo.exitCode).toBe(1)
  })

  it('supports --root-cause, --evidence, --reopen-if on sprawl-ctl post-message/prune-branch and cross-tree dead-end override in spawn-children', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sprawl-ctl-dead-ends-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'state.db')

    const store = SprawlStore.open(dbPath)
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'ctl-dead-ends-run',
      prompt: 'Structured dead-ends via sprawl-ctl',
      mode: 'non-repo',
      rootPath: dir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 4,
    })

    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Root lead',
      angle: 'Coord',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: join(dir, 'a0'),
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Use static slab pool for request frames',
      angle: 'Fixed 4KB contiguous buffer',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: join(dir, 'a1'),
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Streamed incremental arena chunks',
      angle: 'Variable chunk allocator',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: join(dir, 'a2'),
      scopedChannelId: channels.rootScoped.id,
    })

    const envA0 = { SPRAWL_DB_PATH: dbPath, SPRAWL_RUN_ID: run.id, SPRAWL_AGENT_ID: 'a0' }
    const envA2 = { SPRAWL_DB_PATH: dbPath, SPRAWL_RUN_ID: run.id, SPRAWL_AGENT_ID: 'a2' }

    // 1. prune-branch with structured flags
    const pruneRes = await runCtl(
      [
        'prune-branch',
        '--child',
        'a1',
        '--reason',
        'Slab pool regressed p99 latency',
        '--root-cause',
        'Fixed slab exhaustion causes head-of-line queueing',
        '--evidence',
        'bench/slab.test.ts p99=84ms',
        '--reopen-if',
        'Dynamic spillover queue is added',
        '--json',
      ],
      { env: envA0 },
    )
    expect(pruneRes.exitCode).toBe(0)
    const pruneJson = z
      .object({
        ok: z.literal(true),
        deadEndsMessage: z.object({
          id: z.number(),
          metadata: z.object({
            deadEnd: z.object({
              hypothesis: z.string(),
              rootCause: z.string(),
              evidence: z.string(),
              reopenIf: z.string(),
            }),
          }),
        }),
      })
      .parse(JSON.parse(pruneRes.stdout))
    expect(pruneJson.deadEndsMessage.metadata.deadEnd).toEqual({
      hypothesis: 'Use static slab pool for request frames',
      rootCause: 'Fixed slab exhaustion causes head-of-line queueing',
      evidence: 'bench/slab.test.ts p99=84ms',
      reopenIf: 'Dynamic spillover queue is added',
    })

    // 2. post-message --channel dead-ends with structured flags
    const postRes = await runCtl(
      [
        'post-message',
        '--channel',
        'dead-ends',
        '--body',
        'Bloom filter precheck rejects keys above 1M rows',
        '--root-cause',
        '10-bit hash saturates past 12% load factor',
        '--evidence',
        'bloom.test.ts fp=19%',
        '--reopen-if',
        'Memory cap >= 512MB',
        '--json',
      ],
      { env: envA2 },
    )
    expect(postRes.exitCode).toBe(0)
    expect(formatCtlHelp()).toContain('--root-cause')
    expect(formatCtlHelp()).toContain('--evidence')
    expect(formatCtlHelp()).toContain('--reopen-if')

    // 3. spawn-children by cousin a2 duplicating pruned a1 fails with DIVERSITY_VIOLATION
    const blockedSpawn = await runCtl(
      [
        'spawn-children',
        '--children',
        JSON.stringify([
          {
            hypothesis: 'Use static slab pool for request frames',
            angle: 'Preallocated slab frame cache',
          },
        ]),
        '--json',
      ],
      { env: envA2 },
    )
    expect(blockedSpawn.exitCode).toBe(1)
    expect(blockedSpawn.stderr).toContain('DIVERSITY_VIOLATION')
    expect(blockedSpawn.stderr).toContain(`#${String(pruneJson.deadEndsMessage.id)}`)
    expect(blockedSpawn.stderr).toContain('Dynamic spillover queue is added')

    // 4. spawn-children with override_dead_end_id + override_reason succeeds
    const overrideSpawn = await runCtl(
      [
        'spawn-children',
        '--children',
        JSON.stringify([
          {
            hypothesis: 'Use static slab pool for request frames',
            angle: 'Hybrid spillover slab pool',
            override_dead_end_id: pruneJson.deadEndsMessage.id,
            override_reason: 'Added dynamic spillover queue to prevent head-of-line blocking',
          },
        ]),
        '--json',
      ],
      { env: envA2 },
    )
    expect(overrideSpawn.exitCode).toBe(0)
    expect(JSON.parse(overrideSpawn.stdout)).toMatchObject({
      ok: true,
      deadEndOverrides: [
        {
          deadEndId: String(pruneJson.deadEndsMessage.id),
          overrideReason: 'Added dynamic spillover queue to prevent head-of-line blocking',
        },
      ],
    })
  })

  it('supports out-of-process inspect-branch and cherry-pick-branch across git worktree and non-git sandbox/shared runs', async () => {
    expect(formatCtlHelp()).toContain('inspect-branch')
    expect(formatCtlHelp()).toContain('cherry-pick-branch')

    // 1. Git worktree mode: resolve agents.workspace_path + runs.base_commit + runs.workspace_mode from SQLite
    const repoDir = mkdtempSync(join(tmpdir(), 'sprawl-ctl-wt-'))
    tempDirs.push(repoDir)
    await runGit(['init', '-b', 'main'], { cwd: repoDir })
    await runGit(['config', 'user.name', 'Test User'], { cwd: repoDir })
    await runGit(['config', 'user.email', 'test@example.com'], { cwd: repoDir })
    writeFileSync(join(repoDir, 'app.ts'), 'export const answer = 0\n', 'utf8')
    await runGit(['add', '.'], { cwd: repoDir })
    await runGit(['commit', '-m', 'init'], { cwd: repoDir })

    const wtDetection = await detectWorkspace(repoDir, { workspaceMode: 'worktree' })
    if (wtDetection.workspaceMode !== 'worktree') throw new Error('expected worktree')
    const wtRunDir = join(repoDir, '.sprawl', 'runs', 'run-ctl-wt')
    const wtMgr = createWorkspaceManager({
      runId: 'run-ctl-wt',
      detection: wtDetection,
      runDir: wtRunDir,
    })
    await wtMgr.init()
    const a0Wt = await wtMgr.createRootWorkspace(LEAD_COORDINATOR_AGENT_ID)
    const [a1Wt] = await wtMgr.createChildWorkspaces(LEAD_COORDINATOR_AGENT_ID, ['a1'])
    if (!a1Wt) throw new Error('expected a1 worktree')
    writeFileSync(join(a1Wt.path, 'app.ts'), 'export const answer = 42\n', 'utf8')

    const wtDbPath = join(wtRunDir, 'state.db')
    const wtStore = SprawlStore.open(wtDbPath)
    openStores.push(wtStore)
    const { run: wtRun, channels: wtChannels } = wtStore.createRun({
      id: 'run-ctl-wt',
      prompt: 'Fix answer',
      mode: 'repo',
      workspaceMode: 'worktree',
      rootPath: wtDetection.rootPath,
      baseCommit: wtDetection.baseCommit,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    wtStore.createAgent({
      id: LEAD_COORDINATOR_AGENT_ID,
      runId: wtRun.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Compose',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: a0Wt.path,
      scopedChannelId: wtChannels.rootScoped.id,
    })
    wtStore.createAgent({
      id: 'a1',
      runId: wtRun.id,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'Set answer to 42',
      angle: 'Fix',
      profileName: 'codex',
      harness: 'codex',
      status: 'completed',
      workspacePath: a1Wt.path,
      scopedChannelId: wtChannels.rootScoped.id,
    })
    wtStore.close()

    const wtEnv = {
      SPRAWL_RUN_ID: 'run-ctl-wt',
      SPRAWL_AGENT_ID: LEAD_COORDINATOR_AGENT_ID,
      SPRAWL_DB_PATH: wtDbPath,
    }

    const inspectWt = await runCtl(
      ['inspect-branch', '--child', 'a1', '--paths', 'app.ts', '--json'],
      { env: wtEnv },
    )
    expect(inspectWt.exitCode).toBe(0)
    expect(JSON.parse(inspectWt.stdout)).toMatchObject({
      ok: true,
      agentId: 'a1',
      workspaceMode: 'worktree',
      diffStats: { filesChanged: 1, changedFiles: ['app.ts'] },
    })

    const dryPickWt = await runCtl(
      ['cherry-pick-branch', '--source', 'a1', '--dry-run', '--json'],
      { env: wtEnv },
    )
    expect(dryPickWt.exitCode).toBe(0)
    expect(JSON.parse(dryPickWt.stdout)).toMatchObject({
      ok: true,
      applied: false,
      dryRun: true,
      conflict: false,
    })

    const applyPickWt = await runCtl(['cherry-pick-branch', '--source', 'a1', '--json'], {
      env: wtEnv,
    })
    expect(applyPickWt.exitCode).toBe(0)
    expect(JSON.parse(applyPickWt.stdout)).toMatchObject({
      ok: true,
      applied: true,
      conflict: false,
      appliedPaths: ['app.ts'],
    })
    expect(readFileSync(join(a0Wt.path, 'app.ts'), 'utf8')).toBe('export const answer = 42\n')

    // 2. Non-git sandbox mode + overwrite conflict via sprawl-ctl
    const sbRoot = mkdtempSync(join(tmpdir(), 'sprawl-ctl-sb-'))
    tempDirs.push(sbRoot)
    const sbRunDir = join(sbRoot, '.sprawl', 'runs', 'run-ctl-sb')
    const a0Sb = join(sbRunDir, 'sandboxes', 'a0')
    const a1Sb = join(sbRunDir, 'sandboxes', 'a1')
    mkdirSync(a0Sb, { recursive: true })
    mkdirSync(a1Sb, { recursive: true })
    writeFileSync(join(a0Sb, 'memo.md'), 'a0 draft\n', 'utf8')
    writeFileSync(join(a1Sb, 'memo.md'), 'a1 revised\n', 'utf8')

    const sbDbPath = join(sbRunDir, 'state.db')
    const sbStore = SprawlStore.open(sbDbPath)
    openStores.push(sbStore)
    const { run: sbRun, channels: sbChannels } = sbStore.createRun({
      id: 'run-ctl-sb',
      prompt: 'Sandbox ctl',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: sbRoot,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    sbStore.createAgent({
      id: 'a0',
      runId: sbRun.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Compose',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: a0Sb,
      scopedChannelId: sbChannels.rootScoped.id,
    })
    sbStore.createAgent({
      id: 'a1',
      runId: sbRun.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Child',
      angle: 'Memo',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: a1Sb,
      scopedChannelId: sbChannels.rootScoped.id,
    })
    sbStore.close()

    const sbEnv = {
      SPRAWL_RUN_ID: 'run-ctl-sb',
      SPRAWL_AGENT_ID: 'a0',
      SPRAWL_DB_PATH: sbDbPath,
    }

    const sbConflict = await runCtl(['cherry-pick-branch', '--source', 'a1', '--json'], {
      env: sbEnv,
    })
    expect(sbConflict.exitCode).toBe(0)
    expect(JSON.parse(sbConflict.stdout)).toMatchObject({
      ok: true,
      applied: false,
      conflict: true,
      conflictingPaths: ['memo.md'],
    })

    const sbOverwrite = await runCtl(['cherry-pick-branch', '--source', 'a1', '--overwrite'], {
      env: sbEnv,
    })
    expect(sbOverwrite.exitCode).toBe(0)
    expect(sbOverwrite.stdout).toContain('Copied 1 file(s)')
    expect(readFileSync(join(a0Sb, 'memo.md'), 'utf8')).toBe('a1 revised\n')
  })

  it('persists child kind and max_turns via sprawl-ctl spawn-children and rejects recursive spawn-children from falsifier with ROLE_PERMISSION_DENIED', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sprawl-ctl-roles-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'state.db')
    const store = SprawlStore.open(dbPath)
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'run-ctl-roles',
      prompt: 'Role contracts via sprawl-ctl',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: dir,
      branchFactor: 3,
      maxDepth: 3,
      maxAgents: 10,
      maxConcurrent: 3,
    })
    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Root lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: join(dir, 'a0'),
      scopedChannelId: channels.rootScoped.id,
    })

    const envA0 = { SPRAWL_DB_PATH: dbPath, SPRAWL_RUN_ID: run.id, SPRAWL_AGENT_ID: 'a0' }
    const spawnRes = await runCtl(
      [
        'spawn-children',
        '--children',
        JSON.stringify([
          {
            hypothesis: 'Write failing repro for parser escape bug',
            angle: 'Adversarial repro harness',
            kind: 'falsifier',
            max_turns: 2,
          },
          {
            hypothesis: 'Integrate verified patch and docs',
            angle: 'Cross-branch synthesis',
            kind: 'synthesizer',
            max_turns: 4,
          },
        ]),
        '--json',
      ],
      { env: envA0 },
    )
    expect(spawnRes.exitCode).toBe(0)
    const parsed = z
      .object({
        ok: z.literal(true),
        children: z.array(
          z.object({
            id: z.string(),
            specialization: z.enum(['explorer', 'falsifier', 'synthesizer']),
            turnBudget: z.number().nullable(),
          }),
        ),
      })
      .parse(JSON.parse(spawnRes.stdout))
    expect(parsed.children).toEqual([
      { id: 'a1', specialization: 'falsifier', turnBudget: 2 },
      { id: 'a2', specialization: 'synthesizer', turnBudget: 4 },
    ])

    store.transitionAgentStatus('a1', 'running')
    const denied = await runCtl(
      [
        'spawn-children',
        '--children',
        JSON.stringify([
          {
            hypothesis: 'Sub-branch from falsifier',
            angle: 'Nested exploration',
          },
        ]),
        '--json',
      ],
      { env: { SPRAWL_DB_PATH: dbPath, SPRAWL_RUN_ID: run.id, SPRAWL_AGENT_ID: 'a1' } },
    )
    expect(denied.exitCode).toBe(1)
    expect(denied.stderr).toContain('ROLE_PERMISSION_DENIED')

    // Structured falsification fields via sprawl-ctl post-message and complete-branch
    const envA1 = { SPRAWL_DB_PATH: dbPath, SPRAWL_RUN_ID: run.id, SPRAWL_AGENT_ID: 'a1' }
    const postRes = await runCtl(
      [
        'post-message',
        '--channel',
        'findings',
        '--body',
        'All unit tests passed locally, staging fixture missing.',
        '--verdict',
        'INCONCLUSIVE',
        '--repro-command',
        'bun test src/parser.repro.test.ts',
        '--evidence',
        'Staging auth secret unavailable in sandbox',
        '--json',
      ],
      { env: envA1 },
    )
    expect(postRes.exitCode).toBe(0)
    const postParsed = z
      .object({
        ok: z.literal(true),
        message: z.object({
          body: z.string(),
          metadata: z.record(z.string(), z.unknown()).nullable(),
        }),
      })
      .parse(JSON.parse(postRes.stdout))
    expect(postParsed.message.body).toMatch(/^\[Falsification Verdict: INCONCLUSIVE\] /)
    expect(postParsed.message.metadata).toMatchObject({
      falsificationVerdict: 'INCONCLUSIVE',
      falsification: {
        verdict: 'INCONCLUSIVE',
        repro_command: 'bun test src/parser.repro.test.ts',
        evidence: 'Staging auth secret unavailable in sandbox',
      },
    })

    // Invalid verdict value rejected cleanly
    const badVerdict = await runCtl(
      ['complete-branch', '--summary', 'Bad verdict test', '--verdict', 'MAYBE', '--json'],
      { env: envA1 },
    )
    expect(badVerdict.exitCode).toBe(1)
    expect(badVerdict.stderr).toContain('INVALID_INPUT')

    // Valid structured verdict on complete-branch
    const completeRes = await runCtl(
      [
        'complete-branch',
        '--summary',
        'Confirmed repro failure on escaped quotes.',
        '--verdict',
        'FALSIFIED',
        '--repro-command',
        'bun test src/parser.repro.test.ts',
        '--evidence',
        'Unexpected token at col 14',
        '--publish',
        '--json',
      ],
      { env: envA1 },
    )
    expect(completeRes.exitCode).toBe(0)
    const completeParsed = z
      .object({
        ok: z.literal(true),
        falsification: z.object({
          verdict: z.string(),
          repro_command: z.string(),
          evidence: z.string(),
        }),
      })
      .parse(JSON.parse(completeRes.stdout))
    expect(completeParsed.falsification).toEqual({
      verdict: 'FALSIFIED',
      repro_command: 'bun test src/parser.repro.test.ts',
      evidence: 'Unexpected token at col 14',
    })

    // Default text output of spawn-children surfaces non-blocking diversityWarnings
    const warnSpawnText = await runCtl(
      [
        'spawn-children',
        '--children',
        JSON.stringify([
          {
            hypothesis: 'Reduce query latency in database planner using covering indexes',
            angle: 'B-tree index-only scans for hot lookups',
          },
          {
            hypothesis: 'Lower query delay in database planner via materialized summaries',
            angle: 'Precomputed rollup tables for dashboard reads',
          },
        ]),
      ],
      { env: envA0 },
    )
    expect(warnSpawnText.exitCode).toBe(0)
    expect(warnSpawnText.stdout).toContain('Spawned 2 children')
    expect(warnSpawnText.stdout).toContain('Diversity warnings:')
    expect(warnSpawnText.stdout).toContain('moderate semantic overlap')

    // Non-falsifier child with challenge_agent_id fails fast via sprawl-ctl validation
    const invalidChallenge = await runCtl(
      [
        'spawn-children',
        '--children',
        JSON.stringify([
          {
            hypothesis: 'Invalid explorer challenge target',
            angle: 'Schema guardrail check',
            kind: 'explorer',
            challenge_agent_id: 'a1',
          },
        ]),
        '--json',
      ],
      { env: envA0 },
    )
    expect(invalidChallenge.exitCode).toBe(1)
    expect(invalidChallenge.stderr).toContain('INVALID_INPUT')
    expect(invalidChallenge.stderr).toContain('challenge_agent_id')
  })

  it('supports remember-fact, forget-fact, and list-memory via sprawl-ctl (in-run a0 gate and standalone --root)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sprawl-ctl-memory-'))
    tempDirs.push(dir)
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src', 'worker.ts'), 'export const worker = 1\n', 'utf8')

    const dbPath = join(dir, 'state.db')
    const store = SprawlStore.open(dbPath)
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'ctl-memory-run',
      prompt: 'Test sprawl-ctl cross-run project memory',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: dir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 4,
      config: {},
    })

    store.createAgent({
      id: LEAD_COORDINATOR_AGENT_ID,
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead angle',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: join(dir, 'sb-a0'),
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'Child',
      angle: 'Child angle',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: join(dir, 'sb-a1'),
      scopedChannelId: channels.rootScoped.id,
    })

    const envA0 = { SPRAWL_RUN_ID: run.id, SPRAWL_AGENT_ID: 'a0', SPRAWL_DB_PATH: dbPath }
    const envA1 = { SPRAWL_RUN_ID: run.id, SPRAWL_AGENT_ID: 'a1', SPRAWL_DB_PATH: dbPath }

    // Child a1 cannot call remember-fact
    const denied = await runCtl(
      [
        'remember-fact',
        '--kind',
        'invariant',
        '--summary',
        'Child should not write memory',
        '--json',
      ],
      { env: envA1 },
    )
    expect(denied.exitCode).toBe(1)
    expect(denied.stderr).toContain('ROLE_PERMISSION_DENIED')

    // Lead a0 records an invariant and a path-fingerprinted dead end
    const invRes = await runCtl(
      [
        'remember-fact',
        '--kind',
        'invariant',
        '--summary',
        'Worker module is pure ESM',
        '--evidence',
        'package.json type=module',
        '--paths',
        'src/worker.ts',
        '--json',
      ],
      { env: envA0 },
    )
    expect(invRes.exitCode).toBe(0)
    const invId = z
      .object({ ok: z.literal(true), entry: z.object({ id: z.string() }) })
      .parse(JSON.parse(invRes.stdout)).entry.id

    const deRes = await runCtl(
      [
        'remember-fact',
        '--kind',
        'dead_end',
        '--summary',
        'Use require() inside worker.ts',
        '--root-cause',
        'ESM module rejects CJS require',
        '--reopen-if',
        'Module switches to CJS',
        '--paths',
        'src/worker.ts',
      ],
      { env: envA0 },
    )
    expect(deRes.exitCode).toBe(0)
    expect(deRes.stdout).toContain('Remembered dead_end')

    // list-memory works both in-run and standalone with --root
    const listed = await runCtl(['list-memory', '--json'], { env: envA1 })
    expect(listed.exitCode).toBe(0)
    const listedParsed = z
      .object({
        ok: z.literal(true),
        exists: z.literal(true),
        entries: z.array(z.object({ id: z.string(), kind: z.string() })),
      })
      .parse(JSON.parse(listed.stdout))
    expect(listedParsed.entries).toHaveLength(2)

    // Modify referenced file -> standalone list-memory expires dead_end automatically
    writeFileSync(join(dir, 'src', 'worker.ts'), 'export const worker = 2\n', 'utf8')
    const standaloneList = await runCtl(['list-memory', '--root', dir, '--include-expired'], {
      env: {},
    })
    expect(standaloneList.exitCode).toBe(0)
    expect(standaloneList.stdout).toContain('dead_end · expired')

    // Standalone user can add and forget directly with --root
    const manualSave = await runCtl(
      [
        'remember-fact',
        '--root',
        dir,
        '--kind',
        'invariant',
        '--summary',
        'Human curated invariant',
        '--json',
      ],
      { env: {} },
    )
    expect(manualSave.exitCode).toBe(0)
    const manualId = z
      .object({ ok: z.literal(true), entry: z.object({ id: z.string() }) })
      .parse(JSON.parse(manualSave.stdout)).entry.id

    const forgotManual = await runCtl(['forget-fact', '--root', dir, '--id', manualId], {
      env: {},
    })
    expect(forgotManual.exitCode).toBe(0)
    expect(forgotManual.stdout).toContain(`Forgot invariant ${manualId}`)

    // Lead a0 forgets its invariant via in-run context
    const forgotA0 = await runCtl(['forget-fact', '--id', invId, '--json'], { env: envA0 })
    expect(forgotA0.exitCode).toBe(0)
    expect(readFileSync(join(dir, '.sprawl', 'memory.md'), 'utf8')).not.toContain(invId)

    // Child a1 cannot bypass in-run gating even if it passes --root
    const deniedWithRoot = await runCtl(
      [
        'remember-fact',
        '--root',
        dir,
        '--kind',
        'invariant',
        '--summary',
        'Bypass attempt with --root',
        '--json',
      ],
      { env: envA1 },
    )
    expect(deniedWithRoot.exitCode).toBe(1)
    expect(deniedWithRoot.stderr).toContain('ROLE_PERMISSION_DENIED')

    // Partial run-context signals stay in in-run mode (missing env error) rather than falling back to standalone
    const partialEnv = await runCtl(
      ['remember-fact', '--kind', 'invariant', '--summary', 'Partial run env', '--json'],
      { env: { SPRAWL_RUN_ID: run.id }, cwd: dir },
    )
    expect(partialEnv.exitCode).toBe(1)
    expect(partialEnv.stderr).toContain('Missing required environment variable(s)')
  })

  it('supports standalone remember-fact, list-memory, and forget-fact without --root in both non-repo and git subdirectories', async () => {
    // 1. Non-repo directory: omits --root and defaults to cwd
    const nonRepoDir = mkdtempSync(join(tmpdir(), 'sprawl-ctl-mem-cwd-'))
    tempDirs.push(nonRepoDir)
    writeFileSync(join(nonRepoDir, 'notes.txt'), 'v1\n', 'utf8')

    const nonRepoRemember = await runCtl(
      [
        'remember-fact',
        '--kind',
        'invariant',
        '--summary',
        'Standalone non-repo invariant without --root',
        '--json',
      ],
      { env: {}, cwd: nonRepoDir },
    )
    expect(nonRepoRemember.exitCode).toBe(0)
    const nonRepoId = z
      .object({
        ok: z.literal(true),
        entry: z.object({ id: z.string(), runId: z.literal('manual') }),
      })
      .parse(JSON.parse(nonRepoRemember.stdout)).entry.id

    const nonRepoList = await runCtl(['list-memory', '--json'], { env: {}, cwd: nonRepoDir })
    expect(nonRepoList.exitCode).toBe(0)
    expect(JSON.parse(nonRepoList.stdout)).toMatchObject({
      ok: true,
      exists: true,
      totalEntries: 1,
    })

    const nonRepoForget = await runCtl(['forget-fact', '--id', nonRepoId, '--json'], {
      env: {},
      cwd: nonRepoDir,
    })
    expect(nonRepoForget.exitCode).toBe(0)
    expect(JSON.parse(nonRepoForget.stdout)).toMatchObject({
      ok: true,
      removed: { id: nonRepoId },
      totalEntries: 0,
    })

    // 2. Git repo from nested subdirectory: omits --root, resolves to git root, and populates baseCommit
    const repoDir = mkdtempSync(join(tmpdir(), 'sprawl-ctl-mem-git-'))
    tempDirs.push(repoDir)
    const nestedDir = join(repoDir, 'packages', 'sub')
    mkdirSync(nestedDir, { recursive: true })
    writeFileSync(join(repoDir, 'app.ts'), 'export const ok = true\n', 'utf8')
    await runGit(['init', '-b', 'main'], { cwd: repoDir })
    await runGit(['config', 'user.email', 'test@sprawl.local'], { cwd: repoDir })
    await runGit(['config', 'user.name', 'Sprawl Test'], { cwd: repoDir })
    await runGit(['add', 'app.ts'], { cwd: repoDir })
    await runGit(['commit', '-m', 'init'], { cwd: repoDir })
    const headCommit = (await runGit(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()

    const gitRemember = await runCtl(
      [
        'remember-fact',
        '--kind',
        'dead_end',
        '--summary',
        'Avoid blocking sync IO in hot path',
        '--root-cause',
        'Stalls event loop',
        '--paths',
        'app.ts',
        '--json',
      ],
      { env: {}, cwd: nestedDir },
    )
    expect(gitRemember.exitCode).toBe(0)
    const gitParsed = z
      .object({
        ok: z.literal(true),
        entry: z.object({
          id: z.string(),
          kind: z.literal('dead_end'),
          baseCommit: z.string(),
          fileHashes: z.record(z.string(), z.string()),
        }),
      })
      .parse(JSON.parse(gitRemember.stdout))
    expect(gitParsed.entry.baseCommit).toBe(headCommit)
    expect(gitParsed.entry.fileHashes['app.ts']).toMatch(/^[a-f0-9]{64}$/)
    expect(readFileSync(join(repoDir, '.sprawl', 'memory.md'), 'utf8')).toContain(
      gitParsed.entry.id,
    )

    const gitForget = await runCtl(['forget-fact', '--id', gitParsed.entry.id], {
      env: {},
      cwd: nestedDir,
    })
    expect(gitForget.exitCode).toBe(0)
    expect(gitForget.stdout).toContain(`Forgot dead_end ${gitParsed.entry.id}`)
  })

  it('supports record-elite and list-elites via sprawl-ctl in git worktree and sandbox modes with a0 gating', async () => {
    // 1. Git worktree mode: captures refs/sprawl/<runId>/<agentId> via stateless git snapshot
    const repoDir = mkdtempSync(join(tmpdir(), 'sprawl-ctl-elites-git-'))
    tempDirs.push(repoDir)
    writeFileSync(join(repoDir, 'core.ts'), 'export const speed = 1\n', 'utf8')
    await runGit(['init', '-b', 'main'], { cwd: repoDir })
    await runGit(['config', 'user.email', 'test@sprawl.local'], { cwd: repoDir })
    await runGit(['config', 'user.name', 'Sprawl Test'], { cwd: repoDir })
    await runGit(['add', 'core.ts'], { cwd: repoDir })
    await runGit(['commit', '-m', 'init'], { cwd: repoDir })
    const baseCommit = (await runGit(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()

    const runDir = join(repoDir, '.sprawl', 'runs', 'run-ctl-elites')
    const wtA0 = join(runDir, 'worktrees', 'a0')
    const wtA1 = join(runDir, 'worktrees', 'a1')
    const wtA2 = join(runDir, 'worktrees', 'a2')
    mkdirSync(join(runDir, 'worktrees'), { recursive: true })
    await runGit(['worktree', 'add', '--detach', wtA0, baseCommit], { cwd: repoDir })
    await runGit(['worktree', 'add', '--detach', wtA1, baseCommit], { cwd: repoDir })
    await runGit(['worktree', 'add', '--detach', wtA2, baseCommit], { cwd: repoDir })
    writeFileSync(join(wtA1, 'core.ts'), 'export const speed = 420\n', 'utf8')
    writeFileSync(join(wtA2, 'core.ts'), 'export const speed = 640\n', 'utf8')

    const dbPath = join(runDir, 'state.db')
    const store = SprawlStore.open(dbPath)
    const { run, channels } = store.createRun({
      id: 'run-ctl-elites',
      prompt: 'Optimize core speed',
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
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: wtA0,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Ring cursor layout',
      angle: 'Memory layout',
      profileName: 'claude-opus',
      harness: 'claude',
      status: 'running',
      workspacePath: wtA1,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Hybrid SIMD ring',
      angle: 'Crossover',
      profileName: 'codex-high',
      harness: 'codex',
      status: 'completed',
      workspacePath: wtA2,
      scopedChannelId: channels.rootScoped.id,
    })
    store.close()

    const envA0 = { SPRAWL_RUN_ID: run.id, SPRAWL_AGENT_ID: 'a0', SPRAWL_DB_PATH: dbPath }
    const envA1 = { SPRAWL_RUN_ID: run.id, SPRAWL_AGENT_ID: 'a1', SPRAWL_DB_PATH: dbPath }

    // Child a1 is denied record-elite
    const denied = await runCtl(
      [
        'record-elite',
        '--child',
        'a1',
        '--niche',
        'lock-free-ring',
        '--summary',
        'Unauthorized',
        '--evidence',
        'Self',
        '--json',
      ],
      { env: envA1 },
    )
    expect(denied.exitCode).toBe(1)
    expect(denied.stderr).toContain('ROLE_PERMISSION_DENIED')

    // Lead a0 records a1 with --score
    const rec1 = await runCtl(
      [
        'record-elite',
        '--child',
        'a1',
        '--niche',
        'lock-free-ring',
        '--summary',
        'Cache-aligned ring',
        '--evidence',
        '420k ops/s; vitest pass',
        '--score',
        '420000',
        '--json',
      ],
      { env: envA0 },
    )
    expect(rec1.exitCode).toBe(0)
    const parsedRec1 = z
      .object({
        ok: z.literal(true),
        snapshotCaptured: z.literal(true),
        elite: z.object({
          id: z.string(),
          niche: z.literal('lock-free-ring'),
          harness: z.literal('claude'),
          score: z.literal(420_000),
          snapshotRef: z.string(),
        }),
      })
      .parse(JSON.parse(rec1.stdout))
    expect(parsedRec1.elite.snapshotRef).toBe(`refs/sprawl/${run.id}/a1`)

    // Lead a0 replaces niche with a2 and records --parent-elite-ids lineage (human output)
    const rec2 = await runCtl(
      [
        'record-elite',
        '--target',
        'a2',
        '--niche',
        'lock-free-ring',
        '--summary',
        'Crossover SIMD ring',
        '--evidence',
        '640k ops/s; stress pass',
        '--score',
        '640000',
        '--parent-elite-ids',
        parsedRec1.elite.id,
      ],
      { env: envA0 },
    )
    expect(rec2.exitCode).toBe(0)
    expect(rec2.stdout).toContain(`Replaced elite ${parsedRec1.elite.id}`)
    expect(rec2.stdout).toContain(`refs/sprawl/${run.id}/a2`)

    // Child a1 can call list-elites (both JSON and human output)
    const listedJson = await runCtl(
      ['list-elites', '--niche', 'lock-free-ring', '--limit', '5', '--json'],
      { env: envA1 },
    )
    expect(listedJson.exitCode).toBe(0)
    const parsedList = z
      .object({
        ok: z.literal(true),
        totalCount: z.literal(1),
        elites: z.array(
          z.object({
            agentId: z.literal('a2'),
            parentEliteIds: z.array(z.string()),
            snapshotRef: z.literal(`refs/sprawl/${run.id}/a2`),
          }),
        ),
      })
      .parse(JSON.parse(listedJson.stdout))
    expect(parsedList.elites[0]?.parentEliteIds).toEqual([parsedRec1.elite.id])

    const listedHuman = await runCtl(['list-elites'], { env: envA1 })
    expect(listedHuman.exitCode).toBe(0)
    expect(listedHuman.stdout).toContain('lock-free-ring')
    expect(listedHuman.stdout).toContain(`parents: ${parsedRec1.elite.id}`)

    // Rejects invalid --score and --limit
    const badScore = await runCtl(
      [
        'record-elite',
        '--child',
        'a1',
        '--niche',
        'bad',
        '--summary',
        'S',
        '--evidence',
        'E',
        '--score',
        'not-a-number',
      ],
      { env: envA0 },
    )
    expect(badScore.exitCode).toBe(1)
    expect(badScore.stderr).toContain('--score must be a finite number')

    const badLimit = await runCtl(['list-elites', '--limit', '0'], { env: envA0 })
    expect(badLimit.exitCode).toBe(1)
    expect(badLimit.stderr).toContain('--limit must be a positive integer')
  })

  it('supports Lead-only ask-user via sprawl-ctl in interactive and headless modes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sprawl-ctl-ask-user-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'state.db')
    const store = SprawlStore.open(dbPath)
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'run-ctl-ask',
      prompt: 'Clarify API shape',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: dir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
      config: { headless: false },
    })
    store.createAgent({
      id: LEAD_COORDINATOR_AGENT_ID,
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: join(dir, 'a0'),
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'Child',
      angle: 'Child',
      profileName: 'codex',
      harness: 'codex',
      status: 'running',
      workspacePath: join(dir, 'a1'),
      scopedChannelId: channels.rootScoped.id,
    })

    const envA0 = { SPRAWL_RUN_ID: run.id, SPRAWL_AGENT_ID: 'a0', SPRAWL_DB_PATH: dbPath }
    const envA1 = { SPRAWL_RUN_ID: run.id, SPRAWL_AGENT_ID: 'a1', SPRAWL_DB_PATH: dbPath }

    // Child a1 is rejected with ROLE_PERMISSION_DENIED
    const denied = await runCtl(['ask-user', '--question', 'Can child call ask-user?', '--json'], {
      env: envA1,
    })
    expect(denied.exitCode).toBe(1)
    expect(denied.stderr).toContain('ROLE_PERMISSION_DENIED')

    // Interactive Lead a0 call persists pending question and returns waiting_for_user
    const interactive = await runCtl(
      [
        'ask-user',
        '--question',
        'Which output format should be default?',
        '--context',
        'Both JSON and YAML parsers are installed.',
        '--options',
        JSON.stringify([
          { label: 'JSON', description: 'Machine friendly' },
          { label: 'YAML', description: 'Human friendly' },
        ]),
        '--json',
      ],
      { env: envA0 },
    )
    expect(interactive.exitCode).toBe(0)
    const parsedInteractive = z
      .object({
        ok: z.literal(true),
        status: z.literal('waiting_for_user'),
        question_id: z.string(),
        message: z.string(),
      })
      .parse(JSON.parse(interactive.stdout))
    expect(store.getPendingUserQuestion(run.id)?.id).toBe(parsedInteractive.question_id)

    // Headless env SPRAWL_HEADLESS=1 auto-proceeds without hanging
    const headlessRes = await runCtl(
      [
        'ask-user',
        '--question',
        'Skip integration tests in CI?',
        '--default-if-headless',
        'Run all tests in CI.',
      ],
      { env: { ...envA0, SPRAWL_HEADLESS: '1' } },
    )
    expect(headlessRes.exitCode).toBe(0)
    expect(headlessRes.stdout).toContain('Headless auto-proceed')
    expect(headlessRes.stdout).toContain('Run all tests in CI.')

    // Missing --question returns INVALID_INPUT
    const missingQ = await runCtl(['ask-user', '--json'], { env: envA0 })
    expect(missingQ.exitCode).toBe(1)
    expect(missingQ.stderr).toContain('INVALID_INPUT')

    // Persisted headless=true run: SPRAWL_HEADLESS=0 forces interactive waiting_for_user,
    // while omitted SPRAWL_HEADLESS falls back to run.config.headless === true.
    store.updateRunConfig(run.id, { config: { ...run.config, headless: true } })
    const explicitInteractive = await runCtl(
      ['ask-user', '--question', 'Interactive resume override?', '--json'],
      { env: { ...envA0, SPRAWL_HEADLESS: '0' } },
    )
    expect(explicitInteractive.exitCode).toBe(0)
    const parsedOverride = z
      .object({
        ok: z.literal(true),
        status: z.literal('waiting_for_user'),
        question_id: z.string(),
      })
      .parse(JSON.parse(explicitInteractive.stdout))
    expect(store.getPendingUserQuestion(run.id)?.id).toBe(parsedOverride.question_id)

    const fallbackHeadless = await runCtl(
      [
        'ask-user',
        '--question',
        'Fallback to persisted headless config?',
        '--default-if-headless',
        'Use persisted headless fallback.',
        '--json',
      ],
      { env: envA0 },
    )
    expect(fallbackHeadless.exitCode).toBe(0)
    const parsedFallback = z
      .object({
        ok: z.literal(true),
        status: z.literal('headless_auto_proceed'),
        assumption: z.string(),
      })
      .parse(JSON.parse(fallbackHeadless.stdout))
    expect(parsedFallback.assumption).toBe('Use persisted headless fallback.')
  })

  it('supports sprawl-ctl propose-solution --source-agent <id> for Lead a0 and rejects non-lead callers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sprawl-ctl-propose-src-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'state.db')
    const wsA0 = join(dir, 'a0')
    const wsA2 = join(dir, 'a2')
    mkdirSync(wsA0, { recursive: true })
    mkdirSync(wsA2, { recursive: true })

    const store = SprawlStore.open(dbPath)
    openStores.push(store)
    const { run, channels } = store.createRun({
      id: 'run-ctl-prop-src',
      prompt: 'Promote a2 via sprawl-ctl',
      mode: 'repo',
      rootPath: dir,
      baseCommit: 'abc1234',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    store.createAgent({
      id: LEAD_COORDINATOR_AGENT_ID,
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: wsA0,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'Running child',
      angle: 'Active branch',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: wsA0,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'Verified fix',
      angle: 'Direct patch',
      profileName: 'codex',
      harness: 'codex',
      status: 'completed',
      workspacePath: wsA2,
      scopedChannelId: channels.rootScoped.id,
    })

    const envA0 = {
      SPRAWL_RUN_ID: run.id,
      SPRAWL_AGENT_ID: LEAD_COORDINATOR_AGENT_ID,
      SPRAWL_DB_PATH: dbPath,
    }
    const envA1 = {
      SPRAWL_RUN_ID: run.id,
      SPRAWL_AGENT_ID: 'a1',
      SPRAWL_DB_PATH: dbPath,
    }

    expect(formatCtlHelp()).toContain('--source-agent <agent-id>')

    const jsonRes = await runCtl(
      ['propose-solution', '--summary', 'Verified a2 directly', '--source-agent', 'a2', '--json'],
      { env: envA0 },
    )
    expect(jsonRes.exitCode).toBe(0)
    const parsed = z
      .object({
        ok: z.literal(true),
        proposal: z.object({
          id: z.string(),
          agentId: z.literal('a0'),
          sourceAgentId: z.literal('a2'),
        }),
      })
      .parse(JSON.parse(jsonRes.stdout))
    expect(store.getProposal(parsed.proposal.id)?.sourceAgentId).toBe('a2')

    const textRes = await runCtl(
      ['propose-solution', '--summary', 'Text output check', '--source-agent', 'a2'],
      { env: envA0 },
    )
    expect(textRes.exitCode).toBe(0)
    expect(textRes.stdout).toContain('promoting source branch a2')

    const deniedRes = await runCtl(
      ['propose-solution', '--summary', 'Child attempt', '--source-agent', 'a2', '--json'],
      { env: envA1 },
    )
    expect(deniedRes.exitCode).toBe(1)
    expect(deniedRes.stderr).toContain('ROLE_PERMISSION_DENIED')
  })
})
