import {
  DEFAULT_RUN_CONFIG,
  DurationParseError,
  HEADLESS_FORMATS,
  THEME_MODES,
  VERIFY_DIRECTIONS,
  VERIFY_MODES,
  WORKSPACE_MODES,
  parseDurationMs,
  type CliConfigOverrides,
  type HeadlessFormat,
  type ThemeMode,
  type VerifyDirection,
  type VerifyMode,
  type WorkspaceModeOption,
} from '@/config'

export const CLI_COMMANDS = ['run', 'resume', 'follow-up', 'status', 'inspect', 'ctl'] as const
export type CliCommandName = (typeof CLI_COMMANDS)[number]

export interface ParsedHelpCommand {
  readonly kind: 'help'
  readonly command?: CliCommandName
  readonly launcherTheme?: ThemeMode
}

export interface ParsedVersionCommand {
  readonly kind: 'version'
}

export interface ParsedRunCommand {
  readonly kind: 'run'
  readonly prompt: string
  readonly overrides: CliConfigOverrides
  readonly json: boolean
  readonly format?: HeadlessFormat
}

export interface ParsedResumeCommand {
  readonly kind: 'resume'
  readonly runId: string
  readonly followUp?: string
  readonly addAgents?: number
  readonly overrides: CliConfigOverrides
  readonly json: boolean
  readonly format?: HeadlessFormat
}

export interface ParsedFollowUpCommand {
  readonly kind: 'follow-up'
  readonly runId: string
  readonly prompt: string
  readonly addAgents?: number
  readonly overrides: CliConfigOverrides
  readonly json: boolean
  readonly format?: HeadlessFormat
}

export interface ParsedStatusCommand {
  readonly kind: 'status'
  readonly runId?: string
  readonly json: boolean
}

export interface ParsedInspectCommand {
  readonly kind: 'inspect'
  readonly runId: string
  readonly agentId?: string
  readonly channel?: string
  readonly json: boolean
}

export interface ParsedCtlCommand {
  readonly kind: 'ctl'
  readonly args: readonly string[]
}

export type ParsedCliCommand =
  | ParsedHelpCommand
  | ParsedVersionCommand
  | ParsedRunCommand
  | ParsedResumeCommand
  | ParsedFollowUpCommand
  | ParsedStatusCommand
  | ParsedInspectCommand
  | ParsedCtlCommand

export class CliParseError extends Error {
  readonly command?: CliCommandName

  constructor(message: string, command?: CliCommandName) {
    super(message)
    this.name = 'CliParseError'
    if (command !== undefined) {
      this.command = command
    }
  }
}

const STRICT_INTEGER_RE = /^[+-]?\d+$/
const NEGATIVE_NUMBER_RE = /^-(?:\d+(?:\.\d+)?|\.\d+)$/

const RUN_ZERO_ARG_FLAGS = new Set([
  '-h',
  '--help',
  '--lead',
  '--no-lead',
  '--sandbox',
  '--no-sandbox',
  '--headless',
  '--no-headless',
  '--json',
])

const RUN_NUMERIC_VALUE_FLAGS = new Set([
  '-n',
  '--max-branch',
  '--branch-factor',
  '--max-depth',
  '--max-agents',
  '--add-agents',
  '--max-concurrent',
  '--max-time',
  '--max-cost',
  '--target-score',
])

const RUN_STRING_VALUE_FLAGS = new Set([
  '--verify',
  '--verify-mode',
  '--direction',
  '--workspace-mode',
  '--theme',
  '--model',
  '--thinking',
  '--effort',
  '--output',
  '--format',
  '--follow-up',
])

const RUN_OPTION_LINES: readonly string[] = [
  `  -n, --max-branch, --branch-factor <N>  Max children per expansion, parent chooses 1..N (default: ${String(DEFAULT_RUN_CONFIG.branchFactor)})`,
  '  --lead, --no-lead            Start with a0 Frame & Fan-Out root coordinator (default: on)',
  `  --max-depth <D>              Maximum tree depth, root is 0 (default: ${String(DEFAULT_RUN_CONFIG.maxDepth)})`,
  `  --max-agents <M>             Hard cap on total spawned agents (default: ${String(DEFAULT_RUN_CONFIG.maxAgents)})`,
  `  --max-concurrent <C>         Max concurrent active agent processes (default: ${String(DEFAULT_RUN_CONFIG.maxConcurrent)})`,
  '  --max-time <duration>        Optional wall-clock timeout (e.g. 90s, 60m, 4h)',
  '  --max-cost <usd>             Optional spend cap in USD',
  '  --verify <cmd>               Optional verifier command run in candidate workspace',
  `  --verify-mode <mode>         pass-fail | numeric (default: ${DEFAULT_RUN_CONFIG.verifyMode})`,
  '  --target-score <num>         Stop numeric optimization early when score is met',
  `  --direction <max|min>        Numeric optimization direction (default: ${DEFAULT_RUN_CONFIG.direction})`,
  `  --workspace-mode <mode>      auto | worktree | shared | sandbox (default: ${DEFAULT_RUN_CONFIG.workspaceMode})`,
  `  --theme <auto|dark|light>    Terminal TUI theme appearance (default: ${DEFAULT_RUN_CONFIG.theme})`,
  '  --pool <profiles...>         Ordered CLI profile names to distribute across cohorts',
  '  --model <profile>=<model>    Override model for a harness profile (repeatable)',
  '  --thinking, --effort <profile>=<level>  Override thinking/effort level for a profile (repeatable)',
  '  --sandbox, --no-sandbox      Restrict shell/network permissions on child CLIs',
  '  --headless, --no-headless    Structured non-interactive output instead of TUI',
  '  --output <dir>               Target directory for artifact export and SPRAWL_REPORT.md',
  '  --format <json|text>         Headless output format (default: json)',
  '  --json                       Emit structured JSON output',
]

function countPositionalsAfter(args: readonly string[], startIndex: number): number {
  let count = 0
  for (let j = startIndex; j < args.length; j += 1) {
    const token = args[j]
    if (token === undefined) {
      continue
    }
    if (token === '--') {
      return Number.POSITIVE_INFINITY
    }
    if (!isOptionLike(token)) {
      count += 1
      continue
    }

    const { flag, inlineValue } = splitOptionToken(token)
    if (inlineValue !== undefined || RUN_ZERO_ARG_FLAGS.has(flag)) {
      continue
    }

    if (RUN_NUMERIC_VALUE_FLAGS.has(flag)) {
      const next = args[j + 1]
      if (next !== undefined && (!isOptionLike(next) || NEGATIVE_NUMBER_RE.test(next))) {
        j += 1
      }
      continue
    }

    if (RUN_STRING_VALUE_FLAGS.has(flag) || flag === '--pool') {
      const next = args[j + 1]
      if (next !== undefined && !isOptionLike(next)) {
        j += 1
      }
      continue
    }

    break
  }

  return count
}

function isCliCommand(value: string): value is CliCommandName {
  return (CLI_COMMANDS as readonly string[]).includes(value)
}

function splitOptionToken(token: string): { readonly flag: string; readonly inlineValue?: string } {
  const eqIndex = token.indexOf('=')
  if (eqIndex === -1) {
    return { flag: token }
  }
  return {
    flag: token.slice(0, eqIndex),
    inlineValue: token.slice(eqIndex + 1),
  }
}

function isOptionLike(token: string): boolean {
  return token === '--' || (token.startsWith('-') && token.length > 1)
}

function rejectInlineValue(
  flag: string,
  inlineValue: string | undefined,
  command: CliCommandName,
): void {
  if (inlineValue !== undefined) {
    throw new CliParseError(`Option "${flag}" does not accept a value.`, command)
  }
}

function readRequiredValue(
  argv: readonly string[],
  index: number,
  flag: string,
  inlineValue: string | undefined,
  command: CliCommandName,
  allowNegativeNumber = false,
): { readonly value: string; readonly nextIndex: number } {
  if (inlineValue !== undefined) {
    return { value: inlineValue, nextIndex: index }
  }

  const nextToken = argv[index + 1]
  if (nextToken === undefined) {
    throw new CliParseError(`Missing required value for "${flag}".`, command)
  }

  if (isOptionLike(nextToken) && !(allowNegativeNumber && NEGATIVE_NUMBER_RE.test(nextToken))) {
    throw new CliParseError(`Missing required value for "${flag}".`, command)
  }

  return { value: nextToken, nextIndex: index + 1 }
}

function parseStrictInteger(
  raw: string,
  flag: string,
  min: number,
  command: CliCommandName,
): number {
  const trimmed = raw.trim()
  if (!STRICT_INTEGER_RE.test(trimmed)) {
    throw new CliParseError(
      `Invalid value "${raw}" for ${flag}: expected an integer >= ${String(min)}.`,
      command,
    )
  }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < min) {
    throw new CliParseError(
      `Invalid value "${raw}" for ${flag}: expected an integer >= ${String(min)}.`,
      command,
    )
  }
  return value
}

function parseStrictFloat(
  raw: string,
  flag: string,
  command: CliCommandName,
  options: { readonly positiveOnly?: boolean } = {},
): number {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new CliParseError(
      `Invalid value "${raw}" for ${flag}: expected a finite number.`,
      command,
    )
  }
  const value = Number(trimmed)
  if (!Number.isFinite(value)) {
    throw new CliParseError(
      `Invalid value "${raw}" for ${flag}: expected a finite number.`,
      command,
    )
  }
  if (options.positiveOnly && value <= 0) {
    throw new CliParseError(
      `Invalid value "${raw}" for ${flag}: expected a positive number > 0.`,
      command,
    )
  }
  return value
}

function parseNonEmptyString(raw: string, flag: string, command: CliCommandName): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new CliParseError(`Invalid value for ${flag}: must be a non-empty string.`, command)
  }
  return trimmed
}

function parseEnumValue<T extends string>(
  raw: string,
  flag: string,
  allowed: readonly T[],
  command: CliCommandName,
): T {
  const trimmed = raw.trim()
  const matched = allowed.find((item) => item === trimmed)
  if (matched !== undefined) {
    return matched
  }
  throw new CliParseError(
    `Invalid value "${raw}" for ${flag}: expected one of ${allowed.join(' | ')}.`,
    command,
  )
}

function splitPoolTokens(rawToken: string, command: CliCommandName): readonly string[] {
  const parts = rawToken.split(',').map((part) => part.trim())
  if (parts.length === 0 || parts.some((part) => part.length === 0)) {
    throw new CliParseError(
      `Invalid value "${rawToken}" for --pool: profile names cannot be empty.`,
      command,
    )
  }
  return parts
}

function parseProfileKeyValue(
  raw: string,
  flag: string,
  valueLabel: 'model' | 'level',
  command: CliCommandName,
): { readonly profile: string; readonly value: string } {
  const eqIndex = raw.indexOf('=')
  const example = valueLabel === 'model' ? `${flag} agy=claude-opus-5-5-high` : `${flag} agy=high`
  if (eqIndex === -1) {
    throw new CliParseError(
      `Invalid value "${raw}" for ${flag}: expected "<profile>=<${valueLabel}>" (e.g. ${example}).`,
      command,
    )
  }
  const profile = raw.slice(0, eqIndex).trim()
  const value = raw.slice(eqIndex + 1).trim()
  if (profile.length === 0) {
    throw new CliParseError(
      `Invalid value "${raw}" for ${flag}: profile name before "=" cannot be empty (e.g. ${example}).`,
      command,
    )
  }
  if (/\s/.test(profile)) {
    throw new CliParseError(
      `Invalid value "${raw}" for ${flag}: profile name "${profile}" cannot contain whitespace.`,
      command,
    )
  }
  if (value.length === 0) {
    throw new CliParseError(
      `Invalid value "${raw}" for ${flag}: ${valueLabel} after "=" cannot be empty (e.g. ${example}).`,
      command,
    )
  }
  return { profile, value }
}

function parseRunOrResume(
  command: 'run' | 'resume' | 'follow-up',
  args: readonly string[],
): ParsedHelpCommand | ParsedRunCommand | ParsedResumeCommand | ParsedFollowUpCommand {
  const positionals: string[] = []
  let afterDoubleDash = false

  let branchFactor: number | undefined
  let leadFraming: boolean | undefined
  let maxDepth: number | undefined
  let maxAgents: number | undefined
  let addAgents: number | undefined
  let maxConcurrent: number | undefined
  let maxTimeMs: number | undefined
  let maxCost: number | undefined
  let verify: string | undefined
  let verifyMode: VerifyMode | undefined
  let targetScore: number | undefined
  let direction: VerifyDirection | undefined
  let workspaceMode: WorkspaceModeOption | undefined
  let theme: ThemeMode | undefined
  let pool: string[] | undefined
  let modelOverrides: Record<string, string> | undefined
  let thinkingOverrides: Record<string, string> | undefined
  let sandbox: boolean | undefined
  let headless: boolean | undefined
  let output: string | undefined
  let followUp: string | undefined
  let json = false
  let format: HeadlessFormat | undefined
  const requiredPositionalCount = command === 'follow-up' ? 2 : 1

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (token === undefined) {
      continue
    }

    if (afterDoubleDash) {
      positionals.push(token)
      continue
    }

    if (token === '--') {
      afterDoubleDash = true
      continue
    }

    if (!isOptionLike(token)) {
      positionals.push(token)
      continue
    }

    const { flag, inlineValue } = splitOptionToken(token)

    switch (flag) {
      case '-h':
      case '--help':
        rejectInlineValue(flag, inlineValue, command)
        return { kind: 'help', command }

      case '-n':
      case '--max-branch':
      case '--branch-factor': {
        const read = readRequiredValue(args, i, flag, inlineValue, command, true)
        branchFactor = parseStrictInteger(read.value, flag, 1, command)
        i = read.nextIndex
        break
      }

      case '--lead':
        rejectInlineValue(flag, inlineValue, command)
        leadFraming = true
        break

      case '--no-lead':
        rejectInlineValue(flag, inlineValue, command)
        leadFraming = false
        break

      case '--max-depth': {
        const read = readRequiredValue(args, i, flag, inlineValue, command, true)
        maxDepth = parseStrictInteger(read.value, flag, 0, command)
        i = read.nextIndex
        break
      }

      case '--max-agents': {
        const read = readRequiredValue(args, i, flag, inlineValue, command, true)
        maxAgents = parseStrictInteger(read.value, flag, 1, command)
        i = read.nextIndex
        break
      }

      case '--add-agents': {
        if (command === 'run') {
          throw new CliParseError(
            `Unknown option "${flag}" for "sprawl ${command}". Run "sprawl ${command} --help" for usage.`,
            command,
          )
        }
        const read = readRequiredValue(args, i, flag, inlineValue, command, true)
        addAgents = parseStrictInteger(read.value, flag, 1, command)
        i = read.nextIndex
        break
      }

      case '--follow-up': {
        if (command !== 'resume') {
          throw new CliParseError(
            `Unknown option "${flag}" for "sprawl ${command}". Run "sprawl ${command} --help" for usage.`,
            command,
          )
        }
        const read = readRequiredValue(args, i, flag, inlineValue, command)
        followUp = parseNonEmptyString(read.value, flag, command)
        i = read.nextIndex
        break
      }

      case '--max-concurrent': {
        const read = readRequiredValue(args, i, flag, inlineValue, command, true)
        maxConcurrent = parseStrictInteger(read.value, flag, 1, command)
        i = read.nextIndex
        break
      }

      case '--max-time': {
        const read = readRequiredValue(args, i, flag, inlineValue, command, true)
        try {
          maxTimeMs = parseDurationMs(read.value)
        } catch (error) {
          const message =
            error instanceof DurationParseError
              ? error.message
              : `Invalid duration "${read.value}".`
          throw new CliParseError(`Invalid value for --max-time: ${message}`, command)
        }
        i = read.nextIndex
        break
      }

      case '--max-cost': {
        const read = readRequiredValue(args, i, flag, inlineValue, command, true)
        maxCost = parseStrictFloat(read.value, flag, command, { positiveOnly: true })
        i = read.nextIndex
        break
      }

      case '--verify': {
        const read = readRequiredValue(args, i, flag, inlineValue, command)
        verify = parseNonEmptyString(read.value, flag, command)
        i = read.nextIndex
        break
      }

      case '--verify-mode': {
        const read = readRequiredValue(args, i, flag, inlineValue, command)
        verifyMode = parseEnumValue(read.value, flag, VERIFY_MODES, command)
        i = read.nextIndex
        break
      }

      case '--target-score': {
        const read = readRequiredValue(args, i, flag, inlineValue, command, true)
        targetScore = parseStrictFloat(read.value, flag, command)
        i = read.nextIndex
        break
      }

      case '--direction': {
        const read = readRequiredValue(args, i, flag, inlineValue, command)
        direction = parseEnumValue(read.value, flag, VERIFY_DIRECTIONS, command)
        i = read.nextIndex
        break
      }

      case '--workspace-mode': {
        const read = readRequiredValue(args, i, flag, inlineValue, command)
        workspaceMode = parseEnumValue(read.value, flag, WORKSPACE_MODES, command)
        i = read.nextIndex
        break
      }

      case '--theme': {
        const read = readRequiredValue(args, i, flag, inlineValue, command)
        theme = parseEnumValue(read.value, flag, THEME_MODES, command)
        i = read.nextIndex
        break
      }

      case '--pool': {
        const collected = pool ?? []
        if (inlineValue !== undefined) {
          collected.push(...splitPoolTokens(inlineValue, command))
        } else {
          const first = readRequiredValue(args, i, flag, undefined, command)
          collected.push(...splitPoolTokens(first.value, command))
          i = first.nextIndex

          let runEnd = i + 1
          while (runEnd < args.length) {
            const lookahead = args[runEnd]
            if (lookahead === undefined || isOptionLike(lookahead)) {
              break
            }
            runEnd += 1
          }

          const remainingNeeded = Math.max(
            0,
            requiredPositionalCount - positionals.length - countPositionalsAfter(args, runEnd),
          )
          const lastPoolIndex =
            remainingNeeded === 0 ? runEnd - 1 : Math.max(i, runEnd - 1 - remainingNeeded)

          while (i < lastPoolIndex) {
            i += 1
            const nextProfile = args[i]
            if (nextProfile !== undefined) {
              collected.push(...splitPoolTokens(nextProfile, command))
            }
          }
        }
        pool = collected
        break
      }

      case '--model': {
        const read = readRequiredValue(args, i, flag, inlineValue, command)
        const parsed = parseProfileKeyValue(read.value, flag, 'model', command)
        modelOverrides = {
          ...modelOverrides,
          [parsed.profile]: parsed.value,
        }
        i = read.nextIndex
        break
      }

      case '--thinking':
      case '--effort': {
        const read = readRequiredValue(args, i, flag, inlineValue, command)
        const parsed = parseProfileKeyValue(read.value, flag, 'level', command)
        thinkingOverrides = {
          ...thinkingOverrides,
          [parsed.profile]: parsed.value,
        }
        i = read.nextIndex
        break
      }

      case '--sandbox':
        rejectInlineValue(flag, inlineValue, command)
        sandbox = true
        break

      case '--no-sandbox':
        rejectInlineValue(flag, inlineValue, command)
        sandbox = false
        break

      case '--headless':
        rejectInlineValue(flag, inlineValue, command)
        headless = true
        break

      case '--no-headless':
        rejectInlineValue(flag, inlineValue, command)
        headless = false
        break

      case '--output': {
        const read = readRequiredValue(args, i, flag, inlineValue, command)
        output = parseNonEmptyString(read.value, flag, command)
        i = read.nextIndex
        break
      }

      case '--json':
        rejectInlineValue(flag, inlineValue, command)
        json = true
        break

      case '--format': {
        const read = readRequiredValue(args, i, flag, inlineValue, command)
        format = parseEnumValue(read.value, flag, HEADLESS_FORMATS, command)
        i = read.nextIndex
        break
      }

      default:
        throw new CliParseError(
          `Unknown option "${flag}" for "sprawl ${command}". Run "sprawl ${command} --help" for usage.`,
          command,
        )
    }
  }

  if (command === 'follow-up') {
    const rawRunId = positionals[0]
    if (rawRunId === undefined) {
      throw new CliParseError(
        'Missing required <run-id> argument for "sprawl follow-up".',
        'follow-up',
      )
    }
    const rawPrompt = positionals[1]
    if (rawPrompt === undefined) {
      throw new CliParseError(
        'Missing required <prompt> argument for "sprawl follow-up".',
        'follow-up',
      )
    }
    if (positionals.length > 2) {
      throw new CliParseError(
        `Unexpected extra positional argument "${positionals[2] ?? ''}" for "sprawl follow-up".`,
        'follow-up',
      )
    }
    const trimmedRunId = rawRunId.trim()
    if (trimmedRunId.length === 0) {
      throw new CliParseError('Run ID for "sprawl follow-up" cannot be empty.', 'follow-up')
    }
    const trimmedPrompt = rawPrompt.trim()
    if (trimmedPrompt.length === 0) {
      throw new CliParseError('Prompt for "sprawl follow-up" cannot be empty.', 'follow-up')
    }

    const overrides: CliConfigOverrides = {
      ...(branchFactor !== undefined ? { branchFactor } : {}),
      ...(leadFraming !== undefined ? { leadFraming } : {}),
      ...(maxDepth !== undefined ? { maxDepth } : {}),
      ...(maxAgents !== undefined ? { maxAgents } : {}),
      ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
      ...(maxTimeMs !== undefined ? { maxTimeMs } : {}),
      ...(maxCost !== undefined ? { maxCost } : {}),
      ...(verify !== undefined ? { verify } : {}),
      ...(verifyMode !== undefined ? { verifyMode } : {}),
      ...(targetScore !== undefined ? { targetScore } : {}),
      ...(direction !== undefined ? { direction } : {}),
      ...(workspaceMode !== undefined ? { workspaceMode } : {}),
      ...(theme !== undefined ? { theme } : {}),
      ...(pool !== undefined ? { pool } : {}),
      ...(modelOverrides !== undefined ? { modelOverrides } : {}),
      ...(thinkingOverrides !== undefined ? { thinkingOverrides } : {}),
      ...(sandbox !== undefined ? { sandbox } : {}),
      ...(headless !== undefined ? { headless } : {}),
      ...(output !== undefined ? { output } : {}),
    }

    return {
      kind: 'follow-up',
      runId: trimmedRunId,
      prompt: trimmedPrompt,
      ...(addAgents !== undefined ? { addAgents } : {}),
      overrides,
      json,
      ...(format !== undefined ? { format } : {}),
    }
  }

  if (command === 'resume' && addAgents !== undefined && followUp === undefined) {
    throw new CliParseError(
      'Option "--add-agents" requires "--follow-up" on "sprawl resume".',
      'resume',
    )
  }

  const requiredLabel = command === 'run' ? '<prompt>' : '<run-id>'
  const firstPositional = positionals[0]
  if (firstPositional === undefined) {
    throw new CliParseError(
      `Missing required ${requiredLabel} argument for "sprawl ${command}".`,
      command,
    )
  }

  if (positionals.length > 1) {
    throw new CliParseError(
      `Unexpected extra positional argument "${positionals[1] ?? ''}" for "sprawl ${command}".`,
      command,
    )
  }

  const trimmedPositional = firstPositional.trim()
  if (trimmedPositional.length === 0) {
    throw new CliParseError(
      `${command === 'run' ? 'Prompt' : 'Run ID'} for "sprawl ${command}" cannot be empty.`,
      command,
    )
  }

  const overrides: CliConfigOverrides = {
    ...(branchFactor !== undefined ? { branchFactor } : {}),
    ...(leadFraming !== undefined ? { leadFraming } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(maxAgents !== undefined ? { maxAgents } : {}),
    ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
    ...(maxTimeMs !== undefined ? { maxTimeMs } : {}),
    ...(maxCost !== undefined ? { maxCost } : {}),
    ...(verify !== undefined ? { verify } : {}),
    ...(verifyMode !== undefined ? { verifyMode } : {}),
    ...(targetScore !== undefined ? { targetScore } : {}),
    ...(direction !== undefined ? { direction } : {}),
    ...(workspaceMode !== undefined ? { workspaceMode } : {}),
    ...(theme !== undefined ? { theme } : {}),
    ...(pool !== undefined ? { pool } : {}),
    ...(modelOverrides !== undefined ? { modelOverrides } : {}),
    ...(thinkingOverrides !== undefined ? { thinkingOverrides } : {}),
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...(headless !== undefined ? { headless } : {}),
    ...(output !== undefined ? { output } : {}),
  }

  if (command === 'run') {
    return {
      kind: 'run',
      prompt: trimmedPositional,
      overrides,
      json,
      ...(format !== undefined ? { format } : {}),
    }
  }

  return {
    kind: 'resume',
    runId: trimmedPositional,
    ...(followUp !== undefined ? { followUp } : {}),
    ...(addAgents !== undefined ? { addAgents } : {}),
    overrides,
    json,
    ...(format !== undefined ? { format } : {}),
  }
}

function parseStatus(args: readonly string[]): ParsedHelpCommand | ParsedStatusCommand {
  const positionals: string[] = []
  let afterDoubleDash = false
  let json = false

  for (const token of args) {
    if (afterDoubleDash) {
      positionals.push(token)
      continue
    }
    if (token === '--') {
      afterDoubleDash = true
      continue
    }
    if (!isOptionLike(token)) {
      positionals.push(token)
      continue
    }

    const { flag, inlineValue } = splitOptionToken(token)
    switch (flag) {
      case '-h':
      case '--help':
        rejectInlineValue(flag, inlineValue, 'status')
        return { kind: 'help', command: 'status' }
      case '--json':
        rejectInlineValue(flag, inlineValue, 'status')
        json = true
        break
      default:
        throw new CliParseError(
          `Unknown option "${flag}" for "sprawl status". Run "sprawl status --help" for usage.`,
          'status',
        )
    }
  }

  if (positionals.length > 1) {
    throw new CliParseError(
      `Unexpected extra positional argument "${positionals[1] ?? ''}" for "sprawl status".`,
      'status',
    )
  }

  const rawRunId = positionals[0]
  if (rawRunId !== undefined && rawRunId.trim().length === 0) {
    throw new CliParseError('Run ID for "sprawl status" cannot be empty.', 'status')
  }

  return {
    kind: 'status',
    ...(rawRunId !== undefined ? { runId: rawRunId.trim() } : {}),
    json,
  }
}

function parseInspect(args: readonly string[]): ParsedHelpCommand | ParsedInspectCommand {
  const positionals: string[] = []
  let afterDoubleDash = false
  let agentId: string | undefined
  let channel: string | undefined
  let json = false

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (token === undefined) {
      continue
    }
    if (afterDoubleDash) {
      positionals.push(token)
      continue
    }
    if (token === '--') {
      afterDoubleDash = true
      continue
    }
    if (!isOptionLike(token)) {
      positionals.push(token)
      continue
    }

    const { flag, inlineValue } = splitOptionToken(token)
    switch (flag) {
      case '-h':
      case '--help':
        rejectInlineValue(flag, inlineValue, 'inspect')
        return { kind: 'help', command: 'inspect' }
      case '--agent': {
        const read = readRequiredValue(args, i, flag, inlineValue, 'inspect')
        agentId = parseNonEmptyString(read.value, flag, 'inspect')
        i = read.nextIndex
        break
      }
      case '--channel': {
        const read = readRequiredValue(args, i, flag, inlineValue, 'inspect')
        channel = parseNonEmptyString(read.value, flag, 'inspect')
        i = read.nextIndex
        break
      }
      case '--json':
        rejectInlineValue(flag, inlineValue, 'inspect')
        json = true
        break
      default:
        throw new CliParseError(
          `Unknown option "${flag}" for "sprawl inspect". Run "sprawl inspect --help" for usage.`,
          'inspect',
        )
    }
  }

  const firstPositional = positionals[0]
  if (firstPositional === undefined) {
    throw new CliParseError('Missing required <run-id> argument for "sprawl inspect".', 'inspect')
  }
  if (positionals.length > 1) {
    throw new CliParseError(
      `Unexpected extra positional argument "${positionals[1] ?? ''}" for "sprawl inspect".`,
      'inspect',
    )
  }

  const runId = firstPositional.trim()
  if (runId.length === 0) {
    throw new CliParseError('Run ID for "sprawl inspect" cannot be empty.', 'inspect')
  }

  return {
    kind: 'inspect',
    runId,
    ...(agentId !== undefined ? { agentId } : {}),
    ...(channel !== undefined ? { channel } : {}),
    json,
  }
}

export function isBareCliInvocation(argv: readonly string[]): boolean {
  return argv.length === 0
}

export function parseCliArgs(argv: readonly string[]): ParsedCliCommand {
  const firstArg = argv[0]

  if (
    firstArg === undefined ||
    firstArg === '--help' ||
    firstArg === '-h' ||
    (argv.length === 1 && firstArg === '--headless')
  ) {
    return { kind: 'help' }
  }

  if (firstArg === '--version' || firstArg === '-v') {
    return { kind: 'version' }
  }

  const { flag: firstFlag, inlineValue: firstInlineValue } = splitOptionToken(firstArg)
  if (firstFlag === '--theme') {
    let rawTheme: string
    let nextIndex = 1
    if (firstInlineValue !== undefined) {
      rawTheme = firstInlineValue
    } else {
      const nextToken = argv[1]
      if (nextToken === undefined || isOptionLike(nextToken)) {
        throw new CliParseError('Missing required value for "--theme".')
      }
      rawTheme = nextToken
      nextIndex = 2
    }
    const matchedTheme = THEME_MODES.find((item) => item === rawTheme.trim())
    if (matchedTheme === undefined) {
      throw new CliParseError(
        `Invalid value "${rawTheme}" for --theme: expected one of ${THEME_MODES.join(' | ')}.`,
      )
    }
    const rest = argv.slice(nextIndex)
    if (rest.length === 0) {
      return { kind: 'help', launcherTheme: matchedTheme }
    }
    const inner = parseCliArgs(rest)
    if (inner.kind === 'run' || inner.kind === 'resume' || inner.kind === 'follow-up') {
      return {
        ...inner,
        overrides: {
          theme: matchedTheme,
          ...inner.overrides,
        },
      }
    }
    return inner
  }

  if (!isCliCommand(firstArg)) {
    throw new CliParseError(
      `Unknown command or option: ${firstArg}\nRun "sprawl --help" for usage.`,
    )
  }

  const rest = argv.slice(1)
  if (firstArg === 'run') {
    return parseRunOrResume('run', rest)
  }
  if (firstArg === 'resume') {
    return parseRunOrResume('resume', rest)
  }
  if (firstArg === 'follow-up') {
    return parseRunOrResume('follow-up', rest)
  }
  if (firstArg === 'status') {
    return parseStatus(rest)
  }
  if (firstArg === 'ctl') {
    return { kind: 'ctl', args: rest }
  }
  return parseInspect(rest)
}

export function formatCommandHelp(
  cliName: string,
  version: string,
  command?: CliCommandName,
): string {
  const header = `${cliName} ${version} — token-insensitive CLI metaharness for recursive multi-agent swarms`

  if (command === 'run' || command === 'resume' || command === 'follow-up') {
    const usageLine =
      command === 'run'
        ? `  ${cliName} run "<problem prompt>" [options]`
        : command === 'resume'
          ? `  ${cliName} resume <run-id> [options]`
          : `  ${cliName} follow-up <run-id> "<follow-up prompt>" [options]`

    const extraLines =
      command === 'resume'
        ? [
            '  --follow-up <prompt>         Reopen a completed/cancelled/failed run with a follow-up to a0',
            '  --add-agents <N>             Add N agents to max-agents cap for follow-up sprawl',
          ]
        : command === 'follow-up'
          ? ['  --add-agents <N>             Add N agents to max-agents cap for follow-up sprawl']
          : []

    return [
      header,
      '',
      'Usage:',
      usageLine,
      '',
      'Options:',
      ...extraLines,
      ...RUN_OPTION_LINES,
      '  -h, --help                   Show help for this command',
    ].join('\n')
  }

  if (command === 'status') {
    return [
      header,
      '',
      'Usage:',
      `  ${cliName} status [run-id] [--json]`,
      '',
      'Options:',
      '  --json          Emit structured JSON output',
      '  -h, --help      Show help for this command',
    ].join('\n')
  }

  if (command === 'inspect') {
    return [
      header,
      '',
      'Usage:',
      `  ${cliName} inspect <run-id> [--agent <id>] [--channel <name>] [--json]`,
      '',
      'Options:',
      '  --agent <id>        Inspect a specific agent by ID',
      '  --channel <name>    Inspect messages in a specific channel',
      '  --json              Emit structured JSON output',
      '  -h, --help          Show help for this command',
    ].join('\n')
  }

  if (command === 'ctl') {
    return [
      header,
      '',
      'Usage:',
      `  ${cliName} ctl <post-message|read-messages|spawn-children|prune-branch|complete-branch|propose-solution> [options]`,
      '',
      'Run "sprawl ctl --help" for full coordination CLI fallback usage.',
    ].join('\n')
  }

  return [
    header,
    '',
    'Usage:',
    `  ${cliName} [--theme <auto|dark|light>]          Open interactive TUI Launcher (TTY)`,
    `  ${cliName} run "<problem prompt>" [options]`,
    `  ${cliName} resume <run-id> [--follow-up "<prompt>"] [options]`,
    `  ${cliName} follow-up <run-id> "<follow-up prompt>" [--headless] [--add-agents <N>]`,
    `  ${cliName} status [run-id] [--json]`,
    `  ${cliName} inspect <run-id> [--agent <id>] [--channel <name>] [--json]`,
    `  ${cliName} ctl <subcommand> [options]`,
    '',
    'Run Options:',
    ...RUN_OPTION_LINES,
    '',
    'Global Options:',
    '  -h, --help                   Show this help message',
    '  -v, --version                Show version information',
  ].join('\n')
}
