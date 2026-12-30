import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import packageJson from '../package.json' with { type: 'json' }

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

export function formatHelp(): string {
  return [
    `${CLI_NAME} ${CLI_VERSION} — token-insensitive CLI metaharness for recursive multi-agent swarms`,
    '',
    'Usage:',
    '  sprawl run "<problem prompt>" [options]',
    '  sprawl resume <run-id> [options]',
    '  sprawl status [run-id] [--json]',
    '  sprawl inspect <run-id> [--agent <id>] [--channel <name>] [--json]',
    '',
    'Options:',
    '  -h, --help      Show this help message',
    '  -v, --version   Show version information',
  ].join('\n')
}

export function runCli(argv: readonly string[]): CliResult {
  const firstArg = argv[0]

  if (firstArg === undefined || firstArg === '--help' || firstArg === '-h') {
    return {
      exitCode: 0,
      stdout: `${formatHelp()}\n`,
      stderr: '',
    }
  }

  if (firstArg === '--version' || firstArg === '-v') {
    return {
      exitCode: 0,
      stdout: `${CLI_NAME} ${CLI_VERSION}\n`,
      stderr: '',
    }
  }

  return {
    exitCode: 1,
    stdout: '',
    stderr: `Unknown command or option: ${firstArg}\nRun "${CLI_NAME} --help" for usage.\n`,
  }
}

export function main(argv: readonly string[] = process.argv.slice(2), io: CliIo = {}): number {
  const stdout = io.stdout ?? process.stdout
  const stderr = io.stderr ?? process.stderr
  const result = runCli(argv)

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
