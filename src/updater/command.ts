import type { ParsedUpdateCommand } from '@/cli/parser'
import {
  executeUpdateOperation,
  type ExecuteUpdateOptions,
  type UpdateExecutionResult,
} from './worker'

export interface UpdateCommandResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export interface UpdateSignalTarget {
  on(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown
  off(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown
}

export interface HandleUpdateCommandOptions extends Omit<ExecuteUpdateOptions, 'mode'> {
  readonly signalTarget?: UpdateSignalTarget
}

export function formatUpdateResult(
  result: UpdateExecutionResult,
  options: { readonly checkOnly: boolean },
): string {
  switch (result.status) {
    case 'current':
      return `sprawl v${result.currentVersion} is up to date (${result.channel}).\n`

    case 'available':
      return (
        [
          `Update available: sprawl v${result.latestVersion ?? 'unknown'} (current v${result.currentVersion}, channel: ${result.channel}).`,
          'Run "sprawl update" to download, verify, and install the update.',
        ].join('\n') + '\n'
      )

    case 'updated':
      return `Updated sprawl from v${result.currentVersion} to v${result.latestVersion ?? result.stagedVersion ?? 'latest'} (${result.channel}). Restart sprawl to use the new version.\n`

    case 'deferred':
      return (
        [
          `Update to v${result.latestVersion ?? 'latest'} deferred (${result.reason ?? 'active sprawl runs detected'}).`,
          'Wait for active runs to finish or pause, then re-run "sprawl update".',
        ].join('\n') + '\n'
      )

    case 'locked':
      return `Another sprawl update is currently in progress. Wait for it to finish and try again.\n`

    case 'manual_required': {
      const lines: string[] = []
      if (options.checkOnly && result.latestVersion !== undefined) {
        lines.push(
          `Update available: sprawl v${result.latestVersion} (current v${result.currentVersion}, channel: ${result.channel}).`,
        )
      } else if (result.latestVersion !== undefined) {
        lines.push(
          `Manual update required for sprawl v${result.latestVersion} (current v${result.currentVersion}, channel: ${result.channel}).`,
        )
      } else {
        lines.push(
          `Manual update required for sprawl v${result.currentVersion} (channel: ${result.channel}).`,
        )
      }
      if (result.reason !== undefined) {
        lines.push(`Reason: ${result.reason}`)
      }
      if (result.command !== undefined && result.command.length > 0) {
        lines.push(`Command: ${result.command.join(' ')}`)
      }
      if (result.manualHint !== undefined) {
        lines.push(`Next step: ${result.manualHint}`)
      }
      return `${lines.join('\n')}\n`
    }

    case 'skipped':
      return `Update check skipped for "${result.channel}" install${result.reason !== undefined ? `: ${result.reason}` : ''}.\n`

    case 'error':
    default:
      return `Update check failed (${result.channel}): ${result.reason ?? 'Unknown error'}\n`
  }
}

export async function handleUpdateCommand(
  command: Pick<ParsedUpdateCommand, 'check' | 'json'>,
  options: HandleUpdateCommandOptions,
): Promise<UpdateCommandResult> {
  const { signalTarget = process, signal: callerSignal, ...executeOptions } = options
  const controller = new AbortController()
  const signalState: { received: 'SIGINT' | 'SIGTERM' | null } = { received: null }

  const onSigInt = (): void => {
    if (signalState.received === null) {
      signalState.received = 'SIGINT'
    }
    if (!controller.signal.aborted) {
      controller.abort(new Error('Update aborted by SIGINT'))
    }
  }

  const onSigTerm = (): void => {
    if (signalState.received === null) {
      signalState.received = 'SIGTERM'
    }
    if (!controller.signal.aborted) {
      controller.abort(new Error('Update aborted by SIGTERM'))
    }
  }

  signalTarget.on('SIGINT', onSigInt)
  signalTarget.on('SIGTERM', onSigTerm)

  const combinedSignal =
    callerSignal !== undefined
      ? AbortSignal.any([callerSignal, controller.signal])
      : controller.signal

  let result: UpdateExecutionResult
  try {
    result = await executeUpdateOperation({
      ...executeOptions,
      signal: combinedSignal,
      mode: command.check ? 'check' : 'explicit',
    })
  } finally {
    signalTarget.off('SIGINT', onSigInt)
    signalTarget.off('SIGTERM', onSigTerm)
  }

  const receivedSignal = signalState.received
  if (receivedSignal !== null) {
    const signalExitCode = receivedSignal === 'SIGINT' ? 130 : 143
    const effectiveResult: UpdateExecutionResult =
      result.status === 'skipped'
        ? { ...result, reason: `Update aborted by ${receivedSignal}` }
        : result
    if (command.json) {
      return {
        exitCode: signalExitCode,
        stdout: `${JSON.stringify(effectiveResult, null, 2)}\n`,
        stderr: '',
      }
    }
    if (effectiveResult.status === 'skipped' || effectiveResult.status === 'error') {
      return {
        exitCode: signalExitCode,
        stdout: '',
        stderr: `Update aborted by ${receivedSignal}.\n`,
      }
    }
    return {
      exitCode: signalExitCode,
      stdout: formatUpdateResult(effectiveResult, { checkOnly: command.check }),
      stderr: '',
    }
  }

  const exitCode = result.status === 'error' ? 1 : 0
  if (command.json) {
    return {
      exitCode,
      stdout: `${JSON.stringify(result, null, 2)}\n`,
      stderr: '',
    }
  }

  const text = formatUpdateResult(result, { checkOnly: command.check })
  if (result.status === 'error') {
    return {
      exitCode: 1,
      stdout: '',
      stderr: text,
    }
  }

  return {
    exitCode: 0,
    stdout: text,
    stderr: '',
  }
}
