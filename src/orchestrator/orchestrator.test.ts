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
    maxDepth: 2,
    maxAgents: 10,
    maxConcurrent: 2,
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
  it('runs multi-depth lead-first sprawl in git repo with concurrency cap, parent snapshot inheritance, child findings wake, instant cancel, and branch promotion', async () => {
    const repoRoot = initTempGitRepo()
    const detection = await detectWorkspace(repoRoot)
    const wm = createWorkspaceManager({ runId: 'run-repo-sprawl', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const config = makeConfig({
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
    })

    let child1InheritedHelper = false
    let grandchildInheritedHelper = false
    let leadWokeOnFindings = false
    const events: OrchestratorEvent[] = []

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              // Root lead writes helper.txt into its worktree before spawning children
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
              if (msg.includes('Grandchild breakthrough')) {
                leadWokeOnFindings = true
                writeFileSync(join(ctx.options.workspacePath, 'solution.txt'), 'SOLVED\n', 'utf8')
                await ctx.mcp('propose_solution', {
                  summary:
                    'Verified solution v2 integrating a1.1 breakthrough. Note: remaining child tracks are still running and not required.',
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              child1InheritedHelper = existsSync(join(ctx.options.workspacePath, 'helper.txt'))
              await ctx.mcp('spawn_children', {
                children: [
                  {
                    hypothesis: 'Vectorized SIMD hash probe kernel',
                    angle: 'Cache-line aligned probing',
                  },
                ],
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        if (agentId === 'a1.1') {
          return {
            async onStart(ctx) {
              grandchildInheritedHelper = existsSync(join(ctx.options.workspacePath, 'helper.txt'))
              await ctx.mcp('post_message', {
                channel: 'findings',
                body: 'Grandchild breakthrough: inherited helper.txt across depth 2 cleanly',
              })
              await ctx.mcp('complete_branch', { summary: 'a1.1 verified hash kernel' })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        // a2 finishes its turn and sleeps so a0 can re-acquire a slot under maxConcurrent=2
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

    expect(result.outcome).toBe('accepted')
    expect(result.run.status).toBe('completed')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(child1InheritedHelper).toBe(true)
    expect(grandchildInheritedHelper).toBe(true)
    expect(leadWokeOnFindings).toBe(true)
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
    // Remaining non-terminal branches cancelled
    expect(store.getAgent('a2')?.status).toBe('cancelled')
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
        if (agentId === 'a0') {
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
                  child_agent_id: 'a2',
                  reason: 'Backtracking causes exponential blowup',
                })
                child1MidTurnReleased()
              } else if (msg.includes('Zero-copy parser passes')) {
                writeFileSync(join(ctx.options.workspacePath, 'winner.ok'), 'ok\n', 'utf8')
                await ctx.mcp('propose_solution', {
                  summary: 'Lead synthesized verified zero-copy parser after pruning a2',
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              // Signal that a1 is actively mid-turn before a2 posts its message
              child1MidTurnEntered()
              await child1MidTurnGate
              child1FinishedTurn1 = true
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, msg) {
              if (!child1FinishedTurn1) {
                child1InterruptedMidTurn = true
              }
              if (msg.includes('Hint for sibling a1')) {
                child1ReceivedDigestAtBoundary = true
                await ctx.mcp('post_message', {
                  channel: 'findings',
                  body: 'Zero-copy parser passes all boundary tests',
                })
                await ctx.mcp('complete_branch', { summary: 'Zero-copy parser verified' })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        if (agentId === 'a2') {
          return {
            async onStart(ctx) {
              await child1EnteredPromise
              await ctx.mcp('post_message', {
                channel: 'scoped',
                body: 'Hint for sibling a1: hit dead end on backtracking',
              })
              // Stay alive waiting to be pruned by parent a0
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

    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(child1InterruptedMidTurn).toBe(false)
    expect(child1ReceivedDigestAtBoundary).toBe(true)
    expect(parentPrunedChild2).toBe(true)
    expect(store.getAgent('a2')?.status).toBe('pruned')
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('auto-expands stalled root lead via watchdog and completes after spawned child reports back', async () => {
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
    })

    const events: OrchestratorEvent[] = []
    let a0Launches = 0

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              a0Launches += 1
              if (a0Launches === 1) {
                // Root lead exits cleanly without spawning -> hits leadFramingTurnBudget=1 -> auto_expand!
                ctx.queue.push({ type: 'turn_complete' })
                ctx.queue.push({ type: 'exit', exitCode: 0 })
                ctx.queue.close()
                return
              }
              // Woken after watchdog-expanded child reports finding
              writeFileSync(join(ctx.options.workspacePath, 'fixed.txt'), 'done\n', 'utf8')
              await ctx.mcp('propose_solution', {
                summary:
                  'Lead finalized solution from watchdog-expanded child a1. Note: remaining child tracks are not required.',
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              await ctx.mcp('post_message', {
                channel: 'findings',
                body: 'Watchdog-expanded child a1 fixed root cause',
              })
              await ctx.mcp('complete_branch', { summary: 'a1 done' })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId.endsWith('-synth')) {
          return {
            async onStart(ctx) {
              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.close()
            },
          }
        }
        return {
          async onStart(ctx) {
            await ctx.mcp('complete_branch', { summary: `${agentId} done` })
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
        watchdog: { intervalMs: 25, defaultIdleMs: 5_000, leadFramingTurnBudget: 1 },
        onEvent: (ev) => events.push(ev),
      }),
    )

    const result = await orchestrator.start()

    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(
      events.some((e) => e.type === 'watchdog_stall_detected' && e.action === 'auto_expand'),
    ).toBe(true)
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('runs direct-to-Result non-repo synthesis from a0 with artifact export and SPRAWL_REPORT.md without Critic or Human Gate', async () => {
    const root = makeTempDir('sprawl-direct-export-')
    const exportDir = join(root, 'final-export')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'run-direct-export', detection })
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

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              await ctx.mcp('spawn_children', {
                children: [
                  {
                    hypothesis: 'Quantify regional cost structure and licensing bounds',
                    angle: 'Financial modeling',
                  },
                  {
                    hypothesis: 'Audit end-to-end p99 latency under failover',
                    angle: 'Latency profiling',
                  },
                ],
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, msg) {
              if (msg.includes('All child branches')) {
                writeFileSync(
                  join(ctx.options.workspacePath, 'final-brief.md'),
                  '# Final Architecture Brief\nVerified cost + latency numbers.\n',
                  'utf8',
                )
                await ctx.mcp('propose_solution', {
                  summary: 'Expanded deep dive final strategy brief',
                  artifacts: ['final-brief.md'],
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        return {
          async onStart(ctx) {
            await ctx.mcp('post_message', {
              channel: 'findings',
              body: `Verified metrics from ${agentId}: latency 14ms, cost $0.12/1k`,
            })
            await ctx.mcp('complete_branch', { summary: `${agentId} finished` })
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
        runId: 'run-direct-export',
        outputDir: exportDir,
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      }),
    )

    const result = await orchestrator.start()
    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(store.listAgents(result.run.id, { role: 'critic' })).toHaveLength(0)
    expect(readFileSync(join(exportDir, 'final-brief.md'), 'utf8')).toContain(
      'Verified cost + latency numbers',
    )
    expect(readFileSync(join(exportDir, 'SPRAWL_REPORT.md'), 'utf8')).toContain(
      'Expanded deep dive final strategy brief',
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
    })

    let a0WroteStep1 = false
    const harness1 = createScriptedDrivers({
      scripts: (agentId) => ({
        async onStart(ctx) {
          ctx.queue.push({ type: 'session', sessionId: `persisted-${agentId}` })
          if (agentId === 'a0') {
            writeFileSync(join(ctx.options.workspacePath, 'step1.txt'), 'from-run-1\n', 'utf8')
            a0WroteStep1 = true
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
      () => a0WroteStep1 && store1.getAgent('a0')?.cliSessionId === 'persisted-a0',
    )
    await orch1.pause('Simulated crash shutdown')
    const pausedResult = await p1
    expect(pausedResult.outcome).toBe('paused')
    expect(harness1.getActiveHandleIds()).toEqual([])

    // Simulate hard crash where a0 was left in `running` status in SQLite before process died
    store1.transitionAgentStatus('a0', 'running')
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
        if (agentId === 'a0') {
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

    expect(resumedResult.outcome).toBe('accepted')
    expect(resumedResult.winnerAgent?.id).toBe('a0')
    expect(resumedWithSessionId).toBe('persisted-a0')
    expect(step1Preserved).toBe(true)
    expect(harness2.getActiveHandleIds()).toEqual([])
  })

  it('supports headless direct acceptance, --max-cost cap enforcement, and manual steer, prune, and snapshot operations', async () => {
    // 1. Headless direct acceptance with artifact export
    const root1 = makeTempDir('sprawl-headless-')
    const exportDir1 = join(root1, 'headless-out')
    const det1 = await detectWorkspace(root1)
    const wm1 = createWorkspaceManager({ runId: 'run-headless', detection: det1 })
    await wm1.init()
    const store1 = SprawlStore.open(join(wm1.directories.runDir, 'state.db'))
    openStores.push(store1)

    const harness1 = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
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

    // 2. --max-cost cap enforcement halts run with caps_exhausted
    const root2 = makeTempDir('sprawl-cost-cap-')
    const det2 = await detectWorkspace(root2)
    const wm2 = createWorkspaceManager({ runId: 'run-cost-cap', detection: det2 })
    await wm2.init()
    const store2 = SprawlStore.open(join(wm2.directories.runDir, 'state.db'))
    openStores.push(store2)

    const capEvents: string[] = []
    const harness2 = createScriptedDrivers({
      scripts: () => ({
        async onStart(ctx) {
          ctx.queue.push({ type: 'usage', tokensIn: 1000, tokensOut: 500, costUsd: 10.0 })
          ctx.queue.push({ type: 'turn_complete' })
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
          maxDepth: 1,
          maxAgents: 4,
          maxCost: 5.0,
        }),
        prompt: 'Optimize under cost cap',
        runId: 'run-cost-cap',
        watchdog: { intervalMs: 25, defaultIdleMs: 10_000 },
        onEvent: (ev) => {
          if (ev.type === 'cap_reached') {
            capEvents.push(ev.cap)
          }
        },
      }),
    )
    const res2 = await orch2.start()
    expect(capEvents).toContain('max_cost')
    expect(res2.outcome).toBe('caps_exhausted')
    expect(harness2.getActiveHandleIds()).toEqual([])

    // 3. Manual steer, manual pruneBranch, snapshot, and direct acceptance
    const root3 = makeTempDir('sprawl-manual-ops-')
    const det3 = await detectWorkspace(root3)
    const wm3 = createWorkspaceManager({ runId: 'run-manual-ops', detection: det3 })
    await wm3.init()
    const store3 = SprawlStore.open(join(wm3.directories.runDir, 'state.db'))
    openStores.push(store3)

    let a1Busy = false
    let a0SawSteer = false
    const harness3 = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              await ctx.mcp('spawn_children', {
                children: [
                  {
                    hypothesis: 'Slow exploratory caching branch',
                    angle: 'Caching layer experiment',
                  },
                ],
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, msg) {
              if (msg.includes('Try caching layer')) {
                a0SawSteer = true
              } else if (
                a0SawSteer &&
                (msg.includes('pruned') || msg.includes('All child branches'))
              ) {
                await ctx.mcp('propose_solution', {
                  summary: 'Lead finalized after manual steer and prune of a1',
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              a1Busy = true
              ctx.queue.push({ type: 'text', text: 'a1 busy' })
            },
          }
        }
        return {
          async onStart(ctx) {
            ctx.queue.push({ type: 'turn_complete' })
            ctx.queue.close()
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
        }),
        prompt: 'Manual operations test',
        runId: 'run-manual-ops',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      }),
    )

    const p3 = orch3.start()
    await waitForCondition(() => a1Busy && store3.getAgent('a0')?.status === 'sleeping')

    const snap = orch3.getSnapshot()
    expect(snap.run.id).toBe('run-manual-ops')
    expect(snap.mcpBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)

    await orch3.steer({ scope: 'agent', agentId: 'a0' }, 'Try caching layer')
    await waitForCondition(() => a0SawSteer && store3.getAgent('a0')?.status === 'sleeping')
    await orch3.pruneBranch('a1', 'Pruned manually by user')
    expect(store3.getAgent('a1')?.status).toBe('pruned')

    const res3 = await p3
    expect(res3.outcome).toBe('accepted')
    expect(res3.winnerAgent?.id).toBe('a0')
    expect(harness3.getActiveHandleIds()).toEqual([])
  })

  it('stops hung running agents on watchdog time_budget_exceeded (auto_expand & mark_exhausted) and prevents concurrent sendTurn during turn_budget_exceeded auto_expand', async () => {
    // 1. Hung running a0 on saturated --max-concurrent 1 -> time_budget_exceeded -> auto_expand
    const root1 = makeTempDir('sprawl-hung-expand-')
    const det1 = await detectWorkspace(root1)
    const wm1 = createWorkspaceManager({ runId: 'run-hung-expand', detection: det1 })
    await wm1.init()
    const store1 = SprawlStore.open(join(wm1.directories.runDir, 'state.db'))
    openStores.push(store1)

    let a0StoppedRef: { stopped: boolean } | undefined
    let a0StoppedBeforeChildStarted = false
    let a0Starts = 0
    const spawnEvents1: Array<{ readonly parentId: string; readonly source: string }> = []
    const harness1 = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              a0Starts += 1
              if (a0Starts === 1) {
                // Hang indefinitely mid-turn (never emits turn_complete)
                a0StoppedRef = ctx.stoppedRef
                ctx.queue.push({ type: 'text', text: 'hung mid-turn' })
                return
              }
              // Woken after watchdog-expanded children finish -> finalize directly
              await ctx.mcp('propose_solution', {
                summary:
                  'Lead finalized after watchdog recovered hung a0. Note: remaining child tracks are not required.',
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              a0StoppedBeforeChildStarted = a0StoppedRef?.stopped === true
              await ctx.mcp('post_message', {
                channel: 'findings',
                body: 'Expanded child a1 recovered from hang',
              })
              await ctx.mcp('complete_branch', { summary: 'a1 done' })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId.endsWith('-synth')) {
          return {
            async onStart(ctx) {
              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.close()
            },
          }
        }
        return {
          async onStart(ctx) {
            await ctx.mcp('complete_branch', { summary: `${agentId} done` })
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
        }),
        prompt: 'Recover from hung agent',
        runId: 'run-hung-expand',
        watchdog: { intervalMs: 25, defaultIdleMs: 200 },
        onEvent: (ev) => {
          if (ev.type === 'children_spawned') {
            spawnEvents1.push({ parentId: ev.parentId, source: ev.source })
          }
        },
      }),
    )

    const res1 = await orch1.start()
    expect(res1.outcome).toBe('accepted')
    expect(res1.winnerAgent?.id).toBe('a0')
    expect(a0StoppedBeforeChildStarted).toBe(true)
    expect(a0StoppedRef?.stopped).toBe(true)
    // Exactly one children_spawned event for a0 with source: 'watchdog' (no duplicate 'agent' event)
    expect(spawnEvents1.filter((e) => e.parentId === 'a0')).toEqual([
      { parentId: 'a0', source: 'watchdog' },
    ])
    expect(harness1.getActiveHandleIds()).toEqual([])

    // 2. Hung running a0 when caps are exhausted (maxDepth: 0) -> mark_exhausted stops handle & finishes cleanly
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
        }),
        prompt: 'Exhaust hung branch',
        runId: 'run-hung-exhaust',
        watchdog: { intervalMs: 15, defaultIdleMs: 40 },
      }),
    )

    const res2 = await orch2.start()
    expect(['unsolved', 'caps_exhausted']).toContain(res2.outcome)
    expect(store2.getAgent('a0')?.status).toBe('completed')
    expect(harness2.getActiveHandleIds()).toEqual([])

    // 3. turn_budget_exceeded -> auto_expand must NOT call sendTurn concurrently while expansion is in flight
    const root3 = makeTempDir('sprawl-turn-expand-')
    const det3 = await detectWorkspace(root3)
    const wm3 = createWorkspaceManager({ runId: 'run-turn-expand', detection: det3 })
    await wm3.init()
    const store3 = SprawlStore.open(join(wm3.directories.runDir, 'state.db'))
    openStores.push(store3)

    let a0TurnCallsDuringExpand = 0
    let expandingA0 = false
    let a0Proposed3 = false
    const harness3 = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          let a0Starts3 = 0
          return {
            async onStart(ctx) {
              a0Starts3 += 1
              if (
                !a0Proposed3 &&
                ctx.options.initialPrompt.includes('Child won after turn-budget expand')
              ) {
                a0Proposed3 = true
                await ctx.mcp('propose_solution', {
                  summary:
                    'Lead synthesized child result after turn-budget expand. Note: remaining child tracks are not required.',
                })
                ctx.queue.push({ type: 'turn_complete' })
                return
              }
              if (a0Starts3 === 1) {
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
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, msg) {
              if (expandingA0) {
                a0TurnCallsDuringExpand += 1
              }
              if (!a0Proposed3 && msg.includes('Child won after turn-budget expand')) {
                a0Proposed3 = true
                await ctx.mcp('propose_solution', {
                  summary:
                    'Lead synthesized child result after turn-budget expand. Note: remaining child tracks are not required.',
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              await ctx.mcp('post_message', {
                channel: 'findings',
                body: 'Child won after turn-budget expand',
              })
              await ctx.mcp('complete_branch', { summary: 'a1 done' })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            await ctx.mcp('complete_branch', { summary: `${agentId} done` })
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
        }),
        prompt: 'Turn budget expansion race test',
        runId: 'run-turn-expand',
        watchdog: {
          intervalMs: 50,
          defaultTurnBudget: 1,
          leadFramingTurnBudget: 1,
          defaultIdleMs: 30_000,
        },
        synthesizeChildren: async () => {
          expandingA0 = true
          await new Promise((r) => setTimeout(r, 60))
          expandingA0 = false
          return [
            { hypothesis: 'Branch alpha via cache partitioning', angle: 'Sharded cache' },
            { hypothesis: 'Branch beta via streaming merge', angle: 'Streaming pipeline' },
          ]
        },
      }),
    )

    const res3 = await orch3.start()
    expect(res3.outcome).toBe('accepted')
    expect(res3.winnerAgent?.id).toBe('a0')
    expect(a0TurnCallsDuringExpand).toBe(0)
    expect(harness3.getActiveHandleIds()).toEqual([])
  })

  it('rejects manual expand on CAP_EXHAUSTED (maxDepth=0) and emits single source on manual expand', async () => {
    // 1. Expanding at maxDepth=0 throws CAP_EXHAUSTED
    const root1 = makeTempDir('sprawl-expand-cap-')
    const det1 = await detectWorkspace(root1)
    const wm1 = createWorkspaceManager({ runId: 'run-expand-cap', detection: det1 })
    await wm1.init()
    const store1 = SprawlStore.open(join(wm1.directories.runDir, 'state.db'))
    openStores.push(store1)

    let a0Started1 = false
    const harness1 = createScriptedDrivers({
      scripts: () => ({
        async onStart(ctx) {
          a0Started1 = true
          ctx.queue.push({ type: 'text', text: 'a0 working' })
        },
      }),
    })

    const orch1 = trackOrchestrator(
      createSwarmOrchestrator({
        store: store1,
        workspaceManager: wm1,
        drivers: harness1.drivers,
        config: makeConfig({ branchFactor: 2, maxDepth: 0, maxAgents: 2, maxConcurrent: 2 }),
        prompt: 'Cap exhaustion on manual expand',
        runId: 'run-expand-cap',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      }),
    )

    const p1 = orch1.start()
    await waitForCondition(() => a0Started1)
    await expect(orch1.expandAgent('a0', undefined, 'manual')).rejects.toMatchObject({
      name: 'OrchestratorError',
      code: 'CAP_EXHAUSTED',
    })
    await orch1.cancel('Cap checked')
    expect((await p1).outcome).toBe('cancelled')
    expect(harness1.getActiveHandleIds()).toEqual([])

    // 2. Manual expand emits exactly one children_spawned event with source: 'manual'
    const root2 = makeTempDir('sprawl-manual-expand-')
    const det2 = await detectWorkspace(root2)
    const wm2 = createWorkspaceManager({ runId: 'run-manual-expand', detection: det2 })
    await wm2.init()
    const store2 = SprawlStore.open(join(wm2.directories.runDir, 'state.db'))
    openStores.push(store2)

    const manualSpawnSources: string[] = []
    let a0Ready = false
    let a0Starts2 = 0
    const harness2 = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              a0Starts2 += 1
              if (a0Starts2 === 1) {
                a0Ready = true
                ctx.queue.push({ type: 'text', text: 'a0 running' })
                return
              }
              await ctx.mcp('propose_solution', {
                summary:
                  'Lead finalized after manual expand child reported. Note: remaining child tracks are not required.',
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              await ctx.mcp('post_message', {
                channel: 'findings',
                body: 'Manual expand child a1 found answer',
              })
              await ctx.mcp('complete_branch', { summary: 'a1 done' })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId.endsWith('-synth')) {
          return {
            async onStart(ctx) {
              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.close()
            },
          }
        }
        return {
          async onStart(ctx) {
            await ctx.mcp('complete_branch', { summary: `${agentId} done` })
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
    await waitForCondition(() => a0Ready)
    await orch2.expandAgent('a0', undefined, 'manual')
    const res2 = await p2
    expect(res2.outcome).toBe('accepted')
    expect(manualSpawnSources).toEqual(['manual'])
    expect(harness2.getActiveHandleIds()).toEqual([])
  })

  it('cleans up all git worktrees (a0 and spawned children) cleanly on cancel()', async () => {
    const repoRoot = initTempGitRepo()
    const det = await detectWorkspace(repoRoot)
    const wm = createWorkspaceManager({ runId: 'run-cancel-repo', detection: det })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    let childStartedCount = 0
    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              await ctx.mcp('spawn_children', {
                children: [
                  { hypothesis: 'Branch one exploration', angle: 'Angle one' },
                  { hypothesis: 'Branch two exploration', angle: 'Angle two' },
                ],
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        return {
          async onStart(ctx) {
            childStartedCount += 1
            ctx.queue.push({ type: 'text', text: 'working...' })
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
          maxDepth: 1,
          maxAgents: 4,
          maxConcurrent: 2,
        }),
        prompt: 'Cancel and clean up worktrees',
        runId: 'run-cancel-repo',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      }),
    )

    const runPromise = orch.start()
    await waitForCondition(() => childStartedCount >= 2)
    expect(existsSync(join(wm.directories.worktreesDir, 'a0'))).toBe(true)
    expect(existsSync(join(wm.directories.worktreesDir, 'a1'))).toBe(true)
    expect(existsSync(join(wm.directories.worktreesDir, 'a2'))).toBe(true)

    await orch.cancel('User pressed Ctrl-C')
    const cancelledResult = await runPromise
    expect(cancelledResult.outcome).toBe('cancelled')
    expect(cancelledResult.run.status).toBe('cancelled')
    expect(existsSync(join(wm.directories.worktreesDir, 'a0'))).toBe(false)
    expect(existsSync(join(wm.directories.worktreesDir, 'a1'))).toBe(false)
    expect(existsSync(join(wm.directories.worktreesDir, 'a2'))).toBe(false)
    const worktreeList = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
    expect(worktreeList).not.toContain('run-cancel-repo')
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('wakes sleeping parent via sleeping->queued->running on child crash, ignores #dead-ends wakes, deduplicates MCP events, rejects terminal resume, and handles legacy paused_human resume', async () => {
    // 1. Child failure wakes parent a0 through sleeping -> queued -> running + dedupes MCP events
    const root = makeTempDir('sprawl-child-fail-')
    const det = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'run-child-fail', detection: det })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    let parentSawChildFailure = false
    let a2TurnCount = 0
    const a0Transitions: string[] = []
    const mcpMessageEventIds: number[] = []

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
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
              if (msg.includes('a1') && msg.includes('failed')) {
                parentSawChildFailure = true
                // Allow a watchdog reconciliation tick to run and verify MCP message isn't double-emitted
                await ctx.mcp('post_message', {
                  channel: 'dead-ends',
                  body: 'FFI child crashed; avoid native path',
                })
                await new Promise((r) => setTimeout(r, 40))
                writeFileSync(join(ctx.options.workspacePath, 'recovered.ok'), 'ok\n', 'utf8')
                await ctx.mcp('propose_solution', {
                  summary:
                    'Parent recovered after child crash. Note: track a2 is still active and not required.',
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId === 'a1') {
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
        }),
        prompt: 'Recover parent from child crash',
        runId: 'run-child-fail',
        watchdog: { intervalMs: 15, defaultIdleMs: 30_000 },
        onEvent: (ev) => {
          if (ev.type === 'agent_status_changed' && ev.agent.id === 'a0') {
            a0Transitions.push(`${ev.previousStatus}->${ev.agent.status}`)
          }
          if (ev.type === 'message_posted' && ev.channelKind === 'dead_ends') {
            mcpMessageEventIds.push(ev.message.id)
          }
        },
      }),
    )

    const result = await orch.start()
    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(parentSawChildFailure).toBe(true)
    expect(store.getAgent('a1')?.status).toBe('failed')
    // Parent wake followed sleeping -> queued -> running state machine contract
    expect(a0Transitions).toContain('sleeping->queued')
    expect(a0Transitions).toContain('queued->running')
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

    // 3. Resuming a legacy paused_human run cancels orphaned critic & accepts pending proposal directly
    const root2 = makeTempDir('sprawl-legacy-paused-resume-')
    const det2 = await detectWorkspace(root2)
    const wm2 = createWorkspaceManager({ runId: 'run-legacy-paused-resume', detection: det2 })
    await wm2.init()
    const store2 = SprawlStore.open(join(wm2.directories.runDir, 'state.db'))
    openStores.push(store2)

    const { run: hrRun, channels } = store2.createRun({
      id: 'run-legacy-paused-resume',
      prompt: 'Resume legacy paused_human run',
      mode: 'non-repo',
      rootPath: root2,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    const wsA0 = await wm2.createRootWorkspace('a0')
    writeFileSync(join(wsA0.path, 'brief.md'), '# Approved\n', 'utf8')
    store2.createAgent({
      id: 'a0',
      runId: hrRun.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsA0.path,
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
      workspacePath: wsA0.path,
    })
    const prop = store2.createProposal({
      runId: hrRun.id,
      agentId: 'a0',
      summary: 'Already pending brief',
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

    const orchLegacyResume = trackOrchestrator(
      createSwarmOrchestrator({
        store: store2,
        workspaceManager: wm2,
        drivers: harness2.drivers,
        config: makeConfig({ headless: true }),
        runId: hrRun.id,
        resume: true,
      }),
    )

    const resumedLegacyResult = await orchLegacyResume.start()
    expect(resumedLegacyResult.outcome).toBe('accepted')
    expect(resumedLegacyResult.winnerProposal?.id).toBe(prop.id)
    expect(store2.getAgent(orphanCritic.id)?.status).toBe('cancelled')
    expect(harness2.getActiveHandleIds()).toEqual([])
  })

  it('resolves queued winning proposers cleanly on crash resume without InvalidAgentTransitionError', async () => {
    const root = makeTempDir('sprawl-queued-win-resume-')
    const det = await detectWorkspace(root)
    const runId = 'run-queued-win-resume'
    const wm = createWorkspaceManager({ runId, detection: det })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: runId,
      prompt: 'Resume with orphaned running proposer',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    const wsA0 = await wm.createRootWorkspace('a0')
    writeFileSync(join(wsA0.path, 'solution.md'), '# Winner\n', 'utf8')
    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Winning branch',
      angle: 'Direct proof',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'running', // Orphaned running -> resetOrphanedRunningAgents turns this into `queued`
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const prop = store.createProposal({
      runId: run.id,
      agentId: 'a0',
      summary: 'Pending proposal from orphaned running agent',
      artifacts: ['solution.md'],
    })
    store.recordProposalHumanDecision(prop.id, 'pending')
    store.updateRunStatus(run.id, 'paused_human')

    const harness = createScriptedDrivers({
      scripts: () => ({
        async onStart(ctx) {
          ctx.queue.push({ type: 'turn_complete' })
        },
      }),
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: harness.drivers,
        config: makeConfig(),
        runId: run.id,
        resume: true,
      }),
    )

    const resumedResult = await orch.start()
    expect(resumedResult.outcome).toBe('accepted')
    expect(resumedResult.winnerProposal?.id).toBe(prop.id)
    expect(store.getAgent('a0')?.status).toBe('completed')
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('stops hung child on time_budget_exceeded under --max-concurrent 1 so parent wakes without semaphore deadlock', async () => {
    // --max-concurrent 1: parent a0 spawns children; child a1 hangs without turn_complete/exit.
    // Watchdog sweep fires time_budget_exceeded -> wake_parent -> stops a1, transitions running -> sleeping,
    // releases the sole semaphore slot, wakes parent a0, and parent prunes & solves without deadlocking.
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
        if (agentId === 'a0') {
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
              if (message.includes('a1') && message.includes('time_budget_exceeded')) {
                parentSawStallAlert = true
                childWasSleepingWhenParentWoke = store1.getAgent('a1')?.status === 'sleeping'
                await ctx.mcp('prune_branch', {
                  child_agent_id: 'a1',
                  reason: 'Child hung past watchdog idle budget',
                })
                writeFileSync(join(ctx.options.workspacePath, 'unblocked.ok'), 'ok\n', 'utf8')
                await ctx.mcp('propose_solution', {
                  summary:
                    'Parent woke without deadlock and solved after hung child. Note: track a2 is still pending and not required.',
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId === 'a1') {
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
          branchFactor: 2,
          maxDepth: 2,
          maxAgents: 6,
          maxConcurrent: 1,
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
    expect(deadlockFreeResult.outcome).toBe('accepted')
    expect(deadlockFreeResult.winnerAgent?.id).toBe('a0')
    expect(store1.getAgent('a1')?.status).toBe('pruned')
    expect(harness1.getPeakConcurrency()).toBe(1)
    expect(harness1.getActiveHandleIds()).toEqual([])
  })

  it('preserves --max-concurrent 1 on warm sendTurn() failure and finalizes pre-committed winners on resume', async () => {
    // 1. Dead warm-session sendTurn() recovery under --max-concurrent 1 preserves slot enforcement
    const root2 = makeTempDir('sprawl-warm-fail-mc1-')
    const det2 = await detectWorkspace(root2)
    const wm2 = createWorkspaceManager({ runId: 'run-warm-fail-mc1', detection: det2 })
    await wm2.init()
    const store2 = SprawlStore.open(join(wm2.directories.runDir, 'state.db'))
    openStores.push(store2)

    let activeSessions = 0
    let peakSessions = 0
    let a0StartCount = 0
    let sawConcurrentSession = false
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

        if (options.agentId === 'a0') {
          a0StartCount += 1
          const attempt = a0StartCount
          if (attempt === 1) {
            void (async () => {
              try {
                await mcp('spawn_children', {
                  children: [
                    { hypothesis: 'Track 1 wake trigger', angle: 'Angle 1' },
                    { hypothesis: 'Track 2 queued waiter', angle: 'Angle 2' },
                  ],
                })
                endTurn()
                queue.push({ type: 'turn_complete' })
              } catch {
                endTurn()
              }
            })()
            return {
              pid: undefined,
              sessionId: 'sess-a0-warm',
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
              await mcp('propose_solution', {
                summary:
                  'Solved after dead warm restart. Note: remaining child tracks are still pending and not required.',
              })
              endTurn()
              queue.push({ type: 'turn_complete' })
            } catch {
              endTurn()
            }
          })()
        } else if (options.agentId === 'a1') {
          // a1 runs once a0 sleeps, posts #findings to queue a high-priority wake for a0 while a2 is still queued
          void (async () => {
            try {
              await mcp('post_message', {
                channel: 'findings',
                body: 'Novel insight that wakes a0 warm session',
              })
              if (activeSessions > 1) {
                sawConcurrentSession = true
              }
              endTurn()
              queue.push({ type: 'turn_complete' })
            } catch {
              endTurn()
            }
          })()
        } else {
          // a2 stays queued behind a0's high-priority wake; if a0's dead warm session leaked the slot,
          // a2 would immediately start concurrently with a0's restarted session and push peakSessions > 1!
          void (async () => {
            try {
              await new Promise((r) => setTimeout(r, 40))
              if (activeSessions > 1) {
                sawConcurrentSession = true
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
          branchFactor: 2,
          maxDepth: 1,
          maxAgents: 6,
          maxConcurrent: 1,
        }),
        prompt: 'Warm sendTurn failure slot enforcement under max-concurrent 1',
        runId: 'run-warm-fail-mc1',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      }),
    )

    const res2 = await orch2.start()
    expect(res2.outcome).toBe('accepted')
    expect(res2.winnerAgent?.id).toBe('a0')
    expect(a0StartCount).toBe(2)
    expect(sawConcurrentSession).toBe(false)
    expect(peakSessions).toBe(1)
    expect([...liveIds2]).toEqual([])

    // 2. sprawl resume finalizes an already-committed winner_proposal_id immediately
    const root3 = makeTempDir('sprawl-resume-prewon-')
    const exportDir3 = join(root3, 'prewon-export')
    const det3 = await detectWorkspace(root3)
    const wm3 = createWorkspaceManager({ runId: 'run-resume-prewon', detection: det3 })
    await wm3.init()
    const store3 = SprawlStore.open(join(wm3.directories.runDir, 'state.db'))
    openStores.push(store3)

    const { run: preRun, channels: preChannels } = store3.createRun({
      id: 'run-resume-prewon',
      prompt: 'Crash right after committing winner_proposal_id',
      mode: 'non-repo',
      rootPath: root3,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    const wsPre0 = await wm3.createRootWorkspace('a0')
    const wsPre1 = await wm3.createChildWorkspace('a0', 'a1')
    writeFileSync(join(wsPre0.path, 'answer.txt'), 'verified-before-crash\n', 'utf8')
    store3.createAgent({
      id: 'a0',
      runId: preRun.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsPre0.path,
      scopedChannelId: preChannels.rootScoped.id,
    })
    store3.createAgent({
      id: 'a1',
      runId: preRun.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Child 1',
      angle: 'A1',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'running',
      workspacePath: wsPre1.path,
      scopedChannelId: preChannels.rootScoped.id,
    })
    const preProp = store3.createProposal({
      runId: preRun.id,
      agentId: 'a0',
      summary: 'Already committed before crash',
      artifacts: ['answer.txt'],
    })
    store3.recordProposalHumanDecision(preProp.id, 'accepted')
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
        config: makeConfig(),
        runId: preRun.id,
        resume: true,
        outputDir: exportDir3,
      }),
    )

    const res3 = await orch3.start()
    expect(res3.outcome).toBe('accepted')
    expect(res3.run.status).toBe('completed')
    expect(res3.winnerProposal?.id).toBe(preProp.id)
    expect(res3.winnerAgent?.id).toBe('a0')
    expect(store3.getAgent('a0')?.status).toBe('completed')
    expect(store3.getAgent('a1')?.status).toBe('cancelled')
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

    let a0StartCount = 0
    let a0Queue1: AsyncEventQueue<AgentTurnEvent> | undefined
    let a0Queue2: AsyncEventQueue<AgentTurnEvent> | undefined
    const a0Session2SendTurns: string[] = []
    let a0Session2ActiveTurn = false
    let midTurnSendTurnObserved = false

    let a0Started1!: () => void
    const a0Started1Promise = new Promise<void>((r) => {
      a0Started1 = r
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
    let a0Session2Delivered!: () => void
    const a0Session2DeliveredPromise = new Promise<void>((r) => {
      a0Session2Delivered = r
    })

    const makeDriver = (kind: HarnessKind): CliDriver => ({
      kind,
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        if (opts.agentId !== 'a0') {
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

        a0StartCount += 1
        if (a0StartCount === 1) {
          a0Queue1 = q
          a0Started1()
          return {
            pid: undefined,
            sessionId: 'sess-a0-race',
            async sendTurn() {},
            events: () => q,
            async stop() {
              q.close()
              stop1Entered()
              await stop1Gate
            },
          }
        }

        a0Queue2 = q
        start2Entered()
        await start2Gate
        a0Session2ActiveTurn = true
        return {
          pid: undefined,
          sessionId: opts.resumeSessionId ?? 'sess-a0-race',
          async sendTurn(message: string) {
            if (a0Session2ActiveTurn) {
              midTurnSendTurnObserved = true
            }
            a0Session2SendTurns.push(message)
            a0Session2Delivered()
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
        config: makeConfig({ branchFactor: 2, maxDepth: 0, maxConcurrent: 2 }),
        prompt: 'End-to-end clean-exit restart race protection',
        runId: 'orch-clean-race',
        watchdog: { intervalMs: 60_000 },
      }),
    )

    const runPromise = orch.start()
    await a0Started1Promise

    // Post unread finding so a0 immediately reschedules a fresh session on clean exit
    const findingsCh = store.getChannelByName('orch-clean-race', '#findings')!
    store.postChannelMessage({
      runId: 'orch-clean-race',
      channelId: findingsCh.id,
      senderAgentId: null,
      senderLabel: 'peer',
      body: 'Unread finding before clean exit',
    })
    a0Queue1?.push({ type: 'exit', exitCode: 0 })
    a0Queue1?.close()

    await Promise.all([stop1EnteredPromise, start2EnteredPromise])

    // Release session 1 stop() while session 2 is still awaiting driver.start(), and give
    // session 1's .finally time to complete before session 2 finishes starting.
    releaseStop1()
    await new Promise((r) => setTimeout(r, 25))

    // Finish starting session 2, then steer a0 mid-turn via orchestrator.steer()
    releaseStart2()
    await new Promise((r) => setTimeout(r, 25))

    await orch.steer({ scope: 'agent', agentId: 'a0' }, 'Mid-turn steering directive')
    await new Promise((r) => setTimeout(r, 25))

    // Must NOT have invoked sendTurn mid-turn!
    expect(midTurnSendTurnObserved).toBe(false)
    expect(a0Session2SendTurns).toEqual([])

    // Completing session 2's turn delivers the queued steering at the turn boundary
    a0Session2ActiveTurn = false
    a0Queue2?.push({ type: 'turn_complete' })
    await a0Session2DeliveredPromise

    expect(midTurnSendTurnObserved).toBe(false)
    expect(a0Session2SendTurns).toHaveLength(1)
    expect(a0Session2SendTurns[0]).toContain('Mid-turn steering directive')

    await orch.cancel('Race verified')
    const result = await runPromise
    expect(result.outcome).toBe('cancelled')
  })

  it('closes expandAgent() races against in-flight driver.start() and freshly granted queued slots while preserving --max-concurrent 1', async () => {
    // Race 1: expandAgent('a0') racing in-flight driver.start('a0')
    const root = makeTempDir('sprawl-orch-expand-race-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-expand-race', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    let a0StartEntered!: () => void
    const a0StartEnteredPromise = new Promise<void>((r) => {
      a0StartEntered = r
    })
    let releaseA0Start!: () => void
    const a0StartGate = new Promise<void>((r) => {
      releaseA0Start = r
    })

    let activeDrivers = 0
    let maxObservedConcurrency = 0
    let a0StopCount = 0
    let a0ChildStarted = 0
    let a0ChildrenStartedResolve!: () => void
    const a0ChildrenStartedPromise = new Promise<void>((r) => {
      a0ChildrenStartedResolve = r
    })

    const makeDriver = (kind: HarnessKind): CliDriver => ({
      kind,
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        if (opts.agentId === 'a0') {
          a0StartEntered()
          await a0StartGate
          const q = new AsyncEventQueue<AgentTurnEvent>()
          return {
            pid: undefined,
            sessionId: 'sess-a0-aborted',
            async sendTurn() {},
            events: () => q,
            async stop() {
              a0StopCount += 1
              q.close()
            },
          }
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
          if (opts.agentId === 'a1' || opts.agentId === 'a2') {
            a0ChildStarted += 1
            if (a0ChildStarted >= 2) {
              a0ChildrenStartedResolve()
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

    const runPromise = orch.start()
    await a0StartEnteredPromise

    // Race 1: expand a0 WHILE a0 is awaiting driver.start()
    const expandA0Promise = orch.expandAgent('a0')
    releaseA0Start()

    const expandedA0 = await expandA0Promise
    expect(expandedA0.children).toHaveLength(2)
    expect(a0StopCount).toBeGreaterThanOrEqual(1)
    expect(store.getAgent('a0')?.status).toBe('sleeping')

    await a0ChildrenStartedPromise
    expect(maxObservedConcurrency).toBe(1)

    await orch.cancel('Expand driver.start race verified')
    const result = await runPromise
    expect(result.outcome).toBe('cancelled')

    // Race 2: a0 spawns a1 & a2 under maxConcurrent=1 -> when a1 transitions to 'sleeping',
    // release('a1') has JUST granted the sole slot to queued 'a2' before enqueueAgentSlot('a2')
    // resumes; triggering expandAgent('a2') synchronously prevents a2 from starting and runs a2.1/a2.2!
    const root2 = makeTempDir('sprawl-orch-expand-queued-race-')
    const detection2 = await detectWorkspace(root2)
    const wm2 = createWorkspaceManager({ runId: 'orch-expand-queued-race', detection: detection2 })
    await wm2.init()
    const store2 = SprawlStore.open(join(wm2.directories.runDir, 'state.db'))
    openStores.push(store2)

    let activeDrivers2 = 0
    let maxConcurrency2 = 0
    let a2StartCount = 0
    let a2ChildStarted = 0
    let a2ChildrenStartedResolve!: () => void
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
        if (opts.agentId === 'a0') {
          void callMcpTool(opts.mcpEndpointUrl, 'spawn_children', {
            children: [
              { hypothesis: 'First root child track alpha', angle: 'Alpha method' },
              { hypothesis: 'Second root child track beta', angle: 'Beta method' },
            ],
          }).then(() => {
            releaseActive()
            q.push({ type: 'turn_complete' })
          })
        } else {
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
        }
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

    let triggeredQueuedA2Expand = false
    let expandA2Promise: Promise<unknown> | undefined
    let a2StatusAtExpand: string | undefined
    orch2.onEvent((ev) => {
      if (
        !triggeredQueuedA2Expand &&
        ev.type === 'agent_status_changed' &&
        ev.agent.id === 'a1' &&
        ev.agent.status === 'sleeping'
      ) {
        triggeredQueuedA2Expand = true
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
        if (opts.agentId === 'a0') {
          // Clean exit on turn 1 with leadFramingTurnBudget=1 triggers watchdog auto_expand
          setTimeout(() => {
            q.push({ type: 'turn_complete' })
            q.push({ type: 'exit', exitCode: 0 })
            q.close()
          }, 10)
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
        watchdog: {
          intervalMs: 60_000,
          leadFramingTurnBudget: 1,
          synthesizerTimeoutMs: 30_000,
        },
      }),
    )

    const runPromise = orch.start()
    await synthStartedPromise

    await orch.pause('Paused during watchdog synthesis')
    const pausedResult = await runPromise

    expect(pausedResult.outcome).toBe('paused')
    expect(synthStopped).toBe(true)
    // Critical invariants: zero fallback children spawned AND paused parent is NOT marked completed!
    expect(store.getAgentChildren('a0')).toEqual([])
    expect(store.getAgent('a0')?.status).toBe('sleeping')
    expect(store.getRun('orch-pause-expand')?.status).toBe('running')

    // Resuming the paused run can cleanly recover a0 -> auto-expand a1, a2 -> a0 finalizes!
    let a0ResumedProposed = false
    const resumeDriver = (kind: HarnessKind): CliDriver => ({
      kind,
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        if (opts.agentId === 'a0') {
          void (async () => {
            try {
              if (!a0ResumedProposed && store.getAgentChildren('a0').length > 0) {
                a0ResumedProposed = true
                await callMcpTool(opts.mcpEndpointUrl, 'propose_solution', {
                  summary:
                    'Lead finalized on resumed expansion. Note: remaining child tracks are not required.',
                  artifacts: [],
                })
              }
              q.push({ type: 'turn_complete' })
            } catch {
              // Expected when MCP server closes during run teardown.
            }
          })()
        } else if (opts.agentId === 'a1' || opts.agentId === 'a2') {
          void (async () => {
            try {
              await callMcpTool(opts.mcpEndpointUrl, 'post_message', {
                channel: 'findings',
                body: `Solved on resumed expansion by ${opts.agentId}`,
              })
              await callMcpTool(opts.mcpEndpointUrl, 'complete_branch', {
                summary: `${opts.agentId} done`,
              })
              q.push({ type: 'turn_complete' })
            } catch {
              // Expected when MCP server closes during run teardown.
            }
          })()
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
        }),
        runId: 'orch-pause-expand',
        resume: true,
        watchdog: { intervalMs: 60_000, leadFramingTurnBudget: 1 },
      }),
    )

    const resumedResult = await resumedOrch.start()
    expect(resumedResult.outcome).toBe('accepted')
    expect(resumedResult.winnerAgent?.id).toBe('a0')
    expect(store.getAgentChildren('a0')).toHaveLength(2)
  })

  it('re-arms watchdog stall detection on a child after parent steers it via its children scoped channel', async () => {
    const root = makeTempDir('sprawl-orch-parent-steer-stall-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-parent-steer-stall', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const a1Stalls: string[] = []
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
        if (opts.agentId === 'a0') {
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
            sessionId: 'sess-a0-parent',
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
        if (opts.agentId === 'a1') {
          // Turn 1 completes without progress -> hits depth-1 turn budget (1) -> wake_parent (stall #1)
          setTimeout(() => {
            q.push({ type: 'turn_complete' })
          }, 10)
          return {
            pid: undefined,
            sessionId: 'sess-a1',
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
      if (ev.type === 'watchdog_stall_detected' && ev.agentId === 'a1') {
        a1Stalls.push(`${ev.reason}:${ev.action}`)
        if (a1Stalls.length >= 2) {
          secondStallObserved()
        }
      }
    })

    const runPromise = orch.start()
    await secondStallPromise

    expect(parentSteered).toBe(true)
    expect(a1Stalls).toEqual([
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
          if (agentId === 'a0') {
            await ctx.mcp('spawn_children', {
              children: [
                { hypothesis: 'Branch 1 holding slot', angle: 'Slot holder' },
                { hypothesis: 'Branch 2 queued worker', angle: 'Drained on guardrail bump' },
              ],
            })
            ctx.queue.push({ type: 'turn_complete', sessionId: 'sess-a0' })
            return
          }
          if (agentId === 'a1') {
            a1Started()
            await a1Hold
            await ctx.mcp('complete_branch', { summary: 'a1 done' })
            ctx.queue.push({ type: 'turn_complete', sessionId: 'sess-a1' })
            return
          }
          if (agentId === 'a2') {
            a2Started()
            await ctx.mcp('post_message', {
              channel: 'findings',
              body: 'Solved after guardrail bump',
            })
            await ctx.mcp('complete_branch', { summary: 'a2 done' })
            ctx.queue.push({ type: 'turn_complete', sessionId: 'sess-a2' })
            return
          }
          ctx.queue.push({ type: 'turn_complete', sessionId: `sess-${agentId}` })
        },
        onTurn: async (ctx, msg) => {
          if (agentId === 'a0' && msg.includes('All child branches')) {
            await ctx.mcp('propose_solution', { summary: 'Lead finalized after guardrail bump' })
          }
          ctx.queue.push({ type: 'turn_complete', sessionId: `sess-${agentId}` })
        },
      }),
    })

    const orch = trackOrchestrator(
      createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers: scripted.drivers,
        config: makeConfig({
          branchFactor: 2,
          maxDepth: 2,
          maxAgents: 3,
          maxConcurrent: 1,
          maxTimeMs: 60_000,
          maxCost: 10,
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

    // Dynamically raise maxConcurrent (1 -> 2) & maxAgents (3 -> 6) and clear maxTimeMs/maxCost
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
    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')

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

  it('fast-fails a WAF-blocked provider without waiting for 180s idle timeout, sanitizes HTML error output, and deprioritizes it on subsequent child spawns', async () => {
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

    let a1FailedResolve!: () => void
    const a1FailedPromise = new Promise<void>((resolve) => {
      a1FailedResolve = resolve
    })
    let spawnedCohort2 = false

    const agyDriver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(opts): Promise<AgentSessionHandle> {
        const q = new AsyncEventQueue<AgentTurnEvent>()
        if (opts.agentId === 'a0') {
          void (async () => {
            // Cohort 1: a1 gets pi (parent is agy -> diversity assigns pi) and fast-fails with WAF HTML
            await callMcpTool(opts.mcpEndpointUrl, 'spawn_children', {
              children: [
                {
                  hypothesis: 'Initial regional semiconductor customs audit',
                  angle: 'Customs shipment ledger',
                },
              ],
            })
            q.push({ type: 'usage', tokensIn: 120, tokensOut: 80, costUsd: 0.01 })
            q.push({ type: 'turn_complete' })
          })()
        } else if (opts.agentId === 'a2' || opts.agentId === 'a3') {
          void (async () => {
            await callMcpTool(opts.mcpEndpointUrl, 'post_message', {
              channel: 'findings',
              body: `Verified fab-utilization forecast from ${opts.agentId}.`,
            })
            await callMcpTool(opts.mcpEndpointUrl, 'complete_branch', {
              summary: `${opts.agentId} done`,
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
          async sendTurn(message: string) {
            if (opts.agentId === 'a0') {
              if (!spawnedCohort2) {
                await a1FailedPromise
                spawnedCohort2 = true
                // Cohort 2 spawns after pi was marked unhealthy -> both a2 & a3 must pick healthy agy-high!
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
              } else if (message.includes('All child branches')) {
                await callMcpTool(opts.mcpEndpointUrl, 'propose_solution', {
                  summary: 'Comprehensive 2027 semiconductor market forecast backed by fab data.',
                })
              }
            }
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
        ev.agent.id === 'a1' &&
        ev.agent.status === 'failed'
      ) {
        a1FailedResolve()
      }
    })

    const result = await orch.start()

    // 1. a1 (pi) fast-failed promptly with sanitized error (no raw HTML/SVG/CSS)
    expect(store.getAgent('a1')?.status).toBe('failed')
    expect(observedErrorOutputs.length).toBeGreaterThanOrEqual(1)
    expect(observedErrorOutputs[0]).toContain('Unable to load site')
    expect(observedErrorOutputs[0]).not.toContain('<style>')
    expect(observedErrorOutputs[0]).not.toContain('<svg>')

    // 2. Subsequent child spawns (a2, a3) deprioritized unhealthy pi-default and chose healthy agy-high!
    const cohort2 = [store.getAgent('a2'), store.getAgent('a3')]
    expect(
      cohort2.every((c) => c !== null && c.profileName === 'agy-high' && c.harness === 'agy'),
    ).toBe(true)

    // 3. Lead a0 synthesized and directly landed in accepted outcome
    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
  })

  it('does not falsely stall an actively streaming/tool-calling worker past idle budget', async () => {
    const root = makeTempDir('sprawl-active-no-false-stall-')
    const det = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-active-no-stall', detection: det })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const stallEvents: Array<{ readonly agentId: string; readonly reason: string }> = []
    const spawnEvents: Array<{ readonly parentId: string; readonly source: string }> = []

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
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
        },
      }),
    )

    const result = await orch.start()

    // Zero false-positive stalls and zero unwanted auto-expansions across active turn!
    expect(stallEvents).toEqual([])
    expect(spawnEvents).toEqual([])
    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('runs default a0 lead-first lifecycle: dynamic fan-out (2 of maxBranch=4), peer-to-peer #root & #findings, wake to prune failing root branch, and synthesize winning proposal', async () => {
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
          maxDepth: 2,
          maxAgents: 8,
          maxConcurrent: 4,
          headless: true,
        }),
        prompt: 'Eliminate lock contention on shared cache index',
        runId: 'orch-a0-lifecycle',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      }),
    )

    const result = await orch.start()

    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(observedPrompts.get('a0')?.sys).toContain(
      'Role: Root Lead Orchestrator, Verifier & Final Judge',
    )
    expect(observedPrompts.get('a0')?.initial).toContain('You own ALL verification and judging')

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
              if (ctx.options.initialPrompt.includes('Solved by watchdog-expanded child a1')) {
                await ctx.mcp('propose_solution', {
                  summary:
                    'Lead synthesized watchdog-expanded child a1 deliverable. Note: remaining child tracks are not required.',
                })
                ctx.queue.push({ type: 'turn_complete' })
                return
              }
              // Turn 1: neither spawns nor proposes
              ctx.queue.push({ type: 'text', text: 'Still reading workspace...' })
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, message) {
              a0Turns += 1
              if (message.includes('Framing guardrail reminder')) {
                sawFramingNudge = true
                // Turn 2 (after framing nudge): still neither spawns nor proposes -> hits framing budget 2
                ctx.queue.push({ type: 'text', text: 'Still hesitating...' })
                ctx.queue.push({ type: 'turn_complete' })
                return
              }
              if (message.includes('Solved by watchdog-expanded child a1')) {
                await ctx.mcp('propose_solution', {
                  summary:
                    'Lead synthesized watchdog-expanded child a1 deliverable. Note: remaining child tracks are not required.',
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              // Child propose_solution routes to #findings and wakes a0!
              await ctx.mcp('propose_solution', {
                summary: 'Solved by watchdog-expanded child a1',
              })
              await ctx.mcp('complete_branch', { summary: 'a1 done' })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }
        if (agentId.endsWith('-synth')) {
          return {
            async onStart(ctx) {
              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.close()
            },
          }
        }
        return {
          async onStart(ctx) {
            await ctx.mcp('complete_branch', { summary: `${agentId} done` })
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
          maxDepth: 2,
          // Total maxAgents=3 -> after a0 (1 agent), remainingBudget=2 < maxBranch=4!
          maxAgents: 3,
          maxConcurrent: 3,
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

    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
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

  it('always bootstraps solo root lead a0 when maxDepth=0 or maxAgents=1 and lets a0 solve directly without spawning', async () => {
    for (const caps of [
      { runId: 'orch-solo-depth0', maxDepth: 0, maxAgents: 4 },
      { runId: 'orch-solo-agents1', maxDepth: 2, maxAgents: 1 },
    ]) {
      const rootDir = makeTempDir(`sprawl-${caps.runId}-`)
      const store = SprawlStore.open(':memory:')
      openStores.push(store)

      const detection = await detectWorkspace(rootDir)
      const wm = createWorkspaceManager({
        runId: caps.runId,
        detection,
        runDir: join(rootDir, '.sprawl', 'runs', caps.runId),
      })

      let observedSys = ''
      const harness = createScriptedDrivers({
        scripts: (agentId, opts) => ({
          async onStart(ctx) {
            if (agentId === 'a0') {
              observedSys = opts.systemPrompt
              await ctx.mcp('propose_solution', {
                summary: `Solved directly by solo a0 (${caps.runId})`,
              })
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
            maxDepth: caps.maxDepth,
            maxAgents: caps.maxAgents,
            maxConcurrent: 2,
            headless: true,
          }),
          prompt: `Solo lead execution (${caps.runId})`,
          runId: caps.runId,
        }),
      )

      const result = await orch.start()

      expect(result.outcome).toBe('accepted')
      expect(result.winnerAgent?.id).toBe('a0')
      expect(observedSys).toContain('Direct Lead Execution')
      const workers = store.listAgents(result.run.id, { role: 'worker' })
      expect(workers.map((w) => w.id)).toEqual(['a0'])
      expect(workers[0]?.depth).toBe(0)
      expect(workers[0]?.parentId).toBeNull()
      expect(harness.getActiveHandleIds()).toEqual([])
    }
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
              if (a0Launches >= 3 && store.getAgentChildren('a0').length > 0) {
                await ctx.mcp('propose_solution', {
                  summary:
                    'Lead synthesized watchdog-expanded children after 2-turn clean-exit framing. Note: remaining child tracks are not required.',
                })
                ctx.queue.push({ type: 'turn_complete' })
                ctx.queue.push({ type: 'exit', exitCode: 0 })
                ctx.queue.close()
                return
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
              await ctx.mcp('post_message', {
                channel: 'findings',
                body: 'Solved by watchdog-expanded child a1 after 2-turn clean-exit framing',
              })
              await ctx.mcp('complete_branch', { summary: 'a1 done' })
              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.push({ type: 'exit', exitCode: 0 })
              ctx.queue.close()
            },
          }
        }
        if (agentId.endsWith('-synth')) {
          return {
            async onStart(ctx) {
              ctx.queue.push({ type: 'turn_complete' })
              ctx.queue.close()
            },
          }
        }
        return {
          async onStart(ctx) {
            await ctx.mcp('complete_branch', { summary: `${agentId} done` })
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
          maxDepth: 2,
          maxAgents: 5,
          maxConcurrent: 3,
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

    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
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

  it('routes child propose_solution to #findings and wakes a0 for direct-to-Result lead synthesis', async () => {
    const rootDir = makeTempDir('sprawl-orch-lead-gate-')
    const store = SprawlStore.open(':memory:')
    openStores.push(store)

    const detection = await detectWorkspace(rootDir)
    const wm = createWorkspaceManager({
      runId: 'orch-lead-gate',
      detection,
      runDir: join(rootDir, '.sprawl', 'runs', 'orch-lead-gate'),
    })

    const evaluatedAgentIds: string[] = []
    let a0Spawned = false
    let a0Synthesized = false
    let a1Proposed = false
    let a2Posted = false

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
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
                // Child mistakenly calls propose_solution -> must route to #findings + wake a0 instead of ending run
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
      if (event.type === 'proposal_evaluated') {
        evaluatedAgentIds.push(event.proposal.agentId)
      }
    })

    const result = await orch.start()

    expect(a0Spawned).toBe(true)
    expect(a1Proposed).toBe(true)
    expect(a2Posted).toBe(true)
    expect(a0Synthesized).toBe(true)
    expect(evaluatedAgentIds).toEqual(['a0'])
    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(result.winnerProposal?.summary).toContain('Final Lead Synthesis')
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('reproduces the 5-child lead-first fidgetry lifecycle with zero false watchdog stalls across >180s synthesis and complete_branch (MCP + sprawl-ctl)', async () => {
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
    let a4WorkspacePath = ''
    let a5WorkspacePath = ''
    let a3WorkspacePath = ''
    let a3ArtifactReadableDuringSynthesis = false
    let a4ArtifactReadableDuringSynthesis = false
    let a5ArtifactReadableDuringSynthesis = false

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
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
              await ctx.mcp('propose_solution', {
                summary: 'Final synthesis integrating all five verified specialist tracks',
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
        // - a1, a2: post #findings and settle to sleeping (stay exempt while a0 synthesizes)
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
    let a0Starts = 0

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              a0Starts += 1
              if (a0Starts === 1) {
                writeFileSync(
                  join(ctx.options.workspacePath, 'parent-note.txt'),
                  'from-a0\n',
                  'utf8',
                )
                // Mirror out-of-process `sprawl-ctl spawn-children`: commits queued children &
                // `children_spawned` directly to SQLite without creating worktrees on disk yet.
                const ctlService = new SprawlToolService({
                  store,
                  childIdFactory: (parent, index) => allocateChildAgentId(store, parent, index),
                })
                await ctlService.spawnChildren(
                  { runId: 'orch-reconcile-race', agentId: 'a0' },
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
                return
              }
              await ctx.mcp('propose_solution', {
                summary:
                  'Lead solution after worktree creation completed. Note: remaining child tracks are not required.',
              })
              ctx.queue.push({ type: 'turn_complete' })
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
            await ctx.mcp('post_message', {
              channel: 'findings',
              body: `Child ${agentId} verified worktree snapshot`,
            })
            await ctx.mcp('complete_branch', { summary: `${agentId} done` })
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
          maxAgents: 4,
          maxConcurrent: 2,
          headless: true,
        }),
        prompt: 'Verify out-of-process child worktree reconciliation ordering',
        runId: 'orch-reconcile-race',
        watchdog: { intervalMs: 20, defaultIdleMs: 30_000 },
      }),
    )

    const result = await orch.start()

    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
    expect(childStartsBeforeWorktreeReady).toEqual([])
    expect(observedWorkspaceChecks.some((c) => c.agentId === 'a1')).toBe(true)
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
    let a0Starts = 0

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              a0Starts += 1
              if (a0Starts === 1) {
                writeFileSync(
                  join(ctx.options.workspacePath, 'parent-note.txt'),
                  'from-a0\n',
                  'utf8',
                )
                failReconcile = true

                const ctlService = new SprawlToolService({
                  store,
                  childIdFactory: (parent, index) => allocateChildAgentId(store, parent, index),
                })
                await ctlService.spawnChildren(
                  { runId: 'orch-reconcile-error-backoff', agentId: 'a0' },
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
                return
              }
              await ctx.mcp('propose_solution', {
                summary: 'Lead solution after watchdog reconciliation recovery',
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        return {
          async onStart(ctx) {
            childInheritedParentFile = existsSync(
              join(ctx.options.workspacePath, 'parent-note.txt'),
            )
            await ctx.mcp('post_message', {
              channel: 'findings',
              body: 'Child verified after watchdog reconciliation recovery',
            })
            await ctx.mcp('complete_branch', { summary: 'a1 done' })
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
          maxDepth: 2,
          maxAgents: 3,
          maxConcurrent: 2,
          headless: true,
        }),
        prompt: 'Verify transient reconciliation failure backs off to watchdog and recovers',
        runId: 'orch-reconcile-error-backoff',
        watchdog: { intervalMs: 25, defaultIdleMs: 30_000 },
      }),
    )

    const result = await orch.start()

    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')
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
          maxDepth: 2,
          maxAgents: 10,
          maxConcurrent: 6,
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

    expect(result.outcome).toBe('accepted')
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
          maxDepth: 2,
          maxAgents: 6,
          maxConcurrent: 4,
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

    expect(result.outcome).toBe('accepted')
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

  it('runs grounded falsifiers in isolated workspaces, blocks falsifier spawn_children, and routes labeled [Falsification Verdict] findings via both #findings + complete_branch and propose_solution', async () => {
    const root = makeTempDir('sprawl-orch-falsifier-e2e-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-falsifier-e2e', detection })
    await wm.init()
    const dbPath = join(wm.directories.runDir, 'state.db')
    const store = SprawlStore.open(dbPath)
    openStores.push(store)

    let falsifierSpawnError: unknown = null
    let falsifierWorkspacePath = ''
    let leadWorkspacePath = ''
    let reproExistsInFalsifierBeforeFinalize = false
    let reproExistsInLeadBeforeFinalize = false
    const leadWakeMessages: string[] = []
    let falsifierInitialPrompt = ''
    let leadFinalized = false

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              leadWorkspacePath = ctx.options.workspacePath
              writeFileSync(join(leadWorkspacePath, 'candidate.ts'), 'export const ok = false\n')
              await ctx.mcp('spawn_children', {
                children: [
                  {
                    hypothesis: 'Write failing repro test against candidate.ts',
                    angle: 'Adversarial isolated repro harness',
                    kind: 'falsifier',
                    max_turns: 2,
                  },
                  {
                    hypothesis: 'Verify boundary parser invariants via propose_solution fallback',
                    angle: 'Secondary fuzzing boundary verification',
                    kind: 'falsifier',
                    max_turns: 3,
                  },
                ],
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, message) {
              leadWakeMessages.push(message)
              const combined = leadWakeMessages.join('\n')
              if (
                !leadFinalized &&
                combined.includes('[Falsification Verdict: FALSIFIED]') &&
                combined.includes('[Falsification Verdict: SURVIVED]')
              ) {
                leadFinalized = true
                reproExistsInFalsifierBeforeFinalize = existsSync(
                  join(falsifierWorkspacePath, 'repro.test.ts'),
                )
                reproExistsInLeadBeforeFinalize = existsSync(
                  join(ctx.options.workspacePath, 'repro.test.ts'),
                )
                writeFileSync(
                  join(ctx.options.workspacePath, 'candidate.ts'),
                  'export const ok = true\n',
                )
                await ctx.mcp('complete_branch', {
                  child_agent_id: 'a2',
                  summary: 'Boundary check survived',
                })
                await ctx.mcp('propose_solution', {
                  summary: 'Fixed candidate.ts after falsifier repro and verified.',
                  artifacts: ['candidate.ts'],
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              falsifierInitialPrompt = ctx.options.initialPrompt
              falsifierWorkspacePath = ctx.options.workspacePath
              // Write a repro script in falsifier's isolated workspace (must NOT dirty a0's workspace)
              writeFileSync(
                join(falsifierWorkspacePath, 'repro.test.ts'),
                'throw new Error("boom")\n',
              )

              // Attempting recursive fan-out must be rejected with ROLE_PERMISSION_DENIED
              const denied = await ctx.mcp('spawn_children', {
                children: [
                  {
                    hypothesis: 'Recursive sub-falsifier attempt',
                    angle: 'Nested repro',
                  },
                ],
              })
              falsifierSpawnError = denied

              // Primary instructed delivery path: post_message(#findings) without bracketed tag + complete_branch
              await ctx.mcp('post_message', {
                channel: 'findings',
                body: 'Verdict: FALSIFIED — repro.test.ts failed on candidate.ts:1 (ok === false).',
              })
              await ctx.mcp('complete_branch', {
                summary: 'Delivered falsification repro to #findings.',
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        return {
          async onStart(ctx) {
            // Secondary delivery path: propose_solution with negated pass phrasing -> normalized to SURVIVED
            await ctx.mcp('propose_solution', {
              summary: 'Could not be falsified; all 42 boundary tests passed.',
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
          branchFactor: 2,
          maxDepth: 2,
          maxAgents: 6,
          maxConcurrent: 3,
          headless: true,
        }),
        prompt: 'Verify candidate.ts with discretionary falsifier',
        runId: 'orch-falsifier-e2e',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      }),
    )

    const result = await orch.start()
    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')

    // Falsifier received grounded prompt contract & isolated workspace without dirtying a0
    expect(falsifierInitialPrompt).toContain('## Role Contract: Grounded Falsifier')
    expect(falsifierInitialPrompt).toContain('No Ungrounded Prose Approval')
    expect(falsifierWorkspacePath).not.toBe('')
    expect(falsifierWorkspacePath).not.toBe(leadWorkspacePath)
    expect(reproExistsInFalsifierBeforeFinalize).toBe(true)
    expect(reproExistsInLeadBeforeFinalize).toBe(false)

    // Falsifier spawn_children was cleanly rejected with ROLE_PERMISSION_DENIED
    expect(falsifierSpawnError).toMatchObject({
      error: {
        code: 'ROLE_PERMISSION_DENIED',
        details: {
          agentId: 'a1',
          specialization: 'falsifier',
          tool: 'spawn_children',
        },
      },
    })

    // Both #findings + complete_branch (a1) and propose_solution (a2) delivered labeled verdicts + metadata
    const findingsChannel = store.getChannelByName('orch-falsifier-e2e', '#findings')
    const findingsMessages =
      findingsChannel !== null
        ? store.listChannelMessages('orch-falsifier-e2e', findingsChannel.id)
        : []
    const a1Finding = findingsMessages.find((msg) => msg.senderAgentId === 'a1')
    const a2Finding = findingsMessages.find((msg) => msg.senderAgentId === 'a2')
    expect(a1Finding?.body).toMatch(/^\[Falsification Verdict: FALSIFIED\]/)
    expect(a1Finding?.metadata).toMatchObject({
      specialization: 'falsifier',
      falsificationVerdict: 'FALSIFIED',
    })
    expect(a2Finding?.body).toContain('[Falsification Verdict: SURVIVED]')
    expect(a2Finding?.metadata).toMatchObject({
      specialization: 'falsifier',
      falsificationVerdict: 'SURVIVED',
    })

    const combinedLeadWakes = leadWakeMessages.join('\n')
    expect(combinedLeadWakes).toContain('[Falsification Verdict: FALSIFIED]')
    expect(combinedLeadWakes).toContain('[Falsification Verdict: SURVIVED]')

    // Persisted cleanly across DB reopen (resume/inspect)
    const reopened = SprawlStore.open(dbPath, { readOnly: true })
    openStores.push(reopened)
    expect(reopened.getAgent('a1')).toMatchObject({
      specialization: 'falsifier',
      turnBudget: 2,
      status: 'completed',
      role: 'worker',
    })
    expect(reopened.getAgent('a2')).toMatchObject({
      specialization: 'falsifier',
      turnBudget: 3,
      role: 'worker',
    })
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('enforces per-child max_turns exhaustion in the orchestrator loop before depth defaults and wakes a0 without auto-expanding falsifier', async () => {
    const root = makeTempDir('sprawl-orch-max-turns-e2e-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-max-turns-e2e', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    let childTurnsExecuted = 0
    let leadSteeredChild = false
    let leadFinalized = false
    const leadWakeMessages: string[] = []

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              await ctx.mcp('spawn_children', {
                children: [
                  {
                    hypothesis: 'Stress test parser timeout handling within tight budget',
                    angle: 'Bounded adversarial repro loop',
                    kind: 'falsifier',
                    max_turns: 2,
                  },
                ],
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, message) {
              leadWakeMessages.push(message)
              if (!leadSteeredChild && message.includes('Need target input schema')) {
                leadSteeredChild = true
                await ctx.mcp('post_message', {
                  channel: 'children',
                  body: 'Focus on empty JSON payload edge case.',
                })
                ctx.queue.push({ type: 'turn_complete' })
                return
              }
              if (!leadFinalized && message.includes('turn_budget_exceeded')) {
                leadFinalized = true
                await ctx.mcp('prune_branch', {
                  child_agent_id: 'a1',
                  reason: 'Falsifier exhausted per-child max_turns=2 budget without resolution',
                })
                await ctx.mcp('propose_solution', {
                  summary:
                    'Pruned budget-exhausted falsifier a1 after 2 turns and verified parser directly.',
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        return {
          async onStart(ctx) {
            childTurnsExecuted += 1
            // Turn 1 of 2: ask a0 a clarifying question on #root so a0 replies and wakes a1 for turn 2
            await ctx.mcp('post_message', {
              channel: 'scoped',
              body: '@a0 Need target input schema before running final check.',
            })
            ctx.queue.push({ type: 'turn_complete' })
          },
          async onTurn(ctx) {
            childTurnsExecuted += 1
            // Turn 2 of 2: finish turn without calling complete_branch or propose_solution -> triggers turn_budget_exceeded
            ctx.queue.push({ type: 'text', text: 'Still probing edge case...' })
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
          maxAgents: 6,
          maxConcurrent: 2,
          headless: true,
        }),
        prompt: 'Verify parser timeout handling with bounded child max_turns',
        runId: 'orch-max-turns-e2e',
        watchdog: {
          intervalMs: 50,
          defaultTurnBudget: 6,
          turnBudgetByDepth: { 1: 6 },
          defaultIdleMs: 30_000,
        },
      }),
    )

    const result = await orch.start()
    expect(result.outcome).toBe('accepted')
    expect(result.winnerAgent?.id).toBe('a0')

    // Child exhausted its explicit max_turns=2 budget well before the depth-1 default of 6
    expect(childTurnsExecuted).toBe(2)
    expect(store.getAgent('a1')?.turnCount).toBe(2)
    expect(store.getAgentChildren('a1')).toEqual([])

    const stallEvents = store
      .listEvents('orch-max-turns-e2e', { kind: 'watchdog_stall_detected' })
      .filter((ev) => ev.agentId === 'a1')
    expect(stallEvents.length).toBeGreaterThanOrEqual(1)
    expect(stallEvents[0]?.payload).toMatchObject({
      reason: 'turn_budget_exceeded',
      action: 'wake_parent',
    })
    expect(String(stallEvents[0]?.payload['detail'])).toContain('per-agent turn budget of 2')

    const combinedLeadWakes = leadWakeMessages.join('\n')
    expect(combinedLeadWakes).toContain('turn_budget_exceeded')
    expect(combinedLeadWakes).toContain('a1')
    expect(harness.getActiveHandleIds()).toEqual([])
  })

  it('runs live pruneBranch(..., { humanReason }), challengeBranch, favorBranch, and post-completion rejection on a real SwarmOrchestrator', async () => {
    const root = makeTempDir('sprawl-orch-tree-nudges-e2e-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-tree-nudges-e2e', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const leadWakeMessages: string[] = []
    const a2WakeMessages: string[] = []
    const releaseHolders: Array<() => void> = []
    let releaseA2Turn1: (() => void) | undefined
    let a1SubtreeReady = false
    let a1ChildStarted = false
    let a2Started = false

    const holdUntilReleased = (): Promise<void> =>
      new Promise<void>((resolve) => {
        releaseHolders.push(resolve)
      })

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              await ctx.mcp('spawn_children', {
                children: [
                  {
                    hypothesis: 'Replace REST endpoints with custom binary socket protocol',
                    angle: 'Raw TCP binary framing',
                  },
                  {
                    hypothesis: 'Dual-write shadow router with versioned JSON envelopes',
                    angle: 'Incremental canary rollout',
                  },
                ],
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, message) {
              leadWakeMessages.push(message)
              if (message.includes('[Human Tree Nudge · FAVOR a2]')) {
                await ctx.mcp('complete_branch', {
                  child_agent_id: 'a2',
                  summary: 'Verified dual-write shadow router direction.',
                })
                await ctx.mcp('propose_solution', {
                  summary: 'Adopted favored dual-write shadow router after pruning binary socket.',
                })
              }
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        if (agentId === 'a1') {
          return {
            async onStart(ctx) {
              const res = await ctx.mcp('spawn_children', {
                children: [
                  {
                    hypothesis: 'Zero-copy protobuf framing codec',
                    angle: 'Low-overhead serialization',
                  },
                ],
              })
              if ('error' in res) {
                throw new Error(`a1 spawn_children failed: ${JSON.stringify(res)}`)
              }
              a1SubtreeReady = true
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        if (agentId === 'a1.1') {
          return {
            async onStart() {
              a1ChildStarted = true
              await holdUntilReleased()
            },
          }
        }

        return {
          async onStart(ctx) {
            a2Started = true
            await new Promise<void>((resolve) => {
              releaseA2Turn1 = resolve
              releaseHolders.push(resolve)
            })
            ctx.queue.push({ type: 'turn_complete' })
          },
          async onTurn(_ctx, message) {
            a2WakeMessages.push(message)
            await holdUntilReleased()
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
          maxAgents: 6,
          maxConcurrent: 4,
          headless: true,
        }),
        prompt: 'Design zero-downtime v2 API migration',
        runId: 'orch-tree-nudges-e2e',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
      }),
    )

    const runPromise = orch.start()
    try {
      await waitForCondition(
        () =>
          a1SubtreeReady &&
          a1ChildStarted &&
          a2Started &&
          store.getAgent('a0')?.status === 'sleeping' &&
          store.getAgent('a2')?.status === 'running' &&
          harness.getActiveHandleIds().includes('a1') &&
          harness.getActiveHandleIds().includes('a1.1'),
      )

      // 1. Live pruneBranch with humanReason tears down a1 + a1.1, logs human #dead-ends, and wakes a0 & queues a2
      const pruned = await orch.pruneBranch('a1', 'conflicts with v2 API', {
        humanReason: 'conflicts with v2 API',
        recordHumanNudge: true,
      })
      expect(pruned.map((agent) => agent.id)).toEqual(['a1', 'a1.1'])
      expect(store.getAgent('a1')?.status).toBe('pruned')
      expect(store.getAgent('a1.1')?.status).toBe('pruned')
      expect(harness.getActiveHandleIds()).not.toContain('a1')
      expect(harness.getActiveHandleIds()).not.toContain('a1.1')

      const deadEndsChannel = store.getChannelByName('orch-tree-nudges-e2e', '#dead-ends')
      expect(deadEndsChannel).not.toBeNull()
      const deadEnds =
        deadEndsChannel !== null
          ? store.listChannelMessages('orch-tree-nudges-e2e', deadEndsChannel.id)
          : []
      expect(deadEnds).toHaveLength(1)
      expect(deadEnds[0]).toMatchObject({
        senderAgentId: null,
        senderLabel: 'you',
        body: 'conflicts with v2 API',
      })
      expect(deadEnds[0]?.metadata).toMatchObject({
        source: 'human',
        prunedAgentIds: ['a1', 'a1.1'],
      })

      // Release a2's turn 1 so it receives the queued #dead-ends HARD CONSTRAINT on its next turn
      releaseA2Turn1?.()
      await waitForCondition(
        () =>
          leadWakeMessages.some((msg) => msg.includes('HARD CONSTRAINT')) &&
          a2WakeMessages.some((msg) => msg.includes('HARD CONSTRAINT')) &&
          store.getAgent('a0')?.status === 'sleeping',
      )

      // 2. Live challengeBranch('a2') wakes a0 with structured Falsifier directive
      // Pruned a1 and a1.1 freed their slots -> only a0 + a2 are live (6 - 2 = 4 remaining)
      const challengeRes = await orch.challengeBranch('a2')
      expect(challengeRes.action).toBe('challenge')
      expect(challengeRes.agentId).toBe('a2')
      expect(challengeRes.remainingBudget).toBe(4)
      expect(challengeRes.maxAgents).toBe(6)

      await waitForCondition(
        () =>
          leadWakeMessages.some(
            (msg) =>
              msg.includes('[Human Tree Nudge · CHALLENGE a2]') &&
              msg.includes('kind: "falsifier"') &&
              msg.includes('challenge_agent_id: "a2"'),
          ) && store.getAgent('a0')?.status === 'sleeping',
      )

      // 3. Live favorBranch('a2') wakes a0 with structured Favor directive, leading a0 to finalize
      const favorRes = await orch.favorBranch('a2')
      expect(favorRes.action).toBe('favor')
      expect(favorRes.agentId).toBe('a2')

      const result = await runPromise
      expect(result.outcome).toBe('accepted')
      expect(result.winnerAgent?.id).toBe('a0')

      const nudgeEvents = store.listEvents('orch-tree-nudges-e2e', { kind: 'human_tree_nudge' })
      expect(nudgeEvents.map((ev) => [ev.payload['action'], ev.payload['agentId']])).toEqual([
        ['prune', 'a1'],
        ['challenge', 'a2'],
        ['favor', 'a2'],
      ])

      // 4. Once the run is no longer active, all three co-pilot controls reject with INVALID_STATE
      await expect(
        orch.pruneBranch('a2', 'too late', { humanReason: 'too late' }),
      ).rejects.toMatchObject({
        code: 'INVALID_STATE',
      })
      await expect(orch.challengeBranch('a2')).rejects.toMatchObject({
        code: 'INVALID_STATE',
      })
      await expect(orch.favorBranch('a2')).rejects.toMatchObject({
        code: 'INVALID_STATE',
      })
      expect(harness.getActiveHandleIds()).toEqual([])
    } finally {
      while (releaseHolders.length > 0) {
        releaseHolders.pop()?.()
      }
    }
  })

  it('injects rate-limited advisory solo-grind delegation nudges into Lead a0 after Cohort 1 settles, resets on Cohort 2 spawn, and stays silent on trivial Q&A (ENG-60)', async () => {
    const root = makeTempDir('sprawl-orch-solo-grind-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-solo-grind', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const leadWakeMessages: string[] = []
    let leadTurnNumber = 0
    let cohort2Spawned = false

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              leadTurnNumber += 1
              await ctx.mcp('spawn_children', {
                children: [
                  {
                    hypothesis: 'Diagnose parser hot loop bottlenecks',
                    angle: 'Research profiling',
                  },
                ],
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, message) {
              leadTurnNumber += 1
              leadWakeMessages.push(message)
              // When the advisory Delegation Check arrives after 2 solo turns, do 1 more solo turn
              // (which must be rate-limited), then on the subsequent turn spawn Cohort 2!
              if (!cohort2Spawned && leadTurnNumber === 5) {
                cohort2Spawned = true
                await ctx.mcp('spawn_children', {
                  children: [
                    {
                      hypothesis: 'Implement optimized parser ring buffer with tests',
                      angle: 'Builder implementation',
                    },
                  ],
                })
                ctx.queue.push({ type: 'turn_complete' })
                return
              }
              ctx.queue.push({ type: 'text', text: `Lead turn ${String(leadTurnNumber)} note.` })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        return {
          async onStart(ctx) {
            await ctx.mcp('complete_branch', {
              summary: `${agentId} completed its track cleanly.`,
              publish: true,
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
          branchFactor: 2,
          maxDepth: 2,
          maxAgents: 8,
          maxConcurrent: 4,
          headless: false,
        }),
        continuous: true,
        prompt: 'Optimize the parser hot loop with benchmarks and tests',
        runId: 'orch-solo-grind',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
        soloGrind: { turnThreshold: 2, cooldownTurns: 2 },
      }),
    )

    const runPromise = orch.start()
    try {
      // Wait for Cohort 1 (a1) to complete and a0 to finish its post-Cohort-1 wake turn (solo turn 1)
      await waitForCondition(
        () =>
          store.getAgent('a1')?.status === 'completed' &&
          leadTurnNumber >= 2 &&
          store.getAgent('a0')?.status === 'sleeping',
      )
      // The all_children_completed wake message pushes Cohort 2 vs Verify & Deliver
      expect(leadWakeMessages[0]).toContain('Next Cohort (Build / Compete / Falsify / Synthesize)')
      // Solo turn 1 was below threshold -> no Delegation Check yet
      expect(leadWakeMessages[0]).not.toContain('Delegation Check:')

      // Trigger solo turn 2 via a non-trivial redirect -> turn completes without spawning/proposing -> arms nudge
      await orch.sendHumanMessage('Now implement the parser optimization and add unit tests')
      await waitForCondition(
        () => leadTurnNumber >= 3 && store.getAgent('a0')?.status === 'sleeping',
      )
      expect(leadWakeMessages[1]).not.toContain('Delegation Check:')

      // Trigger turn 3 -> MUST receive the advisory Delegation Check!
      await orch.sendHumanMessage('Keep implementing the benchmark suite and edge cases')
      await waitForCondition(
        () => leadTurnNumber >= 4 && store.getAgent('a0')?.status === 'sleeping',
      )
      expect(leadWakeMessages[2]).toContain('Delegation Check: 0/4 worker slots are active')
      expect(leadWakeMessages[2]).toContain('7 agent budget left')
      expect(leadWakeMessages[2]).toContain('depth 2')

      // Trigger turn 4 -> MUST be rate-limited (cooldownTurns = 2, only 1 solo turn since nudge)
      await orch.sendHumanMessage('Add more implementation tests for boundary inputs')
      await waitForCondition(
        () =>
          cohort2Spawned &&
          store.getAgent('a2')?.status === 'completed' &&
          leadTurnNumber >= 6 &&
          store.getAgent('a0')?.status === 'sleeping',
      )
      expect(leadWakeMessages[3]).not.toContain('Delegation Check:')
      // After Cohort 2 (a2) spawned & completed, solo streak reset to 0 -> wake after a2 has no nudge
      expect(leadWakeMessages[4]).not.toContain('Delegation Check:')

      // Send a trivial Q&A follow-up -> stays silent even after multiple Q&A turns
      await orch.sendHumanMessage('why did a1 focus on the hot loop?')
      await waitForCondition(
        () => leadTurnNumber >= 7 && store.getAgent('a0')?.status === 'sleeping',
      )
      await orch.sendHumanMessage('summarize what a2 built')
      await waitForCondition(
        () => leadTurnNumber >= 8 && store.getAgent('a0')?.status === 'sleeping',
      )
      expect(leadWakeMessages[5]).not.toContain('Delegation Check:')
      expect(leadWakeMessages[6]).not.toContain('Delegation Check:')

      await orch.cancel('test complete')
      await runPromise
      expect(harness.getActiveHandleIds()).toEqual([])
    } finally {
      await orch.cancel('cleanup').catch(() => {})
      await runPromise.catch(() => {})
    }
  })

  it('clears mid-cohort trivial Q&A suppression after Cohort 1 settles and wires steer() / @global into soloGrindTracker (ENG-60)', async () => {
    const root = makeTempDir('sprawl-orch-solo-steer-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'orch-solo-steer', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const leadWakeMessages: string[] = []
    let leadTurnNumber = 0
    let a1Started = false
    const a1Gate: { resolve?: () => void } = {}
    const a1Wait = new Promise<void>((resolve) => {
      a1Gate.resolve = resolve
    })

    const harness = createScriptedDrivers({
      scripts: (agentId) => {
        if (agentId === 'a0') {
          return {
            async onStart(ctx) {
              leadTurnNumber += 1
              await ctx.mcp('spawn_children', {
                children: [
                  {
                    hypothesis: 'Investigate lock contention in parser ring buffer',
                    angle: 'Contention profiling',
                  },
                ],
              })
              ctx.queue.push({ type: 'turn_complete' })
            },
            async onTurn(ctx, message) {
              leadTurnNumber += 1
              leadWakeMessages.push(message)
              ctx.queue.push({ type: 'text', text: `Lead reply ${String(leadTurnNumber)}.` })
              ctx.queue.push({ type: 'turn_complete' })
            },
          }
        }

        return {
          async onStart(ctx) {
            a1Started = true
            await a1Wait
            await ctx.mcp('complete_branch', {
              summary: 'a1 finished contention profiling memo.',
              publish: true,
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
          branchFactor: 2,
          maxDepth: 2,
          maxAgents: 8,
          maxConcurrent: 4,
          headless: false,
        }),
        continuous: true,
        prompt: 'Eliminate lock contention in the parser ring buffer',
        runId: 'orch-solo-steer',
        watchdog: { intervalMs: 50, defaultIdleMs: 30_000 },
        soloGrind: { turnThreshold: 2, cooldownTurns: 2 },
      }),
    )

    const runPromise = orch.start()
    try {
      // Wait for Cohort 1 (a1) to be actively running while a0 is sleeping
      await waitForCondition(() => a1Started && store.getAgent('a0')?.status === 'sleeping')

      // Mid-cohort "status?" while a1 is still active MUST NOT stick after Cohort 1 finishes!
      await orch.sendHumanMessage('status?')
      await waitForCondition(
        () => leadTurnNumber >= 2 && store.getAgent('a0')?.status === 'sleeping',
      )
      expect(leadWakeMessages[0]).not.toContain('Delegation Check:')

      // Release a1 so Cohort 1 finishes and wakes a0 (solo turn 1)
      a1Gate.resolve?.()
      await waitForCondition(
        () =>
          store.getAgent('a1')?.status === 'completed' &&
          leadTurnNumber >= 3 &&
          store.getAgent('a0')?.status === 'sleeping',
      )
      expect(leadWakeMessages[1]).not.toContain('Delegation Check:')

      // Lead solo turn 2 via steer(a0) non-trivial directive -> crosses threshold and arms nudge!
      await orch.steer(
        { scope: 'agent', agentId: 'a0' },
        'implement the lock-free ring buffer and add unit tests',
      )
      await waitForCondition(
        () => leadTurnNumber >= 4 && store.getAgent('a0')?.status === 'sleeping',
      )
      expect(leadWakeMessages[2]).not.toContain('Delegation Check:')

      // Next Lead wake via @global non-trivial directive -> MUST receive Delegation Check!
      await orch.sendHumanMessage('@global keep implementing the benchmark suite')
      await waitForCondition(
        () => leadTurnNumber >= 5 && store.getAgent('a0')?.status === 'sleeping',
      )
      expect(leadWakeMessages[3]).toContain('Delegation Check: 0/4 worker slots are active')

      // Trivial Q&A via steer({ scope: 'global' }) and @global MUST suppress nudging!
      await orch.steer({ scope: 'global' }, 'did the tests pass?')
      await waitForCondition(
        () => leadTurnNumber >= 6 && store.getAgent('a0')?.status === 'sleeping',
      )
      await orch.sendHumanMessage('@global why did the build fail?')
      await waitForCondition(
        () => leadTurnNumber >= 7 && store.getAgent('a0')?.status === 'sleeping',
      )
      await orch.steer({ scope: 'global' }, 'summarize the test results')
      await waitForCondition(
        () => leadTurnNumber >= 8 && store.getAgent('a0')?.status === 'sleeping',
      )
      expect(leadWakeMessages[4]).not.toContain('Delegation Check:')
      expect(leadWakeMessages[5]).not.toContain('Delegation Check:')
      expect(leadWakeMessages[6]).not.toContain('Delegation Check:')

      // Non-trivial global steer re-enables solo-grind tracking and arms after cooldown/threshold
      await orch.steer({ scope: 'global' }, 'now build two prototypes and benchmark latency')
      await waitForCondition(
        () => leadTurnNumber >= 9 && store.getAgent('a0')?.status === 'sleeping',
      )
      await orch.sendHumanMessage('@global please update the parser edge cases')
      await waitForCondition(
        () => leadTurnNumber >= 10 && store.getAgent('a0')?.status === 'sleeping',
      )
      expect(leadWakeMessages[8]).toContain('Delegation Check: 0/4 worker slots are active')

      await orch.cancel('test complete')
      await runPromise
      expect(harness.getActiveHandleIds()).toEqual([])
    } finally {
      a1Gate.resolve?.()
      await orch.cancel('cleanup').catch(() => {})
      await runPromise.catch(() => {})
    }
  })
})
