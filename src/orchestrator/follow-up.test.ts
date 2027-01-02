import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AsyncEventQueue,
  isRecord,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
  type CliDriver,
  type HarnessKind,
} from '@/adapters/driver'
import { projectStoreChannels } from '@/cli/tui-projection'
import type { ResolvedRunConfig } from '@/config/loader'
import {
  createSwarmOrchestrator,
  OrchestratorError,
  type OrchestratorEvent,
  type SwarmOrchestrator,
} from '@/orchestrator/index'
import { SprawlStore } from '@/store/index'
import { detectWorkspace } from '@/workspace/detect'
import { createWorkspaceManager } from '@/workspace/manager'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []
const activeOrchestrators: SwarmOrchestrator[] = []

async function waitForFollowUpCondition(
  predicate: () => boolean,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error('Timed out waiting for followUp solo-grind condition')
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initTempGitRepo(): string {
  const dir = makeTempDir('sprawl-followup-repo-')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@sprawl.local'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Sprawl Test'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'app.txt'), 'initial\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
  return dir
}

function makeConfig(overrides: Partial<ResolvedRunConfig> = {}): ResolvedRunConfig {
  const profiles = {
    'agy-high': { name: 'agy-high', harness: 'agy' as const, model: 'gemini-pro', effort: 'high' },
    'pi-default': {
      name: 'pi-default',
      harness: 'pi' as const,
      model: 'claude-sonnet',
      thinking: 'high',
    },
  }
  return {
    branchFactor: 2,
    maxDepth: 2,
    maxAgents: 10,
    maxConcurrent: 2,
    workspaceMode: 'auto',
    theme: 'auto',
    sandbox: false,
    headless: true,
    profiles,
    pool: {
      source: 'config',
      profiles: [profiles['agy-high'], profiles['pi-default']],
      allProfiles: profiles,
    },
    sources: {},
    ...overrides,
  }
}

async function callMcpTool(
  endpointUrl: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const client = new Client({ name: 'sprawl-followup-test', version: '0.1.0' })
  const transport = new StreamableHTTPClientTransport(new URL(endpointUrl))
  await client.connect(transport)
  try {
    const result = await client.callTool({ name, arguments: args })
    const rawContent = Array.isArray(result.content) ? result.content : []
    const first = rawContent[0]
    const text = isRecord(first) && typeof first['text'] === 'string' ? first['text'] : '{}'
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : {}
  } finally {
    await transport.close().catch(() => {})
    await client.close().catch(() => {})
  }
}

interface FakeAgentContext {
  readonly options: AgentStartOptions
  readonly queue: AsyncEventQueue<AgentTurnEvent>
  readonly mcpCall: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>
}

function createScriptedDriver(
  kind: HarnessKind,
  onStart: (ctx: FakeAgentContext) => Promise<void> | void,
  onTurn?: (ctx: FakeAgentContext, message: string) => Promise<void> | void,
): CliDriver {
  return {
    kind,
    async checkAvailable() {
      return { available: true }
    },
    async start(options): Promise<AgentSessionHandle> {
      const queue = new AsyncEventQueue<AgentTurnEvent>()
      const sessionId = options.resumeSessionId ?? `${kind}-sess-${options.agentId}`
      const ctx: FakeAgentContext = {
        options,
        queue,
        mcpCall: (name, args) => callMcpTool(options.mcpEndpointUrl, name, args),
      }
      queue.push({ type: 'session', sessionId })
      void Promise.resolve(onStart(ctx)).catch((err: unknown) => {
        queue.push({ type: 'error', text: err instanceof Error ? err.message : String(err) })
        queue.push({ type: 'exit', exitCode: 1 })
        queue.close()
      })
      return {
        pid: undefined,
        sessionId,
        async sendTurn(message: string) {
          if (onTurn !== undefined) {
            await onTurn(ctx, message)
          } else {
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
}

async function runBudgetFollowUpDriverScript(ctx: FakeAgentContext): Promise<void> {
  const { agentId, initialPrompt } = ctx.options
  if (agentId === 'a0') {
    if (initialPrompt.includes('Wave 3 explicit budget sprawl')) {
      await ctx.mcpCall('spawn_children', {
        children: [
          {
            hypothesis: 'Zero-allocation batching pipeline for extreme load',
            angle: 'Throughput saturation benchmark',
          },
        ],
      })
      ctx.queue.push({ type: 'turn_complete' })
      return
    }
    if (initialPrompt.includes('Wave 2 needs sprawl')) {
      await ctx.mcpCall('spawn_children', {
        children: [
          {
            hypothesis: 'Targeted follow-up branch after budget top-up',
            angle: 'Post-cap specialist verification',
          },
        ],
      })
      ctx.queue.push({ type: 'turn_complete' })
      return
    }
    // Wave 1 spawns 2 children (a0 + a1 + a2 = 3 === maxAgents)
    await ctx.mcpCall('spawn_children', {
      children: [
        {
          hypothesis: 'Initial memory profiling investigation',
          angle: 'Heap allocation flamegraph',
        },
        {
          hypothesis: 'Initial network latency tracing',
          angle: 'TCP socket queue diagnostics',
        },
      ],
    })
    ctx.queue.push({ type: 'turn_complete' })
    return
  }
  if (agentId === 'a1' || agentId === 'a2') {
    await ctx.mcpCall('post_message', {
      channel: 'findings',
      body: `Wave 1 finding from ${agentId}`,
    })
    await ctx.mcpCall('complete_branch', { summary: `${agentId} completed wave 1` })
    ctx.queue.push({ type: 'turn_complete' })
    return
  }
  if (agentId === 'a3') {
    await ctx.mcpCall('post_message', {
      channel: 'findings',
      body: 'Follow-up finding from a3 after auto budget top-up',
    })
    await ctx.mcpCall('complete_branch', { summary: 'a3 completed wave 2' })
    ctx.queue.push({ type: 'turn_complete' })
    return
  }
  if (agentId === 'a4') {
    await ctx.mcpCall('post_message', {
      channel: 'findings',
      body: 'Follow-up finding from a4 after explicit addAgents top-up',
    })
    await ctx.mcpCall('complete_branch', { summary: 'a4 completed wave 3' })
    ctx.queue.push({ type: 'turn_complete' })
    return
  }
  ctx.queue.push({ type: 'turn_complete' })
}

async function runLifecycleFollowUpOnTurn(ctx: FakeAgentContext, message: string): Promise<void> {
  if (ctx.options.agentId === 'a0' && message.includes('All child branches')) {
    writeFileSync(join(ctx.options.workspacePath, 'app.txt'), 'wave-3-child-specialist\n', 'utf8')
    await ctx.mcpCall('propose_solution', {
      summary: 'Follow-up 2 child wave specialist solution for Y',
    })
  }
  ctx.queue.push({ type: 'turn_complete' })
}

async function runBudgetFollowUpOnTurn(ctx: FakeAgentContext, message: string): Promise<void> {
  if (ctx.options.agentId === 'a0' && message.includes('All child branches')) {
    if (message.includes('a4')) {
      await ctx.mcpCall('propose_solution', {
        summary: 'Follow-up winner after explicit addAgents top-up',
      })
    } else if (message.includes('a3')) {
      await ctx.mcpCall('propose_solution', {
        summary: 'Follow-up winner after auto budget top-up',
      })
    } else {
      await ctx.mcpCall('propose_solution', { summary: 'Wave 1 winner at cap' })
    }
  }
  ctx.queue.push({ type: 'turn_complete' })
}

afterEach(async () => {
  while (activeOrchestrators.length > 0) {
    const orch = activeOrchestrators.pop()
    await orch?.cancel('test cleanup').catch(() => {})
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

describe('orchestrator/follow-up stateful lifecycle', () => {
  it('reopens a completed a0 run, resumes cli_session_id with prior #findings, supports direct follow-up reply AND child-wave sprawl, and updates SPRAWL_REPORT.md + branch', async () => {
    const repoDir = initTempGitRepo()
    const detection = await detectWorkspace(repoDir)
    const wm = createWorkspaceManager({ runId: 'followup-lifecycle', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const seenStarts: Array<{
      readonly agentId: string
      readonly resumeSessionId: string | undefined
      readonly prompt: string
    }> = []

    const driverScript = async (ctx: FakeAgentContext): Promise<void> => {
      const { agentId, resumeSessionId, initialPrompt, workspacePath } = ctx.options
      seenStarts.push({ agentId, resumeSessionId, prompt: initialPrompt })

      if (agentId === 'a0') {
        if (resumeSessionId === undefined) {
          // Wave 1: frame, post finding, propose initial answer directly
          writeFileSync(join(workspacePath, 'app.txt'), 'wave-1-solution\n', 'utf8')
          await ctx.mcpCall('post_message', {
            channel: 'findings',
            body: 'Wave 1 baseline measurement: 42ms p99 latency.',
          })
          await ctx.mcpCall('propose_solution', {
            summary: 'Wave 1 initial solution',
          })
          ctx.queue.push({ type: 'turn_complete' })
          return
        }

        if (initialPrompt.includes('dig deeper into X')) {
          // Follow-up 1: reply/revise directly using saved cli_session_id + prior #findings
          writeFileSync(join(workspacePath, 'app.txt'), 'wave-2-direct-followup\n', 'utf8')
          await ctx.mcpCall('post_message', {
            channel: 'findings',
            body: 'Follow-up 1 direct revision: 28ms p99 latency.',
          })
          await ctx.mcpCall('propose_solution', {
            summary: 'Follow-up 1 direct revision for X',
          })
          ctx.queue.push({ type: 'turn_complete' })
          return
        }

        if (initialPrompt.includes('spawn specialists for Y')) {
          // Follow-up 2: spawn a targeted child wave (a1, a2)
          await ctx.mcpCall('spawn_children', {
            children: [
              {
                hypothesis: 'SIMD vectorized kernel for Y bottleneck',
                angle: 'Low-level instruction scheduling',
              },
              {
                hypothesis: 'Lock-free ring allocator for Y contention',
                angle: 'Concurrency architecture redesign',
              },
            ],
          })
          ctx.queue.push({ type: 'turn_complete' })
          return
        }
      }

      if (agentId === 'a1') {
        await ctx.mcpCall('post_message', {
          channel: 'findings',
          body: 'Specialist a1 cut Y latency to 11ms.',
        })
        await ctx.mcpCall('complete_branch', { summary: 'Specialist a1 finished Y optimization' })
        ctx.queue.push({ type: 'turn_complete' })
        return
      }

      if (agentId === 'a2') {
        await ctx.mcpCall('post_message', {
          channel: 'findings',
          body: 'Specialist a2 confirmed lock-free queue stability.',
        })
        await ctx.mcpCall('complete_branch', { summary: 'Specialist a2 finished verification' })
        ctx.queue.push({ type: 'turn_complete' })
        return
      }

      ctx.queue.push({ type: 'text', text: 'Secondary track finished.' })
      ctx.queue.push({ type: 'turn_complete' })
    }

    const drivers = new Map<HarnessKind, CliDriver>([
      ['agy', createScriptedDriver('agy', driverScript, runLifecycleFollowUpOnTurn)],
      ['pi', createScriptedDriver('pi', driverScript, runLifecycleFollowUpOnTurn)],
    ])

    const config = makeConfig({
      maxDepth: 2,
      maxAgents: 8,
    })

    const events: OrchestratorEvent[] = []
    const orch = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers,
      config,
      prompt: 'Optimize request latency',
      runId: 'followup-lifecycle',
      watchdog: { intervalMs: 50 },
      onEvent: (ev) => events.push(ev),
    })
    activeOrchestrators.push(orch)

    // Wave 1 completes directly to accepted
    const res1 = await orch.start()
    expect(res1.outcome).toBe('accepted')
    expect(res1.run.status).toBe('completed')
    expect(res1.winnerAgent?.id).toBe('a0')
    expect(store.getAgent('a0')?.cliSessionId).toBe('agy-sess-a0')
    expect(readFileSync(res1.reportPath!, 'utf8')).toContain('Wave 1 initial solution')
    expect(orch.getMcpBaseUrl()).toBeNull() // closed on teardown

    // Follow-up 1: direct reply from a0 with saved cli_session_id & #findings intact
    const res2 = await orch.followUp('dig deeper into X')
    expect(res2.outcome).toBe('accepted')
    expect(res2.run.status).toBe('completed')
    expect(res2.winnerProposal?.summary).toBe('Follow-up 1 direct revision for X')

    const followUp1Start = seenStarts.find(
      (entry) => entry.agentId === 'a0' && entry.prompt.includes('dig deeper into X'),
    )
    expect(followUp1Start).toBeDefined()
    expect(followUp1Start?.resumeSessionId).toBe('agy-sess-a0')
    expect(followUp1Start?.prompt).toContain('Wave 1 baseline measurement')
    expect(followUp1Start?.prompt).toContain('Wave 1 initial solution')

    // Verify user follow-up message recorded ONCE on #root (not duplicated to #global)
    const globalChannel = store.getChannelByName('followup-lifecycle', '#global')!
    const rootChannel = store.getChannelByName('followup-lifecycle', '#root')!
    expect(
      store
        .listChannelMessages('followup-lifecycle', globalChannel.id)
        .some((m) => m.body === 'dig deeper into X' && m.senderLabel === 'human'),
    ).toBe(false)
    expect(
      store
        .listChannelMessages('followup-lifecycle', rootChannel.id)
        .filter((m) => m.body === 'dig deeper into X' && m.senderLabel === 'human'),
    ).toHaveLength(1)

    // Verify updated SPRAWL_REPORT.md and updated git promotion branch
    const report2 = readFileSync(res2.reportPath!, 'utf8')
    expect(report2).toContain('Follow-up 1 direct revision for X')
    expect(report2).toContain('Wave 1 baseline measurement')
    expect(report2).toContain('Follow-up 1 direct revision: 28ms')
    const promotedWave2 = execFileSync('git', ['show', 'sprawl/followup-lifecycle:app.txt'], {
      cwd: repoDir,
      encoding: 'utf8',
    })
    expect(promotedWave2.trim()).toBe('wave-2-direct-followup')

    // Follow-up 2: a0 spawns a child specialist wave -> synthesizes & completes cleanly with updated report
    const res3 = await orch.followUp('spawn specialists for Y')
    expect(res3.outcome).toBe('accepted')
    expect(res3.run.status).toBe('completed')
    expect(res3.winnerAgent?.id).toBe('a0')
    expect(res3.winnerProposal?.summary).toBe('Follow-up 2 child wave specialist solution for Y')
    expect(readFileSync(res3.reportPath!, 'utf8')).toContain('Specialist a1 cut Y latency to 11ms')
    const promotedWave3 = execFileSync('git', ['show', 'sprawl/followup-lifecycle:app.txt'], {
      cwd: repoDir,
      encoding: 'utf8',
    })
    expect(promotedWave3.trim()).toBe('wave-3-child-specialist')
    expect(events.some((ev) => ev.type === 'run_started' && ev.followUp === true)).toBe(true)
  })

  it('reuses freed live slots across follow-up waves without inflating max_agents and supports explicit addAgents', async () => {
    const workDir = makeTempDir('sprawl-followup-budget-')
    const detection = await detectWorkspace(workDir)
    const wm = createWorkspaceManager({ runId: 'followup-cap', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const drivers = new Map<HarnessKind, CliDriver>([
      ['agy', createScriptedDriver('agy', runBudgetFollowUpDriverScript, runBudgetFollowUpOnTurn)],
      ['pi', createScriptedDriver('pi', runBudgetFollowUpDriverScript, runBudgetFollowUpOnTurn)],
    ])

    const config = makeConfig({
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 3, // Saturated while Wave 1 runs (a0, a1, a2), then a1/a2 complete and free their slots
    })

    const orch = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers,
      config,
      prompt: 'Hit max_agents then follow up',
      runId: 'followup-cap',
      watchdog: { intervalMs: 50 },
    })
    activeOrchestrators.push(orch)

    const res1 = await orch.start()
    expect(res1.outcome).toBe('accepted')
    expect(store.countAgents('followup-cap')).toBe(3)
    expect(store.countActiveAgents('followup-cap')).toBe(0)
    expect(store.getRun('followup-cap')?.maxAgents).toBe(3)

    // Completed Wave 1 children freed their slots, so Wave 2 spawns fresh monotonic a3 without inflating maxAgents
    const res2 = await orch.followUp('Wave 2 needs sprawl')
    expect(res2.outcome).toBe('accepted')
    expect(store.getAgent('a3')).not.toBeNull()
    expect(res2.winnerAgent?.id).toBe('a0')
    expect(res2.winnerProposal?.summary).toBe('Follow-up winner after auto budget top-up')
    expect(store.getRun('followup-cap')?.maxAgents).toBe(3)

    // Explicit addAgents (+4 -> maxAgents = 7)
    const res3 = await orch.followUp('Wave 3 explicit budget sprawl', { addAgents: 4 })
    expect(res3.outcome).toBe('accepted')
    expect(store.getAgent('a4')).not.toBeNull()
    expect(res3.winnerAgent?.id).toBe('a0')
    expect(res3.winnerProposal?.summary).toBe('Follow-up winner after explicit addAgents top-up')
    expect(store.getRun('followup-cap')?.maxAgents).toBe(7)
    expect(store.countAgents('followup-cap')).toBe(5)
  })

  it('creates a synthesis a0 seeded with prior #findings, #dead-ends, and winning summary on legacy --no-lead completed runs', async () => {
    const workDir = makeTempDir('sprawl-followup-nolead-')
    const detection = await detectWorkspace(workDir)
    const wm = createWorkspaceManager({ runId: 'legacy-nolead', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    // Simulate a legacy completed --no-lead run (a1, a2 only — no a0)
    const { run, channels } = store.createRun({
      id: 'legacy-nolead',
      prompt: 'Design distributed rate limiter',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: workDir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 2,
      maxConcurrent: 2,
      verifyCmd: 'true',
      verifyMode: 'pass-fail',
    })
    const ws1 = await wm.createRootWorkspace('a1')
    store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Token bucket with Redis Lua',
      angle: 'Centralized atomic counter',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'completed',
      workspacePath: ws1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a2',
      runId: run.id,
      depth: 0,
      hypothesis: 'Gossip sliding window',
      angle: 'Decentralized CRDT',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'cancelled',
      workspacePath: join(wm.directories.sandboxesDir, 'a2'),
      scopedChannelId: channels.rootScoped.id,
    })
    store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: 'a1',
      senderLabel: 'a1',
      body: 'Lua script keeps burst drift below 0.5% at 50k RPS.',
    })
    store.postChannelMessage({
      runId: run.id,
      channelId: channels.deadEnds.id,
      senderAgentId: 'a2',
      senderLabel: 'a2',
      body: 'Gossip window exceeded 4s convergence lag under partitions.',
    })
    const prevWinner = store.createProposal({
      runId: run.id,
      agentId: 'a1',
      summary: 'Redis Lua token bucket architecture',
    })
    store.recordProposalVerifierResult(prevWinner.id, { exitCode: 0, output: 'ok' })
    store.setRunWinnerProposal(run.id, prevWinner.id)
    store.updateRunStatus(run.id, 'completed')

    let capturedPrompt = ''
    const driver = createScriptedDriver('agy', async (ctx) => {
      if (ctx.options.agentId === 'a0') {
        capturedPrompt = ctx.options.initialPrompt
        writeFileSync(join(ctx.options.workspacePath, 'followup.md'), '# Updated Plan\n', 'utf8')
        await ctx.mcpCall('propose_solution', {
          summary: 'Synthesis a0 added multi-region failover guidance',
          artifacts: ['followup.md'],
        })
        ctx.queue.push({ type: 'turn_complete' })
      }
    })

    const orch = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([
        ['agy', driver],
        ['pi', driver],
      ]),
      config: makeConfig({ maxAgents: 2 }),
      runId: 'legacy-nolead',
      resume: true,
      watchdog: { intervalMs: 50 },
    })
    activeOrchestrators.push(orch)

    const result = await orch.followUp('Add multi-region failover recommendations')
    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(result.winnerProposal?.summary).toBe('Synthesis a0 added multi-region failover guidance')
    expect(capturedPrompt).toContain('Design distributed rate limiter')
    expect(capturedPrompt).toContain('Redis Lua token bucket architecture')
    expect(capturedPrompt).toContain('Lua script keeps burst drift below 0.5%')
    expect(capturedPrompt).toContain('Gossip window exceeded 4s convergence lag')
    expect(capturedPrompt).toContain('Add multi-region failover recommendations')
    // Legacy run had 2 terminal agents (a1 completed, a2 cancelled) so new a0 fits within maxAgents=2
    expect(store.getRun('legacy-nolead')?.maxAgents).toBe(2)
    expect(store.countAgents('legacy-nolead')).toBe(3)
    const followUpStartedEvents = store.listEvents('legacy-nolead', { kind: 'follow_up_started' })
    expect(followUpStartedEvents).toHaveLength(1)
    expect(followUpStartedEvents[0]?.payload['existingProposalIds']).toEqual([prevWinner.id])
    expect(existsSync(result.reportPath!)).toBe(true)
  })

  it('reopens cancelled/failed runs even after workspace cleanup and validates error preconditions', async () => {
    const workDir = makeTempDir('sprawl-followup-cancelled-')
    const detection = await detectWorkspace(workDir)
    const wm = createWorkspaceManager({ runId: 'cancelled-run', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'cancelled-run',
      prompt: 'Analyze failure modes',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: workDir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
      verifyCmd: 'true',
      verifyMode: 'pass-fail',
    })
    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Frame problem',
      angle: 'Lead',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'cancelled',
      cliSessionId: 'saved-cancelled-sess',
      workspacePath: join(wm.directories.sandboxesDir, 'a0'), // intentionally missing on disk
      scopedChannelId: channels.rootScoped.id,
    })
    store.updateRunStatus(run.id, 'cancelled')

    let resumedSession: string | undefined
    const driver = createScriptedDriver('agy', async (ctx) => {
      resumedSession = ctx.options.resumeSessionId
      await ctx.mcpCall('propose_solution', {
        summary: 'Recovered from cancelled run via follow-up',
      })
      ctx.queue.push({ type: 'turn_complete' })
    })

    const orch = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([
        ['agy', driver],
        ['pi', driver],
      ]),
      config: makeConfig(),
      runId: 'cancelled-run',
      resume: true,
      watchdog: { intervalMs: 50 },
    })
    activeOrchestrators.push(orch)

    await expect(orch.followUp('   ')).rejects.toMatchObject({
      name: 'OrchestratorError',
      code: 'INVALID_CONFIG',
    })
    await expect(orch.followUp('valid prompt', { addAgents: 0 })).rejects.toMatchObject({
      name: 'OrchestratorError',
      code: 'INVALID_CONFIG',
    })

    const res = await orch.followUp('Retry with focused constraints')
    expect(res.outcome).toBe('accepted')
    expect(resumedSession).toBe('saved-cancelled-sess')
    expect(res.winnerProposal?.summary).toBe('Recovered from cancelled run via follow-up')

    // Missing run throws RUN_NOT_FOUND
    const missingOrch = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([['agy', driver]]),
      config: makeConfig(),
      runId: 'does-not-exist',
    })
    await expect(missingOrch.followUp('hello')).rejects.toThrow(OrchestratorError)
  })

  it('preserves FollowUpOptions (promotionStrategy and outputDir) across triggerImmediateResolution on win', async () => {
    const repoDir = initTempGitRepo()
    const customOutDir = makeTempDir('sprawl-followup-out-')
    const detection = await detectWorkspace(repoDir)
    const wm = createWorkspaceManager({ runId: 'followup-opts', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const driver = createScriptedDriver('agy', async (ctx) => {
      if (ctx.options.resumeSessionId === undefined) {
        writeFileSync(join(ctx.options.workspacePath, 'app.txt'), 'wave-1-branch\n', 'utf8')
        await ctx.mcpCall('propose_solution', { summary: 'Wave 1 branch win' })
      } else {
        writeFileSync(join(ctx.options.workspacePath, 'app.txt'), 'wave-2-patched\n', 'utf8')
        await ctx.mcpCall('propose_solution', { summary: 'Wave 2 patch + export win' })
      }
      ctx.queue.push({ type: 'turn_complete' })
    })

    const orch = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([
        ['agy', driver],
        ['pi', driver],
      ]),
      config: makeConfig(),
      prompt: 'Verify follow-up promotion options',
      runId: 'followup-opts',
      watchdog: { intervalMs: 50 },
    })
    activeOrchestrators.push(orch)

    const res1 = await orch.start()
    expect(res1.outcome).toBe('accepted')
    expect(res1.promotion?.mode).toBe('repo')
    if (res1.promotion?.mode === 'repo') {
      expect(res1.promotion.strategy).toBe('branch')
    }
    expect(readFileSync(join(repoDir, 'app.txt'), 'utf8').trim()).toBe('initial')

    const res2 = await orch.followUp('Apply as patch and export report', {
      promotionStrategy: 'patch',
      outputDir: customOutDir,
    })
    expect(res2.outcome).toBe('accepted')
    expect(res2.promotion?.mode).toBe('repo')
    if (res2.promotion?.mode === 'repo') {
      expect(res2.promotion.strategy).toBe('patch')
      expect(res2.promotion.patchApplied).toBe(true)
      expect(res2.promotion.exportedReportPath).toBe(join(customOutDir, 'SPRAWL_REPORT.md'))
    }
    expect(existsSync(join(customOutDir, 'SPRAWL_REPORT.md'))).toBe(true)
    expect(readFileSync(join(repoDir, 'app.txt'), 'utf8').trim()).toBe('wave-2-patched')
  })

  it('rejects non-terminal runs (running and paused_human) with INVALID_STATE without cancelling active agents', async () => {
    for (const activeStatus of ['running', 'paused_human'] as const) {
      const workDir = makeTempDir(`sprawl-followup-${activeStatus}-`)
      const detection = await detectWorkspace(workDir)
      const runId = `active-${activeStatus}`
      const wm = createWorkspaceManager({ runId, detection })
      await wm.init()
      const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
      openStores.push(store)

      const { run, channels } = store.createRun({
        id: runId,
        prompt: 'Active run should reject follow-up',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
        rootPath: workDir,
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
        angle: 'Coord',
        profileName: 'agy-high',
        harness: 'agy',
        status: 'sleeping',
        workspacePath: join(wm.directories.sandboxesDir, 'a0'),
        scopedChannelId: channels.rootScoped.id,
      })
      store.createAgent({
        id: 'a1',
        runId: run.id,
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Active worker',
        angle: 'Angle',
        profileName: 'pi-default',
        harness: 'pi',
        status: 'running',
        workspacePath: join(wm.directories.sandboxesDir, 'a1'),
        scopedChannelId: channels.rootScoped.id,
      })
      if (activeStatus === 'paused_human') {
        store.updateRunStatus(run.id, 'paused_human')
      }

      const driver = createScriptedDriver('agy', (ctx) => {
        ctx.queue.push({ type: 'turn_complete' })
      })
      const orch = createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([
          ['agy', driver],
          ['pi', driver],
        ]),
        config: makeConfig(),
        runId,
        resume: true,
      })
      activeOrchestrators.push(orch)

      await expect(orch.followUp('Do not corrupt active run')).rejects.toMatchObject({
        name: 'OrchestratorError',
        code: 'INVALID_STATE',
      })
      expect(store.getRun(run.id)?.status).toBe(activeStatus)
      expect(store.getAgent('a1')?.status).toBe('running')
    }
  })

  it('preserves live updateGuardrails() edits (maxConcurrent, maxAgents, maxTimeMs, maxCost, and null sentinels) in SQLite and SwarmWatchdog across in-session follow-ups', async () => {
    const workDir = makeTempDir('sprawl-followup-guardrails-')
    const detection = await detectWorkspace(workDir)
    const wm = createWorkspaceManager({ runId: 'followup-guardrails', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    let currentMs = 1_000
    let observedWave2MaxConcurrent = -1
    const events: OrchestratorEvent[] = []
    let orchRef: SwarmOrchestrator | undefined

    const driver = createScriptedDriver('agy', async (ctx) => {
      if (ctx.options.resumeSessionId === undefined) {
        await ctx.mcpCall('propose_solution', { summary: 'Wave 1 done' })
        ctx.queue.push({ type: 'turn_complete' })
        return
      }
      if (ctx.options.initialPrompt.includes('Wave 2 cleared caps')) {
        observedWave2MaxConcurrent = orchRef?.getSnapshot().maxConcurrent ?? -1
        // Advance far beyond initial 500ms maxTimeMs; cleared null cap must prevent max_time violation
        currentMs += 10_000
        await new Promise((resolve) => setTimeout(resolve, 40))
        await ctx.mcpCall('propose_solution', { summary: 'Wave 2 survived beyond old maxTimeMs' })
        ctx.queue.push({ type: 'turn_complete' })
        return
      }
      if (ctx.options.initialPrompt.includes('Wave 3 tight time cap')) {
        // Stay busy while clock crosses the newly-configured 200ms maxTimeMs cap
        currentMs += 500
        await new Promise((resolve) => setTimeout(resolve, 120))
        ctx.queue.push({ type: 'turn_complete' })
      }
    })

    const orch = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([
        ['agy', driver],
        ['pi', driver],
      ]),
      config: makeConfig({
        maxConcurrent: 2,
        maxAgents: 10,
        maxTimeMs: 500,
        maxCost: 1.5,
      }),
      prompt: 'Test live guardrail persistence',
      runId: 'followup-guardrails',
      nowMs: () => currentMs,
      watchdog: { intervalMs: 15 },
      onEvent: (ev) => events.push(ev),
    })
    orchRef = orch
    activeOrchestrators.push(orch)

    const res1 = await orch.start()
    expect(res1.outcome).toBe('accepted')

    // Simulate live [c] Config edits during post-completion: raise maxConcurrent, lower maxAgents, clear maxTimeMs & maxCost to null
    orch.updateGuardrails({
      maxConcurrent: 5,
      maxAgents: 8,
      maxTimeMs: null,
      maxCost: null,
    })

    const res2 = await orch.followUp('Wave 2 cleared caps')
    expect(res2.outcome).toBe('accepted')
    expect(observedWave2MaxConcurrent).toBe(5)
    expect(events.some((ev) => ev.type === 'cap_reached' && ev.cap === 'max_time')).toBe(false)

    const afterWave2 = store.getRun('followup-guardrails')!
    expect(afterWave2.maxConcurrent).toBe(5)
    expect(afterWave2.maxAgents).toBe(8)
    expect(afterWave2.config['maxTimeMs']).toBeNull()
    expect(afterWave2.config['maxCost']).toBeNull()

    // Now set explicit tighter caps via [c] Config and verify fresh SwarmWatchdog enforces them in Wave 3
    orch.updateGuardrails({
      maxConcurrent: 3,
      maxTimeMs: 200,
      maxCost: 4.5,
    })

    const res3 = await orch.followUp('Wave 3 tight time cap')
    expect(res3.outcome).toBe('caps_exhausted')
    expect(events.some((ev) => ev.type === 'cap_reached' && ev.cap === 'max_time')).toBe(true)

    const afterWave3 = store.getRun('followup-guardrails')!
    expect(afterWave3.maxConcurrent).toBe(3)
    expect(afterWave3.config['maxTimeMs']).toBe(200)
    expect(afterWave3.config['maxCost']).toBe(4.5)
  })

  it('routes follow-up ("why fail?") directly to a0, posts follow-up once in Channel, and finalizes directly to accepted outcome', async () => {
    const workDir = makeTempDir('sprawl-followup-direct-result-')
    const detection = await detectWorkspace(workDir)
    const wm = createWorkspaceManager({ runId: 'followup-why-fail', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    // Seed a failed run with a0
    const { run, channels } = store.createRun({
      id: 'followup-why-fail',
      prompt: 'Redesign all 22 3D models and render every preview PNG',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: workDir,
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 3,
    })
    const a0Ws = await wm.createRootWorkspace('a0')
    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Frame problem and synthesize',
      angle: 'Root lead',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'completed',
      workspacePath: a0Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.updateRunStatus(run.id, 'failed')

    let a0FollowUpPrompt = ''
    let a0TurnIndex = 0

    const driverScript = async (ctx: FakeAgentContext): Promise<void> => {
      const { agentId, initialPrompt } = ctx.options
      if (agentId === 'a0') {
        a0FollowUpPrompt = initialPrompt
        a0TurnIndex += 1
        await ctx.mcpCall('post_message', {
          channel: 'scoped',
          body: 'The prior run failed because a0 hit its depth-0 turn budget during cohort coordination.',
        })
        await ctx.mcpCall('propose_solution', {
          summary:
            'Prior run failed because watchdog triggered turn_budget_exceeded on depth-0 lead a0.',
        })
        ctx.queue.push({ type: 'turn_complete' })
      }
    }

    const orch = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([
        ['agy', createScriptedDriver('agy', driverScript)],
        ['pi', createScriptedDriver('pi', driverScript)],
      ]),
      config: makeConfig({
        headless: true,
      }),
      runId: run.id,
      resume: true,
      watchdog: { intervalMs: 50 },
    })
    activeOrchestrators.push(orch)

    const result = await orch.followUp('why fail?')
    expect(result.outcome).toBe('accepted')
    expect(result.run.status).toBe('completed')
    expect(a0TurnIndex).toBe(1)

    // 1. Follow-up prompt instructs a0 to post directly to #root AND submit propose_solution
    expect(a0FollowUpPrompt).toContain('Previous status: `failed`')
    expect(a0FollowUpPrompt).toContain('post_message')
    expect(a0FollowUpPrompt).toContain('#root')
    expect(a0FollowUpPrompt).toContain('propose_solution')

    // 2. Project [1] Channel via TUI projection:
    //    - "why fail?" appears ONCE (not twice!)
    //    - Finalized proposal notice is visible directly with no Critic or Human Gate rows
    const workers = store.listAgents(run.id, { role: 'worker' })
    const projected = projectStoreChannels({
      store,
      runId: run.id,
      channels: store.getChannelsByRun(run.id),
      workerById: new Map(workers.map((w) => [w.id, w])),
      leadingAgentId: 'a0',
      nowMs: Date.now(),
    })

    const followUpEntries = projected.channelMessages.filter(
      (msg) => msg.senderLabel === 'human' && msg.body === 'why fail?',
    )
    expect(followUpEntries).toHaveLength(1)
    expect(followUpEntries[0]?.badge).toBe('FOLLOW-UP')

    expect(
      projected.channelMessages.some(
        (msg) => msg.badge === 'DELIVERABLE' && msg.body.includes('Finalized solution proposal'),
      ),
    ).toBe(true)
    expect(store.listAgents(run.id, { role: 'critic' })).toHaveLength(0)
  })

  it('falls back to posting human follow-up to #global only when #root does not exist', async () => {
    const workDir = makeTempDir('sprawl-followup-noroot-')
    const detection = await detectWorkspace(workDir)
    const wm = createWorkspaceManager({ runId: 'followup-noroot', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'followup-noroot',
      prompt: 'Fallback channel check',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: workDir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const a0Ws = await wm.createRootWorkspace('a0')
    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Coord',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'completed',
      workspacePath: a0Ws.path,
      scopedChannelId: null,
    })
    // Simulate a run DB without #root
    store.db.prepare('DELETE FROM channels WHERE id = ?').run(channels.rootScoped.id)
    store.updateRunStatus(run.id, 'completed')

    const driver = createScriptedDriver('agy', async (ctx) => {
      await ctx.mcpCall('propose_solution', { summary: 'Done via global fallback' })
      ctx.queue.push({ type: 'turn_complete' })
    })

    const orch = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([
        ['agy', driver],
        ['pi', driver],
      ]),
      config: makeConfig(),
      runId: run.id,
      resume: true,
      watchdog: { intervalMs: 50 },
    })
    activeOrchestrators.push(orch)

    const res = await orch.followUp('summarize status')
    expect(res.outcome).toBe('accepted')

    const globalMsgs = store
      .listChannelMessages(run.id, channels.global.id)
      .filter((m) => m.senderLabel === 'human' && m.body === 'summarize status')
    expect(globalMsgs).toHaveLength(1)
  })

  it('keeps depth-0 lead a0 alive across multi-cohort spawning and child completions past tight turn budget', async () => {
    const workDir = makeTempDir('sprawl-multicohort-a0-')
    const detection = await detectWorkspace(workDir)
    const wm = createWorkspaceManager({ runId: 'multicohort-a0-budget', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    let a0Turns = 0
    let spawnedCohort2 = false
    let submittedFinalProposal = false
    const stallEvents: Array<{ readonly agentId: string; readonly reason: string }> = []

    const driverScript = async (ctx: FakeAgentContext): Promise<void> => {
      const { agentId } = ctx.options

      if (agentId === 'a0') {
        a0Turns += 1
        // Turn 1: spawn Cohort 1 (a1, a2)
        await ctx.mcpCall('spawn_children', {
          children: [
            { hypothesis: 'Cohort 1 structural tolerance analysis', angle: 'Mechanical geometry' },
            { hypothesis: 'Cohort 1 material fatigue testing', angle: 'Metallurgy stress profile' },
          ],
        })
        ctx.queue.push({ type: 'turn_complete' })
        return
      }

      if (agentId === 'a1' || agentId === 'a2') {
        await ctx.mcpCall('post_message', {
          channel: 'findings',
          body: `Cohort 1 verified measurement from ${agentId}: tolerance 0.05mm`,
        })
        await ctx.mcpCall('complete_branch', { summary: `${agentId} delivered findings` })
        ctx.queue.push({ type: 'turn_complete' })
        return
      }

      if (agentId === 'a3' || agentId === 'a4') {
        await ctx.mcpCall('post_message', {
          channel: 'findings',
          body: `Cohort 2 verified thermal edge-case from ${agentId}: safe up to 140C`,
        })
        await ctx.mcpCall('complete_branch', { summary: `${agentId} completed cohort 2` })
        ctx.queue.push({ type: 'turn_complete' })
        return
      }

      ctx.queue.push({ type: 'turn_complete' })
    }

    const onTurn = async (ctx: FakeAgentContext, message: string): Promise<void> => {
      if (ctx.options.agentId === 'a0') {
        a0Turns += 1
        if (!spawnedCohort2 && message.includes('All child branches')) {
          spawnedCohort2 = true
          await ctx.mcpCall('spawn_children', {
            children: [
              {
                hypothesis: 'Cohort 2 thermal expansion validation',
                angle: 'High-temperature boundary check',
              },
              {
                hypothesis: 'Cohort 2 acoustic resonance sweep',
                angle: 'Vibration damping measurement',
              },
            ],
          })
        } else if (
          spawnedCohort2 &&
          !submittedFinalProposal &&
          message.includes('All child branches')
        ) {
          submittedFinalProposal = true
          await ctx.mcpCall('propose_solution', {
            summary: 'Final synthesis combining Cohort 1 and Cohort 2 thermal & acoustic checks',
          })
        }
      }
      ctx.queue.push({ type: 'turn_complete' })
    }

    const orch = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([
        ['agy', createScriptedDriver('agy', driverScript, onTurn)],
        ['pi', createScriptedDriver('pi', driverScript, onTurn)],
      ]),
      config: makeConfig({
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 10,
        maxConcurrent: 3,
        headless: true,
      }),
      prompt: 'Multi-cohort synthesis under tight turn budget',
      runId: 'multicohort-a0-budget',
      // Tight turn budget (2): without coordinator turn refresh, a0 would die immediately!
      watchdog: { intervalMs: 50, defaultTurnBudget: 2, leadFramingTurnBudget: 2 },
      onEvent: (ev) => {
        if (ev.type === 'watchdog_stall_detected') {
          stallEvents.push({ agentId: ev.agentId, reason: ev.reason })
        }
      },
    })
    activeOrchestrators.push(orch)

    const result = await orch.start()
    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(a0Turns).toBeGreaterThanOrEqual(3)
    expect(
      stallEvents.some((ev) => ev.agentId === 'a0' && ev.reason === 'turn_budget_exceeded'),
    ).toBe(false)
  })

  it('persists structured #dead-ends and #findings whiteboard notes when followUp() receives /dead-end or /finding', async () => {
    const workDir = makeTempDir('sprawl-followup-wb-')
    const detection = await detectWorkspace(workDir)
    const wm = createWorkspaceManager({ runId: 'followup-wb-run', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'followup-wb-run',
      prompt: 'Solve parser',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: workDir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const a0Ws = await wm.createRootWorkspace('a0')
    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Coord',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'completed',
      workspacePath: a0Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    store.updateRunStatus(run.id, 'completed')

    const seenPrompts: string[] = []
    const driver = createScriptedDriver('agy', async (ctx) => {
      seenPrompts.push(ctx.options.initialPrompt)
      await ctx.mcpCall('propose_solution', { summary: 'Applied whiteboard constraint' })
      ctx.queue.push({ type: 'turn_complete' })
    })

    const orch = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([
        ['agy', driver],
        ['pi', driver],
      ]),
      config: makeConfig(),
      runId: run.id,
      resume: true,
      watchdog: { intervalMs: 50 },
    })
    activeOrchestrators.push(orch)

    const res1 = await orch.followUp('/dead-end Avoid regex backtracking on nested blocks')
    expect(res1.outcome).toBe('accepted')

    const deadEnds = store.listChannelMessages(run.id, channels.deadEnds.id)
    expect(deadEnds).toHaveLength(1)
    expect(deadEnds[0]?.senderAgentId).toBeNull()
    expect(deadEnds[0]?.senderLabel).toBe('you')
    expect(deadEnds[0]?.body).toBe('Avoid regex backtracking on nested blocks')
    expect(deadEnds[0]?.metadata?.['source']).toBe('human')
    expect(seenPrompts[0]).toContain('Avoid regex backtracking on nested blocks')

    const res2 = await orch.followUp('/finding Input stream is always valid UTF-8')
    expect(res2.outcome).toBe('accepted')

    const findings = store.listChannelMessages(run.id, channels.findings.id)
    expect(findings).toHaveLength(1)
    expect(findings[0]?.senderAgentId).toBeNull()
    expect(findings[0]?.senderLabel).toBe('you')
    expect(findings[0]?.body).toBe('Input stream is always valid UTF-8')

    const wbEvents = store.listEvents(run.id).filter((e) => e.kind === 'human_whiteboard_note')
    expect(wbEvents).toHaveLength(2)
  })

  it('wires post-deliverable followUp() into soloGrindTracker: suppresses trivial Q&A and arms on non-trivial directives (ENG-60)', async () => {
    const workDir = makeTempDir('sprawl-followup-solo-')
    const detection = await detectWorkspace(workDir)
    const wm = createWorkspaceManager({ runId: 'followup-solo-run', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'followup-solo-run',
      prompt: 'Build and benchmark a parser',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: workDir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 4,
    })
    const a0Ws = await wm.createRootWorkspace('a0')
    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Coord',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'completed',
      workspacePath: a0Ws.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const initialProposal = store.createProposal({
      runId: run.id,
      agentId: 'a0',
      summary: 'Initial verified parser deliverable',
    })
    store.setRunWinnerProposal(run.id, initialProposal.id)
    store.updateRunStatus(run.id, 'completed')

    const wave1Turns: string[] = []
    const wave2Turns: string[] = []
    let activeWave: 1 | 2 = 1
    let leadTurnCount = 0

    const driver = createScriptedDriver(
      'agy',
      (ctx) => {
        leadTurnCount += 1
        if (activeWave === 1) {
          wave1Turns.push(ctx.options.initialPrompt)
        } else {
          wave2Turns.push(ctx.options.initialPrompt)
        }
        ctx.queue.push({ type: 'text', text: `Initial follow-up reply ${String(leadTurnCount)}` })
        ctx.queue.push({ type: 'turn_complete' })
      },
      (ctx, message) => {
        leadTurnCount += 1
        if (activeWave === 1) {
          wave1Turns.push(message)
        } else {
          wave2Turns.push(message)
        }
        ctx.queue.push({ type: 'text', text: `Follow-up reply ${String(leadTurnCount)}` })
        ctx.queue.push({ type: 'turn_complete' })
      },
    )

    const orch = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>([
        ['agy', driver],
        ['pi', driver],
      ]),
      config: makeConfig({
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 8,
        maxConcurrent: 4,
        headless: false,
      }),
      continuous: true,
      runId: run.id,
      resume: true,
      watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      soloGrind: { turnThreshold: 2, cooldownTurns: 2 },
    })
    activeOrchestrators.push(orch)

    // Wave 1: trivial Q&A followUp() suppresses solo-grind nudging across multiple turns
    activeWave = 1
    const wave1Promise = orch.followUp('why did the build fail?')
    try {
      await waitForFollowUpCondition(
        () => leadTurnCount >= 1 && store.getAgent('a0')?.status === 'sleeping',
      )
      await orch.sendHumanMessage('did the tests pass?')
      await waitForFollowUpCondition(
        () => leadTurnCount >= 2 && store.getAgent('a0')?.status === 'sleeping',
      )
      await orch.sendHumanMessage('summarize the test results')
      await waitForFollowUpCondition(
        () => leadTurnCount >= 3 && store.getAgent('a0')?.status === 'sleeping',
      )
      for (const msg of wave1Turns) {
        expect(msg).not.toContain('Delegation Check:')
      }
      await orch.cancel('wave 1 complete')
      await wave1Promise
    } finally {
      await orch.cancel('cleanup wave 1').catch(() => {})
      await wave1Promise.catch(() => {})
    }

    // Wave 2: non-trivial directive followUp() clears suppression and arms Delegation Check after 2 solo turns
    activeWave = 2
    const beforeWave2Turns = leadTurnCount
    const wave2Promise = orch.followUp('implement option B and add benchmark tests')
    try {
      // Solo turn 1 (initial follow-up turn)
      await waitForFollowUpCondition(
        () => leadTurnCount >= beforeWave2Turns + 1 && store.getAgent('a0')?.status === 'sleeping',
      )
      // Solo turn 2 -> crosses turnThreshold (2) and arms nudge
      await orch.sendHumanMessage('please update the parser edge cases')
      await waitForFollowUpCondition(
        () => leadTurnCount >= beforeWave2Turns + 2 && store.getAgent('a0')?.status === 'sleeping',
      )
      expect(wave2Turns[1]).not.toContain('Delegation Check:')

      // Turn 3 -> MUST receive the armed advisory Delegation Check!
      await orch.sendHumanMessage('now add unit tests for boundary inputs')
      await waitForFollowUpCondition(
        () => leadTurnCount >= beforeWave2Turns + 3 && store.getAgent('a0')?.status === 'sleeping',
      )
      expect(wave2Turns[2]).toContain('Delegation Check: 0/4 worker slots are active')

      await orch.cancel('wave 2 complete')
      await wave2Promise
    } finally {
      await orch.cancel('cleanup wave 2').catch(() => {})
      await wave2Promise.catch(() => {})
    }
  })
})
