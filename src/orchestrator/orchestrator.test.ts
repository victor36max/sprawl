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
import {
  createSwarmOrchestrator,
  type HumanGateState,
  type OrchestratorEvent,
} from '@/orchestrator/index'
import { SprawlStore } from '@/store/index'
import { detectWorkspace } from '@/workspace/detect'
import { createWorkspaceManager } from '@/workspace/manager'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []
const activeOrchestrators: Array<{ cancel(reason?: string): Promise<void> }> = []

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
    maxDepth: 2,
    maxAgents: 10,
    maxConcurrent: 2,
    verifyMode: 'pass-fail',
    direction: 'max',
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
          void Promise.resolve(script.onTurn?.(ctx, message, turnIdx)).finally(() => {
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
    await activeOrchestrators
      .pop()
      ?.cancel('test cleanup')
      .catch(() => {})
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

    const orchestrator = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: harness.drivers,
      config,
      prompt: 'Fix the distributed pipeline',
      runId: 'run-repo-sprawl',
      promotionStrategy: 'branch',
      watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      onEvent: (ev) => events.push(ev),
    })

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

    const orchestrator = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: harness.drivers,
      config,
      prompt: 'Rewrite parser',
      runId: 'run-turn-prune',
      watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
    })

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

    const orchestrator = createSwarmOrchestrator({
      store,
      workspaceManager: wm,
      drivers: harness.drivers,
      config,
      prompt: 'Solve stalled root task',
      runId: 'run-wd-expand',
      watchdog: { intervalMs: 25, defaultIdleMs: 5_000 },
      onEvent: (ev) => events.push(ev),
    })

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

    const orchestrator = createSwarmOrchestrator({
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
    })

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

    const orchestrator = createSwarmOrchestrator({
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
    })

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

    const orch1 = createSwarmOrchestrator({
      store: store1,
      workspaceManager: wm1,
      drivers: harness1.drivers,
      config,
      prompt: 'Two-step recovery test',
      runId: 'run-crash-resume',
      watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
    })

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

    const orch2 = createSwarmOrchestrator({
      store: store2,
      workspaceManager: wm2,
      drivers: harness2.drivers,
      config,
      runId: 'run-crash-resume',
      resume: true,
      promotionStrategy: 'branch',
      watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
    })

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

    const orch1 = createSwarmOrchestrator({
      store: store1,
      workspaceManager: wm1,
      drivers: harness1.drivers,
      config: makeConfig({ headless: true, branchFactor: 2, maxDepth: 1, maxAgents: 4 }),
      prompt: 'Headless research run',
      runId: 'run-headless',
      outputDir: exportDir1,
    })
    activeOrchestrators.push(orch1)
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
            // Wait slightly so a1 finishes scoring before triggering cost cap
            await new Promise((r) => setTimeout(r, 40))
            ctx.queue.push({ type: 'usage', tokensIn: 1000, tokensOut: 500, costUsd: 10.0 })
            ctx.queue.push({ type: 'turn_complete' })
          },
        }
      },
    })

    const orch2 = createSwarmOrchestrator({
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
        if (ev.type === 'cap_reached') {
          capEvents.push(ev.cap)
        }
      },
    })
    activeOrchestrators.push(orch2)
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

    const orch3 = createSwarmOrchestrator({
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
    })
    activeOrchestrators.push(orch3)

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
})
