import { mkdtempSync, rmSync } from 'node:fs'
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
import { SprawlStore } from '@/store/index'
import { createWorkspaceManager, detectWorkspace } from '@/workspace/index'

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

    // Child a1 self-completes via sprawl-ctl complete-branch
    const selfRes = await runCtl(
      ['complete-branch', '--summary', 'Verified findings posted', '--json'],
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
    })
    expect(store.getAgent('a1')?.status).toBe('completed')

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
})
