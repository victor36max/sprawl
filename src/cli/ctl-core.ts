import { existsSync } from 'node:fs'
import {
  askUserInputSchema,
  completeBranchInputSchema,
  forgetFactInputSchema,
  formatZodIssues,
  listElitesInputSchema,
  listMemoryInputSchema,
  McpToolError,
  normalizeMcpToolError,
  postMessageInputSchema,
  recordEliteInputSchema,
  rememberFactInputSchema,
  SprawlToolService,
  spawnChildrenInputSchema,
  type AskUserToolResult,
  type CherryPickBranchToolResult,
  type CompleteBranchToolResult,
  type ForgetFactToolInput,
  type ForgetFactToolResult,
  type InspectBranchToolResult,
  type ListElitesToolResult,
  type ListMemoryToolInput,
  type ListMemoryToolResult,
  type PostMessageToolResult,
  type ProposeSolutionToolResult,
  type PruneBranchToolResult,
  type ReadMessagesToolResult,
  type RecordEliteToolResult,
  type RememberFactToolInput,
  type RememberFactToolResult,
  type SpawnChildrenToolResult,
  type SprawlToolCallbacks,
  type ToolExecutionContext,
} from '@/mcp/index'
import { normalizeStoreError } from '@/mcp/tool-helpers'
import { allocateChildAgentId } from '@/orchestrator/controls'
import { readUnhealthyProfilesFromStore } from '@/orchestrator/profile-health'
import {
  findGitRoot,
  forgetProjectFact,
  loadProjectMemory,
  rememberProjectFact,
  SprawlStore,
} from '@/store/index'
import { runGit } from '@/workspace/git'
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
  readonly cwd?: string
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
  'verdict',
  'repro-command',
  'limit',
  'children',
  'child',
  'child-agent-id',
  'target',
  'branch',
  'source',
  'source-agent',
  'source-agent-id',
  'max-bytes',
  'reason',
  'summary',
  'kind',
  'id',
  'niche',
  'score',
  'elite-agent',
  'question',
  'context',
  'options',
  'default-if-headless',
  'root',
  'run-id',
  'agent-id',
  'db-path',
])

const MULTI_VALUE_FLAGS = new Set(['artifacts', 'to', 'paths', 'parent-elite-ids', 'parents'])

const BOOLEAN_FLAGS = new Set([
  'json',
  'unread-only',
  'all',
  'publish',
  'stat-only',
  'dry-run',
  'overwrite',
  'include-expired',
  'help',
  'version',
])

export function formatCtlHelp(): string {
  return [
    `${CTL_NAME} ${CTL_VERSION} — CLI fallback mirroring sprawl MCP coordination tools`,
    '',
    'Usage:',
    '  sprawl-ctl post-message --channel <scoped|children|findings|dead-ends|global> --body "<text>" [--to <target...>] [--root-cause "<text>"] [--evidence "<text>"] [--reopen-if "<text>"] [--verdict <FALSIFIED|SURVIVED|INCONCLUSIVE>] [--repro-command "<cmd>"] [--metadata \'<json>\'] [--json]',
    '  sprawl-ctl read-messages [--channel <name>] [--unread-only | --all] [--limit <N>] [--json]',
    "  sprawl-ctl spawn-children --children '<json-array>' [--json]  (choose 1..maxBranch distinct children)",
    '  sprawl-ctl prune-branch --child <agent-id> --reason "<text>" [--root-cause "<text>"] [--evidence "<text>"] [--reopen-if "<text>"] [--json]',
    '  sprawl-ctl complete-branch [--child <agent-id>] [--summary "<text>"] [--artifacts <paths...>] [--publish] [--verdict <FALSIFIED|SURVIVED|INCONCLUSIVE>] [--repro-command "<cmd>"] [--evidence "<text>"] [--json]',
    '  sprawl-ctl propose-solution --summary "<text>" [--artifacts <paths...>] [--source-agent <agent-id>] [--json]',
    '  sprawl-ctl inspect-branch --child <agent-id> [--paths <paths...>] [--stat-only] [--max-bytes <N>] [--json]',
    '  sprawl-ctl cherry-pick-branch --source <agent-id> [--paths <paths...>] [--dry-run] [--overwrite] [--json]',
    '  sprawl-ctl remember-fact --kind <invariant|dead_end> --summary "<text>" [--root-cause "<text>"] [--evidence "<text>"] [--reopen-if "<text>"] [--paths <paths...>] [--root <dir>] [--json]',
    '  sprawl-ctl forget-fact --id <fact-id> [--root <dir>] [--json]',
    '  sprawl-ctl list-memory [--include-expired] [--root <dir>] [--json]',
    '  sprawl-ctl record-elite --child <agent-id> --niche "<label>" --summary "<text>" --evidence "<text>" [--score <num>] [--parent-elite-ids <ids...>] [--json]',
    '  sprawl-ctl list-elites [--niche "<label>"] [--limit <N>] [--json]',
    '  sprawl-ctl ask-user --question "<text>" [--context "<text>"] [--options \'<json-array>\'] [--default-if-headless "<text>"] [--json]',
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
  | { readonly kind: 'inspect-branch'; readonly result: InspectBranchToolResult }
  | { readonly kind: 'cherry-pick-branch'; readonly result: CherryPickBranchToolResult }
  | { readonly kind: 'remember-fact'; readonly result: RememberFactToolResult }
  | { readonly kind: 'forget-fact'; readonly result: ForgetFactToolResult }
  | { readonly kind: 'list-memory'; readonly result: ListMemoryToolResult }
  | { readonly kind: 'record-elite'; readonly result: RecordEliteToolResult }
  | { readonly kind: 'list-elites'; readonly result: ListElitesToolResult }
  | { readonly kind: 'ask-user'; readonly result: AskUserToolResult }

function parseCommaSeparatedPathsFlag(
  rawPaths: readonly string[] | undefined,
): string[] | undefined {
  if (rawPaths === undefined) {
    return undefined
  }
  const parsed = rawPaths
    .flatMap((entry) => entry.split(','))
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  return parsed.length > 0 ? parsed : undefined
}

function parseRememberFactFlags(flags: ParsedFlags): RememberFactToolInput {
  const rawKind = flags.singles.get('kind')
  const summary = flags.singles.get('summary')
  if (!rawKind) {
    throw new McpToolError('INVALID_INPUT', 'remember-fact requires --kind <invariant|dead_end>')
  }
  if (summary === undefined) {
    throw new McpToolError('INVALID_INPUT', 'remember-fact requires --summary "<text>"')
  }
  const rootCause = flags.singles.get('root-cause')
  const evidence = flags.singles.get('evidence')
  const reopenIf = flags.singles.get('reopen-if')
  const paths = parseCommaSeparatedPathsFlag(flags.lists.get('paths'))
  const validated = rememberFactInputSchema.safeParse({
    kind: rawKind,
    summary,
    ...(rootCause !== undefined ? { root_cause: rootCause } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
    ...(reopenIf !== undefined ? { reopen_if: reopenIf } : {}),
    ...(paths !== undefined ? { paths } : {}),
  })
  if (!validated.success) {
    throw new McpToolError('INVALID_INPUT', formatZodIssues(validated.error.issues))
  }
  return validated.data
}

function parseForgetFactFlags(flags: ParsedFlags): ForgetFactToolInput {
  const id = flags.singles.get('id')
  if (!id) {
    throw new McpToolError('INVALID_INPUT', 'forget-fact requires --id <fact-id>')
  }
  const validated = forgetFactInputSchema.safeParse({ id })
  if (!validated.success) {
    throw new McpToolError('INVALID_INPUT', formatZodIssues(validated.error.issues))
  }
  return validated.data
}

function parseListMemoryFlags(flags: ParsedFlags): ListMemoryToolInput {
  const includeExpired = flags.booleans.get('include-expired')
  const validated = listMemoryInputSchema.safeParse(
    includeExpired !== undefined ? { include_expired: includeExpired } : {},
  )
  if (!validated.success) {
    throw new McpToolError('INVALID_INPUT', formatZodIssues(validated.error.issues))
  }
  return validated.data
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
      const lines = [
        `Spawned ${String(result.children.length)} children in ${result.scopedChannel.name} (remaining budget: ${String(result.remainingAgentBudget)}):`,
        ...result.children.map(
          (child) => `  - ${child.id} [${child.profileName}/${child.harness}] ${child.hypothesis}`,
        ),
      ]
      if (result.diversityWarnings !== undefined && result.diversityWarnings.length > 0) {
        lines.push('Diversity warnings:')
        for (const warning of result.diversityWarnings) {
          lines.push(`  ! ${warning.message}`)
        }
      }
      return `${lines.join('\n')}\n`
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
      const extras: string[] = []
      if (result.foldMessage !== null) {
        extras.push(`fold #${String(result.foldMessage.id)}`)
      }
      if (result.publishedFindingsMessage !== null) {
        extras.push(`published #${String(result.publishedFindingsMessage.id)} to #findings`)
      }
      const extraSuffix = extras.length > 0 ? ` [${extras.join(', ')}]` : ''
      return `Completed ${result.targetAgentId} (${String(result.completedAgents.length)} agent(s) marked completed; findings and workspace preserved)${extraSuffix}.\n`
    }
    case 'propose-solution': {
      const { result } = output
      const sourcePart =
        result.proposal.sourceAgentId !== null
          ? ` (promoting source branch ${result.proposal.sourceAgentId})`
          : ''
      return `Recorded proposal ${result.proposal.id} for agent ${result.proposal.agentId}${sourcePart}.\n`
    }
    case 'inspect-branch': {
      const { result } = output
      if (result.workspaceMode === 'worktree') {
        const header = `Branch ${result.agentId} (worktree): ${String(result.diffStats.filesChanged)} file(s), +${String(result.diffStats.insertions)}/-${String(result.diffStats.deletions)}`
        const lines = [header]
        for (const file of result.diffStats.changedFiles) {
          lines.push(`  - ${file}`)
        }
        if (result.patch !== null && result.patch.length > 0) {
          lines.push('', result.patch)
          if (result.truncated) {
            lines.push(
              `...[truncated at ${String(Buffer.byteLength(result.patch, 'utf8'))}/${String(result.totalBytes)} bytes]`,
            )
          }
        }
        return `${lines.join('\n')}\n`
      }
      const header = `Branch ${result.agentId} (${result.workspaceMode}): ${String(result.files.length)} file(s)`
      const lines = [header]
      for (const file of result.files) {
        const lineInfo = file.lineCount !== null ? `, ${String(file.lineCount)} lines` : ', binary'
        const tag = 'status' in file ? file.status : file.source
        lines.push(`  - ${file.path} [${tag}] (${String(file.sizeBytes)} B${lineInfo})`)
      }
      for (const preview of result.previews) {
        lines.push('', `--- ${preview.path} ---`, preview.content)
      }
      return `${lines.join('\n')}\n`
    }
    case 'cherry-pick-branch': {
      const { result } = output
      const lines = [result.message]
      if (result.conflict && result.conflictingPaths.length > 0) {
        lines.push(`Conflicting paths: ${result.conflictingPaths.join(', ')}`)
      }
      if (result.conflict && result.conflictingHunks.length > 0) {
        for (const hunk of result.conflictingHunks) {
          lines.push(`  - ${hunk}`)
        }
      }
      if (result.appliedPaths.length > 0) {
        lines.push(`Paths: ${result.appliedPaths.join(', ')}`)
      }
      return `${lines.join('\n')}\n`
    }
    case 'remember-fact': {
      const { result } = output
      const title =
        result.entry.kind === 'invariant' ? result.entry.summary : result.entry.hypothesis
      const suffix = result.deduplicated ? ' (updated existing)' : ''
      return `Remembered ${result.entry.kind} ${result.entry.id}${suffix}: ${title}\n`
    }
    case 'forget-fact': {
      const { result } = output
      const title =
        result.removed.kind === 'invariant' ? result.removed.summary : result.removed.hypothesis
      return `Forgot ${result.removed.kind} ${result.removed.id}: ${title}\n`
    }
    case 'list-memory': {
      const { result } = output
      if (!result.exists || result.entries.length === 0) {
        return 'No project memory entries.\n'
      }
      const lines = result.entries.map((entry) => {
        if (entry.kind === 'invariant') {
          const pathPart =
            entry.paths !== undefined && entry.paths.length > 0
              ? ` [paths: ${entry.paths.join(', ')}]`
              : ''
          return `[${entry.id} · invariant] ${entry.summary}${pathPart}`
        }
        const statusPart = entry.status === 'expired' ? ' · expired' : ''
        const pathPart =
          entry.paths !== undefined && entry.paths.length > 0
            ? ` [paths: ${entry.paths.join(', ')}]`
            : ''
        return `[${entry.id} · dead_end${statusPart}] ${entry.hypothesis} — Root cause: ${entry.rootCause}${pathPart}`
      })
      return `${lines.join('\n')}\n`
    }
    case 'record-elite': {
      const { elite, replaced, updated } = output.result
      const scorePart = elite.score !== null ? `, score: ${String(elite.score)}` : ''
      const actionLabel = updated
        ? 'Updated elite'
        : replaced !== null
          ? `Replaced elite ${replaced.id} with`
          : 'Recorded elite'
      const snapPart = elite.snapshotRef !== null ? ` [snapshot: ${elite.snapshotRef}]` : ''
      return `${actionLabel} ${elite.id} for niche "${elite.niche}" (branch ${elite.agentId}, ${elite.profileName}/${elite.harness}${scorePart})${snapPart}: ${elite.summary}\n`
    }
    case 'list-elites': {
      const { elites } = output.result
      if (elites.length === 0) {
        return 'No elites recorded.\n'
      }
      const lines = elites.map((elite) => {
        const scorePart = elite.score !== null ? ` · score ${String(elite.score)}` : ''
        const lineagePart =
          elite.parentEliteIds.length > 0 ? ` · parents: ${elite.parentEliteIds.join(', ')}` : ''
        const snapPart = elite.snapshotRef !== null ? ` · snapshot: ${elite.snapshotRef}` : ''
        return `[${elite.id} · ${elite.niche}] ${elite.agentId} (${elite.profileName}/${elite.harness}${scorePart}${lineagePart}${snapPart}) — ${elite.summary} | Evidence: ${elite.evidence}`
      })
      return `${lines.join('\n')}\n`
    }
    case 'ask-user': {
      const { result } = output
      if (result.status === 'headless_auto_proceed') {
        return `Headless auto-proceed (${result.question_id}): ${result.assumption}\n`
      }
      return `Waiting for user reply (${result.question_id}): ${result.message}\n`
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
    'inspect-branch',
    'cherry-pick-branch',
    'remember-fact',
    'forget-fact',
    'list-memory',
    'record-elite',
    'list-elites',
    'ask-user',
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

  const hasRunContextSignals =
    (flags.singles.get('run-id') ?? env['SPRAWL_RUN_ID'] ?? '').trim().length > 0 ||
    (flags.singles.get('agent-id') ?? env['SPRAWL_AGENT_ID'] ?? '').trim().length > 0 ||
    (flags.singles.get('db-path') ?? env['SPRAWL_DB_PATH'] ?? '').trim().length > 0
  const explicitRoot = flags.singles.get('root')?.trim()
  const isMemoryCommand =
    command === 'list-memory' || command === 'remember-fact' || command === 'forget-fact'

  if (!hasRunContextSignals && isMemoryCommand) {
    try {
      const cwd = options.cwd ?? process.cwd()
      const targetRoot =
        explicitRoot !== undefined && explicitRoot.length > 0
          ? explicitRoot
          : (findGitRoot(cwd) ?? cwd)

      let output: CtlCommandOutput
      if (command === 'remember-fact') {
        const input = parseRememberFactFlags(flags)
        let baseCommit: string | undefined
        if (input.kind === 'dead_end' && findGitRoot(targetRoot) !== null) {
          const headResult = await runGit(['rev-parse', '--verify', 'HEAD'], {
            cwd: targetRoot,
            allowFailure: true,
          })
          if (headResult.exitCode === 0) {
            const trimmed = headResult.stdout.trim()
            if (trimmed.length > 0) {
              baseCommit = trimmed
            }
          }
        }
        const result = rememberProjectFact({
          rootPath: targetRoot,
          kind: input.kind,
          summary: input.summary,
          ...(input.root_cause !== undefined ? { rootCause: input.root_cause } : {}),
          ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
          ...(input.reopen_if !== undefined ? { reopenIf: input.reopen_if } : {}),
          ...(input.paths !== undefined ? { paths: input.paths } : {}),
          ...(baseCommit !== undefined ? { baseCommit } : {}),
          runId: 'manual',
        })
        output = { kind: 'remember-fact', result }
      } else if (command === 'forget-fact') {
        const input = parseForgetFactFlags(flags)
        const result = forgetProjectFact({
          rootPath: targetRoot,
          id: input.id,
        })
        output = { kind: 'forget-fact', result }
      } else {
        const input = parseListMemoryFlags(flags)
        const includeExpired = input.include_expired === true
        const loaded = loadProjectMemory(targetRoot)
        const entries = includeExpired
          ? loaded.entries
          : loaded.entries.filter((entry) => entry.kind !== 'dead_end' || entry.status === 'active')
        output = {
          kind: 'list-memory',
          result: {
            rootPath: loaded.rootPath,
            paths: loaded.paths,
            exists: loaded.exists,
            entries,
            totalEntries: loaded.entries.length,
            activeCount: loaded.activeInvariants.length + loaded.activeDeadEnds.length,
            expiredCount: loaded.expiredDeadEnds.length,
            newlyExpiredIds: loaded.newlyExpiredIds,
          },
        }
      }

      return {
        exitCode: 0,
        stdout: formatSuccessOutput(output, asJson),
        stderr: '',
      }
    } catch (error) {
      return formatErrorResult(normalizeStoreError(error), asJson)
    }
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
    const rawHeadlessEnv = env['SPRAWL_HEADLESS']
    const isHeadlessOverride =
      rawHeadlessEnv === '1' ? true : rawHeadlessEnv === '0' ? false : undefined
    const service = new SprawlToolService({
      store: activeStore,
      getUnhealthyProfiles: () =>
        readUnhealthyProfilesFromStore(activeStore, resolved.context.runId),
      childIdFactory: (parent, index) => allocateChildAgentId(activeStore, parent, index),
      ...(isHeadlessOverride !== undefined ? { isHeadless: isHeadlessOverride } : {}),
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
        const verdict = flags.singles.get('verdict')
        const reproCommand = flags.singles.get('repro-command')

        const validated = postMessageInputSchema.safeParse({
          channel: rawChannel,
          body,
          ...(toTargets !== undefined ? { to: toTargets } : {}),
          ...(rootCause !== undefined ? { root_cause: rootCause } : {}),
          ...(evidence !== undefined ? { evidence } : {}),
          ...(reopenIf !== undefined ? { reopen_if: reopenIf } : {}),
          ...(verdict !== undefined ? { verdict } : {}),
          ...(reproCommand !== undefined ? { repro_command: reproCommand } : {}),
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
        const artifacts = flags.lists.get('artifacts')
        const publish = flags.booleans.get('publish')
        const verdict = flags.singles.get('verdict')
        const reproCommand = flags.singles.get('repro-command')
        const evidence = flags.singles.get('evidence')
        const validated = completeBranchInputSchema.safeParse({
          ...(childAgentId !== undefined ? { child_agent_id: childAgentId } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(artifacts !== undefined ? { artifacts: [...artifacts] } : {}),
          ...(publish !== undefined ? { publish } : {}),
          ...(verdict !== undefined ? { verdict } : {}),
          ...(reproCommand !== undefined ? { repro_command: reproCommand } : {}),
          ...(evidence !== undefined ? { evidence } : {}),
        })
        if (!validated.success) {
          throw new McpToolError('INVALID_INPUT', formatZodIssues(validated.error.issues))
        }
        const result = await service.completeBranch(resolved.context, validated.data)
        output = { kind: 'complete-branch', result }
        break
      }

      case 'propose-solution': {
        const summary = flags.singles.get('summary')
        if (summary === undefined) {
          throw new McpToolError('INVALID_INPUT', 'propose-solution requires --summary "<text>"')
        }
        const artifacts = flags.lists.get('artifacts')
        const sourceAgentId =
          flags.singles.get('source-agent') ?? flags.singles.get('source-agent-id')
        const result = await service.proposeSolution(resolved.context, {
          summary,
          ...(artifacts !== undefined ? { artifacts: [...artifacts] } : {}),
          ...(sourceAgentId !== undefined ? { source_agent_id: sourceAgentId } : {}),
        })
        output = { kind: 'propose-solution', result }
        break
      }

      case 'inspect-branch': {
        const targetAgentId =
          flags.singles.get('child') ??
          flags.singles.get('target') ??
          flags.singles.get('branch') ??
          flags.singles.get('child-agent-id')
        if (!targetAgentId) {
          throw new McpToolError(
            'INVALID_INPUT',
            'inspect-branch requires --child <agent-id> (or --target <agent-id>)',
          )
        }
        const paths = parseCommaSeparatedPathsFlag(flags.lists.get('paths'))
        const statOnly = flags.booleans.get('stat-only')
        const rawMaxBytes = flags.singles.get('max-bytes')
        let maxBytes: number | undefined
        if (rawMaxBytes !== undefined) {
          const parsed = Number(rawMaxBytes)
          if (!Number.isInteger(parsed) || parsed <= 0) {
            throw new McpToolError(
              'INVALID_INPUT',
              `--max-bytes must be a positive integer, received "${rawMaxBytes}"`,
            )
          }
          maxBytes = parsed
        }
        const result = await service.inspectBranch(resolved.context, {
          agent_id: targetAgentId,
          ...(paths !== undefined ? { paths } : {}),
          ...(statOnly !== undefined ? { stat_only: statOnly } : {}),
          ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}),
        })
        output = { kind: 'inspect-branch', result }
        break
      }

      case 'cherry-pick-branch': {
        const sourceAgentId =
          flags.singles.get('source') ??
          flags.singles.get('source-agent-id') ??
          flags.singles.get('child') ??
          flags.singles.get('child-agent-id')
        if (!sourceAgentId) {
          throw new McpToolError(
            'INVALID_INPUT',
            'cherry-pick-branch requires --source <agent-id> (or --child <agent-id>)',
          )
        }
        const paths = parseCommaSeparatedPathsFlag(flags.lists.get('paths'))
        const dryRun = flags.booleans.get('dry-run')
        const overwrite = flags.booleans.get('overwrite')
        const result = await service.cherryPickBranch(resolved.context, {
          source_agent_id: sourceAgentId,
          ...(paths !== undefined ? { paths } : {}),
          ...(dryRun !== undefined ? { dry_run: dryRun } : {}),
          ...(overwrite !== undefined ? { overwrite } : {}),
        })
        output = { kind: 'cherry-pick-branch', result }
        break
      }

      case 'remember-fact': {
        const result = service.rememberFact(resolved.context, parseRememberFactFlags(flags))
        output = { kind: 'remember-fact', result }
        break
      }

      case 'forget-fact': {
        const result = service.forgetFact(resolved.context, parseForgetFactFlags(flags))
        output = { kind: 'forget-fact', result }
        break
      }

      case 'list-memory': {
        const result = service.listMemory(resolved.context, parseListMemoryFlags(flags))
        output = { kind: 'list-memory', result }
        break
      }

      case 'record-elite': {
        const targetAgentId =
          flags.singles.get('child') ??
          flags.singles.get('target') ??
          flags.singles.get('branch') ??
          flags.singles.get('elite-agent') ??
          flags.singles.get('child-agent-id')
        const niche = flags.singles.get('niche')
        const summary = flags.singles.get('summary')
        const evidence = flags.singles.get('evidence')
        if (!targetAgentId) {
          throw new McpToolError(
            'INVALID_INPUT',
            'record-elite requires --child <agent-id> (or --target <agent-id>)',
          )
        }
        if (niche === undefined) {
          throw new McpToolError('INVALID_INPUT', 'record-elite requires --niche "<label>"')
        }
        if (summary === undefined) {
          throw new McpToolError('INVALID_INPUT', 'record-elite requires --summary "<text>"')
        }
        if (evidence === undefined) {
          throw new McpToolError('INVALID_INPUT', 'record-elite requires --evidence "<text>"')
        }
        const rawScore = flags.singles.get('score')
        let score: number | undefined
        if (rawScore !== undefined) {
          const parsedScore = Number(rawScore)
          if (!Number.isFinite(parsedScore)) {
            throw new McpToolError(
              'INVALID_INPUT',
              `--score must be a finite number, received "${rawScore}"`,
            )
          }
          score = parsedScore
        }
        const parentEliteIds = parseCommaSeparatedPathsFlag(
          flags.lists.get('parent-elite-ids') ?? flags.lists.get('parents'),
        )
        const validated = recordEliteInputSchema.safeParse({
          agent_id: targetAgentId,
          niche,
          summary,
          evidence,
          ...(score !== undefined ? { score } : {}),
          ...(parentEliteIds !== undefined ? { parent_elite_ids: parentEliteIds } : {}),
        })
        if (!validated.success) {
          throw new McpToolError('INVALID_INPUT', formatZodIssues(validated.error.issues))
        }
        const result = await service.recordElite(resolved.context, validated.data)
        output = { kind: 'record-elite', result }
        break
      }

      case 'list-elites': {
        const niche = flags.singles.get('niche')
        const rawLimit = flags.singles.get('limit')
        let limit: number | undefined
        if (rawLimit !== undefined) {
          const parsedLimit = Number(rawLimit)
          if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
            throw new McpToolError(
              'INVALID_INPUT',
              `--limit must be a positive integer, received "${rawLimit}"`,
            )
          }
          limit = parsedLimit
        }
        const validated = listElitesInputSchema.safeParse({
          ...(niche !== undefined ? { niche } : {}),
          ...(limit !== undefined ? { limit } : {}),
        })
        if (!validated.success) {
          throw new McpToolError('INVALID_INPUT', formatZodIssues(validated.error.issues))
        }
        const result = service.listElites(resolved.context, validated.data)
        output = { kind: 'list-elites', result }
        break
      }

      case 'ask-user': {
        const question = flags.singles.get('question')
        if (question === undefined) {
          throw new McpToolError('INVALID_INPUT', 'ask-user requires --question "<text>"')
        }
        const contextText = flags.singles.get('context')
        const rawOptions = flags.singles.get('options')
        const parsedOptions =
          rawOptions !== undefined ? parseJsonArg(rawOptions, '--options') : undefined
        const defaultIfHeadless = flags.singles.get('default-if-headless')
        const validated = askUserInputSchema.safeParse({
          question,
          ...(contextText !== undefined ? { context: contextText } : {}),
          ...(parsedOptions !== undefined ? { options: parsedOptions } : {}),
          ...(defaultIfHeadless !== undefined ? { default_if_headless: defaultIfHeadless } : {}),
        })
        if (!validated.success) {
          throw new McpToolError('INVALID_INPUT', formatZodIssues(validated.error.issues))
        }
        const result = await service.askUser(resolved.context, validated.data)
        output = { kind: 'ask-user', result }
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
