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
              const started = await runner.startOrWakeAgent(agentId, {
                resumed: true,
                isWake: true,
              })
              if (!started) {
                sem.release(agentId)
              }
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
})
