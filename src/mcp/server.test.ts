import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { LocalMcpServer, connectStdioMcpServer, startLocalMcpServer } from '@/mcp/server'
import { SprawlToolService } from '@/mcp/tool-service'
import { createRunDirectory, SprawlStore } from '@/store/index'

const textBlockSchema = z.object({ type: z.literal('text'), text: z.string() })
const jsonRecordSchema = z.record(z.string(), z.unknown())
const errorPayloadSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
})
const messagesPayloadSchema = z.object({
  messages: z.array(z.object({ body: z.string() })),
})
const spawnPayloadSchema = z.object({
  children: z.array(z.object({ id: z.string() })),
  remainingAgentBudget: z.number(),
})
const proposalPayloadSchema = z.object({
  proposal: z.object({ agentId: z.string() }),
})

interface ParsedToolPayload {
  readonly isError: boolean
  readonly data: Record<string, unknown>
}

const callToolEnvelopeSchema = z.object({
  isError: z.boolean().optional(),
  content: z.array(z.unknown()).optional(),
})

function parseCallToolResult(result: unknown): ParsedToolPayload {
  const envelope = callToolEnvelopeSchema.parse(result)
  const blocks = envelope.content ?? []
  let text: string | undefined
  for (const block of blocks) {
    const parsed = textBlockSchema.safeParse(block)
    if (parsed.success) {
      text = parsed.data.text
      break
    }
  }
  const data = text ? jsonRecordSchema.parse(JSON.parse(text)) : {}
  return {
    isError: Boolean(envelope.isError),
    data,
  }
}

async function connectHttpClient(endpointUrl: string): Promise<{
  readonly client: Client
  readonly transport: StreamableHTTPClientTransport
  close(): Promise<void>
}> {
  const client = new Client({ name: 'test-mcp-client', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(endpointUrl))
  await client.connect(transport)
  return {
    client,
    transport,
    async close(): Promise<void> {
      await client.close().catch(() => {})
      await transport.close().catch(() => {})
    },
  }
}

describe('LocalMcpServer end-to-end over Streamable HTTP and stdio', () => {
  const tempDirs: string[] = []
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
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

  function createDiskFixture() {
    const tempBase = mkdtempSync(join(tmpdir(), 'sprawl-mcp-test-'))
    tempDirs.push(tempBase)
    const runDir = createRunDirectory('run-http-1', { baseDir: tempBase })
    const store = SprawlStore.openForRunDir(runDir)
    cleanups.push(() => store.close())

    const { run, channels } = store.createRun({
      id: 'run-http-1',
      prompt: 'Optimize distributed cache eviction',
      mode: 'repo',
      rootPath: tempBase,
      baseCommit: 'deadbeef',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 4,
      maxConcurrent: 4,
      config: {
        defaultPool: ['agy-high', 'pi-default'],
        profiles: {
          'agy-high': { harness: 'agy', model: 'gemini-3-pro' },
          'pi-default': { harness: 'pi' },
        },
      },
    })

    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'S3-FIFO eviction queue reduces lock contention',
      angle: 'Two-queue ghost table',
      profileName: 'agy-high',
      harness: 'agy',
      model: 'gemini-3-pro',
      status: 'running',
      workspacePath: runDir.worktreePath('a1'),
      scopedChannelId: channels.rootScoped.id,
    })

    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      depth: 0,
      hypothesis: 'Segmented LRU with epoch sampling',
      angle: 'Probabilistic promotion window',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: runDir.worktreePath('a2'),
      scopedChannelId: channels.rootScoped.id,
    })

    return { store, run, channels, a1, a2 }
  }

  it('exposes all 6 tools via real MCP Client over 127.0.0.1:0, enforces diversity/ownership/watermarks, and closes cleanly', async () => {
    const { store, run, a1, a2 } = createDiskFixture()
    const onMessagePosted = vi.fn()
    const onChildrenSpawned = vi.fn()
    const onBranchPruned = vi.fn()
    const onSolutionProposed = vi.fn()

    const service = new SprawlToolService({
      store,
      callbacks: {
        onMessagePosted,
        onChildrenSpawned,
        onBranchPruned,
        onSolutionProposed,
      },
    })

    const server = await startLocalMcpServer({
      service,
      defaultRunId: run.id,
    })
    cleanups.push(() => server.close())

    expect(server.isListening).toBe(true)
    expect(server.host).toBe('127.0.0.1')
    expect(server.port).toBeGreaterThan(0)

    const a1Conn = await connectHttpClient(server.getAgentEndpointUrl(a1.id))
    cleanups.push(() => a1Conn.close())
    const a2Conn = await connectHttpClient(server.getAgentEndpointUrl(a2.id, run.id))
    cleanups.push(() => a2Conn.close())

    // 1. Verify all 13 tools are listed
    const listed = await a1Conn.client.listTools()
    expect(listed.tools.map((tool) => tool.name).toSorted()).toEqual([
      'ask_user',
      'cherry_pick_branch',
      'complete_branch',
      'forget_fact',
      'inspect_branch',
      'list_elites',
      'post_message',
      'propose_solution',
      'prune_branch',
      'read_messages',
      'record_elite',
      'remember_fact',
      'spawn_children',
    ])

    // 2. post_message & read_messages unread watermark isolation (including targeted `to`)
    const postRes = parseCallToolResult(
      await a1Conn.client.callTool({
        name: 'post_message',
        arguments: {
          channel: 'findings',
          body: 'Ghost queue hit rate improved +14.2%',
          to: [a2.id],
          metadata: { deltaPct: 14.2 },
        },
      }),
    )
    expect(postRes.isError).toBe(false)
    expect(postRes.data['wakeCandidateAgentIds']).toEqual([a2.id])
    expect(onMessagePosted).toHaveBeenCalledTimes(1)

    const a1Read = parseCallToolResult(
      await a1Conn.client.callTool({ name: 'read_messages', arguments: {} }),
    )
    expect(a1Read.isError).toBe(false)
    expect(a1Read.data['messages']).toEqual([])

    const a2Read1 = parseCallToolResult(
      await a2Conn.client.callTool({ name: 'read_messages', arguments: {} }),
    )
    expect(a2Read1.isError).toBe(false)
    expect(messagesPayloadSchema.parse(a2Read1.data).messages.map((m) => m.body)).toEqual([
      'Ghost queue hit rate improved +14.2%',
    ])

    const a2Read2 = parseCallToolResult(
      await a2Conn.client.callTool({ name: 'read_messages', arguments: {} }),
    )
    expect(a2Read2.data['messages']).toEqual([])

    // 3. spawn_children rejects near-duplicate children with actionable error
    const dupSpawnRes = parseCallToolResult(
      await a1Conn.client.callTool({
        name: 'spawn_children',
        arguments: {
          children: [
            {
              hypothesis: 'Tune ghost queue capacity ratio for hot keys',
              angle: 'Dynamic ring sizing',
            },
            {
              hypothesis: 'Tuning ghost queue capacity ratios for hot keys',
              angle: 'Adaptive ring sizing',
            },
          ],
        },
      }),
    )
    expect(dupSpawnRes.isError).toBe(true)
    expect(errorPayloadSchema.parse(dupSpawnRes.data).error.code).toBe('DIVERSITY_VIOLATION')

    // 4. spawn_children accepts genuinely diverse children while preserving running parent status
    const okSpawnRes = parseCallToolResult(
      await a1Conn.client.callTool({
        name: 'spawn_children',
        arguments: {
          children: [
            {
              hypothesis: 'Partition cache buckets by NUMA node affinity',
              angle: 'Per-socket shard routing table',
            },
            {
              hypothesis: 'Compress cold value payloads using Zstandard dictionaries',
              angle: 'Trained dictionary slab storage',
            },
          ],
        },
      }),
    )
    expect(okSpawnRes.isError).toBe(false)
    const spawned = spawnPayloadSchema.parse(okSpawnRes.data)
    const spawnedChildren = spawned.children
    expect(spawnedChildren).toHaveLength(2)
    expect(spawned.remainingAgentBudget).toBe(0)
    expect(onChildrenSpawned).toHaveBeenCalledTimes(1)

    // 5. Over-cap spawn returns MAX_AGENTS_EXCEEDED with remainingBudget = 0
    const capRes = parseCallToolResult(
      await a2Conn.client.callTool({
        name: 'spawn_children',
        arguments: {
          children: [
            { hypothesis: 'Add bloom filter admission gate', angle: 'TinyLFU sketch' },
            { hypothesis: 'Use direct-mapped flash spillover', angle: 'NVMe ring log' },
          ],
        },
      }),
    )
    expect(capRes.isError).toBe(true)
    expect(errorPayloadSchema.parse(capRes.data).error).toMatchObject({
      code: 'MAX_AGENTS_EXCEEDED',
      details: { remainingBudget: 0 },
    })

    // 6. prune_branch rejects non-descendant prune by a2, allows descendant prune by a1
    const targetChildId = spawnedChildren[0]!.id
    const badPruneRes = parseCallToolResult(
      await a2Conn.client.callTool({
        name: 'prune_branch',
        arguments: { child_agent_id: targetChildId, reason: 'Not my child' },
      }),
    )
    expect(badPruneRes.isError).toBe(true)
    expect(errorPayloadSchema.parse(badPruneRes.data).error.code).toBe('OWNERSHIP_VIOLATION')

    const goodPruneRes = parseCallToolResult(
      await a1Conn.client.callTool({
        name: 'prune_branch',
        arguments: { child_agent_id: targetChildId, reason: 'NUMA partitioning added 9% overhead' },
      }),
    )
    expect(goodPruneRes.isError).toBe(false)
    expect(onBranchPruned).toHaveBeenCalledTimes(1)

    // 6b. complete_branch allows parent to mark surviving child completed without #dead-ends
    const survivingChildId = spawnedChildren[1]!.id
    const completeRes = parseCallToolResult(
      await a1Conn.client.callTool({
        name: 'complete_branch',
        arguments: {
          child_agent_id: survivingChildId,
          summary: 'Dictionary slab benchmarks delivered to #findings',
        },
      }),
    )
    expect(completeRes.isError).toBe(false)
    expect(completeRes.data['alreadyCompleted']).toBe(false)
    expect(store.getAgent(survivingChildId)?.status).toBe('completed')

    // 7. propose_solution records proposal
    const proposeRes = parseCallToolResult(
      await a2Conn.client.callTool({
        name: 'propose_solution',
        arguments: {
          summary: 'Epoch-sampled SLRU cuts p99 latency by 28%',
          artifacts: ['bench/slru.csv'],
        },
      }),
    )
    expect(proposeRes.isError).toBe(false)
    expect(proposalPayloadSchema.parse(proposeRes.data).proposal.agentId).toBe(a2.id)
    expect(onSolutionProposed).toHaveBeenCalledTimes(1)

    // 8. Clean close releases port and is idempotent
    const healthUrl = `${server.baseUrl}/health`
    const healthBefore = await fetch(healthUrl)
    expect(healthBefore.status).toBe(200)

    await a1Conn.close()
    await a2Conn.close()
    await server.close()
    await server.close() // idempotent
    expect(server.isListening).toBe(false)
    await expect(fetch(healthUrl)).rejects.toThrow()
  })

  it('handles HTTP protocol edge cases (404, 405, 400, query/header routing) cleanly', async () => {
    const { store, run, a1 } = createDiskFixture()
    const service = new SprawlToolService({ store })
    const server = new LocalMcpServer({ service })
    await server.start()
    cleanups.push(() => server.close())

    const notFound = await fetch(`${server.baseUrl}/unknown`)
    expect(notFound.status).toBe(404)

    const methodNotAllowedHealth = await fetch(`${server.baseUrl}/health`, { method: 'POST' })
    expect(methodNotAllowedHealth.status).toBe(405)

    const getMcp = await fetch(`${server.baseUrl}/mcp/runs/${run.id}/agents/${a1.id}`, {
      method: 'GET',
      headers: { accept: 'text/event-stream' },
    })
    expect(getMcp.status).toBe(405)
    expect(getMcp.headers.get('allow')).toBe('POST')

    const missingContext = await fetch(`${server.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect(missingContext.status).toBe(400)

    // Query-string / header-based endpoint also works with real MCP client
    const queryConn = await connectHttpClient(
      `${server.baseUrl}/mcp?runId=${encodeURIComponent(run.id)}&agentId=${encodeURIComponent(a1.id)}`,
    )
    cleanups.push(() => queryConn.close())
    const tools = await queryConn.client.listTools()
    expect(tools.tools).toHaveLength(13)
  })

  it('supports per-agent stdio MCP transport via connectStdioMcpServer', async () => {
    const { store, run, a1 } = createDiskFixture()
    const service = new SprawlToolService({ store })
    const stdin = new PassThrough()
    const stdout = new PassThrough()

    const stdioHandle = await connectStdioMcpServer(
      service,
      { runId: run.id, agentId: a1.id },
      { stdin, stdout },
    )
    cleanups.push(() => stdioHandle.close())

    const responseLine = new Promise<string>((resolve, reject) => {
      let buffer = ''
      const timer = setTimeout(() => {
        reject(new Error('Timed out waiting for stdio MCP initialize response'))
      }, 3000)
      stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8')
        if (buffer.includes('\n')) {
          clearTimeout(timer)
          resolve(buffer)
        }
      })
    })

    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'stdio-test', version: '1.0.0' },
        },
      })}\n`,
    )

    expect(await responseLine).toContain('"sprawl-mcp"')

    await stdioHandle.close()
  })

  it('guards close() during an in-flight start(), deduplicates concurrent start(), and brackets IPv6 hosts in baseUrl', async () => {
    const { store, run } = createDiskFixture()
    const service = new SprawlToolService({ store })

    // 1. close() called while start() is still in flight leaves no leaked listening socket
    const racingServer = new LocalMcpServer({ service, defaultRunId: run.id })
    cleanups.push(() => racingServer.close())
    const startP = racingServer.start()
    const closeP = racingServer.close()
    await Promise.all([startP, closeP])
    expect(racingServer.isListening).toBe(false)

    // 2. Concurrent start() calls share the same bound listener cleanly
    const sharedServer = new LocalMcpServer({ service, defaultRunId: run.id })
    cleanups.push(() => sharedServer.close())
    const [s1, s2] = await Promise.all([sharedServer.start(), sharedServer.start()])
    expect(s1).toBe(sharedServer)
    expect(s2).toBe(sharedServer)
    expect(sharedServer.isListening).toBe(true)
    await sharedServer.close()
    expect(sharedServer.isListening).toBe(false)

    // 3. IPv6 loopback host formats bracketed URL when IPv6 loopback is supported by the host
    const ipv6Server = new LocalMcpServer({ service, defaultRunId: run.id, host: '::1' })
    cleanups.push(() => ipv6Server.close())
    try {
      await ipv6Server.start()
      expect(ipv6Server.baseUrl).toBe(`http://[::1]:${String(ipv6Server.port)}`)
      const health = await fetch(`${ipv6Server.baseUrl}/health`)
      expect(health.status).toBe(200)
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
      if (code !== 'EADDRNOTAVAIL' && code !== 'EAFNOSUPPORT') {
        throw error
      }
    }
  })

  it('rejects requests with 503 during close(), queues restart start() until close() completes, and recovers from close() errors', async () => {
    const { store, run, a1 } = createDiskFixture()

    let toolReached!: () => void
    const toolReachedPromise = new Promise<void>((resolve) => {
      toolReached = resolve
    })
    let releaseTool!: () => void
    const releaseToolPromise = new Promise<void>((resolve) => {
      releaseTool = resolve
    })

    const service = new SprawlToolService({
      store,
      callbacks: {
        async onMessagePosted() {
          toolReached()
          await releaseToolPromise
        },
      },
    })

    const server = new LocalMcpServer({ service, defaultRunId: run.id })
    cleanups.push(async () => {
      vi.restoreAllMocks()
      releaseTool()
      await server.close().catch(() => {})
    })

    await server.start()
    const firstPort = server.port
    expect(server.getAgentEndpointUrl(a1.id)).toBe(`${server.baseUrl}/mcp/agents/${a1.id}`)
    expect(server.getAgentEndpointUrl(a1.id, 'other-run')).toBe(
      `${server.baseUrl}/mcp/runs/other-run/agents/${a1.id}`,
    )

    // Hold an active MCP tool request in flight so close() enters handle teardown
    const conn = await connectHttpClient(server.getAgentEndpointUrl(a1.id))
    cleanups.push(() => conn.close())
    const inFlightCall = conn.client
      .callTool({
        name: 'post_message',
        arguments: { channel: 'findings', body: 'In-flight request during shutdown' },
      })
      .catch(() => null)

    await toolReachedPromise

    // Pause StreamableHTTPServerTransport.close so we can deterministically race fetch() & start() against closing=true
    let closeEntered!: () => void
    const closeEnteredPromise = new Promise<void>((resolve) => {
      closeEntered = resolve
    })
    let releaseTransportClose!: () => void
    const releaseTransportClosePromise = new Promise<void>((resolve) => {
      releaseTransportClose = resolve
    })

    const transportCloseSpy = vi
      .spyOn(StreamableHTTPServerTransport.prototype, 'close')
      .mockImplementation(async function (this: StreamableHTTPServerTransport) {
        transportCloseSpy.mockRestore()
        closeEntered()
        await releaseTransportClosePromise
        return this.close()
      })

    const closePromise = server.close()
    await closeEnteredPromise
    expect(server.isListening).toBe(false)

    // 1. Incoming HTTP request while closing receives 503 immediately instead of spawning a new McpServer handle
    const duringShutdown = await fetch(server.getAgentEndpointUrl(a1.id), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} }),
    })
    expect(duringShutdown.status).toBe(503)
    expect(await duringShutdown.json()).toMatchObject({
      jsonrpc: '2.0',
      error: { message: 'Server is shutting down.' },
    })

    // 2. start() called while close() is in progress waits for teardown and restarts cleanly
    const restartPromise = server.start()

    releaseTransportClose()
    releaseTool()
    await closePromise
    await inFlightCall
    transportCloseSpy.mockRestore()

    const restarted = await restartPromise
    expect(restarted).toBe(server)
    expect(server.isListening).toBe(true)
    expect(server.port).toBeGreaterThan(0)
    expect(firstPort).toBeGreaterThan(0)

    const healthAfterRestart = await fetch(`${server.baseUrl}/health`)
    expect(healthAfterRestart.status).toBe(200)

    // 3. A server.close() error still clears internal state in `finally` so the instance is not wedged
    const closeErrSpy = vi.spyOn(Server.prototype, 'close').mockImplementation(function (
      this: Server,
      callback?: (err?: Error) => void,
    ): Server {
      closeErrSpy.mockRestore()
      return this.close(() => {
        callback?.(new Error('simulated close failure'))
      })
    })

    await expect(server.close()).rejects.toThrow('simulated close failure')
    closeErrSpy.mockRestore()
    expect(server.isListening).toBe(false)

    // Subsequent close() is a clean no-op and start() can recover cleanly
    await server.close()
    await server.start()
    expect(server.isListening).toBe(true)
    const healthAfterRecovery = await fetch(`${server.baseUrl}/health`)
    expect(healthAfterRecovery.status).toBe(200)
  })

  it('supports structured #dead-ends fields and override_dead_end_id escape hatch over real MCP HTTP transport', async () => {
    const { store, run, a1, a2 } = createDiskFixture()
    const service = new SprawlToolService({ store })
    const server = await startLocalMcpServer({ service, defaultRunId: run.id })
    cleanups.push(() => server.close())

    const connA1 = await connectHttpClient(server.getAgentEndpointUrl(a1.id))
    const connA2 = await connectHttpClient(server.getAgentEndpointUrl(a2.id))
    cleanups.push(
      () => connA1.close(),
      () => connA2.close(),
    )

    // 1. a1 posts structured #dead-ends via MCP post_message
    const postRes = await connA1.client.callTool({
      name: 'post_message',
      arguments: {
        channel: 'dead-ends',
        body: 'Replace WAL journal with in-memory snapshot buffer',
        root_cause: 'Crash recovery loses committed writes on SIGKILL',
        evidence: 'src/store/recovery.test.ts lost 14 rows',
        reopen_if: 'Durability requirement is explicitly relaxed',
      },
    })
    const parsedPost = parseCallToolResult(postRes)
    expect(parsedPost.isError).toBe(false)
    const postData = z
      .object({
        message: z.object({
          id: z.number(),
          metadata: z.object({
            deadEnd: z.object({
              hypothesis: z.string(),
              rootCause: z.string(),
              evidence: z.string(),
              reopenIf: z.string(),
            }),
          }),
        }),
      })
      .parse(parsedPost.data)
    const deadEndId = postData.message.id
    expect(postData.message.metadata.deadEnd.reopenIf).toBe(
      'Durability requirement is explicitly relaxed',
    )

    // 2. a2 tries to spawn near-duplicate -> MCP returns isError DIVERSITY_VIOLATION citing dead-end ID & reopen_if
    const blockedRes = await connA2.client.callTool({
      name: 'spawn_children',
      arguments: {
        children: [
          {
            hypothesis: 'Replace WAL journal with in-memory snapshot buffer',
            angle: 'RAM ring buffer write-ahead bypass',
          },
        ],
      },
    })
    const parsedBlocked = parseCallToolResult(blockedRes)
    expect(parsedBlocked.isError).toBe(true)
    const blockedErr = errorPayloadSchema.parse(parsedBlocked.data).error
    expect(blockedErr.code).toBe('DIVERSITY_VIOLATION')
    expect(blockedErr.message).toContain(`#${String(deadEndId)}`)
    expect(blockedErr.message).toContain('Durability requirement is explicitly relaxed')

    // 3. a2 retries with override_dead_end_id + override_reason -> succeeds via MCP
    const overrideRes = await connA2.client.callTool({
      name: 'spawn_children',
      arguments: {
        children: [
          {
            hypothesis: 'Replace WAL journal with in-memory snapshot buffer',
            angle: 'Ephemeral dry-run mode snapshot buffer',
            override_dead_end_id: deadEndId,
            override_reason: 'User enabled --ephemeral dry-run relaxing crash durability',
          },
        ],
      },
    })
    const parsedOverride = parseCallToolResult(overrideRes)
    expect(parsedOverride.isError).toBe(false)

    // 4. a2 prunes that child with structured root_cause / evidence / reopen_if via MCP prune_branch
    const spawnedChildId = z
      .object({ children: z.array(z.object({ id: z.string() })) })
      .parse(parsedOverride.data).children[0]!.id
    const pruneRes = await connA2.client.callTool({
      name: 'prune_branch',
      arguments: {
        child_agent_id: spawnedChildId,
        reason: 'Memory footprint exceeded 4GB limit',
        root_cause: 'Unbounded in-memory WAL snapshot growth',
        evidence: 'RSS peaked at 4.6GB during 10k-row test',
        reopen_if: 'Bounded ring eviction is implemented',
      },
    })
    const parsedPrune = parseCallToolResult(pruneRes)
    expect(parsedPrune.isError).toBe(false)
    expect(
      z
        .object({
          deadEndsMessage: z.object({
            metadata: z.object({
              deadEnd: z.object({
                rootCause: z.string(),
                evidence: z.string(),
                reopenIf: z.string(),
              }),
            }),
          }),
        })
        .parse(parsedPrune.data).deadEndsMessage.metadata.deadEnd,
    ).toEqual({
      rootCause: 'Unbounded in-memory WAL snapshot growth',
      evidence: 'RSS peaked at 4.6GB during 10k-row test',
      reopenIf: 'Bounded ring eviction is implemented',
    })
  })

  it('exposes inspect_branch and cherry_pick_branch over real Streamable HTTP MCP transport', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sprawl-mcp-branch-http-'))
    tempDirs.push(dir)
    const runDir = join(dir, 'run-http-branch')
    const a0Sandbox = join(runDir, 'sandboxes', 'a0')
    const a1Sandbox = join(runDir, 'sandboxes', 'a1')
    mkdirSync(a0Sandbox, { recursive: true })
    mkdirSync(a1Sandbox, { recursive: true })
    writeFileSync(join(a1Sandbox, 'fix.txt'), 'composed via MCP HTTP\n', 'utf8')

    const store = SprawlStore.open(join(runDir, 'state.db'))
    cleanups.push(() => {
      store.close()
    })
    const { run, channels } = store.createRun({
      id: 'run-http-branch',
      prompt: 'HTTP branch tools test',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: dir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    store.createAgent({
      id: 'a0',
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Compose',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: a0Sandbox,
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Child fix',
      angle: 'Patch',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: a1Sandbox,
      scopedChannelId: channels.rootScoped.id,
    })

    const service = new SprawlToolService({ store })
    const server = await startLocalMcpServer({ service, defaultRunId: run.id })
    cleanups.push(() => server.close())

    const connA0 = await connectHttpClient(server.getAgentEndpointUrl('a0'))
    cleanups.push(() => connA0.close())

    const inspectRes = parseCallToolResult(
      await connA0.client.callTool({
        name: 'inspect_branch',
        arguments: { agent_id: 'a1' },
      }),
    )
    expect(inspectRes.isError).toBe(false)
    expect(inspectRes.data).toMatchObject({
      agentId: 'a1',
      workspaceMode: 'sandbox',
      files: [{ path: 'fix.txt', status: 'created', isBinary: false }],
    })

    const pickRes = parseCallToolResult(
      await connA0.client.callTool({
        name: 'cherry_pick_branch',
        arguments: { source_agent_id: 'a1', paths: ['fix.txt'] },
      }),
    )
    expect(pickRes.isError).toBe(false)
    expect(pickRes.data).toMatchObject({
      applied: true,
      conflict: false,
      appliedPaths: ['fix.txt'],
    })
    expect(readFileSync(join(a0Sandbox, 'fix.txt'), 'utf8')).toBe('composed via MCP HTTP\n')
  })

  it('spawns falsifier with max_turns over MCP HTTP and rejects recursive spawn_children from falsifier with ROLE_PERMISSION_DENIED', async () => {
    const { store, run, a1 } = createDiskFixture()
    const service = new SprawlToolService({ store })
    const server = await startLocalMcpServer({ service, defaultRunId: run.id })
    cleanups.push(() => server.close())

    const connA1 = await connectHttpClient(server.getAgentEndpointUrl(a1.id))
    cleanups.push(() => connA1.close())

    const spawnRes = parseCallToolResult(
      await connA1.client.callTool({
        name: 'spawn_children',
        arguments: {
          children: [
            {
              hypothesis: 'Reproduce cache corruption under concurrent eviction',
              angle: 'Adversarial stress test harness',
              kind: 'falsifier',
              max_turns: 2,
            },
          ],
        },
      }),
    )
    expect(spawnRes.isError).toBe(false)
    const spawned = z
      .object({
        children: z.array(
          z.object({
            id: z.string(),
            specialization: z.literal('falsifier'),
            turnBudget: z.literal(2),
          }),
        ),
      })
      .parse(spawnRes.data)
    const falsifierId = spawned.children[0]!.id
    store.transitionAgentStatus(falsifierId, 'running')

    const connFalsifier = await connectHttpClient(server.getAgentEndpointUrl(falsifierId))
    cleanups.push(() => connFalsifier.close())

    const deniedRes = parseCallToolResult(
      await connFalsifier.client.callTool({
        name: 'spawn_children',
        arguments: {
          children: [
            {
              hypothesis: 'Attempt recursive sub-branch from falsifier',
              angle: 'Nested verification',
            },
          ],
        },
      }),
    )
    expect(deniedRes.isError).toBe(true)
    const err = errorPayloadSchema.parse(deniedRes.data).error
    expect(err.code).toBe('ROLE_PERMISSION_DENIED')
    expect(err.message).toContain('falsifier')
  })

  it('exposes remember_fact and forget_fact over real Streamable HTTP MCP transport with a0 gating', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sprawl-mcp-http-memory-'))
    tempDirs.push(dir)
    writeFileSync(join(dir, 'index.ts'), 'export const v = 1\n', 'utf8')

    const store = SprawlStore.open(join(dir, 'state.db'))
    cleanups.push(() => store.close())

    const { run, channels } = store.createRun({
      id: 'run-http-memory',
      prompt: 'HTTP MCP memory test',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: dir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 4,
      config: {},
    })

    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead angle',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: join(dir, 'sb-a0'),
      scopedChannelId: channels.rootScoped.id,
    })
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Child',
      angle: 'Child angle',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: join(dir, 'sb-a1'),
      scopedChannelId: channels.rootScoped.id,
    })

    const service = new SprawlToolService({ store })
    const server = await startLocalMcpServer({ service, defaultRunId: run.id })
    cleanups.push(() => server.close())

    const connA0 = await connectHttpClient(server.getAgentEndpointUrl(a0.id))
    cleanups.push(() => connA0.close())
    const connA1 = await connectHttpClient(server.getAgentEndpointUrl(a1.id))
    cleanups.push(() => connA1.close())

    // Child a1 is denied
    const childDenied = parseCallToolResult(
      await connA1.client.callTool({
        name: 'remember_fact',
        arguments: {
          kind: 'invariant',
          summary: 'Child must not persist project memory',
        },
      }),
    )
    expect(childDenied.isError).toBe(true)
    expect(errorPayloadSchema.parse(childDenied.data).error.code).toBe('ROLE_PERMISSION_DENIED')

    // Lead a0 persists a dead_end with paths
    const remembered = parseCallToolResult(
      await connA0.client.callTool({
        name: 'remember_fact',
        arguments: {
          kind: 'dead_end',
          summary: 'Inline index.ts sync loader',
          root_cause: 'Blocks event loop under heavy fixtures',
          reopen_if: 'index.ts switches to async streaming',
          paths: ['index.ts'],
        },
      }),
    )
    expect(remembered.isError).toBe(false)
    const savedId = z.object({ entry: z.object({ id: z.string() }) }).parse(remembered.data)
      .entry.id
    expect(readFileSync(join(dir, '.sprawl', 'memory.md'), 'utf8')).toContain(
      'Inline index.ts sync loader',
    )

    // Lead a0 forgets it
    const forgotten = parseCallToolResult(
      await connA0.client.callTool({
        name: 'forget_fact',
        arguments: { id: savedId },
      }),
    )
    expect(forgotten.isError).toBe(false)
    expect(forgotten.data['totalEntries']).toBe(0)
  })

  it('exposes record_elite, list_elites, and seed_elite_ids over real Streamable HTTP MCP transport', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sprawl-mcp-http-elites-'))
    tempDirs.push(dir)
    const sbA0 = join(dir, 'sb-a0')
    const sbA1 = join(dir, 'sb-a1')
    const sbA2 = join(dir, 'sb-a2')
    mkdirSync(sbA0, { recursive: true })
    mkdirSync(sbA1, { recursive: true })
    mkdirSync(sbA2, { recursive: true })
    writeFileSync(join(sbA1, 'ring.md'), '# Lock-free ring\n', 'utf8')
    writeFileSync(join(sbA2, 'simd.md'), '# SIMD lanes\n', 'utf8')

    const store = SprawlStore.open(join(dir, 'state.db'))
    cleanups.push(() => store.close())

    const { run, channels } = store.createRun({
      id: 'run-http-elites',
      prompt: 'HTTP MCP elites test',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: dir,
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 4,
      config: {
        pool: {
          profiles: [
            { name: 'claude-opus', harness: 'claude' },
            { name: 'codex-high', harness: 'codex' },
            { name: 'agy-pro', harness: 'agy' },
          ],
        },
      },
    })

    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead angle',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: sbA0,
      scopedChannelId: channels.rootScoped.id,
    })
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Lock-free ring design',
      angle: 'Atomic ring buffer',
      profileName: 'claude-opus',
      harness: 'claude',
      status: 'running',
      workspacePath: sbA1,
      scopedChannelId: channels.rootScoped.id,
    })
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'SIMD vectorized batching',
      angle: 'SIMD lanes',
      profileName: 'codex-high',
      harness: 'codex',
      status: 'completed',
      workspacePath: sbA2,
      scopedChannelId: channels.rootScoped.id,
    })

    const service = new SprawlToolService({ store })
    const server = await startLocalMcpServer({ service, defaultRunId: run.id })
    cleanups.push(() => server.close())

    const connA0 = await connectHttpClient(server.getAgentEndpointUrl(a0.id))
    cleanups.push(() => connA0.close())
    const connA1 = await connectHttpClient(server.getAgentEndpointUrl(a1.id))
    cleanups.push(() => connA1.close())

    // Child a1 is denied record_elite
    const denied = parseCallToolResult(
      await connA1.client.callTool({
        name: 'record_elite',
        arguments: {
          agent_id: a1.id,
          niche: 'lock-free-ring',
          summary: 'Unauthorized',
          evidence: 'Self-reported',
        },
      }),
    )
    expect(denied.isError).toBe(true)
    expect(errorPayloadSchema.parse(denied.data).error.code).toBe('ROLE_PERMISSION_DENIED')

    // Lead a0 records two distinct-niche elites
    const rec1 = parseCallToolResult(
      await connA0.client.callTool({
        name: 'record_elite',
        arguments: {
          agent_id: a1.id,
          niche: 'lock-free-ring',
          summary: 'Lock-free ring design',
          evidence: '420k ops/s; tests pass',
          score: 420_000,
        },
      }),
    )
    expect(rec1.isError).toBe(false)
    const elite1 = z
      .object({
        elite: z.object({
          id: z.string(),
          niche: z.literal('lock-free-ring'),
          harness: z.literal('claude'),
          snapshotRef: z.string(),
        }),
      })
      .parse(rec1.data).elite
    expect(elite1.snapshotRef).toBe(sbA1)

    const rec2 = parseCallToolResult(
      await connA0.client.callTool({
        name: 'record_elite',
        arguments: {
          agent_id: a2.id,
          niche: 'simd-vectorized',
          summary: 'SIMD batching design',
          evidence: '390k ops/s; tests pass',
          score: 390_000,
        },
      }),
    )
    expect(rec2.isError).toBe(false)
    const elite2Id = z.object({ elite: z.object({ id: z.string() }) }).parse(rec2.data).elite.id

    // Both a0 and child a1 can call list_elites
    const childListed = parseCallToolResult(
      await connA1.client.callTool({
        name: 'list_elites',
        arguments: { limit: 10 },
      }),
    )
    expect(childListed.isError).toBe(false)
    expect(childListed.data['totalCount']).toBe(2)

    // Lead a0 spawns a next-cohort synthesizer seeded with both elites
    const spawned = parseCallToolResult(
      await connA0.client.callTool({
        name: 'spawn_children',
        arguments: {
          children: [
            {
              kind: 'synthesizer',
              hypothesis: 'Synthesize hybrid cache-padded ring and SIMD drain',
              angle: 'Evolutionary crossover across rival harness islands',
              seed_elite_ids: [elite1.id, elite2Id],
            },
          ],
        },
      }),
    )
    expect(spawned.isError).toBe(false)
    const spawnedId = z
      .object({ children: z.array(z.object({ id: z.string() })).min(1) })
      .parse(spawned.data).children[0]!.id
    expect(store.getSeededEliteIdsForAgent(run.id, spawnedId)).toEqual([elite1.id, elite2Id])

    // Lead a0 promotes verified child a1 directly via MCP propose_solution({ source_agent_id })
    const proposed = parseCallToolResult(
      await connA0.client.callTool({
        name: 'propose_solution',
        arguments: {
          summary: 'Verified child a1 directly via MCP',
          source_agent_id: a1.id,
        },
      }),
    )
    expect(proposed.isError).toBe(false)
    const parsedProposal = z
      .object({
        proposal: z.object({
          id: z.string(),
          agentId: z.literal('a0'),
          sourceAgentId: z.literal('a1'),
        }),
      })
      .parse(proposed.data).proposal
    expect(store.getProposal(parsedProposal.id)?.sourceAgentId).toBe('a1')

    // Child calling propose_solution with source_agent_id is rejected over MCP
    const proposeDenied = parseCallToolResult(
      await connA1.client.callTool({
        name: 'propose_solution',
        arguments: {
          summary: 'Unauthorized promotion',
          source_agent_id: a2.id,
        },
      }),
    )
    expect(proposeDenied.isError).toBe(true)
    expect(errorPayloadSchema.parse(proposeDenied.data).error.code).toBe('ROLE_PERMISSION_DENIED')
  })
})
