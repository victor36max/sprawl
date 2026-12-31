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
import { ProfileHealthTracker } from '@/orchestrator/profile-health'
import { MessageRouter } from '@/orchestrator/router'
import { ConcurrencySemaphore } from '@/orchestrator/semaphore'
import type { OrchestratorEvent } from '@/orchestrator/types'
import { SwarmWatchdog } from '@/orchestrator/watchdog'
import { SprawlStore } from '@/store/index'
import { detectWorkspace } from '@/workspace/detect'
import { createWorkspaceManager } from '@/workspace/manager'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []
const activeRunners: AgentRunner[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function trackRunner(runner: AgentRunner): AgentRunner {
  activeRunners.push(runner)
  return runner
}

async function raceWithTimeout(
  promise: Promise<void>,
  timeoutMs = 2000,
): Promise<'completed' | 'timed_out'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then(() => 'completed' as const),
      new Promise<'timed_out'>((resolve) => {
        timer = setTimeout(() => resolve('timed_out'), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

const CONFIG: ResolvedRunConfig = {
  branchFactor: 2,
  leadFraming: false,
  maxDepth: 2,
  maxAgents: 10,
  maxConcurrent: 2,
  verifyMode: 'pass-fail',
  direction: 'max',
  workspaceMode: 'auto',
  theme: 'auto',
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

afterEach(async () => {
  while (activeRunners.length > 0) {
    const runner = activeRunners.pop()
    if (runner !== undefined) {
      await runner.stopAll('SIGTERM')
    }
  }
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

    const runner = trackRunner(
      new AgentRunner({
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
      }),
    )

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

    const runner = trackRunner(
      new AgentRunner({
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
      }),
    )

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

    const runner = trackRunner(
      new AgentRunner({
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
      }),
    )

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

  it('releases slot before emitting agent_status_changed so synchronous wake listeners preserve --max-concurrent 1', async () => {
    const root = makeTempDir('sprawl-runner-sync-slot-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-sync-slot', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-sync-slot',
      prompt: 'Preserve max-concurrent under synchronous status listeners',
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

    const queue = new AsyncEventQueue<AgentTurnEvent>()
    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        return {
          pid: undefined,
          sessionId: 'sess-sync-slot',
          async sendTurn() {},
          events: () => queue,
          async stop() {
            queue.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(1)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })

    let a1SlotHeldDuringStatusEmit: boolean | null = null
    let a1InTurnDuringStatusEmit: boolean | null = null
    let a1Reacquired = false
    let a1ReacquirePromise: Promise<void> | undefined
    let resolveSlept!: () => void
    const sleptPromise = new Promise<void>((r) => {
      resolveSlept = r
    })

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
        config: { ...CONFIG, maxConcurrent: 1 },
        semaphore: sem,
        router,
        watchdog: wd,
        callbacks: {
          emit: (ev) => {
            if (
              ev.type === 'agent_status_changed' &&
              ev.agent.id === a1.id &&
              ev.agent.status === 'sleeping'
            ) {
              a1SlotHeldDuringStatusEmit = sem.hasActive(a1.id)
              a1InTurnDuringStatusEmit = router.isInTurn(a1.id)
              // Synchronous wake attempt (simulating a synchronous listener calling orchestrator.steer)
              a1ReacquirePromise = sem.acquire(a1.id).then(() => {
                a1Reacquired = true
              })
            }
          },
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
      }),
    )

    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)

    // Queue a2 behind a1 before a1 finishes its turn
    let a2Acquired = false
    const a2AcquirePromise = sem.acquire('a2').then(() => {
      a2Acquired = true
    })

    queue.push({ type: 'turn_complete' })
    await sleptPromise
    await a2AcquirePromise

    expect(a1SlotHeldDuringStatusEmit).toBe(false)
    expect(a1InTurnDuringStatusEmit).toBe(false)
    expect(a2Acquired).toBe(true)
    expect(sem.hasActive('a2')).toBe(true)
    expect(sem.activeCount).toBe(1)

    // Flush microtasks: a1's synchronous re-acquire MUST stay queued behind a2, never running 2 slots
    await new Promise((r) => setTimeout(r, 20))
    expect(a1Reacquired).toBe(false)
    expect(sem.hasActive(a1.id)).toBe(false)
    expect(sem.activeCount).toBe(1)

    // Releasing a2 admits a1 cleanly
    sem.release('a2')
    await a1ReacquirePromise
    expect(a1Reacquired).toBe(true)
    expect(sem.hasActive(a1.id)).toBe(true)
    sem.release(a1.id)
  })

  it('marks turn ended on clean exit without turn_complete so pending unread wakes are not dropped', async () => {
    const root = makeTempDir('sprawl-runner-clean-exit-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-clean-exit', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-clean-exit',
      prompt: 'Clean exit without turn_complete',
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
    let resumedPrompt = ''
    let firstQueue: AsyncEventQueue<AgentTurnEvent> | undefined
    let resolveSecondSlept!: () => void
    const secondSleptPromise = new Promise<void>((r) => {
      resolveSecondSlept = r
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
          firstQueue = q
          return {
            pid: undefined,
            sessionId: 'sess-clean-1',
            async sendTurn() {},
            events: () => q,
            async stop() {
              q.close()
            },
          }
        }
        resumedPrompt = opts.initialPrompt
        q.push({ type: 'turn_complete' })
        return {
          pid: undefined,
          sessionId: opts.resumeSessionId ?? 'sess-clean-1',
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

    const wakeReasons: string[] = []
    let inTurnAtWakeSchedule: boolean | null = null
    let slotHeldAtWakeSchedule: boolean | null = null
    let wakeTask: Promise<void> | undefined

    const runner = trackRunner(
      new AgentRunner({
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
            if (startCount >= 2) {
              resolveSecondSlept()
            }
          },
          onSessionExited: () => {},
          onScheduleWake: (agentId, reason) => {
            inTurnAtWakeSchedule = router.isInTurn(agentId)
            slotHeldAtWakeSchedule = sem.hasActive(agentId)
            // Mirror orchestrator.scheduleAgentWake guard: drop if router still thinks agent is in-turn
            if (router.isInTurn(agentId)) {
              return
            }
            wakeReasons.push(reason)
            wakeTask = sem.acquire(agentId).then(async () => {
              await runner.startOrWakeAgent(agentId, {
                resumed: true,
                isWake: true,
              })
            })
          },
        },
      }),
    )

    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)

    // Unread finding arrives mid-turn, then CLI exits cleanly (exitCode 0) WITHOUT turn_complete
    store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: null,
      senderLabel: 'peer',
      body: 'Unread finding before clean exit',
    })
    firstQueue?.push({ type: 'exit', exitCode: 0 })
    firstQueue?.close()

    await secondSleptPromise
    await wakeTask

    expect(inTurnAtWakeSchedule).toBe(false)
    expect(slotHeldAtWakeSchedule).toBe(false)
    expect(wakeReasons).toEqual(['unread_after_clean_exit'])
    expect(startCount).toBe(2)
    expect(resumedPrompt).toContain('Unread finding before clean exit')
  })

  it('recovers and re-delivers drained digest when warm session exits concurrently while sendTurn() resolves', async () => {
    const root = makeTempDir('sprawl-runner-warm-race-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-warm-race', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-warm-race',
      prompt: 'Concurrent warm exit during sendTurn resolution',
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
    let secondInitialPrompt = ''
    let secondQueue: AsyncEventQueue<AgentTurnEvent> | undefined
    let resolveSlept!: () => void
    let sleptPromise = new Promise<void>((r) => {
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
          q.push({ type: 'turn_complete' })
          return {
            pid: undefined,
            sessionId: 'sess-warm-race-1',
            async sendTurn() {
              // Simulate buffered stdin write succeeding right as the warm child exits with EOF
              q.push({ type: 'exit', exitCode: 0 })
              q.close()
              await new Promise((r) => setTimeout(r, 15))
            },
            events: () => q,
            async stop() {
              q.close()
            },
          }
        }
        secondInitialPrompt = opts.initialPrompt
        secondQueue = q
        return {
          pid: undefined,
          sessionId: opts.resumeSessionId ?? 'sess-warm-race-1',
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

    const runner = trackRunner(
      new AgentRunner({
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
      }),
    )

    // Turn 1 finishes -> a1 sleeps with warm handle
    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)
    await sleptPromise
    expect(sem.activeCount).toBe(0)

    // Post both an unread channel finding (watermarked on drain) and a direct prompt
    store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: null,
      senderLabel: 'peer',
      body: 'Critical finding drained before warm EOF',
    })
    router.enqueueDirectPrompt(a1.id, 'Steering note before warm EOF')

    sleptPromise = new Promise<void>((r) => {
      resolveSlept = r
    })
    await sem.acquire(a1.id)

    let a2Acquired = false
    const a2AcquirePromise = sem.acquire('a2').then(() => {
      a2Acquired = true
    })

    // sendTurn() resolves after the warm child already exited -> runner must requeue the drained
    // digest, wait for old session teardown, preserve slot ownership, and start a fresh session
    const woke = await runner.startOrWakeAgent(a1.id, { resumed: true, isWake: true })
    expect(woke).toBe(true)
    expect(startCount).toBe(2)
    expect(secondInitialPrompt).toContain('Critical finding drained before warm EOF')
    expect(secondInitialPrompt).toContain('Steering note before warm EOF')

    await new Promise((r) => setTimeout(r, 20))
    expect(sem.hasActive(a1.id)).toBe(true)
    expect(sem.activeCount).toBe(1)
    expect(a2Acquired).toBe(false)

    // Completing the restarted session releases the slot and admits a2
    secondQueue?.push({ type: 'turn_complete' })
    await sleptPromise
    await a2AcquirePromise
    expect(a2Acquired).toBe(true)
    sem.release('a2')
  })

  it('yields stalled child slot on turn_budget_exceeded + wake_parent under --max-concurrent 1 even with unread messages', async () => {
    const root = makeTempDir('sprawl-runner-stall-yield-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-stall-yield', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-stall-yield',
      prompt: 'Yield child slot on turn_budget_exceeded wake_parent',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 1,
    })
    const parentWs = await wm.createRootWorkspace('parent-1')
    const parent = store.createAgent({
      id: 'parent-1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Parent H',
      angle: 'Parent A',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: parentWs.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const childChannel = store.createChannel({
      runId: run.id,
      kind: 'scoped',
      name: `scoped:${parent.id}`,
      ownerAgentId: parent.id,
    })
    const childWs = await wm.createRootWorkspace('child-1')
    const child = store.createAgent({
      id: 'child-1',
      runId: run.id,
      parentId: parent.id,
      depth: 1,
      hypothesis: 'Child H',
      angle: 'Child A',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: childWs.path,
      scopedChannelId: childChannel.id,
    })

    const childQueue = new AsyncEventQueue<AgentTurnEvent>()
    let sendTurnCalls = 0
    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        return {
          pid: undefined,
          sessionId: 'sess-child-stall',
          async sendTurn() {
            sendTurnCalls += 1
          },
          events: () => childQueue,
          async stop() {
            childQueue.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(1)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: 0,
      config: { turnBudgetByDepth: { 1: 1 } },
    })

    let parentAcquired = false
    let parentAcquirePromise: Promise<void> | undefined
    let stallActionSeen: string | null = null
    let resolveChildSlept!: () => void
    const childSleptPromise = new Promise<void>((r) => {
      resolveChildSlept = r
    })

    const runner = trackRunner(
      new AgentRunner({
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
          onStallDetected: async (decision) => {
            stallActionSeen = decision.action
            // Simulate notifyParentOfChildStall queueing the parent at priority 15
            if (decision.action === 'wake_parent' && decision.parentAgentId !== null) {
              parentAcquirePromise = sem
                .acquire(decision.parentAgentId, { priority: 15 })
                .then(() => {
                  parentAcquired = true
                })
            }
          },
          onAgentFailed: async () => {},
          onAgentSlept: (agent) => {
            if (agent.id === child.id) {
              resolveChildSlept()
            }
          },
          onSessionExited: () => {},
          onScheduleWake: () => {},
        },
      }),
    )

    await sem.acquire(child.id)
    expect(await runner.startOrWakeAgent(child.id, { resumed: false, isWake: false })).toBe(true)

    // Post an unread message in the child's scoped channel so without the wake_parent yield fix,
    // the child would immediately call sendTurn() and starve the parent under maxConcurrent=1.
    store.postChannelMessage({
      runId: run.id,
      channelId: childChannel.id,
      senderAgentId: null,
      senderLabel: 'sibling',
      body: 'Sibling chatter while child is stalling',
    })

    // Turn 1 hits maxTurnsByDepth[1] = 1 -> triggers turn_budget_exceeded + wake_parent
    childQueue.push({ type: 'turn_complete' })
    await childSleptPromise
    await parentAcquirePromise

    expect(stallActionSeen).toBe('wake_parent')
    expect(sendTurnCalls).toBe(0)
    expect(store.getAgent(child.id)?.status).toBe('sleeping')
    expect(router.isInTurn(child.id)).toBe(false)
    expect(sem.hasActive(child.id)).toBe(false)
    expect(parentAcquired).toBe(true)
    expect(sem.hasActive(parent.id)).toBe(true)
    expect(sem.activeCount).toBe(1)
    sem.release(parent.id)
  })

  it('prevents clean-exit .finally from clobbering a restarted session inTurn flag during slow stop/start', async () => {
    const root = makeTempDir('sprawl-runner-clean-finally-race-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-clean-finally-race', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-clean-finally-race',
      prompt: 'Clean-exit .finally vs restarted session inTurn race',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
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
    let firstQueue: AsyncEventQueue<AgentTurnEvent> | undefined
    let secondQueue: AsyncEventQueue<AgentTurnEvent> | undefined
    const secondSendTurns: string[] = []

    let stop1Started!: () => void
    const stop1StartedPromise = new Promise<void>((r) => {
      stop1Started = r
    })
    let releaseStop1!: () => void
    const stop1Gate = new Promise<void>((r) => {
      releaseStop1 = r
    })

    let start2Entered!: () => void
    const start2EnteredPromise = new Promise<void>((r) => {
      start2Entered = r
    })
    let releaseStart2!: () => void
    const start2Gate = new Promise<void>((r) => {
      releaseStart2 = r
    })

    let session1Exited!: () => void
    const session1ExitedPromise = new Promise<void>((r) => {
      session1Exited = r
    })
    let secondSlept!: () => void
    const secondSleptPromise = new Promise<void>((r) => {
      secondSlept = r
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
          firstQueue = q
          return {
            pid: undefined,
            sessionId: 'sess-race-1',
            async sendTurn() {},
            events: () => q,
            async stop() {
              q.close()
              stop1Started()
              await stop1Gate
            },
          }
        }
        secondQueue = q
        start2Entered()
        await start2Gate
        return {
          pid: undefined,
          sessionId: opts.resumeSessionId ?? 'sess-race-1',
          async sendTurn(message: string) {
            secondSendTurns.push(message)
            q.push({ type: 'turn_complete' })
          },
          events: () => q,
          async stop() {
            q.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(2)
    const wakeTriggerCalls: string[] = []
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => {
        wakeTriggerCalls.push(req.agentId)
      },
    })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })

    let exitCount = 0
    let restartTask: Promise<void> | undefined

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
        config: CONFIG,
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
            if (startCount >= 2) {
              secondSlept()
            }
          },
          onSessionExited: () => {
            exitCount += 1
            if (exitCount === 1) {
              session1Exited()
            }
          },
          onScheduleWake: (agentId) => {
            const current = store.getAgent(agentId)
            if (current === null || current.status === 'running' || router.isInTurn(agentId)) {
              return
            }
            if (current.status === 'sleeping') {
              store.transitionAgentStatus(agentId, 'queued')
            }
            restartTask = sem.acquire(agentId).then(async () => {
              await runner.startOrWakeAgent(agentId, { resumed: true, isWake: true })
            })
          },
        },
      }),
    )

    // Launch session 1
    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)

    // Post unread finding, then exit session 1 cleanly without turn_complete
    store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: null,
      senderLabel: 'peer',
      body: 'Unread finding triggering clean-exit restart',
    })
    firstQueue?.push({ type: 'exit', exitCode: 0 })
    firstQueue?.close()

    // Wait until session 2 is mid-start (after router.markTurnStarted, before entry2 is in liveSessions)
    // AND session 1's .finally is inside handle1.stop().
    await Promise.all([start2EnteredPromise, stop1StartedPromise])
    expect(router.isInTurn(a1.id)).toBe(true)
    expect(store.getAgent(a1.id)?.status).toBe('running')

    // Let session 1's .finally finish WHILE session 2 is still awaiting driver.start().
    releaseStop1()
    await session1ExitedPromise

    // Session 1's .finally MUST NOT clobber session 2's inTurn flag!
    expect(router.isInTurn(a1.id)).toBe(true)
    expect(sem.hasActive(a1.id)).toBe(true)

    // Finish starting session 2
    releaseStart2()
    await restartTask
    expect(router.isInTurn(a1.id)).toBe(true)
    expect(store.getAgent(a1.id)?.status).toBe('running')

    // Post a new message mid-turn: router must queue it without waking or invoking sendTurn mid-turn
    const midTurnMsg = store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: null,
      senderLabel: 'peer',
      body: 'Mid-turn finding during restarted session',
    })
    router.routeMessagePosted({
      channel: channels.findings,
      message: midTurnMsg,
      senderAgentId: null,
    })
    expect(wakeTriggerCalls).toEqual([])
    expect(secondSendTurns).toEqual([])

    // Completing turn 1 of session 2 delivers the queued message cleanly at the turn boundary
    secondQueue?.push({ type: 'turn_complete' })
    await secondSleptPromise
    expect(secondSendTurns).toHaveLength(1)
    expect(secondSendTurns[0]).toContain('Mid-turn finding during restarted session')
  })

  it('releases semaphore slot before emitting sleeping on no-op cold and warm wakes', async () => {
    const root = makeTempDir('sprawl-runner-noop-wake-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-noop-wake', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-noop-wake',
      prompt: 'No-op wake slot release ordering',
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

    const warmQueue = new AsyncEventQueue<AgentTurnEvent>()
    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        warmQueue.push({ type: 'turn_complete' })
        return {
          pid: undefined,
          sessionId: 'sess-noop-1',
          async sendTurn() {},
          events: () => warmQueue,
          async stop() {
            warmQueue.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(1)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })

    let armSyncReacquire = false
    let slotHeldOnSleepingEmit: boolean | null = null
    let a1Reacquired = false
    let a1ReacquirePromises: Array<Promise<void>> = []
    let resolveSlept!: () => void
    const sleptPromise = new Promise<void>((r) => {
      resolveSlept = r
    })

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
        config: { ...CONFIG, maxConcurrent: 1 },
        semaphore: sem,
        router,
        watchdog: wd,
        callbacks: {
          emit: (ev) => {
            if (
              armSyncReacquire &&
              ev.type === 'agent_status_changed' &&
              ev.agent.id === a1.id &&
              ev.agent.status === 'sleeping'
            ) {
              slotHeldOnSleepingEmit = sem.hasActive(a1.id)
              a1ReacquirePromises.push(
                sem.acquire(a1.id).then(() => {
                  a1Reacquired = true
                }),
              )
            }
          },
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
      }),
    )

    // 1. Cold no-op wake (no live session, no unread messages): release slot BEFORE emitting sleeping
    armSyncReacquire = true
    await sem.acquire(a1.id)
    let a2Acquired = false
    const a2Promise1 = sem.acquire('a2').then(() => {
      a2Acquired = true
    })

    expect(await runner.startOrWakeAgent(a1.id, { resumed: true, isWake: true })).toBe(false)
    await a2Promise1

    expect(slotHeldOnSleepingEmit).toBe(false)
    expect(a2Acquired).toBe(true)
    expect(sem.hasActive('a2')).toBe(true)
    expect(a1Reacquired).toBe(false)

    sem.release('a2')
    await Promise.all(a1ReacquirePromises)
    expect(a1Reacquired).toBe(true)
    sem.release(a1.id)

    // 2. Start a warm session, let it sleep, then test warm no-op wake with a queued waiter
    armSyncReacquire = false
    store.transitionAgentStatus(a1.id, 'queued')
    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)
    await sleptPromise
    expect(sem.activeCount).toBe(0)

    store.transitionAgentStatus(a1.id, 'queued')
    slotHeldOnSleepingEmit = null
    a1Reacquired = false
    a1ReacquirePromises = []
    armSyncReacquire = true

    await sem.acquire(a1.id)
    let a2AcquiredWarm = false
    const a2Promise2 = sem.acquire('a2').then(() => {
      a2AcquiredWarm = true
    })

    expect(await runner.startOrWakeAgent(a1.id, { resumed: true, isWake: true })).toBe(false)
    await a2Promise2

    expect(slotHeldOnSleepingEmit).toBe(false)
    expect(a2AcquiredWarm).toBe(true)
    expect(sem.hasActive('a2')).toBe(true)
    expect(a1Reacquired).toBe(false)

    sem.release('a2')
    await Promise.all(a1ReacquirePromises)
    expect(a1Reacquired).toBe(true)
    sem.release(a1.id)
  })

  it('prevents stale session exit across await onReconcileStore() from clobbering a restarted session or failing after restart', async () => {
    const root = makeTempDir('sprawl-runner-reconcile-race-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-reconcile-race', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-reconcile-race',
      prompt: 'Stale exit across onReconcileStore vs fresh wake',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    const ws1 = await wm.createRootWorkspace('a1')
    const ws2 = await wm.createRootWorkspace('a2')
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
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      depth: 0,
      hypothesis: 'H2',
      angle: 'A2',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: ws2.path,
      scopedChannelId: channels.rootScoped.id,
    })

    let a1StartCount = 0
    let a2StartCount = 0
    let a1Queue1: AsyncEventQueue<AgentTurnEvent> | undefined
    let a1Queue2: AsyncEventQueue<AgentTurnEvent> | undefined
    let a2Queue1: AsyncEventQueue<AgentTurnEvent> | undefined

    let gateReconcile = false
    let reconcileEntered!: () => void
    let reconcileEnteredPromise = new Promise<void>((r) => {
      reconcileEntered = r
    })
    let releaseReconcile!: () => void
    let reconcileGate = new Promise<void>((r) => {
      releaseReconcile = r
    })

    let resolveA1Slept!: () => void
    let a1SleptPromise = new Promise<void>((r) => {
      resolveA1Slept = r
    })
    let resolveA2Slept!: () => void
    let a2SleptPromise = new Promise<void>((r) => {
      resolveA2Slept = r
    })

    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        if (opts.agentId === a1.id) {
          a1StartCount += 1
          if (a1StartCount === 1) {
            a1Queue1 = q
            q.push({ type: 'turn_complete' })
          } else {
            a1Queue2 = q
          }
        } else {
          a2StartCount += 1
          a2Queue1 = q
          q.push({ type: 'turn_complete' })
        }
        return {
          pid: undefined,
          sessionId: `sess-${opts.agentId}-${String(opts.agentId === a1.id ? a1StartCount : a2StartCount)}`,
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
    const duplicateWakes: string[] = []
    const stalls: string[] = []

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
        config: CONFIG,
        semaphore: sem,
        router,
        watchdog: wd,
        callbacks: {
          emit: () => {},
          getMcpEndpointUrl: () => '',
          isRunActive: () => true,
          onReconcileStore: async () => {
            if (gateReconcile) {
              gateReconcile = false
              reconcileEntered()
              await reconcileGate
            }
          },
          onCheckRunCaps: async () => false,
          onStallDetected: async (d) => {
            stalls.push(`${d.agent.id}:${d.reason}`)
          },
          onAgentFailed: async () => {},
          onAgentSlept: (agent) => {
            if (agent.id === a1.id) {
              resolveA1Slept()
            } else if (agent.id === a2.id) {
              resolveA2Slept()
            }
          },
          onSessionExited: () => {},
          onScheduleWake: (agentId, reason) => {
            duplicateWakes.push(`${agentId}:${reason}`)
          },
        },
      }),
    )

    // --- Part A: Clean exit of warm sleeping session while a wake arrives mid-reconcile ---
    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)
    await a1SleptPromise
    expect(store.getAgent(a1.id)?.status).toBe('sleeping')

    // Arm reconcile gate and exit warm session 1 cleanly
    gateReconcile = true
    a1Queue1?.push({ type: 'exit', exitCode: 0 })
    a1Queue1?.close()
    await reconcileEnteredPromise

    // Wake a1 while entry1 is suspended inside onReconcileStore()
    store.transitionAgentStatus(a1.id, 'queued')
    router.enqueueDirectPrompt(a1.id, 'Wake message while old session exits')
    await sem.acquire(a1.id)
    const wakePromise = runner.startOrWakeAgent(a1.id, { resumed: true, isWake: true })

    // Give microtasks a chance to run: entry2 MUST wait for entry1.done before starting
    await new Promise((r) => setTimeout(r, 20))
    expect(a1StartCount).toBe(1)

    // Release reconcile -> entry1 finishes cleanly without clobbering, then entry2 starts
    releaseReconcile()
    expect(await wakePromise).toBe(true)
    expect(a1StartCount).toBe(2)
    expect(store.getAgent(a1.id)?.status).toBe('running')
    expect(router.isInTurn(a1.id)).toBe(true)
    expect(sem.hasActive(a1.id)).toBe(true)
    expect(duplicateWakes).toEqual([])
    expect(stalls).toEqual([])

    // Finish entry2's turn cleanly
    a1SleptPromise = new Promise<void>((r) => {
      resolveA1Slept = r
    })
    a1Queue2?.push({ type: 'turn_complete' })
    await a1SleptPromise
    expect(store.getAgent(a1.id)?.status).toBe('sleeping')
    expect(sem.hasActive(a1.id)).toBe(false)

    // --- Part B: Crash exit across onReconcileStore() marks agent failed and aborts pending wake ---
    await sem.acquire(a2.id)
    expect(await runner.startOrWakeAgent(a2.id, { resumed: false, isWake: false })).toBe(true)
    await a2SleptPromise

    reconcileEnteredPromise = new Promise<void>((r) => {
      reconcileEntered = r
    })
    reconcileGate = new Promise<void>((r) => {
      releaseReconcile = r
    })
    gateReconcile = true
    a2Queue1?.push({ type: 'exit', exitCode: 137 })
    a2Queue1?.close()
    await reconcileEnteredPromise

    store.transitionAgentStatus(a2.id, 'queued')
    router.enqueueDirectPrompt(a2.id, 'Wake racing crash exit')
    await sem.acquire(a2.id)
    const crashWakePromise = runner.startOrWakeAgent(a2.id, { resumed: true, isWake: true })

    releaseReconcile()
    expect(await crashWakePromise).toBe(false)
    expect(a2StartCount).toBe(1)
    expect(store.getAgent(a2.id)?.status).toBe('failed')
    expect(sem.hasActive(a2.id)).toBe(false)
  })

  it('does not reset watchdog turn or time progress budgets on warm or fresh wakes without genuine progress', async () => {
    const root = makeTempDir('sprawl-runner-wd-budget-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-wd-budget', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-wd-budget',
      prompt: 'Watchdog progress budget across repeated wakes',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const ws1 = await wm.createRootWorkspace('a1')
    const ws2 = await wm.createRootWorkspace('a2')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Warm looping worker',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      depth: 1,
      hypothesis: 'Fresh restarting worker',
      angle: 'A2',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: ws2.path,
      scopedChannelId: channels.rootScoped.id,
    })

    let now = 1_000
    let a1Queue: AsyncEventQueue<AgentTurnEvent> | undefined
    let a2StartCount = 0
    let a2Queue1: AsyncEventQueue<AgentTurnEvent> | undefined
    let a2Queue2: AsyncEventQueue<AgentTurnEvent> | undefined

    let resolveA1Slept!: () => void
    let a1SleptPromise = new Promise<void>((r) => {
      resolveA1Slept = r
    })
    let resolveA2Slept!: () => void
    let a2SleptPromise = new Promise<void>((r) => {
      resolveA2Slept = r
    })
    let resolveA2Exited!: () => void
    const a2ExitedPromise = new Promise<void>((r) => {
      resolveA2Exited = r
    })

    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        if (opts.agentId === a1.id) {
          a1Queue = q
          q.push({ type: 'turn_complete' })
          return {
            pid: undefined,
            sessionId: 'sess-warm-wd',
            async sendTurn() {
              q.push({ type: 'turn_complete' })
            },
            events: () => q,
            async stop() {
              q.close()
            },
          }
        }
        a2StartCount += 1
        if (a2StartCount === 1) {
          a2Queue1 = q
          q.push({ type: 'turn_complete' })
        } else {
          a2Queue2 = q
        }
        return {
          pid: undefined,
          sessionId: 'sess-cold-wd',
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
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { turnBudgetByDepth: { 0: 2, 1: 3 }, defaultIdleMs: 1_000 },
    })
    const detectedStalls: Array<{ agentId: string; reason: string }> = []

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
        config: CONFIG,
        semaphore: sem,
        router,
        watchdog: wd,
        callbacks: {
          emit: () => {},
          getMcpEndpointUrl: () => '',
          isRunActive: () => true,
          onReconcileStore: async () => {},
          onCheckRunCaps: async () => false,
          onStallDetected: async (d) => {
            detectedStalls.push({ agentId: d.agent.id, reason: d.reason })
          },
          onAgentFailed: async () => {},
          onAgentSlept: (agent) => {
            if (agent.id === a1.id) {
              resolveA1Slept()
            } else if (agent.id === a2.id) {
              resolveA2Slept()
            }
          },
          onSessionExited: (agentId) => {
            if (agentId === a2.id && a2StartCount === 1) {
              resolveA2Exited()
            }
          },
          onScheduleWake: () => {},
        },
      }),
    )

    // 1. Warm wake by verifier failure / scoped chatter MUST NOT reset turnsSinceProgress
    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)
    await a1SleptPromise
    expect(detectedStalls).toEqual([])

    a1SleptPromise = new Promise<void>((r) => {
      resolveA1Slept = r
    })
    router.enqueueDirectPrompt(a1.id, 'Verifier failed with exit code 1 (retry)')
    store.transitionAgentStatus(a1.id, 'queued')
    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: true, isWake: true })).toBe(true)
    await a1SleptPromise

    expect(detectedStalls).toContainEqual({
      agentId: a1.id,
      reason: 'turn_budget_exceeded',
    })
    expect(a1Queue).toBeDefined()

    // 2. Cold/fresh wake MUST NOT reset lastProgressMs so idle budget still triggers
    await sem.acquire(a2.id)
    expect(await runner.startOrWakeAgent(a2.id, { resumed: false, isWake: false })).toBe(true)
    await a2SleptPromise

    // Queue sibling #scoped chatter before warm handle closes cleanly so clean-exit does not
    // pre-emptively mark stallReported; then wake a2 into a fresh session after advancing clock.
    now += 600
    router.enqueueDirectPrompt(a2.id, 'Sibling chatter on #scoped')
    a2Queue1?.push({ type: 'exit', exitCode: 0 })
    a2Queue1?.close()
    await a2ExitedPromise

    store.transitionAgentStatus(a2.id, 'queued')
    await sem.acquire(a2.id)
    expect(await runner.startOrWakeAgent(a2.id, { resumed: true, isWake: true })).toBe(true)

    // 500ms into the freshly started turn (1,100ms since initial launch):
    // while actively running, startFreshSession's activity refresh prevents a mid-turn false stall
    now += 500
    expect(wd.sweep().stalls.some((s) => s.agent.id === a2.id)).toBe(false)

    // Once a2 finishes its turn and transitions back to sleeping without genuine progress,
    // the preserved lastProgressMs (1,100ms >= 1,000ms idle budget) immediately triggers time_budget_exceeded.
    a2SleptPromise = new Promise<void>((r) => {
      resolveA2Slept = r
    })
    a2Queue2?.push({ type: 'turn_complete' })
    await a2SleptPromise
    const sweep = wd.sweep()
    expect(
      sweep.stalls.some((s) => s.agent.id === a2.id && s.reason === 'time_budget_exceeded'),
    ).toBe(true)
  })

  it('stops handle, ends turn, and frees slot when stopAgent/expand races in-flight driver.start()', async () => {
    const root = makeTempDir('sprawl-runner-expand-start-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-expand-start', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-expand-start',
      prompt: 'Expand racing in-flight driver.start',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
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

    let startEntered!: () => void
    const startEnteredPromise = new Promise<void>((r) => {
      startEntered = r
    })
    let releaseStart!: () => void
    const startGate = new Promise<void>((r) => {
      releaseStart = r
    })
    const stoppedSignals: Array<NodeJS.Signals | undefined> = []

    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        startEntered()
        await startGate
        const q = new AsyncEventQueue<AgentTurnEvent>()
        return {
          pid: undefined,
          sessionId: 'sess-aborted-expand',
          async sendTurn() {},
          events: () => q,
          async stop(sig) {
            stoppedSignals.push(sig)
            q.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(1)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    let expanding = false

    const runner = trackRunner(
      new AgentRunner({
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
          isAgentExpanding: (id) => expanding && id === a1.id,
          onReconcileStore: async () => {},
          onCheckRunCaps: async () => false,
          onStallDetected: async () => {},
          onAgentFailed: async () => {},
          onAgentSlept: () => {},
          onSessionExited: () => {},
          onScheduleWake: () => {},
        },
      }),
    )

    await sem.acquire(a1.id)
    const startPromise = runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })
    await startEnteredPromise

    // Simulate expandBranch marking agent expanding and calling stopAgent while driver.start() is pending
    expanding = true
    const stopPromise = runner.stopAgent(a1.id, 'SIGTERM')

    // Release driver.start(): runner must immediately stop handle, release slot, and return false
    releaseStart()
    const started = await startPromise
    await stopPromise

    expect(started).toBe(false)
    expect(stoppedSignals).toEqual(['SIGTERM'])
    expect(runner.hasLiveSession(a1.id)).toBe(false)
    expect(router.isInTurn(a1.id)).toBe(false)
    expect(sem.hasActive(a1.id)).toBe(false)
    expect(sem.activeCount).toBe(0)
  })

  it('does not respawn a warm session via recoverFromDeadWarmSession when stopAgent/expandBranch stops it during sendTurn()', async () => {
    const root = makeTempDir('sprawl-runner-warm-stop-race-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-warm-stop-race', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-warm-stop-race',
      prompt: 'Stop warm session mid-sendTurn during expandBranch',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 1,
    })
    const ws1 = await wm.createRootWorkspace('a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Warm agent',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    let startCount = 0
    let sleptResolve!: () => void
    const sleptPromise = new Promise<void>((r) => {
      sleptResolve = r
    })
    let sendTurnEntered!: () => void
    const sendTurnEnteredPromise = new Promise<void>((r) => {
      sendTurnEntered = r
    })
    let rejectSendTurn!: (error: Error) => void
    const sendTurnGate = new Promise<void>((_resolve, reject) => {
      rejectSendTurn = reject
    })

    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        startCount += 1
        const q = new AsyncEventQueue<AgentTurnEvent>()
        q.push({ type: 'turn_complete' })
        return {
          pid: undefined,
          sessionId: `sess-warm-${String(startCount)}`,
          async sendTurn() {
            sendTurnEntered()
            await sendTurnGate
          },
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
    let expanding = false

    const runner = trackRunner(
      new AgentRunner({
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
          isAgentExpanding: (id) => expanding && id === a1.id,
          onReconcileStore: async () => {},
          onCheckRunCaps: async () => false,
          onStallDetected: async () => {},
          onAgentFailed: async () => {},
          onAgentSlept: () => sleptResolve(),
          onSessionExited: () => {},
          onScheduleWake: () => {},
        },
      }),
    )

    // Launch and sleep cleanly with warm live session intact
    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)
    await sleptPromise
    expect(runner.hasLiveSession(a1.id)).toBe(true)

    // Wake warm session; sendTurn() suspends on sendTurnGate
    router.enqueueDirectPrompt(a1.id, 'Wake message before expandBranch')
    store.transitionAgentStatus(a1.id, 'queued')
    await sem.acquire(a1.id)
    const wakePromise = runner.startOrWakeAgent(a1.id, { resumed: true, isWake: true })
    await sendTurnEnteredPromise

    // Concurrently expandBranch marks agent expanding, stops live session, frees slot, and sleeps parent
    expanding = true
    await runner.stopAgent(a1.id, 'SIGTERM')
    store.transitionAgentStatus(a1.id, 'sleeping')
    expect(sem.activeCount).toBe(0)

    // Now sendTurn() rejects into recoverFromDeadWarmSession(): MUST NOT respawn!
    rejectSendTurn(new Error('stdin closed on SIGTERM'))
    expect(await wakePromise).toBe(false)

    expect(startCount).toBe(1)
    expect(store.getAgent(a1.id)?.status).toBe('sleeping')
    expect(runner.hasLiveSession(a1.id)).toBe(false)
    expect(router.isInTurn(a1.id)).toBe(false)
    expect(sem.hasActive(a1.id)).toBe(false)
    expect(sem.activeCount).toBe(0)
  })

  it('recovers from turn-boundary sendTurn() failure via sleeping -> fresh --resume wake instead of failing the agent', async () => {
    const root = makeTempDir('sprawl-runner-tb-send-fail-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-tb-send-fail', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-tb-send-fail',
      prompt: 'Turn-boundary sendTurn throw recovers via --resume',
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
      hypothesis: 'Resumable worker',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    let startCount = 0
    let session1Queue: AsyncEventQueue<AgentTurnEvent> | undefined
    let session2Queue: AsyncEventQueue<AgentTurnEvent> | undefined
    let session1Stopped = false
    let session2ResumeId: string | undefined
    let session2InitialPrompt = ''

    let wakeScheduledResolve!: () => void
    const wakeScheduledPromise = new Promise<void>((r) => {
      wakeScheduledResolve = r
    })
    let session2SleptResolve!: () => void
    const session2SleptPromise = new Promise<void>((r) => {
      session2SleptResolve = r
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
          session1Queue = q
          return {
            pid: undefined,
            sessionId: 'sess-tb-resume-42',
            async sendTurn() {
              throw new Error('EPIPE: session stdin closed right at turn_complete')
            },
            events: () => q,
            async stop() {
              session1Stopped = true
              q.close()
            },
          }
        }
        session2Queue = q
        session2ResumeId = opts.resumeSessionId
        session2InitialPrompt = opts.initialPrompt
        return {
          pid: undefined,
          sessionId: opts.resumeSessionId ?? 'sess-tb-resume-42',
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
    const failedAgents: string[] = []
    const scheduledWakes: Array<{ agentId: string; reason: string }> = []

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
        config: CONFIG,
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
          onAgentFailed: async (agent) => {
            failedAgents.push(agent.id)
          },
          onAgentSlept: () => {
            if (startCount >= 2) {
              session2SleptResolve()
            }
          },
          onSessionExited: () => {},
          onScheduleWake: (agentId, reason) => {
            scheduledWakes.push({ agentId, reason })
            wakeScheduledResolve()
          },
        },
      }),
    )

    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)

    // Queue a turn-boundary steering message while a1 is mid-turn, then finish turn 1.
    router.enqueueDirectPrompt(a1.id, 'Critical steering digest at turn boundary')
    session1Queue?.push({ type: 'turn_complete' })

    await wakeScheduledPromise

    // Agent MUST NOT be failed; it must stop session 1, transition to sleeping, free slot, and schedule wake
    expect(failedAgents).toEqual([])
    expect(session1Stopped).toBe(true)
    expect(store.getAgent(a1.id)?.status).toBe('sleeping')
    expect(sem.hasActive(a1.id)).toBe(false)
    expect(router.isInTurn(a1.id)).toBe(false)
    expect(router.hasPendingWork(a1.id)).toBe(true)
    expect(scheduledWakes).toHaveLength(1)

    // Execute the scheduled wake -> fresh --resume session delivers the requeued digest
    store.transitionAgentStatus(a1.id, 'queued')
    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: true, isWake: true })).toBe(true)
    expect(startCount).toBe(2)
    expect(session2ResumeId).toBe('sess-tb-resume-42')
    expect(session2InitialPrompt).toContain('Critical steering digest at turn boundary')

    session2Queue?.push({ type: 'turn_complete' })
    await session2SleptPromise
    expect(store.getAgent(a1.id)?.status).toBe('sleeping')
    expect(failedAgents).toEqual([])
  })

  it('fast-fails immediately on turn-1 fatal HTML WAF error (0 tokens), sanitizes events/outputs, frees slot, and marks profile unhealthy', async () => {
    const root = makeTempDir('sprawl-runner-waf-fastfail-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-waf-fastfail', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-waf-fastfail',
      prompt: 'Research market landscape',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 1,
    })
    const ws1 = await wm.createRootWorkspace('a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'pi',
      harness: 'pi',
      status: 'queued',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const wafHtml = `403 Forbidden: <!DOCTYPE html><html><head><title>Unable to load site</title><style>${'.waf{display:none;}'.repeat(1200)}</style></head><body><svg><path d="M0 0"/></svg><h1>Unable to load site</h1><p>Region blocked</p><span>Cloudflare Ray ID: 1234567890abcdef</span></body></html>`
    let stopCalled = 0
    const piDriver: CliDriver = {
      kind: 'pi',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        queueMicrotask(() => {
          q.push({ type: 'error', text: wafHtml })
          q.push({ type: 'usage', tokensIn: 0, tokensOut: 0, costUsd: 0 })
          q.push({ type: 'turn_complete' })
        })
        return {
          pid: undefined,
          sessionId: 'pi-waf-1',
          async sendTurn() {},
          events: () => q,
          async stop() {
            stopCalled += 1
            q.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(1)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const profileHealth = new ProfileHealthTracker()
    const errorOutputs: string[] = []
    let failedDetail = ''
    let sleptCalled = false
    let resolveFailed!: () => void
    const failedPromise = new Promise<void>((r) => {
      resolveFailed = r
    })

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['pi', piDriver]]),
        config: {
          ...CONFIG,
          maxConcurrent: 1,
          profiles: { pi: { name: 'pi', harness: 'pi' } },
          pool: {
            source: 'config',
            profiles: [{ name: 'pi', harness: 'pi' }],
            allProfiles: { pi: { name: 'pi', harness: 'pi' } },
          },
        },
        semaphore: sem,
        router,
        watchdog: wd,
        profileHealth,
        callbacks: {
          emit: (ev) => {
            if (ev.type === 'agent_output' && ev.kind === 'error') {
              errorOutputs.push(ev.text)
            }
          },
          getMcpEndpointUrl: () => '',
          isRunActive: () => true,
          onReconcileStore: async () => {},
          onCheckRunCaps: async () => false,
          onStallDetected: async () => {},
          onAgentFailed: async (_agent, detail) => {
            failedDetail = detail
            resolveFailed()
          },
          onAgentSlept: () => {
            sleptCalled = true
          },
          onSessionExited: () => {},
          onScheduleWake: () => {},
        },
      }),
    )

    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)
    await failedPromise

    expect(store.getAgent(a1.id)?.status).toBe('failed')
    expect(sleptCalled).toBe(false)
    expect(sem.hasActive(a1.id)).toBe(false)
    expect(sem.activeCount).toBe(0)
    expect(stopCalled).toBeGreaterThanOrEqual(1)
    expect(profileHealth.isUnhealthy('pi')).toBe(true)

    // Both live agent_output error and persisted agent_failed event are sanitized (no raw HTML/SVG/CSS)
    expect(errorOutputs[0]).toContain('Unable to load site')
    expect(errorOutputs[0]).toContain('Ray ID: 1234567890abcdef')
    expect(errorOutputs[0]).not.toContain('<style>')
    expect(errorOutputs[0]).not.toContain('<svg>')
    expect(failedDetail).toContain('Unable to load site')
    expect(failedDetail).not.toContain('<style>')
    expect(failedDetail).not.toContain('<!DOCTYPE')

    const failedEvents = store.listEvents(run.id, { kind: 'agent_failed' })
    expect(failedEvents).toHaveLength(1)
    expect(String(failedEvents[0]?.payload['reason'])).not.toContain('<style>')
    expect(String(failedEvents[0]?.payload['reason'])).toContain('Unable to load site')
  })

  it('fast-fails after 2 consecutive non-fatal zero-token provider error turns and resets counter on a successful turn', async () => {
    const root = makeTempDir('sprawl-runner-consecutive-zero-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-consecutive-zero', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-consecutive-zero',
      prompt: 'Consecutive 0-token error test',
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

    const queue = new AsyncEventQueue<AgentTurnEvent>()
    let turnNum = 0
    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        // Turn 1: transient 0-token 429 error -> should NOT fail yet
        queueMicrotask(() => {
          turnNum += 1
          queue.push({ type: 'error', text: 'HTTP 429 rate_limit_exceeded' })
          queue.push({ type: 'turn_complete' })
        })
        return {
          pid: undefined,
          sessionId: 'sess-consec-1',
          async sendTurn() {
            turnNum += 1
            if (turnNum === 2) {
              // Turn 2: healthy turn with output tokens -> resets consecutive counter
              queue.push({ type: 'text', text: 'Recovered and making progress' })
              queue.push({ type: 'usage', tokensIn: 50, tokensOut: 20, costUsd: 0.01 })
              queue.push({ type: 'turn_complete' })
            } else {
              // Turns 3 & 4: two consecutive 0-token transient errors -> fast-fail on turn 4
              queue.push({ type: 'error', text: 'HTTP 503 upstream overloaded' })
              queue.push({ type: 'turn_complete' })
            }
          },
          events: () => queue,
          async stop() {
            queue.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const profileHealth = new ProfileHealthTracker()

    let resolveSlept!: () => void
    let sleptPromise = new Promise<void>((r) => {
      resolveSlept = r
    })
    let failedDetail = ''
    let resolveFailed!: () => void
    const failedPromise = new Promise<void>((r) => {
      resolveFailed = r
    })

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
        config: CONFIG,
        semaphore: sem,
        router,
        watchdog: wd,
        profileHealth,
        callbacks: {
          emit: () => {},
          getMcpEndpointUrl: () => '',
          isRunActive: () => true,
          onReconcileStore: async () => {},
          onCheckRunCaps: async () => false,
          onStallDetected: async () => {},
          onAgentFailed: async (_agent, detail) => {
            failedDetail = detail
            resolveFailed()
          },
          onAgentSlept: () => {
            resolveSlept()
          },
          onSessionExited: () => {},
          onScheduleWake: () => {},
        },
      }),
    )

    // Turn 1: single transient 0-token error -> sleeps instead of failing
    await sem.acquire(a1.id)
    await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })
    await sleptPromise
    expect(store.getAgent(a1.id)?.status).toBe('sleeping')
    expect(profileHealth.isUnhealthy('agy')).toBe(false)

    // Turn 2: healthy turn resets consecutive counter
    sleptPromise = new Promise<void>((r) => {
      resolveSlept = r
    })
    router.enqueueDirectPrompt(a1.id, 'Continue work')
    await sem.acquire(a1.id)
    await runner.startOrWakeAgent(a1.id, { resumed: true, isWake: true })
    await sleptPromise
    expect(store.getAgent(a1.id)?.status).toBe('sleeping')

    // Turn 3: 1st consecutive 0-token error -> sleeps (counter = 1)
    sleptPromise = new Promise<void>((r) => {
      resolveSlept = r
    })
    router.enqueueDirectPrompt(a1.id, 'Try again')
    await sem.acquire(a1.id)
    await runner.startOrWakeAgent(a1.id, { resumed: true, isWake: true })
    await sleptPromise
    expect(store.getAgent(a1.id)?.status).toBe('sleeping')

    // Turn 4: 2nd consecutive 0-token error -> fast-fails immediately!
    router.enqueueDirectPrompt(a1.id, 'Try once more')
    await sem.acquire(a1.id)
    await runner.startOrWakeAgent(a1.id, { resumed: true, isWake: true })
    await failedPromise
    expect(store.getAgent(a1.id)?.status).toBe('failed')
    expect(failedDetail).toContain('Consecutive zero-token provider errors (2)')
    expect(failedDetail).toContain('HTTP 503 upstream overloaded')
    expect(sem.hasActive(a1.id)).toBe(false)
    expect(profileHealth.isUnhealthy('agy')).toBe(true)
  })

  it('awaits handle.stop(SIGTERM) before releasing semaphore slot on fast-fail so maxConcurrent is never exceeded', async () => {
    const root = makeTempDir('sprawl-runner-fastfail-slot-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-fastfail-slot', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-fastfail-slot',
      prompt: 'Slot teardown ordering test',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 1,
    })
    const ws1 = await wm.createRootWorkspace('a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'pi',
      harness: 'pi',
      status: 'queued',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    let resolveStopEntered!: () => void
    const stopEntered = new Promise<void>((r) => {
      resolveStopEntered = r
    })
    let releaseStop!: () => void
    const stopGate = new Promise<void>((r) => {
      releaseStop = r
    })

    const piDriver: CliDriver = {
      kind: 'pi',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        queueMicrotask(() => {
          q.push({ type: 'error', text: 'HTTP 403 Forbidden: Cloudflare WAF blocked' })
          q.push({ type: 'turn_complete' })
        })
        return {
          pid: undefined,
          sessionId: 'sess-slot-order',
          async sendTurn() {},
          events: () => q,
          async stop() {
            resolveStopEntered()
            await stopGate
            q.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(1)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const profileHealth = new ProfileHealthTracker()

    let resolveFailed!: () => void
    const failedPromise = new Promise<void>((r) => {
      resolveFailed = r
    })

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['pi', piDriver]]),
        config: {
          ...CONFIG,
          maxConcurrent: 1,
          profiles: { pi: { name: 'pi', harness: 'pi' } },
          pool: {
            source: 'config',
            profiles: [{ name: 'pi', harness: 'pi' }],
            allProfiles: { pi: { name: 'pi', harness: 'pi' } },
          },
        },
        semaphore: sem,
        router,
        watchdog: wd,
        profileHealth,
        callbacks: {
          emit: () => {},
          getMcpEndpointUrl: () => '',
          isRunActive: () => true,
          onReconcileStore: async () => {},
          onCheckRunCaps: async () => false,
          onStallDetected: async () => {},
          onAgentFailed: async () => {
            resolveFailed()
          },
          onAgentSlept: () => {},
          onSessionExited: () => {},
          onScheduleWake: () => {},
        },
      }),
    )

    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)

    // Wait until fast-fail enters handle.stop('SIGTERM')
    await stopEntered

    // Queue a second worker on the semaphore while a1's handle.stop() is still in-flight
    let a2Acquired = false
    const a2AcquirePromise = sem.acquire('a2').then(() => {
      a2Acquired = true
    })

    // Flush microtasks — slot MUST remain held by a1 until handle.stop resolves
    await Promise.resolve()
    await Promise.resolve()
    expect(a2Acquired).toBe(false)
    expect(sem.activeCount).toBe(1)
    expect(sem.hasActive(a1.id)).toBe(true)
    expect(sem.hasActive('a2')).toBe(false)

    // Complete teardown -> slot is now released and a2 acquires it
    releaseStop()
    await Promise.all([a2AcquirePromise, failedPromise])
    expect(a2Acquired).toBe(true)
    expect(sem.hasActive(a1.id)).toBe(false)
    expect(sem.hasActive('a2')).toBe(true)
    expect(sem.activeCount).toBe(1)
    expect(store.getAgent(a1.id)?.status).toBe('failed')
    sem.release('a2')
  })

  it('sanitizes HTML WAF payloads emitted as text events and fast-fails instead of marking profile healthy', async () => {
    const root = makeTempDir('sprawl-runner-html-text-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-html-text', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-html-text',
      prompt: 'HTML in text event test',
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
      profileName: 'pi',
      harness: 'pi',
      status: 'queued',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const htmlChunk1 = [
      '<!DOCTYPE html><html><head><title>Unable to load site</title>',
      '<style>body { color: red; }</style></head>',
      '<body><svg><path d="M0 0 L10 10"/></svg><h1>Unable to load site</h1>',
    ].join('\n')
    const htmlChunk2 = '<p>Access restricted by WAF. Ray ID: fedcba0987654321</p></body></html>'

    const piDriver: CliDriver = {
      kind: 'pi',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        queueMicrotask(() => {
          q.push({ type: 'text', text: htmlChunk1 })
          q.push({ type: 'text', text: htmlChunk2 })
          q.push({ type: 'usage', tokensIn: 0, tokensOut: 0, costUsd: 0 })
          q.push({ type: 'turn_complete' })
        })
        return {
          pid: undefined,
          sessionId: 'sess-html-text',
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
    const profileHealth = new ProfileHealthTracker()

    const emittedOutputs: Array<{ kind: string; text: string }> = []
    let failedDetail = ''
    let resolveFailed!: () => void
    const failedPromise = new Promise<void>((r) => {
      resolveFailed = r
    })

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['pi', piDriver]]),
        config: {
          ...CONFIG,
          profiles: { pi: { name: 'pi', harness: 'pi' } },
          pool: {
            source: 'config',
            profiles: [{ name: 'pi', harness: 'pi' }],
            allProfiles: { pi: { name: 'pi', harness: 'pi' } },
          },
        },
        semaphore: sem,
        router,
        watchdog: wd,
        profileHealth,
        callbacks: {
          emit: (ev) => {
            if (ev.type === 'agent_output') {
              emittedOutputs.push({ kind: ev.kind, text: ev.text })
            }
          },
          getMcpEndpointUrl: () => '',
          isRunActive: () => true,
          onReconcileStore: async () => {},
          onCheckRunCaps: async () => false,
          onStallDetected: async () => {},
          onAgentFailed: async (_agent, detail) => {
            failedDetail = detail
            resolveFailed()
          },
          onAgentSlept: () => {},
          onSessionExited: () => {},
          onScheduleWake: () => {},
        },
      }),
    )

    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)
    await failedPromise

    expect(store.getAgent(a1.id)?.status).toBe('failed')
    expect(profileHealth.isUnhealthy('pi')).toBe(true)
    expect(sem.hasActive(a1.id)).toBe(false)

    // Raw HTML/SVG/CSS must never leak to TUI agent_output text or error streams
    expect(emittedOutputs.filter((o) => o.kind === 'text')).toHaveLength(0)
    expect(
      emittedOutputs.some((o) => o.kind === 'error' && o.text.includes('Unable to load site')),
    ).toBe(true)
    for (const out of emittedOutputs) {
      expect(out.text).not.toContain('<style>')
      expect(out.text).not.toContain('<svg>')
      expect(out.text).not.toContain('<!DOCTYPE')
    }
    expect(failedDetail).toContain('Unable to load site')
    expect(failedDetail).toContain('Ray ID: fedcba0987654321')
    expect(failedDetail).not.toContain('<style>')
  })

  it('fast-fails and records profile failure on 0-token error followed by exit(0) without turn_complete', async () => {
    const root = makeTempDir('sprawl-runner-err-exit0-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-err-exit0', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-err-exit0',
      prompt: 'Error + exit(0) without turn_complete test',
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
      profileName: 'pi',
      harness: 'pi',
      status: 'queued',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const piDriver: CliDriver = {
      kind: 'pi',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        queueMicrotask(() => {
          q.push({ type: 'error', text: 'HTTP 401 Unauthorized: invalid_api_key' })
          q.push({ type: 'exit', exitCode: 0 })
          q.close()
        })
        return {
          pid: undefined,
          sessionId: 'sess-err-exit0',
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
    const profileHealth = new ProfileHealthTracker()

    let sleptCalled = false
    let failedDetail = ''
    let resolveFailed!: () => void
    const failedPromise = new Promise<void>((r) => {
      resolveFailed = r
    })

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['pi', piDriver]]),
        config: {
          ...CONFIG,
          profiles: { pi: { name: 'pi', harness: 'pi' } },
          pool: {
            source: 'config',
            profiles: [{ name: 'pi', harness: 'pi' }],
            allProfiles: { pi: { name: 'pi', harness: 'pi' } },
          },
        },
        semaphore: sem,
        router,
        watchdog: wd,
        profileHealth,
        callbacks: {
          emit: () => {},
          getMcpEndpointUrl: () => '',
          isRunActive: () => true,
          onReconcileStore: async () => {},
          onCheckRunCaps: async () => false,
          onStallDetected: async () => {},
          onAgentFailed: async (_agent, detail) => {
            failedDetail = detail
            resolveFailed()
          },
          onAgentSlept: () => {
            sleptCalled = true
          },
          onSessionExited: () => {},
          onScheduleWake: () => {},
        },
      }),
    )

    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)
    await failedPromise

    expect(store.getAgent(a1.id)?.status).toBe('failed')
    expect(sleptCalled).toBe(false)
    expect(sem.hasActive(a1.id)).toBe(false)
    expect(profileHealth.isUnhealthy('pi')).toBe(true)
    expect(failedDetail).toContain('Provider fatal error (0 tokens)')
    expect(failedDetail).toContain('401 Unauthorized')
  })

  it('never resets an unhealthy profile to healthy or clears consecutive error state when preamble text precedes a turn error', async () => {
    const root = makeTempDir('sprawl-runner-preamble-err-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-preamble-err', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-preamble-err',
      prompt: 'Preamble text before non-fatal error must not recover profile health',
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
      profileName: 'pi',
      harness: 'pi',
      status: 'queued',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const queue = new AsyncEventQueue<AgentTurnEvent>()
    let turnNum = 0
    const piDriver: CliDriver = {
      kind: 'pi',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        // Turn 1: 0-token transient error (consecutive = 1)
        queueMicrotask(() => {
          turnNum += 1
          queue.push({ type: 'error', text: 'HTTP 503 upstream overloaded' })
          queue.push({ type: 'turn_complete' })
        })
        return {
          pid: undefined,
          sessionId: 'sess-preamble-err',
          async sendTurn() {
            turnNum += 1
            if (turnNum === 2) {
              // Turn 2: brief preamble text followed by non-fatal error -> must NOT mark healthy
              // and must NOT reset consecutiveZeroTokenErrors
              queue.push({ type: 'text', text: 'partial fallback' })
              queue.push({ type: 'error', text: 'HTTP 503 upstream overloaded' })
              queue.push({ type: 'turn_complete' })
            } else {
              // Turn 3: 2nd 0-token error -> fast-fails because Turn 2 did NOT clear the counter
              queue.push({ type: 'error', text: 'HTTP 503 upstream overloaded' })
              queue.push({ type: 'turn_complete' })
            }
          },
          events: () => queue,
          async stop() {
            queue.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const profileHealth = new ProfileHealthTracker({ store, runId: run.id })
    profileHealth.recordProviderFailure('pi', { fatal: true, reason: 'Prior 403 block' })

    let resolveSlept!: () => void
    let sleptPromise = new Promise<void>((r) => {
      resolveSlept = r
    })
    let failedDetail = ''
    let resolveFailed!: () => void
    const failedPromise = new Promise<void>((r) => {
      resolveFailed = r
    })

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['pi', piDriver]]),
        config: {
          ...CONFIG,
          profiles: { pi: { name: 'pi', harness: 'pi' } },
          pool: {
            source: 'config',
            profiles: [{ name: 'pi', harness: 'pi' }],
            allProfiles: { pi: { name: 'pi', harness: 'pi' } },
          },
        },
        semaphore: sem,
        router,
        watchdog: wd,
        profileHealth,
        callbacks: {
          emit: () => {},
          getMcpEndpointUrl: () => '',
          isRunActive: () => true,
          onReconcileStore: async () => {},
          onCheckRunCaps: async () => false,
          onStallDetected: async () => {},
          onAgentFailed: async (_agent, detail) => {
            failedDetail = detail
            resolveFailed()
          },
          onAgentSlept: () => {
            resolveSlept()
          },
          onSessionExited: () => {},
          onScheduleWake: () => {},
        },
      }),
    )

    // Turn 1: transient 0-token error -> sleeps
    await sem.acquire(a1.id)
    await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })
    await sleptPromise
    expect(store.getAgent(a1.id)?.status).toBe('sleeping')
    expect(profileHealth.isUnhealthy('pi')).toBe(true)

    // Turn 2: preamble text + error -> must stay unhealthy with zero 'healthy' SQLite events
    sleptPromise = new Promise<void>((r) => {
      resolveSlept = r
    })
    router.enqueueDirectPrompt(a1.id, 'Retry after transient error')
    await sem.acquire(a1.id)
    await runner.startOrWakeAgent(a1.id, { resumed: true, isWake: true })
    await sleptPromise
    expect(store.getAgent(a1.id)?.status).toBe('sleeping')
    expect(profileHealth.isUnhealthy('pi')).toBe(true)
    const healthEventsAfterTurn2 = store
      .listEvents(run.id)
      .filter((ev) => ev.kind === 'profile_health')
    expect(healthEventsAfterTurn2.some((ev) => ev.payload['status'] === 'healthy')).toBe(false)

    // Turn 3: another 0-token error hits consecutive limit (2) because Turn 2 did not reset it
    router.enqueueDirectPrompt(a1.id, 'Retry once more')
    await sem.acquire(a1.id)
    await runner.startOrWakeAgent(a1.id, { resumed: true, isWake: true })
    await failedPromise
    expect(store.getAgent(a1.id)?.status).toBe('failed')
    expect(failedDetail).toContain('Consecutive zero-token provider errors (2)')
    expect(profileHealth.isUnhealthy('pi')).toBe(true)
  })

  it('fast-fails fatal 0-token provider errors without tool calls even when brief preamble text precedes the error', async () => {
    const root = makeTempDir('sprawl-runner-preamble-fatal-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-preamble-fatal', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-preamble-fatal',
      prompt: 'Preamble text before fatal 0-token provider error',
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
      profileName: 'pi',
      harness: 'pi',
      status: 'queued',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const piDriver: CliDriver = {
      kind: 'pi',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        queueMicrotask(() => {
          q.push({ type: 'text', text: 'partial fallback' })
          q.push({ type: 'error', text: 'HTTP 403 Forbidden: upstream blocked' })
          q.push({ type: 'turn_complete' })
        })
        return {
          pid: undefined,
          sessionId: 'sess-preamble-fatal',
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
    const profileHealth = new ProfileHealthTracker({ store, runId: run.id })

    let sleptCalled = false
    let failedDetail = ''
    let resolveFailed!: () => void
    const failedPromise = new Promise<void>((r) => {
      resolveFailed = r
    })

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['pi', piDriver]]),
        config: {
          ...CONFIG,
          profiles: { pi: { name: 'pi', harness: 'pi' } },
          pool: {
            source: 'config',
            profiles: [{ name: 'pi', harness: 'pi' }],
            allProfiles: { pi: { name: 'pi', harness: 'pi' } },
          },
        },
        semaphore: sem,
        router,
        watchdog: wd,
        profileHealth,
        callbacks: {
          emit: () => {},
          getMcpEndpointUrl: () => '',
          isRunActive: () => true,
          onReconcileStore: async () => {},
          onCheckRunCaps: async () => false,
          onStallDetected: async () => {},
          onAgentFailed: async (_agent, detail) => {
            failedDetail = detail
            resolveFailed()
          },
          onAgentSlept: () => {
            sleptCalled = true
          },
          onSessionExited: () => {},
          onScheduleWake: () => {},
        },
      }),
    )

    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)
    await failedPromise

    expect(store.getAgent(a1.id)?.status).toBe('failed')
    expect(sleptCalled).toBe(false)
    expect(sem.hasActive(a1.id)).toBe(false)
    expect(profileHealth.isUnhealthy('pi')).toBe(true)
    expect(failedDetail).toContain('Provider fatal error (0 tokens)')
    expect(failedDetail).toContain('403 Forbidden')
    const healthEvents = store.listEvents(run.id).filter((ev) => ev.kind === 'profile_health')
    expect(healthEvents.some((ev) => ev.payload['status'] === 'healthy')).toBe(false)
  })

  it('does not misclassify normal worker prose mentioning HTML/SVG tags as an HTML error payload', async () => {
    const root = makeTempDir('sprawl-runner-prose-html-tags-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-prose-html-tags', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-prose-html-tags',
      prompt: 'Prose mentioning HTML/SVG tags must stay normal text output',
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

    const proseChunks = [
      'I will fix the <svg> icon alignment first. ',
      'Next I will check the <head> and <title> tags, move <style> and <script> out of <body>, ',
      'and verify <html> has lang="en" before </body>.',
    ]

    const agyDriver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        queueMicrotask(() => {
          for (const chunk of proseChunks) {
            q.push({ type: 'text', text: chunk })
          }
          // Intentionally omit usage tokensOut (stays 0) to prove prose still never fast-fails
          q.push({ type: 'turn_complete' })
        })
        return {
          pid: undefined,
          sessionId: 'sess-prose-html-tags',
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
    const profileHealth = new ProfileHealthTracker({ store, runId: run.id })

    const emittedOutputs: Array<{ kind: string; text: string }> = []
    let failedCalled = false
    let resolveSlept!: () => void
    const sleptPromise = new Promise<void>((r) => {
      resolveSlept = r
    })

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['agy', agyDriver]]),
        config: CONFIG,
        semaphore: sem,
        router,
        watchdog: wd,
        profileHealth,
        callbacks: {
          emit: (ev) => {
            if (ev.type === 'agent_output') {
              emittedOutputs.push({ kind: ev.kind, text: ev.text })
            }
          },
          getMcpEndpointUrl: () => '',
          isRunActive: () => true,
          onReconcileStore: async () => {},
          onCheckRunCaps: async () => false,
          onStallDetected: async () => {},
          onAgentFailed: async () => {
            failedCalled = true
          },
          onAgentSlept: () => {
            resolveSlept()
          },
          onSessionExited: () => {},
          onScheduleWake: () => {},
        },
      }),
    )

    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)
    await sleptPromise

    expect(failedCalled).toBe(false)
    expect(store.getAgent(a1.id)?.status).toBe('sleeping')
    expect(profileHealth.isUnhealthy('agy')).toBe(false)
    expect(emittedOutputs.filter((o) => o.kind === 'error')).toHaveLength(0)
    expect(emittedOutputs.filter((o) => o.kind === 'text').map((o) => o.text)).toEqual(proseChunks)
  })

  it('preserves paused queued agent status when pause() runs during fast-fail or non-zero-exit handle.stop() teardown', async () => {
    const root = makeTempDir('sprawl-runner-pause-teardown-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-pause-teardown', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-pause-teardown',
      prompt: 'Pause during fast-fail and non-zero exit teardown race',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const ws1 = await wm.createRootWorkspace('a1')
    const ws2 = await wm.createRootWorkspace('a2')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'pi',
      harness: 'pi',
      status: 'queued',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      depth: 0,
      hypothesis: 'H2',
      angle: 'A2',
      profileName: 'pi',
      harness: 'pi',
      status: 'queued',
      workspacePath: ws2.path,
      scopedChannelId: channels.rootScoped.id,
    })

    let stop1Entered!: () => void
    const stop1EnteredPromise = new Promise<void>((r) => {
      stop1Entered = r
    })
    let releaseStop1!: () => void
    const stop1Gate = new Promise<void>((r) => {
      releaseStop1 = r
    })

    let stop2Entered!: () => void
    const stop2EnteredPromise = new Promise<void>((r) => {
      stop2Entered = r
    })
    let releaseStop2!: () => void
    const stop2Gate = new Promise<void>((r) => {
      releaseStop2 = r
    })

    let exited1!: () => void
    const exited1Promise = new Promise<void>((r) => {
      exited1 = r
    })
    let exited2!: () => void
    const exited2Promise = new Promise<void>((r) => {
      exited2 = r
    })

    const piDriver: CliDriver = {
      kind: 'pi',
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        if (opts.agentId === a1.id) {
          queueMicrotask(() => {
            q.push({ type: 'error', text: 'HTTP 403 Forbidden: Cloudflare WAF blocked' })
            q.push({ type: 'turn_complete' })
          })
          return {
            pid: undefined,
            sessionId: 'sess-pause-fastfail',
            async sendTurn() {},
            events: () => q,
            async stop() {
              stop1Entered()
              await stop1Gate
              q.close()
            },
          }
        }
        queueMicrotask(() => {
          q.push({ type: 'error', text: 'Unexpected crash before pause' })
          q.push({ type: 'exit', exitCode: 1 })
          q.close()
        })
        return {
          pid: undefined,
          sessionId: 'sess-pause-nonzero',
          async sendTurn() {},
          events: () => q,
          async stop() {
            stop2Entered()
            await stop2Gate
            q.close()
          },
        }
      },
    }

    let runActive = true
    const failedAgents: string[] = []
    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const profileHealth = new ProfileHealthTracker({ store, runId: run.id })

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['pi', piDriver]]),
        config: {
          ...CONFIG,
          profiles: { pi: { name: 'pi', harness: 'pi' } },
          pool: {
            source: 'config',
            profiles: [{ name: 'pi', harness: 'pi' }],
            allProfiles: { pi: { name: 'pi', harness: 'pi' } },
          },
        },
        semaphore: sem,
        router,
        watchdog: wd,
        profileHealth,
        callbacks: {
          emit: () => {},
          getMcpEndpointUrl: () => '',
          isRunActive: () => runActive,
          onReconcileStore: async () => {},
          onCheckRunCaps: async () => false,
          onStallDetected: async () => {},
          onAgentFailed: async (agent) => {
            failedAgents.push(agent.id)
          },
          onAgentSlept: () => {},
          onSessionExited: (agentId) => {
            if (agentId === a1.id) {
              exited1()
            } else if (agentId === a2.id) {
              exited2()
            }
          },
          onScheduleWake: () => {},
        },
      }),
    )

    // 1. Fast-fail teardown race with pause()
    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)
    await stop1EnteredPromise

    // Simulate Orchestrator.pause(): runActive = false & reset running -> queued
    runActive = false
    store.resetOrphanedRunningAgents(run.id, { recordEvent: true })
    expect(store.getAgent(a1.id)?.status).toBe('queued')

    releaseStop1()
    await exited1Promise

    expect(store.getAgent(a1.id)?.status).toBe('queued')
    expect(sem.hasActive(a1.id)).toBe(false)
    expect(failedAgents).toEqual([])

    // 2. Non-zero exit teardown race with pause()
    runActive = true
    await sem.acquire(a2.id)
    expect(await runner.startOrWakeAgent(a2.id, { resumed: false, isWake: false })).toBe(true)
    await stop2EnteredPromise

    runActive = false
    store.resetOrphanedRunningAgents(run.id, { recordEvent: true })
    expect(store.getAgent(a2.id)?.status).toBe('queued')

    releaseStop2()
    await exited2Promise

    expect(store.getAgent(a2.id)?.status).toBe('queued')
    expect(sem.hasActive(a2.id)).toBe(false)
    expect(failedAgents).toEqual([])
  })

  it('records watchdog activity heartbeats on streaming text/tool_call/tool_result without false stalls while preserving silent-hang detection and HTML 0-token fast-fail', async () => {
    const root = makeTempDir('sprawl-runner-activity-hb-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-activity-hb', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-activity-hb',
      prompt: 'Long streaming turn without false stall',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 3,
    })

    const ws1 = await wm.createRootWorkspace('a1')
    const ws2 = await wm.createRootWorkspace('a2')
    const ws3 = await wm.createRootWorkspace('a3')

    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Active streaming worker',
      angle: 'Deep research',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      depth: 0,
      hypothesis: 'Silent hung worker',
      angle: 'No events',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: ws2.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const a3 = store.createAgent({
      id: 'a3',
      runId: run.id,
      depth: 0,
      hypothesis: 'Broken HTML 502 provider',
      angle: 'Fast fail',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: ws3.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const queues = new Map<string, AsyncEventQueue<AgentTurnEvent>>()
    let a3FailedResolve!: () => void
    const a3FailedPromise = new Promise<void>((resolve) => {
      a3FailedResolve = resolve
    })
    let resolveNextA1Output: (() => void) | null = null
    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        queues.set(opts.agentId, q)
        return {
          pid: undefined,
          sessionId: `sess-${opts.agentId}`,
          async sendTurn() {},
          events: () => q,
          async stop() {
            q.close()
          },
        }
      },
    }

    let now = 1_000
    const sem = new ConcurrencySemaphore(3)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultTurnBudget: 4, defaultIdleMs: 180_000 },
    })
    const failedReasons = new Map<string, string>()

    const runner = trackRunner(
      new AgentRunner({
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
            if (ev.type === 'agent_output' && ev.agentId === a1.id) {
              const notify = resolveNextA1Output
              resolveNextA1Output = null
              notify?.()
            }
          },
          getMcpEndpointUrl: () => '',
          isRunActive: () => true,
          onReconcileStore: async () => {},
          onCheckRunCaps: async () => false,
          onStallDetected: async () => {},
          onAgentFailed: async (agent, detail) => {
            failedReasons.set(agent.id, detail)
            if (agent.id === a3.id) {
              a3FailedResolve()
            }
          },
          onAgentSlept: () => {},
          onSessionExited: () => {},
          onScheduleWake: () => {},
        },
      }),
    )

    for (const agent of [a1, a2, a3]) {
      await sem.acquire(agent.id)
      expect(await runner.startOrWakeAgent(agent.id, { resumed: false, isWake: false })).toBe(true)
    }

    // Stream text -> tool_call -> tool_result -> text on a1 across 240s (> 180s idle budget)
    const a1Q = queues.get(a1.id)!
    const eventsToStream: AgentTurnEvent[] = [
      { type: 'text', text: 'Investigating primary sources...' },
      { type: 'tool_call', toolName: 'read_file', text: 'read_file' },
      { type: 'tool_result', toolName: 'read_file', toolOutput: 'file contents' },
      { type: 'text', text: 'Synthesizing final analysis...' },
    ]
    let a2StalledReason: string | null = null
    for (let i = 0; i < eventsToStream.length; i += 1) {
      now += 60_000
      const processed = new Promise<void>((resolve) => {
        resolveNextA1Output = resolve
      })
      a1Q.push(eventsToStream[i]!)
      await processed
      const sweep = wd.sweep()
      expect(sweep.stalls.some((s) => s.agent.id === a1.id)).toBe(false)
      const a2Stall = sweep.stalls.find((s) => s.agent.id === a2.id)
      if (a2Stall !== undefined) {
        a2StalledReason = a2Stall.reason
      }
    }

    // Meanwhile a2 emitted zero events across 180s -> flagged as time_budget_exceeded!
    expect(a2StalledReason).toBe('time_budget_exceeded')

    // Now verify a3's HTML 502 error payload still fast-fails cleanly without breaking ENG-17
    const a3Q = queues.get(a3.id)!
    a3Q.push({
      type: 'text',
      text: '<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body>Unable to load site</body></html>',
    })
    a3Q.push({ type: 'turn_complete' })
    await a3FailedPromise
    expect(store.getAgent(a3.id)?.status).toBe('failed')
    expect(failedReasons.get(a3.id)).toContain('502 Bad Gateway')

    // Confirm a1 was never stalled across the full 240s active turn
    expect(store.getAgent(a1.id)?.status).toBe('running')
    await runner.stopAll('SIGTERM')
  })

  it('refreshes watchdog lastActivityMs when starting or resuming a turn (wakeWarmSession, startFreshSession, turn-boundary sendTurn) so woken workers do not false-stall before first token', async () => {
    const root = makeTempDir('sprawl-runner-wake-activity-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-wake-activity', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-wake-activity',
      prompt: 'Wake activity refresh lifecycle test',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
    })

    const ws1 = await wm.createRootWorkspace('a1')
    const ws2 = await wm.createRootWorkspace('a2')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Warm wake + turn-boundary sendTurn worker',
      angle: 'Dialogue',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      depth: 0,
      hypothesis: 'Queued then fresh-started worker',
      angle: 'Deferred start',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: ws2.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const queues = new Map<string, AsyncEventQueue<AgentTurnEvent>>()
    const sendTurnLog: Array<{ agentId: string; message: string }> = []
    let resolveTurnBoundarySend!: () => void
    const turnBoundarySendPromise = new Promise<void>((r) => {
      resolveTurnBoundarySend = r
    })
    let resolveA1Slept!: () => void
    let a1SleptPromise = new Promise<void>((r) => {
      resolveA1Slept = r
    })

    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        queues.set(opts.agentId, q)
        return {
          pid: undefined,
          sessionId: `sess-${opts.agentId}`,
          async sendTurn(message: string) {
            sendTurnLog.push({ agentId: opts.agentId, message })
            if (message.includes('Turn-boundary follow-up')) {
              resolveTurnBoundarySend()
            }
          },
          events: () => q,
          async stop() {
            q.close()
          },
        }
      },
    }

    let now = 1_000
    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultTurnBudget: 5, defaultIdleMs: 180_000 },
    })

    // Pre-register a2 while it sits queued behind --max-concurrent
    wd.registerAgent(a2.id)

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
        config: CONFIG,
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
          onAgentSlept: (agent) => {
            if (agent.id === a1.id) {
              resolveA1Slept()
            }
          },
          onSessionExited: () => {},
          onScheduleWake: () => {},
        },
      }),
    )

    // 1. a1 runs turn 1 and transitions to sleeping
    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)
    queues.get(a1.id)!.push({ type: 'turn_complete' })
    await a1SleptPromise
    expect(store.getAgent(a1.id)?.status).toBe('sleeping')

    // Advance 175s (near idleBudget) while a1 sleeps and a2 stays queued
    now += 175_000

    // 2. Wake a1 via wakeWarmSession() -> refreshes lastActivityMs before emitting any token
    router.enqueueDirectPrompt(a1.id, 'Warm wake dialogue')
    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: true, isWake: true })).toBe(true)
    expect(store.getAgent(a1.id)?.status).toBe('running')

    // 3. Start queued a2 via startFreshSession() after 175s queued -> refreshes lastActivityMs
    await sem.acquire(a2.id)
    expect(await runner.startOrWakeAgent(a2.id, { resumed: false, isWake: false })).toBe(true)
    expect(store.getAgent(a2.id)?.status).toBe('running')

    // Advance 30s (total 205s since initial start/sleep > 180s idleBudget), still zero tokens emitted:
    // NEITHER freshly woken a1 NOR freshly started a2 may false-stall during initial pre-token window!
    now += 30_000
    expect(wd.sweep().stalls).toEqual([])

    // 4. Advance another 140s (170s since wake, still < 180s), then complete a1's turn with an
    //    unread message queued so AgentRunner invokes turn-boundary sendTurn() directly.
    now += 140_000
    router.enqueueDirectPrompt(a1.id, 'Turn-boundary follow-up')
    queues.get(a1.id)!.push({ type: 'turn_complete' })
    await turnBoundarySendPromise
    expect(sendTurnLog.some((entry) => entry.message.includes('Turn-boundary follow-up'))).toBe(
      true,
    )

    // Advance 30s (200s since previous wake, 30s since turn-boundary sendTurn):
    // a1 MUST NOT stall (turn-boundary sendTurn refreshed lastActivityMs),
    // while silent a2 (200s since start with zero events) MUST stall!
    now += 30_000
    const sweepAfterTurnBoundary = wd.sweep()
    expect(sweepAfterTurnBoundary.stalls.map((s) => s.agent.id)).toEqual([a2.id])
    expect(sweepAfterTurnBoundary.stalls[0]?.reason).toBe('time_budget_exceeded')

    // If a1 now stays truly silent for a full 180s after turn-boundary sendTurn, it DOES stall
    now += 150_000
    const a1HungSweep = wd.sweep()
    expect(a1HungSweep.stalls.map((s) => s.agent.id)).toEqual([a1.id])
    expect(a1HungSweep.stalls[0]?.reason).toBe('time_budget_exceeded')

    // Keep linter happy with explicit reset reference
    a1SleptPromise = Promise.resolve()
    await a1SleptPromise
    await runner.stopAll('SIGTERM')
  })

  it('preserves single Path env key casing without duplicating PATH when prepending ctlBinDir', async () => {
    const root = makeTempDir('sprawl-runner-path-casing-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-path-casing', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-path-casing',
      prompt: 'Verify Windows Path casing in child env',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 1,
      maxDepth: 1,
      maxAgents: 2,
      maxConcurrent: 1,
    })
    const ws = await wm.createRootWorkspace('a-path')
    const agent = store.createAgent({
      id: 'a-path',
      runId: run.id,
      depth: 0,
      hypothesis: 'H-path',
      angle: 'A-path',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: ws.path,
      scopedChannelId: channels.rootScoped.id,
    })

    let capturedEnv: Record<string, string> | undefined
    const queue = new AsyncEventQueue<AgentTurnEvent>()
    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        capturedEnv = opts.env
        return {
          pid: undefined,
          sessionId: 'sess-path-casing',
          async sendTurn() {},
          events: () => queue,
          async stop() {
            queue.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(1)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
        config: CONFIG,
        semaphore: sem,
        router,
        watchdog: wd,
        ctlBinDir: '/custom/ctl/bin',
        extraEnv: { Path: '/win/existing/bin' },
        callbacks: {
          emit: () => {},
          getMcpEndpointUrl: (id) => `http://127.0.0.1:9999/mcp/agents/${id}`,
          isRunActive: () => true,
          onReconcileStore: async () => {},
          onCheckRunCaps: async () => false,
          onStallDetected: async () => {},
          onAgentFailed: async () => {},
          onAgentSlept: () => {},
          onSessionExited: () => {},
          onScheduleWake: () => {},
        },
      }),
    )

    await sem.acquire(agent.id)
    expect(await runner.startOrWakeAgent(agent.id, { resumed: false, isWake: false })).toBe(true)
    expect(capturedEnv).toBeDefined()
    const envKeys = Object.keys(capturedEnv ?? {}).filter((key) => key.toLowerCase() === 'path')
    expect(envKeys).toEqual(['Path'])
    expect(capturedEnv?.['PATH']).toBeUndefined()
    expect(capturedEnv?.['Path']).toContain('/custom/ctl/bin')
    expect(capturedEnv?.['Path']).toContain('/win/existing/bin')
    expect(capturedEnv?.['Path']?.startsWith('/custom/ctl/bin')).toBe(true)

    await runner.stopAll('SIGTERM')
  })

  it('emits structured tool_call and tool_result metadata on agent_output without dumping multi-KB toolOutput verbatim', async () => {
    const root = makeTempDir('sprawl-runner-structured-stream-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'run-structured-stream', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'run-structured-stream',
      prompt: 'Inspect structured agent_output events',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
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
      hypothesis: 'Structured output test',
      angle: 'Structured',
      profileName: 'claude',
      harness: 'claude',
      status: 'queued',
      workspacePath: ws.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const multiKbOutput = Array.from(
      { length: 120 },
      (_, idx) => `const entry_${String(idx + 1)} = "${'x'.repeat(80)}"`,
    ).join('\n')
    const queue = new AsyncEventQueue<AgentTurnEvent>()
    const driver: CliDriver = {
      kind: 'claude',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        queue.push({ type: 'text', text: 'Inspecting ' })
        queue.push({ type: 'text', text: '`src/app.ts`.' })
        queue.push({
          type: 'tool_call',
          toolCallId: 'toolu_abc1',
          toolName: 'Read',
          toolArgs: { file_path: 'src/app.ts', offset: 1, limit: 120 },
        })
        queue.push({
          type: 'tool_result',
          toolCallId: 'toolu_abc1',
          toolName: 'Read',
          toolOutput: multiKbOutput,
          isError: false,
        })
        const largeJsonBlob = JSON.stringify({
          rows: Array.from({ length: 240 }, (_, i) => ({
            id: i,
            marker: `runner-json-payload-${String(i)}`,
          })),
        })
        queue.push({
          type: 'tool_call',
          toolCallId: 'toolu_json1',
          toolName: 'get_metrics',
          toolArgs: { scope: 'all' },
        })
        queue.push({
          type: 'tool_result',
          toolCallId: 'toolu_json1',
          toolName: 'get_metrics',
          toolOutput: largeJsonBlob,
          isError: false,
        })
        queue.push({ type: 'usage', tokensIn: 100, tokensOut: 40 })
        queue.push({ type: 'turn_complete' })
        queue.push({ type: 'exit', exitCode: 0 })
        queue.close()
        return {
          pid: undefined,
          sessionId: 'sess-structured-1',
          async sendTurn() {},
          events: () => queue,
          async stop() {
            queue.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(1)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const outputs: Extract<OrchestratorEvent, { readonly type: 'agent_output' }>[] = []
    let resolveSlept!: () => void
    const slept = new Promise<void>((resolve) => {
      resolveSlept = resolve
    })

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['claude', driver]]),
        config: {
          ...CONFIG,
          pool: {
            ...CONFIG.pool,
            profiles: [{ name: 'claude', harness: 'claude' }],
            allProfiles: { claude: { name: 'claude', harness: 'claude' } },
          },
        },
        semaphore: sem,
        router,
        watchdog: wd,
        callbacks: {
          emit: (ev) => {
            if (ev.type === 'agent_output') {
              outputs.push(ev)
            }
          },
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
      }),
    )

    await sem.acquire(agent.id)
    await runner.startOrWakeAgent(agent.id, { resumed: false, isWake: false })
    await slept

    const callEvt = outputs.find((e) => e.kind === 'tool_call')
    expect(callEvt).toMatchObject({
      toolCallId: 'toolu_abc1',
      toolName: 'Read',
      toolSummary: 'src/app.ts:L1+120',
      toolArgs: { file_path: 'src/app.ts', offset: 1, limit: 120 },
      turnNumber: 1,
    })

    const resEvt = outputs.find((e) => e.kind === 'tool_result' && e.toolCallId === 'toolu_abc1')
    expect(resEvt).toMatchObject({
      toolCallId: 'toolu_abc1',
      toolName: 'Read',
      toolOutputIsJson: false,
      isError: false,
      turnNumber: 1,
    })
    expect(resEvt?.toolSummary).toContain('120 lines')
    expect(resEvt?.text.length).toBeLessThan(80)
    expect(resEvt?.toolOutput).toBeDefined()
    expect(resEvt?.toolOutput?.length).toBeLessThan(4_200)

    const jsonResEvt = outputs.find(
      (e) => e.kind === 'tool_result' && e.toolCallId === 'toolu_json1',
    )
    expect(jsonResEvt).toMatchObject({
      toolCallId: 'toolu_json1',
      toolName: 'get_metrics',
      toolOutputIsJson: true,
      isError: false,
      turnNumber: 1,
    })
    expect(jsonResEvt?.toolSummary).toContain('KB')
    expect(jsonResEvt?.toolOutput).toContain(`${jsonResEvt?.toolSummary ?? ''} total)`)

    await runner.stopAll('SIGTERM')
  })

  it('reclaims hung self-completed sessions after bounded grace teardown and cancels timers cleanly on normal exit', async () => {
    const root = makeTempDir('sprawl-runner-self-complete-teardown-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-self-complete-teardown', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-self-complete-teardown',
      prompt: 'Bounded teardown for hung self-completed child sessions',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 1,
    })

    const wsA1 = await wm.createRootWorkspace('a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 1,
      hypothesis: 'Hung self-completed child',
      angle: 'Hang test',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: wsA1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const wsA2 = await wm.createRootWorkspace('a2')
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      depth: 1,
      hypothesis: 'Clean self-completed child',
      angle: 'Clean wrap-up test',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: wsA2.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const queues = new Map<string, AsyncEventQueue<AgentTurnEvent>>()
    const stopCounts = new Map<string, number>()

    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        queues.set(opts.agentId, q)
        return {
          pid: undefined,
          sessionId: `sess-${opts.agentId}`,
          async sendTurn() {},
          events: () => q,
          async stop() {
            stopCounts.set(opts.agentId, (stopCounts.get(opts.agentId) ?? 0) + 1)
            q.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(1)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const exitedAgents: string[] = []
    let resolveA1Exited!: () => void
    const a1ExitedPromise = new Promise<void>((resolve) => {
      resolveA1Exited = resolve
    })
    let resolveA2Exited!: () => void
    const a2ExitedPromise = new Promise<void>((resolve) => {
      resolveA2Exited = resolve
    })

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
        config: { ...CONFIG, maxConcurrent: 1 },
        semaphore: sem,
        router,
        watchdog: wd,
        completedSelfStopGraceMs: 40,
        callbacks: {
          emit: () => {},
          getMcpEndpointUrl: () => '',
          isRunActive: () => true,
          onReconcileStore: async () => {},
          onCheckRunCaps: async () => false,
          onStallDetected: async () => {},
          onAgentFailed: async () => {},
          onAgentSlept: () => {},
          onSessionExited: (id) => {
            exitedAgents.push(id)
            if (id === a1.id) {
              resolveA1Exited()
            } else if (id === a2.id) {
              resolveA2Exited()
            }
          },
          onScheduleWake: () => {},
        },
      }),
    )

    // Case 1: a1 acquires the sole slot, self-completes in SQLite, then hangs (never emits turn_complete/exit)
    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)
    expect(sem.hasActive(a1.id)).toBe(true)
    expect(runner.hasLiveSession(a1.id)).toBe(true)

    store.completeAgentSubtree(a1.id)
    // Calling reconcileCompletedLiveSessions arms bounded grace teardown (idempotently)
    runner.reconcileCompletedLiveSessions()
    runner.scheduleCompletedSessionTeardown(a1.id)

    // Queue a2 on the sole semaphore slot — it must unblock automatically once grace teardown fires
    let a2Acquired = false
    const a2AcquirePromise = sem.acquire(a2.id).then(() => {
      a2Acquired = true
    })

    await a1ExitedPromise
    await a2AcquirePromise

    expect(a2Acquired).toBe(true)
    expect(sem.hasActive(a1.id)).toBe(false)
    expect(sem.hasActive(a2.id)).toBe(true)
    expect(runner.hasLiveSession(a1.id)).toBe(false)
    expect(stopCounts.get(a1.id)).toBeGreaterThanOrEqual(1)
    expect(exitedAgents).toContain(a1.id)

    // Case 2: a2 self-completes and emits turn_complete cleanly before the grace window expires
    expect(await runner.startOrWakeAgent(a2.id, { resumed: false, isWake: false })).toBe(true)
    store.completeAgentSubtree(a2.id)
    runner.scheduleCompletedSessionTeardown(a2.id)
    queues.get(a2.id)?.push({ type: 'turn_complete' })

    await a2ExitedPromise
    const stopsAfterCleanExit = stopCounts.get(a2.id) ?? 0
    expect(stopsAfterCleanExit).toBe(1)
    expect(sem.activeCount).toBe(0)
    expect(runner.hasLiveSession(a2.id)).toBe(false)

    // Wait past the grace window to confirm the cancelled timer does NOT fire a second stop
    await new Promise((resolve) => setTimeout(resolve, 70))
    expect(stopCounts.get(a2.id)).toBe(stopsAfterCleanExit)

    await runner.stopAll('SIGTERM')
  })

  it('avoids self-deadlock when out-of-process sprawl-ctl complete-branch is reconciled inside the completed agent consumer loop at turn_complete and exit', async () => {
    const root = makeTempDir('sprawl-runner-reentrant-complete-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-reentrant-complete', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { runCtl } = await import('@/cli/ctl-core')
    const { ProposalEvaluator } = await import('@/orchestrator/evaluator')
    const { reconcileStoreEvents } = await import('@/orchestrator/recovery')

    const { run, channels } = store.createRun({
      id: 'runner-reentrant-complete',
      prompt: 'Re-entrant WAL reconciliation must never self-deadlock stopAgent',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
      config: { leadFraming: true },
    })

    const wsA0 = await wm.createRootWorkspace('a0')
    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead coordinator',
      angle: 'Synthesis',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const wsA1 = await wm.createChildWorkspace('a0', 'a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Track 1 retired by parent via sprawl-ctl',
      angle: 'Parent complete-branch at turn_complete',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: wsA1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const wsA2 = await wm.createChildWorkspace('a0', 'a2')
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Track 2 self-completed then exited after turnBoundarySendFailed',
      angle: 'Self complete-branch at exit',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: wsA2.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const queues = new Map<string, AsyncEventQueue<AgentTurnEvent>>()
    const stopCounts = new Map<string, number>()

    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        queues.set(opts.agentId, q)
        return {
          pid: undefined,
          sessionId: `sess-${opts.agentId}`,
          async sendTurn() {
            if (opts.agentId === a2.id) {
              // Simulate handle closing right at turn boundary so turnBoundarySendFailed
              // clears router.isInTurn('a2') before onReconcileStore() runs on exit.
              const ctlRes = await runCtl(
                ['complete-branch', '--summary', 'Track 2 self-complete on exit', '--json'],
                {
                  env: {
                    SPRAWL_RUN_ID: run.id,
                    SPRAWL_AGENT_ID: a2.id,
                    SPRAWL_DB_PATH: store.dbPath,
                  },
                },
              )
              expect(ctlRes.exitCode).toBe(0)
              throw new Error('session closed at turn boundary')
            }
          },
          events: () => q,
          async stop() {
            stopCounts.set(opts.agentId, (stopCounts.get(opts.agentId) ?? 0) + 1)
            q.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const evaluator = new ProposalEvaluator({
      runId: run.id,
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
      config: CONFIG,
      semaphore: sem,
      router,
      watchdog: wd,
      signal: new AbortController().signal,
      autoApproveHumanGate: true,
      callbacks: {
        emit: () => {},
        isRunActive: () => true,
        onScheduleWake: () => {},
        onRequestQuiescenceCheck: () => {},
        onImmediateWinner: async () => {},
      },
    })

    const handledEventIds = new Set<number>()
    const notifiedParents = new Set<string>()
    const wokenParents: Array<{ readonly agentId: string; readonly reason: string }> = []
    let lastProcessedEventId = 0

    let resolveA1Exited!: () => void
    const a1Exited = new Promise<void>((resolve) => {
      resolveA1Exited = resolve
    })
    let resolveA2Exited!: () => void
    const a2Exited = new Promise<void>((resolve) => {
      resolveA2Exited = resolve
    })

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
        config: CONFIG,
        semaphore: sem,
        router,
        watchdog: wd,
        callbacks: {
          emit: () => {},
          getMcpEndpointUrl: () => '',
          isRunActive: () => true,
          onReconcileStore: async () => {
            lastProcessedEventId = await reconcileStoreEvents({
              runId: run.id,
              store,
              workspaceManager: wm,
              router,
              watchdog: wd,
              evaluator,
              handledEventIds,
              lastProcessedEventId,
              scheduleLaunch: () => {},
              scheduleWake: (agentId, reason) => wokenParents.push({ agentId, reason }),
              notifiedAllChildrenDoneParents: notifiedParents,
              terminatePruned: async () => {},
              stopCompleted: async (agentIds) => {
                await Promise.allSettled(agentIds.map((id) => runner.stopAgent(id, 'SIGTERM')))
              },
              onCompletedSelfAgent: (agentId) => {
                runner.scheduleCompletedSessionTeardown(agentId)
              },
            })
          },
          onCheckRunCaps: async () => false,
          onStallDetected: async () => {},
          onAgentFailed: async () => {},
          onAgentSlept: () => {},
          onSessionExited: (id) => {
            if (id === a1.id) {
              resolveA1Exited()
            } else if (id === a2.id) {
              resolveA2Exited()
            }
          },
          onScheduleWake: () => {},
        },
      }),
    )

    // Start both a1 and a2 concurrently
    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)
    await sem.acquire(a2.id)
    expect(await runner.startOrWakeAgent(a2.id, { resumed: false, isWake: false })).toBe(true)

    // Case 1: Parent a0 retires live child a1 via out-of-process sprawl-ctl complete-branch,
    // and a1's own consumer loop reconciles WAL first at turn_complete (re-entrant stopAgent).
    const ctlParentRes = await runCtl(
      ['complete-branch', '--child', a1.id, '--summary', 'Parent retired a1 via ctl', '--json'],
      {
        env: {
          SPRAWL_RUN_ID: run.id,
          SPRAWL_AGENT_ID: a0.id,
          SPRAWL_DB_PATH: store.dbPath,
        },
      },
    )
    expect(ctlParentRes.exitCode).toBe(0)

    queues.get(a1.id)?.push({ type: 'turn_complete' })
    await a1Exited

    expect(store.getAgent(a1.id)?.status).toBe('completed')
    expect(sem.hasActive(a1.id)).toBe(false)
    expect(runner.hasLiveSession(a1.id)).toBe(false)
    expect(stopCounts.get(a1.id)).toBeGreaterThanOrEqual(1)
    // a2 is still running, so a0 is not woken for all_children_completed yet
    expect(wokenParents).toEqual([])

    // Case 2: a2 has pending work so turn_complete calls sendTurn(), which runs sprawl-ctl
    // complete-branch and throws (turnBoundarySendFailed clears router.isInTurn('a2')).
    // Then a2's own exit path reconciles WAL, triggering re-entrant stopAgent('a2') AND
    // waking sleeping parent a0 via all_children_completed.
    router.enqueueDirectPrompt(a2.id, 'Trigger sendTurn failure at turn boundary')
    queues.get(a2.id)?.push({ type: 'turn_complete' })
    await a2Exited

    expect(store.getAgent(a2.id)?.status).toBe('completed')
    expect(sem.hasActive(a2.id)).toBe(false)
    expect(sem.activeCount).toBe(0)
    expect(runner.hasLiveSession(a2.id)).toBe(false)
    expect(stopCounts.get(a2.id)).toBeGreaterThanOrEqual(1)
    expect(wokenParents).toEqual([{ agentId: a0.id, reason: 'all_children_completed' }])
    expect(notifiedParents.has(a0.id)).toBe(true)
    expect(router.hasPendingDirectPrompts(a0.id)).toBe(true)

    await runner.stopAll('SIGTERM')
    expect(runner.activeSessionCount()).toBe(0)
  })

  it('avoids circular deadlock when single-flight reconcileCoalescer calls stopAgent(target) while target flushes turn_complete during handle.stop()', async () => {
    const root = makeTempDir('sprawl-runner-coalescer-deadlock-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-coalescer-deadlock', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { runCtl } = await import('@/cli/ctl-core')
    const { ProposalEvaluator } = await import('@/orchestrator/evaluator')
    const { createSingleFlightCoalescer, reconcileStoreEvents } =
      await import('@/orchestrator/recovery')

    const { run, channels } = store.createRun({
      id: 'runner-coalescer-deadlock',
      prompt:
        'Single-flight reconciler stopping target that flushes turn_complete must not deadlock',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 3,
      config: { leadFraming: true },
    })

    const wsA0 = await wm.createRootWorkspace('a0')
    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead coordinator',
      angle: 'Synthesis',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const wsA1 = await wm.createChildWorkspace('a0', 'a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis:
        'Target flushing turn_complete after handle.stop resolves while stopAgent awaits entry.done',
      angle: 'Async flush during teardown',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: wsA1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const wsA2 = await wm.createChildWorkspace('a0', 'a2')
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Target flushing turn_complete synchronously inside handle.stop',
      angle: 'Sync flush inside handle.stop',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: wsA2.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const wsA3 = await wm.createChildWorkspace('a0', 'a3')
    const a3 = store.createAgent({
      id: 'a3',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Target flushing turn_complete when run becomes inactive',
      angle: 'Run inactive short-circuit',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: wsA3.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const queues = new Map<string, AsyncEventQueue<AgentTurnEvent>>()
    const stopScheduled = new Set<string>()
    const stopCounts = new Map<string, number>()

    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        queues.set(opts.agentId, q)
        return {
          pid: undefined,
          sessionId: `sess-${opts.agentId}`,
          async sendTurn() {},
          events: () => q,
          async stop() {
            stopCounts.set(opts.agentId, (stopCounts.get(opts.agentId) ?? 0) + 1)
            if (stopScheduled.has(opts.agentId)) {
              return
            }
            stopScheduled.add(opts.agentId)
            if (opts.agentId === a1.id) {
              // Resolve handle.stop() first so stopAgent(a1) observes reconcilingEntries.has(entry) === false
              // and awaits entry.done; then flush turn_complete and close the stream.
              setTimeout(() => {
                q.push({ type: 'turn_complete' })
                q.close()
              }, 5)
              return
            }
            // Flush buffered turn_complete synchronously during handle.stop() before closing.
            q.push({ type: 'turn_complete' })
            q.close()
          },
        }
      },
    }

    const sem = new ConcurrencySemaphore(3)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    let runActive = true

    const evaluator = new ProposalEvaluator({
      runId: run.id,
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
      config: { ...CONFIG, maxConcurrent: 3 },
      semaphore: sem,
      router,
      watchdog: wd,
      signal: new AbortController().signal,
      autoApproveHumanGate: true,
      callbacks: {
        emit: () => {},
        isRunActive: () => runActive,
        onScheduleWake: () => {},
        onRequestQuiescenceCheck: () => {},
        onImmediateWinner: async () => {},
      },
    })

    const handledEventIds = new Set<number>()
    const notifiedParents = new Set<string>()
    let lastProcessedEventId = 0
    let reconcilePassCount = 0
    let reconcileCallbackCalls = 0
    let capCheckCalls = 0

    let runner!: AgentRunner
    const reconcileCoalescer = createSingleFlightCoalescer({
      canRun: () => runActive,
      runPass: async () => {
        reconcilePassCount += 1
        lastProcessedEventId = await reconcileStoreEvents({
          runId: run.id,
          store,
          workspaceManager: wm,
          router,
          watchdog: wd,
          evaluator,
          handledEventIds,
          lastProcessedEventId,
          scheduleLaunch: () => {},
          scheduleWake: () => {},
          notifiedAllChildrenDoneParents: notifiedParents,
          terminatePruned: async () => {},
          stopCompleted: async (agentIds) => {
            await Promise.allSettled(agentIds.map((id) => runner.stopAgent(id, 'SIGTERM')))
          },
          onCompletedSelfAgent: (agentId) => {
            runner.scheduleCompletedSessionTeardown(agentId)
          },
        })
      },
    })

    runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
        config: { ...CONFIG, maxConcurrent: 3 },
        semaphore: sem,
        router,
        watchdog: wd,
        callbacks: {
          emit: () => {},
          getMcpEndpointUrl: () => '',
          isRunActive: () => runActive,
          onReconcileStore: async () => {
            reconcileCallbackCalls += 1
            await reconcileCoalescer.run()
          },
          onCheckRunCaps: async () => {
            capCheckCalls += 1
            return false
          },
          onStallDetected: async () => {},
          onAgentFailed: async () => {},
          onAgentSlept: () => {},
          onSessionExited: () => {},
          onScheduleWake: () => {},
        },
      }),
    )

    // Start a1, a2, and a3 concurrently.
    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)
    await sem.acquire(a2.id)
    expect(await runner.startOrWakeAgent(a2.id, { resumed: false, isWake: false })).toBe(true)
    await sem.acquire(a3.id)
    expect(await runner.startOrWakeAgent(a3.id, { resumed: false, isWake: false })).toBe(true)

    // Case 1: Parent retires a1 and a2 via out-of-process sprawl-ctl; single-flight P1 invokes
    // stopAgent(a1) (async turn_complete flush while awaiting entry.done) and stopAgent(a2)
    // (sync turn_complete flush inside handle.stop()). Neither may join P1 or invoke cap checks.
    const ctlA1 = await runCtl(
      ['complete-branch', '--child', a1.id, '--summary', 'Retire a1', '--json'],
      {
        env: {
          SPRAWL_RUN_ID: run.id,
          SPRAWL_AGENT_ID: a0.id,
          SPRAWL_DB_PATH: store.dbPath,
        },
      },
    )
    expect(ctlA1.exitCode).toBe(0)
    const ctlA2 = await runCtl(
      ['complete-branch', '--child', a2.id, '--summary', 'Retire a2', '--json'],
      {
        env: {
          SPRAWL_RUN_ID: run.id,
          SPRAWL_AGENT_ID: a0.id,
          SPRAWL_DB_PATH: store.dbPath,
        },
      },
    )
    expect(ctlA2.exitCode).toBe(0)

    const passOutcome = await raceWithTimeout(reconcileCoalescer.run())
    expect(passOutcome).toBe('completed')
    expect(reconcileCoalescer.isInFlight).toBe(false)
    expect(reconcilePassCount).toBe(1)
    expect(reconcileCallbackCalls).toBe(0)
    expect(capCheckCalls).toBe(0)
    expect(store.getAgent(a1.id)?.status).toBe('completed')
    expect(store.getAgent(a2.id)?.status).toBe('completed')
    expect(sem.hasActive(a1.id)).toBe(false)
    expect(sem.hasActive(a2.id)).toBe(false)
    expect(runner.hasLiveSession(a1.id)).toBe(false)
    expect(runner.hasLiveSession(a2.id)).toBe(false)
    expect(stopCounts.get(a1.id)).toBeGreaterThanOrEqual(1)
    expect(stopCounts.get(a2.id)).toBeGreaterThanOrEqual(1)

    // Case 2: Run becomes inactive (teardownRuntime) before stopRequested is set while a3
    // flushes turn_complete, then stopAll() completes with zero active handles.
    runActive = false
    queues.get(a3.id)?.push({ type: 'turn_complete' })
    queues.get(a3.id)?.close()
    const stopAllOutcome = await raceWithTimeout(runner.stopAll('SIGTERM'))
    expect(stopAllOutcome).toBe('completed')
    await reconcileCoalescer.waitForIdle()
    expect(reconcileCallbackCalls).toBe(0)
    expect(capCheckCalls).toBe(0)
    expect(sem.activeCount).toBe(0)
    expect(runner.activeSessionCount()).toBe(0)
  })

  it('defensively restores sleeping -> running on live text, tool_call, and tool_result stream activity without resurrecting terminal agents', async () => {
    const root = makeTempDir('sprawl-runner-live-restore-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-live-restore', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-live-restore',
      prompt: 'Restore sleeping status on live stream activity',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })

    const ws1 = await wm.createRootWorkspace('a0')
    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead coordinator',
      angle: 'Frame and fan out',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const queue = new AsyncEventQueue<AgentTurnEvent>()
    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start() {
        return {
          pid: 99999,
          sessionId: 'sess-live-restore',
          events: () => queue,
          async sendTurn() {},
          async stop() {
            queue.close()
          },
        }
      },
    }

    let now = 1_000
    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultIdleMs: 180_000 },
      isAgentInTurn: (id) => router.isInTurn(id),
    })

    const statusChanges: Array<{ readonly from: string; readonly to: string }> = []
    let outputWaiter: (() => void) | null = null
    let sleptResolve!: () => void
    const sleptPromise = new Promise<void>((resolve) => {
      sleptResolve = resolve
    })

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
        config: CONFIG,
        semaphore: sem,
        router,
        watchdog: wd,
        callbacks: {
          emit: (event) => {
            if (event.type === 'agent_status_changed' && event.agent.id === a0.id) {
              statusChanges.push({ from: event.previousStatus, to: event.agent.status })
            }
            if (event.type === 'agent_output' && event.agentId === a0.id) {
              const resolve = outputWaiter
              outputWaiter = null
              resolve?.()
            }
          },
          getMcpEndpointUrl: () => '',
          isRunActive: () => true,
          onReconcileStore: async () => {},
          onCheckRunCaps: async () => false,
          onStallDetected: async () => {},
          onAgentFailed: async () => {},
          onAgentSlept: () => sleptResolve(),
          onSessionExited: () => {},
          onScheduleWake: () => {},
        },
      }),
    )

    await sem.acquire(a0.id)
    expect(await runner.startOrWakeAgent(a0.id, { resumed: false, isWake: false })).toBe(true)
    expect(store.getAgent(a0.id)?.status).toBe('running')

    const waitNextOutput = () =>
      new Promise<void>((resolve) => {
        outputWaiter = resolve
      })

    // 1. Simulate external flip to sleeping mid-turn -> tool_call immediately restores running
    store.transitionAgentStatus(a0.id, 'sleeping')
    now += 100_000
    const p1 = waitNextOutput()
    queue.push({ type: 'tool_call', toolName: 'bash', toolArgs: { command: 'ls' } })
    await p1
    expect(store.getAgent(a0.id)?.status).toBe('running')
    expect(wd.sweep().stalls).toEqual([])

    // 2. Flip to sleeping again -> tool_result immediately restores running and refreshes activity
    store.transitionAgentStatus(a0.id, 'sleeping')
    now += 100_000
    const p2 = waitNextOutput()
    queue.push({ type: 'tool_result', toolName: 'bash', toolOutput: 'ok' })
    await p2
    expect(store.getAgent(a0.id)?.status).toBe('running')
    expect(wd.sweep().stalls).toEqual([])

    // 3. Flip to sleeping again -> non-empty text immediately restores running
    store.transitionAgentStatus(a0.id, 'sleeping')
    now += 100_000
    const p3 = waitNextOutput()
    queue.push({ type: 'text', text: 'Continuing inspection of artifacts' })
    await p3
    expect(store.getAgent(a0.id)?.status).toBe('running')
    expect(wd.sweep().stalls).toEqual([])

    expect(statusChanges.filter((c) => c.from === 'sleeping' && c.to === 'running')).toHaveLength(3)

    // 4. Normal turn_complete cleanly transitions running -> sleeping and releases slot
    queue.push({ type: 'turn_complete' })
    await sleptPromise
    expect(store.getAgent(a0.id)?.status).toBe('sleeping')
    expect(sem.hasActive(a0.id)).toBe(false)

    // 5. Terminal completed agent is NEVER resurrected back to running on trailing live events
    store.transitionAgentStatus(a0.id, 'completed')
    const p4 = waitNextOutput()
    queue.push({ type: 'text', text: 'Late trailing flush after completion' })
    await p4
    expect(store.getAgent(a0.id)?.status).toBe('completed')

    await runner.stopAll('SIGTERM')
  })

  it('ignores stray stream events on a sleeping warm session (holdsSlot=false) and does not arm lastSleepingActivityMs on warm wake before clean exit', async () => {
    const root = makeTempDir('sprawl-runner-sleeping-stray-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'runner-sleeping-stray', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'runner-sleeping-stray',
      prompt: 'Prevent lastSleepingActivityMs leaks on sleeping warm sessions',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })

    const wsA1 = await wm.createRootWorkspace('a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Worker for stray sleeping events',
      angle: 'Idle warm session check',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: wsA1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const wsA0 = await wm.createRootWorkspace('a0')
    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead coordinator',
      angle: 'Warm wake clean exit check',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const queues = new Map<string, AsyncEventQueue<AgentTurnEvent>>()
    const driver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(opts) {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        queues.set(opts.agentId, q)
        return {
          pid: 99998,
          sessionId: `sess-${opts.agentId}`,
          events: () => q,
          async sendTurn() {},
          async stop() {
            q.close()
          },
        }
      },
    }

    let now = 1_000
    const sem = new ConcurrencySemaphore(2)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultIdleMs: 180_000, leadFramingTurnBudget: 3 },
      isAgentInTurn: (id) => router.isInTurn(id),
    })

    const statusChanges: Array<{
      readonly agentId: string
      readonly from: string
      readonly to: string
    }> = []
    const outputWaiters = new Map<string, () => void>()
    const sleptWaiters = new Map<string, () => void>()
    const exitWaiters = new Map<string, () => void>()

    const runner = trackRunner(
      new AgentRunner({
        runId: run.id,
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
        config: CONFIG,
        semaphore: sem,
        router,
        watchdog: wd,
        callbacks: {
          emit: (event) => {
            if (event.type === 'agent_status_changed') {
              statusChanges.push({
                agentId: event.agent.id,
                from: event.previousStatus,
                to: event.agent.status,
              })
            }
            if (event.type === 'agent_output') {
              const resolve = outputWaiters.get(event.agentId)
              outputWaiters.delete(event.agentId)
              resolve?.()
            }
          },
          getMcpEndpointUrl: () => '',
          isRunActive: () => true,
          onReconcileStore: async () => {},
          onCheckRunCaps: async () => false,
          onStallDetected: async () => {},
          onAgentFailed: async () => {},
          onAgentSlept: (agent) => {
            const resolve = sleptWaiters.get(agent.id)
            sleptWaiters.delete(agent.id)
            resolve?.()
          },
          onSessionExited: (agentId) => {
            const resolve = exitWaiters.get(agentId)
            exitWaiters.delete(agentId)
            resolve?.()
          },
          onScheduleWake: () => {},
        },
      }),
    )

    const waitOutput = (agentId: string) =>
      new Promise<void>((resolve) => {
        outputWaiters.set(agentId, resolve)
      })
    const waitSlept = (agentId: string) =>
      new Promise<void>((resolve) => {
        sleptWaiters.set(agentId, resolve)
      })
    const waitExit = (agentId: string) =>
      new Promise<void>((resolve) => {
        exitWaiters.set(agentId, resolve)
      })

    // Case 1: Stray stream events on a sleeping warm session (holdsSlot === false) must neither
    // restore running nor arm lastSleepingActivityMs / suppress sat sleeping.
    await sem.acquire(a1.id)
    expect(await runner.startOrWakeAgent(a1.id, { resumed: false, isWake: false })).toBe(true)
    const a1Slept = waitSlept(a1.id)
    queues.get(a1.id)?.push({ type: 'turn_complete' })
    await a1Slept
    expect(store.getAgent(a1.id)?.status).toBe('sleeping')
    expect(runner.getLiveSession(a1.id)?.holdsSlot).toBe(false)
    expect(sem.hasActive(a1.id)).toBe(false)

    // Emit stray text, tool_call, and tool_result at t = 121s while warm session holds no slot
    now += 120_000
    const stray1 = waitOutput(a1.id)
    queues.get(a1.id)?.push({ type: 'text', text: 'stray late text chunk' })
    await stray1
    const stray2 = waitOutput(a1.id)
    queues.get(a1.id)?.push({ type: 'tool_call', toolName: 'bash', toolArgs: { command: 'true' } })
    await stray2
    const stray3 = waitOutput(a1.id)
    queues.get(a1.id)?.push({ type: 'tool_result', toolName: 'bash', toolOutput: 'ok' })
    await stray3

    expect(store.getAgent(a1.id)?.status).toBe('sleeping')
    expect(
      statusChanges.filter(
        (c) => c.agentId === a1.id && c.from === 'sleeping' && c.to === 'running',
      ),
    ).toHaveLength(0)

    // Advance only 65s past the stray events (total 185s since lastProgressMs): sat sleeping MUST fire
    now += 65_000
    const straySweep = wd.sweep()
    const a1Stall = straySweep.stalls.find((s) => s.agent.id === a1.id)
    expect(a1Stall?.reason).toBe('time_budget_exceeded')
    expect(a1Stall?.detail).toContain('sat sleeping')

    // Case 2: Waking a sleeping warm session (wakeWarmSession) transitions to running BEFORE
    // recording activity, so clean exit without turn_complete does not leave lastSleepingActivityMs armed.
    now = 1_000
    await sem.acquire(a0.id)
    expect(await runner.startOrWakeAgent(a0.id, { resumed: false, isWake: false })).toBe(true)
    const a0Slept = waitSlept(a0.id)
    queues.get(a0.id)?.push({ type: 'turn_complete' })
    await a0Slept
    expect(store.getAgent(a0.id)?.status).toBe('sleeping')
    expect(runner.hasLiveSession(a0.id)).toBe(true)

    // Advance to t = 161s (within 180s budget), wake a0 via warm session, then exit cleanly without turn_complete.
    now += 160_000
    router.enqueueDirectPrompt(a0.id, 'Nudge lead framing')
    await sem.acquire(a0.id)
    expect(await runner.startOrWakeAgent(a0.id, { resumed: true, isWake: true })).toBe(true)
    expect(store.getAgent(a0.id)?.status).toBe('running')

    const a0Exited = waitExit(a0.id)
    queues.get(a0.id)?.push({ type: 'exit', exitCode: 0 })
    queues.get(a0.id)?.close()
    await a0Exited
    expect(store.getAgent(a0.id)?.status).toBe('sleeping')

    // Advance only 25s past wake/clean-exit (185s since lastProgressMs): sat sleeping MUST fire
    // (proving wakeWarmSession did NOT arm lastSleepingActivityMs while status was still sleeping).
    now += 25_000
    const postWakeSweep = wd.sweep()
    const a0Stall = postWakeSweep.stalls.find((s) => s.agent.id === a0.id)
    expect(a0Stall?.reason).toBe('time_budget_exceeded')
    expect(a0Stall?.detail).toContain('sat sleeping')

    await runner.stopAll('SIGTERM')
  })
})
