import { spawn, type ChildProcess } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  getEnvComSpec,
  isExecutableFileSync,
  isWindowsBatchFile,
  resolveExecutableOnPathSync,
} from '@/adapters/path-utils'

const WINDOWS_TASKKILL_TIMEOUT_MS = 5_000
const MAX_CMD_SHIM_BYTES = 16_384

export interface SpawnPlanInput {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Record<string, string>
  readonly windowsVerbatimArguments?: boolean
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

const CMD_META_CHAR_PATTERN = /[()%!^"<>&|]/g
const ALLOWED_CMD_SHIM_SET_LINE = /^\s*@?set\s+(?:"?(?:dp0|_prog|pathext|_ret)\s*=)/i
const MODERN_NPM_CMD_SHIM_PATTERN =
  /endLocal\s*&\s*goto\s+#_undefined_#[^\r\n]*&\s*"%_prog%"\s+((?:--[^\s"]+\s+)*)"%dp0%[\\/]?([^"]+)"\s+%\*\s*$/im
const LEGACY_NPM_CMD_SHIM_PATTERN =
  /@?IF\s+EXIST\s+"%~dp0[\\/]?(node|bun)\.exe"[\s\S]*?"%~dp0[\\/]?(?:node|bun)\.exe"\s+((?:--[^\s"]+\s+)*)"%~dp0[\\/]?([^"]+)"\s+%\*/i
const CMD_SHIM_ANY_PROG_SET_LINE = /^\s*@?set\s+"?_prog=/i
const CMD_SHIM_NODE_OR_BUN_PROG_LINE =
  /^\s*@?set\s+"?_prog="?(?:%dp0%[\\/]?)?(node|bun)(?:\.exe)?"?\s*$/i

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
 * Escapes an argument for invocation of a `.cmd`/`.bat` file through
 * `cmd.exe /d /s /c "..."` with `windowsVerbatimArguments: true`.
 * - Normalizes CR/LF so raw newlines can never split or inject a second `cmd.exe` command.
 * - Applies MSVCRT `CommandLineToArgvW` backslash/quote escaping.
 * - Applies `cross-spawn`-style double `cmd.exe` metacharacter escaping
 *   (`( ) % ! ^ " < > & |`) so pass 1 of `cmd.exe /d /s /c` strips one caret layer
 *   and still leaves every quote and metacharacter caret-escaped for pass 2 inside
 *   the `.cmd`/`.bat` file.
 */
export function escapeWindowsCmdArg(arg: string): string {
  const singleLine = arg.replace(/\r\n|\r|\n/g, ' ')
  const msvcrtQuoted = `"${singleLine.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`
  const pass1 = msvcrtQuoted.replace(CMD_META_CHAR_PATTERN, '^$&')
  return pass1.replace(CMD_META_CHAR_PATTERN, '^$&')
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

function extractModernShimRuntime(content: string): 'node' | 'bun' | undefined {
  let detectedRuntime: 'node' | 'bun' | undefined
  for (const rawLine of content.split(/\r?\n/)) {
    if (!CMD_SHIM_ANY_PROG_SET_LINE.test(rawLine)) {
      continue
    }
    const match = CMD_SHIM_NODE_OR_BUN_PROG_LINE.exec(rawLine)
    if (match === null) {
      return undefined
    }
    const runtime: 'node' | 'bun' = match[1]?.toLowerCase() === 'bun' ? 'bun' : 'node'
    if (detectedRuntime !== undefined && detectedRuntime !== runtime) {
      return undefined
    }
    detectedRuntime = runtime
  }
  return detectedRuntime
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

function resolveUnwrappedRuntimeScript(
  shimDir: string,
  runtimeName: 'node' | 'bun',
  rawFlags: string,
  relativeScript: string | undefined,
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly platform: NodeJS.Platform
    readonly pathDelimiter?: string
  },
): UnwrappedWindowsCmdShim | undefined {
  if (relativeScript === undefined || relativeScript.length === 0) {
    return undefined
  }
  const targetScript = path.resolve(shimDir, relativeScript.replaceAll('\\', path.sep))
  const runtime = resolveRuntimeForCmdShim(shimDir, runtimeName, options)
  try {
    if (runtime !== undefined && statSync(targetScript).isFile()) {
      const flags = rawFlags.length > 0 ? rawFlags.split(/\s+/) : []
      return { command: runtime, prefixArgs: [...flags, targetScript] }
    }
  } catch {
    // Fall through if target script does not exist.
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
  const runtimeResolveOptions = {
    ...(options.env !== undefined ? { env: options.env } : {}),
    platform,
    ...(options.pathDelimiter !== undefined ? { pathDelimiter: options.pathDelimiter } : {}),
  }

  // Pattern 1: Modern or legacy npm / bun cmd-shim targeting node or bun.
  if (hasOnlyStandardCmdShimSetLines(content)) {
    const modernMatch = MODERN_NPM_CMD_SHIM_PATTERN.exec(content)
    if (modernMatch !== null) {
      const runtimeName = extractModernShimRuntime(content)
      if (runtimeName !== undefined) {
        const unwrapped = resolveUnwrappedRuntimeScript(
          shimDir,
          runtimeName,
          modernMatch[1]?.trim() ?? '',
          modernMatch[2],
          runtimeResolveOptions,
        )
        if (unwrapped !== undefined) {
          return unwrapped
        }
      }
    }

    const legacyMatch = LEGACY_NPM_CMD_SHIM_PATTERN.exec(content)
    if (legacyMatch !== null) {
      const runtimeName: 'node' | 'bun' = legacyMatch[1]?.toLowerCase() === 'bun' ? 'bun' : 'node'
      const unwrapped = resolveUnwrappedRuntimeScript(
        shimDir,
        runtimeName,
        legacyMatch[2]?.trim() ?? '',
        legacyMatch[3],
        runtimeResolveOptions,
      )
      if (unwrapped !== undefined) {
        return unwrapped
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
        : resolveExecutableOnPathSync(rawTarget, runtimeResolveOptions)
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
  options: SpawnPlanInput,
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
  child: Pick<ChildProcess, 'pid' | 'kill'>,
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
