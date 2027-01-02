import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AsyncEventQueue,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
  type CliDriver,
  type HarnessProfile,
} from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import { listActiveChildSpecialists, parseHumanMessageTarget } from '@/orchestrator/conversation'
import { createSwarmOrchestrator } from '@/orchestrator/orchestrator'
import {
  buildWorkerSystemPrompt,
  formatHumanMessageForLeadPrompt,
  LEAD_COORDINATOR_AGENT_ID,
} from '@/orchestrator/prompts'
import type { OrchestratorEvent } from '@/orchestrator/types'
import { SwarmWatchdog } from '@/orchestrator/watchdog'
import { DEFAULT_CHANNEL_NAMES, SprawlStore } from '@/store/index'
import { createWorkspaceManager, detectWorkspace } from '@/workspace/index'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeGitRepo(prefix = 'sprawl-conv-repo-'): string {
  const dir = makeTempDir(prefix)
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@sprawl.dev'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Sprawl Test'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), '# Test Repo\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
  return dir
}

function makeConfig(overrides: Partial<ResolvedRunConfig> = {}): ResolvedRunConfig {
  const profile: HarnessProfile = {
    name: 'lead-shell',
    harness: 'shell',
    command: 'echo',
  }
  const childProfile: HarnessProfile = {
    name: 'worker-pi',
    harness: 'pi',
    command: 'pi',
  }
  const profiles = {
    [profile.name]: profile,
    [childProfile.name]: childProfile,
  }
  return {
    branchFactor: 3,
    maxDepth: 2,
    maxAgents: 8,
    maxConcurrent: 4,
    workspaceMode: 'auto',
    theme: 'auto',
    sandbox: false,
    headless: false,
    profiles,
    pool: {
      profiles: [profile, childProfile],
      allProfiles: profiles,
      source: 'config',
    },
    sources: {},
    ...overrides,
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for ${label} after ${String(timeoutMs)}ms`)
}

interface ControlledSession {
  readonly agentId: string
  readonly options: AgentStartOptions
  readonly profile: HarnessProfile
  readonly prompts: string[]
  readonly steeredMessages: string[]
  readonly queue: AsyncEventQueue<AgentTurnEvent>
  interruptCount: number
  stopCount: number
  stopped: boolean
  sessionId: string
  emit(event: AgentTurnEvent): void
  finishTurn(text: string): void
}

function createControlledDriver(params: {
  readonly kind: HarnessProfile['harness']
  readonly supportLiveSteer?: boolean
  readonly supportInterrupt?: boolean
  readonly onBeforeSendTurn?: (session: ControlledSession, message: string) => Promise<void> | void
  readonly onInterrupt?: (session: ControlledSession) => Promise<void> | void
  readonly onTurn?: (session: ControlledSession, message: string, turnIndex: number) => void
}): {
  readonly driver: CliDriver
  readonly sessionsByAgent: Map<string, ControlledSession[]>
  readonly latestSession: (agentId: string) => ControlledSession | undefined
} {
  const sessionsByAgent = new Map<string, ControlledSession[]>()

  const driver: CliDriver = {
    kind: params.kind,
    checkAvailable: async () => ({ available: true, version: 'controlled-1.0' }),
    start: async (options, profile) => {
      const queue = new AsyncEventQueue<AgentTurnEvent>()
      const sessionId =
        options.resumeSessionId ?? `${params.kind}-sess-${options.agentId}-${String(Date.now())}`
      const controlled: ControlledSession = {
        agentId: options.agentId,
        options,
        profile,
        prompts: [],
        steeredMessages: [],
        queue,
        interruptCount: 0,
        stopCount: 0,
        stopped: false,
        sessionId,
        emit: (event) => queue.push(event),
        finishTurn: (text) => {
          if (text.length > 0) {
            queue.push({ type: 'text', text })
          }
          queue.push({ type: 'usage', tokensIn: 10, tokensOut: 10, costUsd: 0.001 })
          queue.push({ type: 'turn_complete', text })
        },
      }

      const list = sessionsByAgent.get(options.agentId) ?? []
      list.push(controlled)
      sessionsByAgent.set(options.agentId, list)

      queue.push({ type: 'session', sessionId })

      const dispatchTurn = (message: string): void => {
        controlled.prompts.push(message)
        params.onTurn?.(controlled, message, controlled.prompts.length)
      }

      if (options.initialPrompt.length > 0) {
        dispatchTurn(options.initialPrompt)
      }

      const handle: AgentSessionHandle = {
        get pid() {
          return controlled.stopped ? undefined : 12345
        },
        get sessionId() {
          return controlled.sessionId
        },
        async sendTurn(message: string): Promise<void> {
          if (controlled.stopped) {
            throw new Error(`Controlled session for ${options.agentId} is stopped`)
          }
          await params.onBeforeSendTurn?.(controlled, message)
          dispatchTurn(message)
        },
        ...(params.supportLiveSteer === true
          ? {
              async steer(message: string): Promise<boolean> {
                if (controlled.stopped) {
                  return false
                }
                controlled.steeredMessages.push(message)
                return true
              },
            }
          : {}),
        ...(params.supportInterrupt !== false
          ? {
              async interrupt(): Promise<void> {
                controlled.interruptCount += 1
                await params.onInterrupt?.(controlled)
              },
            }
          : {}),
        events() {
          return queue
        },
        async stop(): Promise<void> {
          controlled.stopCount += 1
          if (!controlled.stopped) {
            controlled.stopped = true
            queue.push({ type: 'exit', exitCode: 0 })
            queue.close()
          }
        },
      }
      return handle
    },
  }

  return {
    driver,
    sessionsByAgent,
    latestSession: (agentId) => {
      const list = sessionsByAgent.get(agentId)
      return list?.[list.length - 1]
    },
  }
}

function parseRpcToolPayload(rpc: unknown): unknown {
  const envelope = z
    .object({
      result: z.object({
        content: z.array(z.object({ text: z.string() })).min(1),
      }),
    })
    .parse(rpc)
  return JSON.parse(envelope.result.content[0]?.text ?? '{}')
}

async function callMcpTool(
  mcpBaseUrl: string,
  agentId: string,
  runId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const endpoint = `${mcpBaseUrl}/mcp?agentId=${encodeURIComponent(agentId)}&runId=${encodeURIComponent(runId)}`
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  })
  if (!res.ok) {
    throw new Error(`MCP HTTP ${String(res.status)}: ${await res.text()}`)
  }
  return res.json()
}

afterEach(() => {
  while (openStores.length > 0) {
    const store = openStores.pop()
    if (store?.isOpen) {
      store.close()
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('orchestrator/conversation unit helpers', () => {
  it('parses explicit targets, @aN / @global mentions, defaults to a0, and preserves non-target @text', () => {
    const store = SprawlStore.open(':memory:')
    openStores.push(store)
    const { run, channels } = store.createRun({
      id: 'run-parse',
      prompt: 'test',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 4,
    })
    store.createAgent({
      id: 'a0',
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'lead',
      angle: 'lead',
      profileName: 'lead',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/a0',
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'child 1',
      angle: 'angle 1',
      profileName: 'worker',
      harness: 'codex',
      status: 'running',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })

    expect(
      parseHumanMessageTarget({ store, runId: run.id, message: 'Summarize progress' }),
    ).toEqual({
      scope: 'agent',
      targetAgentId: 'a0',
      body: 'Summarize progress',
    })

    expect(
      parseHumanMessageTarget({ store, runId: run.id, message: '@a1 check edge cases' }),
    ).toEqual({
      scope: 'agent',
      targetAgentId: 'a1',
      body: 'check edge cases',
    })

    expect(
      parseHumanMessageTarget({
        store,
        runId: run.id,
        message: 'Focus on tests',
        explicitTarget: '@a1',
      }),
    ).toEqual({
      scope: 'agent',
      targetAgentId: 'a1',
      body: 'Focus on tests',
    })

    expect(
      parseHumanMessageTarget({ store, runId: run.id, message: '@global pause risky edits' }),
    ).toEqual({
      scope: 'global',
      targetAgentId: null,
      body: 'pause risky edits',
    })

    // Package names like @types/node must not be misparsed as agent mentions.
    expect(
      parseHumanMessageTarget({ store, runId: run.id, message: '@types/node needs upgrading' }),
    ).toEqual({
      scope: 'agent',
      targetAgentId: 'a0',
      body: '@types/node needs upgrading',
    })

    expect(() => parseHumanMessageTarget({ store, runId: run.id, message: '@a99 hello' })).toThrow(
      /not found/,
    )
    expect(() => parseHumanMessageTarget({ store, runId: run.id, message: '   ' })).toThrow(
      /non-empty/,
    )

    expect(listActiveChildSpecialists(store, run.id).map((a) => a.id)).toEqual(['a1'])
  })

  it('formats lead prompt with concise active-children manifest and teaches conversational vs propose_solution in system prompt', () => {
    const plain = formatHumanMessageForLeadPrompt({
      message: 'What did you find?',
      activeChildren: [],
    })
    expect(plain).toBe('What did you find?')

    const withChildren = formatHumanMessageForLeadPrompt({
      message: 'Pivot to SQLite',
      activeChildren: [
        {
          id: 'a1',
          status: 'running',
          depth: 1,
          profileName: 'claude',
          hypothesis: 'Investigate Redis caching',
        },
      ],
      wasInterrupted: true,
    })
    expect(withChildren).toContain('Pivot to SQLite')
    expect(withChildren).toContain('interrupted by the user')
    expect(withChildren).toContain('`a1` (running, depth 1, profile: claude)')
    expect(withChildren).toContain('prune_branch')

    const store = SprawlStore.open(':memory:')
    openStores.push(store)
    const { run, channels } = store.createRun({
      id: 'run-prompts',
      prompt: 'Analyze system',
      mode: 'repo',
      rootPath: '/tmp/repo',
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 4,
    })
    const lead = store.createAgent({
      id: LEAD_COORDINATOR_AGENT_ID,
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'lead',
      angle: 'lead',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/repo/a0',
      scopedChannelId: channels.rootScoped.id,
    })
    const sysPrompt = buildWorkerSystemPrompt({
      run,
      agent: lead,
      parent: null,
      sharedDir: '/tmp/shared',
    })
    expect(sysPrompt).toContain('Conversational Replies vs. `propose_solution`')
    expect(sysPrompt).toContain('Mid-Run Steering, Interrupts & Goal Pivots')
  })

  it('suppresses watchdog idle/turn/clean-exit stalls for a0 while awaiting human input but preserves child stall checks', () => {
    let now = 1_000
    const store = SprawlStore.open(':memory:')
    openStores.push(store)
    const { run, channels } = store.createRun({
      id: 'run-wd-continuous',
      prompt: 'Chat with user',
      mode: 'non-repo',
      rootPath: '/tmp/chat',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 3,
    })
    store.createAgent({
      id: 'a0',
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'lead',
      angle: 'lead',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a0',
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'child',
      angle: 'child',
      profileName: 'codex',
      harness: 'codex',
      status: 'running',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })

    const watchdog = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      continuousMode: true,
      config: { defaultTurnBudget: 2, leadFramingTurnBudget: 1, defaultIdleMs: 1_000 },
    })
    watchdog.registerAgent('a0')
    watchdog.registerAgent('a1')
    watchdog.setAwaitingHuman('a0', true)

    // Multiple conversational turns on a0 do not trip turn_budget_exceeded.
    for (let i = 0; i < 5; i += 1) {
      expect(watchdog.recordTurnCompleted('a0')).toBeNull()
    }
    expect(watchdog.consumeLeadFramingNudge('a0')).toBeNull()
    expect(watchdog.evaluateCleanExit('a0')).toBeNull()

    // Advance clock well past defaultIdleMs: a0 must NOT stall, while silent child a1 DOES stall.
    now += 60_000
    const sweep = watchdog.sweep()
    expect(sweep.stalls.some((s) => s.agent.id === 'a0')).toBe(false)
    expect(
      sweep.stalls.some((s) => s.agent.id === 'a1' && s.reason === 'time_budget_exceeded'),
    ).toBe(true)
  })
})

describe('orchestrator continuous conversation lifecycle integration', () => {
  it('supports native mid-turn steer (human_message_steered) vs next-turn queue fallback (human_message_queued) and @aN targeting', async () => {
    const rootDir = makeTempDir('sprawl-conv-steer-')
    const detection = await detectWorkspace(rootDir)
    const runId = 'run-conv-steer'
    const wm = createWorkspaceManager({ runId, detection })
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const piControlled = createControlledDriver({ kind: 'pi', supportLiveSteer: true })
    const shellControlled = createControlledDriver({ kind: 'shell', supportLiveSteer: false })
    const config = makeConfig({
      pool: {
        profiles: [
          { name: 'lead-pi', harness: 'pi', command: 'pi' },
          { name: 'child-shell', harness: 'shell', command: 'echo' },
        ],
        allProfiles: {
          'lead-pi': { name: 'lead-pi', harness: 'pi', command: 'pi' },
          'child-shell': { name: 'child-shell', harness: 'shell', command: 'echo' },
        },
        source: 'config',
      },
    })

    const events: OrchestratorEvent[] = []
    const orchestrator = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessProfile['harness'], CliDriver>([
        ['pi', piControlled.driver],
        ['shell', shellControlled.driver],
      ]),
      config,
      prompt: 'Help me design an API',
      runId,
      continuous: true,
      onEvent: (event) => events.push(event),
    })

    const runPromise = orchestrator.start()

    try {
      await waitForCondition(
        () => piControlled.latestSession('a0') !== undefined,
        5_000,
        'a0 start',
      )
      const leadSession = piControlled.latestSession('a0')!

      // 1. Mid-turn native live steer on pi driver.
      const steeredResult = await orchestrator.sendHumanMessage('Prefer REST over GraphQL')
      expect(steeredResult.delivery).toBe('steered')
      expect(steeredResult.targetAgentId).toBe('a0')
      expect(leadSession.steeredMessages).toEqual(['Prefer REST over GraphQL'])
      expect(events.some((e) => e.type === 'human_message_steered' && e.agentId === 'a0')).toBe(
        true,
      )

      // 2. Spawn child a1 (uses shell driver without live steer), verify @a1 queues mid-turn.
      const mcpUrl = orchestrator.getMcpBaseUrl()!
      await callMcpTool(mcpUrl, 'a0', runId, 'spawn_children', {
        children: [{ hypothesis: 'Draft OpenAPI schema', angle: 'Schema-first validation' }],
      })
      await waitForCondition(
        () => shellControlled.latestSession('a1') !== undefined,
        5_000,
        'a1 start',
      )
      const childSession = shellControlled.latestSession('a1')!

      const queuedResult = await orchestrator.sendHumanMessage('@a1 include pagination headers')
      expect(queuedResult.delivery).toBe('queued')
      expect(queuedResult.targetAgentId).toBe('a1')
      expect(events.some((e) => e.type === 'human_message_queued' && e.agentId === 'a1')).toBe(true)

      // Completing a1's active turn immediately delivers the queued human message on the next turn.
      childSession.finishTurn('Initial draft done')
      await waitForCondition(() => childSession.prompts.length >= 2, 5_000, 'a1 queued delivery')
      expect(childSession.prompts[1]).toContain('include pagination headers')
    } finally {
      await orchestrator.pause('test done')
      await runPromise
    }
  })

  it('interruptLead() aborts a0 mid-turn without killing active children and injects active-children manifest on redirect', async () => {
    const rootDir = makeTempDir('sprawl-conv-interrupt-')
    const detection = await detectWorkspace(rootDir)
    const runId = 'run-conv-interrupt'
    const wm = createWorkspaceManager({ runId, detection })
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const shellControlled = createControlledDriver({ kind: 'shell', supportLiveSteer: false })
    const piControlled = createControlledDriver({ kind: 'pi', supportLiveSteer: true })

    const events: OrchestratorEvent[] = []
    const orchestrator = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessProfile['harness'], CliDriver>([
        ['shell', shellControlled.driver],
        ['pi', piControlled.driver],
      ]),
      config: makeConfig(),
      prompt: 'Investigate caching options',
      runId,
      continuous: true,
      onEvent: (event) => events.push(event),
    })

    const runPromise = orchestrator.start()

    try {
      await waitForCondition(
        () => shellControlled.latestSession('a0') !== undefined,
        5_000,
        'a0 start',
      )
      const leadSession = shellControlled.latestSession('a0')!

      // Spawn child a1 while a0 is still running.
      const mcpUrl = orchestrator.getMcpBaseUrl()!
      await callMcpTool(mcpUrl, 'a0', runId, 'spawn_children', {
        children: [{ hypothesis: 'Benchmark Redis cluster', angle: 'Latency tail profiling' }],
      })
      await waitForCondition(
        () => piControlled.latestSession('a1') !== undefined,
        5_000,
        'a1 start',
      )
      const childSession = piControlled.latestSession('a1')!

      // Hard-interrupt a0 mid-turn: a0 aborts cleanly, a1 keeps running untouched!
      const interruptRes = await orchestrator.interruptLead('User hit Esc')
      expect(interruptRes.interrupted).toBe(true)
      expect(interruptRes.agentId).toBe('a0')
      expect(interruptRes.activeChildIds).toEqual(['a1'])
      expect(leadSession.interruptCount).toBe(1)
      expect(leadSession.stopped).toBe(false)
      expect(childSession.stopped).toBe(false)
      expect(store.getAgent('a1')?.status).toBe('running')
      expect(store.getAgent('a0')?.status).toBe('sleeping')
      expect(orchestrator.isLeadWaitingHuman()).toBe(true)
      expect(
        events.some(
          (e) =>
            e.type === 'agent_interrupted' && e.agentId === 'a0' && e.activeChildIds.includes('a1'),
        ),
      ).toBe(true)

      const rootChannel = store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.rootScoped)!
      const rootMessages = store.listChannelMessages(runId, rootChannel.id)
      expect(
        rootMessages.some(
          (m) => m.metadata?.['kind'] === 'agent_interrupted' && m.body.includes('Interrupted'),
        ),
      ).toBe(true)

      // Redirect a0 while a1 is still running: prompt must include concise active-children manifest.
      const redirectRes = await orchestrator.sendHumanMessage('Pivot to in-memory LRU instead')
      expect(redirectRes.delivery).toBe('woke')
      expect(redirectRes.activeChildIds).toEqual(['a1'])

      await waitForCondition(() => leadSession.prompts.length >= 2, 5_000, 'a0 redirect turn')
      expect(leadSession.prompts[1]).toContain('Pivot to in-memory LRU instead')
      expect(leadSession.prompts[1]).toContain('Currently Active Child Specialists (1)')
      expect(leadSession.prompts[1]).toContain('`a1`')
      expect(leadSession.prompts[1]).toContain('Benchmark Redis cluster')
    } finally {
      await orchestrator.pause('test done')
      await runPromise
    }
  })

  it('stopAllActive() cancels a0 and all active children cleanly while keeping the interactive session open for a fresh goal', async () => {
    const rootDir = makeTempDir('sprawl-conv-stopall-')
    const detection = await detectWorkspace(rootDir)
    const runId = 'run-conv-stopall'
    const wm = createWorkspaceManager({ runId, detection })
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const shellControlled = createControlledDriver({ kind: 'shell', supportLiveSteer: false })
    const piControlled = createControlledDriver({ kind: 'pi', supportLiveSteer: true })

    const events: OrchestratorEvent[] = []
    const orchestrator = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessProfile['harness'], CliDriver>([
        ['shell', shellControlled.driver],
        ['pi', piControlled.driver],
      ]),
      config: makeConfig(),
      prompt: 'Explore option A',
      runId,
      continuous: true,
      onEvent: (event) => events.push(event),
    })

    const runPromise = orchestrator.start()

    try {
      await waitForCondition(
        () => shellControlled.latestSession('a0') !== undefined,
        5_000,
        'a0 start',
      )
      const leadSession = shellControlled.latestSession('a0')!

      const mcpUrl = orchestrator.getMcpBaseUrl()!
      await callMcpTool(mcpUrl, 'a0', runId, 'spawn_children', {
        children: [
          { hypothesis: 'Branch alpha hypothesis', angle: 'Alpha angle' },
          { hypothesis: 'Branch beta hypothesis', angle: 'Beta angle' },
        ],
      })
      await waitForCondition(
        () =>
          (shellControlled.latestSession('a1') ?? piControlled.latestSession('a1')) !== undefined &&
          (shellControlled.latestSession('a2') ?? piControlled.latestSession('a2')) !== undefined,
        5_000,
        'a1 and a2 start',
      )

      const stopRes = await orchestrator.stopAllActive('Esc x2 hard stop')
      expect(stopRes.leadAgentId).toBe('a0')
      expect(stopRes.stoppedChildIds.toSorted()).toEqual(['a1', 'a2'])
      expect(leadSession.interruptCount).toBe(1)
      expect(leadSession.stopped).toBe(false)
      expect(store.getAgent('a1')?.status).toBe('cancelled')
      expect(store.getAgent('a2')?.status).toBe('cancelled')
      expect(store.getAgent('a0')?.status).toBe('sleeping')
      expect(orchestrator.isLeadWaitingHuman()).toBe(true)
      expect(events.some((e) => e.type === 'active_stopped')).toBe(true)
      expect(events.some((e) => e.type === 'run_finished')).toBe(false)

      // Session stays open: send a completely fresh goal to a0 in the SAME live session!
      const freshRes = await orchestrator.sendHumanMessage('Start fresh on option B')
      expect(freshRes.delivery).toBe('woke')
      expect(freshRes.activeChildIds).toEqual([])
      await waitForCondition(() => leadSession.prompts.length >= 2, 5_000, 'a0 fresh goal turn')
      expect(leadSession.prompts[1]).toContain('Start fresh on option B')
      expect(leadSession.prompts[1]).not.toContain('Currently Active Child Specialists')
    } finally {
      await orchestrator.pause('test done')
      await runPromise
    }
  })

  it('persists continuous a0 conversational replies in #root without tripping watchdog idle stalls and supports multiple propose_solution deliverable checkpoints', async () => {
    const repoDir = makeGitRepo('sprawl-conv-deliverables-')
    const detection = await detectWorkspace(repoDir, { workspaceMode: 'worktree' })
    const runId = 'run-conv-deliverables'
    const wm = createWorkspaceManager({ runId, detection })
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    let fakeNowMs = 1_700_000_000_000
    const shellControlled = createControlledDriver({ kind: 'shell', supportLiveSteer: false })
    const events: OrchestratorEvent[] = []

    const orchestrator = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessProfile['harness'], CliDriver>([['shell', shellControlled.driver]]),
      config: makeConfig({ maxDepth: 1, maxAgents: 4 }),
      prompt: 'Build greeting utility',
      runId,
      continuous: true,
      nowMs: () => fakeNowMs,
      watchdog: {
        intervalMs: 25,
        defaultIdleMs: 50,
        defaultTurnBudget: 2,
        leadFramingTurnBudget: 1,
      },
      onEvent: (event) => events.push(event),
    })

    const runPromise = orchestrator.start()

    try {
      await waitForCondition(
        () => shellControlled.latestSession('a0') !== undefined,
        2_000,
        'a0 start',
      )
      const leadSession = shellControlled.latestSession('a0')!

      // Turn 1: a0 asks a clarifying question (conversational reply without propose_solution).
      leadSession.finishTurn('Should the greeting support custom names?')
      await waitForCondition(
        () => events.some((e) => e.type === 'lead_waiting_human'),
        2_000,
        'a0 waiting_human after Q&A turn 1',
      )

      const rootChannel = store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.rootScoped)!
      const afterTurn1Msgs = store.listChannelMessages(runId, rootChannel.id)
      expect(
        afterTurn1Msgs.some(
          (m) =>
            m.senderAgentId === 'a0' &&
            m.metadata?.['kind'] === 'lead_reply' &&
            m.body === 'Should the greeting support custom names?',
        ),
      ).toBe(true)

      // Advance clock WAY past defaultIdleMs (50ms) and let multiple watchdog sweeps run.
      fakeNowMs += 300_000
      await new Promise((resolve) => setTimeout(resolve, 90))
      expect(events.some((e) => e.type === 'watchdog_stall_detected')).toBe(false)
      expect(events.some((e) => e.type === 'run_finished')).toBe(false)
      expect(orchestrator.isLeadWaitingHuman()).toBe(true)

      // Turn 2: User answers; a0 edits file v1 and calls propose_solution -> Deliverable checkpoint 1.
      await orchestrator.sendHumanMessage('Yes, support custom names and ship v1')
      await waitForCondition(() => leadSession.prompts.length >= 2, 2_000, 'a0 turn 2')

      writeFileSync(join(leadSession.options.workspacePath, 'greet.txt'), 'hello v1\n', 'utf8')
      const mcpUrl = orchestrator.getMcpBaseUrl()!
      await callMcpTool(mcpUrl, 'a0', runId, 'propose_solution', {
        summary: 'Delivered greeting v1 with custom names',
      })
      leadSession.finishTurn('Shipped v1')

      await waitForCondition(
        () => events.some((e) => e.type === 'deliverable_ready' && e.checkpointNumber === 1),
        5_000,
        'deliverable checkpoint 1',
      )

      const cp1Event = events.find(
        (e) => e.type === 'deliverable_ready' && e.checkpointNumber === 1,
      )
      expect(cp1Event?.type).toBe('deliverable_ready')
      if (cp1Event?.type === 'deliverable_ready') {
        expect(cp1Event.promotion?.mode).toBe('repo')
        if (cp1Event.promotion?.mode === 'repo') {
          expect(cp1Event.promotion.branchName).toBe(`sprawl/${runId}`)
          expect(readFileSync(cp1Event.promotion.patchPath, 'utf8')).toContain('hello v1')
        }
        expect(readFileSync(cp1Event.reportPath, 'utf8')).toContain('Delivered greeting v1')
      }
      const winnerAfterCp1 = store.getRun(runId)?.winnerProposalId
      expect(winnerAfterCp1).toBeTruthy()
      // Session MUST remain open after checkpoint 1!
      expect(events.some((e) => e.type === 'run_finished')).toBe(false)
      expect(leadSession.stopped).toBe(false)

      // Turn 3: User iterates in the SAME chat; a0 updates file to v2 and calls propose_solution again -> Deliverable checkpoint 2.
      await orchestrator.sendHumanMessage('Now update greeting to v2')
      await waitForCondition(() => leadSession.prompts.length >= 3, 2_000, 'a0 turn 3')

      writeFileSync(join(leadSession.options.workspacePath, 'greet.txt'), 'hello v2\n', 'utf8')
      await callMcpTool(mcpUrl, 'a0', runId, 'propose_solution', {
        summary: 'Updated greeting to v2',
      })
      leadSession.finishTurn('Shipped v2')

      await waitForCondition(
        () => events.some((e) => e.type === 'deliverable_ready' && e.checkpointNumber === 2),
        2_000,
        'deliverable checkpoint 2',
      )

      const cp2Event = events.find(
        (e) => e.type === 'deliverable_ready' && e.checkpointNumber === 2,
      )
      expect(cp2Event?.type).toBe('deliverable_ready')
      if (cp2Event?.type === 'deliverable_ready') {
        expect(cp2Event.promotion?.mode).toBe('repo')
        if (cp2Event.promotion?.mode === 'repo') {
          expect(cp2Event.promotion.branchName).toBe(`sprawl/${runId}`)
          expect(readFileSync(cp2Event.promotion.patchPath, 'utf8')).toContain('hello v2')
        }
        expect(readFileSync(cp2Event.reportPath, 'utf8')).toContain('Updated greeting to v2')
      }

      // Winner proposal ID updated to checkpoint 2 and git branch reflects v2!
      const winnerAfterCp2 = store.getRun(runId)?.winnerProposalId
      expect(winnerAfterCp2).toBeTruthy()
      expect(winnerAfterCp2).not.toBe(winnerAfterCp1)
      const branchFileContent = execFileSync('git', ['show', `sprawl/${runId}:greet.txt`], {
        cwd: repoDir,
        encoding: 'utf8',
      })
      expect(branchFileContent).toBe('hello v2\n')

      // Only one session handle was ever started for a0 across all 3 turns!
      expect(shellControlled.sessionsByAgent.get('a0')).toHaveLength(1)
    } finally {
      await orchestrator.pause('user exited continuous chat')
      await runPromise
    }
  }, 15_000)

  it('preserves one-shot completion parity when config.headless is true even if continuous is set', async () => {
    const rootDir = makeTempDir('sprawl-conv-headless-')
    const detection = await detectWorkspace(rootDir)
    const runId = 'run-conv-headless'
    const wm = createWorkspaceManager({ runId, detection })
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const shellControlled = createControlledDriver({ kind: 'shell' })
    const events: OrchestratorEvent[] = []
    const orchestrator = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessProfile['harness'], CliDriver>([['shell', shellControlled.driver]]),
      config: makeConfig({ headless: true, maxDepth: 1, maxAgents: 2 }),
      prompt: 'One-shot headless task',
      runId,
      continuous: true,
      onEvent: (event) => events.push(event),
    })

    const runPromise = orchestrator.start()
    await waitForCondition(
      () => shellControlled.latestSession('a0') !== undefined,
      5_000,
      'headless a0 start',
    )

    const mcpUrl = orchestrator.getMcpBaseUrl()!
    await callMcpTool(mcpUrl, 'a0', runId, 'propose_solution', {
      summary: 'Headless one-shot answer',
    })
    shellControlled.latestSession('a0')!.finishTurn('Done')

    const result = await runPromise
    expect(result.outcome).toBe('accepted')
    expect(result.winnerProposal?.summary).toBe('Headless one-shot answer')
    expect(events.some((e) => e.type === 'deliverable_ready')).toBe(false)
    expect(events.some((e) => e.type === 'run_finished')).toBe(true)

    // Sending a human message after run completion fails cleanly with INVALID_STATE.
    await expect(orchestrator.sendHumanMessage('Too late')).rejects.toThrow(/no longer active/)
  })

  it('supports sendHumanMessage({ interrupt: true }), @global broadcast, dedupes identical #root lead replies, and falls back to clean stop+resume when driver omits interrupt()', async () => {
    const rootDir = makeTempDir('sprawl-conv-edge-')
    const detection = await detectWorkspace(rootDir)
    const runId = 'run-conv-edge'
    const wm = createWorkspaceManager({ runId, detection })
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    // Driver WITHOUT handle.interrupt() to verify stop + resumeSessionId fallback.
    const noInterruptDriver = createControlledDriver({
      kind: 'shell',
      supportLiveSteer: false,
      supportInterrupt: false,
    })
    const events: OrchestratorEvent[] = []
    const orchestrator = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessProfile['harness'], CliDriver>([['shell', noInterruptDriver.driver]]),
      config: makeConfig({ maxDepth: 1, maxAgents: 2 }),
      prompt: 'Edge case checks',
      runId,
      continuous: true,
      onEvent: (event) => events.push(event),
    })

    const runPromise = orchestrator.start()

    try {
      await waitForCondition(
        () => noInterruptDriver.latestSession('a0') !== undefined,
        5_000,
        'a0 session 1',
      )
      const session1 = noInterruptDriver.latestSession('a0')!
      const originalSessionId = session1.sessionId

      // sendHumanMessage with interrupt: true aborts via stop+preserve sessionId and wakes in a resumed session.
      const redirected = await orchestrator.sendHumanMessage('Switch focus immediately', {
        interrupt: true,
      })
      expect(redirected.delivery).toBe('woke')
      expect(session1.stopped).toBe(true)

      await waitForCondition(
        () => (noInterruptDriver.sessionsByAgent.get('a0')?.length ?? 0) >= 2,
        5_000,
        'a0 resumed session 2',
      )
      const session2 = noInterruptDriver.latestSession('a0')!
      expect(session2.options.resumeSessionId).toBe(originalSessionId)
      expect(session2.prompts[0]).toContain('Switch focus immediately')

      // If a0 already posted identical text to #root via MCP post_message, turn_complete does not duplicate it.
      const mcpUrl = orchestrator.getMcpBaseUrl()!
      await callMcpTool(mcpUrl, 'a0', runId, 'post_message', {
        channel: 'scoped',
        body: 'Already posted reply',
      })
      session2.finishTurn('Already posted reply')
      await waitForCondition(
        () => orchestrator.isLeadWaitingHuman(),
        5_000,
        'a0 waiting after deduped reply',
      )

      const rootChannel = store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.rootScoped)!
      const matchingMsgs = store
        .listChannelMessages(runId, rootChannel.id)
        .filter((m) => m.body.trim() === 'Already posted reply')
      expect(matchingMsgs).toHaveLength(1)

      // @global broadcast works seamlessly and wakes waiting a0.
      const globalRes = await orchestrator.sendHumanMessage('@global broadcast update')
      expect(globalRes.scope).toBe('global')
      expect(globalRes.targetAgentId).toBeNull()
      await waitForCondition(() => session2.prompts.length >= 2, 5_000, 'a0 global wake')
    } finally {
      await orchestrator.pause('edge test done')
      await runPromise
    }
  })

  it('preserves warm session when interruptAgent races with turn_complete and re-interrupts superseded wakeWarmSession sendTurn', async () => {
    const rootDir = makeTempDir('sprawl-conv-interrupt-race-')
    const detection = await detectWorkspace(rootDir)
    const runId = 'run-conv-interrupt-race'
    const wm = createWorkspaceManager({ runId, detection })
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const sendTurnGate: { release: (() => void) | null } = { release: null }
    let blockNextSendTurn = false
    let blockedSendEntered = false

    const controlled = createControlledDriver({
      kind: 'shell',
      supportLiveSteer: false,
      supportInterrupt: true,
      onBeforeSendTurn: async () => {
        if (blockNextSendTurn) {
          blockNextSendTurn = false
          blockedSendEntered = true
          await new Promise<void>((resolve) => {
            sendTurnGate.release = resolve
          })
        }
      },
    })

    const orchestrator = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessProfile['harness'], CliDriver>([['shell', controlled.driver]]),
      config: makeConfig({ maxDepth: 1, maxAgents: 2 }),
      prompt: 'Race resilience test',
      runId,
      continuous: true,
    })

    const runPromise = orchestrator.start()

    try {
      await waitForCondition(() => controlled.latestSession('a0') !== undefined, 5_000, 'a0 start')
      const a0Session = controlled.latestSession('a0')!

      // Race 1: interruptLead() racing right as turn_complete is being processed must NOT tear down the warm session.
      a0Session.finishTurn('in-flight reply interrupted mid-reconcile')
      await orchestrator.interruptLead('race with turn_complete')
      expect(a0Session.stopCount).toBe(0)
      expect(a0Session.stopped).toBe(false)
      expect(orchestrator.getSnapshot().activeSlots).toBe(0)

      // Race 2: interruptLead() racing while wakeWarmSession() is awaiting handle.sendTurn().
      blockNextSendTurn = true
      await orchestrator.sendHumanMessage('stale wake message')
      await waitForCondition(() => blockedSendEntered, 5_000, 'blocked sendTurn entered')

      const interruptsBefore = a0Session.interruptCount
      await orchestrator.interruptLead('race with wakeWarmSession sendTurn')
      expect(a0Session.interruptCount).toBe(interruptsBefore + 1)
      expect(orchestrator.getSnapshot().activeSlots).toBe(0)

      // Now let the superseded sendTurn resolve: runner must re-interrupt the stale prompt and preserve the warm session.
      sendTurnGate.release?.()
      await waitForCondition(
        () => a0Session.interruptCount >= interruptsBefore + 2,
        5_000,
        'superseded sendTurn re-interrupted',
      )
      expect(a0Session.stopCount).toBe(0)
      expect(a0Session.stopped).toBe(false)
      expect(orchestrator.getSnapshot().activeSlots).toBe(0)
      expect(store.getAgent('a0')?.status).toBe('sleeping')

      // Subsequent human message wakes cleanly on the SAME surviving warm session.
      await orchestrator.sendHumanMessage('clean post-race prompt')
      await waitForCondition(
        () => a0Session.prompts.some((p) => p.includes('clean post-race prompt')),
        5_000,
        'clean post-race prompt delivered on warm session',
      )
      expect(controlled.sessionsByAgent.get('a0')).toHaveLength(1)
    } finally {
      sendTurnGate.release?.()
      await orchestrator.pause('race test done')
      await runPromise
    }
  })

  it('preserves leadWaitingHumanReason across watchdog ticks and clears waiting_human on child-triggered wakes', async () => {
    const rootDir = makeTempDir('sprawl-conv-wait-reason-')
    const detection = await detectWorkspace(rootDir)
    const runId = 'run-conv-wait-reason'
    const wm = createWorkspaceManager({ runId, detection })
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    let fakeNow = 1_000_000
    const shellControlled = createControlledDriver({ kind: 'shell', supportInterrupt: true })
    const piControlled = createControlledDriver({ kind: 'pi', supportInterrupt: true })
    const events: OrchestratorEvent[] = []

    const orchestrator = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessProfile['harness'], CliDriver>([
        ['shell', shellControlled.driver],
        ['pi', piControlled.driver],
      ]),
      config: makeConfig({ maxDepth: 2, maxAgents: 4, maxConcurrent: 3 }),
      prompt: 'Preserve waiting reason test',
      runId,
      continuous: true,
      nowMs: () => fakeNow,
      watchdog: { intervalMs: 20, defaultIdleMs: 5_000, defaultTurnBudget: 10 },
      onEvent: (event) => events.push(event),
    })

    const runPromise = orchestrator.start()

    try {
      await waitForCondition(
        () => shellControlled.latestSession('a0') !== undefined,
        5_000,
        'a0 started',
      )
      const mcpUrl = orchestrator.getMcpBaseUrl()!

      // Interrupt a0 with no children: leadWaitingHumanReason becomes 'interrupted'.
      await orchestrator.interruptLead('user hit esc')
      const interruptedEventsBefore = events.filter((e) => e.type === 'lead_waiting_human')
      expect(interruptedEventsBefore).toHaveLength(1)
      expect(interruptedEventsBefore[0]).toMatchObject({ reason: 'interrupted' })

      // Wait across multiple watchdog/quiescence ticks: reason must NOT be overwritten with 'conversational_reply'.
      await new Promise((resolve) => setTimeout(resolve, 90))
      const waitingEventsAfterTicks = events.filter((e) => e.type === 'lead_waiting_human')
      expect(waitingEventsAfterTicks).toHaveLength(1)

      // Redirecting now must still observe wasLeadRecentlyInterrupted() === true!
      await orchestrator.sendHumanMessage('Redirect after idle ticks')
      const a0Session = shellControlled.latestSession('a0')!
      await waitForCondition(
        () => a0Session.prompts.some((p) => p.includes('Redirect after idle ticks')),
        5_000,
        'a0 redirect delivered',
      )
      expect(a0Session.prompts[a0Session.prompts.length - 1]).toContain(
        'Your previous turn was interrupted by the user',
      )

      // Spawn a child, interrupt a0 (leaving a0 waiting_human while child runs), then let child complete to wake a0.
      await callMcpTool(mcpUrl, 'a0', runId, 'spawn_children', {
        children: [{ hypothesis: 'Worker track', angle: 'analysis', profile: 'worker-pi' }],
      })
      await waitForCondition(
        () => piControlled.latestSession('a1') !== undefined,
        5_000,
        'child a1 started',
      )
      await orchestrator.interruptLead('pause lead while child finishes')
      expect(orchestrator.isLeadWaitingHuman()).toBe(true)

      // Child finishes and wakes a0 via all_children_completed: waiting_human MUST clear immediately!
      await callMcpTool(mcpUrl, 'a1', runId, 'complete_branch', {
        summary: 'Child analysis complete',
      })
      piControlled.latestSession('a1')!.finishTurn('done')

      await waitForCondition(
        () => store.getAgent('a0')?.status === 'running',
        5_000,
        'a0 woken by child completion',
      )
      expect(orchestrator.isLeadWaitingHuman()).toBe(false)

      // Now advance fake clock well past defaultIdleMs while a0 is silently running: watchdog MUST detect mid-turn hang!
      fakeNow += 60_000
      await waitForCondition(
        () =>
          events.some(
            (e) =>
              e.type === 'watchdog_stall_detected' &&
              e.agentId === 'a0' &&
              e.reason === 'time_budget_exceeded',
          ),
        5_000,
        'watchdog detects mid-turn hang on child-woken a0',
      )
    } finally {
      await orchestrator.pause('wait reason test done')
      await runPromise
    }
  })

  it('reclaims all maxConcurrent slots on stopAllActive() so a0 can immediately pivot and spawn fresh children', async () => {
    const rootDir = makeTempDir('sprawl-conv-slot-reclaim-')
    const detection = await detectWorkspace(rootDir)
    const runId = 'run-conv-slot-reclaim'
    const wm = createWorkspaceManager({ runId, detection })
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const shellControlled = createControlledDriver({ kind: 'shell', supportInterrupt: true })
    const piControlled = createControlledDriver({ kind: 'pi', supportInterrupt: true })

    const orchestrator = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessProfile['harness'], CliDriver>([
        ['shell', shellControlled.driver],
        ['pi', piControlled.driver],
      ]),
      config: makeConfig({ maxDepth: 2, maxAgents: 6, maxConcurrent: 2 }),
      prompt: 'Slot reclamation test',
      runId,
      continuous: true,
    })

    const runPromise = orchestrator.start()

    try {
      await waitForCondition(
        () => shellControlled.latestSession('a0') !== undefined,
        5_000,
        'a0 started',
      )
      const mcpUrl = orchestrator.getMcpBaseUrl()!

      // Spawn 2 children under tight maxConcurrent: 2 (a0 + a1 occupy both slots; a2 waits queued).
      await callMcpTool(mcpUrl, 'a0', runId, 'spawn_children', {
        children: [
          { hypothesis: 'Slot 1 worker', angle: 'a', profile: 'worker-pi' },
          { hypothesis: 'Queued worker', angle: 'b', profile: 'worker-pi' },
        ],
      })
      await waitForCondition(
        () => piControlled.latestSession('a1') !== undefined,
        5_000,
        'a1 running',
      )
      expect(orchestrator.getSnapshot().activeSlots).toBe(2)

      // stopAllActive must reclaim ALL slots cleanly.
      const stopped = await orchestrator.stopAllActive('hard reset')
      expect(stopped.stoppedChildIds.toSorted()).toEqual(['a1', 'a2'])
      expect(orchestrator.getSnapshot().activeSlots).toBe(0)
      expect(orchestrator.getSnapshot().queuedCount).toBe(0)

      // Fresh pivot wakes a0 and can immediately acquire slots for a new child.
      await orchestrator.sendHumanMessage('Pivot to fresh track')
      const a0Session = shellControlled.latestSession('a0')!
      await waitForCondition(
        () => a0Session.prompts.some((p) => p.includes('Pivot to fresh track')),
        5_000,
        'a0 pivot wake',
      )
      await callMcpTool(mcpUrl, 'a0', runId, 'spawn_children', {
        children: [{ hypothesis: 'Fresh worker', angle: 'fresh', profile: 'worker-pi' }],
      })
      await waitForCondition(
        () => piControlled.latestSession('a3') !== undefined,
        5_000,
        'fresh child a3 started with reclaimed slot',
      )
      expect(orchestrator.getSnapshot().activeSlots).toBe(2)
    } finally {
      await orchestrator.pause('slot reclaim test done')
      await runPromise
    }
  })

  it('surfaces continuous promotion errors without clobbering winner_proposal_id and supports repeated patch checkpoints', async () => {
    // Part A: Non-repo continuous promotion failure (ARTIFACT_NOT_FOUND) preserves prior winner and alerts user + a0.
    const nonRepoDir = makeTempDir('sprawl-conv-promo-err-')
    const nonRepoDetection = await detectWorkspace(nonRepoDir)
    const errRunId = 'run-conv-promo-err'
    const errWm = createWorkspaceManager({ runId: errRunId, detection: nonRepoDetection })
    const errStore = SprawlStore.open(':memory:')
    openStores.push(errStore)
    const errControlled = createControlledDriver({ kind: 'shell', supportInterrupt: true })
    const errEvents: OrchestratorEvent[] = []

    const errOrchestrator = createSwarmOrchestrator({
      store: errStore,
      workspaceManager: errWm,
      drivers: new Map<HarnessProfile['harness'], CliDriver>([['shell', errControlled.driver]]),
      config: makeConfig({ maxDepth: 1, maxAgents: 2 }),
      prompt: 'Export deliverables',
      runId: errRunId,
      continuous: true,
      outputDir: join(nonRepoDir, 'out'),
      onEvent: (event) => errEvents.push(event),
    })

    const errRunPromise = errOrchestrator.start()
    try {
      await waitForCondition(
        () => errControlled.latestSession('a0') !== undefined,
        5_000,
        'a0 started (non-repo)',
      )
      const a0Session = errControlled.latestSession('a0')!
      const mcpUrl = errOrchestrator.getMcpBaseUrl()!
      const a0Ws = errStore.getAgent('a0')!.workspacePath

      // Checkpoint 1 succeeds with a real artifact.
      writeFileSync(join(a0Ws, 'deliverable.txt'), 'valid v1\n', 'utf8')
      await callMcpTool(mcpUrl, 'a0', errRunId, 'propose_solution', {
        summary: 'Deliverable v1',
        artifacts: ['deliverable.txt'],
      })
      a0Session.finishTurn('Proposed v1')
      await waitForCondition(
        () => errEvents.some((e) => e.type === 'deliverable_ready' && e.checkpointNumber === 1),
        5_000,
        'checkpoint 1 ready',
      )
      const winner1Id = errStore.getRun(errRunId)?.winnerProposalId
      expect(winner1Id).toBeTruthy()

      // Checkpoint 2 references a missing artifact -> must fail visibly WITHOUT overwriting winner_proposal_id!
      await errOrchestrator.sendHumanMessage('Update deliverable')
      await waitForCondition(() => a0Session.prompts.length >= 2, 5_000, 'a0 turn 2')
      await callMcpTool(mcpUrl, 'a0', errRunId, 'propose_solution', {
        summary: 'Broken v2',
        artifacts: ['does-not-exist.txt'],
      })
      a0Session.finishTurn('Proposed v2')

      await waitForCondition(
        () => errEvents.some((e) => e.type === 'deliverable_failed'),
        5_000,
        'deliverable_failed event emitted',
      )

      const failedEvent = errEvents.find((e) => e.type === 'deliverable_failed')
      expect(failedEvent?.type).toBe('deliverable_failed')
      if (failedEvent?.type === 'deliverable_failed') {
        expect(failedEvent.errorCode).toBe('ARTIFACT_NOT_FOUND')
      }
      // Prior winner_proposal_id must remain untouched!
      expect(errStore.getRun(errRunId)?.winnerProposalId).toBe(winner1Id)

      // #root shows system failure notice AND a0 is woken with the promotion failure prompt.
      const rootChannel = errStore.getChannelByName(errRunId, DEFAULT_CHANNEL_NAMES.rootScoped)!
      const rootMsgs = errStore.listChannelMessages(errRunId, rootChannel.id)
      expect(rootMsgs.some((m) => m.metadata?.['kind'] === 'deliverable_failed')).toBe(true)
      await waitForCondition(
        () => a0Session.prompts.some((p) => p.includes('Deliverable Promotion Failed')),
        5_000,
        'a0 notified of promotion failure',
      )
    } finally {
      await errOrchestrator.pause('promo err test done')
      await errRunPromise
    }

    // Part B: Repo continuous mode with promotionStrategy: 'patch' cleanly updates across repeated checkpoints.
    const repoDir = makeGitRepo('sprawl-conv-patch-cp-')
    const repoDetection = await detectWorkspace(repoDir)
    const patchRunId = 'run-conv-patch-cp'
    const patchWm = createWorkspaceManager({ runId: patchRunId, detection: repoDetection })
    const patchStore = SprawlStore.open(':memory:')
    openStores.push(patchStore)
    const patchControlled = createControlledDriver({ kind: 'shell', supportInterrupt: true })
    const patchEvents: OrchestratorEvent[] = []

    const patchOrchestrator = createSwarmOrchestrator({
      store: patchStore,
      workspaceManager: patchWm,
      drivers: new Map<HarnessProfile['harness'], CliDriver>([['shell', patchControlled.driver]]),
      config: makeConfig({ maxDepth: 1, maxAgents: 2 }),
      prompt: 'Iterate with patch promotion',
      runId: patchRunId,
      continuous: true,
      promotionStrategy: 'patch',
      onEvent: (event) => patchEvents.push(event),
    })

    const patchRunPromise = patchOrchestrator.start()
    try {
      await waitForCondition(
        () => patchControlled.latestSession('a0') !== undefined,
        5_000,
        'a0 started (patch repo)',
      )
      const a0Session = patchControlled.latestSession('a0')!
      const mcpUrl = patchOrchestrator.getMcpBaseUrl()!
      const a0Ws = patchStore.getAgent('a0')!.workspacePath

      writeFileSync(join(a0Ws, 'README.md'), '# Test Repo\n\nPatch v1\n', 'utf8')
      await callMcpTool(mcpUrl, 'a0', patchRunId, 'propose_solution', { summary: 'Patch v1' })
      a0Session.finishTurn('Delivered patch v1')
      await waitForCondition(
        () => patchEvents.some((e) => e.type === 'deliverable_ready' && e.checkpointNumber === 1),
        5_000,
        'patch checkpoint 1 ready',
      )
      expect(readFileSync(join(repoDir, 'README.md'), 'utf8')).toContain('Patch v1')

      // Checkpoint 2 edits the same file and promotes cleanly with patch strategy.
      await patchOrchestrator.sendHumanMessage('Refine patch to v2')
      await waitForCondition(() => a0Session.prompts.length >= 2, 5_000, 'a0 turn 2 (patch)')
      writeFileSync(join(a0Ws, 'README.md'), '# Test Repo\n\nPatch v2\n', 'utf8')
      await callMcpTool(mcpUrl, 'a0', patchRunId, 'propose_solution', { summary: 'Patch v2' })
      a0Session.finishTurn('Delivered patch v2')
      await waitForCondition(
        () => patchEvents.some((e) => e.type === 'deliverable_ready' && e.checkpointNumber === 2),
        5_000,
        'patch checkpoint 2 ready',
      )
      expect(readFileSync(join(repoDir, 'README.md'), 'utf8')).toContain('Patch v2')
      expect(patchEvents.some((e) => e.type === 'deliverable_failed')).toBe(false)
    } finally {
      await patchOrchestrator.pause('patch checkpoint test done')
      await patchRunPromise
    }
  })

  it('guards interrupt-driven session exits (exitCode 143 and clean microtask race) without failing or stalling a0', async () => {
    // Subcase A: PiDriver.interrupt() timeout fallback emits exitCode 143 + closes queue during interrupt().
    const dirA = makeTempDir('sprawl-conv-int-exit143-')
    const detectionA = await detectWorkspace(dirA)
    const runIdA = 'run-conv-int-exit143'
    const wmA = createWorkspaceManager({ runId: runIdA, detection: detectionA })
    const storeA = SprawlStore.open(':memory:')
    openStores.push(storeA)
    const eventsA: OrchestratorEvent[] = []

    const shellA = createControlledDriver({
      kind: 'shell',
      supportInterrupt: true,
      onInterrupt: (session) => {
        if (!session.stopped) {
          session.stopped = true
          session.queue.push({ type: 'exit', exitCode: 143 })
          session.queue.close()
        }
      },
    })

    const orchestratorA = createSwarmOrchestrator({
      store: storeA,
      workspaceManager: wmA,
      drivers: new Map<HarnessProfile['harness'], CliDriver>([['shell', shellA.driver]]),
      config: makeConfig({ maxDepth: 1, maxAgents: 2 }),
      prompt: 'Interrupt exit 143 fallback test',
      runId: runIdA,
      continuous: true,
      watchdog: { intervalMs: 25, defaultIdleMs: 200 },
      onEvent: (event) => eventsA.push(event),
    })

    const runPromiseA = orchestratorA.start()
    try {
      await waitForCondition(() => shellA.latestSession('a0') !== undefined, 5_000, 'a0 session 1')
      const session1 = shellA.latestSession('a0')!
      const savedSessionId = session1.sessionId

      const interruptRes = await orchestratorA.interruptLead('simulate pi abort timeout fallback')
      expect(interruptRes.interrupted).toBe(true)

      // Allow multiple quiescence/watchdog ticks to verify a0 never fails or stalls.
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(storeA.getAgent('a0')?.status).toBe('sleeping')
      expect(orchestratorA.isLeadWaitingHuman()).toBe(true)
      expect(eventsA.some((e) => e.type === 'watchdog_stall_detected')).toBe(false)
      expect(
        eventsA.some(
          (e) =>
            e.type === 'agent_status_changed' && e.agent.id === 'a0' && e.agent.status === 'failed',
        ),
      ).toBe(false)

      // Next human message must respawn a0 seamlessly using the preserved sessionId.
      await orchestratorA.sendHumanMessage('Resume after fallback exit')
      await waitForCondition(
        () => (shellA.sessionsByAgent.get('a0')?.length ?? 0) >= 2,
        5_000,
        'a0 respawned session 2',
      )
      const session2 = shellA.latestSession('a0')!
      expect(session2.options.resumeSessionId).toBe(savedSessionId)
      expect(session2.prompts[0]).toContain('Resume after fallback exit')
    } finally {
      await orchestratorA.pause('exit 143 test done')
      await runPromiseA
    }

    // Subcase B: Clean exit (exitCode 0) arrives on a microtask AFTER interrupt() returns.
    const dirB = makeTempDir('sprawl-conv-int-exit0-')
    const detectionB = await detectWorkspace(dirB)
    const runIdB = 'run-conv-int-exit0'
    const wmB = createWorkspaceManager({ runId: runIdB, detection: detectionB })
    const storeB = SprawlStore.open(':memory:')
    openStores.push(storeB)
    const eventsB: OrchestratorEvent[] = []

    const shellB = createControlledDriver({
      kind: 'shell',
      supportInterrupt: true,
      onInterrupt: (session) => {
        queueMicrotask(() => {
          if (!session.stopped) {
            session.stopped = true
            session.queue.push({ type: 'exit', exitCode: 0 })
            session.queue.close()
          }
        })
      },
    })

    const orchestratorB = createSwarmOrchestrator({
      store: storeB,
      workspaceManager: wmB,
      drivers: new Map<HarnessProfile['harness'], CliDriver>([['shell', shellB.driver]]),
      config: makeConfig({ maxDepth: 1, maxAgents: 2 }),
      prompt: 'Interrupt microtask clean exit test',
      runId: runIdB,
      continuous: true,
      watchdog: { intervalMs: 25, defaultIdleMs: 200 },
      onEvent: (event) => eventsB.push(event),
    })

    const runPromiseB = orchestratorB.start()
    try {
      await waitForCondition(() => shellB.latestSession('a0') !== undefined, 5_000, 'a0 session B1')
      const session1 = shellB.latestSession('a0')!
      await orchestratorB.interruptLead('simulate post-interrupt microtask exit')

      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(storeB.getAgent('a0')?.status).toBe('sleeping')
      expect(orchestratorB.isLeadWaitingHuman()).toBe(true)
      expect(eventsB.some((e) => e.type === 'watchdog_stall_detected')).toBe(false)

      await orchestratorB.sendHumanMessage('Resume after microtask exit')
      await waitForCondition(
        () => (shellB.sessionsByAgent.get('a0')?.length ?? 0) >= 2,
        5_000,
        'a0 respawned session B2',
      )
      expect(shellB.latestSession('a0')?.options.resumeSessionId).toBe(session1.sessionId)
    } finally {
      await orchestratorB.pause('exit 0 race test done')
      await runPromiseB
    }
  })

  it('does not auto-wake a0 on stale unread child messages after stopAllActive() or interruptLead()', async () => {
    const rootDir = makeTempDir('sprawl-conv-stale-unread-')
    const detection = await detectWorkspace(rootDir)
    const runId = 'run-conv-stale-unread'
    const wm = createWorkspaceManager({ runId, detection })
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const shellControlled = createControlledDriver({ kind: 'shell', supportInterrupt: true })
    const piControlled = createControlledDriver({ kind: 'pi', supportInterrupt: true })

    const orchestrator = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessProfile['harness'], CliDriver>([
        ['shell', shellControlled.driver],
        ['pi', piControlled.driver],
      ]),
      config: makeConfig({ maxDepth: 2, maxAgents: 6, maxConcurrent: 4 }),
      prompt: 'Stale unread child messages regression test',
      runId,
      continuous: true,
      watchdog: { intervalMs: 25, defaultIdleMs: 5_000 },
    })

    const runPromise = orchestrator.start()
    try {
      await waitForCondition(
        () => shellControlled.latestSession('a0') !== undefined,
        5_000,
        'a0 started',
      )
      const a0Session = shellControlled.latestSession('a0')!
      const mcpUrl = orchestrator.getMcpBaseUrl()!

      // Part A: Child posts to #findings and #dead-ends while a0 is running; then stopAllActive() runs.
      await callMcpTool(mcpUrl, 'a0', runId, 'spawn_children', {
        children: [{ hypothesis: 'Old wave child', angle: 'legacy', profile: 'worker-pi' }],
      })
      await waitForCondition(
        () => piControlled.latestSession('a1') !== undefined,
        5_000,
        'child a1 started',
      )

      await callMcpTool(mcpUrl, 'a1', runId, 'post_message', {
        channel: '#findings',
        body: 'Stale finding from cancelled wave',
      })
      await callMcpTool(mcpUrl, 'a1', runId, 'post_message', {
        channel: '#dead-ends',
        body: 'Stale dead-end from cancelled wave',
      })
      expect(store.countUnreadMessages('a0')).toBeGreaterThan(0)

      const promptsBeforeStop = a0Session.prompts.length
      await orchestrator.stopAllActive('discard cancelled wave')

      // All subscribed channel watermarks for a0 must be advanced, and quiescence must not wake a0.
      expect(store.countUnreadMessages('a0')).toBe(0)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(store.getAgent('a0')?.status).toBe('sleeping')
      expect(orchestrator.isLeadWaitingHuman()).toBe(true)
      expect(a0Session.prompts).toHaveLength(promptsBeforeStop)

      // Fresh pivot wakes a0 cleanly without injecting cancelled-wave #findings / #dead-ends.
      await orchestrator.sendHumanMessage('Fresh pivot goal')
      await waitForCondition(
        () => a0Session.prompts.length > promptsBeforeStop,
        5_000,
        'a0 received fresh pivot',
      )
      const pivotPrompt = a0Session.prompts[a0Session.prompts.length - 1] ?? ''
      expect(pivotPrompt).toContain('Fresh pivot goal')
      expect(pivotPrompt).not.toContain('Stale finding from cancelled wave')
      expect(pivotPrompt).not.toContain('Stale dead-end from cancelled wave')

      // Part B: While a0 is running with no active children, an unread #findings message lands
      // before interruptLead(). interruptLead() intentionally leaves watermarks intact, so
      // router.hasPendingWork('a0') is true — evaluateSwarmQuiescence() MUST still skip
      // quiescent_unread auto-wake while watchdog.isAwaitingHuman('a0') is true.
      const findingsChannel = store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.findings)!
      store.postChannelMessage({
        runId,
        channelId: findingsChannel.id,
        senderAgentId: null,
        senderLabel: 'a1 (worker-pi)',
        body: 'Unread finding before interruptLead',
      })
      expect(store.countUnreadMessages('a0')).toBeGreaterThan(0)

      const promptsBeforeInterrupt = a0Session.prompts.length
      await orchestrator.interruptLead('pause a0 with unread finding')

      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(store.getAgent('a0')?.status).toBe('sleeping')
      expect(orchestrator.isLeadWaitingHuman()).toBe(true)
      expect(a0Session.prompts).toHaveLength(promptsBeforeInterrupt)
    } finally {
      await orchestrator.pause('stale unread test done')
      await runPromise
    }
  })

  it('clears leadWaitingHuman (deliverable_ready) on turn-boundary send_turn so subsequent conversational turns transition cleanly', async () => {
    const rootDir = makeTempDir('sprawl-conv-turn-boundary-wait-')
    const detection = await detectWorkspace(rootDir)
    const runId = 'run-conv-turn-boundary-wait'
    const wm = createWorkspaceManager({ runId, detection })
    const store = SprawlStore.open(':memory:')
    openStores.push(store)
    const events: OrchestratorEvent[] = []

    const shellControlled = createControlledDriver({ kind: 'shell', supportInterrupt: true })
    const piControlled = createControlledDriver({ kind: 'pi', supportInterrupt: true })

    const orchestrator = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessProfile['harness'], CliDriver>([
        ['shell', shellControlled.driver],
        ['pi', piControlled.driver],
      ]),
      config: makeConfig({ maxDepth: 2, maxAgents: 4, maxConcurrent: 4 }),
      prompt: 'Turn boundary waiting_human reset test',
      runId,
      continuous: true,
      outputDir: join(rootDir, 'out'),
      watchdog: { intervalMs: 25, defaultIdleMs: 5_000 },
      onEvent: (event) => events.push(event),
    })

    const runPromise = orchestrator.start()
    try {
      await waitForCondition(
        () => shellControlled.latestSession('a0') !== undefined,
        5_000,
        'a0 started',
      )
      const a0Session = shellControlled.latestSession('a0')!
      const mcpUrl = orchestrator.getMcpBaseUrl()!
      const a0Ws = store.getAgent('a0')!.workspacePath

      // Turn 1: a0 calls propose_solution mid-turn -> publishDeliverableCheckpoint sets leadWaitingHuman('deliverable_ready').
      writeFileSync(join(a0Ws, 'output.txt'), 'deliverable v1\n', 'utf8')
      await callMcpTool(mcpUrl, 'a0', runId, 'propose_solution', {
        summary: 'Deliverable v1',
        artifacts: ['output.txt'],
      })
      await waitForCondition(
        () => events.some((e) => e.type === 'deliverable_ready' && e.checkpointNumber === 1),
        5_000,
        'deliverable_ready emitted',
      )
      expect(orchestrator.isLeadWaitingHuman()).toBe(true)

      // Before a0 emits turn_complete, an unread wake-eligible message lands in #global so
      // consumeSessionEvents() dispatches Turn 2 directly via turn-boundary handle.sendTurn().
      const globalChannel = store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.global)!
      store.postChannelMessage({
        runId,
        channelId: globalChannel.id,
        senderAgentId: null,
        senderLabel: 'observer',
        body: 'Mid-turn note before turn_complete',
      })

      // Finish Turn 1 -> immediately dispatches Turn 2 via turn-boundary send_turn!
      a0Session.finishTurn('Delivered v1')
      await waitForCondition(
        () => a0Session.prompts.length >= 2,
        5_000,
        'a0 turn-boundary send_turn dispatched',
      )
      expect(a0Session.prompts[1]).toContain('Mid-turn note before turn_complete')
      // leadWaitingHuman MUST have been cleared when Turn 2 started!
      expect(orchestrator.isLeadWaitingHuman()).toBe(false)

      // Finish Turn 2 conversationally (without propose_solution) -> must emit conversational_reply!
      a0Session.finishTurn('Acknowledged the note!')
      await waitForCondition(
        () =>
          events.some(
            (e) => e.type === 'lead_waiting_human' && e.reason === 'conversational_reply',
          ),
        5_000,
        'lead_waiting_human transitions to conversational_reply',
      )

      const waitingReasons = events
        .filter((e) => e.type === 'lead_waiting_human')
        .map((e) => e.reason)
      expect(waitingReasons).toEqual(['deliverable_ready', 'conversational_reply'])
      expect(orchestrator.isLeadWaitingHuman()).toBe(true)
    } finally {
      await orchestrator.pause('turn boundary wait test done')
      await runPromise
    }
  })

  it('handles interactive ask_user yield, watchdog suppression, option-number reply resume, crash/pause reload, and headless auto-proceed', async () => {
    const rootDir = makeTempDir('sprawl-ask-user-e2e-')
    const detection = await detectWorkspace(rootDir)
    const runId = 'run-ask-user-e2e'
    const dbPath = join(rootDir, '.sprawl', 'runs', runId, 'state.db')
    const store = SprawlStore.open(dbPath)
    openStores.push(store)

    let currentMs = 1_000_000
    const shellControlled = createControlledDriver({ kind: 'shell', supportLiveSteer: false })
    const events: OrchestratorEvent[] = []
    const wm = createWorkspaceManager({ runId, detection })

    const orchestrator = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map([['shell', shellControlled.driver]]),
      config: makeConfig({ maxDepth: 2, maxAgents: 6, branchFactor: 2 }),
      prompt: 'Choose storage backend and build prototype',
      runId,
      continuous: true,
      nowMs: () => currentMs,
      watchdog: { intervalMs: 20, defaultIdleMs: 50, leadFramingTurnBudget: 1 },
      onEvent: (event) => events.push(event),
    })

    const runPromise = orchestrator.start()
    try {
      await waitForCondition(() => shellControlled.latestSession('a0') !== undefined, 5_000, 'a0')
      const a0Session = shellControlled.latestSession('a0')!
      const mcpUrl = orchestrator.getMcpBaseUrl()!

      // 1. Lead a0 calls ask_user -> non-blocking waiting_for_user & emits user_question_requested
      const askResult = await callMcpTool(mcpUrl, 'a0', runId, 'ask_user', {
        question: 'Which storage backend should we target?',
        context: 'SQLite is zero-config; Postgres supports clustering.',
        options: [
          { label: 'SQLite WAL', description: 'Zero-config local store' },
          { label: 'PostgreSQL', description: 'Multi-node database' },
        ],
      })
      const askPayload = z
        .object({ status: z.string(), question_id: z.string() })
        .parse(parseRpcToolPayload(askResult))
      expect(askPayload.status).toBe('waiting_for_user')
      expect(store.getPendingUserQuestion(runId)?.id).toBe(askPayload.question_id)

      a0Session.finishTurn('Waiting for your backend preference.')
      await waitForCondition(
        () => store.getAgent('a0')?.status === 'sleeping',
        5_000,
        'a0 sleeps after ask_user',
      )

      // 2. Advance clock far past defaultIdleMs (50ms -> +5000ms) -> watchdog MUST NOT stall or auto-expand a0!
      currentMs += 5_000
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(events.some((e) => e.type === 'watchdog_stall_detected')).toBe(false)
      expect(store.countAgents(runId)).toBe(1)

      // 3. Pause & Resume: pending question survives in SQLite and re-emits on resume without relaunching a0
      await orchestrator.pause('user paused while question pending')
      await runPromise
      expect(store.getPendingUserQuestion(runId)?.id).toBe(askPayload.question_id)

      const resumedDriver = createControlledDriver({ kind: 'shell', supportLiveSteer: false })
      const resumedEvents: OrchestratorEvent[] = []
      const resumedWm = createWorkspaceManager({ runId, detection })
      const resumedOrch = createSwarmOrchestrator({
        store,
        workspaceManager: resumedWm,
        drivers: new Map([['shell', resumedDriver.driver]]),
        config: makeConfig({ maxDepth: 2, maxAgents: 6, branchFactor: 2 }),
        runId,
        resume: true,
        continuous: true,
        nowMs: () => currentMs,
        watchdog: { intervalMs: 20, defaultIdleMs: 50, leadFramingTurnBudget: 1 },
        onEvent: (event) => resumedEvents.push(event),
      })

      const resumedPromise = resumedOrch.start()
      try {
        await waitForCondition(
          () =>
            resumedEvents.some(
              (e) =>
                e.type === 'user_question_requested' && e.question.id === askPayload.question_id,
            ),
          5_000,
          'resumed user_question_requested',
        )
        // a0 must stay asleep waiting for user reply rather than auto-launching
        expect(resumedDriver.latestSession('a0')).toBeUndefined()
        expect(resumedOrch.isLeadWaitingHuman()).toBe(true)

        // 4. User replies "1" -> resolves to "SQLite WAL", marks question answered, and wakes a0 with Q&A context
        await resumedOrch.sendHumanMessage('1')
        await waitForCondition(
          () => resumedDriver.latestSession('a0') !== undefined,
          5_000,
          'a0 woken after answer',
        )
        const answeredRecord = store.getUserQuestion(askPayload.question_id)
        expect(answeredRecord?.status).toBe('answered')
        expect(answeredRecord?.answer).toBe('SQLite WAL')
        expect(
          resumedEvents.some(
            (e) =>
              e.type === 'user_question_resolved' &&
              e.question.id === askPayload.question_id &&
              e.question.status === 'answered',
          ),
        ).toBe(true)

        const resumedSession = resumedDriver.latestSession('a0')!
        expect(resumedSession.prompts[0]).toContain('Which storage backend should we target?')
        expect(resumedSession.prompts[0]).toContain('SQLite WAL')

        // 5. Ask a second question and verify interruptLead cleanly dismisses it so NEEDS INPUT never sticks
        const resumedMcpUrl = resumedOrch.getMcpBaseUrl()!
        const ask2 = await callMcpTool(resumedMcpUrl, 'a0', runId, 'ask_user', {
          question: 'Include migration rollback?',
        })
        const ask2Payload = z.object({ question_id: z.string() }).parse(parseRpcToolPayload(ask2))
        expect(store.getPendingUserQuestion(runId)?.id).toBe(ask2Payload.question_id)

        await resumedOrch.interruptLead('User changed direction')
        expect(store.getPendingUserQuestion(runId)).toBeNull()
        expect(store.getUserQuestion(ask2Payload.question_id)?.status).toBe('dismissed')
      } finally {
        await resumedOrch.pause('resumed ask_user test done')
        await resumedPromise
      }
    } finally {
      await orchestrator.pause('cleanup').catch(() => {})
      await runPromise.catch(() => {})
    }

    // 6. Headless run: ask_user returns headless_auto_proceed, emits event, and finishes without hanging
    const headlessRunId = 'run-ask-user-headless'
    const headlessStore = SprawlStore.open(':memory:')
    openStores.push(headlessStore)
    const headlessDriver = createControlledDriver({ kind: 'shell', supportLiveSteer: false })
    const headlessEvents: OrchestratorEvent[] = []
    const headlessOrch = createSwarmOrchestrator({
      store: headlessStore,
      workspaceManager: createWorkspaceManager({ runId: headlessRunId, detection }),
      drivers: new Map([['shell', headlessDriver.driver]]),
      config: makeConfig({ headless: true, maxDepth: 1, maxAgents: 2, branchFactor: 1 }),
      prompt: 'Run headless ask_user',
      runId: headlessRunId,
      onEvent: (event) => headlessEvents.push(event),
    })

    const headlessPromise = headlessOrch.start()
    await waitForCondition(
      () => headlessDriver.latestSession('a0') !== undefined,
      5_000,
      'headless a0',
    )
    const hMcpUrl = headlessOrch.getMcpBaseUrl()!
    const hAsk = await callMcpTool(hMcpUrl, 'a0', headlessRunId, 'ask_user', {
      question: 'Use strict mode?',
      default_if_headless: 'Use strict mode by default.',
    })
    const hPayload = z
      .object({ status: z.string(), assumption: z.string() })
      .parse(parseRpcToolPayload(hAsk))
    expect(hPayload.status).toBe('headless_auto_proceed')
    expect(hPayload.assumption).toBe('Use strict mode by default.')
    expect(
      headlessEvents.some((e) => e.type === 'user_question_requested' && e.autoProceeded),
    ).toBe(true)

    await callMcpTool(hMcpUrl, 'a0', headlessRunId, 'propose_solution', {
      summary: 'Completed in headless mode with strict mode assumption.',
    })
    headlessDriver.latestSession('a0')!.finishTurn('Done')
    const headlessResult = await headlessPromise
    expect(headlessResult.outcome).toBe('accepted')
  })

  it('auto-proceeds pending questions on --headless resume without hanging, dismisses on child steer / deliverable / cancel, and preserves explicit option pill selection for numeric labels', async () => {
    const repoDir = makeGitRepo('sprawl-ask-user-regressions-')
    const detection = await detectWorkspace(repoDir, { workspaceMode: 'worktree' })

    // --- Regression 1: --headless resume of a paused run with a pending user_question never hangs ---
    const resumeRunId = 'run-ask-user-headless-resume'
    const resumeStore = SprawlStore.open(':memory:')
    openStores.push(resumeStore)
    const interactiveDriver = createControlledDriver({ kind: 'shell', supportLiveSteer: false })
    const interactiveOrch = createSwarmOrchestrator({
      store: resumeStore,
      workspaceManager: createWorkspaceManager({ runId: resumeRunId, detection }),
      drivers: new Map([['shell', interactiveDriver.driver]]),
      config: makeConfig({ maxDepth: 1, maxAgents: 4, branchFactor: 2 }),
      prompt: 'Ask before choosing retry count',
      runId: resumeRunId,
      continuous: true,
    })

    const interactivePromise = interactiveOrch.start()
    await waitForCondition(
      () => interactiveDriver.latestSession('a0') !== undefined,
      5_000,
      'interactive a0 start',
    )
    const iMcpUrl = interactiveOrch.getMcpBaseUrl()!
    const askedRes = await callMcpTool(iMcpUrl, 'a0', resumeRunId, 'ask_user', {
      question: 'How many retry attempts should be configured?',
      options: [{ label: '2' }, { label: '4' }],
    })
    const askedPayload = z.object({ question_id: z.string() }).parse(parseRpcToolPayload(askedRes))
    interactiveDriver.latestSession('a0')!.finishTurn('Waiting for retry count.')
    await waitForCondition(
      () => resumeStore.getAgent('a0')?.status === 'sleeping',
      5_000,
      'interactive a0 sleeping',
    )
    await interactiveOrch.pause('Pause while question pending')
    await interactivePromise
    expect(resumeStore.getPendingUserQuestion(resumeRunId)?.id).toBe(askedPayload.question_id)

    // Now resume the paused run in --headless mode: must auto-proceed, emit user_question_requested
    // exactly once with autoProceeded: true, wake a0 with the assumption, and complete cleanly.
    const headlessResumeDriver = createControlledDriver({ kind: 'shell', supportLiveSteer: false })
    const headlessResumeEvents: OrchestratorEvent[] = []
    const headlessResumeOrch = createSwarmOrchestrator({
      store: resumeStore,
      workspaceManager: createWorkspaceManager({ runId: resumeRunId, detection }),
      drivers: new Map([['shell', headlessResumeDriver.driver]]),
      config: makeConfig({ headless: true, maxDepth: 1, maxAgents: 4, branchFactor: 2 }),
      runId: resumeRunId,
      resume: true,
      onEvent: (event) => headlessResumeEvents.push(event),
    })

    const headlessResumePromise = headlessResumeOrch.start()
    await waitForCondition(
      () => headlessResumeDriver.latestSession('a0') !== undefined,
      5_000,
      'headless resumed a0 launched',
    )
    const resumedSession = headlessResumeDriver.latestSession('a0')!
    expect(resumedSession.prompts[0]).toContain('Headless Resume — Auto-Proceeded Question')
    expect(resumedSession.prompts[0]).toContain(askedPayload.question_id)
    expect(resumeStore.getPendingUserQuestion(resumeRunId)).toBeNull()
    expect(resumeStore.getUserQuestion(askedPayload.question_id)?.status).toBe('auto_proceeded')
    expect(headlessResumeOrch.isLeadWaitingHuman()).toBe(false)

    const hrMcpUrl = headlessResumeOrch.getMcpBaseUrl()!
    await callMcpTool(hrMcpUrl, 'a0', resumeRunId, 'propose_solution', {
      summary: 'Completed after headless resume auto-proceed.',
    })
    resumedSession.finishTurn('Done')
    const headlessResumeResult = await headlessResumePromise
    expect(headlessResumeResult.outcome).toBe('accepted')
    const autoReqEvents = headlessResumeEvents.filter(
      (e) =>
        e.type === 'user_question_requested' &&
        e.question.id === askedPayload.question_id &&
        e.autoProceeded,
    )
    expect(autoReqEvents).toHaveLength(1)

    // --- Regression 2, 3, 4: numeric option pill selection + child steer clears awaitingHuman + deliverable & cancel dismiss ---
    const liveRunId = 'run-ask-user-steer-and-pills'
    const liveStore = SprawlStore.open(':memory:')
    openStores.push(liveStore)
    const liveDriver = createControlledDriver({ kind: 'shell', supportLiveSteer: false })
    const livePiDriver = createControlledDriver({ kind: 'pi', supportLiveSteer: false })
    const liveEvents: OrchestratorEvent[] = []
    const liveOrch = createSwarmOrchestrator({
      store: liveStore,
      workspaceManager: createWorkspaceManager({ runId: liveRunId, detection }),
      drivers: new Map<HarnessProfile['harness'], CliDriver>([
        ['shell', liveDriver.driver],
        ['pi', livePiDriver.driver],
      ]),
      config: makeConfig({ maxDepth: 2, maxAgents: 6, branchFactor: 2 }),
      prompt: 'Coordinate child branch and ask clarifying questions',
      runId: liveRunId,
      continuous: true,
      onEvent: (event) => liveEvents.push(event),
    })

    const livePromise = liveOrch.start()
    try {
      await waitForCondition(
        () => liveDriver.latestSession('a0') !== undefined,
        5_000,
        'live a0 start',
      )
      const mcpUrl = liveOrch.getMcpBaseUrl()!

      // Spawn child a1, then ask a question with numeric option labels [1] "2", [2] "4"
      await callMcpTool(mcpUrl, 'a0', liveRunId, 'spawn_children', {
        children: [{ hypothesis: 'Investigate retries', angle: 'Retry analysis' }],
      })
      const getChildSession = () =>
        livePiDriver.latestSession('a1') ?? liveDriver.latestSession('a1')
      await waitForCondition(() => getChildSession() !== undefined, 5_000, 'live a1 start')
      const qNumRes = await callMcpTool(mcpUrl, 'a0', liveRunId, 'ask_user', {
        question: 'Select worker pool size:',
        options: [{ label: '2' }, { label: '4' }],
      })
      const qNumId = z
        .object({ question_id: z.string() })
        .parse(parseRpcToolPayload(qNumRes)).question_id
      liveDriver.latestSession('a0')!.finishTurn('Waiting on pool size.')
      await waitForCondition(
        () => liveStore.getAgent('a0')?.status === 'sleeping',
        5_000,
        'a0 sleeping after numeric ask',
      )

      // Stale questionId must be rejected without touching the active pending question
      await expect(
        liveOrch.sendHumanMessage('2', {
          target: 'a0',
          questionSelection: { questionId: 'q-stale-id', optionIndex: 1, label: '2' },
        }),
      ).rejects.toThrow(/no longer pending/)
      expect(liveStore.getPendingUserQuestion(liveRunId)?.id).toBe(qNumId)

      // Clicking pill [1] "2" passes explicit optionIndex=1 -> must answer "2" (NOT "4") and record selectedOptionIndex=1
      await liveOrch.sendHumanMessage('2', {
        target: 'a0',
        questionSelection: { questionId: qNumId, optionIndex: 1, label: '2' },
      })
      await waitForCondition(
        () => liveDriver.latestSession('a0')!.prompts.length >= 2,
        5_000,
        'a0 turn 2 with numeric option #1',
      )
      expect(liveStore.getUserQuestion(qNumId)?.answer).toBe('2')
      expect(liveDriver.latestSession('a0')!.prompts[1]).toContain('**User Choice (#1):** 2')
      const resolvedNumEvent = liveStore
        .listEvents(liveRunId, { kind: 'user_question_resolved' })
        .find((ev) => ev.payload['questionId'] === qNumId)
      expect(resolvedNumEvent?.payload['selectedOptionIndex']).toBe(1)

      // Regression 3: Ask a new question so a0 sleeps awaitingHuman while child a1 is active,
      // then steer child a1 -> must dismiss the pending question AND clear a0 awaitingHuman
      // so a0 wakes cleanly when a1 posts to #findings and completes!
      const qSteerRes = await callMcpTool(mcpUrl, 'a0', liveRunId, 'ask_user', {
        question: 'Should we keep legacy cache?',
      })
      const qSteerId = z
        .object({ question_id: z.string() })
        .parse(parseRpcToolPayload(qSteerRes)).question_id
      liveDriver.latestSession('a0')!.finishTurn('Waiting on cache choice.')
      await waitForCondition(
        () => liveStore.getAgent('a0')?.status === 'sleeping',
        5_000,
        'a0 sleeping awaiting user question',
      )
      expect(liveOrch.isLeadWaitingHuman()).toBe(true)

      await liveOrch.steer({ scope: 'agent', agentId: 'a1' }, 'Benchmark cold cache now')
      expect(liveStore.getPendingUserQuestion(liveRunId)).toBeNull()
      expect(liveStore.getUserQuestion(qSteerId)?.status).toBe('dismissed')
      expect(liveOrch.isLeadWaitingHuman()).toBe(false)

      await callMcpTool(mcpUrl, 'a1', liveRunId, 'post_message', {
        channel: 'findings',
        body: 'Cold cache benchmark complete: 1.2ms p99.',
      })
      await callMcpTool(mcpUrl, 'a1', liveRunId, 'complete_branch', {
        summary: 'Finished cold cache benchmark',
      })
      getChildSession()!.finishTurn('Done')

      // Because awaitingHuman was cleared on child steer, a0 wakes cleanly for a1's completion!
      await waitForCondition(
        () => liveDriver.latestSession('a0')!.prompts.length >= 3,
        5_000,
        'a0 woken after child steer cleared awaitingHuman',
      )

      // Regression 2a: If a0 calls propose_solution while a question is pending, publishDeliverableCheckpoint dismisses it
      const qDelivRes = await callMcpTool(mcpUrl, 'a0', liveRunId, 'ask_user', {
        question: 'Confirm doc formatting?',
      })
      const qDelivId = z
        .object({ question_id: z.string() })
        .parse(parseRpcToolPayload(qDelivRes)).question_id
      expect(liveStore.getPendingUserQuestion(liveRunId)?.id).toBe(qDelivId)
      await callMcpTool(mcpUrl, 'a0', liveRunId, 'propose_solution', {
        summary: 'Delivered final solution directly.',
      })
      liveDriver.latestSession('a0')!.finishTurn('Delivered.')
      await waitForCondition(
        () => liveEvents.some((e) => e.type === 'deliverable_ready'),
        5_000,
        'deliverable_ready emitted',
      )
      expect(liveStore.getPendingUserQuestion(liveRunId)).toBeNull()
      expect(liveStore.getUserQuestion(qDelivId)?.status).toBe('dismissed')

      // Regression 2b: Terminal cancel() dismisses any open pending question
      await liveOrch.sendHumanMessage('Check follow-up constraint')
      await waitForCondition(
        () => liveDriver.latestSession('a0')!.prompts.length >= 4,
        5_000,
        'a0 turn 4',
      )
      const qCancelRes = await callMcpTool(mcpUrl, 'a0', liveRunId, 'ask_user', {
        question: 'Should we archive old snapshots?',
      })
      const qCancelId = z
        .object({ question_id: z.string() })
        .parse(parseRpcToolPayload(qCancelRes)).question_id
      expect(liveStore.getPendingUserQuestion(liveRunId)?.id).toBe(qCancelId)

      await liveOrch.cancel('User cancelled run')
      const cancelResult = await livePromise
      expect(cancelResult.outcome).toBe('cancelled')
      expect(liveStore.getPendingUserQuestion(liveRunId)).toBeNull()
      expect(liveStore.getUserQuestion(qCancelId)?.status).toBe('dismissed')
      expect(liveOrch.isLeadWaitingHuman()).toBe(false)
    } finally {
      await liveOrch.cancel('cleanup').catch(() => {})
      await livePromise.catch(() => {})
    }
  })

  it('preserves and answers a pending question when sendHumanMessage interrupts a still-busy a0 turn, and validates questionSelection before interrupting', async () => {
    const dir = makeTempDir('sprawl-conv-')
    const detection = await detectWorkspace(dir)
    const runId = 'run-ask-user-interrupt-answer'
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const driver = createControlledDriver({ kind: 'shell', supportLiveSteer: false })
    const events: OrchestratorEvent[] = []
    const orch = createSwarmOrchestrator({
      store,
      workspaceManager: createWorkspaceManager({ runId, detection }),
      drivers: new Map([['shell', driver.driver]]),
      config: makeConfig({ maxDepth: 1, maxAgents: 4, branchFactor: 2 }),
      prompt: 'Clarify persistence choice',
      runId,
      continuous: true,
      onEvent: (event) => events.push(event),
    })

    const runPromise = orch.start()
    try {
      await waitForCondition(() => driver.latestSession('a0') !== undefined, 5_000, 'a0 started')
      const mcpUrl = orch.getMcpBaseUrl()!

      // a0 calls ask_user and is STILL busy in its turn (finishTurn not called yet)
      const q1Res = await callMcpTool(mcpUrl, 'a0', runId, 'ask_user', {
        question: 'Which backend should we target?',
        options: [
          { label: 'SQLite WAL', description: 'Local single-file store' },
          { label: 'PostgreSQL', description: 'Remote clustered DB' },
        ],
      })
      const q1Id = z
        .object({ question_id: z.string() })
        .parse(parseRpcToolPayload(q1Res)).question_id
      expect(store.getAgent('a0')?.status).toBe('running')
      expect(store.getPendingUserQuestion(runId)?.id).toBe(q1Id)

      // 1. Stale questionSelection with { interrupt: true } must reject BEFORE interrupting a0 or dismissing q1
      await expect(
        orch.sendHumanMessage('SQLite WAL', {
          target: 'a0',
          interrupt: true,
          questionSelection: { questionId: 'q-stale', optionIndex: 1, label: 'SQLite WAL' },
        }),
      ).rejects.toThrow(/no longer pending/)
      expect(driver.latestSession('a0')!.interruptCount).toBe(0)
      expect(store.getPendingUserQuestion(runId)?.id).toBe(q1Id)
      expect(store.getUserQuestion(q1Id)?.status).toBe('pending')

      // 2. Valid questionSelection with { interrupt: true } while a0 is busy must interrupt a0,
      // preserve + answer q1 (NOT dismiss it), and wake a0 with explicit Q&A context
      const ans1 = await orch.sendHumanMessage('SQLite WAL', {
        target: 'a0',
        interrupt: true,
        questionSelection: { questionId: q1Id, optionIndex: 1, label: 'SQLite WAL' },
      })
      expect(ans1.delivery).toBe('woke')
      expect(driver.latestSession('a0')!.interruptCount).toBe(1)
      expect(store.getPendingUserQuestion(runId)).toBeNull()
      expect(store.getUserQuestion(q1Id)?.status).toBe('answered')
      expect(store.getUserQuestion(q1Id)?.answer).toBe('SQLite WAL')
      await waitForCondition(
        () => driver.latestSession('a0')!.prompts.length >= 2,
        5_000,
        'a0 woken with q1 answer after interrupt',
      )
      expect(driver.latestSession('a0')!.prompts[1]).toContain('User Answer to Your Question')
      expect(driver.latestSession('a0')!.prompts[1]).toContain('**User Choice (#1):** SQLite WAL')
      expect(
        events.some(
          (e) =>
            e.type === 'user_question_resolved' &&
            e.question.id === q1Id &&
            e.question.status === 'answered',
        ),
      ).toBe(true)

      // 3. Free-text reply with { interrupt: true } while a0 is busy right after ask_user also answers cleanly
      const q2Res = await callMcpTool(mcpUrl, 'a0', runId, 'ask_user', {
        question: 'Any latency ceiling?',
      })
      const q2Id = z
        .object({ question_id: z.string() })
        .parse(parseRpcToolPayload(q2Res)).question_id
      expect(store.getAgent('a0')?.status).toBe('running')

      await orch.sendHumanMessage('Keep p99 under 20ms', {
        target: 'a0',
        interrupt: true,
      })
      expect(store.getUserQuestion(q2Id)?.status).toBe('answered')
      expect(store.getUserQuestion(q2Id)?.answer).toBe('Keep p99 under 20ms')
      await waitForCondition(
        () => driver.latestSession('a0')!.prompts.length >= 3,
        5_000,
        'a0 woken with q2 free-text answer after interrupt',
      )
      expect(driver.latestSession('a0')!.prompts[2]).toContain(
        '**User Reply:** Keep p99 under 20ms',
      )

      await orch.cancel('done')
      await runPromise
    } finally {
      await orch.cancel('cleanup').catch(() => {})
      await runPromise.catch(() => {})
    }
  })

  it('dismisses pending questions on delivered continuous pause() and on followUp() so stale questions never wedge a0 wakes', async () => {
    const dir = makeTempDir('sprawl-conv-')
    const detection = await detectWorkspace(dir)
    const runId = 'run-ask-user-pause-followup'
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const shellDriver = createControlledDriver({ kind: 'shell', supportLiveSteer: false })
    const piDriver = createControlledDriver({ kind: 'pi', supportLiveSteer: false })
    const events: OrchestratorEvent[] = []
    const orch = createSwarmOrchestrator({
      store,
      workspaceManager: createWorkspaceManager({ runId, detection }),
      drivers: new Map<HarnessProfile['harness'], CliDriver>([
        ['shell', shellDriver.driver],
        ['pi', piDriver.driver],
      ]),
      config: makeConfig({ maxDepth: 2, maxAgents: 8, branchFactor: 2 }),
      prompt: 'Deliver then ask a clarifying question before pause and follow-up',
      runId,
      continuous: true,
      onEvent: (event) => events.push(event),
    })

    // Wave 1: deliver a checkpoint, then ask_user and pause() while question is pending
    const wave1Promise = orch.start()
    try {
      await waitForCondition(
        () => shellDriver.latestSession('a0') !== undefined,
        5_000,
        'wave 1 a0 started',
      )
      const mcpUrl1 = orch.getMcpBaseUrl()!
      await callMcpTool(mcpUrl1, 'a0', runId, 'propose_solution', {
        summary: 'Wave 1 delivered baseline.',
      })
      shellDriver.latestSession('a0')!.finishTurn('Delivered wave 1.')
      await waitForCondition(
        () => events.some((e) => e.type === 'deliverable_ready'),
        5_000,
        'wave 1 deliverable ready',
      )

      await orch.sendHumanMessage('Explore phase 2 options')
      await waitForCondition(
        () => shellDriver.latestSession('a0')!.prompts.length >= 2,
        5_000,
        'a0 turn 2 started',
      )
      const qPausedRes = await callMcpTool(mcpUrl1, 'a0', runId, 'ask_user', {
        question: 'Should phase 2 migrate existing rows?',
      })
      const qPausedId = z
        .object({ question_id: z.string() })
        .parse(parseRpcToolPayload(qPausedRes)).question_id
      shellDriver.latestSession('a0')!.finishTurn('Waiting for migration preference.')
      await waitForCondition(
        () => store.getAgent('a0')?.status === 'sleeping',
        5_000,
        'a0 sleeping on pending question',
      )
      expect(store.getPendingUserQuestion(runId)?.id).toBe(qPausedId)

      // pause() on a delivered continuous run marks run completed AND dismisses the pending question
      await orch.pause('Paused after wave 1 deliverable')
      const wave1Result = await wave1Promise
      expect(wave1Result.run.status).toBe('completed')
      expect(store.getPendingUserQuestion(runId)).toBeNull()
      expect(store.getUserQuestion(qPausedId)?.status).toBe('dismissed')
      expect(orch.isLeadWaitingHuman()).toBe(false)

      // Also inject a stale pending question directly into the completed DB to verify followUp() itself clears it
      const { question: staleQuestion } = store.createUserQuestion({
        runId,
        agentId: 'a0',
        question: 'Stale pending question from prior completed run?',
      })
      expect(store.getPendingUserQuestion(runId)?.id).toBe(staleQuestion.id)

      // Wave 2: followUp() must dismiss the stale pending question AND allow a0 to wake after child completes
      const wave2Promise = orch.followUp('Spawn child to verify phase 2')
      try {
        await waitForCondition(
          () => (shellDriver.sessionsByAgent.get('a0')?.length ?? 0) >= 2,
          5_000,
          'wave 2 a0 launched',
        )
        expect(store.getPendingUserQuestion(runId)).toBeNull()
        expect(store.getUserQuestion(staleQuestion.id)?.status).toBe('dismissed')

        const mcpUrl2 = orch.getMcpBaseUrl()!
        const a0Wave2 = shellDriver.latestSession('a0')!
        await callMcpTool(mcpUrl2, 'a0', runId, 'spawn_children', {
          children: [{ hypothesis: 'Check migration script', angle: 'Schema verification' }],
        })
        a0Wave2.finishTurn('Waiting for child a1.')

        const getChildSession = () =>
          piDriver.latestSession('a1') ?? shellDriver.latestSession('a1')
        await waitForCondition(() => getChildSession() !== undefined, 5_000, 'wave 2 a1 started')
        await waitForCondition(
          () => store.getAgent('a0')?.status === 'sleeping',
          5_000,
          'wave 2 a0 sleeping',
        )

        await callMcpTool(mcpUrl2, 'a1', runId, 'post_message', {
          channel: 'findings',
          body: 'Migration script verified idempotent.',
        })
        await callMcpTool(mcpUrl2, 'a1', runId, 'complete_branch', {
          summary: 'Verified migration script',
        })
        getChildSession()!.finishTurn('Child done.')

        // a0 MUST wake cleanly when child completes (proving no stale pending question wedged scheduleAgentWake)
        await waitForCondition(
          () => a0Wave2.prompts.length >= 2,
          5_000,
          'wave 2 a0 woken after child completion',
        )

        await orch.cancel('wave 2 done')
        await wave2Promise
      } finally {
        await orch.cancel('wave 2 cleanup').catch(() => {})
        await wave2Promise.catch(() => {})
      }
    } finally {
      await orch.cancel('wave 1 cleanup').catch(() => {})
      await wave1Promise.catch(() => {})
    }
  })

  it('rejects questionSelection targeting global or whiteboard slash commands without dismissing the pending question', async () => {
    const dir = makeTempDir('sprawl-conv-qsel-global-')
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const detection = await detectWorkspace(dir)
    const workspaceManager = createWorkspaceManager({
      runId: 'run-qsel-global',
      detection,
    })
    const shellDriver = createControlledDriver({ kind: 'shell', supportLiveSteer: false })
    const piDriver = createControlledDriver({ kind: 'pi', supportLiveSteer: false })
    const orch = createSwarmOrchestrator({
      runId: 'run-qsel-global',
      prompt: 'Check global questionSelection validation',
      store,
      workspaceManager,
      config: makeConfig(),
      drivers: new Map<HarnessProfile['harness'], CliDriver>([
        ['shell', shellDriver.driver],
        ['pi', piDriver.driver],
      ]),
      continuous: true,
    })

    const runPromise = orch.start()
    try {
      await waitForCondition(
        () => shellDriver.latestSession('a0') !== undefined,
        5_000,
        'a0 started',
      )
      const mcpUrl = orch.getMcpBaseUrl()!
      const runId = orch.getRunId()!
      const res = await callMcpTool(mcpUrl, 'a0', runId, 'ask_user', {
        question: 'Select strategy?',
        options: [{ label: 'Alpha' }, { label: 'Beta' }],
      })
      const qId = z.object({ question_id: z.string() }).parse(parseRpcToolPayload(res)).question_id
      shellDriver.latestSession('a0')!.finishTurn('Waiting on user choice.')
      await waitForCondition(
        () => store.getAgent('a0')?.status === 'sleeping',
        5_000,
        'a0 sleeping on pending question',
      )

      // target: 'global' + questionSelection must reject BEFORE dismissing pending question
      await expect(
        orch.sendHumanMessage('Alpha', {
          target: 'global',
          questionSelection: { questionId: qId, optionIndex: 1, label: 'Alpha' },
        }),
      ).rejects.toThrow(/must target Lead agent a0/i)
      expect(store.getPendingUserQuestion(runId)?.id).toBe(qId)

      // Whiteboard slash command + questionSelection must also reject BEFORE dismissing pending question
      await expect(
        orch.sendHumanMessage('/dead-end Avoid beta', {
          questionSelection: { questionId: qId, optionIndex: 1, label: 'Alpha' },
        }),
      ).rejects.toThrow(/must target Lead agent a0/i)
      expect(store.getPendingUserQuestion(runId)?.id).toBe(qId)

      await orch.cancel('done')
      await runPromise
    } finally {
      await orch.cancel('cleanup').catch(() => {})
      await runPromise.catch(() => {})
    }
  })
})
