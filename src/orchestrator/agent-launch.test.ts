import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ResolvedRunConfig } from '@/config/loader'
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
import { BRANCH_FOLD_KIND, SprawlStore } from '@/store/index'
import { detectWorkspace } from '@/workspace/detect'
import { createWorkspaceManager } from '@/workspace/manager'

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
})
