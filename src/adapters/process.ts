import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  AsyncEventQueue,
  formatErrorMessage,
  getErrorCode,
  isRecord,
  NdjsonLineSplitter,
  type AgentStartOptions,
  type AgentTurnEvent,
  type CliAvailabilityResult,
} from '@/adapters/driver'
import {
  getEnvComSpec,
  isExecutableFileSync,
  isWindowsBatchFile,
  mergeEnvRecords,
  resolveExecutableOnPath,
  resolveExecutableOnPathSync,
} from '@/adapters/path-utils'

export { resolveExecutableOnPath, resolveExecutableOnPathSync }

export const DEFAULT_STOP_GRACE_MS = 3_000
export const DEFAULT_PROBE_TIMEOUT_MS = 5_000

const GROUP_POLL_INTERVAL_MS = 15
const SIGKILL_REAP_TIMEOUT_MS = 500
const WINDOWS_TASKKILL_TIMEOUT_MS = 5_000
const MAX_CMD_SHIM_BYTES = 16_384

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

export interface UnwrappedWindowsCmdShim {
  readonly command: string
  readonly prefixArgs: readonly string[]
}

export interface ResolvedSpawnPlan {
  readonly command: string
  readonly args: readonly string[]
  readonly windowsVerbatimArguments: boolean
  readonly windowsHide: boolean
  readonly detached: boolean
  readonly unwrappedFromBatch: boolean
  readonly usedCmdExe: boolean
}

export interface BuildSpawnPlanRuntime {
  readonly platform?: NodeJS.Platform
  readonly pathDelimiter?: string
}

export interface TaskkillProcessLike {
  once(event: 'error' | 'close', listener: () => void): unknown
  kill(): unknown
}

export type TaskkillSpawnFn = (
  command: string,
  args: readonly string[],
  options: { readonly stdio: 'ignore'; readonly windowsHide: true },
) => TaskkillProcessLike

export interface WindowsTaskkillOptions {
  readonly spawnFn?: TaskkillSpawnFn
  readonly timeoutMs?: number
}

export interface StopWindowsProcessTreeOptions {
  readonly killTree?: (pid: number) => Promise<void>
  readonly isRunning?: () => boolean
}

const ALLOWED_CMD_SHIM_SET_LINE = /^\s*@?set\s+(?:"?(?:dp0|_prog|pathext|_ret)\s*=)/i
const MODERN_NPM_CMD_SHIM_PATTERN =
  /endLocal\s*&\s*goto\s+#_undefined_#[^\r\n]*&\s*"%_prog%"\s+((?:--[^\s"]+\s+)*)"%dp0%[\\/]?([^"]+)"\s+%\*\s*$/im
const LEGACY_NPM_CMD_SHIM_PATTERN =
  /@?IF\s+EXIST\s+"%~dp0[\\/]?(node|bun)\.exe"[\s\S]*?"%~dp0[\\/]?(?:node|bun)\.exe"\s+((?:--[^\s"]+\s+)*)"%~dp0[\\/]?([^"]+)"\s+%\*/i
const CMD_SHIM_PROG_PATTERN = /set\s+"?_prog="?(?:%dp0%[\\/]?)?(node|bun)(?:\.exe)?"?/i

/**
 * Escapes a batch file path for `cmd.exe /d /s /c`.
 * Wraps the command in double quotes so spaces and `& | ( ) ^` are protected,
 * and breaks `%` outside quotes with `^%` to prevent env-var expansion.
 */
export function escapeWindowsCmdCommand(command: string): string {
  const sanitized = command.replace(/\r\n|\r|\n/g, ' ').replaceAll('"', '')
  const escapedPercent = sanitized.replaceAll('%', '"^%"')
  return `"${escapedPercent}"`
}

/**
 * Escapes an argument for invocation through `cmd.exe /d /s /c "..."` with
 * `windowsVerbatimArguments: true`.
 * - Normalizes CR/LF so raw newlines can never split or inject a second `cmd.exe` command.
 * - Applies MSVCRT `CommandLineToArgvW` backslash/quote escaping.
 * - Escapes `cmd.exe` metacharacters (`( ) % ! ^ " < > & |`) with leading `^`.
 */
export function escapeWindowsCmdArg(arg: string): string {
  const singleLine = arg.replace(/\r\n|\r|\n/g, ' ')
  const msvcrtQuoted = `"${singleLine.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`
  return msvcrtQuoted.replace(/[()%!^"<>&|]/g, '^$&')
}

/**
 * Builds the outer-quoted `/c` command line argument for `cmd.exe /d /s /c`.
 * With `/s` and `windowsVerbatimArguments: true`, `cmd.exe` strips only the
 * single outermost pair of quotes and executes the inner command verbatim.
 */
export function buildWindowsCmdCommandLine(command: string, args: readonly string[]): string {
  const parts = [escapeWindowsCmdCommand(command), ...args.map(escapeWindowsCmdArg)]
  return `"${parts.join(' ')}"`
}

function hasOnlyStandardCmdShimSetLines(content: string): boolean {
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!/^@?set\s+/i.test(trimmed) || /^@?setlocal\b/i.test(trimmed)) {
      continue
    }
    if (!ALLOWED_CMD_SHIM_SET_LINE.test(trimmed)) {
      return false
    }
  }
  return true
}

function parseSimpleBatchQuotedTokens(line: string): string[] | undefined {
  const tokens: string[] = []
  let index = 0
  while (index < line.length) {
    while (index < line.length && (line[index] === ' ' || line[index] === '\t')) {
      index += 1
    }
    if (index >= line.length) {
      break
    }
    if (line[index] !== '"') {
      return undefined
    }
    index += 1
    let value = ''
    let closed = false
    while (index < line.length) {
      const ch = line[index]
      if (ch === '"') {
        if (line[index + 1] === '"') {
          value += '"'
          index += 2
          continue
        }
        closed = true
        index += 1
        break
      }
      if (ch === '%' && line[index + 1] === '%') {
        value += '%'
        index += 2
        continue
      }
      if (ch === '%') {
        return undefined
      }
      value += ch
      index += 1
    }
    if (!closed) {
      return undefined
    }
    tokens.push(value)
  }
  return tokens.length > 0 ? tokens : undefined
}

function resolveRuntimeForCmdShim(
  shimDir: string,
  runtimeName: 'node' | 'bun',
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly platform: NodeJS.Platform
    readonly pathDelimiter?: string
  },
): string | undefined {
  const localRuntime = path.join(shimDir, `${runtimeName}.exe`)
  if (isExecutableFileSync(localRuntime, options.platform)) {
    return localRuntime
  }
  const onPath = resolveExecutableOnPathSync(runtimeName, {
    ...(options.env !== undefined ? { env: options.env } : {}),
    platform: options.platform,
    ...(options.pathDelimiter !== undefined ? { pathDelimiter: options.pathDelimiter } : {}),
  })
  if (onPath !== undefined && !isWindowsBatchFile(onPath)) {
    return onPath
  }
  return undefined
}

/**
 * Conservatively unwraps standard npm/bun `cmd-shim` wrappers and simple direct
 * `@echo off` `"<exe>" ... %*` shims (such as `sprawl-ctl.cmd`) so they can be
 * spawned directly without `cmd.exe`, preserving multi-line prompts, quotes,
 * JSON arguments, and special characters verbatim.
 */
export function tryUnwrapWindowsCmdShim(
  cmdFilePath: string,
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly platform?: NodeJS.Platform
    readonly pathDelimiter?: string
  } = {},
): UnwrappedWindowsCmdShim | undefined {
  const platform = options.platform ?? process.platform
  let content: string
  try {
    const fileStat = statSync(cmdFilePath)
    if (!fileStat.isFile() || fileStat.size > MAX_CMD_SHIM_BYTES) {
      return undefined
    }
    content = readFileSync(cmdFilePath, 'utf8')
  } catch {
    return undefined
  }

  const shimDir = path.dirname(cmdFilePath)

  // Pattern 1: Modern or legacy npm / bun cmd-shim targeting node or bun.
  if (hasOnlyStandardCmdShimSetLines(content)) {
    const modernMatch = MODERN_NPM_CMD_SHIM_PATTERN.exec(content)
    if (modernMatch !== null) {
      const progMatch = CMD_SHIM_PROG_PATTERN.exec(content)
      const runtimeName = progMatch?.[1]?.toLowerCase() === 'bun' ? 'bun' : 'node'
      const rawFlags = modernMatch[1]?.trim() ?? ''
      const relativeScript = modernMatch[2]
      if (relativeScript !== undefined && relativeScript.length > 0) {
        const targetScript = path.resolve(shimDir, relativeScript.replaceAll('\\', path.sep))
        const runtime = resolveRuntimeForCmdShim(shimDir, runtimeName, {
          ...(options.env !== undefined ? { env: options.env } : {}),
          platform,
          ...(options.pathDelimiter !== undefined ? { pathDelimiter: options.pathDelimiter } : {}),
        })
        try {
          if (runtime !== undefined && statSync(targetScript).isFile()) {
            const flags = rawFlags.length > 0 ? rawFlags.split(/\s+/) : []
            return { command: runtime, prefixArgs: [...flags, targetScript] }
          }
        } catch {
          // Fall through if target script does not exist.
        }
      }
    }

    const legacyMatch = LEGACY_NPM_CMD_SHIM_PATTERN.exec(content)
    if (legacyMatch !== null) {
      const runtimeName = legacyMatch[1]?.toLowerCase() === 'bun' ? 'bun' : 'node'
      const rawFlags = legacyMatch[2]?.trim() ?? ''
      const relativeScript = legacyMatch[3]
      if (relativeScript !== undefined && relativeScript.length > 0) {
        const targetScript = path.resolve(shimDir, relativeScript.replaceAll('\\', path.sep))
        const runtime = resolveRuntimeForCmdShim(shimDir, runtimeName, {
          ...(options.env !== undefined ? { env: options.env } : {}),
          platform,
          ...(options.pathDelimiter !== undefined ? { pathDelimiter: options.pathDelimiter } : {}),
        })
        try {
          if (runtime !== undefined && statSync(targetScript).isFile()) {
            const flags = rawFlags.length > 0 ? rawFlags.split(/\s+/) : []
            return { command: runtime, prefixArgs: [...flags, targetScript] }
          }
        } catch {
          // Fall through if target script does not exist.
        }
      }
    }
  }

  // Pattern 2: Simple single-command wrapper (`@echo off` + `"<exe>" "<arg>"... %*`).
  const nonEmptyLines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

  const commandLine =
    nonEmptyLines.length === 2 && /^@echo\s+off$/i.test(nonEmptyLines[0] ?? '')
      ? nonEmptyLines[1]
      : nonEmptyLines.length === 1
        ? nonEmptyLines[0]
        : undefined

  if (commandLine !== undefined && /\s+%\*$/.test(commandLine)) {
    const withoutStar = commandLine.replace(/\s+%\*$/, '').trim()
    const tokens = parseSimpleBatchQuotedTokens(withoutStar)
    const rawTarget = tokens?.[0]
    if (tokens !== undefined && rawTarget !== undefined && !isWindowsBatchFile(rawTarget)) {
      const resolvedTarget = isExecutableFileSync(rawTarget, platform)
        ? rawTarget
        : resolveExecutableOnPathSync(rawTarget, {
            ...(options.env !== undefined ? { env: options.env } : {}),
            platform,
            ...(options.pathDelimiter !== undefined
              ? { pathDelimiter: options.pathDelimiter }
              : {}),
          })
      if (resolvedTarget !== undefined && !isWindowsBatchFile(resolvedTarget)) {
        return {
          command: resolvedTarget,
          prefixArgs: tokens.slice(1),
        }
      }
    }
  }

  return undefined
}

export function buildSpawnPlan(
  options: Pick<SpawnManagedOptions, 'command' | 'args' | 'env' | 'windowsVerbatimArguments'>,
  runtime: BuildSpawnPlanRuntime = {},
): ResolvedSpawnPlan {
  const platform = runtime.platform ?? process.platform

  if (platform !== 'win32') {
    return {
      command: options.command,
      args: [...options.args],
      windowsVerbatimArguments: false,
      windowsHide: false,
      detached: true,
      unwrappedFromBatch: false,
      usedCmdExe: false,
    }
  }

  const resolvedCommand =
    resolveExecutableOnPathSync(options.command, {
      env: options.env,
      platform,
      ...(runtime.pathDelimiter !== undefined ? { pathDelimiter: runtime.pathDelimiter } : {}),
    }) ?? options.command

  if (options.windowsVerbatimArguments === true) {
    return {
      command: resolvedCommand,
      args: [...options.args],
      windowsVerbatimArguments: true,
      windowsHide: true,
      detached: false,
      unwrappedFromBatch: false,
      usedCmdExe: false,
    }
  }

  if (isWindowsBatchFile(resolvedCommand)) {
    const unwrapped = tryUnwrapWindowsCmdShim(resolvedCommand, {
      env: options.env,
      platform,
      ...(runtime.pathDelimiter !== undefined ? { pathDelimiter: runtime.pathDelimiter } : {}),
    })
    if (unwrapped !== undefined) {
      return {
        command: unwrapped.command,
        args: [...unwrapped.prefixArgs, ...options.args],
        windowsVerbatimArguments: false,
        windowsHide: true,
        detached: false,
        unwrappedFromBatch: true,
        usedCmdExe: false,
      }
    }

    const comSpec = getEnvComSpec(options.env) ?? 'cmd.exe'
    return {
      command: comSpec,
      args: ['/d', '/s', '/c', buildWindowsCmdCommandLine(resolvedCommand, options.args)],
      windowsVerbatimArguments: true,
      windowsHide: true,
      detached: false,
      unwrappedFromBatch: false,
      usedCmdExe: true,
    }
  }

  return {
    command: resolvedCommand,
    args: [...options.args],
    windowsVerbatimArguments: false,
    windowsHide: true,
    detached: false,
    unwrappedFromBatch: false,
    usedCmdExe: false,
  }
}

export function runWindowsTaskkill(
  pid: number,
  options: WindowsTaskkillOptions = {},
): Promise<void> {
  const spawnFn: TaskkillSpawnFn =
    options.spawnFn ?? ((cmd, args, opts) => spawn(cmd, [...args], opts))
  const timeoutMs = options.timeoutMs ?? WINDOWS_TASKKILL_TIMEOUT_MS

  return new Promise<void>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const finish = (): void => {
      if (settled) {
        return
      }
      settled = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      resolve()
    }

    let killer: TaskkillProcessLike
    try {
      killer = spawnFn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch {
      finish()
      return
    }

    timer = setTimeout(() => {
      try {
        killer.kill()
      } catch {
        // Ignore taskkill cleanup errors.
      }
      finish()
    }, timeoutMs)
    timer.unref()

    killer.once('error', finish)
    killer.once('close', finish)
  })
}

export async function stopWindowsProcessTree(
  child: Pick<ChildProcessWithoutNullStreams, 'pid' | 'kill'>,
  signal: NodeJS.Signals,
  options: StopWindowsProcessTreeOptions = {},
): Promise<void> {
  const pid = child.pid
  if (pid !== undefined) {
    const killTree = options.killTree ?? runWindowsTaskkill
    try {
      await killTree(pid)
    } catch {
      // Best-effort process tree teardown; fall through to direct child.kill().
    }
  }

  if (options.isRunning === undefined || options.isRunning()) {
    try {
      child.kill(signal)
    } catch {
      // Process already exited.
    }
  }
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
}

export interface NdjsonProcessSession {
  readonly queue: AsyncEventQueue<AgentTurnEvent>
  readonly isStoppedByCaller: boolean
  emit(event: AgentTurnEvent): void
  stop(signal?: NodeJS.Signals): Promise<void>
}

export function attachNdjsonProcessSession(
  options: NdjsonProcessSessionOptions,
): NdjsonProcessSession {
  const { driverName, protocolLabel, managed, onRecord, onCleanup } = options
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

  const processLine = (line: string): void => {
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

    if (info.spawnError !== undefined) {
      emit({
        type: 'error',
        text: `Failed to spawn ${driverName} process: ${info.spawnError.message}`,
        raw: info.spawnError,
      })
    } else if (!stoppedByCaller && (info.exitCode !== 0 || info.signal !== null)) {
      const stderrText = stderrChunks.join('').trim()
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
