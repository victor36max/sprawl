import type { Writable } from 'node:stream'
import {
  AsyncEventQueue,
  buildAgentEnv,
  formatErrorMessage,
  isRecord,
  NdjsonLineSplitter,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
  type CliAvailabilityResult,
  type CliDriver,
  type HarnessProfile,
} from '@/adapters/driver'
import { probeCliAvailability, spawnManagedProcess, type ManagedProcess } from '@/adapters/process'

export interface CodexDriverOptions {
  readonly command?: string
  readonly probeTimeoutMs?: number
  readonly env?: Record<string, string>
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function formatCodexPrompt(
  systemPrompt: string,
  prompt: string,
  includeSystem: boolean,
): string {
  const trimmedSystem = systemPrompt.trim()
  if (!includeSystem || trimmedSystem.length === 0) {
    return prompt
  }
  return `${trimmedSystem}\n\n${prompt}`
}

export function buildCodexArgs(
  options: Pick<AgentStartOptions, 'mcpEndpointUrl' | 'sandbox'>,
  profile: HarnessProfile,
  resumeSessionId?: string,
): string[] {
  const args: string[] =
    resumeSessionId !== undefined && resumeSessionId.length > 0
      ? ['exec', 'resume', resumeSessionId, '--json', '--skip-git-repo-check']
      : ['exec', '--json', '--skip-git-repo-check']

  if (options.sandbox) {
    args.push('--sandbox', 'workspace-write')
  } else {
    args.push('--full-auto')
  }

  if (profile.model !== undefined && profile.model.length > 0) {
    args.push('--model', profile.model)
  }

  const effort = profile.effort ?? profile.thinking
  if (effort !== undefined && effort.length > 0) {
    args.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`)
  }

  if (options.mcpEndpointUrl.length > 0) {
    args.push('-c', `mcp_servers.sprawl.url=${JSON.stringify(options.mcpEndpointUrl)}`)
  }

  if (profile.extraArgs !== undefined && profile.extraArgs.length > 0) {
    args.push(...profile.extraArgs)
  }

  // Read prompt from stdin so multi-line or leading-dash prompts never collide with CLI flags.
  args.push('-')

  return args
}

async function writeTextAndCloseStdin(stream: Writable, text: string): Promise<void> {
  if (stream.destroyed || stream.writableEnded || stream.writableFinished) {
    throw new Error('Cannot write turn: codex stdin is closed')
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false

    const finish = (err?: Error): void => {
      if (settled) {
        return
      }
      settled = true
      stream.off('error', onError)
      if (err !== undefined) {
        reject(err)
      } else {
        resolve()
      }
    }

    const onError = (err: Error): void => {
      finish(err)
    }

    stream.once('error', onError)
    try {
      stream.end(text, 'utf8', () => {
        finish()
      })
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

function extractCodexText(item: Record<string, unknown>): string {
  if (typeof item['text'] === 'string') {
    return item['text']
  }
  const content = item['content']
  if (typeof content === 'string') {
    return content
  }
  if (!Array.isArray(content)) {
    return ''
  }
  const parts: string[] = []
  for (const block of content) {
    if (isRecord(block) && typeof block['text'] === 'string') {
      parts.push(block['text'])
    }
  }
  return parts.join('')
}

function stringifyOutput(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value
  }
  if (value === undefined || value === null) {
    return undefined
  }
  if (isRecord(value)) {
    if (typeof value['message'] === 'string') {
      return value['message']
    }
    if (Array.isArray(value['content'])) {
      const parts: string[] = []
      for (const item of value['content']) {
        if (isRecord(item) && typeof item['text'] === 'string') {
          parts.push(item['text'])
        }
      }
      if (parts.length > 0) {
        return parts.join('')
      }
    }
  }
  return JSON.stringify(value)
}

function resolveMcpToolName(item: Record<string, unknown>): string {
  const server = typeof item['server'] === 'string' ? item['server'] : undefined
  const tool = typeof item['tool'] === 'string' ? item['tool'] : undefined
  if (server !== undefined && server.length > 0 && tool !== undefined && tool.length > 0) {
    return `${server}/${tool}`
  }
  if (tool !== undefined && tool.length > 0) {
    return tool
  }
  if (typeof item['name'] === 'string' && item['name'].length > 0) {
    return item['name']
  }
  return 'mcp_tool_call'
}

function extractCodexErrorMessage(record: Record<string, unknown>, fallback: string): string {
  if (typeof record['message'] === 'string' && record['message'].length > 0) {
    return record['message']
  }
  const errField = record['error']
  if (typeof errField === 'string' && errField.length > 0) {
    return errField
  }
  if (
    isRecord(errField) &&
    typeof errField['message'] === 'string' &&
    errField['message'].length > 0
  ) {
    return errField['message']
  }
  return fallback
}

interface CodexTurnParserState {
  announcedItemIds: Set<string>
  lastAgentText: string | undefined
  turnCompletedEmitted: boolean
}

function createTurnParserState(): CodexTurnParserState {
  return {
    announcedItemIds: new Set<string>(),
    lastAgentText: undefined,
    turnCompletedEmitted: false,
  }
}

interface CodexSessionState {
  sessionId: string | undefined
  emittedSessionId: string | undefined
}

function captureSessionId(
  sessionState: CodexSessionState,
  candidate: unknown,
  raw: unknown,
  emit: (event: AgentTurnEvent) => void,
): void {
  if (
    typeof candidate === 'string' &&
    candidate.length > 0 &&
    candidate !== sessionState.emittedSessionId
  ) {
    sessionState.sessionId = candidate
    sessionState.emittedSessionId = candidate
    emit({
      type: 'session',
      sessionId: candidate,
      raw,
    })
  }
}

function handleCodexRecord(
  record: Record<string, unknown>,
  sessionState: CodexSessionState,
  turnState: CodexTurnParserState,
  emit: (event: AgentTurnEvent) => void,
): void {
  const type = record['type']

  if (type === 'thread.started') {
    captureSessionId(sessionState, record['thread_id'] ?? record['session_id'], record, emit)
    return
  }

  if (type === 'turn.started') {
    turnState.lastAgentText = undefined
    return
  }

  if (type === 'item.started') {
    const item = record['item']
    if (!isRecord(item)) {
      return
    }
    const itemId = typeof item['id'] === 'string' ? item['id'] : undefined
    const itemType = item['type']

    if (itemId !== undefined && turnState.announcedItemIds.has(itemId)) {
      return
    }

    if (itemType === 'command_execution') {
      if (itemId !== undefined) {
        turnState.announcedItemIds.add(itemId)
      }
      emit({
        type: 'tool_call',
        ...(itemId !== undefined ? { toolCallId: itemId } : {}),
        toolName: 'command_execution',
        ...(item['command'] !== undefined ? { toolArgs: { command: item['command'] } } : {}),
        raw: record,
      })
    } else if (itemType === 'mcp_tool_call') {
      if (itemId !== undefined) {
        turnState.announcedItemIds.add(itemId)
      }
      emit({
        type: 'tool_call',
        ...(itemId !== undefined ? { toolCallId: itemId } : {}),
        toolName: resolveMcpToolName(item),
        ...(item['arguments'] !== undefined ? { toolArgs: item['arguments'] } : {}),
        raw: record,
      })
    } else if (itemType === 'file_change') {
      if (itemId !== undefined) {
        turnState.announcedItemIds.add(itemId)
      }
      emit({
        type: 'tool_call',
        ...(itemId !== undefined ? { toolCallId: itemId } : {}),
        toolName: 'file_change',
        ...(item['changes'] !== undefined ? { toolArgs: item['changes'] } : {}),
        raw: record,
      })
    }
    return
  }

  if (type === 'item.completed') {
    const item = record['item']
    if (!isRecord(item)) {
      return
    }
    const itemId = typeof item['id'] === 'string' ? item['id'] : undefined
    const itemType = item['type']

    if (itemType === 'agent_message') {
      const text = extractCodexText(item)
      if (text.length > 0) {
        turnState.lastAgentText = text
        emit({
          type: 'text',
          text,
          raw: record,
        })
      }
      return
    }

    if (itemType === 'command_execution') {
      if (itemId === undefined || !turnState.announcedItemIds.has(itemId)) {
        if (itemId !== undefined) {
          turnState.announcedItemIds.add(itemId)
        }
        emit({
          type: 'tool_call',
          ...(itemId !== undefined ? { toolCallId: itemId } : {}),
          toolName: 'command_execution',
          ...(item['command'] !== undefined ? { toolArgs: { command: item['command'] } } : {}),
          raw: record,
        })
      }
      const exitCode = readFiniteNumber(item['exit_code'])
      const isError = item['status'] === 'failed' || (exitCode !== undefined && exitCode !== 0)
      const toolOutput = stringifyOutput(item['aggregated_output'] ?? item['output'])
      emit({
        type: 'tool_result',
        ...(itemId !== undefined ? { toolCallId: itemId } : {}),
        toolName: 'command_execution',
        ...(toolOutput !== undefined ? { toolOutput } : {}),
        isError,
        raw: record,
      })
      return
    }

    if (itemType === 'mcp_tool_call') {
      const toolName = resolveMcpToolName(item)
      if (itemId === undefined || !turnState.announcedItemIds.has(itemId)) {
        if (itemId !== undefined) {
          turnState.announcedItemIds.add(itemId)
        }
        emit({
          type: 'tool_call',
          ...(itemId !== undefined ? { toolCallId: itemId } : {}),
          toolName,
          ...(item['arguments'] !== undefined ? { toolArgs: item['arguments'] } : {}),
          raw: record,
        })
      }
      const hasError =
        item['status'] === 'failed' || (item['error'] !== undefined && item['error'] !== null)
      const toolOutput = stringifyOutput(
        hasError ? (item['error'] ?? item['result']) : item['result'],
      )
      emit({
        type: 'tool_result',
        ...(itemId !== undefined ? { toolCallId: itemId } : {}),
        toolName,
        ...(toolOutput !== undefined ? { toolOutput } : {}),
        isError: hasError,
        raw: record,
      })
      return
    }

    if (itemType === 'file_change') {
      if (itemId === undefined || !turnState.announcedItemIds.has(itemId)) {
        if (itemId !== undefined) {
          turnState.announcedItemIds.add(itemId)
        }
        emit({
          type: 'tool_call',
          ...(itemId !== undefined ? { toolCallId: itemId } : {}),
          toolName: 'file_change',
          ...(item['changes'] !== undefined ? { toolArgs: item['changes'] } : {}),
          raw: record,
        })
      }
      const toolOutput = stringifyOutput(item['changes'])
      emit({
        type: 'tool_result',
        ...(itemId !== undefined ? { toolCallId: itemId } : {}),
        toolName: 'file_change',
        ...(toolOutput !== undefined ? { toolOutput } : {}),
        isError: item['status'] === 'failed',
        raw: record,
      })
      return
    }

    if (itemType === 'error') {
      emit({
        type: 'error',
        text: extractCodexErrorMessage(item, 'codex item error'),
        raw: record,
      })
    }
    return
  }

  if (type === 'turn.completed') {
    const usage = isRecord(record['usage']) ? record['usage'] : undefined
    const tokensIn = readFiniteNumber(usage?.['input_tokens'])
    const tokensOut = readFiniteNumber(usage?.['output_tokens'])
    const costUsd = readFiniteNumber(usage?.['cost_usd'] ?? record['cost_usd'])

    if (tokensIn !== undefined || tokensOut !== undefined || costUsd !== undefined) {
      emit({
        type: 'usage',
        ...(tokensIn !== undefined ? { tokensIn } : {}),
        ...(tokensOut !== undefined ? { tokensOut } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
        raw: record,
      })
    }

    turnState.turnCompletedEmitted = true
    emit({
      type: 'turn_complete',
      ...(turnState.lastAgentText !== undefined ? { text: turnState.lastAgentText } : {}),
      raw: record,
    })
    return
  }

  if (type === 'turn.failed') {
    emit({
      type: 'error',
      text: extractCodexErrorMessage(record, 'codex turn failed'),
      raw: record,
    })
    turnState.turnCompletedEmitted = true
    emit({
      type: 'turn_complete',
      raw: record,
    })
    return
  }

  if (type === 'error') {
    emit({
      type: 'error',
      text: extractCodexErrorMessage(record, 'codex stream error'),
      raw: record,
    })
  }
}

export class CodexDriver implements CliDriver {
  readonly kind = 'codex' as const
  private readonly defaultCommand: string
  private readonly probeTimeoutMs: number | undefined
  private readonly probeEnv: Record<string, string> | undefined

  constructor(options: CodexDriverOptions = {}) {
    this.defaultCommand = options.command ?? 'codex'
    this.probeTimeoutMs = options.probeTimeoutMs
    this.probeEnv = options.env
  }

  async checkAvailable(): Promise<CliAvailabilityResult> {
    return probeCliAvailability(this.defaultCommand, {
      ...(this.probeTimeoutMs !== undefined ? { timeoutMs: this.probeTimeoutMs } : {}),
      ...(this.probeEnv !== undefined ? { env: this.probeEnv } : {}),
    })
  }

  async start(options: AgentStartOptions, profile: HarnessProfile): Promise<AgentSessionHandle> {
    const command = profile.command ?? this.defaultCommand
    const env = buildAgentEnv(options)
    const queue = new AsyncEventQueue<AgentTurnEvent>()
    const sessionState: CodexSessionState = {
      sessionId:
        options.resumeSessionId !== undefined && options.resumeSessionId.length > 0
          ? options.resumeSessionId
          : undefined,
      emittedSessionId: undefined,
    }

    let activeManaged: ManagedProcess | undefined
    let activeTurnDone: Promise<void> = Promise.resolve()
    let activeTurnCompleted = false
    let turnLock: Promise<void> = Promise.resolve()
    let completedTurns = 0
    let usedSystemPrompt = sessionState.sessionId !== undefined
    let stoppedByCaller = false
    let sessionEnded = false
    let exitEmitted = false
    let stopPromise: Promise<void> | undefined

    const emitExitAndClose = (exitCode?: number): void => {
      if (exitEmitted) {
        return
      }
      exitEmitted = true
      sessionEnded = true
      queue.push({
        type: 'exit',
        ...(exitCode !== undefined ? { exitCode } : {}),
      })
      queue.close()
    }

    const launchTurn = async (rawMessage: string): Promise<void> => {
      const resumeId = sessionState.sessionId
      const includeSystem = !usedSystemPrompt && resumeId === undefined
      usedSystemPrompt = true

      const args = buildCodexArgs(options, profile, resumeId)
      const promptPayload = formatCodexPrompt(options.systemPrompt, rawMessage, includeSystem)

      const managed = spawnManagedProcess({
        command,
        args,
        cwd: options.workspacePath,
        env,
        ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
      })
      activeManaged = managed
      activeTurnCompleted = false

      const splitter = new NdjsonLineSplitter()
      const turnState = createTurnParserState()
      const stderrChunks: string[] = []

      const processLine = (line: string): void => {
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch (error) {
          queue.push({
            type: 'error',
            text: `Failed to parse codex json output: ${formatErrorMessage(error)}`,
            raw: line,
          })
          return
        }
        if (!isRecord(parsed)) {
          queue.push({
            type: 'error',
            text: 'Unexpected non-object JSON record from codex json output',
            raw: parsed,
          })
          return
        }
        handleCodexRecord(parsed, sessionState, turnState, (event) => {
          if (event.type === 'turn_complete') {
            activeTurnCompleted = true
          }
          queue.push(event)
        })
      }

      managed.child.stdin.on('error', () => {
        // Stdin write errors are handled by writeTextAndCloseStdin or process exit.
      })
      managed.child.stdout.on('data', (chunk: Buffer) => {
        for (const line of splitter.push(chunk)) {
          processLine(line)
        }
      })
      managed.child.stderr.on('data', (chunk: Buffer) => {
        stderrChunks.push(chunk.toString('utf8'))
      })

      activeTurnDone = managed.exited.then((info) => {
        for (const line of splitter.flush()) {
          processLine(line)
        }
        if (activeManaged === managed) {
          activeManaged = undefined
        }

        if (stoppedByCaller) {
          return
        }

        if (info.spawnError !== undefined) {
          queue.push({
            type: 'error',
            text: `Failed to spawn codex process: ${info.spawnError.message}`,
            raw: info.spawnError,
          })
          emitExitAndClose(info.exitCode ?? undefined)
          return
        }

        if (info.exitCode !== 0 || info.signal !== null) {
          const stderrText = stderrChunks.join('').trim()
          const detail =
            stderrText.length > 0
              ? stderrText
              : info.signal !== null
                ? `codex process terminated by signal ${info.signal}`
                : `codex process exited with code ${String(info.exitCode)}`
          queue.push({
            type: 'error',
            text: detail,
            ...(info.exitCode !== null ? { exitCode: info.exitCode } : {}),
          })
          emitExitAndClose(info.exitCode ?? undefined)
          return
        }

        completedTurns += 1
        if (!turnState.turnCompletedEmitted) {
          queue.push({
            type: 'turn_complete',
            ...(turnState.lastAgentText !== undefined ? { text: turnState.lastAgentText } : {}),
          })
        }
      })

      try {
        await writeTextAndCloseStdin(managed.child.stdin, promptPayload)
      } catch (error) {
        const exitInfo = await Promise.race([managed.exited, Promise.resolve<undefined>(undefined)])
        if (exitInfo?.spawnError === undefined && !stoppedByCaller) {
          queue.push({
            type: 'error',
            text: `Failed to write prompt to codex stdin: ${formatErrorMessage(error)}`,
            raw: error,
          })
        }
      }
    }

    const sendTurn = async (message: string): Promise<void> => {
      const previousLock = turnLock
      let releaseLock: (() => void) | undefined
      turnLock = new Promise<void>((resolve) => {
        releaseLock = resolve
      })

      try {
        await previousLock
        await activeTurnDone
        if (stoppedByCaller || sessionEnded) {
          throw new Error('Cannot send turn: codex session is no longer running')
        }
        if (completedTurns > 0 && sessionState.sessionId === undefined) {
          throw new Error('Cannot send turn: codex session has no captured thread_id for resume')
        }
        await launchTurn(message)
      } finally {
        releaseLock?.()
      }
    }

    if (options.initialPrompt.length > 0) {
      await launchTurn(options.initialPrompt)
    }

    const stop = (signal?: NodeJS.Signals): Promise<void> => {
      if (stopPromise !== undefined) {
        if (signal === 'SIGKILL' && activeManaged !== undefined) {
          void activeManaged.stop('SIGKILL')
        }
        return stopPromise
      }

      stoppedByCaller = true
      stopPromise = (async (): Promise<void> => {
        let exitCode: number | undefined = 0
        const managed = activeManaged
        if (managed !== undefined) {
          if (activeTurnCompleted && signal !== 'SIGKILL' && managed.isRunning) {
            await Promise.race([
              managed.exited,
              new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 250)
                timer.unref()
              }),
            ])
          }
          const info = await managed.stop(signal ?? 'SIGTERM')
          exitCode = info.exitCode ?? undefined
        }
        await activeTurnDone
        emitExitAndClose(exitCode)
      })()

      return stopPromise
    }

    return {
      get pid(): number | undefined {
        return activeManaged?.pid
      },
      get sessionId(): string | undefined {
        return sessionState.sessionId
      },
      sendTurn,
      events(): AsyncIterable<AgentTurnEvent> {
        return queue
      },
      stop,
    }
  }
}

export function createCodexDriver(options?: CodexDriverOptions): CodexDriver {
  return new CodexDriver(options)
}
