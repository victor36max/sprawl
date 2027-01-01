import { existsSync } from 'node:fs'
import {
  McpToolError,
  normalizeMcpToolError,
  postMessageInputSchema,
  SprawlToolService,
  spawnChildrenInputSchema,
  type CompleteBranchToolResult,
  type PostMessageToolResult,
  type ProposeSolutionToolResult,
  type PruneBranchToolResult,
  type ReadMessagesToolResult,
  type SpawnChildrenToolResult,
  type SprawlToolCallbacks,
  type ToolExecutionContext,
} from '@/mcp/index'
import { allocateChildAgentId } from '@/orchestrator/controls'
import { readUnhealthyProfilesFromStore } from '@/orchestrator/profile-health'
import { SprawlStore } from '@/store/index'
import packageJson from '../../package.json' with { type: 'json' }

export const CTL_NAME = 'sprawl-ctl'
export const CTL_VERSION = packageJson.version

export interface CtlResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export interface CtlIo {
  readonly stdout?: Pick<NodeJS.WriteStream, 'write'>
  readonly stderr?: Pick<NodeJS.WriteStream, 'write'>
}

export interface RunCtlOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly callbacks?: SprawlToolCallbacks
}

interface ParsedFlags {
  readonly booleans: ReadonlyMap<string, boolean>
  readonly singles: ReadonlyMap<string, string>
  readonly lists: ReadonlyMap<string, readonly string[]>
  readonly positionals: readonly string[]
}

const VALUE_FLAGS = new Set([
  'channel',
  'body',
  'metadata',
  'root-cause',
  'evidence',
  'reopen-if',
  'limit',
  'children',
  'child',
  'child-agent-id',
  'reason',
  'summary',
  'run-id',
  'agent-id',
  'db-path',
])

const MULTI_VALUE_FLAGS = new Set(['artifacts', 'to'])

const BOOLEAN_FLAGS = new Set(['json', 'unread-only', 'all', 'help', 'version'])

export function formatCtlHelp(): string {
  return [
    `${CTL_NAME} ${CTL_VERSION} — CLI fallback mirroring sprawl MCP coordination tools`,
    '',
    'Usage:',
    '  sprawl-ctl post-message --channel <scoped|children|findings|dead-ends|global> --body "<text>" [--to <target...>] [--root-cause "<text>"] [--evidence "<text>"] [--reopen-if "<text>"] [--metadata \'<json>\'] [--json]',
    '  sprawl-ctl read-messages [--channel <name>] [--unread-only | --all] [--limit <N>] [--json]',
    "  sprawl-ctl spawn-children --children '<json-array>' [--json]  (choose 1..maxBranch distinct children)",
    '  sprawl-ctl prune-branch --child <agent-id> --reason "<text>" [--root-cause "<text>"] [--evidence "<text>"] [--reopen-if "<text>"] [--json]',
    '  sprawl-ctl complete-branch [--child <agent-id>] [--summary "<text>"] [--json]',
    '  sprawl-ctl propose-solution --summary "<text>" [--artifacts <paths...>] [--json]',
    '',
    'Environment:',
    '  SPRAWL_RUN_ID     Run identifier (or --run-id <id>)',
    '  SPRAWL_AGENT_ID   Calling agent identifier (or --agent-id <id>)',
    '  SPRAWL_DB_PATH    Path to run state.db (or --db-path <path>)',
    '',
    'Options:',
    '  --json            Emit machine-readable JSON output',
    '  -h, --help        Show this help message',
    '  -v, --version     Show version information',
  ].join('\n')
}

function parseBooleanLiteral(raw: string, flagName: string): boolean {
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false
  }
  throw new McpToolError(
    'INVALID_INPUT',
    `Invalid boolean value "${raw}" for --${flagName}. Expected true or false.`,
  )
}

function parseFlags(args: readonly string[]): ParsedFlags {
  const booleans = new Map<string, boolean>()
  const singles = new Map<string, string>()
  const lists = new Map<string, string[]>()
  const positionals: string[] = []

  let i = 0
  while (i < args.length) {
    const token = args[i]
    if (token === undefined) {
      break
    }

    if (token === '-h') {
      booleans.set('help', true)
      i += 1
      continue
    }
    if (token === '-v') {
      booleans.set('version', true)
      i += 1
      continue
    }

    if (!token.startsWith('--')) {
      positionals.push(token)
      i += 1
      continue
    }

    const withoutPrefix = token.slice(2)
    const eqIndex = withoutPrefix.indexOf('=')
    const flagName = eqIndex >= 0 ? withoutPrefix.slice(0, eqIndex) : withoutPrefix
    const inlineValue = eqIndex >= 0 ? withoutPrefix.slice(eqIndex + 1) : undefined

    if (BOOLEAN_FLAGS.has(flagName)) {
      booleans.set(
        flagName,
        inlineValue !== undefined ? parseBooleanLiteral(inlineValue, flagName) : true,
      )
      i += 1
      continue
    }

    if (VALUE_FLAGS.has(flagName)) {
      if (inlineValue !== undefined) {
        singles.set(flagName, inlineValue)
        i += 1
        continue
      }
      const next = args[i + 1]
      if (next === undefined) {
        throw new McpToolError('INVALID_INPUT', `Missing value for flag --${flagName}`)
      }
      singles.set(flagName, next)
      i += 2
      continue
    }

    if (MULTI_VALUE_FLAGS.has(flagName)) {
      const existing = lists.get(flagName) ?? []
      if (inlineValue !== undefined) {
        existing.push(inlineValue)
        lists.set(flagName, existing)
        i += 1
        continue
      }
      i += 1
      let consumed = 0
      while (i < args.length) {
        const next = args[i]
        if (next === undefined || next.startsWith('--') || next === '-h' || next === '-v') {
          break
        }
        existing.push(next)
        consumed += 1
        i += 1
      }
      if (consumed === 0) {
        throw new McpToolError('INVALID_INPUT', `Missing value(s) for flag --${flagName}`)
      }
      lists.set(flagName, existing)
      continue
    }

    throw new McpToolError('INVALID_INPUT', `Unknown option: --${flagName}`)
  }

  return { booleans, singles, lists, positionals }
}

function resolveRequiredContext(
  flags: ParsedFlags,
  env: Readonly<Record<string, string | undefined>>,
): { readonly context: ToolExecutionContext; readonly dbPath: string } {
  const runId = (flags.singles.get('run-id') ?? env['SPRAWL_RUN_ID'] ?? '').trim()
  const agentId = (flags.singles.get('agent-id') ?? env['SPRAWL_AGENT_ID'] ?? '').trim()
  const dbPath = (flags.singles.get('db-path') ?? env['SPRAWL_DB_PATH'] ?? '').trim()

  const missing: string[] = []
  if (runId.length === 0) missing.push('SPRAWL_RUN_ID')
  if (agentId.length === 0) missing.push('SPRAWL_AGENT_ID')
  if (dbPath.length === 0) missing.push('SPRAWL_DB_PATH')

  if (missing.length > 0) {
    throw new McpToolError(
      'INVALID_INPUT',
      `Missing required environment variable(s): ${missing.join(', ')}`,
      { missingEnv: missing },
    )
  }

  if (dbPath !== ':memory:' && !existsSync(dbPath)) {
    throw new McpToolError(
      'NOT_FOUND',
      `Database file does not exist at SPRAWL_DB_PATH="${dbPath}"`,
      {
        dbPath,
      },
    )
  }

  return {
    context: { runId, agentId },
    dbPath,
  }
}

type CtlCommandOutput =
  | { readonly kind: 'post-message'; readonly result: PostMessageToolResult }
  | { readonly kind: 'read-messages'; readonly result: ReadMessagesToolResult }
  | { readonly kind: 'spawn-children'; readonly result: SpawnChildrenToolResult }
  | { readonly kind: 'prune-branch'; readonly result: PruneBranchToolResult }
  | { readonly kind: 'complete-branch'; readonly result: CompleteBranchToolResult }
  | { readonly kind: 'propose-solution'; readonly result: ProposeSolutionToolResult }

function formatZodIssues(
  issues: readonly { path: readonly PropertyKey[]; message: string }[],
): string {
  return issues
    .map((issue) => {
      const path = issue.path.map(String).join('.')
      return path.length > 0 ? `${path}: ${issue.message}` : issue.message
    })
    .join('; ')
}

function parseJsonArg(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new McpToolError(
      'INVALID_INPUT',
      `Invalid JSON for ${label}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function formatSuccessOutput(output: CtlCommandOutput, asJson: boolean): string {
  if (asJson) {
    return `${JSON.stringify({ ok: true, ...output.result })}\n`
  }

  switch (output.kind) {
    case 'post-message': {
      const { result } = output
      return `Posted message #${String(result.message.id)} to ${result.channel.name} (${result.channel.kind})\n`
    }
    case 'read-messages': {
      const { result } = output
      if (result.messages.length === 0) {
        return 'No messages.\n'
      }
      return `${result.messages
        .map(
          (msg) =>
            `[#${String(msg.id)} ${msg.channelName}] ${msg.senderLabel} (${msg.createdAt}): ${msg.body}`,
        )
        .join('\n')}\n`
    }
    case 'spawn-children': {
      const { result } = output
      const childSummary = result.children
        .map(
          (child) => `  - ${child.id} [${child.profileName}/${child.harness}] ${child.hypothesis}`,
        )
        .join('\n')
      return `Spawned ${String(result.children.length)} children in ${result.scopedChannel.name} (remaining budget: ${String(result.remainingAgentBudget)}):\n${childSummary}\n`
    }
    case 'prune-branch': {
      const { result } = output
      if (result.alreadyPruned || result.deadEndsMessage === null) {
        return `Branch ${result.targetAgentId} was already pruned (0 active agents affected).\n`
      }
      return `Pruned ${result.targetAgentId} (${String(result.prunedAgents.length)} agent(s) marked pruned); logged summary #${String(result.deadEndsMessage.id)} to #dead-ends.\n`
    }
    case 'complete-branch': {
      const { result } = output
      if (result.alreadyCompleted) {
        return `Branch ${result.targetAgentId} was already completed (0 active agents affected).\n`
      }
      return `Completed ${result.targetAgentId} (${String(result.completedAgents.length)} agent(s) marked completed; findings and workspace preserved).\n`
    }
    case 'propose-solution': {
      const { result } = output
      return `Recorded proposal ${result.proposal.id} for agent ${result.proposal.agentId}.\n`
    }
    default: {
      const exhaustiveCheck: never = output
      return `${JSON.stringify(exhaustiveCheck)}\n`
    }
  }
}

function formatErrorResult(error: unknown, asJson: boolean): CtlResult {
  const normalized = normalizeMcpToolError(error)

  if (asJson) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `${JSON.stringify({ ok: false, error: normalized.toJSON() })}\n`,
    }
  }

  return {
    exitCode: 1,
    stdout: '',
    stderr: `Error [${normalized.code}]: ${normalized.message}\n`,
  }
}

export async function runCtl(
  argv: readonly string[],
  options: RunCtlOptions = {},
): Promise<CtlResult> {
  const env = options.env ?? process.env
  const wantsJson = argv.includes('--json') || argv.includes('--json=true')

  const command = argv[0]
  if (command === undefined || command === '--help' || command === '-h') {
    return {
      exitCode: 0,
      stdout: `${formatCtlHelp()}\n`,
      stderr: '',
    }
  }

  if (command === '--version' || command === '-v') {
    return {
      exitCode: 0,
      stdout: `${CTL_NAME} ${CTL_VERSION}\n`,
      stderr: '',
    }
  }

  let flags: ParsedFlags
  try {
    flags = parseFlags(argv.slice(1))
  } catch (error) {
    return formatErrorResult(error, wantsJson)
  }

  if (flags.booleans.get('help')) {
    return {
      exitCode: 0,
      stdout: `${formatCtlHelp()}\n`,
      stderr: '',
    }
  }

  if (flags.booleans.get('version')) {
    return {
      exitCode: 0,
      stdout: `${CTL_NAME} ${CTL_VERSION}\n`,
      stderr: '',
    }
  }

  const asJson = flags.booleans.get('json') ?? false

  const validCommands = new Set([
    'post-message',
    'read-messages',
    'spawn-children',
    'prune-branch',
    'complete-branch',
    'propose-solution',
  ])

  if (!validCommands.has(command)) {
    return formatErrorResult(
      new McpToolError(
        'INVALID_INPUT',
        `Unknown command: "${command}". Run "${CTL_NAME} --help" for usage.`,
      ),
      asJson,
    )
  }

  if (flags.positionals.length > 0) {
    return formatErrorResult(
      new McpToolError(
        'INVALID_INPUT',
        `Unexpected positional argument(s): ${flags.positionals.join(', ')}`,
      ),
      asJson,
    )
  }

  let resolved: { readonly context: ToolExecutionContext; readonly dbPath: string }
  try {
    resolved = resolveRequiredContext(flags, env)
  } catch (error) {
    return formatErrorResult(error, asJson)
  }

  let store: SprawlStore | null = null
  try {
    store = SprawlStore.open(resolved.dbPath)
    const activeStore = store
    const service = new SprawlToolService({
      store: activeStore,
      getUnhealthyProfiles: () =>
        readUnhealthyProfilesFromStore(activeStore, resolved.context.runId),
      childIdFactory: (parent, index) => allocateChildAgentId(activeStore, parent, index),
      ...(options.callbacks ? { callbacks: options.callbacks } : {}),
    })

    let output: CtlCommandOutput

    switch (command) {
      case 'post-message': {
        const rawChannel = flags.singles.get('channel')
        const body = flags.singles.get('body')
        if (!rawChannel) {
          throw new McpToolError('INVALID_INPUT', 'post-message requires --channel <name>')
        }
        if (body === undefined) {
          throw new McpToolError('INVALID_INPUT', 'post-message requires --body "<text>"')
        }
        const rawMetadata = flags.singles.get('metadata')
        const parsedMeta =
          rawMetadata !== undefined ? parseJsonArg(rawMetadata, '--metadata') : undefined
        const rawToList = flags.lists.get('to')
        let toTargets: string[] | undefined
        if (rawToList !== undefined) {
          toTargets = rawToList
            .flatMap((entry) => entry.split(','))
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0)
          if (toTargets.length === 0) {
            throw new McpToolError(
              'INVALID_INPUT',
              'post-message --to requires at least one target',
            )
          }
        }

        const rootCause = flags.singles.get('root-cause')
        const evidence = flags.singles.get('evidence')
        const reopenIf = flags.singles.get('reopen-if')

        const validated = postMessageInputSchema.safeParse({
          channel: rawChannel,
          body,
          ...(toTargets !== undefined ? { to: toTargets } : {}),
          ...(rootCause !== undefined ? { root_cause: rootCause } : {}),
          ...(evidence !== undefined ? { evidence } : {}),
          ...(reopenIf !== undefined ? { reopen_if: reopenIf } : {}),
          ...(parsedMeta !== undefined ? { metadata: parsedMeta } : {}),
        })
        if (!validated.success) {
          throw new McpToolError('INVALID_INPUT', formatZodIssues(validated.error.issues))
        }

        const result = await service.postMessage(resolved.context, validated.data)
        output = { kind: 'post-message', result }
        break
      }

      case 'read-messages': {
        const channel = flags.singles.get('channel')
        const rawLimit = flags.singles.get('limit')
        let limit: number | undefined
        if (rawLimit !== undefined) {
          const parsed = Number(rawLimit)
          if (!Number.isInteger(parsed) || parsed <= 0) {
            throw new McpToolError(
              'INVALID_INPUT',
              `--limit must be a positive integer, received "${rawLimit}"`,
            )
          }
          limit = parsed
        }

        const allFlag = flags.booleans.get('all')
        const unreadOnlyFlag = flags.booleans.get('unread-only')
        const unreadOnly = allFlag ? false : (unreadOnlyFlag ?? true)

        const result = service.readMessages(resolved.context, {
          ...(channel !== undefined ? { channel } : {}),
          unread_only: unreadOnly,
          ...(limit !== undefined ? { limit } : {}),
        })
        output = { kind: 'read-messages', result }
        break
      }

      case 'spawn-children': {
        const rawChildren = flags.singles.get('children')
        if (rawChildren === undefined) {
          throw new McpToolError(
            'INVALID_INPUT',
            "spawn-children requires --children '<json-array>'",
          )
        }
        const parsedRaw = parseJsonArg(rawChildren, '--children')
        const validated = spawnChildrenInputSchema.safeParse({ children: parsedRaw })
        if (!validated.success) {
          throw new McpToolError('INVALID_INPUT', formatZodIssues(validated.error.issues))
        }
        const result = await service.spawnChildren(resolved.context, validated.data)
        output = { kind: 'spawn-children', result }
        break
      }

      case 'prune-branch': {
        const childAgentId = flags.singles.get('child') ?? flags.singles.get('child-agent-id')
        const reason = flags.singles.get('reason')
        const rootCause = flags.singles.get('root-cause')
        const evidence = flags.singles.get('evidence')
        const reopenIf = flags.singles.get('reopen-if')
        if (!childAgentId) {
          throw new McpToolError('INVALID_INPUT', 'prune-branch requires --child <agent-id>')
        }
        if (reason === undefined) {
          throw new McpToolError('INVALID_INPUT', 'prune-branch requires --reason "<text>"')
        }
        const result = await service.pruneBranch(resolved.context, {
          child_agent_id: childAgentId,
          reason,
          ...(rootCause !== undefined ? { root_cause: rootCause } : {}),
          ...(evidence !== undefined ? { evidence } : {}),
          ...(reopenIf !== undefined ? { reopen_if: reopenIf } : {}),
        })
        output = { kind: 'prune-branch', result }
        break
      }

      case 'complete-branch': {
        const childAgentId = flags.singles.get('child') ?? flags.singles.get('child-agent-id')
        const summary = flags.singles.get('summary')
        const result = await service.completeBranch(resolved.context, {
          ...(childAgentId !== undefined ? { child_agent_id: childAgentId } : {}),
          ...(summary !== undefined ? { summary } : {}),
        })
        output = { kind: 'complete-branch', result }
        break
      }

      case 'propose-solution': {
        const summary = flags.singles.get('summary')
        if (summary === undefined) {
          throw new McpToolError('INVALID_INPUT', 'propose-solution requires --summary "<text>"')
        }
        const artifacts = flags.lists.get('artifacts')
        const result = await service.proposeSolution(resolved.context, {
          summary,
          ...(artifacts !== undefined ? { artifacts: [...artifacts] } : {}),
        })
        output = { kind: 'propose-solution', result }
        break
      }

      default:
        throw new McpToolError('INVALID_INPUT', `Unknown command: "${command}"`)
    }

    return {
      exitCode: 0,
      stdout: formatSuccessOutput(output, asJson),
      stderr: '',
    }
  } catch (error) {
    return formatErrorResult(error, asJson)
  } finally {
    store?.close()
  }
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  io: CtlIo = {},
  options: RunCtlOptions = {},
): Promise<number> {
  const stdout = io.stdout ?? process.stdout
  const stderr = io.stderr ?? process.stderr
  const result = await runCtl(argv, options)

  if (result.stdout.length > 0) {
    stdout.write(result.stdout)
  }
  if (result.stderr.length > 0) {
    stderr.write(result.stderr)
  }

  return result.exitCode
}
