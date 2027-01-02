import { spawn } from 'node:child_process'
import { signalProcessGroup } from '@/adapters/process'
import { buildSpawnPlan, type ResolvedSpawnPlan } from '@/adapters/windows-spawn'

export const PROCESS_GROUP_KILL_GRACE_MS = 2_000
const POST_SIGKILL_REAP_FALLBACK_MS = 500

export type PackageManagerRunResult = {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export interface RunPackageManagerOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly timeoutMs: number
  readonly signal?: AbortSignal
  readonly killGraceMs?: number
  readonly platform?: NodeJS.Platform
  readonly pathDelimiter?: string
}

export interface FormatReloadHandoffOptions {
  readonly target: 'launcher' | 'run'
  readonly runId?: string
  readonly runTerminal?: boolean
  readonly version?: string
  readonly waitingWorker: boolean
  readonly alreadyInstalled: boolean
}

function normalizeSpawnEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const normalized: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      normalized[key] = value
    }
  }
  return normalized
}

export function resolvePackageManagerSpawnPlan(
  command: readonly string[],
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly platform?: NodeJS.Platform
    readonly pathDelimiter?: string
  } = {},
): ResolvedSpawnPlan {
  const executable = command[0] ?? ''
  return buildSpawnPlan(
    {
      command: executable,
      args: command.slice(1),
      env: normalizeSpawnEnv(options.env ?? process.env),
    },
    {
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.pathDelimiter !== undefined ? { pathDelimiter: options.pathDelimiter } : {}),
    },
  )
}

export type RunPackageManagerFn = (
  command: readonly string[],
  options: RunPackageManagerOptions,
) => Promise<PackageManagerRunResult>

export function runPackageManagerCommand(
  command: readonly string[],
  options: RunPackageManagerOptions,
): Promise<PackageManagerRunResult> {
  const executable = command[0]
  if (executable === undefined || executable.length === 0) {
    return Promise.resolve({
      exitCode: 1,
      stdout: '',
      stderr: 'Empty package manager command',
    })
  }

  if (options.signal?.aborted === true) {
    return Promise.resolve({
      exitCode: 130,
      stdout: '',
      stderr: 'Command aborted',
    })
  }

  return new Promise<PackageManagerRunResult>((resolvePromise) => {
    const platform = options.platform ?? process.platform
    const killGraceMs = Math.max(0, options.killGraceMs ?? PROCESS_GROUP_KILL_GRACE_MS)
    const spawnEnv = normalizeSpawnEnv(options.env ?? process.env)
    const plan = resolvePackageManagerSpawnPlan(command, {
      env: spawnEnv,
      platform,
      ...(options.pathDelimiter !== undefined ? { pathDelimiter: options.pathDelimiter } : {}),
    })
    const child = spawn(plan.command, [...plan.args], {
      env: spawnEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: plan.detached,
      windowsHide: true,
      ...(plan.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    })

    let stdout = ''
    let stderr = ''
    let settled = false
    let terminationReason: 'timeout' | 'abort' | null = null
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let forceFinishTimer: ReturnType<typeof setTimeout> | undefined

    const finish = (result: PackageManagerRunResult): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timeoutTimer)
      if (killTimer !== undefined) {
        clearTimeout(killTimer)
        killTimer = undefined
      }
      if (forceFinishTimer !== undefined) {
        clearTimeout(forceFinishTimer)
        forceFinishTimer = undefined
      }
      options.signal?.removeEventListener('abort', onAbort)
      resolvePromise(result)
    }

    const buildTerminatedResult = (reason: 'timeout' | 'abort'): PackageManagerRunResult => {
      if (reason === 'timeout') {
        return {
          exitCode: 124,
          stdout,
          stderr:
            stderr.length > 0 ? stderr : `Command timed out after ${String(options.timeoutMs)}ms`,
        }
      }
      return {
        exitCode: 130,
        stdout,
        stderr: stderr.length > 0 ? stderr : 'Command aborted',
      }
    }

    const escalateTermination = (reason: 'timeout' | 'abort'): void => {
      if (settled || terminationReason !== null) {
        return
      }
      terminationReason = reason
      clearTimeout(timeoutTimer)

      if (child.pid === undefined) {
        finish(buildTerminatedResult(reason))
        return
      }

      // Send SIGTERM to the entire child process group, then wait for close.
      // Only escalate to SIGKILL after killGraceMs if the process group hasn't exited.
      signalProcessGroup(child, 'SIGTERM', { platform })
      killTimer = setTimeout(() => {
        if (settled) {
          return
        }
        signalProcessGroup(child, 'SIGKILL', { platform })
        forceFinishTimer = setTimeout(() => {
          child.stdout?.destroy()
          child.stderr?.destroy()
          finish(buildTerminatedResult(reason))
        }, POST_SIGKILL_REAP_FALLBACK_MS)
        forceFinishTimer.unref()
      }, killGraceMs)
      killTimer.unref()
    }

    const onAbort = (): void => {
      escalateTermination('abort')
    }

    options.signal?.addEventListener('abort', onAbort, { once: true })

    const timeoutTimer = setTimeout(() => {
      escalateTermination('timeout')
    }, options.timeoutMs)
    timeoutTimer.unref()

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 32_768) {
        stdout += chunk
      }
    })

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 32_768) {
        stderr += chunk
      }
    })

    child.once('error', (error) => {
      finish({
        exitCode: 1,
        stdout,
        stderr: error.message,
      })
    })

    child.once('close', (code) => {
      if (terminationReason !== null) {
        finish(buildTerminatedResult(terminationReason))
        return
      }
      finish({
        exitCode: code ?? 1,
        stdout,
        stderr,
      })
    })
  })
}

export function formatReloadHandoffMessage(options: FormatReloadHandoffOptions): string {
  const versionSuffix = options.version !== undefined ? ` v${options.version}` : ''
  if (options.target === 'run' && options.runId !== undefined) {
    const resumeCmd = `sprawl resume ${options.runId}`
    const exitVerb = options.runTerminal === true ? 'Exiting' : 'Paused'
    const reopenVerb = options.runTerminal === true ? 'Reopen' : 'Resume'
    if (options.alreadyInstalled) {
      return `${exitVerb} run ${options.runId} to reload sprawl${versionSuffix}.\n${reopenVerb} on the updated version:\n  ${resumeCmd}\n`
    }
    if (options.waitingWorker) {
      return `${exitVerb} run ${options.runId} so the background updater can finish installing sprawl${versionSuffix}.\n${reopenVerb} on the updated version:\n  ${resumeCmd}\n`
    }
    return `${exitVerb} run ${options.runId} to update sprawl${versionSuffix}.\nInstall and ${reopenVerb.toLowerCase()} on the updated version:\n  sprawl update && ${resumeCmd}\n`
  }

  if (options.alreadyInstalled) {
    return `sprawl${versionSuffix} is ready.\nRestart on the updated version:\n  sprawl\n`
  }
  if (options.waitingWorker) {
    return `Exiting sprawl so the background updater can finish installing${versionSuffix}.\nRestart on the updated version:\n  sprawl\n`
  }
  return `sprawl${versionSuffix} is available.\nInstall and restart on the updated version:\n  sprawl update && sprawl\n`
}
