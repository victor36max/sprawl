import path from 'node:path'
import type { Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { mergeEnvRecords, prependEnvPath, type PrependEnvPathOptions } from '@/adapters/path-utils'
import type { HarnessKind, HarnessProfile } from '@/config/schema'

export type { HarnessKind, HarnessProfile }

export interface AgentStartOptions {
  agentId: string
  runId: string
  workspacePath: string
  systemPrompt: string
  initialPrompt: string
  mcpEndpointUrl: string
  env: Record<string, string>
  sandbox: boolean
  resumeSessionId?: string
  runDir?: string
  ephemeralDir?: string
  sessionDir?: string
  ctlBinDir?: string
  stopGraceMs?: number
}

export type AgentTurnEventType =
  | 'session'
  | 'text'
  | 'tool_call'
  | 'tool_result'
  | 'usage'
  | 'turn_complete'
  | 'error'
  | 'exit'

export interface AgentTurnEvent {
  type: AgentTurnEventType
  sessionId?: string
  text?: string
  toolName?: string
  toolCallId?: string
  toolArgs?: unknown
  toolOutput?: string
  isError?: boolean
  tokensIn?: number
  tokensOut?: number
  costUsd?: number
  exitCode?: number
  raw?: unknown
}

export interface AgentSessionHandle {
  readonly pid: number | undefined
  readonly sessionId: string | undefined
  /**
   * Whether this session's underlying harness protocol supports safe mid-turn
   * live steering without aborting the active turn.
   */
  readonly supportsLiveSteer?: boolean
  sendTurn(message: string): Promise<void>
  /**
   * Attempts to deliver a steering message live into an in-flight turn.
   * Returns `true` if delivered live mid-turn, or `false` if unsupported / not
   * currently streaming so the caller should fall back to next-turn queueing.
   */
  steer?(message: string): Promise<boolean>
  /**
   * Aborts the currently executing turn cleanly without destroying persisted
   * session state so the next `sendTurn` resumes seamlessly.
   */
  interrupt?(): Promise<void>
  events(): AsyncIterable<AgentTurnEvent>
  stop(signal?: NodeJS.Signals): Promise<void>
}

export interface CliAvailabilityResult {
  available: boolean
  version?: string
  reason?: string
}

export interface CliDriver {
  readonly kind: HarnessProfile['harness']
  /**
   * Declarative capability flag indicating whether sessions started by this
   * driver support safe live mid-turn `steer(message)` without aborting.
   */
  readonly supportsLiveSteer?: boolean
  checkAvailable(): Promise<CliAvailabilityResult>
  start(options: AgentStartOptions, profile: HarnessProfile): Promise<AgentSessionHandle>
}

/**
 * Audited live mid-turn `steer()` support by built-in harness kind:
 * - `pi`: native `--mode rpc` `{ type: "steer" }` command with explicit ACK.
 * - `claude`: bidirectional `--input-format stream-json` `SDKUserMessage` (`priority: "next"`).
 * - `agy`: `stream-json` processes sequential turns only (no mid-turn steer frame).
 * - `codex`: `codex exec` reads stdin to EOF before turn start (one-shot per turn).
 * - `opencode`: `opencode run --standalone` reads stdin to EOF before turn start (one-shot per turn).
 * - `grok`: `grok agent stdio` (ACP JSON-RPC 2.0 over stdio) processes sequential `session/prompt` turns and uses `session/cancel` for mid-turn interrupts.
 * - `acp`: Agent Client Protocol JSON-RPC 2.0 over stdio processes sequential `session/prompt` turns and uses `session/cancel` for mid-turn interrupts.
 * - `shell`: generic per-turn subprocess adapter.
 */
export const DEFAULT_LIVE_STEER_SUPPORT_BY_HARNESS: Readonly<Record<HarnessKind, boolean>> = {
  pi: true,
  claude: true,
  agy: false,
  codex: false,
  opencode: false,
  grok: false,
  acp: false,
  shell: false,
}

const LIVE_STEER_BY_HARNESS_MAP: ReadonlyMap<string, boolean> = new Map(
  Object.entries(DEFAULT_LIVE_STEER_SUPPORT_BY_HARNESS),
)

export function harnessSupportsLiveSteer(harness: string): boolean {
  return LIVE_STEER_BY_HARNESS_MAP.get(harness) === true
}

export function driverSupportsLiveSteer(
  driver: Pick<CliDriver, 'kind' | 'supportsLiveSteer'>,
): boolean {
  return driver.supportsLiveSteer ?? harnessSupportsLiveSteer(driver.kind)
}

export function sessionSupportsLiveSteer(
  handle: Pick<AgentSessionHandle, 'supportsLiveSteer' | 'steer'>,
): boolean {
  if (typeof handle.steer !== 'function') {
    return false
  }
  return handle.supportsLiveSteer !== false
}

export function buildAgentEnv(
  options: AgentStartOptions,
  baseEnv: NodeJS.ProcessEnv = process.env,
  pathOptions?: PrependEnvPathOptions,
): Record<string, string> {
  const merged = mergeEnvRecords(baseEnv, options.env, pathOptions)

  merged['SPRAWL_RUN_ID'] = options.runId
  merged['SPRAWL_AGENT_ID'] = options.agentId
  const explicitDbPath = options.env['SPRAWL_DB_PATH']
  if (
    (explicitDbPath === undefined || explicitDbPath.length === 0) &&
    options.runDir !== undefined &&
    options.runDir.length > 0
  ) {
    merged['SPRAWL_DB_PATH'] = path.join(options.runDir, 'state.db')
  }
  if (options.mcpEndpointUrl.length > 0) {
    merged['SPRAWL_MCP_URL'] = options.mcpEndpointUrl
  }
  if (options.ctlBinDir !== undefined && options.ctlBinDir.length > 0) {
    prependEnvPath(merged, options.ctlBinDir, pathOptions)
  }

  return merged
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function getErrorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error['code'] === 'string' ? error['code'] : undefined
}

/**
 * Strict LF-only NDJSON/JSONL record splitter.
 *
 * Splits exclusively on LF (`\n`), stripping an optional preceding CR (`\r`),
 * so Unicode U+2028 / U+2029 inside JSON string literals never break framing.
 */
export class NdjsonLineSplitter {
  private readonly decoder = new StringDecoder('utf8')
  private buffer = ''

  push(chunk: Buffer | string): string[] {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    return this.drainCompleteLines()
  }

  flush(): string[] {
    this.buffer += this.decoder.end()
    const lines = this.drainCompleteLines()
    if (this.buffer.length > 0) {
      const trailing = stripTrailingCr(this.buffer)
      this.buffer = ''
      if (trailing.length > 0) {
        lines.push(trailing)
      }
    }
    return lines
  }

  private drainCompleteLines(): string[] {
    const lines: string[] = []
    let newlineIndex = this.buffer.indexOf('\n')
    while (newlineIndex !== -1) {
      const line = stripTrailingCr(this.buffer.slice(0, newlineIndex))
      this.buffer = this.buffer.slice(newlineIndex + 1)
      if (line.length > 0) {
        lines.push(line)
      }
      newlineIndex = this.buffer.indexOf('\n')
    }
    return lines
  }
}

function stripTrailingCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

interface PendingConsumer<T> {
  resolve: (result: IteratorResult<T>) => void
}

interface QueueEntry<T> {
  readonly value: T
}

/**
 * Buffered async queue bridging push-based process streams to `AsyncIterable<T>`.
 */
export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly items: QueueEntry<T>[] = []
  private readonly waiters: PendingConsumer<T>[] = []
  private closed = false

  push(item: T): void {
    if (this.closed) {
      return
    }
    const waiter = this.waiters.shift()
    if (waiter !== undefined) {
      waiter.resolve({ value: item, done: false })
      return
    }
    this.items.push({ value: item })
  }

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()
      if (waiter !== undefined) {
        waiter.resolve({ value: undefined, done: true })
      }
    }
  }

  get isClosed(): boolean {
    return this.closed
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        const entry = this.items.shift()
        if (entry !== undefined) {
          return Promise.resolve({ value: entry.value, done: false })
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true })
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push({ resolve })
        })
      },
    }
  }
}

export async function writeJsonLine(stream: Writable, payload: unknown): Promise<void> {
  if (stream.destroyed || stream.writableEnded || stream.writableFinished) {
    throw new Error('Cannot write turn: process stdin is closed')
  }

  const line = `${JSON.stringify(payload)}\n`

  await new Promise<void>((resolve, reject) => {
    let settled = false
    let writeReturned = false
    let writeDone = false
    let needsDrain = false
    let drained = false

    const cleanup = (keepErrorListener = false): void => {
      stream.off('drain', onDrain)
      stream.off('close', onClose)
      if (!keepErrorListener) {
        stream.off('error', onError)
      }
    }

    const tryResolve = (): void => {
      if (settled || !writeReturned || !writeDone || (needsDrain && !drained)) {
        return
      }
      settled = true
      cleanup()
      resolve()
    }

    const fail = (err: Error, keepErrorListener = false): void => {
      if (settled) {
        return
      }
      settled = true
      cleanup(keepErrorListener)
      reject(err)
    }

    const onError = (err: Error): void => {
      fail(err)
    }

    const onDrain = (): void => {
      drained = true
      tryResolve()
    }

    const onClose = (): void => {
      fail(new Error('Cannot write turn: process stdin closed'))
    }

    stream.once('error', onError)
    stream.once('close', onClose)

    let ok: boolean
    try {
      ok = stream.write(line, 'utf8', (err) => {
        if (err) {
          // Keep the once('error') listener attached so the stream's matching 'error'
          // event does not become an uncaught exception.
          fail(err, true)
          return
        }
        writeDone = true
        tryResolve()
      })
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
      return
    }

    writeReturned = true
    if (!ok) {
      needsDrain = true
      if (!settled) {
        stream.once('drain', onDrain)
      }
    }
    tryResolve()
  })
}

export async function writeTextAndCloseStdin(
  stream: Writable,
  text: string,
  driverLabel = 'process',
): Promise<void> {
  if (stream.destroyed || stream.writableEnded || stream.writableFinished) {
    throw new Error(`Cannot write turn: ${driverLabel} stdin is closed`)
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false

    const finish = (err?: Error, keepErrorListener = false): void => {
      if (settled) {
        return
      }
      settled = true
      stream.off('finish', onFinish)
      stream.off('close', onClose)
      if (!keepErrorListener) {
        stream.off('error', onError)
      }
      if (err !== undefined) {
        reject(err)
      } else {
        resolve()
      }
    }

    const onError = (err: Error): void => {
      finish(err)
    }

    const onFinish = (): void => {
      finish()
    }

    const onClose = (): void => {
      finish(new Error(`Cannot write turn: ${driverLabel} stdin closed`))
    }

    stream.once('error', onError)
    stream.once('finish', onFinish)
    stream.once('close', onClose)

    try {
      if (text.length > 0) {
        stream.write(text, 'utf8', (err) => {
          if (err) {
            // Keep once('error') attached so Node's matching 'error' event does not become uncaught.
            finish(err, true)
          }
        })
      }
      stream.end()
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)))
    }
  })
}
