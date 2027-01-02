import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  AsyncEventQueue,
  formatErrorMessage,
  getErrorCode,
  isRecord,
  NdjsonLineSplitter,
  writeTextAndCloseStdin,
  type AgentStartOptions,
  type AgentTurnEvent,
  type CliAvailabilityResult,
} from '@/adapters/driver'
import {
  mergeEnvRecords,
  resolveExecutableOnPath,
  resolveExecutableOnPathSync,
} from '@/adapters/path-utils'
import {
  buildSpawnPlan,
  buildWindowsCmdCommandLine,
  escapeWindowsCmdArg,
  escapeWindowsCmdCommand,
  runWindowsTaskkill,
  stopWindowsProcessTree,
  tryUnwrapWindowsCmdShim,
  type BuildSpawnPlanRuntime,
  type ResolvedSpawnPlan,
  type StopWindowsProcessTreeOptions,
  type TaskkillProcessLike,
  type TaskkillSpawnFn,
  type UnwrappedWindowsCmdShim,
  type WindowsTaskkillOptions,
} from '@/adapters/windows-spawn'

export {
  buildSpawnPlan,
  buildWindowsCmdCommandLine,
  escapeWindowsCmdArg,
  escapeWindowsCmdCommand,
  resolveExecutableOnPath,
  resolveExecutableOnPathSync,
  runWindowsTaskkill,
  stopWindowsProcessTree,
  tryUnwrapWindowsCmdShim,
  type BuildSpawnPlanRuntime,
  type ResolvedSpawnPlan,
  type StopWindowsProcessTreeOptions,
  type TaskkillProcessLike,
  type TaskkillSpawnFn,
  type UnwrappedWindowsCmdShim,
  type WindowsTaskkillOptions,
}

export const DEFAULT_STOP_GRACE_MS = 3_000
export const DEFAULT_PROBE_TIMEOUT_MS = 5_000

const GROUP_POLL_INTERVAL_MS = 15
const SIGKILL_REAP_TIMEOUT_MS = 500

export interface SpawnManagedOptions {
  command: string
  args: readonly string[]
  cwd: string
  env: Record<string, string>
  stopGraceMs?: number
  windowsVerbatimArguments?: boolean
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

export function isProcessGroupAlive(pid: number): boolean {
  if (process.platform === 'win32') {
    return false
  }
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return getErrorCode(error) === 'EPERM'
  }
}

export function signalProcessGroup(
  child: Pick<ChildProcessWithoutNullStreams, 'pid' | 'kill'>,
  signal: NodeJS.Signals,
  options: {
    readonly platform?: NodeJS.Platform
    readonly killTree?: (pid: number) => Promise<void>
  } = {},
): void {
  const pid = child.pid
  if (pid === undefined) {
    return
  }

  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    try {
      process.kill(-pid, signal)
      return
    } catch {
      // Process group may already be gone; fall through to direct child kill just in case.
    }
    try {
      child.kill(signal)
    } catch {
      // Process already exited.
    }
    return
  }

  void stopWindowsProcessTree(
    child,
    signal,
    options.killTree !== undefined ? { killTree: options.killTree } : undefined,
  )
}

async function waitForGroupReap(pid: number): Promise<void> {
  const deadline = Date.now() + SIGKILL_REAP_TIMEOUT_MS
  while (isProcessGroupAlive(pid) && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, GROUP_POLL_INTERVAL_MS)
      timer.unref()
    })
  }
}

export function spawnManagedProcess(options: SpawnManagedOptions): ManagedProcess {
  const plan = buildSpawnPlan(options)
  const child = spawn(plan.command, [...plan.args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: plan.detached,
    ...(plan.windowsHide ? { windowsHide: true } : {}),
    ...(plan.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  })

  const defaultGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS
  let running = true
  let exitResult: ProcessExitInfo | undefined
  let stopPromise: Promise<ProcessExitInfo> | undefined
  let spawnErr: Error | undefined
  let forceKillRequested = false
  const forceKillWakeups = new Set<() => void>()

  const wakeForceKillWaiters = (): void => {
    for (const wake of forceKillWakeups) {
      wake()
    }
    forceKillWakeups.clear()
  }

  const waitMsOrForceKill = (ms: number): Promise<void> => {
    if (ms <= 0 || forceKillRequested) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      const onDone = (): void => {
        clearTimeout(timer)
        forceKillWakeups.delete(onDone)
        resolve()
      }
      const timer = setTimeout(onDone, ms)
      timer.unref()
      forceKillWakeups.add(onDone)
    })
  }

  const isForceKillRequested = (): boolean => forceKillRequested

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

  const waitForExitOrTimeout = async (ms: number): Promise<void> => {
    if (!running || ms <= 0 || forceKillRequested) {
      return
    }
    let onDone: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<void>((resolve) => {
      onDone = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        if (onDone !== undefined) {
          forceKillWakeups.delete(onDone)
        }
        resolve()
      }
      timer = setTimeout(onDone, ms)
      timer.unref()
      forceKillWakeups.add(onDone)
    })
    try {
      await Promise.race([exited, timeoutPromise])
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
      if (onDone !== undefined) {
        forceKillWakeups.delete(onDone)
      }
    }
  }

  const drainProcessGroup = async (
    pid: number,
    graceMs: number,
    alreadySignaled: boolean,
    initialSignal: NodeJS.Signals,
    deadline: number,
  ): Promise<void> => {
    if (!isProcessGroupAlive(pid)) {
      return
    }

    if (forceKillRequested || initialSignal === 'SIGKILL') {
      signalProcessGroup(child, 'SIGKILL')
      await waitForGroupReap(pid)
      return
    }

    let groupDeadline = deadline
    if (!alreadySignaled) {
      signalProcessGroup(child, initialSignal)
      groupDeadline = Date.now() + graceMs
    }

    while (isProcessGroupAlive(pid) && !isForceKillRequested()) {
      const remaining = groupDeadline - Date.now()
      if (remaining <= 0) {
        break
      }
      await waitMsOrForceKill(Math.min(GROUP_POLL_INTERVAL_MS, remaining))
    }

    if (isProcessGroupAlive(pid)) {
      signalProcessGroup(child, 'SIGKILL')
      await waitForGroupReap(pid)
    }
  }

  const stop = (
    signal: NodeJS.Signals = 'SIGTERM',
    stopOptions: StopProcessOptions = {},
  ): Promise<ProcessExitInfo> => {
    if (signal === 'SIGKILL') {
      forceKillRequested = true
      if (process.platform === 'win32') {
        if (stopPromise !== undefined) {
          void stopWindowsProcessTree(child, 'SIGKILL', { isRunning: () => running })
        }
      } else {
        signalProcessGroup(child, 'SIGKILL')
      }
      wakeForceKillWaiters()
    }

    if (stopPromise !== undefined) {
      return stopPromise
    }

    const initialPid = child.pid
    if (
      exitResult !== undefined &&
      (initialPid === undefined || !isProcessGroupAlive(initialPid))
    ) {
      return Promise.resolve(exitResult)
    }

    stopPromise = (async (): Promise<ProcessExitInfo> => {
      const graceMs = Math.max(0, stopOptions.graceMs ?? defaultGraceMs)

      if (
        stopOptions.closeStdinFirst &&
        running &&
        !child.stdin.destroyed &&
        !child.stdin.writableEnded
      ) {
        try {
          child.stdin.end()
        } catch {
          // Ignore stdin close errors during teardown.
        }
        if (!forceKillRequested && signal !== 'SIGKILL' && running && graceMs > 0) {
          const eofWaitMs = Math.min(250, Math.max(25, Math.floor(graceMs / 4)))
          await waitForExitOrTimeout(eofWaitMs)
        }
      }

      const pid = child.pid
      if (pid === undefined) {
        return exited
      }

      if (process.platform === 'win32') {
        if (!running) {
          return exited
        }
        const effectiveSignal: NodeJS.Signals =
          forceKillRequested || signal === 'SIGKILL' ? 'SIGKILL' : signal
        await stopWindowsProcessTree(child, effectiveSignal, { isRunning: () => running })
        if (running) {
          await waitForExitOrTimeout(graceMs)
        }
        if (running) {
          await stopWindowsProcessTree(child, 'SIGKILL', { isRunning: () => running })
        }
        return exited
      }

      if (!running) {
        const info = await exited
        await drainProcessGroup(pid, graceMs, false, signal, Date.now() + graceMs)
        return info
      }

      if (forceKillRequested || signal === 'SIGKILL') {
        signalProcessGroup(child, 'SIGKILL')
        const info = await exited
        await waitForGroupReap(pid)
        return info
      }

      signalProcessGroup(child, signal)
      const deadline = Date.now() + graceMs

      await waitForExitOrTimeout(graceMs)

      if (running) {
        signalProcessGroup(child, 'SIGKILL')
      }

      const info = await exited
      await drainProcessGroup(pid, graceMs, true, signal, deadline)
      return info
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
  const env = mergeEnvRecords(process.env, options.env)

  const resolved = await resolveExecutableOnPath(command, { env })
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

export interface AllocatedEphemeralDir {
  readonly ephemeralDir: string
  readonly ownedByDriver: boolean
}

export function sanitizePathSegment(value: string, fallback = 'agent'): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned.length > 0 ? cleaned : fallback
}

export async function allocateEphemeralDir(
  options: Pick<AgentStartOptions, 'agentId' | 'runDir' | 'ephemeralDir'>,
  prefix: string,
): Promise<AllocatedEphemeralDir> {
  if (options.ephemeralDir !== undefined && options.ephemeralDir.length > 0) {
    await mkdir(options.ephemeralDir, { recursive: true })
    return { ephemeralDir: options.ephemeralDir, ownedByDriver: false }
  }
  if (options.runDir !== undefined && options.runDir.length > 0) {
    const parentDir = path.join(options.runDir, 'ephemeral')
    await mkdir(parentDir, { recursive: true })
    const ephemeralDir = await mkdtemp(
      path.join(parentDir, `${prefix}-${sanitizePathSegment(options.agentId)}-`),
    )
    return { ephemeralDir, ownedByDriver: true }
  }
  const ephemeralDir = await mkdtemp(path.join(os.tmpdir(), `sprawl-${prefix}-`))
  return { ephemeralDir, ownedByDriver: true }
}

export async function setupEphemeralDir<T>(
  options: Pick<AgentStartOptions, 'agentId' | 'runDir' | 'ephemeralDir'>,
  prefix: string,
  populate: (allocated: AllocatedEphemeralDir) => Promise<T>,
): Promise<T> {
  const allocated = await allocateEphemeralDir(options, prefix)
  try {
    return await populate(allocated)
  } catch (error) {
    if (allocated.ownedByDriver) {
      await rm(allocated.ephemeralDir, { recursive: true, force: true }).catch(() => {})
    }
    throw error
  }
}

export async function spawnManagedProcessWithCleanup(
  options: SpawnManagedOptions,
  ephemeral: Pick<AllocatedEphemeralDir, 'ephemeralDir' | 'ownedByDriver'>,
): Promise<ManagedProcess> {
  try {
    return spawnManagedProcess(options)
  } catch (error) {
    if (ephemeral.ownedByDriver) {
      await rm(ephemeral.ephemeralDir, { recursive: true, force: true }).catch(() => {})
    }
    throw error
  }
}

export interface NdjsonProcessSessionOptions {
  readonly driverName: string
  readonly protocolLabel: string
  readonly managed: ManagedProcess
  readonly onRecord: (
    record: Record<string, unknown>,
    emit: (event: AgentTurnEvent) => void,
  ) => void
  readonly onCleanup?: () => Promise<void>
  readonly formatStderrError?: (rawStderr: string) => string
}

export interface NdjsonProcessSession {
  readonly queue: AsyncEventQueue<AgentTurnEvent>
  readonly isStoppedByCaller: boolean
  emit(event: AgentTurnEvent): void
  stop(signal?: NodeJS.Signals): Promise<void>
}

export interface InterruptibleNdjsonSessionOptions {
  readonly driverName: string
  readonly protocolLabel: string
  readonly onRecord: (
    record: Record<string, unknown>,
    emit: (event: AgentTurnEvent) => void,
  ) => void
  readonly onTurnInterrupted?: () => void
  readonly onCleanup?: () => Promise<void>
  readonly formatStderrError?: (rawStderr: string) => string
}

export interface InterruptibleNdjsonSession {
  readonly queue: AsyncEventQueue<AgentTurnEvent>
  readonly activeManaged: ManagedProcess | undefined
  readonly isStoppedByCaller: boolean
  readonly isClosed: boolean
  readonly isInterruptInFlight: boolean
  readonly hasRunningProcess: boolean
  readonly canRespawn: boolean
  attach(managed: ManagedProcess): void
  ensureRunningProcess(spawnNext: () => ManagedProcess): ManagedProcess
  waitForInterrupt(): Promise<void>
  emit(event: AgentTurnEvent): void
  interrupt(): Promise<void>
  stop(signal?: NodeJS.Signals): Promise<void>
}

function createNdjsonLineProcessor(
  protocolLabel: string,
  onRecord: (record: Record<string, unknown>, emit: (event: AgentTurnEvent) => void) => void,
  emit: (event: AgentTurnEvent) => void,
): (line: string) => void {
  return (line: string): void => {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      emit({
        type: 'error',
        text: `Failed to parse ${protocolLabel} output: ${formatErrorMessage(error)}`,
        raw: line,
      })
      return
    }
    if (!isRecord(parsed)) {
      emit({
        type: 'error',
        text: `Unexpected non-object JSON record from ${protocolLabel} output`,
        raw: parsed,
      })
      return
    }
    onRecord(parsed, emit)
  }
}

function emitProcessExitError(params: {
  readonly driverName: string
  readonly info: ProcessExitInfo
  readonly stderrChunks: readonly string[]
  readonly stoppedByCaller: boolean
  readonly emit: (event: AgentTurnEvent) => void
  readonly formatStderrError?: (rawStderr: string) => string
}): void {
  const { driverName, info, stderrChunks, stoppedByCaller, emit, formatStderrError } = params
  if (info.spawnError !== undefined) {
    emit({
      type: 'error',
      text: `Failed to spawn ${driverName} process: ${info.spawnError.message}`,
      raw: info.spawnError,
    })
    return
  }
  if (!stoppedByCaller && (info.exitCode !== 0 || info.signal !== null)) {
    const rawStderr = stderrChunks.join('').trim()
    const stderrText =
      rawStderr.length > 0 && formatStderrError !== undefined
        ? formatStderrError(rawStderr)
        : rawStderr
    const detail =
      stderrText.length > 0
        ? stderrText
        : info.signal !== null
          ? `${driverName} process terminated by signal ${info.signal}`
          : `${driverName} process exited with code ${String(info.exitCode)}`
    emit({
      type: 'error',
      text: detail,
      ...(info.exitCode !== null ? { exitCode: info.exitCode } : {}),
    })
  }
}

/**
 * Persistent NDJSON event session supporting clean mid-turn `interrupt()` (stopping the
 * active child process without closing the event queue or cleaning up ephemeral config)
 * followed by seamless respawn on the next `sendTurn()`.
 */
export function createInterruptibleNdjsonSession(
  options: InterruptibleNdjsonSessionOptions,
): InterruptibleNdjsonSession {
  const { driverName, protocolLabel, onRecord, onTurnInterrupted, onCleanup, formatStderrError } =
    options
  const queue = new AsyncEventQueue<AgentTurnEvent>()
  const interruptedProcesses = new WeakSet<ManagedProcess>()

  let activeManaged: ManagedProcess | undefined
  let activeExitHandled: Promise<void> = Promise.resolve()
  let interruptInFlight: Promise<void> | undefined
  let awaitingRespawn = false
  let stoppedByCaller = false
  let closed = false
  let cleanupDone = false

  const emit = (event: AgentTurnEvent): void => {
    queue.push(event)
  }

  const runCleanup = async (): Promise<void> => {
    if (cleanupDone || onCleanup === undefined) {
      return
    }
    cleanupDone = true
    await onCleanup().catch(() => {})
  }

  const closeSession = async (exitCode?: number): Promise<void> => {
    awaitingRespawn = false
    const stray = activeManaged
    if (stray !== undefined) {
      activeManaged = undefined
      await stray.stop('SIGTERM').catch(() => {})
    }
    if (!closed) {
      closed = true
      emit({
        type: 'exit',
        ...(exitCode !== undefined ? { exitCode } : {}),
      })
      queue.close()
    }
    await runCleanup()
  }

  const processLine = createNdjsonLineProcessor(protocolLabel, onRecord, emit)

  const attach = (managed: ManagedProcess): void => {
    if (stoppedByCaller || closed) {
      void managed.stop('SIGTERM').catch(() => {})
      return
    }
    activeManaged = managed
    awaitingRespawn = false
    const splitter = new NdjsonLineSplitter()
    const stderrChunks: string[] = []

    managed.child.stdin.on('error', () => {
      // Stdin write errors are surfaced through writeJsonLine or process exit.
    })

    managed.child.stdout.on('data', (chunk: Buffer) => {
      for (const line of splitter.push(chunk)) {
        processLine(line)
      }
    })

    managed.child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk.toString('utf8'))
    })

    activeExitHandled = managed.exited.then(async (info) => {
      for (const line of splitter.flush()) {
        processLine(line)
      }

      if (managed.pid !== undefined && isProcessGroupAlive(managed.pid)) {
        await managed.stop('SIGTERM')
      }

      const wasActive = activeManaged === managed
      if (wasActive) {
        activeManaged = undefined
      }

      if (interruptedProcesses.has(managed) && !stoppedByCaller) {
        if (wasActive && !closed) {
          awaitingRespawn = true
        }
        onTurnInterrupted?.()
        return
      }

      if (!wasActive && !stoppedByCaller) {
        // Never allow a superseded process's exit callback to tear down or clean up a newer process.
        return
      }

      awaitingRespawn = false
      emitProcessExitError({
        driverName,
        info,
        stderrChunks,
        stoppedByCaller,
        emit,
        ...(formatStderrError !== undefined ? { formatStderrError } : {}),
      })

      await closeSession(info.exitCode ?? undefined)
    })
  }

  const ensureRunningProcess = (spawnNext: () => ManagedProcess): ManagedProcess => {
    if (stoppedByCaller || closed) {
      throw new Error(`Cannot send turn: ${driverName} session is no longer running`)
    }
    if (activeManaged !== undefined) {
      if (activeManaged.isRunning) {
        return activeManaged
      }
      throw new Error(`Cannot send turn: ${driverName} session is no longer running`)
    }
    if (!awaitingRespawn) {
      throw new Error(`Cannot send turn: ${driverName} session is no longer running`)
    }
    const nextManaged = spawnNext()
    attach(nextManaged)
    return nextManaged
  }

  const interrupt = (): Promise<void> => {
    if (stoppedByCaller || closed) {
      return Promise.resolve()
    }
    if (interruptInFlight !== undefined) {
      return interruptInFlight
    }
    const managed = activeManaged
    const exitHandled = activeExitHandled
    if (managed === undefined) {
      return Promise.resolve()
    }

    interruptedProcesses.add(managed)
    interruptInFlight = (async (): Promise<void> => {
      await managed.stop('SIGTERM')
      await exitHandled
    })().finally(() => {
      interruptInFlight = undefined
    })
    return interruptInFlight
  }

  return {
    queue,
    get activeManaged(): ManagedProcess | undefined {
      return activeManaged
    },
    get isStoppedByCaller(): boolean {
      return stoppedByCaller
    },
    get isClosed(): boolean {
      return closed
    },
    get isInterruptInFlight(): boolean {
      return interruptInFlight !== undefined
    },
    get hasRunningProcess(): boolean {
      return activeManaged !== undefined && activeManaged.isRunning
    },
    get canRespawn(): boolean {
      return !stoppedByCaller && !closed && awaitingRespawn && activeManaged === undefined
    },
    attach,
    ensureRunningProcess,
    async waitForInterrupt(): Promise<void> {
      if (interruptInFlight !== undefined) {
        await interruptInFlight
      }
    },
    emit,
    interrupt,
    async stop(signal?: NodeJS.Signals): Promise<void> {
      stoppedByCaller = true
      awaitingRespawn = false
      if (interruptInFlight !== undefined) {
        await interruptInFlight
      }
      const managed = activeManaged
      if (managed !== undefined) {
        await managed.stop(signal ?? 'SIGTERM', { closeStdinFirst: true })
        await activeExitHandled
      } else {
        await closeSession(0)
      }
    },
  }
}

export function attachNdjsonProcessSession(
  options: NdjsonProcessSessionOptions,
): NdjsonProcessSession {
  const { driverName, protocolLabel, managed, onRecord, onCleanup, formatStderrError } = options
  const queue = new AsyncEventQueue<AgentTurnEvent>()
  const splitter = new NdjsonLineSplitter()
  const stderrChunks: string[] = []
  let stoppedByCaller = false
  let cleanupDone = false

  const emit = (event: AgentTurnEvent): void => {
    queue.push(event)
  }

  const runCleanup = async (): Promise<void> => {
    if (cleanupDone || onCleanup === undefined) {
      return
    }
    cleanupDone = true
    await onCleanup().catch(() => {})
  }

  const processLine = createNdjsonLineProcessor(protocolLabel, onRecord, emit)

  managed.child.stdin.on('error', () => {
    // Stdin write errors are surfaced through writeJsonLine or process exit.
  })

  managed.child.stdout.on('data', (chunk: Buffer) => {
    for (const line of splitter.push(chunk)) {
      processLine(line)
    }
  })

  managed.child.stderr.on('data', (chunk: Buffer) => {
    stderrChunks.push(chunk.toString('utf8'))
  })

  const exitHandled = managed.exited.then(async (info) => {
    for (const line of splitter.flush()) {
      processLine(line)
    }

    if (managed.pid !== undefined && isProcessGroupAlive(managed.pid)) {
      await managed.stop('SIGTERM')
    }

    emitProcessExitError({
      driverName,
      info,
      stderrChunks,
      stoppedByCaller,
      emit,
      ...(formatStderrError !== undefined ? { formatStderrError } : {}),
    })

    emit({
      type: 'exit',
      ...(info.exitCode !== null ? { exitCode: info.exitCode } : {}),
    })
    queue.close()
    await runCleanup()
  })

  return {
    queue,
    get isStoppedByCaller(): boolean {
      return stoppedByCaller
    },
    emit,
    async stop(signal?: NodeJS.Signals): Promise<void> {
      stoppedByCaller = true
      await managed.stop(signal ?? 'SIGTERM', { closeStdinFirst: true })
      await exitHandled
    },
  }
}

export function writePromptToManagedStdin(params: {
  readonly managed: ManagedProcess
  readonly prompt: string
  readonly driverLabel: string
  readonly emit: (event: AgentTurnEvent) => void
  readonly shouldSuppressError: () => boolean
}): void {
  const { managed, prompt, driverLabel, emit, shouldSuppressError } = params
  void writeTextAndCloseStdin(managed.child.stdin, prompt, driverLabel).catch(
    async (error: unknown) => {
      const exitInfo = await Promise.race([managed.exited, Promise.resolve<undefined>(undefined)])
      if (exitInfo?.spawnError === undefined && !shouldSuppressError()) {
        emit({
          type: 'error',
          text: `Failed to write prompt to ${driverLabel} stdin: ${formatErrorMessage(error)}`,
          raw: error,
        })
      }
    },
  )
}
