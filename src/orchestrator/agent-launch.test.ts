import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ResolvedRunConfig } from '@/config/loader'
import {
  buildChildAgentEnv,
  enqueueAgentEventLog,
  normalizeAgentUsageEvent,
  prepareFreshAgentStartOptions,
} from '@/orchestrator/agent-launch'
import { MessageRouter } from '@/orchestrator/router'
import { SprawlStore } from '@/store/index'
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
  leadFraming: true,
  maxDepth: 2,
  maxAgents: 8,
  maxConcurrent: 2,
  verifyMode: 'pass-fail',
  direction: 'max',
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
})
