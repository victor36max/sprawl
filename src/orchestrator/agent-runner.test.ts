import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AsyncEventQueue,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
  type CliDriver,
  type HarnessKind,
} from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import { AgentRunner } from '@/orchestrator/agent-runner'
import { MessageRouter } from '@/orchestrator/router'
import { ConcurrencySemaphore } from '@/orchestrator/semaphore'
import type { OrchestratorEvent } from '@/orchestrator/types'
import { SwarmWatchdog } from '@/orchestrator/watchdog'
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
  maxDepth: 2,
  maxAgents: 10,
  maxConcurrent: 2,
  verifyMode: 'pass-fail',
  direction: 'max',
  sandbox: false,
  headless: true,
  profiles: { agy: { name: 'agy', harness: 'agy' } },
  pool: {
    source: 'config',
    profiles: [{ name: 'agy', harness: 'agy' }],
    allProfiles: { agy: { name: 'agy', harness: 'agy' } },
  },
  sources: {},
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

describe('AgentRunner', () => {
  it('persists session IDs, logs JSONL events, delivers turn-boundary digests via sendTurn, and handles warm wakeups', async () => {
    const root = makeTempDir('sprawl-runner-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-1', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-1',
      prompt: 'Run test',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const ws = await wm.createRootWorkspace('a1')
    const a1 = store.createAgent({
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

    const receivedTurns: string[] = []
    let startedOpts: AgentStartOptions | undefined
    const queue = new AsyncEventQueue<AgentTurnEvent>()

    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        startedOpts = opts
        return {
          pid: undefined,
          sessionId: 'sess-init-1',
          async sendTurn(message: string) {
            receivedTurns.push(message)
            queue.push({ type: 'text', text: `ack:${message.slice(0, 12)}` })
            queue.push({ type: 'turn_complete' })
          },
          events: () => queue,
          async stop() {
            queue.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: () => {},
    })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const events: OrchestratorEvent[] = []
    let sleptCount = 0
    let resolveSlept!: () => void
    let sleptPromise = new Promise<void>((r) => {
      resolveSlept = r
    })

    const runner = new AgentRunner({
      runId: run.id,
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
      config: CONFIG,
      semaphore: sem,
      router,
      watchdog: wd,
      ctlBinDir: '/custom/ctl/bin',
      callbacks: {
        emit: (ev) => events.push(ev),
        getMcpEndpointUrl: (id) => `http://127.0.0.1:9999/mcp/agents/${id}`,
        isRunActive: () => true,
        onReconcileStore: async () => {},
        onCheckRunCaps: async () => false,
        onStallDetected: async () => {},
        onAgentFailed: async () => {},
        onAgentSlept: () => {
          sleptCount += 1
          resolveSlept()
        },
        onSessionExited: () => {},
        onScheduleWake: () => {},
      },
    })

    await sem.acquire(a1.id)
    const ok = await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })
    expect(ok).toBe(true)
    expect(startedOpts?.env['PATH']).toContain('/custom/ctl/bin')
    expect(store.getAgent(a1.id)?.cliSessionId).toBe('sess-init-1')

    // Post unread finding while a1 is mid-turn -> turn_complete pushes immediately via sendTurn without sleeping
    store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: null,
      senderLabel: 'peer',
      body: 'Mid-turn insight',
    })

    queue.push({ type: 'session', sessionId: 'sess-updated-2' })
    queue.push({ type: 'text', text: 'working...' })
    queue.push({ type: 'usage', tokensIn: 40, tokensOut: 10, costUsd: 0.01 })
    queue.push({ type: 'turn_complete' })

    // After sendTurn completes turn 2 with no unread messages, a1 transitions to sleeping and frees slot
    await sleptPromise
    expect(sleptCount).toBe(1)
    expect(receivedTurns).toHaveLength(1)
    expect(receivedTurns[0]).toContain('Mid-turn insight')
    expect(store.getAgent(a1.id)?.status).toBe('sleeping')
    expect(store.getAgent(a1.id)?.cliSessionId).toBe('sess-updated-2')
    expect(store.getAgent(a1.id)?.turnCount).toBe(2)
    expect(sem.hasActive(a1.id)).toBe(false)

    // Warm wake on live handle delivers next turn via sendTurn()
    sleptPromise = new Promise<void>((r) => {
      resolveSlept = r
    })
    router.enqueueDirectPrompt(a1.id, 'Warm wake steering')
    await sem.acquire(a1.id)
    const woke = await runner.startOrWakeAgent(a1.id, { resumed: true, isWake: true })
    expect(woke).toBe(true)
    await sleptPromise
    expect(receivedTurns).toHaveLength(2)
    expect(receivedTurns[1]).toContain('Warm wake steering')

    await runner.stopAll('SIGTERM')
    expect(runner.activeSessionCount()).toBe(0)

    const logContent = readFileSync(join(wm.directories.logsDir, `${a1.id}.jsonl`), 'utf8')
    expect(logContent).toContain('sess-updated-2')
    expect(logContent).toContain('turn_complete')
  })

  it('handles tool events, warm sendTurn failure recovery, and non-zero CLI crash exits', async () => {
    const root = makeTempDir('sprawl-runner-err-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-err', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-err',
      prompt: 'Test failure paths',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const ws1 = await wm.createRootWorkspace('a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    let startCount = 0
    let resumedInitialPrompt = ''
    let failedReason = ''
    let resolveFailed!: () => void
    const failedPromise = new Promise<void>((r) => {
      resolveFailed = r
    })
    let resolveSlept!: () => void
    const sleptPromise = new Promise<void>((r) => {
      resolveSlept = r
    })

    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        startCount += 1
        const q = new AsyncEventQueue<AgentTurnEvent>()
        if (startCount === 1) {
          q.push({ type: 'tool_call', toolName: 'read_messages' })
          q.push({ type: 'tool_result', toolName: 'read_messages', toolOutput: '[]' })
          q.push({ type: 'turn_complete' })
          return {
            pid: undefined,
            sessionId: 'sess-crash-1',
            async sendTurn() {
              throw new Error('broken pipe on warm stdin')
            },
            events: () => q,
            async stop() {
              q.close()
            },
          }
        }
        resumedInitialPrompt = opts.initialPrompt
        q.push({ type: 'error', text: 'segfault in tool' })
        q.push({ type: 'exit', exitCode: 139 })
        q.close()
        return {
          pid: undefined,
          sessionId: opts.resumeSessionId ?? 'sess-crash-1',
          async sendTurn() {},
          events: () => q,
          async stop() {
            q.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const outputKinds: string[] = []

    const runner = new AgentRunner({
      runId: run.id,
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
      config: CONFIG,
      semaphore: sem,
      router,
      watchdog: wd,
      callbacks: {
        emit: (ev) => {
          if (ev.type === 'agent_output') {
            outputKinds.push(ev.kind)
          }
        },
        getMcpEndpointUrl: () => '',
        isRunActive: () => true,
        onReconcileStore: async () => {},
        onCheckRunCaps: async () => false,
        onStallDetected: async () => {},
        onAgentFailed: async (_agent, detail) => {
          failedReason = detail
          resolveFailed()
        },
        onAgentSlept: () => {
          resolveSlept()
        },
        onSessionExited: () => {},
        onScheduleWake: () => {},
      },
    })

    await sem.acquire(a1.id)
    await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })
    await sleptPromise
    expect(outputKinds).toContain('tool_call')
    expect(outputKinds).toContain('tool_result')

    // Warm wake fails on sendTurn() -> seamlessly restarts with preserved digest -> crashes with 139 -> failed
    router.enqueueDirectPrompt(a1.id, 'Preserved steering message')
    await sem.acquire(a1.id)
    await runner.startOrWakeAgent(a1.id, { resumed: true, isWake: true })
    await failedPromise

    expect(startCount).toBe(2)
    expect(resumedInitialPrompt).toContain('Preserved steering message')
    expect(store.getAgent(a1.id)?.status).toBe('failed')
    expect(failedReason).toContain('139')
    expect(failedReason).toContain('segfault in tool')
    await runner.stopAll('SIGTERM')
  })

  it('preserves semaphore slot ownership under --max-concurrent 1 when warm sendTurn() fails and restarts fresh', async () => {
    const root = makeTempDir('sprawl-runner-slot-race-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-slot-race', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-slot-race',
      prompt: 'Slot ownership across warm wake failure',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 1,
    })
    const ws1 = await wm.createRootWorkspace('a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    let startCount = 0
    let secondSessionQueue: AsyncEventQueue<AgentTurnEvent> | undefined
    let resolveSlept!: () => void
    let sleptPromise = new Promise<void>((r) => {
      resolveSlept = r
    })

    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        startCount += 1
        const q = new AsyncEventQueue<AgentTurnEvent>()
        if (startCount === 1) {
          q.push({ type: 'turn_complete' })
          return {
            pid: undefined,
            sessionId: 'sess-slot-1',
            async sendTurn() {
              throw new Error('EPIPE dead warm session')
            },
            events: () => q,
            async stop() {
              q.close()
            },
          }
        }
        // Second (restarted) session stays actively in-turn until the test releases it
        secondSessionQueue = q
        return {
          pid: undefined,
          sessionId: 'sess-slot-1',
          async sendTurn() {},
          events: () => q,
          async stop() {
            q.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(1)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })

    const runner = new AgentRunner({
      runId: run.id,
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
      config: { ...CONFIG, maxConcurrent: 1 },
      semaphore: sem,
      router,
      watchdog: wd,
      callbacks: {
        emit: () => {},
        getMcpEndpointUrl: () => '',
        isRunActive: () => true,
        onReconcileStore: async () => {},
        onCheckRunCaps: async () => false,
        onStallDetected: async () => {},
        onAgentFailed: async () => {},
        onAgentSlept: () => {
          resolveSlept()
        },
        onSessionExited: () => {},
        onScheduleWake: () => {},
      },
    })

    // Turn 1: a1 completes turn 1 and sleeps (releasing the sole slot)
    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)
    await sleptPromise
    expect(sem.activeCount).toBe(0)

    // Warm wake acquires the sole slot while a2 is queued behind it
    sleptPromise = new Promise<void>((r) => {
      resolveSlept = r
    })
    router.enqueueDirectPrompt(a1.id, 'Wake with dead warm pipe')
    await sem.acquire(a1.id)

    let a2Acquired = false
    const a2AcquirePromise = sem.acquire('a2').then(() => {
      a2Acquired = true
    })

    // Warm sendTurn() fails -> awaits entry.done -> restarts fresh session;
    // the exiting warm session's .finally MUST NOT release a1's freshly acquired wake slot!
    const woke = await runner.startOrWakeAgent(a1.id, { resumed: true, isWake: true })
    expect(woke).toBe(true)
    expect(startCount).toBe(2)

    // Flush microtasks/timers to verify a2 was NEVER admitted while a1's restarted session runs
    await new Promise((r) => setTimeout(r, 25))
    expect(sem.hasActive(a1.id)).toBe(true)
    expect(sem.activeCount).toBe(1)
    expect(a2Acquired).toBe(false)

    // Completing a1's restarted turn finally releases the slot and admits a2
    secondSessionQueue?.push({ type: 'turn_complete' })
    await sleptPromise
    await a2AcquirePromise
    expect(a2Acquired).toBe(true)
    expect(sem.hasActive('a2')).toBe(true)
    sem.release('a2')

    await runner.stopAll('SIGTERM')
  })
})
