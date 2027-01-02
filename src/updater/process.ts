import { spawn } from 'node:child_process'
import { signalProcessGroup } from '@/adapters/process'
import { detectInstallChannel, SPRAWL_OTA_PRODUCT, type InstallChannelDetection } from './channel'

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
}

export type RunPackageManagerFn = (
  command: readonly string[],
  options: RunPackageManagerOptions,
) => Promise<PackageManagerRunResult>

export type RelaunchExecutableFn = (
  args: readonly string[],
  options?: {
    readonly cwd?: string
    readonly env?: Readonly<Record<string, string | undefined>>
  },
) => Promise<number>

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
    const platform = process.platform
    const killGraceMs = Math.max(0, options.killGraceMs ?? PROCESS_GROUP_KILL_GRACE_MS)
    const child = spawn(executable, command.slice(1), {
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: platform !== 'win32',
      windowsHide: true,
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

export function resolveRelaunchInvocation(
  args: readonly string[],
  options: {
    readonly channelInfo?: InstallChannelDetection
    readonly execPath?: string
    readonly argv1?: string
  } = {},
): { readonly command: string; readonly args: readonly string[] } {
  const channelInfo = options.channelInfo ?? detectInstallChannel()
  const execPath = options.execPath ?? process.execPath
  const argv1 = options.argv1 ?? process.argv[1]

  if (channelInfo.channel === 'standalone' && channelInfo.binaryPath !== undefined) {
    return {
      command: channelInfo.binaryPath,
      args: [...args],
    }
  }

  if (argv1 !== undefined && argv1.length > 0) {
    const normalized = argv1.replaceAll('\\', '/').toLowerCase()
    // pnpm global upgrades update the bin symlink to a new .pnpm/sprawl@<ver> directory;
    // re-execing the `sprawl` command on PATH picks up the newly installed version cleanly.
    if (normalized.includes('/.pnpm/')) {
      return {
        command: SPRAWL_OTA_PRODUCT.binaryName,
        args: [...args],
      }
    }
    return {
      command: execPath,
      args: [argv1, ...args],
    }
  }

  return {
    command: SPRAWL_OTA_PRODUCT.binaryName,
    args: [...args],
  }
}

export function relaunchUpdatedExecutable(
  args: readonly string[],
  options: {
    readonly cwd?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly channelInfo?: InstallChannelDetection
  } = {},
): Promise<number> {
  const invocation = resolveRelaunchInvocation(
    args,
    options.channelInfo !== undefined ? { channelInfo: options.channelInfo } : {},
  )
  return new Promise<number>((resolveExit) => {
    const child = spawn(invocation.command, [...invocation.args], {
      cwd: options.cwd ?? process.cwd(),
      env: options.env ?? process.env,
      stdio: 'inherit',
    })
    child.once('error', () => {
      resolveExit(1)
    })
    child.once('close', (code, signal) => {
      if (code !== null) {
        resolveExit(code)
        return
      }
      if (signal === 'SIGINT') {
        resolveExit(130)
        return
      }
      if (signal === 'SIGTERM') {
        resolveExit(143)
        return
      }
      resolveExit(1)
    })
  })
}
