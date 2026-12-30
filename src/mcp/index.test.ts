import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { runCtl } from '@/ctl'
import { loadRunConfig } from '@/config/loader'
import { SprawlToolService, startLocalMcpServer } from '@/mcp/index'
import { createRunDirectory, SprawlStore } from '@/store/index'

const CTL_ENTRY_PATH = resolve(import.meta.dirname, '..', 'ctl.ts')

const ctlReadSchema = z.object({
  ok: z.boolean(),
  messages: z.array(z.object({ body: z.string() })),
})

const ctlSpawnSchema = z.object({
  ok: z.boolean(),
  children: z.array(
    z.object({
      id: z.string(),
      workspacePath: z.string(),
      profileName: z.string(),
      harness: z.string(),
    }),
  ),
  remainingAgentBudget: z.number(),
})

const ctlPruneSchema = z.object({
  ok: z.boolean(),
  targetAgentId: z.string(),
  alreadyPruned: z.boolean(),
  prunedAgents: z.array(z.object({ id: z.string() })),
  deadEndsMessage: z.object({ id: z.number() }).nullable(),
})

const ctlErrorSchema = z.object({
  ok: z.literal(false),
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
})

const mcpContentSchema = z.array(z.object({ text: z.string() })).min(1)
const mcpReadSchema = z.object({
  messages: z.array(z.object({ body: z.string(), senderAgentId: z.string() })),
})

async function terminateProcessGroup(child: ChildProcess): Promise<void> {
  const pid = child.pid
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return
  }

  const exited = new Promise<void>((resolveExit) => {
    child.once('close', () => resolveExit())
    child.once('exit', () => resolveExit())
  })

  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      child.kill('SIGTERM')
    } catch {
      return
    }
  }

  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {
          // Already exited
        }
      }
    }
  }, 500)
  killTimer.unref()

  try {
    await exited
  } finally {
    clearTimeout(killTimer)
  }
}

async function execCtlSubprocess(
  args: readonly string[],
  envOverrides: Readonly<Record<string, string | undefined>>,
  activeChildren: Set<ChildProcess>,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('bun', [CTL_ENTRY_PATH, ...args], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...envOverrides,
      },
    })
    activeChildren.add(child)

    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })

    const timeout = setTimeout(() => {
      void terminateProcessGroup(child)
      rejectPromise(new Error(`sprawl-ctl subprocess timed out for args: ${args.join(' ')}`))
    }, 15_000)

    child.once('error', (error) => {
      clearTimeout(timeout)
      activeChildren.delete(child)
      rejectPromise(error)
    })

    child.once('close', (code) => {
      clearTimeout(timeout)
      activeChildren.delete(child)
      resolvePromise({
        exitCode: code ?? 1,
        stdout,
        stderr,
      })
    })
  })
}

describe('MCP server and sprawl-ctl interop against shared WAL state.db', () => {
  const tempDirs: string[] = []
  const cleanups: Array<() => Promise<void> | void> = []
  const activeChildren = new Set<ChildProcess>()

  afterEach(async () => {
    await Promise.all([...activeChildren].map((child) => terminateProcessGroup(child)))
    activeChildren.clear()
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  it('coordinates an MCP-connected agent and a sprawl-ctl agent seamlessly over one WAL DB', async () => {
    const tempBase = mkdtempSync(join(tmpdir(), 'sprawl-interop-'))
    tempDirs.push(tempBase)

    const runDir = createRunDirectory('run-interop-1', { baseDir: tempBase })
    const store = SprawlStore.openForRunDir(runDir)
    cleanups.push(() => store.close())

    const { run, channels } = store.createRun({
      id: 'run-interop-1',
      prompt: 'Cross-transport swarm coordination test',
      mode: 'non-repo',
      rootPath: tempBase,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 4,
    })

    const mcpAgent = store.createAgent({
      id: 'agy-1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Symbolic query planner rewrite',
      angle: 'Cost-based join ordering',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'running',
      workspacePath: runDir.sandboxPath('agy-1'),
      scopedChannelId: channels.rootScoped.id,
    })

    const ctlAgent = store.createAgent({
      id: 'pi-1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Materialized index cache',
      angle: 'Prefix-compressed roaring bitmaps',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'running',
      workspacePath: runDir.sandboxPath('pi-1'),
      scopedChannelId: channels.rootScoped.id,
    })

    const service = new SprawlToolService({ store })
    const server = await startLocalMcpServer({ service, defaultRunId: run.id })
    cleanups.push(() => server.close())

    const client = new Client({ name: 'agy-mcp', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(
      new URL(server.getAgentEndpointUrl(mcpAgent.id)),
    )
    await client.connect(transport)
    cleanups.push(async () => {
      await client.close().catch(() => {})
      await transport.close().catch(() => {})
    })

    // 1. agy-1 posts a finding over MCP
    await client.callTool({
      name: 'post_message',
      arguments: {
        channel: 'findings',
        body: 'Join reordering eliminated 72% of intermediate rows',
      },
    })

    // 2. pi-1 reads it via sprawl-ctl CLI fallback
    const piEnv = {
      SPRAWL_RUN_ID: run.id,
      SPRAWL_AGENT_ID: ctlAgent.id,
      SPRAWL_DB_PATH: runDir.stateDbPath,
    }
    const read1 = await runCtl(['read-messages', '--json'], { env: piEnv })
    expect(read1.exitCode).toBe(0)
    const parsedRead1 = ctlReadSchema.parse(JSON.parse(read1.stdout))
    expect(parsedRead1.ok).toBe(true)
    expect(parsedRead1.messages.map((m) => m.body)).toEqual([
      'Join reordering eliminated 72% of intermediate rows',
    ])

    // 3. pi-1 posts reply to scoped board via sprawl-ctl
    const reply = await runCtl(
      [
        'post-message',
        '--channel',
        'scoped',
        '--body',
        'Combining roaring bitmap filter with join reorder',
        '--json',
      ],
      { env: piEnv },
    )
    expect(reply.exitCode).toBe(0)

    // 4. agy-1 reads pi-1's message over MCP (watermark isolates prior own post)
    const agyRead = await client.callTool({ name: 'read_messages', arguments: {} })
    const agyText = mcpContentSchema.parse(agyRead.content)[0]!.text
    const agyData = mcpReadSchema.parse(JSON.parse(agyText))
    expect(agyData.messages).toHaveLength(1)
    expect(agyData.messages[0]?.senderAgentId).toBe(ctlAgent.id)
    expect(agyData.messages[0]?.body).toBe('Combining roaring bitmap filter with join reorder')

    // 5. pi-1 submits proposal via sprawl-ctl; visible immediately in store
    const proposal = await runCtl(
      [
        'propose-solution',
        '--summary',
        'Hybrid join reorder + roaring bitmap filter',
        '--artifacts',
        'shared/pi-1/plan.md',
        'shared/pi-1/bench.json',
        '--json',
      ],
      { env: piEnv },
    )
    expect(proposal.exitCode).toBe(0)
    const proposals = store.listProposals(run.id)
    expect(proposals).toHaveLength(1)
    expect(proposals[0]?.artifacts).toEqual(['shared/pi-1/plan.md', 'shared/pi-1/bench.json'])
  })

  it('exercises real sprawl-ctl OS subprocesses against a live WAL DB alongside LocalMcpServer', async () => {
    const tempBase = mkdtempSync(join(tmpdir(), 'sprawl-subproc-'))
    tempDirs.push(tempBase)

    const projectRoot = join(tempBase, 'workspace-root')
    const customRunsBase = join(tempBase, 'runs-home')
    const runDir = createRunDirectory('run-subproc-1', { baseDir: customRunsBase })
    const store = SprawlStore.openForRunDir(runDir)
    cleanups.push(() => store.close())

    const resolvedRunConfig = loadRunConfig({
      cwd: tempBase,
      homeDir: tempBase,
      detectAvailable: () => ['agy', 'pi', 'claude'],
    })

    const { run, channels } = store.createRun({
      id: 'run-subproc-1',
      prompt: 'Cross-process WAL coordination via real sprawl-ctl subprocess',
      mode: 'non-repo',
      rootPath: projectRoot,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 4,
      config: z
        .record(z.string(), z.unknown())
        .parse(JSON.parse(JSON.stringify(resolvedRunConfig))),
    })

    const mcpAgent = store.createAgent({
      id: 'agy-proc',
      runId: run.id,
      depth: 0,
      hypothesis: 'Vectorized bitmap filter pushdown',
      angle: 'SIMD lane masking',
      profileName: 'agy-high',
      harness: 'agy',
      status: 'running',
      workspacePath: runDir.sandboxPath('agy-proc'),
      scopedChannelId: channels.rootScoped.id,
    })

    const ctlAgent = store.createAgent({
      id: 'pi-proc',
      runId: run.id,
      depth: 0,
      hypothesis: 'Dictionary-encoded columnar cache',
      angle: 'Zero-copy mmap segments',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'running',
      workspacePath: runDir.sandboxPath('pi-proc'),
      scopedChannelId: channels.rootScoped.id,
    })

    const service = new SprawlToolService({ store })
    const server = await startLocalMcpServer({ service, defaultRunId: run.id })
    cleanups.push(() => server.close())

    const client = new Client({ name: 'agy-subproc-mcp', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(
      new URL(server.getAgentEndpointUrl(mcpAgent.id)),
    )
    await client.connect(transport)
    cleanups.push(async () => {
      await client.close().catch(() => {})
      await transport.close().catch(() => {})
    })

    const subprocEnv = {
      SPRAWL_RUN_ID: run.id,
      SPRAWL_AGENT_ID: ctlAgent.id,
      SPRAWL_DB_PATH: runDir.stateDbPath,
    }

    // 1. MCP agent posts a finding in the host process
    await client.callTool({
      name: 'post_message',
      arguments: {
        channel: 'findings',
        body: 'Cross-process WAL visibility verified from MCP',
      },
    })

    // 2. Real OS subprocess reads unread messages via sprawl-ctl
    const subRead = await execCtlSubprocess(['read-messages', '--json'], subprocEnv, activeChildren)
    expect(subRead.exitCode).toBe(0)
    expect(subRead.stderr).toBe('')
    const parsedSubRead = ctlReadSchema.parse(JSON.parse(subRead.stdout))
    expect(parsedSubRead.messages.map((m) => m.body)).toEqual([
      'Cross-process WAL visibility verified from MCP',
    ])

    // 3. Subprocess posts back to #root and MCP agent sees it immediately
    const subPost = await execCtlSubprocess(
      [
        'post-message',
        '--channel',
        'scoped',
        '--body',
        'Reply written from external sprawl-ctl process',
        '--json',
      ],
      subprocEnv,
      activeChildren,
    )
    expect(subPost.exitCode).toBe(0)

    const mcpRead = await client.callTool({ name: 'read_messages', arguments: {} })
    const mcpText = mcpContentSchema.parse(mcpRead.content)[0]!.text
    const mcpMessages = mcpReadSchema.parse(JSON.parse(mcpText)).messages
    expect(mcpMessages).toHaveLength(1)
    expect(mcpMessages[0]?.body).toBe('Reply written from external sprawl-ctl process')

    // 4. Subprocess spawn-children rejects self-duplicate hypothesis/angle with exit code 1 + JSON stderr
    const badSubSpawn = await execCtlSubprocess(
      [
        'spawn-children',
        '--children',
        JSON.stringify([
          { hypothesis: 'Use SIMD scanner', angle: 'Use SIMD scanner' },
          { hypothesis: 'Use arena bump allocator', angle: 'Fixed-size slab pages' },
        ]),
        '--json',
      ],
      subprocEnv,
      activeChildren,
    )
    expect(badSubSpawn.exitCode).toBe(1)
    expect(badSubSpawn.stdout).toBe('')
    expect(ctlErrorSchema.parse(JSON.parse(badSubSpawn.stderr)).error.code).toBe(
      'DIVERSITY_VIOLATION',
    )

    // 5. Subprocess spawn-children succeeds, preserves ResolvedRunConfig pool diversity (including explicit profile override),
    // and places child workspaces inside dirname(state.db)/sandboxes/
    const goodSubSpawn = await execCtlSubprocess(
      [
        'spawn-children',
        '--children',
        JSON.stringify([
          {
            hypothesis: 'Use delta-encoded timestamps for index compaction',
            angle: 'Bit-packed monotonic frame headers',
            profile: 'claude',
          },
          {
            hypothesis: 'Introduce asynchronous background merge queue',
            angle: 'Tiered compaction watermark scheduler',
          },
        ]),
        '--json',
      ],
      subprocEnv,
      activeChildren,
    )
    expect(goodSubSpawn.exitCode).toBe(0)
    const spawned = ctlSpawnSchema.parse(JSON.parse(goodSubSpawn.stdout))
    expect(spawned.children).toHaveLength(2)
    expect(spawned.children.map((c) => c.profileName)).toEqual(['claude', 'agy'])
    for (const child of spawned.children) {
      expect(child.workspacePath).toBe(runDir.sandboxPath(child.id))
      expect(child.workspacePath).not.toContain(projectRoot)
    }

    // 6. Subprocess prune-branch works once, and a repeat call is idempotent without duplicate #dead-ends posts
    const targetChildId = spawned.children[0]!.id
    const firstPrune = await execCtlSubprocess(
      [
        'prune-branch',
        '--child',
        targetChildId,
        '--reason',
        'Bit-packing increased decode CPU time',
        '--json',
      ],
      subprocEnv,
      activeChildren,
    )
    expect(firstPrune.exitCode).toBe(0)
    const firstPruneJson = ctlPruneSchema.parse(JSON.parse(firstPrune.stdout))
    expect(firstPruneJson.alreadyPruned).toBe(false)
    expect(firstPruneJson.prunedAgents.map((a) => a.id)).toEqual([targetChildId])
    expect(firstPruneJson.deadEndsMessage).not.toBeNull()

    const secondPrune = await execCtlSubprocess(
      ['prune-branch', '--child', targetChildId, '--reason', 'Idempotent retry', '--json'],
      subprocEnv,
      activeChildren,
    )
    expect(secondPrune.exitCode).toBe(0)
    const secondPruneJson = ctlPruneSchema.parse(JSON.parse(secondPrune.stdout))
    expect(secondPruneJson.alreadyPruned).toBe(true)
    expect(secondPruneJson.prunedAgents).toEqual([])
    expect(secondPruneJson.deadEndsMessage).toBeNull()

    const deadEndsChannel = store.getChannelByName(run.id, '#dead-ends')!
    const deadEnds = store.readMessages({
      agentId: mcpAgent.id,
      channelId: deadEndsChannel.id,
      unreadOnly: false,
    }).messages
    expect(deadEnds).toHaveLength(1)

    // 7. Subprocess propose-solution persists cleanly and is readable by the host store
    const subPropose = await execCtlSubprocess(
      [
        'propose-solution',
        '--summary',
        'Tiered compaction scheduler + zero-copy mmap segments',
        '--artifacts',
        'shared/pi-proc/bench.json',
        '--json',
      ],
      subprocEnv,
      activeChildren,
    )
    expect(subPropose.exitCode).toBe(0)
    const proposals = store.listProposals(run.id)
    expect(proposals).toHaveLength(1)
    expect(proposals[0]?.agentId).toBe(ctlAgent.id)
  })
})
