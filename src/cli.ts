import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import packageJson from '../package.json' with { type: 'json' }
import {
  CliParseError,
  formatCommandHelp,
  parseCliArgs,
  type CliCommandName,
  type ParsedInspectCommand,
  type ParsedResumeCommand,
  type ParsedRunCommand,
  type ParsedStatusCommand,
} from '@/cli/parser'
import {
  ConfigError,
  loadRunConfig,
  type AutoDetectHarnessKind,
  type ResolvedRunConfig,
} from '@/config'

export const CLI_NAME = 'sprawl'
export const CLI_VERSION = packageJson.version

export interface CliResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export interface CliIo {
  readonly stdout?: Pick<NodeJS.WriteStream, 'write'>
  readonly stderr?: Pick<NodeJS.WriteStream, 'write'>
}

export interface CliCommandHandlers {
  readonly run?: (command: ParsedRunCommand, config: ResolvedRunConfig) => CliResult
  readonly resume?: (command: ParsedResumeCommand, config: ResolvedRunConfig) => CliResult
  readonly status?: (command: ParsedStatusCommand) => CliResult
  readonly inspect?: (command: ParsedInspectCommand) => CliResult
}

export interface RunCliOptions {
  readonly cwd?: string
  readonly homeDir?: string
  readonly detectAvailable?: () => readonly AutoDetectHarnessKind[]
  readonly handlers?: CliCommandHandlers
}

export function formatHelp(command?: CliCommandName): string {
  return formatCommandHelp(CLI_NAME, CLI_VERSION, command)
}

function defaultNotWiredResult(commandName: CliCommandName): CliResult {
  return {
    exitCode: 1,
    stdout: '',
    stderr: `${CLI_NAME} ${commandName}: command arguments and configuration validated, but runtime execution is not yet wired.\n`,
  }
}

export function runCli(argv: readonly string[], options: RunCliOptions = {}): CliResult {
  let parsed
  try {
    parsed = parseCliArgs(argv)
  } catch (error) {
    if (error instanceof CliParseError) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${error.message}\n`,
      }
    }
    throw error
  }

  switch (parsed.kind) {
    case 'help':
      return {
        exitCode: 0,
        stdout: `${formatHelp(parsed.command)}\n`,
        stderr: '',
      }

    case 'version':
      return {
        exitCode: 0,
        stdout: `${CLI_NAME} ${CLI_VERSION}\n`,
        stderr: '',
      }

    case 'run': {
      let resolvedConfig: ResolvedRunConfig
      try {
        resolvedConfig = loadRunConfig({
          ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
          ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
          ...(options.detectAvailable !== undefined
            ? { detectAvailable: options.detectAvailable }
            : {}),
          cli: parsed.overrides,
        })
      } catch (error) {
        if (error instanceof ConfigError) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: `${error.message}\n`,
          }
        }
        throw error
      }
      return options.handlers?.run
        ? options.handlers.run(parsed, resolvedConfig)
        : defaultNotWiredResult('run')
    }

    case 'resume': {
      let resolvedConfig: ResolvedRunConfig
      try {
        resolvedConfig = loadRunConfig({
          ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
          ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
          ...(options.detectAvailable !== undefined
            ? { detectAvailable: options.detectAvailable }
            : {}),
          cli: parsed.overrides,
        })
      } catch (error) {
        if (error instanceof ConfigError) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: `${error.message}\n`,
          }
        }
        throw error
      }
      return options.handlers?.resume
        ? options.handlers.resume(parsed, resolvedConfig)
        : defaultNotWiredResult('resume')
    }

    case 'status':
      return options.handlers?.status
        ? options.handlers.status(parsed)
        : defaultNotWiredResult('status')

    default: {
      const inspectCommand: ParsedInspectCommand = parsed
      return options.handlers?.inspect
        ? options.handlers.inspect(inspectCommand)
        : defaultNotWiredResult('inspect')
    }
  }
}

export function main(
  argv: readonly string[] = process.argv.slice(2),
  io: CliIo = {},
  options: RunCliOptions = {},
): number {
  const stdout = io.stdout ?? process.stdout
  const stderr = io.stderr ?? process.stderr
  const result = runCli(argv, options)

  if (result.stdout.length > 0) {
    stdout.write(result.stdout)
  }
  if (result.stderr.length > 0) {
    stderr.write(result.stderr)
  }

  return result.exitCode
}

function isMainModule(): boolean {
  if ('main' in import.meta && Boolean((import.meta as { main?: boolean }).main)) {
    return true
  }
  const entry = process.argv[1]
  if (!entry) {
    return false
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMainModule()) {
  process.exitCode = main()
}
