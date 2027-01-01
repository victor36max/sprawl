import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ResolvedRunConfig } from '@/config/loader'
import { SprawlToolService } from '@/mcp/tool-service'
import {
  buildChildAgentEnv,
  enqueueAgentEventLog,
  finalizeCleanSessionExit,
  normalizeAgentUsageEvent,
  prepareFreshAgentStartOptions,
  transitionPostTurnToSleep,
} from '@/orchestrator/agent-launch'
import { MessageRouter, wakeParentIfAllChildrenTerminal } from '@/orchestrator/router'
import type { OrchestratorEvent } from '@/orchestrator/types'
import { SwarmWatchdog } from '@/orchestrator/watchdog'
import {
  BRANCH_FOLD_KIND,
  LEAD_COORDINATOR_AGENT_ID,
  loadProjectMemory,
  SprawlStore,
} from '@/store/index'
import { detectWorkspace } from '@/workspace/detect'
import { captureWorktreeSnapshot, inspectWorktreePatch, runGit } from '@/workspace/git'
import { createWorkspaceManager } from '@/workspace/manager'
import { promoteRepoResult } from '@/workspace/promote'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const CONFIG: ResolvedRunConfig = {
  branchFactor: 2,
  maxDepth: 2,
  maxAgents: 8,
  maxConcurrent: 2,
  workspaceMode: 'auto',
  theme: 'auto',
  sandbox: false,
  headless: true,
  profiles: {
    agy: { name: 'agy', harness: 'agy' },
  },
  pool: {
    source: 'config',
    profiles: [{ name: 'agy', harness: 'agy' }],
    allProfiles: { agy: { name: 'agy', harness: 'agy' } },
  },
  sources: {},
}

function fixedTestClock(): Date {
  return new Date('2026-12-31T15:00:00.000Z')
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

describe('orchestrator/agent-launch', () => {
  it('builds child environment variables with workspace/extra overrides, reserved SPRAWL_* invariants, and ctlBinDir PATH prepending', async () => {
    const root = makeTempDir('sprawl-launch-env-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'launch-env', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'launch-env',
      prompt: 'Build env',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const ws = await wm.createRootWorkspace('a1')
    const agent = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: ws.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const env = buildChildAgentEnv({
      runId: run.id,
      agent,
      sharedDir: wm.directories.sharedDir,
      agentSharedDir: ws.agentSharedDir,
      dbPath: store.dbPath,
      workspaceEnv: { CUSTOM_FLAG: 'from-ws', SPRAWL_AGENT_ID: 'spoofed' },
      extraEnv: { EXTRA_VAR: 'from-extra' },
      ctlBinDir: '/custom/ctl-bin',
    })

    expect(env['SPRAWL_RUN_ID']).toBe(run.id)
    expect(env['SPRAWL_AGENT_ID']).toBe('a1')
    expect(env['SPRAWL_DB_PATH']).toBe(store.dbPath)
    expect(env['SPRAWL_WORKSPACE_PATH']).toBe(ws.path)
    expect(env['SPRAWL_SHARED_DIR']).toBe(wm.directories.sharedDir)
    expect(env['SPRAWL_AGENT_SHARED_DIR']).toBe(ws.agentSharedDir)
    expect(env['CUSTOM_FLAG']).toBe('from-ws')
    expect(env['EXTRA_VAR']).toBe('from-extra')
    expect(env['PATH']?.startsWith('/custom/ctl-bin')).toBe(true)
  })

  it('prepares fresh launch options with findings/dead-ends/steering and handles wake vs no-pending-work', async () => {
    const root = makeTempDir('sprawl-launch-opts-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'launch-opts', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'launch-opts',
      prompt: 'Launch options test',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const ws = await wm.createRootWorkspace('a1')
    const agent = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.updateAgentSession(agent.id, 'sess-prev-1')
    const agentWithSession = store.getAgent(agent.id)!

    store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: null,
      senderLabel: 'peer',
      body: 'Shared finding alpha',
    })
    store.postChannelMessage({
      runId: run.id,
      channelId: channels.deadEnds.id,
      senderAgentId: null,
      senderLabel: 'peer',
      body: 'Dead end beta',
    })

    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    router.enqueueDirectPrompt(agent.id, 'Priority steering note')

    const initialPrepared = prepareFreshAgentStartOptions({
      runId: run.id,
      store,
      workspaceManager: wm,
      config: CONFIG,
      router,
      run,
      agent: agentWithSession,
      resumed: true,
      isWake: false,
      mcpEndpointUrl: 'http://127.0.0.1:4321/mcp',
      stopGraceMs: 2_500,
    })

    expect(initialPrepared.kind).toBe('ready')
    if (initialPrepared.kind === 'ready') {
      expect(initialPrepared.startOptions.resumeSessionId).toBe('sess-prev-1')
      expect(initialPrepared.startOptions.stopGraceMs).toBe(2_500)
      expect(initialPrepared.startOptions.mcpEndpointUrl).toBe('http://127.0.0.1:4321/mcp')
      expect(initialPrepared.startOptions.initialPrompt).toContain('Shared finding alpha')
      expect(initialPrepared.startOptions.initialPrompt).toContain('Dead end beta')
      expect(initialPrepared.startOptions.initialPrompt).toContain('Priority steering note')
    }

    // After draining above, a wake launch with zero unread messages returns no_pending_work
    const noopWake = prepareFreshAgentStartOptions({
      runId: run.id,
      store,
      workspaceManager: wm,
      config: CONFIG,
      router,
      run,
      agent: agentWithSession,
      resumed: true,
      isWake: true,
      mcpEndpointUrl: 'http://127.0.0.1:4321/mcp',
      stopGraceMs: 2_500,
    })
    expect(noopWake).toEqual({ kind: 'no_pending_work' })

    // Adding a direct prompt makes wake launch ready with the digest
    router.enqueueDirectPrompt(agent.id, 'Wake up with fresh directive')
    const activeWake = prepareFreshAgentStartOptions({
      runId: run.id,
      store,
      workspaceManager: wm,
      config: CONFIG,
      router,
      run,
      agent: agentWithSession,
      resumed: true,
      isWake: true,
      mcpEndpointUrl: 'http://127.0.0.1:4321/mcp',
      stopGraceMs: 2_500,
    })
    expect(activeWake.kind).toBe('ready')
    if (activeWake.kind === 'ready') {
      expect(activeWake.startOptions.initialPrompt).toContain('Wake up with fresh directive')
    }
  })

  it('normalizes usage events and persists serialized JSONL agent event logs', async () => {
    expect(normalizeAgentUsageEvent({ tokensIn: 120, tokensOut: 45, costUsd: 0.0125 })).toEqual({
      tokensIn: 120,
      tokensOut: 45,
      costUsd: 0.0125,
    })
    expect(normalizeAgentUsageEvent({ tokensIn: -5, tokensOut: 1.5, costUsd: Number.NaN })).toEqual(
      { tokensIn: 0, tokensOut: 0, costUsd: 0 },
    )

    const logsDir = join(makeTempDir('sprawl-launch-logs-'), 'logs')
    const logWrites = new Map<string, Promise<void>>()

    enqueueAgentEventLog({
      logsDir,
      agentId: 'a0',
      event: { type: 'text', text: 'hello' },
      logWrites,
      clock: fixedTestClock,
    })
    enqueueAgentEventLog({
      logsDir,
      agentId: 'a0',
      event: { type: 'turn_complete' },
      logWrites,
      clock: fixedTestClock,
    })

    await Promise.all(logWrites.values())
    const lines = readFileSync(join(logsDir, 'a0.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line): unknown => JSON.parse(line))

    expect(lines).toEqual([
      { timestamp: '2026-12-31T15:00:00.000Z', type: 'text', text: 'hello' },
      { timestamp: '2026-12-31T15:00:00.000Z', type: 'turn_complete' },
    ])
  })

  it('prioritizes onWakeIfAllChildrenTerminal over unread Branch Fold cards on post-turn yield and falls back once already notified', () => {
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'run-yield-priority',
      prompt: 'Stateful post-turn yield priority test',
      mode: 'non-repo',
      rootPath: '/tmp/yield-priority',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })

    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Root lead',
      angle: 'Coordinate',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/yield-priority',
      scopedChannelId: channels.rootScoped.id,
    })
    store.setChannelOwner(channels.rootScoped.id, a0.id)

    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Child branch',
      angle: 'Explore',
      profileName: 'agy',
      harness: 'agy',
      status: 'completed',
      workspacePath: '/tmp/yield-priority',
      scopedChannelId: channels.rootScoped.id,
    })

    // While a0 is mid-turn, a1 completes and posts an unread Branch Fold card to #root
    const foldMsg = store.postChannelMessage({
      runId: run.id,
      channelId: channels.rootScoped.id,
      senderAgentId: a1.id,
      senderLabel: 'a1 (agy)',
      body: '[Branch Fold] a1 (completed)\nSummary: Verified fix.',
      metadata: { kind: BRANCH_FOLD_KIND, targetAgentId: a1.id },
    })

    const routerWakes: Array<{ readonly agentId: string; readonly reason: string }> = []
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => routerWakes.push({ agentId: req.agentId, reason: req.reason }),
    })
    router.markTurnStarted(a0.id)
    router.routeMessagePosted({
      channel: channels.rootScoped,
      message: foldMsg,
      senderAgentId: a1.id,
    })
    // Precondition: unread Branch Fold card makes router.hasPendingWork(a0) true
    expect(router.hasPendingWork(a0.id)).toBe(true)

    const scheduledWakes: Array<{
      readonly agentId: string
      readonly reason: string
      readonly priority: number
    }> = []
    const scheduleWake = (agentId: string, reason: string, priority: number) => {
      scheduledWakes.push({ agentId, reason, priority })
    }
    const notifiedAllChildrenDoneParents = new Set<string>()
    const emitted: OrchestratorEvent[] = []
    const sleptAgents: string[] = []
    let slotReleases = 0

    // Step 1: a0 yields its turn -> onWakeIfAllChildrenTerminal must win over router.hasPendingWork
    const yielded = transitionPostTurnToSleep({
      runId: run.id,
      store,
      router,
      agentId: a0.id,
      releaseSlot: () => {
        slotReleases += 1
      },
      onScheduleWake: scheduleWake,
      onWakeIfAllChildrenTerminal: (agent) =>
        wakeParentIfAllChildrenTerminal({
          store,
          router,
          parent: agent,
          notifiedAllChildrenDoneParents,
          scheduleWake,
        }),
      onAgentSlept: (agent) => sleptAgents.push(agent.id),
      clock: fixedTestClock,
      emit: (event) => emitted.push(event),
    })

    expect(yielded).toBe(true)
    expect(slotReleases).toBe(1)
    expect(store.getAgent(a0.id)?.status).toBe('sleeping')
    expect(sleptAgents).toEqual([a0.id])
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({
      type: 'agent_status_changed',
      previousStatus: 'running',
      agent: { id: a0.id, status: 'sleeping' },
    })
    // Only the all_children_completed wake is scheduled — NOT unread_after_yield
    expect(scheduledWakes).toEqual([
      { agentId: a0.id, reason: 'all_children_completed', priority: 12 },
    ])

    // Draining a0's wake digest delivers BOTH the all-children synthesis prompt and the Branch Fold card
    const digest = router.drainWakeDigest(a0.id)
    expect(digest.action).toBe('send_turn')
    if (digest.action === 'send_turn') {
      expect(digest.message).toContain('All child branches under `a0` have finished')
      expect(digest.message).toContain('[Branch Fold] a1 (completed)')
    }

    // Step 2: Subsequent turn after all_children_completed was already notified falls back to unread_after_yield
    store.transitionAgentStatus(a0.id, 'running')
    const followUpMsg = store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: a1.id,
      senderLabel: 'a1 (agy)',
      body: 'Late addendum finding',
    })
    router.routeMessagePosted({
      channel: channels.findings,
      message: followUpMsg,
      senderAgentId: a1.id,
    })
    expect(router.hasPendingWork(a0.id)).toBe(true)

    scheduledWakes.length = 0
    transitionPostTurnToSleep({
      runId: run.id,
      store,
      router,
      agentId: a0.id,
      releaseSlot: () => {
        slotReleases += 1
      },
      onScheduleWake: scheduleWake,
      onWakeIfAllChildrenTerminal: (agent) =>
        wakeParentIfAllChildrenTerminal({
          store,
          router,
          parent: agent,
          notifiedAllChildrenDoneParents,
          scheduleWake,
        }),
      onAgentSlept: (agent) => sleptAgents.push(agent.id),
      clock: fixedTestClock,
      emit: (event) => emitted.push(event),
    })

    expect(slotReleases).toBe(2)
    expect(scheduledWakes).toEqual([{ agentId: a0.id, reason: 'unread_after_yield', priority: 8 }])
  })

  it('prioritizes onWakeIfAllChildrenTerminal over unread Branch Fold cards on clean session exit without stalling, and respects fallback and pendingStarts', async () => {
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'run-clean-exit-priority',
      prompt: 'Stateful clean exit priority test',
      mode: 'non-repo',
      rootPath: '/tmp/clean-exit-priority',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })

    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Root lead',
      angle: 'Coordinate',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/clean-exit-priority',
      scopedChannelId: channels.rootScoped.id,
    })
    store.setChannelOwner(channels.rootScoped.id, a0.id)

    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Child branch',
      angle: 'Explore',
      profileName: 'agy',
      harness: 'agy',
      status: 'completed',
      workspacePath: '/tmp/clean-exit-priority',
      scopedChannelId: channels.rootScoped.id,
    })

    const foldMsg = store.postChannelMessage({
      runId: run.id,
      channelId: channels.rootScoped.id,
      senderAgentId: a1.id,
      senderLabel: 'a1 (agy)',
      body: '[Branch Fold] a1 (completed)\nSummary: Clean exit race fold.',
      metadata: { kind: BRANCH_FOLD_KIND, targetAgentId: a1.id },
    })

    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: () => {},
    })
    router.markTurnStarted(a0.id)
    router.routeMessagePosted({
      channel: channels.rootScoped,
      message: foldMsg,
      senderAgentId: a1.id,
    })
    expect(router.hasPendingWork(a0.id)).toBe(true)

    const watchdog = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: fixedTestClock().getTime(),
    })
    const scheduledWakes: Array<{
      readonly agentId: string
      readonly reason: string
      readonly priority: number
    }> = []
    const scheduleWake = (agentId: string, reason: string, priority: number) => {
      scheduledWakes.push({ agentId, reason, priority })
    }
    const notifiedAllChildrenDoneParents = new Set<string>()
    const emitted: OrchestratorEvent[] = []
    const stallDecisions: string[] = []
    const sleptAgents: string[] = []
    let detachCount = 0
    let releaseCount = 0

    // Step 1: Clean exit while unread Branch Fold card is queued and all children are terminal
    await finalizeCleanSessionExit({
      runId: run.id,
      store,
      router,
      watchdog,
      currentAgent: store.getAgent(a0.id)!,
      pendingStarts: new Set<string>(),
      detachSession: () => {
        detachCount += 1
      },
      releaseSlot: () => {
        releaseCount += 1
      },
      onScheduleWake: scheduleWake,
      onWakeIfAllChildrenTerminal: (agent) =>
        wakeParentIfAllChildrenTerminal({
          store,
          router,
          parent: agent,
          notifiedAllChildrenDoneParents,
          scheduleWake,
        }),
      onStallDetected: async (decision) => {
        stallDecisions.push(decision.reason)
      },
      onAgentSlept: (agent) => sleptAgents.push(agent.id),
      clock: fixedTestClock,
      emit: (event) => emitted.push(event),
    })

    expect(detachCount).toBe(1)
    expect(releaseCount).toBe(1)
    expect(store.getAgent(a0.id)?.status).toBe('sleeping')
    expect(stallDecisions).toEqual([])
    expect(sleptAgents).toEqual([])
    expect(scheduledWakes).toEqual([
      { agentId: a0.id, reason: 'all_children_completed', priority: 12 },
    ])

    const digest = router.drainWakeDigest(a0.id)
    expect(digest.action).toBe('send_turn')
    if (digest.action === 'send_turn') {
      expect(digest.message).toContain('All child branches under `a0` have finished')
      expect(digest.message).toContain('[Branch Fold] a1 (completed)')
    }

    // Step 2: Clean exit on a subsequent turn (already notified) falls back to unread_after_clean_exit
    store.transitionAgentStatus(a0.id, 'running')
    router.markTurnStarted(a0.id)
    const lateMsg = store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: a1.id,
      senderLabel: 'a1 (agy)',
      body: 'Additional finding before clean exit',
    })
    router.routeMessagePosted({
      channel: channels.findings,
      message: lateMsg,
      senderAgentId: a1.id,
    })

    scheduledWakes.length = 0
    await finalizeCleanSessionExit({
      runId: run.id,
      store,
      router,
      watchdog,
      currentAgent: store.getAgent(a0.id)!,
      pendingStarts: new Set<string>(),
      detachSession: () => {
        detachCount += 1
      },
      releaseSlot: () => {
        releaseCount += 1
      },
      onScheduleWake: scheduleWake,
      onWakeIfAllChildrenTerminal: (agent) =>
        wakeParentIfAllChildrenTerminal({
          store,
          router,
          parent: agent,
          notifiedAllChildrenDoneParents,
          scheduleWake,
        }),
      onStallDetected: async (decision) => {
        stallDecisions.push(decision.reason)
      },
      onAgentSlept: (agent) => sleptAgents.push(agent.id),
      clock: fixedTestClock,
      emit: (event) => emitted.push(event),
    })

    expect(detachCount).toBe(2)
    expect(releaseCount).toBe(2)
    expect(stallDecisions).toEqual([])
    expect(scheduledWakes).toEqual([
      { agentId: a0.id, reason: 'unread_after_clean_exit', priority: 8 },
    ])

    // Step 3: When pendingStarts already tracks a0, clean exit releases slot and does not double-wake
    store.transitionAgentStatus(a0.id, 'running')
    scheduledWakes.length = 0
    await finalizeCleanSessionExit({
      runId: run.id,
      store,
      router,
      watchdog,
      currentAgent: store.getAgent(a0.id)!,
      pendingStarts: new Set<string>([a0.id]),
      detachSession: () => {
        detachCount += 1
      },
      releaseSlot: () => {
        releaseCount += 1
      },
      onScheduleWake: scheduleWake,
      onWakeIfAllChildrenTerminal: (agent) =>
        wakeParentIfAllChildrenTerminal({
          store,
          router,
          parent: agent,
          notifiedAllChildrenDoneParents,
          scheduleWake,
        }),
      onStallDetected: async (decision) => {
        stallDecisions.push(decision.reason)
      },
      onAgentSlept: (agent) => sleptAgents.push(agent.id),
      clock: fixedTestClock,
      emit: (event) => emitted.push(event),
    })

    expect(detachCount).toBe(3)
    expect(releaseCount).toBe(3)
    expect(scheduledWakes).toEqual([])
    expect(stallDecisions).toEqual([])
  })

  it('injects cross-run project memory, auto-expires stale dead ends on file changes, and keeps .sprawl/memory.* out of git diffs & promoted branches', async () => {
    const repoDir = makeTempDir('sprawl-git-memory-e2e-')
    // Intentionally do NOT add .sprawl/ to .gitignore to verify git snapshot/diff/promotion exclusion directly!
    mkdirSync(join(repoDir, 'src'), { recursive: true })
    writeFileSync(join(repoDir, 'src', 'core.ts'), 'export const core = 1\n', 'utf8')
    await runGit(['init'], { cwd: repoDir })
    await runGit(['config', 'user.email', 'test@sprawl.local'], { cwd: repoDir })
    await runGit(['config', 'user.name', 'Sprawl Test'], { cwd: repoDir })
    await runGit(['add', '.'], { cwd: repoDir })
    await runGit(['commit', '-m', 'initial commit'], { cwd: repoDir })

    const detection1 = await detectWorkspace(repoDir)
    expect(detection1.mode).toBe('repo')
    expect(detection1.workspaceMode).toBe('worktree')
    if (detection1.workspaceMode !== 'worktree') {
      throw new Error('Expected worktree detection')
    }

    // Run 1: No memory exists initially -> launching a0 must NOT create .sprawl/memory.*
    const wm1 = createWorkspaceManager({
      runId: 'run-mem-git-1',
      detection: detection1,
    })
    const a0Ws1 = await wm1.createRootWorkspace(LEAD_COORDINATOR_AGENT_ID)
    const store1 = SprawlStore.open(join(wm1.directories.runDir, 'state.db'))
    openStores.push(store1)
    const { run: run1, channels: ch1 } = store1.createRun({
      id: 'run-mem-git-1',
      prompt: 'Fix core.ts bug',
      mode: 'repo',
      workspaceMode: 'worktree',
      rootPath: detection1.rootPath,
      baseCommit: detection1.baseCommit,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const a0Run1 = store1.createAgent({
      id: LEAD_COORDINATOR_AGENT_ID,
      runId: run1.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead angle',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: a0Ws1.path,
      scopedChannelId: ch1.rootScoped.id,
    })
    const router1 = new MessageRouter({ store: store1, runId: run1.id, onWakeAgent: () => {} })
    const prep1 = prepareFreshAgentStartOptions({
      runId: run1.id,
      store: store1,
      workspaceManager: wm1,
      config: CONFIG,
      router: router1,
      run: run1,
      agent: a0Run1,
      resumed: false,
      isWake: false,
      mcpEndpointUrl: 'http://127.0.0.1:9999/mcp/agents/a0',
      stopGraceMs: 1_000,
    })
    expect(prep1.kind).toBe('ready')
    if (prep1.kind === 'ready') {
      expect(prep1.startOptions.initialPrompt).not.toContain('## Project Memory')
    }
    expect(existsSync(join(repoDir, '.sprawl', 'memory.json'))).toBe(false)
    expect(existsSync(join(repoDir, '.sprawl', 'memory.md'))).toBe(false)

    // Lead a0 remembers an invariant and a path-fingerprinted dead end during Run 1
    const toolService = new SprawlToolService({ store: store1 })
    toolService.rememberFact(
      { runId: run1.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      {
        kind: 'invariant',
        summary: 'core.ts exports must stay pure functions',
        paths: ['src/core.ts'],
      },
    )
    const savedDeadEnd = toolService.rememberFact(
      { runId: run1.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      {
        kind: 'dead_end',
        summary: 'Mutate global state inside core.ts',
        root_cause: 'Breaks parallel test isolation',
        reopen_if: 'core.ts introduces per-request context',
        paths: ['src/core.ts'],
      },
    )

    // Also plant a stray .sprawl/memory.md inside a0's worktree alongside a real source edit
    mkdirSync(join(a0Ws1.path, '.sprawl'), { recursive: true })
    writeFileSync(join(a0Ws1.path, '.sprawl', 'memory.md'), '# stray memory\n', 'utf8')
    writeFileSync(join(a0Ws1.path, 'src', 'core.ts'), 'export const core = 42\n', 'utf8')

    // Verify .sprawl/memory.* never pollutes snapshot, inspectWorktreePatch, winner.patch, or promoted branch!
    const snapshot = await captureWorktreeSnapshot({
      worktreePath: a0Ws1.path,
      repoRoot: detection1.rootPath,
      message: 'snapshot with memory present',
    })
    const patchInspect = await inspectWorktreePatch({
      worktreePath: a0Ws1.path,
      baseCommit: detection1.baseCommit,
    })
    expect(patchInspect.diffStats.changedFiles).toEqual(['src/core.ts'])
    expect(patchInspect.patch).not.toContain('.sprawl/memory')

    const promoted = await promoteRepoResult({
      runId: run1.id,
      winnerAgentId: LEAD_COORDINATOR_AGENT_ID,
      winnerWorkspacePath: a0Ws1.path,
      detection: detection1,
      runDir: wm1.directories.runDir,
      strategy: 'branch',
      reportInput: {
        runId: run1.id,
        prompt: run1.prompt,
        mode: 'repo',
        workspaceMode: 'worktree',
        rootPath: detection1.rootPath,
        status: 'completed',
        baseCommit: detection1.baseCommit,
        startedAt: '2027-01-01T00:00:00.000Z',
        completedAt: '2027-01-01T00:01:00.000Z',
        totalAgents: 1,
        maxDepthReached: 0,
        totalTokensIn: 0,
        totalTokensOut: 0,
        totalCostUsd: 0,
        agents: [],
        findings: [],
        deadEnds: [],
      },
    })
    expect(promoted.diffStats.changedFiles).toEqual(['src/core.ts'])
    expect(readFileSync(promoted.patchPath, 'utf8')).not.toContain('.sprawl/')
    const branchFiles = await runGit(['ls-tree', '-r', '--name-only', promoted.branchName!], {
      cwd: detection1.rootPath,
    })
    expect(branchFiles.stdout).not.toContain('.sprawl')
    expect(snapshot.wasDirty).toBe(true)

    // Run 2 (before modifying src/core.ts in rootPath): both invariant and dead_end inject into a0 & worker a1
    const wm2 = createWorkspaceManager({
      runId: 'run-mem-git-2',
      detection: detection1,
    })
    const a0Ws2 = await wm2.createRootWorkspace(LEAD_COORDINATOR_AGENT_ID)
    const a1Ws2 = await wm2.createChildWorkspace(LEAD_COORDINATOR_AGENT_ID, 'a1')
    const store2 = SprawlStore.open(join(wm2.directories.runDir, 'state.db'))
    openStores.push(store2)
    const { run: run2, channels: ch2 } = store2.createRun({
      id: 'run-mem-git-2',
      prompt: 'Extend core.ts safely',
      mode: 'repo',
      workspaceMode: 'worktree',
      rootPath: detection1.rootPath,
      baseCommit: detection1.baseCommit,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const a0Run2 = store2.createAgent({
      id: LEAD_COORDINATOR_AGENT_ID,
      runId: run2.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead angle',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: a0Ws2.path,
      scopedChannelId: ch2.rootScoped.id,
    })
    const a1Run2 = store2.createAgent({
      id: 'a1',
      runId: run2.id,
      parentId: a0Run2.id,
      depth: 1,
      hypothesis: 'Explore pure refactor',
      angle: 'Functional design',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: a1Ws2.path,
      scopedChannelId: ch2.rootScoped.id,
    })
    const router2 = new MessageRouter({ store: store2, runId: run2.id, onWakeAgent: () => {} })

    const prep2A0 = prepareFreshAgentStartOptions({
      runId: run2.id,
      store: store2,
      workspaceManager: wm2,
      config: CONFIG,
      router: router2,
      run: run2,
      agent: a0Run2,
      resumed: false,
      isWake: false,
      mcpEndpointUrl: 'http://127.0.0.1:9999/mcp/agents/a0',
      stopGraceMs: 1_000,
    })
    const prep2A1 = prepareFreshAgentStartOptions({
      runId: run2.id,
      store: store2,
      workspaceManager: wm2,
      config: CONFIG,
      router: router2,
      run: run2,
      agent: a1Run2,
      resumed: false,
      isWake: false,
      mcpEndpointUrl: 'http://127.0.0.1:9999/mcp/agents/a1',
      stopGraceMs: 1_000,
    })
    expect(prep2A0.kind).toBe('ready')
    expect(prep2A1.kind).toBe('ready')
    if (prep2A0.kind === 'ready' && prep2A1.kind === 'ready') {
      for (const prompt of [
        prep2A0.startOptions.initialPrompt,
        prep2A1.startOptions.initialPrompt,
      ]) {
        expect(prompt).toContain('## Project Memory (`.sprawl/memory.md`)')
        expect(prompt).toContain('core.ts exports must stay pure functions')
        expect(prompt).toContain('Mutate global state inside core.ts')
      }
    }

    // Now modify src/core.ts in rootPath -> Run 3 auto-expires the dead end and omits it from prompts while keeping the invariant!
    writeFileSync(join(repoDir, 'src', 'core.ts'), 'export const core = 99\n', 'utf8')
    const prep3A0 = prepareFreshAgentStartOptions({
      runId: run2.id,
      store: store2,
      workspaceManager: wm2,
      config: CONFIG,
      router: router2,
      run: run2,
      agent: a0Run2,
      resumed: false,
      isWake: false,
      mcpEndpointUrl: 'http://127.0.0.1:9999/mcp/agents/a0',
      stopGraceMs: 1_000,
    })
    expect(prep3A0.kind).toBe('ready')
    if (prep3A0.kind === 'ready') {
      expect(prep3A0.startOptions.initialPrompt).toContain(
        'core.ts exports must stay pure functions',
      )
      expect(prep3A0.startOptions.initialPrompt).not.toContain('Mutate global state inside core.ts')
    }
    const postExpire = loadProjectMemory(repoDir)
    expect(postExpire.expiredDeadEnds.map((e) => e.id)).toEqual([savedDeadEnd.entry.id])

    await wm1.cleanupRunWorkspaces()
    await wm2.cleanupRunWorkspaces()
  })

  it('works identically in non-repo sandbox directories without git and excludes .sprawl/memory.* from sandbox seeding', async () => {
    const dir = makeTempDir('sprawl-nonrepo-memory-e2e-')
    writeFileSync(join(dir, 'brief.md'), 'Original brief\n', 'utf8')

    const detection = await detectWorkspace(dir)
    expect(detection.mode).toBe('non-repo')
    expect(detection.workspaceMode).toBe('sandbox')

    const wm = createWorkspaceManager({
      runId: 'run-nonrepo-mem',
      detection,
      runDir: join(dir, '.sprawl', 'runs', 'run-nonrepo-mem'),
    })
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)
    const { run, channels } = store.createRun({
      id: 'run-nonrepo-mem',
      prompt: 'Analyze brief.md',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: detection.rootPath,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })

    const a0Ws = await wm.createRootWorkspace(LEAD_COORDINATOR_AGENT_ID)
    const a0 = store.createAgent({
      id: LEAD_COORDINATOR_AGENT_ID,
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead angle',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: a0Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const service = new SprawlToolService({ store })
    service.rememberFact(
      { runId: run.id, agentId: LEAD_COORDINATOR_AGENT_ID },
      {
        kind: 'dead_end',
        summary: 'Assume brief.md uses CSV sections',
        root_cause: 'brief.md is freeform Markdown',
        paths: ['brief.md'],
      },
    )

    // Subsequent sandbox creation must NOT copy .sprawl/memory.* into agent sandboxes
    const wmNext = createWorkspaceManager({
      runId: 'run-nonrepo-mem-2',
      detection,
      runDir: join(dir, '.sprawl', 'runs', 'run-nonrepo-mem-2'),
    })
    const nextWs = await wmNext.createRootWorkspace(LEAD_COORDINATOR_AGENT_ID)
    expect(existsSync(join(nextWs.path, 'brief.md'))).toBe(true)
    expect(existsSync(join(nextWs.path, '.sprawl'))).toBe(false)

    // Before modifying brief.md: dead_end is injected into initial prompt
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const beforeMod = prepareFreshAgentStartOptions({
      runId: run.id,
      store,
      workspaceManager: wmNext,
      config: CONFIG,
      router,
      run,
      agent: a0,
      resumed: false,
      isWake: false,
      mcpEndpointUrl: 'http://127.0.0.1:9999/mcp/agents/a0',
      stopGraceMs: 1_000,
    })
    expect(beforeMod.kind).toBe('ready')
    if (beforeMod.kind === 'ready') {
      expect(beforeMod.startOptions.initialPrompt).toContain('Assume brief.md uses CSV sections')
    }

    // Modify brief.md without git -> dead_end expires automatically on next prompt prep
    writeFileSync(join(dir, 'brief.md'), 'Updated brief with CSV table\n', 'utf8')
    const afterMod = prepareFreshAgentStartOptions({
      runId: run.id,
      store,
      workspaceManager: wmNext,
      config: CONFIG,
      router,
      run,
      agent: a0,
      resumed: false,
      isWake: false,
      mcpEndpointUrl: 'http://127.0.0.1:9999/mcp/agents/a0',
      stopGraceMs: 1_000,
    })
    expect(afterMod.kind).toBe('ready')
    if (afterMod.kind === 'ready') {
      expect(afterMod.startOptions.initialPrompt).not.toContain('Assume brief.md uses CSV sections')
      expect(afterMod.startOptions.initialPrompt).not.toContain('## Project Memory')
    }
  })

  it('injects resolved seed_elite_ids metadata into a next-cohort child initial prompt in prepareFreshAgentStartOptions', async () => {
    const root = makeTempDir('sprawl-launch-seeded-elites-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'run-launch-elites', detection })
    await wm.init()
    const a0Ws = await wm.createRootWorkspace(LEAD_COORDINATOR_AGENT_ID)
    const a1Ws = await wm.createChildWorkspace(LEAD_COORDINATOR_AGENT_ID, 'a1')
    const a2Ws = await wm.createChildWorkspace(LEAD_COORDINATOR_AGENT_ID, 'a2')

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'run-launch-elites',
      prompt: 'Design high-throughput parser',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: root,
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
    })

    const a0 = store.createAgent({
      id: LEAD_COORDINATOR_AGENT_ID,
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: a0Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Zero-copy byte scanner',
      angle: 'Zero allocation',
      profileName: 'claude-opus',
      harness: 'claude',
      status: 'completed',
      workspacePath: a1Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Table-driven finite automaton',
      angle: 'DFA lookup table',
      profileName: 'codex-high',
      harness: 'codex',
      status: 'completed',
      workspacePath: a2Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const toolService = new SprawlToolService({
      store,
      harnessPool: [
        { name: 'agy', harness: 'agy' },
        { name: 'claude-opus', harness: 'claude' },
      ],
      callbacks: {
        createChildWorkspace: async (req) => {
          const ws = await wm.createChildWorkspace(req.parent.id, req.childId)
          return ws.path
        },
      },
    })

    const e1 = await toolService.recordElite(
      { runId: run.id, agentId: a0.id },
      {
        agent_id: 'a1',
        niche: 'zero-copy-scanner',
        summary: 'Zero-copy slice scanner with SIMD whitespace skip',
        evidence: '1.8 GB/s throughput on fixture corpus',
        score: 1800,
      },
    )
    const e2 = await toolService.recordElite(
      { runId: run.id, agentId: a0.id },
      {
        agent_id: 'a2',
        niche: 'table-dfa',
        summary: 'Compact 256-entry state transition table',
        evidence: '1.6 GB/s throughput with branchless dispatch',
        score: 1600,
      },
    )

    const spawned = await toolService.spawnChildren(
      { runId: run.id, agentId: a0.id },
      {
        children: [
          {
            kind: 'synthesizer',
            hypothesis: 'Cross over zero-copy slices with branchless DFA dispatch',
            angle: 'Evolutionary crossover',
            seed_elite_ids: [e1.elite.id, e2.elite.id],
          },
        ],
      },
    )
    const child = spawned.children[0]!
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const prepared = prepareFreshAgentStartOptions({
      runId: run.id,
      store,
      workspaceManager: wm,
      config: CONFIG,
      router,
      run,
      agent: child,
      resumed: false,
      isWake: false,
      mcpEndpointUrl: `http://127.0.0.1:9999/mcp/agents/${child.id}`,
      stopGraceMs: 1_000,
    })

    expect(prepared.kind).toBe('ready')
    if (prepared.kind === 'ready') {
      expect(prepared.startOptions.initialPrompt).toContain(
        '## Seeded Elites (Crossover & Mutation Context)',
      )
      expect(prepared.startOptions.initialPrompt).toContain(e1.elite.id)
      expect(prepared.startOptions.initialPrompt).toContain('zero-copy-scanner')
      expect(prepared.startOptions.initialPrompt).toContain('Branch `a1`')
      expect(prepared.startOptions.initialPrompt).toContain(e2.elite.id)
      expect(prepared.startOptions.initialPrompt).toContain('table-dfa')
      expect(prepared.startOptions.initialPrompt).toContain('Branch `a2`')
    }
  })
})
