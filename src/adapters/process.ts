import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import path from 'node:path'
import { getErrorCode, type CliAvailabilityResult } from '@/adapters/driver'

export const DEFAULT_STOP_GRACE_MS = 3_000
export const DEFAULT_PROBE_TIMEOUT_MS = 5_000

export interface SpawnManagedOptions {
  command: string
  args: readonly string[]
  cwd: string
  env: Record<string, string>
  stopGraceMs?: number
}

export interface ProcessExitInfo {
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly spawnError?: Error
}

export interface StopProcessOptions {
  closeStdinFirst?: boolean
  graceMs?: number
}

export interface ManagedProcess {
  readonly child: ChildProcessWithoutNullStreams
  readonly pid: number | undefined
  readonly exited: Promise<ProcessExitInfo>
  readonly isRunning: boolean
  stop(signal?: NodeJS.Signals, options?: StopProcessOptions): Promise<ProcessExitInfo>
}

export function signalProcessGroup(
  child: Pick<ChildProcessWithoutNullStreams, 'pid' | 'kill'>,
  signal: NodeJS.Signals,
): void {
  const pid = child.pid
  if (pid === undefined) {
    return
  }

  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal)
      return
    } catch (error) {
      const code = getErrorCode(error)
      if (code === 'ESRCH') {
        // Process group may already be gone; fall through to direct child kill just in case.
      }
    }
  }

  try {
    child.kill(signal)
  } catch {
    // Process already exited.
  }
}

export function spawnManagedProcess(options: SpawnManagedOptions): ManagedProcess {
  const detached = process.platform !== 'win32'
  const child = spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached,
  })

  const defaultGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS
  let running = true
  let exitResult: ProcessExitInfo | undefined
  let stopPromise: Promise<ProcessExitInfo> | undefined
  let spawnErr: Error | undefined

  const exited = new Promise<ProcessExitInfo>((resolve) => {
    let settled = false
    const finish = (info: ProcessExitInfo): void => {
      if (settled) {
        return
      }
      settled = true
      running = false
      exitResult = info
      resolve(info)
    }

    child.once('error', (error: Error) => {
      spawnErr = error
      finish({ exitCode: null, signal: null, spawnError: error })
    })

    child.once('close', (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (spawnErr !== undefined) {
        finish({ exitCode, signal, spawnError: spawnErr })
      } else {
        finish({ exitCode, signal })
      }
    })
  })

  const stop = (
    signal: NodeJS.Signals = 'SIGTERM',
    stopOptions: StopProcessOptions = {},
  ): Promise<ProcessExitInfo> => {
    if (exitResult !== undefined) {
      return Promise.resolve(exitResult)
    }
    if (stopPromise !== undefined) {
      return stopPromise
    }

    stopPromise = (async (): Promise<ProcessExitInfo> => {
      const graceMs = Math.max(0, stopOptions.graceMs ?? defaultGraceMs)

      if (stopOptions.closeStdinFirst && !child.stdin.destroyed && !child.stdin.writableEnded) {
        try {
          child.stdin.end()
        } catch {
          // Ignore stdin close errors during teardown.
        }
        if (signal !== 'SIGKILL' && running && graceMs > 0) {
          const eofWaitMs = Math.min(250, Math.max(25, Math.floor(graceMs / 4)))
          let eofTimer: ReturnType<typeof setTimeout> | undefined
          await Promise.race([
            exited,
            new Promise<void>((resolve) => {
              eofTimer = setTimeout(resolve, eofWaitMs)
              eofTimer.unref()
            }),
          ])
          if (eofTimer !== undefined) {
            clearTimeout(eofTimer)
          }
          if (!running) {
            return exited
          }
        }
      }

      if (child.pid === undefined) {
        return exited
      }

      signalProcessGroup(child, signal)

      if (signal === 'SIGKILL') {
        return exited
      }

      let timer: ReturnType<typeof setTimeout> | undefined
      const escalated = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          if (running) {
            signalProcessGroup(child, 'SIGKILL')
          }
          resolve()
        }, graceMs)
        timer.unref()
      })

      try {
        await Promise.race([exited, escalated])
        return await exited
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer)
        }
      }
    })()

    return stopPromise
  }

  return {
    child,
    get pid(): number | undefined {
      return child.pid
    },
    exited,
    get isRunning(): boolean {
      return running
    },
    stop,
  }
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const fileStat = await stat(filePath)
    if (!fileStat.isFile()) {
      return false
    }
    await access(filePath, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function resolveExecutableOnPath(
  command: string,
  pathEnv: string | undefined = process.env['PATH'],
): Promise<string | undefined> {
  if (command.length === 0) {
    return undefined
  }

  if (command.includes('/') || command.includes('\\')) {
    return (await isExecutableFile(command)) ? command : undefined
  }

  const dirs = (pathEnv ?? '').split(path.delimiter).filter((entry) => entry.length > 0)
  for (const dir of dirs) {
    const candidate = path.join(dir, command)
    if (await isExecutableFile(candidate)) {
      return candidate
    }
  }

  return undefined
}

export interface ProbeCliOptions {
  readonly versionArgs?: readonly string[]
  readonly timeoutMs?: number
  readonly env?: Record<string, string>
  readonly cwd?: string
}

export async function probeCliAvailability(
  command: string,
  options: ProbeCliOptions = {},
): Promise<CliAvailabilityResult> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value
    }
  }
  if (options.env !== undefined) {
    for (const [key, value] of Object.entries(options.env)) {
      env[key] = value
    }
  }

  const resolved = await resolveExecutableOnPath(command, env['PATH'])
  if (resolved === undefined) {
    return {
      available: false,
      reason: `Command "${command}" not found on PATH`,
    }
  }

  const versionArgs = options.versionArgs ?? ['--version']
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const managed = spawnManagedProcess({
    command: resolved,
    args: versionArgs,
    cwd: options.cwd ?? process.cwd(),
    env,
    stopGraceMs: 500,
  })

  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  managed.child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
  managed.child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))

  // Close stdin immediately so CLIs that read stdin do not hang on version checks.
  managed.child.stdin.end()

  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      void managed.stop('SIGTERM', { graceMs: 500 }).finally(resolve)
    }, timeoutMs)
    timer.unref()
  })

  const exitInfo = await Promise.race([managed.exited, timeoutPromise.then(() => managed.exited)])

  if (timer !== undefined) {
    clearTimeout(timer)
  }

  if (timedOut) {
    return {
      available: false,
      reason: `Command "${command}" timed out after ${timeoutMs}ms while checking version`,
    }
  }

  if (exitInfo.spawnError !== undefined) {
    return {
      available: false,
      reason: `Failed to execute "${command}": ${exitInfo.spawnError.message}`,
    }
  }

  const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim()
  const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()

  if (exitInfo.exitCode !== 0) {
    const detail = stderr || stdout || `exit code ${String(exitInfo.exitCode)}`
    return {
      available: false,
      reason: `Command "${command}" failed version check: ${detail}`,
    }
  }

  const versionLine = (stdout || stderr).split(/\r?\n/)[0]?.trim()
  return versionLine !== undefined && versionLine.length > 0
    ? { available: true, version: versionLine }
    : { available: true }
}
