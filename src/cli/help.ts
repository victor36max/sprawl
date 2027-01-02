import { DEFAULT_RUN_CONFIG } from '@/config'
import type { CliCommandName } from './parser'

const RUN_OPTION_LINES: readonly string[] = [
  `  -n, --max-branch, --branch-factor <N>  Max children per expansion, parent chooses 1..N (default: ${String(DEFAULT_RUN_CONFIG.branchFactor)})`,
  `  --max-depth <D>              Maximum tree depth, root a0 is 0 (default: ${String(DEFAULT_RUN_CONFIG.maxDepth)})`,
  `  --max-agents <M>             Cap on live (non-terminal) agents in the tree; completed/pruned branches free slots (default: ${String(DEFAULT_RUN_CONFIG.maxAgents)})`,
  `  --max-concurrent <C>         Max concurrent active agent processes (default: ${String(DEFAULT_RUN_CONFIG.maxConcurrent)})`,
  '  --max-time <duration>        Optional wall-clock timeout (e.g. 90s, 60m, 4h)',
  '  --max-cost <usd>             Optional spend cap in USD',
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

  if (command === 'doctor') {
    return [
      header,
      '',
      'Usage:',
      `  ${cliName} doctor [--json]`,
      '',
      'Description:',
      '  Verify runtime, version/update status, installed Harnesses/Profiles, active Pool, Workspace readiness, and config files.',
      '',
      'Options:',
      '  --json          Emit structured JSON diagnostic report',
      '  -h, --help      Show help for this command',
    ].join('\n')
  }

  if (command === 'update') {
    return [
      header,
      '',
      'Usage:',
      `  ${cliName} update [--check] [--json]`,
      '',
      'Description:',
      '  Check for or install sprawl updates (standalone POSIX binaries and verified global npm/bun/pnpm installs).',
      '  Set SPRAWL_NO_AUTO_UPDATE=1 or CLI_OTA_DISABLE=1 to disable automatic background update checks.',
      '',
      'Options:',
      '  --check         Check for available updates without installing',
      '  --json          Emit structured JSON output',
      '  -h, --help      Show help for this command',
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
    `  ${cliName} doctor [--json]`,
    `  ${cliName} update [--check] [--json]`,
    `  ${cliName} ctl <subcommand> [options]`,
    '',
    'Run Options:',
    ...RUN_OPTION_LINES,
    '',
    'Environment:',
    '  SPRAWL_NO_AUTO_UPDATE=1      Disable automatic background update checks (also CLI_OTA_DISABLE=1)',
    '',
    'Global Options:',
    '  -h, --help                   Show this help message',
    '  -v, --version                Show version information',
  ].join('\n')
}
