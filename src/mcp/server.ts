import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Readable, Writable } from 'node:stream'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { SprawlToolService } from '@/mcp/tool-service'
import {
  askUserInputSchema,
  cherryPickBranchInputSchema,
  completeBranchInputSchema,
  forgetFactInputSchema,
  inspectBranchInputSchema,
  listElitesInputSchema,
  normalizeMcpToolError,
  postMessageInputSchema,
  proposeSolutionInputSchema,
  pruneBranchInputSchema,
  readMessagesInputSchema,
  recordEliteInputSchema,
  rememberFactInputSchema,
  spawnChildrenInputSchema,
  type ToolExecutionContext,
} from '@/mcp/types'
import packageJson from '../../package.json' with { type: 'json' }

const MCP_SERVER_NAME = 'sprawl-mcp'
const MCP_SERVER_VERSION = packageJson.version

function successToolResult(payload: unknown): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload),
      },
    ],
  }
}

function errorToolResult(error: unknown): CallToolResult {
  const normalized = normalizeMcpToolError(error)

  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({ error: normalized.toJSON() }),
      },
    ],
  }
}

async function runToolSafely(fn: () => unknown): Promise<CallToolResult> {
  try {
    const result = await fn()
    return successToolResult(result)
  } catch (error) {
    return errorToolResult(error)
  }
}

/**
 * Creates an `McpServer` instance scoped to a specific `(runId, agentId)` context
 * exposing all sprawl coordination and branch-composition tools backed by `SprawlToolService`.
 */
export function createAgentMcpServer(
  service: SprawlToolService,
  context: ToolExecutionContext,
): McpServer {
  const server = new McpServer(
    {
      name: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    },
  )

  server.registerTool(
    'post_message',
    {
      description:
        'Post a message to a sprawl message board channel ("scoped", "children", "findings", "dead-ends", or "global"). Optionally address peers via `to` (agent IDs, "parent", "lead", "all") or inline `@agentId` / `@all` in `body`. On `#findings`, only the sender\'s parent, `a0`, and explicitly targeted/mentioned agents wake unless `@all` / `to: ["all"]` is used. Root lead `a0` may optionally post a `#findings` compaction checkpoint with `metadata: { kind: "findings_checkpoint", supersedesUpToMessageId, nonWake: true }`. When targeting `"dead-ends"`, optionally include structured `root_cause`, `evidence`, and `reopen_if` fields. When reporting falsification results, optionally include structured `verdict` ("FALSIFIED" | "SURVIVED" | "INCONCLUSIVE"), `repro_command`, and `evidence` fields.',
      inputSchema: postMessageInputSchema.shape,
    },
    async (args) =>
      runToolSafely(() =>
        service.postMessage(context, {
          channel: args.channel,
          body: args.body,
          ...(args.to !== undefined ? { to: args.to } : {}),
          ...(args.root_cause !== undefined ? { root_cause: args.root_cause } : {}),
          ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
          ...(args.reopen_if !== undefined ? { reopen_if: args.reopen_if } : {}),
          ...(args.verdict !== undefined ? { verdict: args.verdict } : {}),
          ...(args.repro_command !== undefined ? { repro_command: args.repro_command } : {}),
          ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
        }),
      ),
  )

  server.registerTool(
    'read_messages',
    {
      description:
        'Read messages from subscribed sprawl channels ("scoped", "children", "findings", "dead-ends", "global"). Defaults to unread_only=true and advances read watermarks atomically.',
      inputSchema: readMessagesInputSchema.shape,
    },
    async (args) =>
      runToolSafely(() =>
        service.readMessages(context, {
          ...(args.channel !== undefined ? { channel: args.channel } : {}),
          ...(args.unread_only !== undefined ? { unread_only: args.unread_only } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        }),
      ),
  )

  server.registerTool(
    'spawn_children',
    {
      description:
        'Recursively spawn 1 to maxBranch diverse specialist child agents under the calling agent. Choose the exact count (1..min(maxBranch, remainingBudget)) that genuinely fits the problem decomposition. Each child supports optional `kind` ("explorer" [default] | "falsifier" | "synthesizer"), `max_turns` (positive integer turn cap), `capability` (preferred pool profile capability tag, falling back to round-robin), `challenge_agent_id` (target branch for cross-vendor `falsifier` assignment, defaulting to `a0`), and `seed_elite_ids` (archive elite IDs to inject into the child\'s initial prompt and authorize for `inspect_branch`/`cherry_pick_branch` crossover/mutation). `falsifier` children automatically select a healthy profile from a different harness family than the challenged branch when available, run in an isolated worktree/sandbox, and disable `spawn_children`. Enforces the Diversity Contract (lexical + semantic paraphrase/file-target overlap guard, cross-tree #dead-ends guard, depth/agent caps). To intentionally reopen a prior dead-end whose reopen_if condition now holds, supply matching `override_dead_end_id` + non-empty `override_reason`; the parent yields to sleeping once its turn completes.',
      inputSchema: spawnChildrenInputSchema.shape,
    },
    async (args) =>
      runToolSafely(() => service.spawnChildren(context, { children: args.children })),
  )

  server.registerTool(
    'prune_branch',
    {
      description:
        'Prune a descendant branch (and its descendants) that reached a dead end. Only allowed for a parent targeting its own descendants. Posts a structured summary (with optional `root_cause`, `evidence`, and `reopen_if`) to #dead-ends.',
      inputSchema: pruneBranchInputSchema.shape,
    },
    async (args) =>
      runToolSafely(() =>
        service.pruneBranch(context, {
          child_agent_id: args.child_agent_id,
          reason: args.reason,
          ...(args.root_cause !== undefined ? { root_cause: args.root_cause } : {}),
          ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
          ...(args.reopen_if !== undefined ? { reopen_if: args.reopen_if } : {}),
        }),
      ),
  )

  server.registerTool(
    'complete_branch',
    {
      description:
        'Cleanly mark a finished specialist branch (and any non-terminal descendants) completed — distinct from prune_branch dead-ends. Automatically posts a compact Branch Fold outcome card (summary + optional `artifacts` + workspace diffstat in `worktree` or changed-file list in `sandbox`) to the parent\'s scoped channel (and `#findings` when `publish: true`, obeying targeted wakeup rules) and marks earlier raw `#cohort-*` chatter as folded so parent wake digests stay concise. Falsifier branches may include structured `verdict` ("FALSIFIED" | "SURVIVED" | "INCONCLUSIVE"), `repro_command`, and `evidence` fields. A depth >= 1 child may omit child_agent_id to self-complete; a parent may pass child_agent_id to retire a finished descendant track.',
      inputSchema: completeBranchInputSchema.shape,
    },
    async (args) =>
      runToolSafely(() =>
        service.completeBranch(context, {
          ...(args.child_agent_id !== undefined ? { child_agent_id: args.child_agent_id } : {}),
          ...(args.summary !== undefined ? { summary: args.summary } : {}),
          ...(args.artifacts !== undefined ? { artifacts: args.artifacts } : {}),
          ...(args.publish !== undefined ? { publish: args.publish } : {}),
          ...(args.verdict !== undefined ? { verdict: args.verdict } : {}),
          ...(args.repro_command !== undefined ? { repro_command: args.repro_command } : {}),
          ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
        }),
      ),
  )

  server.registerTool(
    'propose_solution',
    {
      description:
        'Submit a verified solution from the current agent workspace (or, for root lead a0, pass optional `source_agent_id` to promote a verified non-pruned child or Synthesizer branch workspace directly without copying changes into a0). For root lead a0, immediately accepts, promotes, and delivers the final result to the user; for specialist children, routes the deliverable to #findings to wake a0.',
      inputSchema: proposeSolutionInputSchema.shape,
    },
    async (args) =>
      runToolSafely(() =>
        service.proposeSolution(context, {
          summary: args.summary,
          ...(args.artifacts !== undefined ? { artifacts: args.artifacts } : {}),
          ...(args.source_agent_id !== undefined ? { source_agent_id: args.source_agent_id } : {}),
        }),
      ),
  )

  server.registerTool(
    'inspect_branch',
    {
      description:
        "Inspect a descendant branch's real edits/files (gated to root lead a0 or ancestor parents over descendants). In git worktree mode returns diffstat + bounded unified patch capturing uncommitted edits; in sandbox mode returns created/modified files + bounded UTF-8 text previews (skipping .sprawl-shared and binaries); in shared mode inspects declared artifacts and $SPRAWL_AGENT_SHARED_DIR.",
      inputSchema: inspectBranchInputSchema.shape,
    },
    async (args) =>
      runToolSafely(() =>
        service.inspectBranch(context, {
          agent_id: args.agent_id,
          ...(args.paths !== undefined ? { paths: args.paths } : {}),
          ...(args.stat_only !== undefined ? { stat_only: args.stat_only } : {}),
          ...(args.max_bytes !== undefined ? { max_bytes: args.max_bytes } : {}),
        }),
      ),
  )

  server.registerTool(
    'cherry_pick_branch',
    {
      description:
        'Safely compose changes from a descendant branch into your own workspace (gated to root lead a0 or ancestor parents over descendants). In git worktree mode performs an atomic git apply --check before applying so conflicts never dirty your worktree (returning conflicting paths/hunks); in sandbox mode copies files with atomic overwrite-conflict detection (pass overwrite=true to force overwrite); in shared mode copies from $SPRAWL_AGENT_SHARED_DIR or reports files already shared in place. Pass dry_run=true to check without mutating.',
      inputSchema: cherryPickBranchInputSchema.shape,
    },
    async (args) =>
      runToolSafely(() =>
        service.cherryPickBranch(context, {
          source_agent_id: args.source_agent_id,
          ...(args.paths !== undefined ? { paths: args.paths } : {}),
          ...(args.dry_run !== undefined ? { dry_run: args.dry_run } : {}),
          ...(args.overwrite !== undefined ? { overwrite: args.overwrite } : {}),
        }),
      ),
  )

  server.registerTool(
    'remember_fact',
    {
      description:
        'Persist an opt-in cross-run project memory entry into `.sprawl/memory.json` and synced `.sprawl/memory.md` (gated exclusively to Lead `a0` so children cannot pollute cross-run memory). Use `kind: "invariant"` for durable verified repo/domain facts or `kind: "dead_end"` for refuted approaches (with optional `root_cause`, `evidence`, `reopen_if`, and `paths`; referenced `paths` are SHA-256 fingerprinted so stale Dead Ends expire automatically on future Runs when those files change or are deleted).',
      inputSchema: rememberFactInputSchema.shape,
    },
    async (args) =>
      runToolSafely(() =>
        service.rememberFact(context, {
          kind: args.kind,
          summary: args.summary,
          ...(args.root_cause !== undefined ? { root_cause: args.root_cause } : {}),
          ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
          ...(args.reopen_if !== undefined ? { reopen_if: args.reopen_if } : {}),
          ...(args.paths !== undefined ? { paths: args.paths } : {}),
        }),
      ),
  )

  server.registerTool(
    'forget_fact',
    {
      description:
        'Remove a persisted cross-run project memory entry by `id` from `.sprawl/memory.json` and `.sprawl/memory.md` (gated exclusively to Lead `a0`).',
      inputSchema: forgetFactInputSchema.shape,
    },
    async (args) =>
      runToolSafely(() =>
        service.forgetFact(context, {
          id: args.id,
        }),
      ),
  )

  server.registerTool(
    'record_elite',
    {
      description:
        'Record or replace a niche-indexed top candidate Branch in the Run\'s Elite Archive (gated exclusively to Lead `a0`). Captures a git snapshot ref (`refs/sprawl/<runId>/<agentId>`) in `worktree` mode or records the workspace/shared path in `sandbox`/`shared` modes. Use distinct short `niche` labels (e.g., `"lock-free-ring"`, `"simd-vectorized"`, `"minimal-patch"`) with verified `evidence`, optional numeric `score`, and optional `parent_elite_ids` lineage so distinct approaches coexist across multi-cohort evolutionary synthesis.',
      inputSchema: recordEliteInputSchema.shape,
    },
    async (args) =>
      runToolSafely(() =>
        service.recordElite(context, {
          agent_id: args.agent_id,
          niche: args.niche,
          summary: args.summary,
          evidence: args.evidence,
          ...(args.score !== undefined ? { score: args.score } : {}),
          ...(args.parent_elite_ids !== undefined
            ? { parent_elite_ids: args.parent_elite_ids }
            : {}),
        }),
      ),
  )

  server.registerTool(
    'list_elites',
    {
      description:
        'List niche-indexed elites recorded for this Run (readable by Lead `a0` and child Agents), optionally filtered by `niche` and bounded by `limit`, returning harness, profile, verified evidence, score, snapshot ref, and parent lineage metadata.',
      inputSchema: listElitesInputSchema.shape,
    },
    async (args) =>
      runToolSafely(() =>
        service.listElites(context, {
          ...(args.niche !== undefined ? { niche: args.niche } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        }),
      ),
  )

  server.registerTool(
    'ask_user',
    {
      description:
        'Discretionary, Lead-only (`a0`) structured clarification tool. Use sparingly before fanning out expensive branches when a material requirement ambiguity, missing environment constraint, or high-impact scope choice requires human direction — never as a routine approval gate before `propose_solution`. Non-blocking: in interactive runs persists the pending question, surfaces a Question Card + `NEEDS INPUT` indicator in `[1] Chat`, and immediately returns `{ status: "waiting_for_user", question_id, message }` so you end your turn and resume automatically when the user replies; in `--headless` runs auto-proceeds immediately with `{ status: "headless_auto_proceed", question_id, assumption }`.',
      inputSchema: askUserInputSchema.shape,
    },
    async (args) =>
      runToolSafely(() =>
        service.askUser(context, {
          question: args.question,
          ...(args.context !== undefined ? { context: args.context } : {}),
          ...(args.options !== undefined ? { options: args.options } : {}),
          ...(args.default_if_headless !== undefined
            ? { default_if_headless: args.default_if_headless }
            : {}),
        }),
      ),
  )

  return server
}

/**
 * Connects a per-agent MCP server over stdio (for external harnesses using stdio MCP bridges).
 */
export async function connectStdioMcpServer(
  service: SprawlToolService,
  context: ToolExecutionContext,
  options: { readonly stdin?: Readable; readonly stdout?: Writable } = {},
): Promise<{
  readonly server: McpServer
  readonly transport: StdioServerTransport
  close(): Promise<void>
}> {
  const server = createAgentMcpServer(service, context)
  const transport = new StdioServerTransport(options.stdin, options.stdout)
  await server.connect(transport)
  return {
    server,
    transport,
    async close(): Promise<void> {
      await transport.close().catch(() => {})
      await server.close().catch(() => {})
    },
  }
}

export interface LocalMcpServerOptions {
  readonly service: SprawlToolService
  /** Default run ID used for `/mcp/agents/:agentId` and requests without an explicit runId. */
  readonly defaultRunId?: string
  /** Bind hostname. Defaults to `127.0.0.1` (loopback only). */
  readonly host?: string
  /** Bind port. Defaults to `0` (ephemeral OS-assigned port). */
  readonly port?: number
}

interface ParsedMcpRoute {
  readonly kind: 'health' | 'mcp' | 'not_found'
  readonly runId?: string
  readonly agentId?: string
}

function getHeaderString(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()]
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim()
  }
  if (Array.isArray(value) && value[0] && value[0].trim().length > 0) {
    return value[0].trim()
  }
  return undefined
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function parseRoute(req: IncomingMessage, defaultRunId: string | undefined): ParsedMcpRoute {
  const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
  const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/'

  if (pathname === '/health') {
    return { kind: 'health' }
  }

  // Pattern 1: /mcp/runs/:runId/agents/:agentId
  const runAgentMatch = /^\/mcp\/runs\/([^/]+)\/agents\/([^/]+)$/.exec(pathname)
  if (runAgentMatch?.[1] && runAgentMatch[2]) {
    return {
      kind: 'mcp',
      runId: decodeSegment(runAgentMatch[1]),
      agentId: decodeSegment(runAgentMatch[2]),
    }
  }

  // Pattern 2: /mcp/agents/:agentId
  const agentMatch = /^\/mcp\/agents\/([^/]+)$/.exec(pathname)
  if (agentMatch?.[1]) {
    const queryRunId = parsedUrl.searchParams.get('runId') ?? undefined
    const headerRunId = getHeaderString(req, 'x-sprawl-run-id')
    const runId = queryRunId ?? headerRunId ?? defaultRunId
    return {
      kind: 'mcp',
      ...(runId !== undefined ? { runId } : {}),
      agentId: decodeSegment(agentMatch[1]),
    }
  }

  // Pattern 3: /mcp (with query params or headers)
  if (pathname === '/mcp') {
    const runId =
      parsedUrl.searchParams.get('runId') ?? getHeaderString(req, 'x-sprawl-run-id') ?? defaultRunId
    const agentId =
      parsedUrl.searchParams.get('agentId') ?? getHeaderString(req, 'x-sprawl-agent-id')
    return {
      kind: 'mcp',
      ...(runId !== undefined ? { runId } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
    }
  }

  return { kind: 'not_found' }
}

function writeJsonResponse(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent) {
    return
  }
  const serialized = JSON.stringify(body)
  res.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(serialized),
    ...extraHeaders,
  })
  res.end(serialized)
}

interface ActiveRequestHandle {
  readonly server: McpServer
  readonly transport: StreamableHTTPServerTransport
}

/**
 * Local loopback Streamable HTTP MCP server bound to `127.0.0.1:0` by default.
 * Serves stateless per-request MCP sessions scoped cleanly to each agent's `(runId, agentId)`.
 */
export class LocalMcpServer implements AsyncDisposable {
  private readonly service: SprawlToolService
  private readonly defaultRunId: string | undefined
  private readonly requestedHost: string
  private readonly requestedPort: number
  private readonly activeHandles = new Set<ActiveRequestHandle>()

  private httpServer: Server | null = null
  private boundHost: string | null = null
  private boundPort: number | null = null
  private startPromise: Promise<this> | null = null
  private closePromise: Promise<void> | null = null
  private closing = false

  constructor(options: LocalMcpServerOptions) {
    this.service = options.service
    this.defaultRunId = options.defaultRunId
    this.requestedHost = options.host ?? '127.0.0.1'
    this.requestedPort = options.port ?? 0
  }

  get isListening(): boolean {
    return !this.closing && this.httpServer !== null && this.httpServer.listening
  }

  get host(): string {
    if (this.boundHost === null) {
      throw new Error('LocalMcpServer is not started yet')
    }
    return this.boundHost
  }

  get port(): number {
    if (this.boundPort === null) {
      throw new Error('LocalMcpServer is not started yet')
    }
    return this.boundPort
  }

  get baseUrl(): string {
    const formattedHost = this.host.includes(':') ? `[${this.host}]` : this.host
    return `http://${formattedHost}:${String(this.port)}`
  }

  getAgentEndpointUrl(agentId: string, runId?: string): string {
    const resolvedRunId = runId ?? this.defaultRunId
    if (resolvedRunId && resolvedRunId !== this.defaultRunId) {
      return `${this.baseUrl}/mcp/runs/${encodeURIComponent(resolvedRunId)}/agents/${encodeURIComponent(agentId)}`
    }
    return `${this.baseUrl}/mcp/agents/${encodeURIComponent(agentId)}`
  }

  async start(): Promise<this> {
    while (this.closePromise !== null) {
      await this.closePromise.catch(() => {})
    }
    if (this.httpServer !== null && !this.closing) {
      return this
    }
    if (this.startPromise !== null) {
      return this.startPromise
    }

    this.closing = false

    const pendingStart = (async () => {
      const server = createServer((req, res) => {
        void this.handleHttpRequest(req, res)
      })

      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server.off('listening', onListening)
          reject(error)
        }
        const onListening = () => {
          server.off('error', onError)
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(this.requestedPort, this.requestedHost)
      })

      if (this.closing) {
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections()
        })
        return this
      }

      const address = server.address()
      if (!address || typeof address === 'string') {
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections()
        })
        throw new Error('Failed to determine bound address for LocalMcpServer')
      }

      this.httpServer = server
      this.boundHost = address.address === '::' ? '127.0.0.1' : address.address
      this.boundPort = address.port
      return this
    })()

    this.startPromise = pendingStart
    try {
      return await pendingStart
    } finally {
      if (this.startPromise === pendingStart) {
        this.startPromise = null
      }
    }
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (this.closing) {
        writeJsonResponse(res, 503, {
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: 'Server is shutting down.',
          },
          id: null,
        })
        return
      }

      const route = parseRoute(req, this.defaultRunId)

      if (route.kind === 'health') {
        if (req.method !== 'GET') {
          writeJsonResponse(res, 405, { error: 'Method not allowed' }, { allow: 'GET' })
          return
        }
        writeJsonResponse(res, 200, {
          status: 'ok',
          ...(this.defaultRunId ? { runId: this.defaultRunId } : {}),
        })
        return
      }

      if (route.kind === 'not_found') {
        writeJsonResponse(res, 404, {
          jsonrpc: '2.0',
          error: { code: -32004, message: 'Not found' },
          id: null,
        })
        return
      }

      if (req.method === 'GET' || req.method === 'DELETE') {
        writeJsonResponse(
          res,
          405,
          {
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: 'Method not allowed on stateless Streamable HTTP MCP endpoint.',
            },
            id: null,
          },
          { allow: 'POST' },
        )
        return
      }

      if (req.method !== 'POST') {
        writeJsonResponse(
          res,
          405,
          {
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Method not allowed.' },
            id: null,
          },
          { allow: 'POST' },
        )
        return
      }

      if (!route.runId || !route.agentId) {
        writeJsonResponse(res, 400, {
          jsonrpc: '2.0',
          error: {
            code: -32602,
            message:
              'Missing runId or agentId. Connect via /mcp/agents/<agentId>, /mcp/runs/<runId>/agents/<agentId>, or pass runId & agentId query/header parameters.',
          },
          id: null,
        })
        return
      }

      const mcpServer = createAgentMcpServer(this.service, {
        runId: route.runId,
        agentId: route.agentId,
      })
      const transport = new StreamableHTTPServerTransport({
        enableJsonResponse: true,
      })

      const handle: ActiveRequestHandle = { server: mcpServer, transport }
      this.activeHandles.add(handle)

      try {
        await mcpServer.connect(transport)
        await transport.handleRequest(req, res)
      } finally {
        this.activeHandles.delete(handle)
        await transport.close().catch(() => {})
        await mcpServer.close().catch(() => {})
      }
    } catch (error) {
      writeJsonResponse(res, 500, {
        jsonrpc: '2.0',
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : 'Internal server error',
        },
        id: null,
      })
    }
  }

  async close(): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise
    }

    const inFlightStart = this.startPromise
    if (this.httpServer === null && inFlightStart === null) {
      this.closing = false
      return
    }

    this.closing = true

    const pendingClose = (async () => {
      try {
        if (inFlightStart !== null) {
          await inFlightStart.catch(() => {})
        }

        const server = this.httpServer
        if (server === null) {
          return
        }

        const pendingCloses: Promise<void>[] = []
        for (const handle of this.activeHandles) {
          pendingCloses.push(handle.transport.close().catch(() => {}))
          pendingCloses.push(handle.server.close().catch(() => {}))
        }
        this.activeHandles.clear()
        await Promise.all(pendingCloses)

        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) {
              reject(error)
              return
            }
            resolve()
          })
          server.closeAllConnections()
        })
      } finally {
        this.httpServer = null
        this.boundHost = null
        this.boundPort = null
        this.closing = false
        this.closePromise = null
      }
    })()

    this.closePromise = pendingClose
    return pendingClose
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}

export async function startLocalMcpServer(options: LocalMcpServerOptions): Promise<LocalMcpServer> {
  const server = new LocalMcpServer(options)
  return server.start()
}
