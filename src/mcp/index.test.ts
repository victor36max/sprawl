import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { runCtl } from '@/ctl'
import { SprawlToolService, startLocalMcpServer } from '@/mcp/index'
import { createRunDirectory, SprawlStore } from '@/store/index'

const ctlReadSchema = z.object({
  ok: z.boolean(),
  messages: z.array(z.object({ body: z.string() })),
})

const mcpContentSchema = z.array(z.object({ text: z.string() })).min(1)
const mcpReadSchema = z.object({
  messages: z.array(z.object({ body: z.string(), senderAgentId: z.string() })),
})

describe('MCP server and sprawl-ctl interop against shared WAL state.db', () => {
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
})
