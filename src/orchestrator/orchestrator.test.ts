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
import type { ResolvedRunConfig } from '@/config/loader'
import { SprawlToolService } from '@/mcp/index'
import { allocateChildAgentId } from '@/orchestrator/controls'
import {
  createSwarmOrchestrator,
  OrchestratorError,
  type HumanGateState,
  type OrchestratorEvent,
  type SwarmOrchestrator,
} from '@/orchestrator/index'
import { SprawlStore } from '@/store/index'
import { detectWorkspace } from '@/workspace/detect'
import { createWorkspaceManager } from '@/workspace/manager'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []
const activeOrchestrators: Array<{
  readonly orch: SwarmOrchestrator
  promise?: Promise<unknown>
}> = []

function trackOrchestrator(orch: SwarmOrchestrator): SwarmOrchestrator {
  const entry: { readonly orch: SwarmOrchestrator; promise?: Promise<unknown> } = { orch }
  const origStart = orch.start.bind(orch)
  orch.start = () => {
    const p = origStart()
    entry.promise = p
    return p
  }
  activeOrchestrators.push(entry)
  return orch
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initTempGitRepo(): string {
  const dir = makeTempDir('sprawl-orch-repo-')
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
    leadFraming: false,
    maxDepth: 2,
    maxAgents: 10,
    maxConcurrent: 2,
    verifyMode: 'pass-fail',
    direction: 'max',
    workspaceMode: 'auto',
    theme: 'auto',
    sandbox: false,
    headless: false,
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
  const client = new Client({ name: 'sprawl-test-agent', version: '0.1.0' })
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
  readonly mcp: (tool: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
  readonly receivedTurns: string[]
  readonly stoppedRef: { stopped: boolean }
}

type FakeAgentScript = {
  readonly onStart: (ctx: FakeAgentContext) => Promise<void> | void
  readonly onTurn?: (
    ctx: FakeAgentContext,
    message: string,
    turnIndex: number,
  ) => Promise<void> | void
}

function createScriptedDrivers(params: {
  readonly scripts: (agentId: string, options: AgentStartOptions) => FakeAgentScript
  readonly onConcurrencyChange?: (active: number, peak: number) => void
  readonly activeHandles?: Set<string>
}): {
  readonly drivers: Map<HarnessKind, CliDriver>
  readonly getPeakConcurrency: () => number
  readonly getActiveHandleIds: () => string[]
  readonly getStartedOptions: () => AgentStartOptions[]
} {
  let activeInTurn = 0
  let peakInTurn = 0
  const liveHandleIds = params.activeHandles ?? new Set<string>()
  const startedOptions: AgentStartOptions[] = []

  const makeDriver = (kind: HarnessKind): CliDriver => ({
    kind,
    async checkAvailable() {
      return { available: true }
    },
    async start(options): Promise<AgentSessionHandle> {
      startedOptions.push(options)
      const queue = new AsyncEventQueue<AgentTurnEvent>()
      const receivedTurns: string[] = []
      const stoppedRef = { stopped: false }
      liveHandleIds.add(options.agentId)

      const mcp = (tool: string, args: Record<string, unknown>) =>
        callMcpTool(options.mcpEndpointUrl, tool, args)

      const ctx: FakeAgentContext = {
        options,
        queue,
        mcp,
        receivedTurns,
        stoppedRef,
      }

      const script = params.scripts(options.agentId, options)

      const bumpActive = () => {
        activeInTurn += 1
        if (activeInTurn > peakInTurn) {
          peakInTurn = activeInTurn
        }
        params.onConcurrencyChange?.(activeInTurn, peakInTurn)
      }
      const dropActive = () => {
        activeInTurn = Math.max(0, activeInTurn - 1)
        params.onConcurrencyChange?.(activeInTurn, peakInTurn)
      }

      const runInitial = async () => {
        bumpActive()
        try {
          await script.onStart(ctx)
        } catch {
          // Expected when MCP server closes mid-call during run teardown / instant-win cancellation.
        } finally {
          dropActive()
        }
      }
      void runInitial()

      return {
        pid: undefined,
        sessionId: options.resumeSessionId ?? `sess-${options.agentId}`,
        async sendTurn(message: string) {
          if (stoppedRef.stopped) {
            throw new Error('session stopped')
          }
          receivedTurns.push(message)
          const turnIdx = receivedTurns.length
          bumpActive()
          void Promise.resolve(script.onTurn?.(ctx, message, turnIdx))
            .catch(() => {
              // Expected when MCP server closes mid-call during run teardown.
            })
            .finally(() => {
              dropActive()
            })
        },
        events: () => queue,
        async stop() {
          stoppedRef.stopped = true
          liveHandleIds.delete(options.agentId)
          queue.close()
        },
      }
    },
  })

  const drivers = new Map<HarnessKind, CliDriver>([
    ['agy', makeDriver('agy')],
    ['pi', makeDriver('pi')],
  ])

  return {
    drivers,
    getPeakConcurrency: () => peakInTurn,
    getActiveHandleIds: () => [...liveHandleIds],
    getStartedOptions: () => startedOptions,
  }
}

function waitForCondition(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const start = Date.now()
    const tick = () => {
      if (check()) {
        resolve()
        return
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error(`Timed out waiting for condition after ${String(timeoutMs)}ms`))
        return
      }
      setTimeout(tick, 15)
    }
    tick()
  })
}

afterEach(async () => {
  while (activeOrchestrators.length > 0) {
    const entry = activeOrchestrators.pop()
    if (entry !== undefined) {
      await entry.orch.cancel('test cleanup').catch(() => {})
      if (entry.promise !== undefined) {
        await entry.promise.catch(() => {})
      }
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

describe('SwarmOrchestrator stateful lifecycle tests', () => {
  it('runs multi-depth N -> N+N^2 sprawl in git repo with concurrency cap, parent snapshot inheritance, verifier fail -> retry -> pass instant cancel, and branch promotion', async () => {
    const repoRoot = initTempGitRepo()
    const detection = await detectWorkspace(repoRoot)
    const wm = createWorkspaceManager({ runId: 'run-repo-sprawl', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    // Verifier checks that BOTH parent's helper.txt AND child's solution.txt with "SOLVED" exist
    const verifyCmd = 'test -f helper.txt && test -f solution.txt && grep -q "SOLVED" solution.txt'
    const config = makeConfig({
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
      verify: verifyCmd,
      verifyMode: 'pass-fail',
    })

    let child1InheritedHelper = false
    let child1ReceivedVerifierFailure = false
    let parent1WokeOnChildFinding = false
    const events: OrchestratorEvent[] = []

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              // Parent writes helper.txt into its worktree before spawning children
              writeFileSync(
                join(ctx.options.workspacePath, 'helper.txt'),
                'parent-progress\n',
                'utf8',
              )
              await ctx.mcp('spawn_children', {
                children: [
                  {
                    hypothesis: 'Optimize query execution via hash partitioning',
                    angle: 'Memory-bound hash table layout',
                  },
                  {
                    hypothesis: 'Eliminate lock contention via ring queue',
                    angle: 'Lock-free concurrency pipeline',
                  },
                ],
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, msg) {
              if (msg.includes('Child breakthrough')) {
                parent1WokeOnChildFinding = true
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        if (agentId === 'a1.1') {
          return {
            async onStart(ctx) {
              child1InheritedHelper = existsSync(join(ctx.options.workspacePath, 'helper.txt'))
              await ctx.mcp('post_message', {
                channel: 'findings',
                body: 'Child breakthrough: inherited helper.txt cleanly',
              })
              // First proposal fails verifier (missing SOLVED)
              writeFileSync(join(ctx.options.workspacePath, 'solution.txt'), 'DRAFT\n', 'utf8')
              await ctx.mcp('propose_solution', { summary: 'Draft solution v1' })
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, msg) {
              if (msg.includes('Objective verifier failed')) {
                child1ReceivedVerifierFailure = true
                writeFileSync(join(ctx.options.workspacePath, 'solution.txt'), 'SOLVED\n', 'utf8')
                await ctx.mcp('propose_solution', { summary: 'Verified solution v2' })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        // a2 stays busy (holding 1 of 2 slots until cancelled on win); a1.2 finishes its turn
        // and sleeps so a1.1 can re-acquire the 2nd slot for its verifier-retry turn.
        if (agentId === 'a2') {
          return {
            async onStart(ctx) {
              ctx.queue.push({ type: 'text', text: 'a2 exploring...' })
            },
          }
        }
        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'text', text: `${agentId} exploring...` })
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orchestrator = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config,
        prompt: 'Fix the distributed pipeline',
        runId: 'run-repo-sprawl',
        promotionStrategy: 'branch',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
        onEvent: (ev) => events.push(ev),
      }),
    )

    const result = await orchestrator.start()

    expect(result.outcome).toBe('solved')
    expect(result.run.status).toBe('completed')
    expect(result.winnerAgent?.id).toBe('a1.1')
    expect(result.winnerProposal?.verifierExitCode).toBe(0)
    expect(child1InheritedHelper).toBe(true)
    expect(child1ReceivedVerifierFailure).toBe(true)
    expect(parent1WokeOnChildFinding).toBe(true)
    // Strict concurrency cap respected
    expect(harness.getPeakConcurrency()).toBeLessThanOrEqual(2)
    // Zero leaked handles
    expect(harness.getActiveHandleIds()).toEqual([])
    // Repo promotion created branch sprawl/run-repo-sprawl without mutating user's working tree
    expect(result.promotion?.mode).toBe('repo')
    if (result.promotion?.mode === 'repo') {
      expect(result.promotion.branchName).toBe('sprawl/run-repo-sprawl')
    }
    expect(existsSync(join(repoRoot, 'solution.txt'))).toBe(false)
    expect(result.reportPath).toBeTruthy()
    expect(readFileSync(result.reportPath!, 'utf8')).toContain('Verified solution v2')
    // Remaining branches cancelled
    expect(store.getAgent('a2')?.status).toBe('cancelled')
    expect(store.getAgent('a1.2')?.status).toBe('cancelled')
  })

  it('delivers turn-boundary message digests without interrupting mid-turn and handles parent prune_branch', async () => {
    const root = makeTempDir('sprawl-turn-prune-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'run-turn-prune', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const config = makeConfig({
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 4,
      verify: 'test -f winner.ok',
      verifyMode: 'pass-fail',
    })

    let child1MidTurnEntered!: () => void
    const child1EnteredPromise = new Promise<void>((r) => {
      child1MidTurnEntered = r
    })
    let child1MidTurnReleased!: () => void
    const child1MidTurnGate = new Promise<void>((r) => {
      child1MidTurnReleased = r
    })
    let child1ReceivedDigestAtBoundary = false
    let child1InterruptedMidTurn = false
    let child1FinishedTurn1 = false
    let parentPrunedChild2 = false

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              await ctx.mcp('spawn_children', {
                children: [
                  { hypothesis: 'Stream-based parser rewrite', angle: 'Zero-copy scanning' },
                  { hypothesis: 'Recursive descent parser rewrite', angle: 'Backtracking grammar' },
                ],
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, msg) {
              if (!parentPrunedChild2 && msg.includes('dead end on backtracking')) {
                parentPrunedChild2 = true
                await ctx.mcp('prune_branch', {
                  child_agent_id: 'a1.2',
                  reason: 'Backtracking causes exponential blowup',
                })
                child1MidTurnReleased()
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        if (agentId === 'a1.1') {
          return {
            async onStart(ctx) {
              // Signal that a1.1 is actively mid-turn before a1.2 posts its message
              child1MidTurnEntered()
              await child1MidTurnGate
              child1FinishedTurn1 = true
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, msg) {
              if (!child1FinishedTurn1) {
                child1InterruptedMidTurn = true
              }
              if (msg.includes('Hint for sibling a1.1')) {
                child1ReceivedDigestAtBoundary = true
                writeFileSync(join(ctx.options.workspacePath, 'winner.ok'), 'ok\n', 'utf8')
                await ctx.mcp('propose_solution', { summary: 'Zero-copy parser passes' })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        if (agentId === 'a1.2') {
          return {
            async onStart(ctx) {
              await child1EnteredPromise
              await ctx.mcp('post_message', {
                channel: 'scoped',
                body: 'Hint for sibling a1.1: hit dead end on backtracking',
              })
              // Stay alive waiting to be pruned by parent a1
            },
          }
        }

        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orchestrator = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config,
        prompt: 'Rewrite parser',
        runId: 'run-turn-prune',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      }),
    )

    const result = await orchestrator.start()

    expect(result.outcome).toBe('solved')
    expect(result.winnerAgent?.id).toBe('a1.1')
    expect(child1InterruptedMidTurn).toBe(false)
    expect(child1ReceivedDigestAtBoundary).toBe(true)
    expect(parentPrunedChild2).toBe(true)
    expect(store.getAgent('a1.2')?.status).toBe('pruned')
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('auto-expands stalled root branch via watchdog and completes with spawned child', async () => {
    const root = makeTempDir('sprawl-watchdog-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'run-wd-expand', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const config = makeConfig({
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 4,
      verify: 'test -f fixed.txt',
      verifyMode: 'pass-fail',
    })

    const events: OrchestratorEvent[] = []

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a1' || agentId === 'a2') {
          // Root workers exit cleanly with no proposal and no children -> watchdog stall!
          return {
            async onStart(ctx) {
              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.push({ type: 'exit', exitCode: 0 })
              ctx.queue.close()
            },
          }
        }
        if (agentId === 'a1.1') {
          return {
            async onStart(ctx) {
              writeFileSync(join(ctx.options.workspacePath, 'fixed.txt'), 'done\n', 'utf8')
              await ctx.mcp('propose_solution', { summary: 'Watchdog-expanded child fixed it' })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orchestrator = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config,
        prompt: 'Solve stalled root task',
        runId: 'run-wd-expand',
        watchdog: { intervalMs: 25, defaultIdleMs: 5_000 },
        onEvent: (ev) => events.push(ev),
      }),
    )

    const result = await orchestrator.start()

    expect(result.outcome).toBe('solved')
    expect(result.winnerAgent?.id).toBe('a1.1')
    expect(
      events.some((e) => e.type === 'watchdog_stall_detected' && e.action === 'auto_expand'),
    ).toBe(true)
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('runs numeric best-of-sprawl competition across branches, broadcasts #global improvements, and stops on --target-score', async () => {
    const root = makeTempDir('sprawl-numeric-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'run-numeric', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const config = makeConfig({
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 6,
      maxConcurrent: 2,
      verify: 'cat score.txt',
      verifyMode: 'numeric',
      direction: 'max',
      targetScore: 90,
    })

    const scoresObserved: number[] = []
    let a1ScoredFirst!: () => void
    const a1FirstDone = new Promise<void>((r) => {
      a1ScoredFirst = r
    })

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              writeFileSync(join(ctx.options.workspacePath, 'score.txt'), '42.5\n', 'utf8')
              await ctx.mcp('propose_solution', {
                summary: 'Baseline 42.5',
                artifacts: ['score.txt'],
              })
              ctx.queue.push({ type: 'turn_complete' })
              a1ScoredFirst()
            },
            async onTurn(ctx, msg) {
              // Woken by #global announcement of a2's new best 68.0
              if (msg.includes('68')) {
                writeFileSync(join(ctx.options.workspacePath, 'score.txt'), '95.2\n', 'utf8')
                await ctx.mcp('propose_solution', {
                  summary: 'Optimized 95.2',
                  artifacts: ['score.txt'],
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            await a1FirstDone
            writeFileSync(join(ctx.options.workspacePath, 'score.txt'), '68.0\n', 'utf8')
            await ctx.mcp('propose_solution', {
              summary: 'Improved 68.0',
              artifacts: ['score.txt'],
            })
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orchestrator = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config,
        prompt: 'Maximize throughput score',
        runId: 'run-numeric',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
        onEvent: (ev) => {
          if (ev.type === 'score_improved') {
            scoresObserved.push(ev.score)
          }
        },
      }),
    )

    const result = await orchestrator.start()

    expect(result.outcome).toBe('solved')
    expect(result.winnerAgent?.id).toBe('a1')
    expect(result.winnerProposal?.verifierScore).toBe(95.2)
    expect(scoresObserved).toEqual([42.5, 68, 95.2])
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('runs open-ended Adversarial Critic rejection -> retry -> approval -> Human Gate steer, expand, and accept with non-repo artifact export', async () => {
    const root = makeTempDir('sprawl-critic-gate-')
    const exportDir = join(root, 'final-export')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'run-critic-gate', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const config = makeConfig({
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 4,
      headless: false,
    })

    let criticCallCount = 0
    const openedGates: HumanGateState[] = []

    const harness = createScriptedDrivers({
      scripts: (agentId, options) => {
        // Critic runs with agentId starting with "critic-"
        if (options.env['SPRAWL_AGENT_ROLE'] === 'critic' || agentId.startsWith('critic-')) {
          return {
            async onStart(ctx) {
              criticCallCount += 1
              const verdict =
                criticCallCount === 1
                  ? {
                      verdict: 'rejected',
                      critique: 'Missing concrete cost breakdown table',
                      issues: ['No cost breakdown'],
                      strengths: ['Good structure'],
                      confidence: 0.85,
                    }
                  : {
                      verdict: 'approved',
                      critique: 'All claims verified and complete',
                      issues: [],
                      strengths: ['Thorough analysis'],
                      confidence: 0.92,
                    }
              ctx.queue.push({ type: 'text', text: JSON.stringify(verdict) })
              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.close()
            },
          }
        }

        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              writeFileSync(join(ctx.options.workspacePath, 'brief.md'), '# Draft 1\n', 'utf8')
              await ctx.mcp('propose_solution', { summary: 'Draft v1', artifacts: ['brief.md'] })
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, msg) {
              if (msg.includes('Missing concrete cost breakdown')) {
                writeFileSync(
                  join(ctx.options.workspacePath, 'brief.md'),
                  '# Draft 2\nCost table added.\n',
                  'utf8',
                )
                await ctx.mcp('propose_solution', {
                  summary: 'Draft v2 with costs',
                  artifacts: ['brief.md'],
                })
              } else if (msg.includes('Add latency numbers')) {
                writeFileSync(
                  join(ctx.options.workspacePath, 'brief.md'),
                  '# Draft 3\nCost + latency.\n',
                  'utf8',
                )
                await ctx.mcp('propose_solution', {
                  summary: 'Draft v3 with latency',
                  artifacts: ['brief.md'],
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        if (agentId === 'a1.1') {
          return {
            async onStart(ctx) {
              writeFileSync(
                join(ctx.options.workspacePath, 'final-brief.md'),
                '# Final Deep Dive\nVerified numbers.\n',
                'utf8',
              )
              await ctx.mcp('propose_solution', {
                summary: 'Expanded deep dive final',
                artifacts: ['final-brief.md'],
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orchestrator = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config,
        prompt: 'Write architecture strategy brief',
        runId: 'run-critic-gate',
        outputDir: exportDir,
        autoApproveHumanGate: false,
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
        onEvent: (ev) => {
          if (ev.type === 'human_gate_opened') {
            openedGates.push(ev.gate)
          }
        },
      }),
    )

    const runPromise = orchestrator.start()

    // Gate 1 (after Critic rejected v1 and approved v2) -> Human steers
    await waitForCondition(() => openedGates.length >= 1)
    expect(store.getRun('run-critic-gate')?.status).toBe('paused_human')
    expect(openedGates[0]?.proposal.summary).toBe('Draft v2 with costs')
    await orchestrator.steerHumanGate(openedGates[0]!.proposal.id, 'Add latency numbers')

    // Gate 2 (after a1 revised v3 and Critic approved) -> Human expands
    await waitForCondition(() => openedGates.length >= 2)
    expect(openedGates[1]?.proposal.summary).toBe('Draft v3 with latency')
    await orchestrator.expandHumanGate(openedGates[1]!.proposal.id)

    // Gate 3 (after expanded child a1.1 proposed and Critic approved) -> Human accepts
    await waitForCondition(() => openedGates.length >= 3)
    expect(openedGates[2]?.agent.id).toBe('a1.1')
    await orchestrator.acceptHumanGate(openedGates[2]!.proposal.id)

    const result = await runPromise
    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a1.1')
    expect(criticCallCount).toBe(4) // 1 reject + 3 approvals
    expect(readFileSync(join(exportDir, 'final-brief.md'), 'utf8')).toContain('Verified numbers')
    expect(readFileSync(join(exportDir, 'SPRAWL_REPORT.md'), 'utf8')).toContain(
      'Expanded deep dive final',
    )
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('recovers from simulated crash via resume, reconnecting worktrees & saved cli_session_id', async () => {
    const repoRoot = initTempGitRepo()
    const detection = await detectWorkspace(repoRoot)
    const wm1 = createWorkspaceManager({ runId: 'run-crash-resume', detection })
    await wm1.init()

    const dbPath = join(wm1.directories.runDir, 'state.db')
    const store1 = SprawlStore.open(dbPath)
    openStores.push(store1)

    const config = makeConfig({
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
      verify: 'test -f step1.txt && test -f step2.txt',
      verifyMode: 'pass-fail',
    })

    let a1WroteStep1 = false
    const harness1 = createScriptedDrivers({
      scripts: (agentId) => ({
        async onStart(ctx) {
          ctx.queue.push({ type: 'session', sessionId: `persisted-${agentId}` })
          if (agentId === 'a1') {
            writeFileSync(join(ctx.options.workspacePath, 'step1.txt'), 'from-run-1\n', 'utf8')
            a1WroteStep1 = true
          }
          // Stay running until simulated pause/crash
        },
      }),
    })

    const orch1 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store1,
        workspaceManager: wm1,
        drivers: harness1.drivers,
        config,
        prompt: 'Two-step recovery test',
        runId: 'run-crash-resume',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      }),
    )

    const p1 = orch1.start()
    await waitForCondition(
      () => a1WroteStep1 && store1.getAgent('a1')?.cliSessionId === 'persisted-a1',
    )
    await orch1.pause('Simulated crash shutdown')
    const pausedResult = await p1
    expect(pausedResult.outcome).toBe('paused')
    expect(harness1.getActiveHandleIds()).toEqual([])

    // Simulate hard crash where a1 was left in `running` status in SQLite before process died
    store1.transitionAgentStatus('a1', 'running')
    store1.close()

    // Phase 2: Fresh process opens state.db + WorkspaceManager and resumes
    const store2 = SprawlStore.open(dbPath)
    openStores.push(store2)
    const wm2 = createWorkspaceManager({ runId: 'run-crash-resume', detection })
    await wm2.init()

    let resumedWithSessionId: string | undefined
    let step1Preserved = false

    const harness2 = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              resumedWithSessionId = ctx.options.resumeSessionId
              step1Preserved = existsSync(join(ctx.options.workspacePath, 'step1.txt'))
              writeFileSync(join(ctx.options.workspacePath, 'step2.txt'), 'from-resume\n', 'utf8')
              await ctx.mcp('propose_solution', { summary: 'Completed after crash resume' })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch2 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store2,
        workspaceManager: wm2,
        drivers: harness2.drivers,
        config,
        runId: 'run-crash-resume',
        resume: true,
        promotionStrategy: 'branch',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      }),
    )

    const resumedResult = await orch2.start()

    expect(resumedResult.outcome).toBe('solved')
    expect(resumedResult.winnerAgent?.id).toBe('a1')
    expect(resumedWithSessionId).toBe('persisted-a1')
    expect(step1Preserved).toBe(true)
    expect(harness2.getActiveHandleIds()).toEqual([])
  })

  it('auto-accepts Critic approval in headless mode and supports manual steer, prune, cost cap, and best-of-sprawl on exhaustion', async () => {
    // 1. Headless Critic auto-accept
    const root1 = makeTempDir('sprawl-headless-')
    const exportDir1 = join(root1, 'headless-out')
    const det1 = await detectWorkspace(root1)
    const wm1 = createWorkspaceManager({ runId: 'run-headless', detection: det1 })
    await wm1.init()
    const store1 = SprawlStore.open(join(wm1.directories.runDir, 'state.db'))
    openStores.push(store1)

    const harness1 = createScriptedDrivers({
      scripts: (agentId, opts) => {
        if (opts.env['SPRAWL_AGENT_ROLE'] === 'critic' || agentId.startsWith('critic-')) {
          return {
            async onStart(ctx) {
              ctx.queue.push({
                type: 'text',
                text: JSON.stringify({
                  verdict: 'approved',
                  critique: 'Clean verified artifact',
                  issues: [],
                  strengths: ['Concise'],
                  confidence: 0.95,
                }),
              })
              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.close()
            },
          }
        }
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              writeFileSync(
                join(ctx.options.workspacePath, 'summary.md'),
                '# Headless Win\n',
                'utf8',
              )
              await ctx.mcp('propose_solution', {
                summary: 'Headless solution',
                artifacts: ['summary.md'],
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch1 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store1,
        workspaceManager: wm1,
        drivers: harness1.drivers,
        config: makeConfig({ headless: true, branchFactor: 2, maxDepth: 1, maxAgents: 4 }),
        prompt: 'Headless research run',
        runId: 'run-headless',
        outputDir: exportDir1,
      }),
    )
    const res1 = await orch1.start()
    expect(res1.outcome).toBe('accepted')
    expect(readFileSync(join(exportDir1, 'summary.md'), 'utf8')).toContain('Headless Win')
    expect(harness1.getActiveHandleIds()).toEqual([])

    // 2. Numeric best-of-sprawl promotes best score on --max-cost cap without targetScore
    const root2 = makeTempDir('sprawl-cost-cap-')
    const det2 = await detectWorkspace(root2)
    const wm2 = createWorkspaceManager({ runId: 'run-cost-cap', detection: det2 })
    await wm2.init()
    const store2 = SprawlStore.open(join(wm2.directories.runDir, 'state.db'))
    openStores.push(store2)

    const capEvents: string[] = []
    let resolveA1Scored: (() => void) | undefined
    const a1ScoredPromise = new Promise<void>((resolve) => {
      resolveA1Scored = resolve
    })
    const harness2 = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              writeFileSync(join(ctx.options.workspacePath, 's.txt'), '77.5\n', 'utf8')
              await ctx.mcp('propose_solution', { summary: 'Score 77.5', artifacts: ['s.txt'] })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            // Wait deterministically until a1 finishes scoring before triggering cost cap
            await a1ScoredPromise
            ctx.queue.push({ type: 'usage', tokensIn: 1000, tokensOut: 500, costUsd: 10.0 })
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch2 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store2,
        workspaceManager: wm2,
        drivers: harness2.drivers,
        config: makeConfig({
          branchFactor: 2,
          maxDepth: 1,
          maxAgents: 4,
          maxCost: 5.0,
          verify: 'cat s.txt',
          verifyMode: 'numeric',
          direction: 'max',
        }),
        prompt: 'Optimize under cost cap',
        runId: 'run-cost-cap',
        watchdog: { intervalMs: 25, defaultIdleMs: 10_000 },
        onEvent: (ev) => {
          if (ev.type === 'score_improved') {
            resolveA1Scored?.()
          }
          if (ev.type === 'cap_reached') {
            capEvents.push(ev.cap)
          }
        },
      }),
    )
    const res2 = await orch2.start()
    expect(capEvents).toContain('max_cost')
    expect(res2.outcome).toBe('best_of_sprawl')
    expect(res2.winnerProposal?.verifierScore).toBe(77.5)
    expect(harness2.getActiveHandleIds()).toEqual([])

    // 3. Manual steer, prune, snapshot, acceptCurrentBest, and parent wake on child failure
    const root3 = makeTempDir('sprawl-manual-ops-')
    const det3 = await detectWorkspace(root3)
    const wm3 = createWorkspaceManager({ runId: 'run-manual-ops', detection: det3 })
    await wm3.init()
    const store3 = SprawlStore.open(join(wm3.directories.runDir, 'state.db'))
    openStores.push(store3)

    let a1Scored = false
    let a1SawSteer = false
    const harness3 = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              writeFileSync(join(ctx.options.workspacePath, 'm.txt'), '55\n', 'utf8')
              await ctx.mcp('propose_solution', { summary: 'Manual best 55', artifacts: ['m.txt'] })
              ctx.queue.push({ type: 'turn_complete' })
              a1Scored = true
            },
            async onTurn(ctx, msg) {
              if (msg.includes('Try caching layer')) {
                a1SawSteer = true
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            // Stay busy until pruned manually
            ctx.queue.push({ type: 'text', text: 'a2 busy' })
          },
        }
      },
    })

    const orch3 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store3,
        workspaceManager: wm3,
        drivers: harness3.drivers,
        config: makeConfig({
          branchFactor: 2,
          maxDepth: 2,
          maxAgents: 8,
          verify: 'cat m.txt',
          verifyMode: 'numeric',
          direction: 'max',
        }),
        prompt: 'Manual operations test',
        runId: 'run-manual-ops',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      }),
    )

    const p3 = orch3.start()
    await waitForCondition(() => a1Scored && orch3.getSnapshot().bestProposal !== null)

    const snap = orch3.getSnapshot()
    expect(snap.run.id).toBe('run-manual-ops')
    expect(snap.mcpBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)

    await orch3.steer({ scope: 'agent', agentId: 'a1' }, 'Try caching layer')
    await waitForCondition(() => a1SawSteer)

    // Accept current best while a2 is still actively running -> cancels a2 and returns 'accepted'
    await orch3.acceptCurrentBest()
    const res3 = await p3
    expect(res3.outcome).toBe('accepted')
    expect(res3.winnerProposal?.verifierScore).toBe(55)
    expect(store3.getAgent('a2')?.status).toBe('cancelled')
    expect(harness3.getActiveHandleIds()).toEqual([])
  })

  it('stops hung running agents on watchdog time_budget_exceeded (auto_expand & mark_exhausted) and prevents concurrent sendTurn during turn_budget_exceeded auto_expand', async () => {
    // 1. Hung running agent on saturated --max-concurrent 1 -> time_budget_exceeded -> auto_expand
    const root1 = makeTempDir('sprawl-hung-expand-')
    const det1 = await detectWorkspace(root1)
    const wm1 = createWorkspaceManager({ runId: 'run-hung-expand', detection: det1 })
    await wm1.init()
    const store1 = SprawlStore.open(join(wm1.directories.runDir, 'state.db'))
    openStores.push(store1)

    let a1StoppedRef: { stopped: boolean } | undefined
    let a1StoppedBeforeChildStarted = false
    const spawnEvents1: Array<{ readonly parentId: string; readonly source: string }> = []
    const harness1 = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              // Hang indefinitely mid-turn (never emits turn_complete)
              a1StoppedRef = ctx.stoppedRef
              ctx.queue.push({ type: 'text', text: 'hung mid-turn' })
            },
          }
        }
        if (agentId === 'a1.1') {
          return {
            async onStart(ctx) {
              a1StoppedBeforeChildStarted = a1StoppedRef?.stopped === true
              writeFileSync(join(ctx.options.workspacePath, 'ok.txt'), 'ok\n', 'utf8')
              await ctx.mcp('propose_solution', { summary: 'Expanded child recovered from hang' })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch1 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store1,
        workspaceManager: wm1,
        drivers: harness1.drivers,
        config: makeConfig({
          branchFactor: 2,
          maxDepth: 1,
          maxAgents: 6,
          maxConcurrent: 1,
          verify: 'test -f ok.txt',
          verifyMode: 'pass-fail',
        }),
        prompt: 'Recover from hung agent',
        runId: 'run-hung-expand',
        watchdog: { intervalMs: 15, defaultIdleMs: 50 },
        onEvent: (ev) => {
          if (ev.type === 'children_spawned') {
            spawnEvents1.push({ parentId: ev.parentId, source: ev.source })
          }
        },
      }),
    )

    const res1 = await orch1.start()
    expect(res1.outcome).toBe('solved')
    expect(res1.winnerAgent?.id).toBe('a1.1')
    expect(a1StoppedBeforeChildStarted).toBe(true)
    expect(a1StoppedRef?.stopped).toBe(true)
    // Exactly one children_spawned event for a1 with source: 'watchdog' (no duplicate 'agent' event)
    expect(spawnEvents1.filter((e) => e.parentId === 'a1')).toEqual([
      { parentId: 'a1', source: 'watchdog' },
    ])
    expect(harness1.getActiveHandleIds()).toEqual([])

    // 2. Hung running agents when caps are exhausted (maxDepth: 0) -> mark_exhausted stops handles & finishes cleanly
    const root2 = makeTempDir('sprawl-hung-exhaust-')
    const det2 = await detectWorkspace(root2)
    const wm2 = createWorkspaceManager({ runId: 'run-hung-exhaust', detection: det2 })
    await wm2.init()
    const store2 = SprawlStore.open(join(wm2.directories.runDir, 'state.db'))
    openStores.push(store2)

    const harness2 = createScriptedDrivers({
      scripts: () => ({
        async onStart(ctx) {
          ctx.queue.push({ type: 'text', text: 'hung forever' })
        },
      }),
    })

    const orch2 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store2,
        workspaceManager: wm2,
        drivers: harness2.drivers,
        config: makeConfig({
          branchFactor: 2,
          maxDepth: 0,
          maxAgents: 2,
          maxConcurrent: 2,
          verify: 'test -f impossible.txt',
          verifyMode: 'pass-fail',
        }),
        prompt: 'Exhaust hung branches',
        runId: 'run-hung-exhaust',
        watchdog: { intervalMs: 15, defaultIdleMs: 40 },
      }),
    )

    const res2 = await orch2.start()
    expect(['unsolved', 'caps_exhausted']).toContain(res2.outcome)
    expect(store2.getAgent('a1')?.status).toBe('completed')
    expect(store2.getAgent('a2')?.status).toBe('completed')
    expect(harness2.getActiveHandleIds()).toEqual([])

    // 3. turn_budget_exceeded -> auto_expand must NOT call sendTurn concurrently while expansion is in flight
    const root3 = makeTempDir('sprawl-turn-expand-')
    const det3 = await detectWorkspace(root3)
    const wm3 = createWorkspaceManager({ runId: 'run-turn-expand', detection: det3 })
    await wm3.init()
    const store3 = SprawlStore.open(join(wm3.directories.runDir, 'state.db'))
    openStores.push(store3)

    let a1TurnCallsDuringExpand = 0
    let expandingA1 = false
    const harness3 = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              // Ensure an unread #findings exists when turn 1 completes so turn-boundary would
              // try to call sendTurn if turn_budget_exceeded auto_expand didn't block it
              const ch = store3.getChannelByName('run-turn-expand', '#findings')!
              store3.postChannelMessage({
                runId: 'run-turn-expand',
                channelId: ch.id,
                senderAgentId: null,
                senderLabel: 'peer',
                body: 'Unread message while hitting turn budget',
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx) {
              if (expandingA1) {
                a1TurnCallsDuringExpand += 1
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId === 'a1.1') {
          return {
            async onStart(ctx) {
              writeFileSync(join(ctx.options.workspacePath, 'done.txt'), 'ok\n', 'utf8')
              await ctx.mcp('propose_solution', { summary: 'Child won after turn-budget expand' })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch3 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store3,
        workspaceManager: wm3,
        drivers: harness3.drivers,
        config: makeConfig({
          branchFactor: 2,
          maxDepth: 1,
          maxAgents: 6,
          maxConcurrent: 2,
          verify: 'test -f done.txt',
          verifyMode: 'pass-fail',
        }),
        prompt: 'Turn budget expansion race test',
        runId: 'run-turn-expand',
        watchdog: { intervalMs: 50, defaultTurnBudget: 1, defaultIdleMs: 30_000 },
        synthesizeChildren: async () => {
          expandingA1 = true
          await new Promise((r) => setTimeout(r, 60))
          expandingA1 = false
          return [
            { hypothesis: 'Branch alpha via cache partitioning', angle: 'Sharded cache' },
            { hypothesis: 'Branch beta via streaming merge', angle: 'Streaming pipeline' },
          ]
        },
      }),
    )

    const res3 = await orch3.start()
    expect(res3.outcome).toBe('solved')
    expect(res3.winnerAgent?.id).toBe('a1.1')
    expect(a1TurnCallsDuringExpand).toBe(0)
    expect(harness3.getActiveHandleIds()).toEqual([])
  })

  it('isolates Critic MCP endpoint, preserves Human Gate on CAP_EXHAUSTED expand, queues concurrent approvals, and emits single source on manual expand', async () => {
    const root = makeTempDir('sprawl-gate-races-')
    const det = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'run-gate-races', detection: det })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const criticMcpUrls: string[] = []
    const openedGates: HumanGateState[] = []

    const harness = createScriptedDrivers({
      scripts: (agentId, opts) => {
        if (opts.env['SPRAWL_AGENT_ROLE'] === 'critic' || agentId.startsWith('critic-')) {
          criticMcpUrls.push(opts.mcpEndpointUrl)
          return {
            async onStart(ctx) {
              ctx.queue.push({
                type: 'text',
                text: JSON.stringify({
                  verdict: 'approved',
                  critique: 'Approved cleanly',
                  issues: [],
                  strengths: ['Verified'],
                  confidence: 0.9,
                }),
              })
              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.close()
            },
          }
        }
        return {
          async onStart(ctx) {
            writeFileSync(
              join(ctx.options.workspacePath, `${agentId}.md`),
              `# ${agentId}\n`,
              'utf8',
            )
            await ctx.mcp('propose_solution', {
              summary: `Proposal from ${agentId}`,
              artifacts: [`${agentId}.md`],
            })
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig({ branchFactor: 2, maxDepth: 0, maxAgents: 2, maxConcurrent: 2 }),
        prompt: 'Concurrent proposals with cap exhaustion on expand',
        runId: 'run-gate-races',
        autoApproveHumanGate: false,
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
        onEvent: (ev) => {
          if (ev.type === 'human_gate_opened') {
            openedGates.push(ev.gate)
          }
        },
      }),
    )

    const runPromise = orch.start()
    await waitForCondition(() => openedGates.length >= 1 && criticMcpUrls.length >= 2)

    // Critic must NEVER receive any worker MCP endpoint
    expect(criticMcpUrls).toEqual(['', ''])

    const firstProposalId = openedGates[0]!.proposal.id
    // Expanding when maxDepth=0 must throw CAP_EXHAUSTED and preserve the pending gate
    await expect(orch.expandHumanGate(firstProposalId)).rejects.toThrow(OrchestratorError)
    expect(orch.getPendingHumanGate()?.proposal.id).toBe(firstProposalId)
    expect(store.getRun('run-gate-races')?.status).toBe('paused_human')

    // Steering first gate must present the queued second Critic-approved proposal
    await orch.steerHumanGate(firstProposalId, 'Revise first proposal')
    await waitForCondition(() => openedGates.length >= 2)
    const secondProposalId = openedGates[1]!.proposal.id
    expect(secondProposalId).not.toBe(firstProposalId)

    await orch.acceptHumanGate(secondProposalId)
    const result = await runPromise
    expect(result.outcome).toBe('accepted')
    expect(result.winnerProposal?.id).toBe(secondProposalId)
    expect(harness.getActiveHandleIds()).toEqual([])

    // Manual expand emits exactly one children_spawned event with source: 'manual'
    const root2 = makeTempDir('sprawl-manual-expand-')
    const det2 = await detectWorkspace(root2)
    const wm2 = createWorkspaceManager({ runId: 'run-manual-expand', detection: det2 })
    await wm2.init()
    const store2 = SprawlStore.open(join(wm2.directories.runDir, 'state.db'))
    openStores.push(store2)

    const manualSpawnSources: string[] = []
    let a1Ready = false
    const harness2 = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              a1Ready = true
              ctx.queue.push({ type: 'text', text: 'a1 running' })
            },
          }
        }
        if (agentId === 'a1.1') {
          return {
            async onStart(ctx) {
              writeFileSync(join(ctx.options.workspacePath, 'ok.txt'), 'ok\n', 'utf8')
              await ctx.mcp('propose_solution', { summary: 'Manual expand child won' })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch2 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store2,
        workspaceManager: wm2,
        drivers: harness2.drivers,
        config: makeConfig({
          branchFactor: 2,
          maxDepth: 1,
          maxAgents: 6,
          maxConcurrent: 2,
          verify: 'test -f ok.txt',
          verifyMode: 'pass-fail',
        }),
        prompt: 'Manual expand source verification',
        runId: 'run-manual-expand',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
        onEvent: (ev) => {
          if (ev.type === 'children_spawned') {
            manualSpawnSources.push(ev.source)
          }
        },
      }),
    )

    const p2 = orch2.start()
    await waitForCondition(() => a1Ready)
    await orch2.expandAgent('a1', undefined, 'manual')
    const res2 = await p2
    expect(res2.outcome).toBe('solved')
    expect(manualSpawnSources).toEqual(['manual'])
    expect(harness2.getActiveHandleIds()).toEqual([])
  })

  it('cleans up git worktrees on cancel() and supports promoteBestOnCancel in numeric mode', async () => {
    // 1. Repo-mode cancel() removes all worktrees cleanly
    const repoRoot = initTempGitRepo()
    const det = await detectWorkspace(repoRoot)
    const wm = createWorkspaceManager({ runId: 'run-cancel-repo', detection: det })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    let startedCount = 0
    const harness = createScriptedDrivers({
      scripts: () => ({
        async onStart(ctx) {
          startedCount += 1
          ctx.queue.push({ type: 'text', text: 'working...' })
        },
      }),
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig({
          branchFactor: 2,
          maxDepth: 1,
          maxAgents: 4,
          maxConcurrent: 2,
          verify: 'test -f never.txt',
        }),
        prompt: 'Cancel and clean up worktrees',
        runId: 'run-cancel-repo',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      }),
    )

    const runPromise = orch.start()
    await waitForCondition(() => startedCount >= 2)
    expect(existsSync(join(wm.directories.worktreesDir, 'a1'))).toBe(true)
    expect(existsSync(join(wm.directories.worktreesDir, 'a2'))).toBe(true)

    await orch.cancel('User pressed Ctrl-C')
    const cancelledResult = await runPromise
    expect(cancelledResult.outcome).toBe('cancelled')
    expect(cancelledResult.run.status).toBe('cancelled')
    expect(existsSync(join(wm.directories.worktreesDir, 'a1'))).toBe(false)
    expect(existsSync(join(wm.directories.worktreesDir, 'a2'))).toBe(false)
    const worktreeList = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
    expect(worktreeList).not.toContain('run-cancel-repo')
    expect(harness.getActiveHandleIds()).toEqual([])

    // 2. Numeric-mode cancel() with promoteBestOnCancel promotes current best proposal
    const root2 = makeTempDir('sprawl-cancel-best-')
    const det2 = await detectWorkspace(root2)
    const wm2 = createWorkspaceManager({ runId: 'run-cancel-best', detection: det2 })
    await wm2.init()
    const store2 = SprawlStore.open(join(wm2.directories.runDir, 'state.db'))
    openStores.push(store2)

    const harness2 = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              writeFileSync(join(ctx.options.workspacePath, 'n.txt'), '81.5\n', 'utf8')
              await ctx.mcp('propose_solution', { summary: 'Score 81.5', artifacts: ['n.txt'] })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'text', text: 'a2 still searching' })
          },
        }
      },
    })

    const orch2 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store2,
        workspaceManager: wm2,
        drivers: harness2.drivers,
        config: makeConfig({
          branchFactor: 2,
          maxDepth: 1,
          maxAgents: 4,
          maxConcurrent: 2,
          verify: 'cat n.txt',
          verifyMode: 'numeric',
          direction: 'max',
        }),
        prompt: 'Promote best on cancel',
        runId: 'run-cancel-best',
        promoteBestOnCancel: true,
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      }),
    )

    const p2 = orch2.start()
    await waitForCondition(
      () => orch2.getRunId() !== null && orch2.getSnapshot().bestProposal?.verifierScore === 81.5,
    )
    await orch2.cancel('Stopping early with best result')
    const bestResult = await p2
    expect(bestResult.outcome).toBe('best_of_sprawl')
    expect(bestResult.winnerProposal?.verifierScore).toBe(81.5)
    expect(harness2.getActiveHandleIds()).toEqual([])
  })

  it('wakes sleeping parent via sleeping->queued->running on child crash, ignores #dead-ends wakes, deduplicates MCP events, and rejects terminal / handles headless resume', async () => {
    // 1. Child failure wakes parent through sleeping -> queued -> running + dedupes MCP events
    const root = makeTempDir('sprawl-child-fail-')
    const det = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'run-child-fail', detection: det })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    let parentSawChildFailure = false
    let a2TurnCount = 0
    const a1Transitions: string[] = []
    const mcpMessageEventIds: number[] = []

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              await ctx.mcp('spawn_children', {
                children: [
                  { hypothesis: 'Crash-prone native extension path', angle: 'FFI bindings' },
                  { hypothesis: 'Pure TypeScript parser path', angle: 'Portable runtime' },
                ],
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, msg) {
              if (msg.includes('a1.1') && msg.includes('failed')) {
                parentSawChildFailure = true
                // Allow a watchdog reconciliation tick to run and verify MCP message isn't double-emitted
                await ctx.mcp('post_message', {
                  channel: 'dead-ends',
                  body: 'FFI child crashed; avoid native path',
                })
                await new Promise((r) => setTimeout(r, 40))
                writeFileSync(join(ctx.options.workspacePath, 'recovered.ok'), 'ok\n', 'utf8')
                await ctx.mcp('propose_solution', { summary: 'Parent recovered after child crash' })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId === 'a1.1') {
          return {
            async onStart(ctx) {
              ctx.queue.push({ type: 'error', text: 'fatal segfault in child' })
              ctx.queue.push({ type: 'exit', exitCode: 1 })
              ctx.queue.close()
            },
          }
        }
        if (agentId === 'a2') {
          return {
            async onStart(ctx) {
              a2TurnCount += 1
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx) {
              a2TurnCount += 1
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig({
          branchFactor: 2,
          maxDepth: 2,
          maxAgents: 8,
          maxConcurrent: 2,
          verify: 'test -f recovered.ok',
          verifyMode: 'pass-fail',
        }),
        prompt: 'Recover parent from child crash',
        runId: 'run-child-fail',
        watchdog: { intervalMs: 15, defaultIdleMs: 30_000 },
        onEvent: (ev) => {
          if (ev.type === 'agent_status_changed' && ev.agent.id === 'a1') {
            a1Transitions.push(`${ev.previousStatus}->${ev.agent.status}`)
          }
          if (ev.type === 'message_posted' && ev.channelKind === 'dead_ends') {
            mcpMessageEventIds.push(ev.message.id)
          }
        },
      }),
    )

    const result = await orch.start()
    expect(result.outcome).toBe('solved')
    expect(result.winnerAgent?.id).toBe('a1')
    expect(parentSawChildFailure).toBe(true)
    expect(store.getAgent('a1.1')?.status).toBe('failed')
    // Parent wake followed sleeping -> queued -> running state machine contract
    expect(a1Transitions).toContain('sleeping->queued')
    expect(a1Transitions).toContain('queued->running')
    // Sleeping a2 was NOT woken by the #dead-ends message
    expect(a2TurnCount).toBe(1)
    // In-process MCP #dead-ends message was emitted strictly once (not double-handled on reconciliation)
    expect(mcpMessageEventIds).toHaveLength(1)
    expect(harness.getActiveHandleIds()).toEqual([])

    // 2. Resuming an already-completed terminal run rejects immediately with INVALID_STATE
    const orchResumeTerminal = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig(),
        runId: 'run-child-fail',
        resume: true,
      }),
    )
    await expect(orchResumeTerminal.start()).rejects.toThrow(OrchestratorError)

    // 3. Headless resume auto-accepts an already Critic-approved pending proposal & marks orphaned critic terminal
    const root2 = makeTempDir('sprawl-headless-resume-')
    const det2 = await detectWorkspace(root2)
    const wm2 = createWorkspaceManager({ runId: 'run-headless-resume', detection: det2 })
    await wm2.init()
    const store2 = SprawlStore.open(join(wm2.directories.runDir, 'state.db'))
    openStores.push(store2)

    const { run: hrRun, channels } = store2.createRun({
      id: 'run-headless-resume',
      prompt: 'Resume paused_human in headless mode',
      mode: 'non-repo',
      rootPath: root2,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    const wsA1 = await wm2.createRootWorkspace('a1')
    writeFileSync(join(wsA1.path, 'brief.md'), '# Approved\n', 'utf8')
    store2.createAgent({
      id: 'a1',
      runId: hrRun.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsA1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const orphanCritic = store2.createAgent({
      id: 'critic-crashed',
      runId: hrRun.id,
      depth: 0,
      role: 'critic',
      hypothesis: 'Audit',
      angle: 'Refute',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'running',
      workspacePath: wsA1.path,
    })
    const prop = store2.createProposal({
      runId: hrRun.id,
      agentId: 'a1',
      summary: 'Already Critic-approved brief',
      artifacts: ['brief.md'],
    })
    store2.recordProposalCriticVerdict(prop.id, {
      criticAgentId: orphanCritic.id,
      verdict: 'approved',
    })
    store2.recordProposalHumanDecision(prop.id, 'pending')
    store2.updateRunStatus(hrRun.id, 'paused_human')

    const harness2 = createScriptedDrivers({
      scripts: () => ({
        async onStart(ctx) {
          ctx.queue.push({ type: 'turn_complete' })
        },
      }),
    })

    const orchHeadlessResume = trackOrchestrator(
      createSwarmOrchestrator({
        store: store2,
        workspaceManager: wm2,
        drivers: harness2.drivers,
        config: makeConfig({ headless: true }),
        runId: hrRun.id,
        resume: true,
        autoApproveHumanGate: true,
      }),
    )

    const resumedHeadlessResult = await orchHeadlessResume.start()
    expect(resumedHeadlessResult.outcome).toBe('accepted')
    expect(resumedHeadlessResult.winnerProposal?.id).toBe(prop.id)
    expect(store2.getAgent(orphanCritic.id)?.status).toBe('cancelled')
    expect(harness2.getActiveHandleIds()).toEqual([])
  })

  it('resolves queued winning proposers cleanly during live wake-during-verification and on crash resume (headless & interactive)', async () => {
    // 1. Live wake-during-verification: a1 sleeps after proposing, a2 holds the sole semaphore slot
    //    and posts to #findings -> a1 transitions sleeping -> queued while its verifier is still in-flight ->
    //    verifier passes and transitions a1 queued -> completed without InvalidAgentTransitionError.
    const root1 = makeTempDir('sprawl-queued-win-live-')
    const det1 = await detectWorkspace(root1)
    const wm1 = createWorkspaceManager({ runId: 'run-queued-win-live', detection: det1 })
    await wm1.init()
    const store1 = SprawlStore.open(join(wm1.directories.runDir, 'state.db'))
    openStores.push(store1)

    let a1SawQueuedBeforeWin = false
    const harness1 = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              writeFileSync(join(ctx.options.workspacePath, 'win.ok'), 'ok\n', 'utf8')
              await ctx.mcp('propose_solution', { summary: 'Passing solution under slow verify' })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            // Post a #findings message while holding the sole concurrency slot so sleeping a1 becomes queued
            await ctx.mcp('post_message', {
              channel: 'findings',
              body: 'Observed cache miss pattern while a1 verifier is in flight',
            })
            if (store1.getAgent('a1')?.status === 'queued') {
              a1SawQueuedBeforeWin = true
            }
            // Hold the slot until a1's slow verifier resolves and cancels us
            ctx.queue.push({ type: 'text', text: 'holding slot during verification' })
          },
        }
      },
    })

    const orch1 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store1,
        workspaceManager: wm1,
        drivers: harness1.drivers,
        config: makeConfig({
          branchFactor: 2,
          maxDepth: 1,
          maxAgents: 4,
          maxConcurrent: 1,
          verify: 'sleep 0.15 && test -f win.ok',
          verifyMode: 'pass-fail',
        }),
        prompt: 'Queued proposer resolution during live verification',
        runId: 'run-queued-win-live',
        watchdog: { intervalMs: 25, defaultIdleMs: 30_000 },
      }),
    )

    const liveResult = await orch1.start()
    expect(a1SawQueuedBeforeWin).toBe(true)
    expect(liveResult.outcome).toBe('solved')
    expect(liveResult.winnerAgent?.id).toBe('a1')
    expect(store1.getAgent('a1')?.status).toBe('completed')
    expect(harness1.getActiveHandleIds()).toEqual([])

    // 2. Crash resume where winning proposer was `running` at crash time (reset to `queued` on resume):
    //    verify BOTH headless auto-accept and interactive acceptHumanGate succeed without InvalidAgentTransitionError.
    for (const mode of ['headless', 'interactive'] as const) {
      const root = makeTempDir(`sprawl-queued-win-${mode}-`)
      const det = await detectWorkspace(root)
      const runId = `run-queued-win-${mode}`
      const wm = createWorkspaceManager({ runId, detection: det })
      await wm.init()
      const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
      openStores.push(store)

      const { run, channels } = store.createRun({
        id: runId,
        prompt: `Resume with running proposer (${mode})`,
        mode: 'non-repo',
        rootPath: root,
        branchFactor: 2,
        maxDepth: 1,
        maxAgents: 4,
        maxConcurrent: 2,
      })
      const wsA1 = await wm.createRootWorkspace('a1')
      writeFileSync(join(wsA1.path, 'solution.md'), '# Winner\n', 'utf8')
      store.createAgent({
        id: 'a1',
        runId: run.id,
        depth: 0,
        hypothesis: 'Winning branch',
        angle: 'Direct proof',
        profileName: 'agy-high',
        harness: 'agy',
        status: 'running', // Orphaned running -> resetOrphanedRunningAgents turns this into `queued`
        workspacePath: wsA1.path,
        scopedChannelId: channels.rootScoped.id,
      })
      const critic = store.createAgent({
        id: `critic-${mode}`,
        runId: run.id,
        depth: 0,
        role: 'critic',
        hypothesis: 'Audit',
        angle: 'Refute',
        profileName: 'pi-default',
        harness: 'pi',
        status: 'completed',
        workspacePath: wsA1.path,
      })
      const prop = store.createProposal({
        runId: run.id,
        agentId: 'a1',
        summary: 'Approved proposal from orphaned running agent',
        artifacts: ['solution.md'],
      })
      store.recordProposalCriticVerdict(prop.id, { criticAgentId: critic.id, verdict: 'approved' })
      store.recordProposalHumanDecision(prop.id, 'pending')
      store.updateRunStatus(run.id, 'paused_human')

      const harness = createScriptedDrivers({
        scripts: () => ({
          async onStart(ctx) {
            ctx.queue.push({ type: 'turn_complete' })
          },
        }),
      })

      const openedGates: HumanGateState[] = []
      const orch = trackOrchestrator(
        createSwarmOrchestrator({
          store,
          workspaceManager: wm,
          drivers: harness.drivers,
          config: makeConfig({ headless: mode === 'headless' }),
          runId: run.id,
          resume: true,
          autoApproveHumanGate: mode === 'headless',
          onEvent: (ev) => {
            if (ev.type === 'human_gate_opened') {
              openedGates.push(ev.gate)
            }
          },
        }),
      )

      const runPromise = orch.start()
      if (mode === 'interactive') {
        await waitForCondition(() => openedGates.length >= 1)
        expect(store.getAgent('a1')?.status).toBe('queued')
        await orch.acceptHumanGate(prop.id)
      }
      const resumedResult = await runPromise
      expect(resumedResult.outcome).toBe('accepted')
      expect(resumedResult.winnerProposal?.id).toBe(prop.id)
      expect(store.getAgent('a1')?.status).toBe('completed')
      expect(harness.getActiveHandleIds()).toEqual([])
    }
  })

  it('stops hung child on time_budget_exceeded under --max-concurrent 1 so parent wakes without semaphore deadlock, and preserves Human Gate on failed expand', async () => {
    // 1. --max-concurrent 1: parent a1 spawns children; child a1.1 hangs without turn_complete/exit.
    //    Watchdog sweep fires time_budget_exceeded -> wake_parent -> stops a1.1, transitions running -> sleeping,
    //    releases the sole semaphore slot, wakes parent a1, and parent prunes & solves without deadlocking.
    const root1 = makeTempDir('sprawl-hung-child-mc1-')
    const det1 = await detectWorkspace(root1)
    const wm1 = createWorkspaceManager({ runId: 'run-hung-child-mc1', detection: det1 })
    await wm1.init()
    const store1 = SprawlStore.open(join(wm1.directories.runDir, 'state.db'))
    openStores.push(store1)

    let parentSawStallAlert = false
    let childWasSleepingWhenParentWoke = false
    const hungChildStoppedRefs: Array<{ stopped: boolean }> = []
    const harness1 = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              await ctx.mcp('spawn_children', {
                children: [
                  { hypothesis: 'Infinite loop solver path', angle: 'Brute force search' },
                  { hypothesis: 'Memoized dynamic programming path', angle: 'Tabular DP' },
                ],
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, message) {
              if (message.includes('a1.1') && message.includes('time_budget_exceeded')) {
                parentSawStallAlert = true
                childWasSleepingWhenParentWoke = store1.getAgent('a1.1')?.status === 'sleeping'
                await ctx.mcp('prune_branch', {
                  child_agent_id: 'a1.1',
                  reason: 'Child hung past watchdog idle budget',
                })
                writeFileSync(join(ctx.options.workspacePath, 'unblocked.ok'), 'ok\n', 'utf8')
                await ctx.mcp('propose_solution', {
                  summary: 'Parent woke without deadlock and solved after hung child',
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId === 'a1.1') {
          return {
            async onStart(ctx) {
              // Hang indefinitely by never emitting turn_complete or exit
              hungChildStoppedRefs.push(ctx.stoppedRef)
              ctx.queue.push({ type: 'text', text: 'hanging forever...' })
            },
          }
        }
        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch1 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store1,
        workspaceManager: wm1,
        drivers: harness1.drivers,
        config: makeConfig({
          branchFactor: 1,
          maxDepth: 2,
          maxAgents: 6,
          maxConcurrent: 1,
          verify: 'test -f unblocked.ok',
          verifyMode: 'pass-fail',
        }),
        prompt: 'Recover parent from hung child under max-concurrent 1',
        runId: 'run-hung-child-mc1',
        watchdog: { intervalMs: 20, defaultIdleMs: 80 },
      }),
    )

    const deadlockFreeResult = await orch1.start()
    expect(hungChildStoppedRefs[0]?.stopped).toBe(true)
    expect(childWasSleepingWhenParentWoke).toBe(true)
    expect(parentSawStallAlert).toBe(true)
    expect(deadlockFreeResult.outcome).toBe('solved')
    expect(deadlockFreeResult.winnerAgent?.id).toBe('a1')
    expect(store1.getAgent('a1.1')?.status).toBe('pruned')
    expect(harness1.getPeakConcurrency()).toBe(1)
    expect(harness1.getActiveHandleIds()).toEqual([])

    // 2. expandHumanGate preserves pendingHumanGate & paused_human when expandAgent fails (e.g. invalid customChildren)
    const root2 = makeTempDir('sprawl-gate-expand-fail-')
    const det2 = await detectWorkspace(root2)
    const wm2 = createWorkspaceManager({ runId: 'run-gate-expand-fail', detection: det2 })
    await wm2.init()
    const store2 = SprawlStore.open(join(wm2.directories.runDir, 'state.db'))
    openStores.push(store2)

    const openedGates: HumanGateState[] = []
    const harness2 = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId.startsWith('critic-')) {
          return {
            async onStart(ctx) {
              ctx.queue.push({
                type: 'text',
                text: JSON.stringify({
                  verdict: 'approved',
                  critique: 'Approved for human review',
                  issues: [],
                  strengths: ['Clean'],
                  confidence: 0.9,
                }),
              })
              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.close()
            },
          }
        }
        return {
          async onStart(ctx) {
            writeFileSync(join(ctx.options.workspacePath, 'proposal.md'), '# Draft\n', 'utf8')
            await ctx.mcp('propose_solution', { summary: 'Draft for gate expand failure test' })
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch2 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store2,
        workspaceManager: wm2,
        drivers: harness2.drivers,
        config: makeConfig({ branchFactor: 1, maxDepth: 2, maxAgents: 6, maxConcurrent: 2 }),
        prompt: 'Preserve Human Gate when expandAgent throws',
        runId: 'run-gate-expand-fail',
        autoApproveHumanGate: false,
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
        onEvent: (ev) => {
          if (ev.type === 'human_gate_opened') {
            openedGates.push(ev.gate)
          }
        },
      }),
    )

    const p2 = orch2.start()
    await waitForCondition(() => openedGates.length >= 1)
    const gateProposalId = openedGates[0]!.proposal.id

    // Passing duplicate hypotheses violates Diversity Contract inside expandAgent -> must NOT lose the gate!
    await expect(
      orch2.expandHumanGate(gateProposalId, [
        { hypothesis: 'Identical hypothesis text', angle: 'Same angle' },
        { hypothesis: 'Identical hypothesis text', angle: 'Same angle' },
      ]),
    ).rejects.toThrow()

    expect(orch2.getPendingHumanGate()?.proposal.id).toBe(gateProposalId)
    expect(store2.getRun('run-gate-expand-fail')?.status).toBe('paused_human')
    expect(store2.getProposal(gateProposalId)?.humanDecision).toBe('pending')

    // Because the gate was preserved, accepting it afterward succeeds cleanly
    await orch2.acceptHumanGate(gateProposalId)
    const res2 = await p2
    expect(res2.outcome).toBe('accepted')
    expect(res2.winnerProposal?.id).toBe(gateProposalId)
    expect(harness2.getActiveHandleIds()).toEqual([])
  })

  it('stalls hung numeric leading workers, preserves --max-concurrent 1 on warm sendTurn() failure, and finalizes pre-verified winners on resume', async () => {
    // 1. Numeric best-of-sprawl leading worker hangs in `running` without --max-time ->
    //    watchdog sweep detects time_budget_exceeded and auto-expands (not permanently exempted!).
    const root1 = makeTempDir('sprawl-num-hang-')
    const det1 = await detectWorkspace(root1)
    const wm1 = createWorkspaceManager({ runId: 'run-num-hang', detection: det1 })
    await wm1.init()
    const store1 = SprawlStore.open(join(wm1.directories.runDir, 'state.db'))
    openStores.push(store1)

    const stallReasons1: string[] = []
    const harness1 = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              writeFileSync(join(ctx.options.workspacePath, 'score.txt'), '50\n', 'utf8')
              await ctx.mcp('propose_solution', { summary: 'Leading 50 then hang' })
              // Hang indefinitely mid-turn after scoring 50 (below target 90)
              ctx.queue.push({ type: 'text', text: 'leading worker hung mid-turn' })
            },
          }
        }
        if (agentId === 'a1.1') {
          return {
            async onStart(ctx) {
              writeFileSync(join(ctx.options.workspacePath, 'score.txt'), '95\n', 'utf8')
              await ctx.mcp('propose_solution', { summary: 'Expanded child hit target 95' })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch1 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store1,
        workspaceManager: wm1,
        drivers: harness1.drivers,
        config: makeConfig({
          branchFactor: 1,
          maxDepth: 1,
          maxAgents: 4,
          maxConcurrent: 2,
          verify: 'cat score.txt',
          verifyMode: 'numeric',
          direction: 'max',
          targetScore: 90,
        }),
        prompt: 'Numeric leader hang recovery',
        runId: 'run-num-hang',
        watchdog: { intervalMs: 20, defaultIdleMs: 80 },
        onEvent: (ev) => {
          if (ev.type === 'watchdog_stall_detected') {
            stallReasons1.push(`${ev.agentId}:${ev.reason}:${ev.action}`)
          }
        },
      }),
    )

    const res1 = await orch1.start()
    expect(res1.outcome).toBe('solved')
    expect(res1.winnerAgent?.id).toBe('a1.1')
    expect(res1.winnerProposal?.verifierScore).toBe(95)
    expect(stallReasons1).toContain('a1:time_budget_exceeded:auto_expand')
    expect(harness1.getActiveHandleIds()).toEqual([])

    // 2. Dead warm-session sendTurn() recovery under --max-concurrent 1 preserves slot enforcement
    const root2 = makeTempDir('sprawl-warm-fail-mc1-')
    const det2 = await detectWorkspace(root2)
    const wm2 = createWorkspaceManager({ runId: 'run-warm-fail-mc1', detection: det2 })
    await wm2.init()
    const store2 = SprawlStore.open(join(wm2.directories.runDir, 'state.db'))
    openStores.push(store2)

    let activeSessions = 0
    let peakSessions = 0
    let a1StartCount = 0
    let a2SawConcurrentA1 = false
    const liveIds2 = new Set<string>()

    const makeWarmFailDriver = (kind: HarnessKind): CliDriver => ({
      kind,
      async checkAvailable() {
        return { available: true }
      },
      async start(options): Promise<AgentSessionHandle> {
        const queue = new AsyncEventQueue<AgentTurnEvent>()
        liveIds2.add(options.agentId)
        const mcp = (tool: string, args: Record<string, unknown>) =>
          callMcpTool(options.mcpEndpointUrl, tool, args)

        let inTurn = true
        activeSessions += 1
        if (activeSessions > peakSessions) {
          peakSessions = activeSessions
        }
        const endTurn = () => {
          if (inTurn) {
            inTurn = false
            activeSessions = Math.max(0, activeSessions - 1)
          }
        }

        if (options.agentId === 'a1') {
          a1StartCount += 1
          const attempt = a1StartCount
          if (attempt === 1) {
            void Promise.resolve().then(() => {
              endTurn()
              queue.push({ type: 'turn_complete' })
            })
            return {
              pid: undefined,
              sessionId: 'sess-a1-warm',
              async sendTurn() {
                throw new Error('EPIPE warm session dead')
              },
              events: () => queue,
              async stop() {
                endTurn()
                liveIds2.delete(options.agentId)
                queue.close()
              },
            }
          }
          // Fresh restarted session after warm sendTurn() failed: hold slot for 60ms then solve
          void (async () => {
            try {
              await new Promise((r) => setTimeout(r, 60))
              writeFileSync(join(options.workspacePath, 'mc1.ok'), 'ok\n', 'utf8')
              await mcp('propose_solution', { summary: 'Solved after dead warm restart' })
              endTurn()
              queue.push({ type: 'turn_complete' })
            } catch {
              endTurn()
            }
          })()
        } else if (options.agentId === 'a2') {
          // a2 runs once a1 sleeps, posts #findings to queue a high-priority wake for a1 while a3 is still queued
          void (async () => {
            try {
              await mcp('post_message', {
                channel: 'findings',
                body: 'Novel insight that wakes a1 warm session',
              })
              if (activeSessions > 1) {
                a2SawConcurrentA1 = true
              }
              endTurn()
              queue.push({ type: 'turn_complete' })
            } catch {
              endTurn()
            }
          })()
        } else {
          // a3 stays queued behind a1's high-priority wake; if a1's dead warm session leaked the slot,
          // a3 would immediately start concurrently with a1's restarted session and push peakSessions > 1!
          void (async () => {
            try {
              await new Promise((r) => setTimeout(r, 40))
              if (activeSessions > 1) {
                a2SawConcurrentA1 = true
              }
              endTurn()
              queue.push({ type: 'turn_complete' })
            } catch {
              endTurn()
            }
          })()
        }

        return {
          pid: undefined,
          sessionId: options.resumeSessionId ?? `sess-${options.agentId}`,
          async sendTurn() {
            inTurn = true
            activeSessions += 1
            if (activeSessions > peakSessions) {
              peakSessions = activeSessions
            }
            await new Promise((r) => setTimeout(r, 20))
            endTurn()
            queue.push({ type: 'turn_complete' })
          },
          events: () => queue,
          async stop() {
            endTurn()
            liveIds2.delete(options.agentId)
            queue.close()
          },
        }
      },
    })

    const orch2 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store2,
        workspaceManager: wm2,
        drivers: new Map<HarnessKind, CliDriver>([
          ['agy', makeWarmFailDriver('agy')],
          ['pi', makeWarmFailDriver('pi')],
        ]),
        config: makeConfig({
          branchFactor: 3,
          maxDepth: 1,
          maxAgents: 6,
          maxConcurrent: 1,
          verify: 'test -f mc1.ok',
          verifyMode: 'pass-fail',
        }),
        prompt: 'Warm sendTurn failure slot enforcement under max-concurrent 1',
        runId: 'run-warm-fail-mc1',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      }),
    )

    const res2 = await orch2.start()
    expect(res2.outcome).toBe('solved')
    expect(res2.winnerAgent?.id).toBe('a1')
    expect(a1StartCount).toBe(2)
    expect(a2SawConcurrentA1).toBe(false)
    expect(peakSessions).toBe(1)
    expect([...liveIds2]).toEqual([])

    // 3. sprawl resume finalizes an already-verified passing pass-fail winner_proposal_id immediately
    const root3 = makeTempDir('sprawl-resume-prewon-')
    const exportDir3 = join(root3, 'prewon-export')
    const det3 = await detectWorkspace(root3)
    const wm3 = createWorkspaceManager({ runId: 'run-resume-prewon', detection: det3 })
    await wm3.init()
    const store3 = SprawlStore.open(join(wm3.directories.runDir, 'state.db'))
    openStores.push(store3)

    const { run: preRun, channels: preChannels } = store3.createRun({
      id: 'run-resume-prewon',
      prompt: 'Crash right after verifier committed winner_proposal_id',
      mode: 'non-repo',
      rootPath: root3,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
      verifyCmd: 'test -f answer.txt',
      verifyMode: 'pass-fail',
    })
    const wsPre1 = await wm3.createRootWorkspace('a1')
    const wsPre2 = await wm3.createRootWorkspace('a2')
    writeFileSync(join(wsPre1.path, 'answer.txt'), 'verified-before-crash\n', 'utf8')
    store3.createAgent({
      id: 'a1',
      runId: preRun.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsPre1.path,
      scopedChannelId: preChannels.rootScoped.id,
    })
    store3.createAgent({
      id: 'a2',
      runId: preRun.id,
      depth: 0,
      hypothesis: 'H2',
      angle: 'A2',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'running',
      workspacePath: wsPre2.path,
      scopedChannelId: preChannels.rootScoped.id,
    })
    const preProp = store3.createProposal({
      runId: preRun.id,
      agentId: 'a1',
      summary: 'Already passed before crash',
      artifacts: ['answer.txt'],
    })
    store3.recordProposalVerifierResult(preProp.id, { exitCode: 0, output: 'PASS' })
    store3.setRunWinnerProposal(preRun.id, preProp.id)

    const harness3 = createScriptedDrivers({
      scripts: () => ({
        async onStart(ctx) {
          ctx.queue.push({ type: 'turn_complete' })
        },
      }),
    })

    const orch3 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store3,
        workspaceManager: wm3,
        drivers: harness3.drivers,
        config: makeConfig({ verify: 'test -f answer.txt', verifyMode: 'pass-fail' }),
        runId: preRun.id,
        resume: true,
        outputDir: exportDir3,
      }),
    )

    const res3 = await orch3.start()
    expect(res3.outcome).toBe('solved')
    expect(res3.run.status).toBe('completed')
    expect(res3.winnerProposal?.id).toBe(preProp.id)
    expect(res3.winnerAgent?.id).toBe('a1')
    expect(store3.getAgent('a1')?.status).toBe('completed')
    expect(store3.getAgent('a2')?.status).toBe('cancelled')
    expect(harness3.getStartedOptions()).toHaveLength(0)
    expect(readFileSync(join(exportDir3, 'answer.txt'), 'utf8')).toContain('verified-before-crash')
    expect(harness3.getActiveHandleIds()).toEqual([])
  })

  it('prevents mid-turn sendTurn after clean-exit restart when old stop() overlaps slow driver.start() and mid-turn steer()', async () => {
    const root = makeTempDir('sprawl-orch-clean-race-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-clean-race', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    let a1StartCount = 0
    let a1Queue1: AsyncEventQueue<AgentTurnEvent> | undefined
    let a1Queue2: AsyncEventQueue<AgentTurnEvent> | undefined
    const a1Session2SendTurns: string[] = []
    let a1Session2ActiveTurn = false
    let midTurnSendTurnObserved = false

    let a1Started1!: () => void
    const a1Started1Promise = new Promise<void>((r) => {
      a1Started1 = r
    })
    let stop1Entered!: () => void
    const stop1EnteredPromise = new Promise<void>((r) => {
      stop1Entered = r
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
    let a1Session2Delivered!: () => void
    const a1Session2DeliveredPromise = new Promise<void>((r) => {
      a1Session2Delivered = r
    })

    const makeDriver = (kind: HarnessKind): CliDriver => ({
      kind,
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        if (opts.agentId !== 'a1') {
          q.push({ type: 'turn_complete' })
          return {
            pid: undefined,
            sessionId: `sess-${opts.agentId}`,
            async sendTurn() {
              q.push({ type: 'turn_complete' })
            },
            events: () => q,
            async stop() {
              q.close()
            },
          }
        }

        a1StartCount += 1
        if (a1StartCount === 1) {
          a1Queue1 = q
          a1Started1()
          return {
            pid: undefined,
            sessionId: 'sess-a1-race',
            async sendTurn() {},
            events: () => q,
            async stop() {
              q.close()
              stop1Entered()
              await stop1Gate
            },
          }
        }

        a1Queue2 = q
        start2Entered()
        await start2Gate
        a1Session2ActiveTurn = true
        return {
          pid: undefined,
          sessionId: opts.resumeSessionId ?? 'sess-a1-race',
          async sendTurn(message: string) {
            if (a1Session2ActiveTurn) {
              midTurnSendTurnObserved = true
            }
            a1Session2SendTurns.push(message)
            a1Session2Delivered()
            q.push({ type: 'turn_complete' })
          },
          events: () => q,
          async stop() {
            q.close()
          },
        }
      },
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([
          ['agy', makeDriver('agy')],
          ['pi', makeDriver('pi')],
        ]),
        config: makeConfig({ branchFactor: 2, maxConcurrent: 2 }),
        prompt: 'End-to-end clean-exit restart race protection',
        runId: 'orch-clean-race',
        watchdog: { intervalMs: 60_000 },
      }),
    )

    const runPromise = orch.start()
    await a1Started1Promise

    // Post unread finding so a1 immediately reschedules a fresh session on clean exit
    const findingsCh = store.getChannelByName('orch-clean-race', '#findings')!
    store.postChannelMessage({
      runId: 'orch-clean-race',
      channelId: findingsCh.id,
      senderAgentId: null,
      senderLabel: 'peer',
      body: 'Unread finding before clean exit',
    })
    a1Queue1?.push({ type: 'exit', exitCode: 0 })
    a1Queue1?.close()

    await Promise.all([stop1EnteredPromise, start2EnteredPromise])

    // Release session 1 stop() while session 2 is still awaiting driver.start(), and give
    // session 1's .finally time to complete before session 2 finishes starting.
    releaseStop1()
    await new Promise((r) => setTimeout(r, 25))

    // Finish starting session 2, then steer a1 mid-turn via orchestrator.steer()
    releaseStart2()
    await new Promise((r) => setTimeout(r, 25))

    await orch.steer({ scope: 'agent', agentId: 'a1' }, 'Mid-turn steering directive')
    await new Promise((r) => setTimeout(r, 25))

    // Must NOT have invoked sendTurn mid-turn!
    expect(midTurnSendTurnObserved).toBe(false)
    expect(a1Session2SendTurns).toEqual([])

    // Completing session 2's turn delivers the queued steering at the turn boundary
    a1Session2ActiveTurn = false
    a1Queue2?.push({ type: 'turn_complete' })
    await a1Session2DeliveredPromise

    expect(midTurnSendTurnObserved).toBe(false)
    expect(a1Session2SendTurns).toHaveLength(1)
    expect(a1Session2SendTurns[0]).toContain('Mid-turn steering directive')

    await orch.cancel('Race verified')
    const result = await runPromise
    expect(result.outcome).toBe('cancelled')
  })

  it('closes expandAgent() races against in-flight driver.start() and freshly granted queued slots while preserving --max-concurrent 1', async () => {
    const root = makeTempDir('sprawl-orch-expand-race-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-expand-race', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    let a1StartEntered!: () => void
    const a1StartEnteredPromise = new Promise<void>((r) => {
      a1StartEntered = r
    })
    let releaseA1Start!: () => void
    const a1StartGate = new Promise<void>((r) => {
      releaseA1Start = r
    })

    let activeDrivers = 0
    let maxObservedConcurrency = 0
    let a1StopCount = 0
    let a2StartCount = 0
    let a1ChildStarted = 0
    let a2ChildStarted = 0
    let a1ChildrenStartedResolve!: () => void
    const a1ChildrenStartedPromise = new Promise<void>((r) => {
      a1ChildrenStartedResolve = r
    })
    let a2ChildrenStartedResolve!: () => void

    const makeDriver = (kind: HarnessKind): CliDriver => ({
      kind,
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        if (opts.agentId === 'a1') {
          a1StartEntered()
          await a1StartGate
          const q = new AsyncEventQueue<AgentTurnEvent>()
          return {
            pid: undefined,
            sessionId: 'sess-a1-aborted',
            async sendTurn() {},
            events: () => q,
            async stop() {
              a1StopCount += 1
              q.close()
            },
          }
        }
        if (opts.agentId === 'a2') {
          a2StartCount += 1
        }
        activeDrivers += 1
        maxObservedConcurrency = Math.max(maxObservedConcurrency, activeDrivers)
        const q = new AsyncEventQueue<AgentTurnEvent>()
        let released = false
        const releaseActive = (): void => {
          if (!released) {
            released = true
            activeDrivers -= 1
          }
        }
        setTimeout(() => {
          releaseActive()
          q.push({ type: 'turn_complete' })
          if (opts.agentId.startsWith('a1.')) {
            a1ChildStarted += 1
            if (a1ChildStarted >= 2) {
              a1ChildrenStartedResolve()
            }
          } else if (opts.agentId.startsWith('a2.')) {
            a2ChildStarted += 1
            if (a2ChildStarted >= 2) {
              a2ChildrenStartedResolve()
            }
          }
        }, 15)
        return {
          pid: undefined,
          sessionId: `sess-${opts.agentId}`,
          async sendTurn() {
            q.push({ type: 'turn_complete' })
          },
          events: () => q,
          async stop() {
            releaseActive()
            q.close()
          },
        }
      },
    })

    let triggeredQueuedA2Expand = false
    let expandA2Promise: Promise<unknown> | undefined

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([
          ['agy', makeDriver('agy')],
          ['pi', makeDriver('pi')],
        ]),
        config: makeConfig({ branchFactor: 2, maxDepth: 2, maxAgents: 10, maxConcurrent: 1 }),
        prompt: 'Expand racing driver.start and queued slot grant',
        runId: 'orch-expand-race',
        watchdog: { intervalMs: 60_000 },
        synthesizeChildren: async ({ parent }) => [
          {
            hypothesis: `Distinct sub-branch alpha for ${parent.id}`,
            angle: `Analytical decomposition of ${parent.id}`,
          },
          {
            hypothesis: `Distinct sub-branch beta for ${parent.id}`,
            angle: `Empirical stress testing of ${parent.id}`,
          },
        ],
      }),
    )

    // Race 2 hook: after a1's expansion stops a1 and frees its slot, a1's children are queued
    // behind a2? No — a2 was ALREADY queued at bootstrap before a1 expanded!
    // Wait: during expandAgent('a1'), when a1's aborted driver.start() stops and releases its slot,
    // semaphore.release('a1') IMMEDIATELY grants the slot to queued a2, and right after stopAgent
    // returns, expandBranch emits a1 -> sleeping. To test the exact 1-microtask window between
    // semaphore.release() granting a2's slot and enqueueAgentSlot('a2') resuming, trigger
    // expandAgent('a2') synchronously on a1.1's sleeping transition while a2 is queued behind a1.1,
    // OR synchronously inside a1's stop() right after a1's slot isn't freed yet.
    // Here we test BOTH:
    //  - Race 1: expandAgent('a1') racing in-flight driver.start('a1')
    //  - Race 2: a1's handle.stop() finishes and releases slot -> semaphore immediately grants slot
    //    to queued a2 -> expandAgent('a2') is invoked synchronously when a2 is queued with an active
    //    slot (via a2's first status listener on a1's sleeping event in a second dedicated run below).
    const runPromise = orch.start()
    await a1StartEnteredPromise

    // Race 1: expand a1 WHILE a1 is awaiting driver.start()
    const expandA1Promise = orch.expandAgent('a1')
    releaseA1Start()

    const expandedA1 = await expandA1Promise
    expect(expandedA1.children).toHaveLength(2)
    expect(a1StopCount).toBeGreaterThanOrEqual(1)
    expect(store.getAgent('a1')?.status).toBe('sleeping')

    await a1ChildrenStartedPromise
    expect(maxObservedConcurrency).toBe(1)

    await orch.cancel('Expand driver.start race verified')
    const result = await runPromise
    expect(result.outcome).toBe('cancelled')

    // Race 2: expandAgent('a2') racing enqueueAgentSlot('a2') right after semaphore.acquire('a2')
    // grants the slot while a2 is still in 'queued' status (triggered synchronously inside
    // a1's agent_status_changed -> sleeping callback, which runs right after release('a1') grants
    // the slot to a2 and BEFORE enqueueAgentSlot('a2')'s microtask resumes).
    const root2 = makeTempDir('sprawl-orch-expand-queued-race-')
    const detection2 = await detectWorkspace(root2)
    const wm2 = createWorkspaceManager({ runId: 'orch-expand-queued-race', detection: detection2 })
    await wm2.init()
    const store2 = SprawlStore.open(join(wm2.directories.runDir, 'state.db'))
    openStores.push(store2)

    let activeDrivers2 = 0
    let maxConcurrency2 = 0
    a2StartCount = 0
    a2ChildStarted = 0
    const a2ChildrenPromise2 = new Promise<void>((r) => {
      a2ChildrenStartedResolve = r
    })

    const makeDriver2 = (kind: HarnessKind): CliDriver => ({
      kind,
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        if (opts.agentId === 'a2') {
          a2StartCount += 1
        }
        activeDrivers2 += 1
        maxConcurrency2 = Math.max(maxConcurrency2, activeDrivers2)
        const q = new AsyncEventQueue<AgentTurnEvent>()
        let released = false
        const releaseActive = (): void => {
          if (!released) {
            released = true
            activeDrivers2 -= 1
          }
        }
        setTimeout(() => {
          releaseActive()
          q.push({ type: 'turn_complete' })
          if (opts.agentId.startsWith('a2.')) {
            a2ChildStarted += 1
            if (a2ChildStarted >= 2) {
              a2ChildrenStartedResolve()
            }
          }
        }, 15)
        return {
          pid: undefined,
          sessionId: `sess2-${opts.agentId}`,
          async sendTurn() {
            q.push({ type: 'turn_complete' })
          },
          events: () => q,
          async stop() {
            releaseActive()
            q.close()
          },
        }
      },
    })

    const orch2 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store2,
        workspaceManager: wm2,
        drivers: new Map<HarnessKind, CliDriver>([
          ['agy', makeDriver2('agy')],
          ['pi', makeDriver2('pi')],
        ]),
        config: makeConfig({ branchFactor: 2, maxDepth: 2, maxAgents: 10, maxConcurrent: 1 }),
        prompt: 'Expand racing freshly granted queued slot',
        runId: 'orch-expand-queued-race',
        watchdog: { intervalMs: 60_000 },
        synthesizeChildren: async ({ parent }) => [
          {
            hypothesis: `Distinct sub-branch alpha for ${parent.id}`,
            angle: `Analytical decomposition of ${parent.id}`,
          },
          {
            hypothesis: `Distinct sub-branch beta for ${parent.id}`,
            angle: `Empirical stress testing of ${parent.id}`,
          },
        ],
      }),
    )

    let a2StatusAtExpand: string | undefined
    orch2.onEvent((ev) => {
      if (
        !triggeredQueuedA2Expand &&
        ev.type === 'agent_status_changed' &&
        ev.agent.id === 'a1' &&
        ev.agent.status === 'sleeping'
      ) {
        triggeredQueuedA2Expand = true
        // Right here: release('a1') has JUST granted the sole slot to 'a2', while 'a2' is still
        // 'queued' and enqueueAgentSlot('a2') has not resumed its microtask yet!
        a2StatusAtExpand = store2.getAgent('a2')?.status
        expandA2Promise = orch2.expandAgent('a2')
      }
    })

    const runPromise2 = orch2.start()
    await a2ChildrenPromise2
    await expandA2Promise

    expect(a2StatusAtExpand).toBe('queued')
    expect(a2StartCount).toBe(0)
    expect(store2.getAgent('a2')?.status).toBe('sleeping')
    expect(maxConcurrency2).toBe(1)

    await orch2.cancel('Queued slot expand race verified')
    const result2 = await runPromise2
    expect(result2.outcome).toBe('cancelled')
  })

  it('aborts watchdog auto_expand cleanly on pause() without spawning fallback children or exhausting the paused branch, and resumes cleanly', async () => {
    const root = makeTempDir('sprawl-orch-pause-expand-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-pause-expand', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    let synthStartedResolve!: () => void
    const synthStartedPromise = new Promise<void>((r) => {
      synthStartedResolve = r
    })
    let synthStopped = false

    const makeDriver = (kind: HarnessKind): CliDriver => ({
      kind,
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        if (opts.agentId.endsWith('-synth')) {
          synthStartedResolve()
          return {
            pid: undefined,
            sessionId: `sess-${opts.agentId}`,
            async sendTurn() {},
            events: () => q,
            async stop() {
              synthStopped = true
              q.close()
            },
          }
        }
        if (opts.agentId === 'a1') {
          // Clean exit without resolution triggers watchdog clean_exit_unresolved -> auto_expand
          setTimeout(() => {
            q.push({ type: 'turn_complete' })
            q.push({ type: 'exit', exitCode: 0 })
            q.close()
          }, 10)
        } else {
          // a2 stays busy until pause()
        }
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
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([
          ['agy', makeDriver('agy')],
          ['pi', makeDriver('pi')],
        ]),
        config: makeConfig({ branchFactor: 2, maxDepth: 2, maxAgents: 10, maxConcurrent: 2 }),
        prompt: 'Pause during watchdog auto-expansion',
        runId: 'orch-pause-expand',
        watchdog: { intervalMs: 60_000, synthesizerTimeoutMs: 30_000 },
      }),
    )

    const runPromise = orch.start()
    await synthStartedPromise

    await orch.pause('Paused during watchdog synthesis')
    const pausedResult = await runPromise

    expect(pausedResult.outcome).toBe('paused')
    expect(synthStopped).toBe(true)
    // Critical invariants: zero fallback children spawned AND paused parent is NOT marked completed!
    expect(store.getAgentChildren('a1')).toEqual([])
    expect(store.getAgent('a1')?.status).toBe('sleeping')
    expect(store.getRun('orch-pause-expand')?.status).toBe('running')

    // Resuming the paused run can cleanly recover a1 (e.g. via steering or re-expansion)
    let resumedA1Solved!: () => void
    const resumedA1SolvedPromise = new Promise<void>((r) => {
      resumedA1Solved = r
    })
    const resumeDriver = (kind: HarnessKind): CliDriver => ({
      kind,
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        if (opts.agentId.startsWith('a1.')) {
          void callMcpTool(opts.mcpEndpointUrl, 'propose_solution', {
            summary: `Solved on resumed expansion by ${opts.agentId}`,
            artifacts: [],
          }).then(() => {
            q.push({ type: 'turn_complete' })
            resumedA1Solved()
          })
        } else if (opts.agentId === 'a2') {
          q.push({ type: 'turn_complete' })
        } else {
          // Synthesizer on resume returns valid diverse children immediately
          q.push({
            type: 'text',
            text: JSON.stringify([
              {
                hypothesis: 'Resumed child alpha isolating root cause',
                angle: 'Minimal reproduction',
              },
              {
                hypothesis: 'Resumed child beta refactoring core module',
                angle: 'Structural redesign',
              },
            ]),
          })
          q.push({ type: 'turn_complete' })
          q.close()
        }
        return {
          pid: undefined,
          sessionId: `sess-resumed-${opts.agentId}`,
          async sendTurn() {
            q.push({ type: 'turn_complete' })
          },
          events: () => q,
          async stop() {
            q.close()
          },
        }
      },
    })

    const resumedOrch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([
          ['agy', resumeDriver('agy')],
          ['pi', resumeDriver('pi')],
        ]),
        config: makeConfig({
          branchFactor: 2,
          maxDepth: 2,
          maxAgents: 10,
          maxConcurrent: 2,
          verify: 'exit 0',
          verifyMode: 'pass-fail',
        }),
        runId: 'orch-pause-expand',
        resume: true,
        watchdog: { intervalMs: 60_000 },
      }),
    )
    // Update verify_cmd to pass-fail so resumed child's proposal immediately resolves run
    store.db
      .prepare('UPDATE runs SET verify_cmd = ?, verify_mode = ? WHERE id = ?')
      .run('exit 0', 'pass-fail', 'orch-pause-expand')

    const resumedResult = await resumedOrch.start()
    await resumedA1SolvedPromise
    expect(resumedResult.outcome).toBe('solved')
    expect(store.getAgentChildren('a1')).toHaveLength(2)
  })

  it('re-arms watchdog stall detection on a child after parent steers it via its children scoped channel', async () => {
    const root = makeTempDir('sprawl-orch-parent-steer-stall-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-parent-steer-stall', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const a11Stalls: string[] = []
    let secondStallObserved!: () => void
    const secondStallPromise = new Promise<void>((r) => {
      secondStallObserved = r
    })
    let parentSteered = false

    const makeDriver = (kind: HarnessKind): CliDriver => ({
      kind,
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        if (opts.agentId === 'a1') {
          void callMcpTool(opts.mcpEndpointUrl, 'spawn_children', {
            children: [
              {
                hypothesis: 'Child 1 exploratory track for steering test',
                angle: 'Track 1',
              },
              {
                hypothesis: 'Child 2 independent verification track',
                angle: 'Track 2',
              },
            ],
          }).then(() => {
            q.push({ type: 'turn_complete' })
          })
          return {
            pid: undefined,
            sessionId: 'sess-a1-parent',
            async sendTurn() {
              if (!parentSteered) {
                parentSteered = true
                await callMcpTool(opts.mcpEndpointUrl, 'post_message', {
                  channel: 'children',
                  body: 'Steer guidance: switch strategy and re-check assumptions',
                })
              }
              q.push({ type: 'turn_complete' })
            },
            events: () => q,
            async stop() {
              q.close()
            },
          }
        }
        if (opts.agentId === 'a1.1') {
          // Turn 1 completes without progress -> hits depth-1 turn budget (1) -> wake_parent (stall #1)
          setTimeout(() => {
            q.push({ type: 'turn_complete' })
          }, 10)
          return {
            pid: undefined,
            sessionId: 'sess-a1-1',
            async sendTurn() {
              // Post-steer turn also completes without progress -> MUST hit depth-1 turn budget again (stall #2)!
              setTimeout(() => {
                q.push({ type: 'turn_complete' })
              }, 10)
            },
            events: () => q,
            async stop() {
              q.close()
            },
          }
        }
        // Other agents hold quietly
        return {
          pid: undefined,
          sessionId: `sess-${opts.agentId}`,
          async sendTurn() {
            q.push({ type: 'turn_complete' })
          },
          events: () => q,
          async stop() {
            q.close()
          },
        }
      },
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([
          ['agy', makeDriver('agy')],
          ['pi', makeDriver('pi')],
        ]),
        config: makeConfig({ branchFactor: 2, maxDepth: 2, maxAgents: 8, maxConcurrent: 4 }),
        prompt: 'Parent steering re-arms child watchdog stall detection',
        runId: 'orch-parent-steer-stall',
        watchdog: { intervalMs: 60_000, turnBudgetByDepth: { 1: 1 } },
      }),
    )

    orch.onEvent((ev) => {
      if (ev.type === 'watchdog_stall_detected' && ev.agentId === 'a1.1') {
        a11Stalls.push(`${ev.reason}:${ev.action}`)
        if (a11Stalls.length >= 2) {
          secondStallObserved()
        }
      }
    })

    const runPromise = orch.start()
    await secondStallPromise

    expect(parentSteered).toBe(true)
    expect(a11Stalls).toEqual([
      'turn_budget_exceeded:wake_parent',
      'turn_budget_exceeded:wake_parent',
    ])

    await orch.cancel('Parent steering re-arm verified')
    const result = await runPromise
    expect(result.outcome).toBe('cancelled')
  })

  it('applies live SwarmOrchestrator.updateGuardrails() to drain queued workers, persist cleared caps, and tear down cleanly', async () => {
    const workDir = makeTempDir('sprawl-orch-guardrails-')
    const detection = await detectWorkspace(workDir, { workspaceMode: 'auto' })
    const wm = createWorkspaceManager({ runId: 'orch-live-guardrails', detection })
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    let releaseA1!: () => void
    const a1Hold = new Promise<void>((resolve) => {
      releaseA1 = resolve
    })
    let a1Started!: () => void
    const a1StartedPromise = new Promise<void>((resolve) => {
      a1Started = resolve
    })
    let a2Started!: () => void
    const a2StartedPromise = new Promise<void>((resolve) => {
      a2Started = resolve
    })

    const activeHandles = new Set<string>()
    const scripted = createScriptedDrivers({
      activeHandles,
      scripts: (agentId) => ({
        onStart: async (ctx) => {
          if (agentId === 'a1') {
            a1Started()
            await a1Hold
            ctx.queue.push({ type: 'turn_complete', sessionId: 'sess-a1' })
            return
          }
          if (agentId === 'a2') {
            a2Started()
            await ctx.mcp('propose_solution', { summary: 'Solved after guardrail bump' })
            ctx.queue.push({ type: 'turn_complete', sessionId: 'sess-a2' })
            return
          }
          ctx.queue.push({ type: 'turn_complete', sessionId: `sess-${agentId}` })
        },
      }),
    })

    const passScript = join(workDir, 'pass.js')
    writeFileSync(passScript, 'process.exit(0)\n', 'utf8')

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: scripted.drivers,
        config: makeConfig({
          branchFactor: 2,
          maxDepth: 2,
          maxAgents: 2,
          maxConcurrent: 1,
          maxTimeMs: 60_000,
          maxCost: 10,
          verify: `"${process.execPath}" "${passScript}"`,
          verifyMode: 'pass-fail',
        }),
        prompt: 'Live guardrail mutation lifecycle test',
        runId: 'orch-live-guardrails',
        watchdog: { intervalMs: 50 },
      }),
    )

    const runPromise = orch.start()
    await a1StartedPromise

    // With maxConcurrent = 1 and a1 holding the slot, a2 is queued in the semaphore
    expect(scripted.getPeakConcurrency()).toBe(1)
    expect(orch.getSnapshot().activeSlots).toBe(1)
    expect(orch.getSnapshot().queuedCount).toBe(1)

    // Dynamically raise maxConcurrent (1 -> 2) & maxAgents (2 -> 6) and clear maxTimeMs/maxCost
    const updatedRun = orch.updateGuardrails({
      maxConcurrent: 2,
      maxAgents: 6,
      maxTimeMs: null,
      maxCost: null,
    })

    expect(updatedRun.maxConcurrent).toBe(2)
    expect(updatedRun.maxAgents).toBe(6)
    expect(updatedRun.config['maxTimeMs']).toBeNull()
    expect(updatedRun.config['maxCost']).toBeNull()

    // Queued a2 is immediately drained while a1 is still holding its turn -> concurrent execution!
    await a2StartedPromise
    expect(scripted.getPeakConcurrency()).toBe(2)

    releaseA1()
    const result = await runPromise
    expect(result.outcome).toBe('solved')
    expect(result.winnerAgent?.id).toBe('a2')

    const events = store.listEvents(updatedRun.id)
    const guardrailEvent = events.find((event) => event.kind === 'guardrails_updated')
    expect(guardrailEvent).toBeDefined()
    expect(guardrailEvent?.payload).toMatchObject({
      maxConcurrent: 2,
      maxAgents: 6,
      maxTimeMs: null,
      maxCost: null,
    })

    // Zero leaked agent handles after teardown
    expect(scripted.getActiveHandleIds()).toEqual([])
  })

  it('fast-fails a WAF-blocked provider without waiting for 180s idle timeout, deprioritizes it on child spawns, fails over Critic, and uses research root hypotheses', async () => {
    const workDir = makeTempDir('sprawl-orch-live-hardening-')
    const detection = await detectWorkspace(workDir, { workspaceMode: 'auto' })
    const wm = createWorkspaceManager({ runId: 'orch-live-hardening', detection })
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const wafHtml = [
      '403 Forbidden: <!DOCTYPE html><html><head><title>Unable to load site</title>',
      `<style>${'.cf-block{display:none;}\n'.repeat(1000)}</style></head>`,
      '<body><svg><circle r="10"/></svg><h1>Unable to load site</h1>',
      '<p>Blocked in your region.</p><span>Cloudflare Ray ID: ffeeddccbbaa9988</span></body></html>',
    ].join('\n')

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
          sessionId: 'pi-dead-session',
          async sendTurn() {},
          events: () => q,
          async stop() {
            q.close()
          },
        }
      },
    }

    let a2FailedResolve!: () => void
    const a2FailedPromise = new Promise<void>((resolve) => {
      a2FailedResolve = resolve
    })

    const agyDriver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        if (opts.env['SPRAWL_AGENT_ROLE'] === 'critic') {
          queueMicrotask(() => {
            q.push({ type: 'usage', tokensIn: 200, tokensOut: 60, costUsd: 0.01 })
            q.push({
              type: 'text',
              text: JSON.stringify({
                verdict: 'approved',
                critique: 'Research synthesis is well-supported by primary sources.',
                issues: [],
                strengths: ['Empirical evidence', 'Clear risk scenarios'],
                confidence: 0.94,
              }),
            })
            q.push({ type: 'turn_complete' })
          })
        } else if (opts.agentId === 'a1') {
          void (async () => {
            // Wait until a2 (pi) has fast-failed so profile health marks pi unhealthy before spawning children
            await a2FailedPromise
            await callMcpTool(opts.mcpEndpointUrl, 'spawn_children', {
              children: [
                {
                  hypothesis: 'Primary-source supply-chain shipment ledger analysis',
                  angle: 'Customs and fab-utilization time-series verification',
                },
                {
                  hypothesis: 'Regulatory export-control escalation tree and tail scenarios',
                  angle: 'Geopolitical sanction triggers and compliance bottlenecks',
                },
              ],
            })
            q.push({ type: 'usage', tokensIn: 120, tokensOut: 80, costUsd: 0.01 })
            q.push({ type: 'turn_complete' })
          })()
        } else if (opts.agentId === 'a1.1') {
          void (async () => {
            await callMcpTool(opts.mcpEndpointUrl, 'propose_solution', {
              summary: 'Comprehensive 2027 semiconductor market forecast backed by fab data.',
            })
            q.push({ type: 'usage', tokensIn: 100, tokensOut: 60, costUsd: 0.01 })
            q.push({ type: 'turn_complete' })
          })()
        } else {
          queueMicrotask(() => {
            q.push({ type: 'usage', tokensIn: 40, tokensOut: 20, costUsd: 0.005 })
            q.push({ type: 'turn_complete' })
          })
        }

        return {
          pid: undefined,
          sessionId: `sess-${opts.agentId}`,
          async sendTurn() {
            q.push({ type: 'turn_complete' })
          },
          events: () => q,
          async stop() {
            q.close()
          },
        }
      },
    }

    const observedErrorOutputs: string[] = []
    let gateOpenedResolve!: () => void
    const gateOpenedPromise = new Promise<void>((resolve) => {
      gateOpenedResolve = resolve
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>([
          ['agy', agyDriver],
          ['pi', piDriver],
        ]),
        config: makeConfig({
          branchFactor: 2,
          maxDepth: 2,
          maxAgents: 8,
          maxConcurrent: 3,
          headless: false,
        }),
        prompt:
          'Research global semiconductor supply-chain policy shifts and forecast 2027 market scenarios',
        runId: 'orch-live-hardening',
        // Intentionally long 180s idle timeout to prove pi fast-fails immediately without waiting
        watchdog: { intervalMs: 60_000, defaultIdleMs: 180_000 },
      }),
    )

    orch.onEvent((ev) => {
      if (ev.type === 'agent_output' && ev.kind === 'error') {
        observedErrorOutputs.push(ev.text)
      }
      if (
        ev.type === 'agent_status_changed' &&
        ev.agent.id === 'a2' &&
        ev.agent.status === 'failed'
      ) {
        a2FailedResolve()
      }
      if (ev.type === 'human_gate_opened') {
        gateOpenedResolve()
      }
    })

    const runPromise = orch.start()
    await gateOpenedPromise

    // 1. Depth-0 root hypotheses are domain-appropriate research angles (not software refactoring)
    const rootA1 = store.getAgent('a1')!
    const rootA2 = store.getAgent('a2')!
    expect(`${rootA1.hypothesis} ${rootA2.hypothesis}`.toLowerCase()).not.toContain('refactoring')
    expect(`${rootA1.angle} ${rootA2.angle}`.toLowerCase()).not.toContain('debugging')
    expect(rootA1.hypothesis.toLowerCase()).toContain('empirical')

    // 2. a2 (pi) fast-failed promptly with sanitized error (no raw HTML/SVG/CSS)
    expect(rootA2.status).toBe('failed')
    expect(observedErrorOutputs.length).toBeGreaterThanOrEqual(1)
    expect(observedErrorOutputs[0]).toContain('Unable to load site')
    expect(observedErrorOutputs[0]).not.toContain('<style>')
    expect(observedErrorOutputs[0]).not.toContain('<svg>')

    // 3. Subsequent child spawns under a1 deprioritized unhealthy pi-default and chose healthy agy-high!
    const children = store.getAgentChildren('a1')
    expect(children).toHaveLength(2)
    expect(children.every((c) => c.profileName === 'agy-high' && c.harness === 'agy')).toBe(true)

    // 4. Proposal from a1.1 reached Human Gate via healthy Critic (never blocked by dead pi)
    const gate = orch.getPendingHumanGate()
    expect(gate).not.toBeNull()
    await orch.acceptHumanGate(gate!.proposal.id)

    const result = await runPromise
    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a1.1')
  })

  it('does not falsely stall an actively streaming/tool-calling worker or one awaiting Critic/Human Gate past idle budget', async () => {
    const root = makeTempDir('sprawl-active-no-false-stall-')
    const det = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-active-no-stall', detection: det })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const stallEvents: Array<{ readonly agentId: string; readonly reason: string }> = []
    const spawnEvents: Array<{ readonly parentId: string; readonly source: string }> = []
    let gateOpenedResolve!: () => void
    const gateOpenedPromise = new Promise<void>((resolve) => {
      gateOpenedResolve = resolve
    })

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId.startsWith('critic-')) {
          return {
            async onStart(ctx) {
              // Deliberately take longer than defaultIdleMs (80ms) before approving
              await new Promise((resolve) => setTimeout(resolve, 130))
              ctx.queue.push({
                type: 'text',
                text: JSON.stringify({
                  verdict: 'approved',
                  critique: 'Thorough and verified.',
                  issues: [],
                  strengths: ['Deep empirical work'],
                  confidence: 0.95,
                }),
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              // Stay actively working for ~180ms (> 2x defaultIdleMs of 80ms) without posting #findings
              ctx.queue.push({ type: 'text', text: 'Step 1: reading documents' })
              await new Promise((resolve) => setTimeout(resolve, 40))
              ctx.queue.push({ type: 'tool_call', toolName: 'read_file' })
              await new Promise((resolve) => setTimeout(resolve, 40))
              ctx.queue.push({ type: 'tool_result', toolName: 'read_file', toolOutput: 'data' })
              await new Promise((resolve) => setTimeout(resolve, 40))
              await ctx.mcp('post_message', {
                channel: 'scoped',
                body: 'Coordinating approach on #root before proposing',
              })
              await new Promise((resolve) => setTimeout(resolve, 40))
              ctx.queue.push({ type: 'text', text: 'Step 2: proposing final solution' })
              await ctx.mcp('propose_solution', {
                summary: 'Completed deep turn without false watchdog stall',
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            // Keep sibling a2 actively streaming until stopped/cancelled on accept
            while (!ctx.stoppedRef.stopped) {
              ctx.queue.push({ type: 'text', text: 'working...' })
              await new Promise((resolve) => setTimeout(resolve, 30))
            }
          },
        }
      },
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig({
          branchFactor: 2,
          maxDepth: 2,
          maxAgents: 8,
          maxConcurrent: 3,
          headless: false,
        }),
        prompt: 'Analyze policy scenarios thoroughly',
        runId: 'orch-active-no-stall',
        watchdog: { intervalMs: 15, defaultIdleMs: 80 },
        onEvent: (ev) => {
          if (ev.type === 'watchdog_stall_detected') {
            stallEvents.push({ agentId: ev.agentId, reason: ev.reason })
          }
          if (ev.type === 'children_spawned') {
            spawnEvents.push({ parentId: ev.parentId, source: ev.source })
          }
          if (ev.type === 'human_gate_opened') {
            gateOpenedResolve()
          }
        },
      }),
    )

    const runPromise = orch.start()
    await gateOpenedPromise

    // Zero false-positive stalls and zero unwanted auto-expansions across active turn + Critic wait!
    expect(stallEvents).toEqual([])
    expect(spawnEvents).toEqual([])

    const gate = orch.getPendingHumanGate()
    expect(gate?.agent.id).toBe('a1')
    await orch.acceptHumanGate(gate!.proposal.id)

    const result = await runPromise
    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a1')
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('runs default a0 Frame & Fan-Out lifecycle: dynamic fan-out (2 of maxBranch=4), peer-to-peer #root & #findings, wake to prune failing root branch, and synthesize winning proposal', async () => {
    const rootDir = makeTempDir('sprawl-orch-a0-lifecycle-')
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const detection = await detectWorkspace(rootDir)
    const wm = createWorkspaceManager({
      runId: 'orch-a0-lifecycle',
      detection,
      runDir: join(rootDir, '.sprawl', 'runs', 'orch-a0-lifecycle'),
    })

    const observedPrompts = new Map<string, { sys: string; initial: string }>()
    let a0WakeCount = 0
    let a1SawFraming = false
    let a2SawLateralMessage = false
    let a0PrunedA2 = false
    let resolveA2Read!: () => void
    const a2ReadDone = new Promise<void>((resolve) => {
      resolveA2Read = resolve
    })

    const harness = createScriptedDrivers({
      scripts: (agentId, opts) => {
        if (!observedPrompts.has(agentId)) {
          observedPrompts.set(agentId, { sys: opts.systemPrompt, initial: opts.initialPrompt })
        }

        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              // Phase 1: post framing to #root and spawn 2 bespoke tracks (parent chooses 2 < maxBranch=4)
              await ctx.mcp('post_message', {
                channel: 'scoped',
                body: 'Problem framing: decompose lock contention into striping vs lock-free snapshot paths.',
              })
              const spawned = await ctx.mcp('spawn_children', {
                children: [
                  {
                    hypothesis: 'Partition hot mutex into cache-line striped rwlock buckets',
                    angle: 'Low-contention sharded synchronization',
                  },
                  {
                    hypothesis: 'Speculative retry transaction log with optimistic rollbacks',
                    angle: 'Optimistic concurrency control prototype',
                  },
                ],
              })
              expect(spawned['error']).toBeUndefined()
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, message) {
              a0WakeCount += 1
              // When woken on child #findings / stall, prune failing a2 and synthesize winning proposal
              if (!a0PrunedA2 && (message.includes('a2') || message.includes('Striped rwlock'))) {
                const a2Record = store.getAgent('a2')
                if (a2Record !== null && a2Record.status !== 'pruned') {
                  const pruneRes = await ctx.mcp('prune_branch', {
                    child_agent_id: 'a2',
                    reason: 'Optimistic rollback overhead proved slower than striped rwlock',
                  })
                  if (pruneRes['error'] === undefined) {
                    a0PrunedA2 = true
                  }
                }
                if (a0PrunedA2 && message.includes('Striped rwlock')) {
                  writeFileSync(join(ctx.options.workspacePath, 'synthesized.txt'), 'ok\n', 'utf8')
                  await ctx.mcp('propose_solution', {
                    summary: 'Synthesized striped rwlock solution validated across root cohort',
                    artifacts: ['synthesized.txt'],
                  })
                }
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              if (ctx.options.initialPrompt.includes('Problem framing:')) {
                a1SawFraming = true
              }
              // Lateral coordination with sibling a2 on #root
              await ctx.mcp('post_message', {
                channel: 'scoped',
                body: 'a1 update on #root: striped rwlock reduces p99 by 68%.',
              })
              // Wait for sibling a2 to observe the lateral #root message before waking a0 to prune
              await a2ReadDone
              // Publish verified breakthrough to #findings to wake sleeping a0
              await ctx.mcp('post_message', {
                channel: 'findings',
                body: 'Striped rwlock achieves 68% p99 reduction with zero deadlocks.',
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        if (agentId === 'a2') {
          return {
            async onStart(ctx) {
              for (let attempt = 0; attempt < 40 && !ctx.stoppedRef.stopped; attempt += 1) {
                const unread = await ctx.mcp('read_messages', {
                  channel: 'scoped',
                  unread_only: false,
                })
                if (JSON.stringify(unread).includes('a1 update on #root')) {
                  a2SawLateralMessage = true
                  resolveA2Read()
                  break
                }
                await new Promise((resolve) => setTimeout(resolve, 10))
              }
              resolveA2Read()
              // Sit idle until pruned by a0
              while (!ctx.stoppedRef.stopped) {
                await new Promise((resolve) => setTimeout(resolve, 25))
              }
            },
          }
        }

        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig({
          branchFactor: 4,
          leadFraming: true,
          maxDepth: 2,
          maxAgents: 8,
          maxConcurrent: 4,
          verify: 'node -e "process.exit(0)"',
          verifyMode: 'pass-fail',
          headless: true,
        }),
        prompt: 'Eliminate lock contention on shared cache index',
        runId: 'orch-a0-lifecycle',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      }),
    )

    const result = await orch.start()

    expect(result.outcome).toBe('solved')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(observedPrompts.get('a0')?.sys).toContain('Frame & Fan-Out Root Coordinator')
    expect(observedPrompts.get('a0')?.initial).toContain('Frame & Fan-Out')

    const a0 = store.getAgent('a0')
    const a1 = store.getAgent('a1')
    const a2 = store.getAgent('a2')
    expect(a0?.depth).toBe(0)
    expect(a1?.parentId).toBe('a0')
    expect(a1?.depth).toBe(1)
    expect(a2?.parentId).toBe('a0')
    expect(a2?.depth).toBe(1)
    expect(store.getAgent('a3')).toBeNull() // Parent chose 2 children even though maxBranch=4

    const rootChannel = store.getChannelByName(result.run.id, '#root')
    expect(rootChannel?.ownerAgentId).toBe('a0')
    expect(a1?.scopedChannelId).toBe(rootChannel?.id)
    expect(a2?.scopedChannelId).toBe(rootChannel?.id)

    expect(a1SawFraming).toBe(true)
    expect(a2SawLateralMessage).toBe(true)
    expect(a0WakeCount).toBeGreaterThanOrEqual(1)
    expect(a0PrunedA2).toBe(true)
    expect(a2?.status).toBe('pruned')
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('auto-expands via watchdog guardrail clamped to remainingBudget when a0 exceeds framing turn budget without spawning', async () => {
    const rootDir = makeTempDir('sprawl-orch-a0-guardrail-')
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const detection = await detectWorkspace(rootDir)
    const wm = createWorkspaceManager({
      runId: 'orch-a0-guardrail',
      detection,
      runDir: join(rootDir, '.sprawl', 'runs', 'orch-a0-guardrail'),
    })

    const stallEvents: Array<{ agentId: string; reason: string; action: string }> = []
    let a0Turns = 0
    let a0TurnsAtStall: number | null = null
    let sawFramingNudge = false

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              a0Turns += 1
              // Turn 1: neither spawns nor proposes
              ctx.queue.push({ type: 'text', text: 'Still reading workspace...' })
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, message) {
              a0Turns += 1
              if (message.includes('Framing guardrail reminder')) {
                sawFramingNudge = true
              }
              // Turn 2 (after framing nudge): still neither spawns nor proposes -> hits framing budget 2
              ctx.queue.push({ type: 'text', text: 'Still hesitating...' })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              await ctx.mcp('propose_solution', {
                summary: 'Solved by watchdog-expanded child a1',
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig({
          branchFactor: 4,
          leadFraming: true,
          maxDepth: 2,
          // Total maxAgents=3 -> after a0 (1 agent), remainingBudget=2 < maxBranch=4!
          maxAgents: 3,
          maxConcurrent: 3,
          verify: 'node -e "process.exit(0)"',
          verifyMode: 'pass-fail',
          headless: true,
        }),
        prompt: 'Solve stalled framing scenario',
        runId: 'orch-a0-guardrail',
        watchdog: { intervalMs: 30, defaultTurnBudget: 8, leadFramingTurnBudget: 2 },
        onEvent: (ev) => {
          if (ev.type === 'watchdog_stall_detected') {
            if (ev.agentId === 'a0' && a0TurnsAtStall === null) {
              a0TurnsAtStall = a0Turns
            }
            stallEvents.push({ agentId: ev.agentId, reason: ev.reason, action: ev.action })
          }
        },
      }),
    )

    const result = await orch.start()

    expect(result.outcome).toBe('solved')
    expect(result.winnerAgent?.id).toBe('a1')
    expect(sawFramingNudge).toBe(true)
    expect(a0TurnsAtStall).toBe(2)
    expect(stallEvents).toContainEqual({
      agentId: 'a0',
      reason: 'turn_budget_exceeded',
      action: 'auto_expand',
    })
    // Watchdog clamped expansion count to min(maxBranch=4, remainingBudget=2) = 2 children (a1, a2)
    const children = store.getAgentChildren('a0')
    expect(children.map((c) => c.id)).toEqual(['a1', 'a2'])
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('preserves direct cold-start spawning of min(maxBranch, maxAgents) root workers when leadFraming is false (--no-lead)', async () => {
    const rootDir = makeTempDir('sprawl-orch-no-lead-')
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const detection = await detectWorkspace(rootDir)
    const wm = createWorkspaceManager({
      runId: 'orch-no-lead',
      detection,
      runDir: join(rootDir, '.sprawl', 'runs', 'orch-no-lead'),
    })

    const harness = createScriptedDrivers({
      scripts: (agentId) => ({
        async onStart(ctx) {
          if (agentId === 'a1') {
            await ctx.mcp('propose_solution', { summary: 'Solved directly by cold-start root a1' })
          }
          ctx.queue.push({ type: 'turn_complete' })
        },
      }),
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig({
          branchFactor: 4,
          leadFraming: false,
          maxDepth: 2,
          // min(branchFactor=4, maxAgents=2) = 2 direct root workers (a1, a2)
          maxAgents: 2,
          maxConcurrent: 2,
          verify: 'node -e "process.exit(0)"',
          verifyMode: 'pass-fail',
          headless: true,
        }),
        prompt: 'Direct cold-start without a0',
        runId: 'orch-no-lead',
      }),
    )

    const result = await orch.start()

    expect(result.outcome).toBe('solved')
    expect(result.winnerAgent?.id).toBe('a1')
    expect(store.getAgent('a0')).toBeNull()
    const workers = store.listAgents(result.run.id, { role: 'worker' })
    expect(workers.map((w) => w.id)).toEqual(['a1', 'a2'])
    expect(workers.every((w) => w.depth === 0 && w.parentId === null)).toBe(true)
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('defers clean-exiting one-shot a0 on turn 1 to lead_framing_nudge before auto-expanding on turn 2', async () => {
    const rootDir = makeTempDir('sprawl-orch-a0-clean-exit-')
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const detection = await detectWorkspace(rootDir)
    const wm = createWorkspaceManager({
      runId: 'orch-a0-clean-exit',
      detection,
      runDir: join(rootDir, '.sprawl', 'runs', 'orch-a0-clean-exit'),
    })

    const stallEvents: Array<{ agentId: string; reason: string; action: string }> = []
    let a0Launches = 0
    let a0LaunchesAtStall: number | null = null
    let a0NudgeCount = 0

    const harness = createScriptedDrivers({
      scripts: (agentId, options) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              a0Launches += 1
              if (options.initialPrompt.includes('Framing guardrail reminder')) {
                a0NudgeCount += 1
              }
              // One-shot clean-exiting driver: emits turn_complete AND immediately exits 0
              ctx.queue.push({ type: 'text', text: `One-shot framing pass ${String(a0Launches)}` })
              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.push({ type: 'exit', exitCode: 0 })
              ctx.queue.close()
            },
          }
        }
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              await ctx.mcp('propose_solution', {
                summary: 'Solved by watchdog-expanded child a1 after 2-turn clean-exit framing',
              })
              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.push({ type: 'exit', exitCode: 0 })
              ctx.queue.close()
            },
          }
        }
        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'turn_complete' })
            ctx.queue.push({ type: 'exit', exitCode: 0 })
            ctx.queue.close()
          },
        }
      },
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig({
          branchFactor: 3,
          leadFraming: true,
          maxDepth: 2,
          maxAgents: 5,
          maxConcurrent: 3,
          verify: 'node -e "process.exit(0)"',
          verifyMode: 'pass-fail',
          headless: true,
        }),
        prompt: 'One-shot clean-exit framing budget test',
        runId: 'orch-a0-clean-exit',
        watchdog: { intervalMs: 30, defaultTurnBudget: 8, leadFramingTurnBudget: 2 },
        onEvent: (ev) => {
          if (ev.type === 'watchdog_stall_detected') {
            if (ev.agentId === 'a0' && a0LaunchesAtStall === null) {
              a0LaunchesAtStall = a0Launches
            }
            stallEvents.push({ agentId: ev.agentId, reason: ev.reason, action: ev.action })
          }
        },
      }),
    )

    const result = await orch.start()

    expect(result.outcome).toBe('solved')
    expect(result.winnerAgent?.id).toBe('a1')
    // Turn 1 clean exit deferred to a single lead_framing_nudge; auto-expand fired only after Turn 2
    expect(a0NudgeCount).toBe(1)
    expect(a0LaunchesAtStall).toBe(2)
    expect(stallEvents).toContainEqual({
      agentId: 'a0',
      reason: 'turn_budget_exceeded',
      action: 'auto_expand',
    })
    expect(store.getAgentChildren('a0').map((c) => c.id)).toEqual(['a1', 'a2', 'a3'])
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('routes child propose_solution to #findings and wakes a0 for lead synthesis before opening Human Gate under leadFraming', async () => {
    const rootDir = makeTempDir('sprawl-orch-lead-gate-')
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const detection = await detectWorkspace(rootDir)
    const wm = createWorkspaceManager({
      runId: 'orch-lead-gate',
      detection,
      runDir: join(rootDir, '.sprawl', 'runs', 'orch-lead-gate'),
    })

    const openedGateAgentIds: string[] = []
    let a0Spawned = false
    let a0Synthesized = false
    let a1Proposed = false
    let a2Posted = false

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId.startsWith('critic-')) {
          return {
            async onStart(ctx) {
              ctx.queue.push({
                type: 'text',
                text: JSON.stringify({
                  verdict: 'approved',
                  critique: 'Verified full synthesis from lead coordinator.',
                  issues: [],
                }),
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              a0Spawned = true
              await ctx.mcp('spawn_children', {
                children: [
                  {
                    hypothesis: 'Analyze regional latency budgets and failover SLAs',
                    angle: 'Latency profiling',
                  },
                  {
                    hypothesis: 'Audit multi-region egress cost and capacity bounds',
                    angle: 'Cost economics',
                  },
                ],
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, message) {
              // Synthesize once both a1's routed deliverable and a2's finding are available
              const findings = store.listChannelMessages(
                'orch-lead-gate',
                store.getChannelByName('orch-lead-gate', '#findings')!.id,
              )
              if (
                !a0Synthesized &&
                findings.some((m) => m.body.includes('Latency slice deliverable')) &&
                findings.some((m) => m.body.includes('Egress cost reduced by 38%'))
              ) {
                a0Synthesized = true
                await ctx.mcp('propose_solution', {
                  summary:
                    '# Final Lead Synthesis\n\nIntegrated latency slice deliverable and 38% egress cost reduction.',
                })
              } else {
                ctx.queue.push({
                  type: 'text',
                  text: `Waiting for remaining child track after update: ${message.slice(0, 60)}`,
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              if (!a1Proposed) {
                a1Proposed = true
                // Child mistakenly calls propose_solution -> must route to #findings + wake a0 instead of opening Human Gate
                await ctx.mcp('propose_solution', {
                  summary: 'Latency slice deliverable: p99 cut to 12ms.',
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId === 'a2') {
          return {
            async onStart(ctx) {
              await new Promise((resolve) => setTimeout(resolve, 35))
              if (!a2Posted) {
                a2Posted = true
                await ctx.mcp('post_message', {
                  channel: 'findings',
                  body: 'Egress cost reduced by 38% via tiered PoP shielding.',
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig({
          branchFactor: 2,
          leadFraming: true,
          maxDepth: 2,
          maxAgents: 6,
          maxConcurrent: 3,
          headless: false,
        }),
        prompt: 'Design a multi-region edge caching architecture',
        runId: 'orch-lead-gate',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      }),
    )

    orch.onEvent((event) => {
      if (event.type === 'human_gate_opened') {
        openedGateAgentIds.push(event.gate.agent.id)
        void orch.acceptHumanGate(event.gate.proposal.id)
      }
    })

    const result = await orch.start()

    expect(a0Spawned).toBe(true)
    expect(a1Proposed).toBe(true)
    expect(a2Posted).toBe(true)
    expect(a0Synthesized).toBe(true)
    expect(openedGateAgentIds).toEqual(['a0'])
    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(result.winnerProposal?.summary).toContain('Final Lead Synthesis')
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('reproduces the 5-child leadFraming fidgetry lifecycle with zero false watchdog stalls across >180s synthesis, Critic iteration, and complete_branch (MCP + sprawl-ctl)', async () => {
    const root = makeTempDir('sprawl-fidgetry-e2e-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-fidgetry-e2e', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { runCtl } = await import('@/cli/ctl-core')

    let nowMs = 100_000
    const watchdogStallEvents: Array<{ readonly agentId: string; readonly reason: string }> = []
    const completedBranchEvents: string[] = []
    let a0Spawned = false
    let a0SynthesisStarted = false
    let a0ProposalCount = 0
    let criticCalls = 0
    let a4WorkspacePath = ''
    let a5WorkspacePath = ''
    let a3WorkspacePath = ''
    let a3ArtifactReadableDuringSynthesis = false
    let a4ArtifactReadableDuringSynthesis = false
    let a5ArtifactReadableDuringSynthesis = false

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId.startsWith('critic-')) {
          criticCalls += 1
          const verdictCall = criticCalls
          return {
            async onStart(ctx) {
              // Simulate a slow Critic audit exceeding the 180s child idle budget
              nowMs += 200_000
              await new Promise((resolve) => setTimeout(resolve, 45))
              if (verdictCall === 1) {
                ctx.queue.push({
                  type: 'text',
                  text: JSON.stringify({
                    verdict: 'rejected',
                    critique: 'Add quantitative tolerance table from all five tracks.',
                    issues: ['Missing quantitative tolerance table'],
                  }),
                })
              } else {
                ctx.queue.push({
                  type: 'text',
                  text: JSON.stringify({
                    verdict: 'approved',
                    critique: 'All five tracks synthesized with verified tolerances.',
                    issues: [],
                  }),
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.push({ type: 'exit', exitCode: 0 })
            },
          }
        }

        if (agentId === 'a0') {
          const runSynthesisAndPropose = async (ctx: FakeAgentContext) => {
            const findingsChannel = store.getChannelByName(ctx.options.runId, '#findings')
            const deliveredSenders = new Set(
              (findingsChannel !== null
                ? store.listChannelMessages(ctx.options.runId, findingsChannel.id)
                : []
              )
                .map((m) => m.senderAgentId)
                .filter((id): id is string => id !== null && id !== 'a0'),
            )
            if (deliveredSenders.size < 5) {
              // Wait until all 5 children have delivered
              ctx.queue.push({ type: 'turn_complete' })
              return
            }
            if (!a0SynthesisStarted) {
              a0SynthesisStarted = true
              // Simulate a0 actively working for 240s (> 180s depth-1 idle budget) with heartbeats
              for (let step = 0; step < 4; step += 1) {
                nowMs += 60_000
                ctx.queue.push({
                  type: 'text',
                  text: `Synthesizing track findings step ${String(step + 1)}/4...`,
                })
                await new Promise((resolve) => setTimeout(resolve, 30))
              }
              // Parent a0 cleanly retires sleeping child a3 via MCP complete_branch
              await ctx.mcp('complete_branch', {
                child_agent_id: 'a3',
                summary: 'Track a3 findings integrated into synthesis',
              })
              // Workspaces for completed tracks (a3, a4, a5) must remain intact during a0 synthesis
              a3ArtifactReadableDuringSynthesis = existsSync(
                join(a3WorkspacePath, 'a3-artifact.txt'),
              )
              a4ArtifactReadableDuringSynthesis = existsSync(
                join(a4WorkspacePath, 'a4-artifact.txt'),
              )
              a5ArtifactReadableDuringSynthesis = existsSync(
                join(a5WorkspacePath, 'a5-artifact.txt'),
              )
              a0ProposalCount += 1
              await ctx.mcp('propose_solution', {
                summary: 'Draft synthesis v1 from a1..a5 findings',
              })
              ctx.queue.push({ type: 'turn_complete' })
              return
            }
            if (a0ProposalCount === 1) {
              // Second synthesis pass after Critic rejection, again exceeding 180s while children sleep
              nowMs += 200_000
              ctx.queue.push({
                type: 'text',
                text: 'Revising synthesis with quantitative tolerance table...',
              })
              await new Promise((resolve) => setTimeout(resolve, 35))
              a0ProposalCount += 1
              await ctx.mcp('propose_solution', {
                summary: 'Final synthesis v2 integrating all five verified specialist tracks',
              })
            }
            ctx.queue.push({ type: 'turn_complete' })
          }

          return {
            async onStart(ctx) {
              if (!a0Spawned) {
                a0Spawned = true
                await ctx.mcp('post_message', {
                  channel: 'scoped',
                  body: 'Splitting geometry investigation into 5 specialist tracks.',
                })
                await ctx.mcp('spawn_children', {
                  children: [
                    {
                      hypothesis: 'Audit spring detent clearance tolerances in CAD mesh',
                      angle: 'Mechanical interference geometry analysis',
                    },
                    {
                      hypothesis: 'Evaluate PETG anisotropic layer adhesion under shear load',
                      angle: 'Polymer material fatigue modeling',
                    },
                    {
                      hypothesis: 'Measure acoustic click resonance across cavity wall thicknesses',
                      angle: 'Vibro-acoustic frequency profiling',
                    },
                    {
                      hypothesis: 'Optimize print-in-place overhang bridging without supports',
                      angle: 'Additive manufacturing toolpath constraints',
                    },
                    {
                      hypothesis: 'Benchmark ergonomic thumb actuation force distribution curve',
                      angle: 'Human-factors tactile force calibration',
                    },
                  ],
                })
                ctx.queue.push({ type: 'turn_complete' })
                return
              }
              await runSynthesisAndPropose(ctx)
            },
            async onTurn(ctx) {
              await runSynthesisAndPropose(ctx)
            },
          }
        }

        // Five specialist children:
        // - a1, a2: post #findings and settle to sleeping (stay exempt while a0 runs & Critic iterates)
        // - a3: posts #findings and settles to sleeping, later retired by a0 via complete_branch
        // - a4: posts #findings and self-completes via MCP complete_branch
        // - a5: posts #findings and self-completes via out-of-process sprawl-ctl complete-branch
        return {
          async onStart(ctx) {
            writeFileSync(
              join(ctx.options.workspacePath, `${agentId}-artifact.txt`),
              `artifact from ${agentId}\n`,
              'utf8',
            )
            if (agentId === 'a3') {
              a3WorkspacePath = ctx.options.workspacePath
            } else if (agentId === 'a4') {
              a4WorkspacePath = ctx.options.workspacePath
            } else if (agentId === 'a5') {
              a5WorkspacePath = ctx.options.workspacePath
            }
            await ctx.mcp('post_message', {
              channel: 'findings',
              body: `Verified specialist result from ${agentId}: tolerance 0.15mm confirmed.`,
            })

            if (agentId === 'a4') {
              await ctx.mcp('complete_branch', {
                summary: 'Overhang bridging study complete',
              })
            } else if (agentId === 'a5') {
              const ctlRes = await runCtl(
                ['complete-branch', '--summary', 'Ergonomic force calibration complete', '--json'],
                {
                  env: {
                    SPRAWL_RUN_ID: ctx.options.runId,
                    SPRAWL_AGENT_ID: agentId,
                    SPRAWL_DB_PATH: store.dbPath,
                  },
                },
              )
              expect(ctlRes.exitCode).toBe(0)
            }
            ctx.queue.push({ type: 'turn_complete' })
          },
          onTurn(ctx) {
            // Acknowledge sibling #findings updates and settle back into sleeping while a0 synthesizes
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig({
          branchFactor: 5,
          leadFraming: true,
          maxDepth: 2,
          maxAgents: 10,
          maxConcurrent: 6,
          headless: true,
        }),
        prompt: 'Design an optimized 3D-printable fidget slider mechanism',
        runId: 'orch-fidgetry-e2e',
        nowMs: () => nowMs,
        watchdog: { intervalMs: 15, defaultIdleMs: 180_000 },
      }),
    )

    orch.onEvent((event) => {
      if (event.type === 'watchdog_stall_detected') {
        watchdogStallEvents.push({ agentId: event.agentId, reason: event.reason })
      } else if (event.type === 'branch_completed') {
        completedBranchEvents.push(event.targetAgentId)
      }
    })

    const result = await orch.start()

    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(criticCalls).toBe(2)
    expect(watchdogStallEvents).toEqual([])
    expect(completedBranchEvents.toSorted()).toEqual(['a3', 'a4', 'a5'])

    // Completed tracks preserved their completed status, workspaces (during synthesis), and #findings (zero #dead-ends)
    expect(store.getAgent('a3')?.status).toBe('completed')
    expect(store.getAgent('a4')?.status).toBe('completed')
    expect(store.getAgent('a5')?.status).toBe('completed')
    expect(a3ArtifactReadableDuringSynthesis).toBe(true)
    expect(a4ArtifactReadableDuringSynthesis).toBe(true)
    expect(a5ArtifactReadableDuringSynthesis).toBe(true)
    const deadEndsChannel = store.getChannelByName(result.run.id, '#dead-ends')
    expect(
      deadEndsChannel !== null ? store.listChannelMessages(result.run.id, deadEndsChannel.id) : [],
    ).toEqual([])
    expect(harness.getActiveHandleIds()).toEqual([])
  }, 15_000)

  it('reclaims hung self-completed child processes and concurrency slots across both MCP and sprawl-ctl complete_branch under maxConcurrent=1', async () => {
    const root = makeTempDir('sprawl-hung-self-complete-e2e-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-hung-self-complete', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { runCtl } = await import('@/cli/ctl-core')

    const watchdogStalls: string[] = []
    const completedTargets: string[] = []
    let a0Spawned = false
    let a0Proposed = false

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId.startsWith('critic-')) {
          return {
            onStart(ctx) {
              ctx.queue.push({
                type: 'text',
                text: JSON.stringify({
                  verdict: 'approved',
                  critique: 'Both hung self-completed tracks were reclaimed and synthesized.',
                  issues: [],
                }),
              })
              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.push({ type: 'exit', exitCode: 0 })
            },
          }
        }

        if (agentId === 'a0') {
          const maybeSynthesize = async (ctx: FakeAgentContext) => {
            const a1 = store.getAgent('a1')
            const a2 = store.getAgent('a2')
            if (a1?.status === 'completed' && a2?.status === 'completed' && !a0Proposed) {
              a0Proposed = true
              await ctx.mcp('propose_solution', {
                summary: 'Synthesized findings from reclaimed self-completed tracks a1 and a2.',
              })
            }
            ctx.queue.push({ type: 'turn_complete' })
          }
          return {
            async onStart(ctx) {
              if (!a0Spawned) {
                a0Spawned = true
                await ctx.mcp('spawn_children', {
                  children: [
                    {
                      hypothesis: 'Track 1: MCP self-complete then hang',
                      angle: 'MCP self-completion hang recovery',
                    },
                    {
                      hypothesis: 'Track 2: sprawl-ctl self-complete then hang',
                      angle: 'CLI fallback self-completion hang recovery',
                    },
                  ],
                })
                ctx.queue.push({ type: 'turn_complete' })
                return
              }
              await maybeSynthesize(ctx)
            },
            async onTurn(ctx) {
              await maybeSynthesize(ctx)
            },
          }
        }

        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              await ctx.mcp('post_message', {
                channel: 'findings',
                body: 'Track 1 verified measurement before MCP self-complete hang.',
              })
              await ctx.mcp('complete_branch', {
                summary: 'Track 1 complete via MCP',
              })
              // Intentionally hang: never emit turn_complete or exit!
            },
          }
        }

        return {
          async onStart(ctx) {
            await ctx.mcp('post_message', {
              channel: 'findings',
              body: 'Track 2 verified measurement before sprawl-ctl self-complete hang.',
            })
            const ctlRes = await runCtl(
              ['complete-branch', '--summary', 'Track 2 complete via sprawl-ctl', '--json'],
              {
                env: {
                  SPRAWL_RUN_ID: ctx.options.runId,
                  SPRAWL_AGENT_ID: agentId,
                  SPRAWL_DB_PATH: store.dbPath,
                },
              },
            )
            expect(ctlRes.exitCode).toBe(0)
            // Intentionally hang: never emit turn_complete or exit!
          },
        }
      },
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig({
          branchFactor: 2,
          leadFraming: true,
          maxDepth: 2,
          maxAgents: 6,
          maxConcurrent: 1,
          headless: true,
        }),
        prompt: 'Verify hung self-completed children release the sole concurrency slot',
        runId: 'orch-hung-self-complete',
        completedSelfStopGraceMs: 40,
        watchdog: { intervalMs: 20, defaultIdleMs: 180_000 },
      }),
    )

    orch.onEvent((event) => {
      if (event.type === 'watchdog_stall_detected') {
        watchdogStalls.push(event.agentId)
      } else if (event.type === 'branch_completed') {
        completedTargets.push(event.targetAgentId)
      }
    })

    const result = await orch.start()

    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(a0Proposed).toBe(true)
    expect(watchdogStalls).toEqual([])
    expect(completedTargets.toSorted()).toEqual(['a1', 'a2'])
    expect(store.getAgent('a1')?.status).toBe('completed')
    expect(store.getAgent('a2')?.status).toBe('completed')
    expect(harness.getActiveHandleIds()).toEqual([])
  }, 15_000)

  it('reconciles parent sprawl-ctl complete-branch from the completed child turn_complete loop without deadlocking or leaking slots', async () => {
    const root = makeTempDir('sprawl-reentrant-ctl-complete-e2e-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-reentrant-ctl-complete', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { runCtl } = await import('@/cli/ctl-core')

    let resolveA1Started!: () => void
    const a1Started = new Promise<void>((resolve) => {
      resolveA1Started = resolve
    })
    let resolveParentRetiredA1!: () => void
    const parentRetiredA1 = new Promise<void>((resolve) => {
      resolveParentRetiredA1 = resolve
    })
    let resolveA1CompletedEvent!: () => void
    const a1CompletedEvent = new Promise<void>((resolve) => {
      resolveA1CompletedEvent = resolve
    })

    let a0Spawned = false
    let a0RetiredA1 = false
    let a0Proposed = false
    const watchdogStalls: string[] = []

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId.startsWith('critic-')) {
          return {
            onStart(ctx) {
              ctx.queue.push({
                type: 'text',
                text: JSON.stringify({
                  verdict: 'approved',
                  critique: 'Re-entrant sprawl-ctl complete-branch reconciled cleanly.',
                  issues: [],
                }),
              })
              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.push({ type: 'exit', exitCode: 0 })
            },
          }
        }

        if (agentId === 'a0') {
          const handleA0Turn = async (ctx: FakeAgentContext) => {
            if (!a0RetiredA1) {
              a0RetiredA1 = true
              await a1Started
              // Parent retires live child a1 via out-of-process sprawl-ctl, then waits until
              // a1's own consumer loop reconciles the WAL event at turn_complete.
              const ctlRes = await runCtl(
                [
                  'complete-branch',
                  '--child',
                  'a1',
                  '--summary',
                  'Integrated a1 findings via sprawl-ctl',
                  '--json',
                ],
                {
                  env: {
                    SPRAWL_RUN_ID: ctx.options.runId,
                    SPRAWL_AGENT_ID: 'a0',
                    SPRAWL_DB_PATH: store.dbPath,
                  },
                },
              )
              expect(ctlRes.exitCode).toBe(0)
              resolveParentRetiredA1()
              await a1CompletedEvent
            }

            if (!a0Proposed && store.getAgent('a1')?.status === 'completed') {
              a0Proposed = true
              await ctx.mcp('propose_solution', {
                summary: 'Synthesized a1 findings after re-entrant sprawl-ctl complete-branch.',
              })
            }
            ctx.queue.push({ type: 'turn_complete' })
          }

          return {
            async onStart(ctx) {
              if (!a0Spawned) {
                a0Spawned = true
                await ctx.mcp('spawn_children', {
                  children: [
                    {
                      hypothesis: 'Track 1 retired via parent sprawl-ctl while live',
                      angle: 'Re-entrant WAL reconciliation',
                    },
                  ],
                })
                ctx.queue.push({ type: 'turn_complete' })
                return
              }
              await handleA0Turn(ctx)
            },
            async onTurn(ctx) {
              await handleA0Turn(ctx)
            },
          }
        }

        return {
          async onStart(ctx) {
            await ctx.mcp('post_message', {
              channel: 'findings',
              body: 'Track 1 verified finding ready for parent retirement.',
            })
            resolveA1Started()
            // Wait until parent commits sprawl-ctl complete-branch --child a1, then emit
            // turn_complete so a1 itself is the consumer loop that reconciles the WAL event.
            await parentRetiredA1
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig({
          branchFactor: 1,
          leadFraming: true,
          maxDepth: 2,
          maxAgents: 5,
          maxConcurrent: 2,
          headless: true,
        }),
        prompt: 'Verify re-entrant sprawl-ctl complete-branch does not self-deadlock',
        runId: 'orch-reentrant-ctl-complete',
        // Large watchdog interval ensures a1's own turn_complete reconciles the WAL event first.
        watchdog: { intervalMs: 60_000, defaultIdleMs: 180_000 },
      }),
    )

    orch.onEvent((event) => {
      if (event.type === 'watchdog_stall_detected') {
        watchdogStalls.push(event.agentId)
      } else if (event.type === 'branch_completed' && event.targetAgentId === 'a1') {
        resolveA1CompletedEvent()
      }
    })

    const result = await orch.start()

    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(a0Proposed).toBe(true)
    expect(watchdogStalls).toEqual([])
    expect(store.getAgent('a1')?.status).toBe('completed')
    expect(harness.getActiveHandleIds()).toEqual([])
  }, 15_000)

  it('serializes out-of-process children_spawned reconciliation and prevents quiescence from launching queued children before their workspaces exist', async () => {
    const repoDir = initTempGitRepo()
    const runDir = join(repoDir, '.sprawl', 'runs', 'orch-reconcile-race')
    const detection = await detectWorkspace(repoDir)
    const wm = createWorkspaceManager({ runId: 'orch-reconcile-race', detection, runDir })
    const store = SprawlStore.open(join(runDir, 'state.db'))
    openStores.push(store)

    let resolveCreationStarted!: () => void
    const creationStarted = new Promise<void>((resolve) => {
      resolveCreationStarted = resolve
    })
    let releaseWorkspaceCreation!: () => void
    const allowWorkspaceCreation = new Promise<void>((resolve) => {
      releaseWorkspaceCreation = resolve
    })

    let workspaceCreationFinished = false
    const origCreateChildWorkspaces = wm.createChildWorkspaces.bind(wm)
    wm.createChildWorkspaces = async (parentAgentId, childAgentIds, options) => {
      resolveCreationStarted()
      await allowWorkspaceCreation
      const created = await origCreateChildWorkspaces(parentAgentId, childAgentIds, options)
      workspaceCreationFinished = true
      return created
    }

    const childStartsBeforeWorktreeReady: string[] = []
    const observedWorkspaceChecks: Array<{
      readonly agentId: string
      readonly dirExists: boolean
      readonly inheritedFileExists: boolean
    }> = []

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              writeFileSync(join(ctx.options.workspacePath, 'parent-note.txt'), 'from-a1\n', 'utf8')
              // Mirror out-of-process `sprawl-ctl spawn-children`: commits queued children &
              // `children_spawned` directly to SQLite without creating worktrees on disk yet.
              const ctlService = new SprawlToolService({
                store,
                childIdFactory: (parent, index) => allocateChildAgentId(store, parent, index),
              })
              await ctlService.spawnChildren(
                { runId: 'orch-reconcile-race', agentId: 'a1' },
                {
                  children: [
                    {
                      hypothesis: 'SIMD unrolled child implementation',
                      angle: 'simd-unrolling',
                    },
                    {
                      hypothesis: 'Cache-oblivious tiled child implementation',
                      angle: 'cache-oblivious-tiling',
                    },
                  ],
                },
              )

              // Wait until the watchdog tick claims `children_spawned` and blocks inside
              // `createChildWorkspaces`, then finish the parent turn + exit cleanly so
              // concurrent `onReconcileStore()` and quiescence checks fire mid-creation.
              await creationStarted
              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.push({ type: 'exit', exitCode: 0 })
              ctx.queue.close()

              setTimeout(() => {
                releaseWorkspaceCreation()
              }, 80)
            },
          }
        }

        const recordChildWorkspaceCheck = (workspacePath: string): void => {
          if (!workspaceCreationFinished) {
            childStartsBeforeWorktreeReady.push(agentId)
          }
          observedWorkspaceChecks.push({
            agentId,
            dirExists: existsSync(workspacePath),
            inheritedFileExists: existsSync(join(workspacePath, 'parent-note.txt')),
          })
        }

        return {
          async onStart(ctx) {
            recordChildWorkspaceCheck(ctx.options.workspacePath)
            if (agentId === 'a1.1') {
              await ctx.mcp('propose_solution', {
                summary: 'Child solution after worktree creation completed',
              })
            }
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig({
          branchFactor: 2,
          leadFraming: false,
          maxDepth: 2,
          maxAgents: 4,
          maxConcurrent: 2,
          verify: `"${process.execPath}" -e "process.exit(0)"`,
          verifyMode: 'pass-fail',
          headless: true,
        }),
        rootHypotheses: [
          {
            hypothesis: 'Root explorer for reconcile race test',
            angle: 'root-explorer',
          },
        ],
        prompt: 'Verify out-of-process child worktree reconciliation ordering',
        runId: 'orch-reconcile-race',
        watchdog: { intervalMs: 20, defaultIdleMs: 30_000 },
      }),
    )

    const result = await orch.start()

    expect(result.outcome).toBe('solved')
    expect(result.winnerAgent?.id).toBe('a1.1')
    expect(childStartsBeforeWorktreeReady).toEqual([])
    expect(observedWorkspaceChecks.some((c) => c.agentId === 'a1.1')).toBe(true)
    for (const check of observedWorkspaceChecks) {
      expect(check.dirExists).toBe(true)
      expect(check.inheritedFileExists).toBe(true)
    }
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('backs off to the watchdog timer on transient out-of-process reconciliation errors without spinning microtasks, then recovers cleanly', async () => {
    const repoDir = initTempGitRepo()
    const runDir = join(repoDir, '.sprawl', 'runs', 'orch-reconcile-error-backoff')
    const detection = await detectWorkspace(repoDir)
    const wm = createWorkspaceManager({
      runId: 'orch-reconcile-error-backoff',
      detection,
      runDir,
    })
    const store = SprawlStore.open(join(runDir, 'state.db'))
    openStores.push(store)

    const origListEvents = store.listEvents.bind(store)
    let failReconcile = false
    let faultCleared = false
    let reconcileFailures = 0
    let reconcileSuccessesAfterRecovery = 0
    let macrotaskRanWhileFaultActive = false
    let failuresWhenMacrotaskRan = 0

    store.listEvents = (targetRunId, options) => {
      const inReconcile = new Error().stack?.includes('reconcileStoreEvents') === true
      if (inReconcile) {
        if (failReconcile) {
          reconcileFailures += 1
          throw new Error('SQLITE_BUSY: transient store lock during reconciliation')
        }
        if (faultCleared) {
          reconcileSuccessesAfterRecovery += 1
        }
      }
      return origListEvents(targetRunId, options)
    }

    let childInheritedParentFile = false

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              writeFileSync(join(ctx.options.workspacePath, 'parent-note.txt'), 'from-a1\n', 'utf8')
              failReconcile = true

              const ctlService = new SprawlToolService({
                store,
                childIdFactory: (parent, index) => allocateChildAgentId(store, parent, index),
              })
              await ctlService.spawnChildren(
                { runId: 'orch-reconcile-error-backoff', agentId: 'a1' },
                {
                  children: [
                    {
                      hypothesis: 'Recovered child after transient reconciliation failure',
                      angle: 'transient-error-recovery',
                    },
                  ],
                },
              )

              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.push({ type: 'exit', exitCode: 0 })
              ctx.queue.close()

              // If reconciliation spun in a microtask loop with checkQuiescence(), this
              // macrotask timer would be starved and reconcileFailures would climb unboundedly.
              setTimeout(() => {
                macrotaskRanWhileFaultActive = true
                failuresWhenMacrotaskRan = reconcileFailures
                failReconcile = false
                faultCleared = true
              }, 70)
            },
          }
        }

        return {
          async onStart(ctx) {
            childInheritedParentFile = existsSync(
              join(ctx.options.workspacePath, 'parent-note.txt'),
            )
            await ctx.mcp('propose_solution', {
              summary: 'Child solution after watchdog reconciliation recovery',
            })
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig({
          branchFactor: 1,
          leadFraming: false,
          maxDepth: 2,
          maxAgents: 3,
          maxConcurrent: 2,
          verify: `"${process.execPath}" -e "process.exit(0)"`,
          verifyMode: 'pass-fail',
          headless: true,
        }),
        rootHypotheses: [
          {
            hypothesis: 'Root explorer for transient reconciliation error backoff test',
            angle: 'root-reconcile-backoff',
          },
        ],
        prompt: 'Verify transient reconciliation failure backs off to watchdog and recovers',
        runId: 'orch-reconcile-error-backoff',
        watchdog: { intervalMs: 25, defaultIdleMs: 30_000 },
      }),
    )

    const result = await orch.start()

    expect(result.outcome).toBe('solved')
    expect(result.winnerAgent?.id).toBe('a1.1')
    expect(childInheritedParentFile).toBe(true)
    expect(macrotaskRanWhileFaultActive).toBe(true)
    expect(failuresWhenMacrotaskRan).toBeGreaterThanOrEqual(2)
    expect(failuresWhenMacrotaskRan).toBeLessThanOrEqual(20)
    expect(reconcileSuccessesAfterRecovery).toBeGreaterThanOrEqual(1)
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('keeps a0 running after mid-turn spawn_children while continuing tool execution past 180s after children complete, preventing false watchdog auto_expand (ENG-34)', async () => {
    const root = makeTempDir('sprawl-orch-eng34-mcp-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-eng34-mcp', detection })
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    let now = 10_000
    let a0MidTurn = false
    const a0StatusWhileMidTurn: string[] = []
    const a0StatusEventsWhileMidTurn: string[] = []
    const stallEvents: OrchestratorEvent[] = []
    let a0WakeMessages: string[] = []

    let completedChildren = 0
    let resolveBothChildrenCompleted!: () => void
    const bothChildrenCompleted = new Promise<void>((resolve) => {
      resolveBothChildrenCompleted = resolve
    })

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              a0MidTurn = true
              await ctx.mcp('spawn_children', {
                children: [
                  {
                    hypothesis: 'Investigate renderer pipeline latency',
                    angle: 'Frame timing instrumentation',
                  },
                  {
                    hypothesis: 'Audit geometry shader buffer reuse',
                    angle: 'GPU memory allocation profiling',
                  },
                ],
              })
              a0StatusWhileMidTurn.push(store.getAgent('a0')?.status ?? 'missing')

              // Keep working mid-turn until both a1 and a2 post findings and complete_branch
              await bothChildrenCompleted

              // Continue emitting tool_call/tool_result/text across > 180s (240s total) in the same turn
              for (let step = 0; step < 4; step += 1) {
                now += 60_000
                ctx.queue.push({
                  type: 'tool_call',
                  toolName: 'bash',
                  toolArgs: { command: `inspect-render --step=${String(step)}` },
                })
                ctx.queue.push({
                  type: 'tool_result',
                  toolName: 'bash',
                  toolOutput: `render-ok-${String(step)}`,
                })
                ctx.queue.push({
                  type: 'text',
                  text: `Verified render step ${String(step)}`,
                })
                await new Promise((resolve) => setTimeout(resolve, 35))
                a0StatusWhileMidTurn.push(store.getAgent('a0')?.status ?? 'missing')
              }

              // Finally settle a0's turn
              a0MidTurn = false
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, message) {
              a0WakeMessages.push(message)
              await ctx.mcp('propose_solution', {
                summary: 'Synthesized final fix combining a1 and a2 findings',
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        return {
          async onStart(ctx) {
            await ctx.mcp('post_message', {
              channel: 'findings',
              body: `Verified specialist finding from ${agentId}`,
            })
            await ctx.mcp('complete_branch', {
              summary: `${agentId} completed cleanly`,
            })
            ctx.queue.push({ type: 'turn_complete' })
            completedChildren += 1
            if (completedChildren === 2) {
              resolveBothChildrenCompleted()
            }
          },
        }
      },
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig({
          branchFactor: 3,
          leadFraming: true,
          maxDepth: 2,
          maxAgents: 10,
          maxConcurrent: 6,
          verify: `"${process.execPath}" -e "process.exit(0)"`,
          verifyMode: 'pass-fail',
          headless: true,
        }),
        prompt: 'Reproduce fidgetry mid-turn spawn_children + >180s active work sequence',
        runId: 'orch-eng34-mcp',
        nowMs: () => now,
        watchdog: { intervalMs: 15, defaultIdleMs: 180_000 },
        onEvent: (event) => {
          if (event.type === 'watchdog_stall_detected') {
            stallEvents.push(event)
          }
          if (event.type === 'agent_status_changed' && event.agent.id === 'a0' && a0MidTurn) {
            a0StatusEventsWhileMidTurn.push(event.agent.status)
          }
        },
      }),
    )

    const result = await orch.start()

    expect(result.outcome).toBe('solved')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(a0StatusWhileMidTurn.length).toBeGreaterThanOrEqual(5)
    expect(a0StatusWhileMidTurn.every((status) => status === 'running')).toBe(true)
    expect(a0StatusEventsWhileMidTurn.includes('sleeping')).toBe(false)
    expect(stallEvents).toEqual([])
    // Only a0, a1, a2 — zero spurious auto_expand children (a3..a5)
    expect(
      store
        .listAgents('orch-eng34-mcp', { role: 'worker' })
        .map((a) => a.id)
        .toSorted(),
    ).toEqual(['a0', 'a1', 'a2'])
    // When a0's turn finished, it woke with the unread child findings and proposed the solution
    expect(a0WakeMessages.length).toBeGreaterThanOrEqual(1)
    expect(a0WakeMessages.join('\n')).toContain('Verified specialist finding from a1')
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('keeps a0 running across out-of-process sprawl-ctl spawn-children reconciliation and wakes immediately on turn_complete when children already completed without findings', async () => {
    const root = makeTempDir('sprawl-orch-eng34-ctl-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-eng34-ctl', detection })
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    let now = 20_000
    const a0ObservedMidTurnStatuses: string[] = []
    const stallEvents: OrchestratorEvent[] = []
    const wakeDigests: string[] = []

    let resolveChildDone!: () => void
    const childDone = new Promise<void>((resolve) => {
      resolveChildDone = resolve
    })

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              // Out-of-process sprawl-ctl spawn-children write directly to SQLite
              const ctlService = new SprawlToolService({
                store,
                childIdFactory: (parent, index) => allocateChildAgentId(store, parent, index),
              })
              const spawned = await ctlService.spawnChildren(
                { runId: 'orch-eng34-ctl', agentId: 'a0' },
                {
                  children: [
                    {
                      hypothesis: 'Evaluate vector quantization trade-offs',
                      angle: 'Out-of-process ctl child',
                    },
                  ],
                },
              )
              expect(spawned.parent.status).toBe('running')
              a0ObservedMidTurnStatuses.push(store.getAgent('a0')?.status ?? 'missing')

              // Wait for watchdog reconciliation to spawn a1 and for a1 to complete without #findings
              await childDone

              // Continue executing tool calls for > 180s after a1 completed
              for (let step = 0; step < 4; step += 1) {
                now += 60_000
                ctx.queue.push({
                  type: 'tool_call',
                  toolName: 'bash',
                  toolArgs: { command: `verify-step ${String(step)}` },
                })
                ctx.queue.push({
                  type: 'tool_result',
                  toolName: 'bash',
                  toolOutput: 'ok',
                })
                await new Promise((resolve) => setTimeout(resolve, 35))
                a0ObservedMidTurnStatuses.push(store.getAgent('a0')?.status ?? 'missing')
              }

              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, message) {
              wakeDigests.push(message)
              await ctx.mcp('propose_solution', {
                summary: 'Lead proposal after out-of-process child completed mid-turn',
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        return {
          async onStart(ctx) {
            await ctx.mcp('complete_branch', {
              summary: 'Finished cleanly without findings message',
            })
            ctx.queue.push({ type: 'turn_complete' })
            resolveChildDone()
          },
        }
      },
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig({
          branchFactor: 2,
          leadFraming: true,
          maxDepth: 2,
          maxAgents: 6,
          maxConcurrent: 4,
          verify: `"${process.execPath}" -e "process.exit(0)"`,
          verifyMode: 'pass-fail',
          headless: true,
        }),
        prompt:
          'Verify out-of-process sprawl-ctl spawn-children keeps a0 running until turn_complete',
        runId: 'orch-eng34-ctl',
        nowMs: () => now,
        watchdog: { intervalMs: 15, defaultIdleMs: 180_000 },
        onEvent: (event) => {
          if (event.type === 'watchdog_stall_detected') {
            stallEvents.push(event)
          }
        },
      }),
    )

    const result = await orch.start()

    expect(result.outcome).toBe('solved')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(a0ObservedMidTurnStatuses.every((status) => status === 'running')).toBe(true)
    expect(stallEvents).toEqual([])
    expect(
      store
        .listAgents('orch-eng34-ctl', { role: 'worker' })
        .map((a) => a.id)
        .toSorted(),
    ).toEqual(['a0', 'a1'])
    expect(wakeDigests.join('\n')).toContain('All child branches under `a0` have finished')
    expect(harness.getActiveHandleIds()).toEqual([])
  })
})
