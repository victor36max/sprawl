import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ProcessTerminal } from '@earendil-works/pi-tui'
import type { autoUpdate } from 'cli-ota'
import packageJson from '../package.json' with { type: 'json' }
import { handleDoctorCommand } from '@/cli/doctor'
import { executeLauncherCommand, type ExecuteLauncherOptions } from '@/cli/launcher'
import {
  CliParseError,
  formatCommandHelp,
  isBareCliInvocation,
  parseCliArgs,
  type CliCommandName,
  type ParsedCtlCommand,
  type ParsedDoctorCommand,
  type ParsedFollowUpCommand,
  type ParsedInspectCommand,
  type ParsedResumeCommand,
  type ParsedRunCommand,
  type ParsedStatusCommand,
  type ParsedUpdateCommand,
} from '@/cli/parser'
import {
  executeFollowUpCommand,
  executeResumeCommand,
  executeRunCommand,
  resolveStartupChannelInfo,
  type ExecuteCliRunResult,
} from '@/cli/runner'
import { handleInspectCommand, handleStatusCommand } from '@/cli/status-inspect'
import {
  ConfigError,
  loadRunConfig,
  type LoadRunConfigOptions,
  type ResolvedRunConfig,
} from '@/config'
import { runCtl } from '@/cli/ctl-core'
import {
  handleUpdateCommand,
  runEntryAutoUpdate,
  type HandleUpdateCommandOptions,
} from '@/updater/index'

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
  readonly launcher?: () => CliResult | Promise<CliResult>
  readonly run?: (
    command: ParsedRunCommand,
    config: ResolvedRunConfig,
  ) => CliResult | Promise<CliResult>
  readonly resume?: (
    command: ParsedResumeCommand,
    config: ResolvedRunConfig,
  ) => CliResult | Promise<CliResult>
  readonly followUp?: (
    command: ParsedFollowUpCommand,
    config: ResolvedRunConfig,
  ) => CliResult | Promise<CliResult>
  readonly status?: (command: ParsedStatusCommand) => CliResult | Promise<CliResult>
  readonly inspect?: (command: ParsedInspectCommand) => CliResult | Promise<CliResult>
  readonly doctor?: (command: ParsedDoctorCommand) => CliResult | Promise<CliResult>
  readonly update?: (command: ParsedUpdateCommand) => CliResult | Promise<CliResult>
  readonly ctl?: (command: ParsedCtlCommand) => CliResult | Promise<CliResult>
}

export interface RunCliOptions extends Omit<LoadRunConfigOptions, 'cli'>, ExecuteLauncherOptions {
  readonly handlers?: CliCommandHandlers
  readonly updateOptions?: Omit<HandleUpdateCommandOptions, 'currentVersion'>
  readonly autoUpdateFn?: typeof autoUpdate
}

export function formatHelp(command?: CliCommandName): string {
  return formatCommandHelp(CLI_NAME, CLI_VERSION, command)
}

async function dispatchWithRunConfig<
  TCommand extends ParsedRunCommand | ParsedResumeCommand | ParsedFollowUpCommand,
>(
  command: TCommand,
  options: RunCliOptions,
  handler:
    | ((command: TCommand, config: ResolvedRunConfig) => CliResult | Promise<CliResult>)
    | undefined,
  defaultExecutor: (command: TCommand, config: ResolvedRunConfig) => Promise<CliResult>,
): Promise<CliResult> {
  let resolvedConfig: ResolvedRunConfig
  try {
    resolvedConfig = loadRunConfig({
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.detectAvailable !== undefined
        ? { detectAvailable: options.detectAvailable }
        : {}),
      cli: command.overrides,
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

  return handler ? handler(command, resolvedConfig) : defaultExecutor(command, resolvedConfig)
}

export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<CliResult> {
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

  const isInteractive =
    options.isInteractiveTty ??
    (options.terminal !== undefined ? true : process.stdin.isTTY && process.stdout.isTTY)

  const runWithOptionalLauncherReturn = async (
    cmd: ParsedRunCommand | ParsedResumeCommand | ParsedFollowUpCommand,
    cfg: ResolvedRunConfig,
    execute: (runOptions: RunCliOptions) => Promise<ExecuteCliRunResult>,
  ): Promise<CliResult> => {
    const canReturn =
      options.canReturnToLauncher ??
      (isInteractive && !cfg.headless && !cmd.json && cmd.format === undefined)
    const sharedTerminal = options.terminal ?? (canReturn ? new ProcessTerminal() : undefined)
    const startupChannelInfo = resolveStartupChannelInfo(options)
    const result = await execute({
      ...options,
      updateChannelInfo: startupChannelInfo,
      ...(sharedTerminal !== undefined ? { terminal: sharedTerminal } : {}),
      ...(canReturn ? { canReturnToLauncher: true } : {}),
    })
    if (result.navigationAction === 'launcher') {
      const nextThemeMode = result.themePreference ?? options.themeOptions?.mode
      const nextDetectedAppearance =
        result.detectedThemeAppearance ?? options.initialDetectedAppearance
      return executeLauncherCommand({
        ...options,
        updateChannelInfo: startupChannelInfo,
        ...(sharedTerminal !== undefined ? { terminal: sharedTerminal } : {}),
        isInteractiveTty: true,
        initialTab: 'new-run',
        ...(nextThemeMode !== undefined
          ? {
              themeOptions: {
                ...options.themeOptions,
                mode: nextThemeMode,
              },
            }
          : {}),
        ...(nextDetectedAppearance !== undefined
          ? { initialDetectedAppearance: nextDetectedAppearance }
          : {}),
      })
    }
    return result
  }

  switch (parsed.kind) {
    case 'help': {
      if ((isBareCliInvocation(argv) || parsed.launcherTheme !== undefined) && isInteractive) {
        const launcherOptions: RunCliOptions =
          parsed.launcherTheme !== undefined
            ? {
                ...options,
                themeOptions: {
                  ...options.themeOptions,
                  mode: parsed.launcherTheme,
                },
              }
            : options
        return options.handlers?.launcher
          ? options.handlers.launcher()
          : executeLauncherCommand(launcherOptions)
      }
      return {
        exitCode: 0,
        stdout: `${formatHelp(parsed.command)}\n`,
        stderr: '',
      }
    }

    case 'version':
      return {
        exitCode: 0,
        stdout: `${CLI_NAME} ${CLI_VERSION}\n`,
        stderr: '',
      }

    case 'ctl':
      if (options.handlers?.ctl !== undefined) {
        return options.handlers.ctl(parsed)
      }
      return runCtl(parsed.args, options.env !== undefined ? { env: options.env } : {})

    case 'run':
      return dispatchWithRunConfig(parsed, options, options.handlers?.run, (cmd, cfg) =>
        runWithOptionalLauncherReturn(cmd, cfg, (runOpts) => executeRunCommand(cmd, cfg, runOpts)),
      )

    case 'resume':
      return dispatchWithRunConfig(parsed, options, options.handlers?.resume, (cmd, cfg) =>
        runWithOptionalLauncherReturn(cmd, cfg, (runOpts) =>
          executeResumeCommand(cmd, cfg, runOpts),
        ),
      )

    case 'follow-up':
      return dispatchWithRunConfig(parsed, options, options.handlers?.followUp, (cmd, cfg) =>
        runWithOptionalLauncherReturn(cmd, cfg, (runOpts) =>
          executeFollowUpCommand(cmd, cfg, runOpts),
        ),
      )

    case 'status':
      return options.handlers?.status
        ? options.handlers.status(parsed)
        : handleStatusCommand(parsed, {
            ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
            ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
          })

    case 'doctor':
      return options.handlers?.doctor
        ? options.handlers.doctor(parsed)
        : handleDoctorCommand(parsed, {
            ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
            ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
            ...(options.env !== undefined ? { env: options.env } : {}),
            ...(options.isInteractiveTty !== undefined ? { isTty: options.isInteractiveTty } : {}),
          })

    case 'update':
      return options.handlers?.update
        ? options.handlers.update(parsed)
        : handleUpdateCommand(parsed, {
            currentVersion: CLI_VERSION,
            ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
            ...(options.env !== undefined ? { env: options.env } : {}),
            ...(options.updateChannelInfo !== undefined
              ? { channelInfo: options.updateChannelInfo }
              : {}),
            ...(options.updateStatePath !== undefined
              ? { statePath: options.updateStatePath }
              : {}),
            ...options.updateOptions,
          })

    default: {
      const inspectCommand: ParsedInspectCommand = parsed
      return options.handlers?.inspect
        ? options.handlers.inspect(inspectCommand)
        : handleInspectCommand(inspectCommand, {
            ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
            ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
          })
    }
  }
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  io: CliIo = {},
  options: RunCliOptions = {},
): Promise<number> {
  const stdout = io.stdout ?? process.stdout
  const stderr = io.stderr ?? process.stderr
  const inferredInteractiveTty =
    options.isInteractiveTty ??
    (options.terminal !== undefined
      ? true
      : io.stdout !== undefined
        ? false
        : process.stdin.isTTY && process.stdout.isTTY)

  const entryUpdate = await runEntryAutoUpdate({
    entry: 'cli',
    argv,
    currentVersion: CLI_VERSION,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    isTty: inferredInteractiveTty,
    ...(options.disableAutoUpdate === true ? { disableScheduling: true } : {}),
    ...(options.updateChannelInfo !== undefined ? { channelInfo: options.updateChannelInfo } : {}),
    ...(options.autoUpdateFn !== undefined ? { autoUpdateFn: options.autoUpdateFn } : {}),
  })
  if (entryUpdate.kind === 'busy') {
    stderr.write(`${entryUpdate.message}\n`)
    return 1
  }

  const result = await runCli(argv, {
    ...options,
    isInteractiveTty: inferredInteractiveTty,
    io: { stdout, stderr },
    ...(options.updateChannelInfo === undefined && options.detectUpdateChannel === undefined
      ? { updateChannelInfo: entryUpdate.channelInfo }
      : {}),
    ...(options.updateStatePath === undefined && entryUpdate.statePath !== null
      ? { updateStatePath: entryUpdate.statePath }
      : {}),
    ...(options.updateAutoScheduled === undefined && entryUpdate.result.status === 'scheduled'
      ? { updateAutoScheduled: true }
      : {}),
  })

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
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `Fatal error: ${error instanceof Error ? error.message : String(error)}\n`,
      )
      process.exitCode = 1
    })
}
