import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  AsyncEventQueue,
  buildAgentEnv,
  formatErrorMessage,
  isRecord,
  NdjsonLineSplitter,
  writeJsonLine,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
  type CliAvailabilityResult,
  type CliDriver,
  type HarnessProfile,
} from '@/adapters/driver'
import { probeCliAvailability, spawnManagedProcess } from '@/adapters/process'

export interface PiDriverOptions {
  readonly command?: string
  readonly probeTimeoutMs?: number
}

export interface PiSessionPaths {
  readonly ephemeralDir: string
  readonly sessionDir: string
  readonly sessionId: string
  readonly systemPromptPath?: string
  readonly ownedByDriver: boolean
}

const DIALOG_UI_METHODS = new Set(['select', 'confirm', 'input', 'editor'])

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Pi session IDs must accept only `[A-Za-z0-9._-]` and start/end with `[A-Za-z0-9]`.
 */
export function sanitizePiSessionId(raw: string): string {
  const replaced = raw.replace(/[^A-Za-z0-9._-]+/g, '-')
  const trimmed = replaced.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')
  return trimmed.length > 0 ? trimmed : 'sprawl-session'
}

export async function preparePiSessionPaths(options: AgentStartOptions): Promise<PiSessionPaths> {
  let ephemeralDir: string
  let ownedByDriver: boolean

  if (options.ephemeralDir !== undefined && options.ephemeralDir.length > 0) {
    ephemeralDir = options.ephemeralDir
    ownedByDriver = false
    await mkdir(ephemeralDir, { recursive: true })
  } else if (options.runDir !== undefined && options.runDir.length > 0) {
    const parentDir = path.join(options.runDir, 'ephemeral')
    await mkdir(parentDir, { recursive: true })
    ephemeralDir = await mkdtemp(
      path.join(parentDir, `pi-${sanitizePiSessionId(options.agentId)}-`),
    )
    ownedByDriver = true
  } else {
    ephemeralDir = await mkdtemp(path.join(os.tmpdir(), 'sprawl-pi-'))
    ownedByDriver = true
  }

  const safeAgentSegment = sanitizePiSessionId(options.agentId)
  const sessionId =
    options.resumeSessionId !== undefined && options.resumeSessionId.length > 0
      ? sanitizePiSessionId(options.resumeSessionId)
      : safeAgentSegment

  let sessionDir: string
  if (options.sessionDir !== undefined && options.sessionDir.length > 0) {
    sessionDir = options.sessionDir
  } else if (options.runDir !== undefined && options.runDir.length > 0) {
    sessionDir = path.join(options.runDir, 'pi-sessions', safeAgentSegment)
  } else {
    sessionDir = path.join(ephemeralDir, 'pi-sessions', safeAgentSegment)
  }
  await mkdir(sessionDir, { recursive: true })

  let systemPromptPath: string | undefined
  if (options.systemPrompt.trim().length > 0) {
    systemPromptPath = path.join(ephemeralDir, 'system-prompt.md')
    await writeFile(systemPromptPath, `${options.systemPrompt.trim()}\n`, 'utf8')
  }

  return {
    ephemeralDir,
    sessionDir,
    sessionId,
    ...(systemPromptPath !== undefined ? { systemPromptPath } : {}),
    ownedByDriver,
  }
}

export function buildPiArgs(
  options: AgentStartOptions,
  profile: HarnessProfile,
  paths: Pick<PiSessionPaths, 'sessionDir' | 'sessionId' | 'systemPromptPath'>,
): string[] {
  const args: string[] = [
    '--mode',
    'rpc',
    '--session-dir',
    paths.sessionDir,
    '--session-id',
    paths.sessionId,
  ]

  if (paths.systemPromptPath !== undefined) {
    args.push('--append-system-prompt', paths.systemPromptPath)
  }
  if (profile.model !== undefined && profile.model.length > 0) {
    args.push('--model', profile.model)
  }

  const thinking = profile.thinking ?? profile.effort
  if (thinking !== undefined && thinking.length > 0) {
    args.push('--thinking', thinking)
  }

  if (options.sandbox) {
    args.push('--no-approve')
  } else {
    args.push('--approve')
  }

  if (profile.extraArgs !== undefined && profile.extraArgs.length > 0) {
    args.push(...profile.extraArgs)
  }

  return args
}

function extractTextFromContentBlocks(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }
  if (!Array.isArray(content)) {
    return ''
  }
  const parts: string[] = []
  for (const item of content) {
    if (isRecord(item) && item['type'] === 'text' && typeof item['text'] === 'string') {
      parts.push(item['text'])
    }
  }
  return parts.join('')
}

function extractToolResultOutput(result: unknown): string | undefined {
  if (typeof result === 'string') {
    return result
  }
  if (!isRecord(result)) {
    return undefined
  }
  const text = extractTextFromContentBlocks(result['content'])
  if (text.length > 0) {
    return text
  }
  return JSON.stringify(result)
}

interface PiParserState {
  sessionId: string | undefined
  isStreaming: boolean
  streamedTextInMessage: boolean
  lastAssistantText: string | undefined
}

function createInitialPiParserState(): PiParserState {
  return {
    sessionId: undefined,
    isStreaming: false,
    streamedTextInMessage: false,
    lastAssistantText: undefined,
  }
}

interface PiRecordCallbacks {
  readonly emit: (event: AgentTurnEvent) => void
  readonly cancelUiDialog: (requestId: string) => void
}

function handlePiRecord(
  record: Record<string, unknown>,
  state: PiParserState,
  callbacks: PiRecordCallbacks,
): void {
  const { emit, cancelUiDialog } = callbacks
  const type = record['type']

  if (type === 'response') {
    const command = typeof record['command'] === 'string' ? record['command'] : 'unknown'
    if (record['success'] === false) {
      const errorMessage =
        typeof record['error'] === 'string' && record['error'].length > 0
          ? record['error']
          : `pi rpc command "${command}" failed`
      emit({
        type: 'error',
        text: errorMessage,
        raw: record,
      })
      return
    }

    const data = isRecord(record['data']) ? record['data'] : undefined
    if (command === 'get_state' && data !== undefined) {
      const sid = data['sessionId']
      if (typeof sid === 'string' && sid.length > 0 && sid !== state.sessionId) {
        state.sessionId = sid
        emit({
          type: 'session',
          sessionId: sid,
          raw: record,
        })
      }
      if (typeof data['isStreaming'] === 'boolean') {
        state.isStreaming = data['isStreaming']
      }
      return
    }

    if (command === 'prompt' && data?.['disposition'] === 'handled') {
      emit({
        type: 'turn_complete',
        raw: record,
      })
    }
    return
  }

  if (type === 'agent_start') {
    state.isStreaming = true
    return
  }

  if (type === 'message_start') {
    const message = isRecord(record['message']) ? record['message'] : undefined
    if (message?.['role'] === 'assistant') {
      state.streamedTextInMessage = false
    }
    return
  }

  if (type === 'message_update') {
    const assistantEvent = record['assistantMessageEvent']
    if (!isRecord(assistantEvent)) {
      return
    }
    const subType = assistantEvent['type']
    if (subType === 'text_delta') {
      const delta = assistantEvent['delta']
      if (typeof delta === 'string' && delta.length > 0) {
        state.streamedTextInMessage = true
        emit({
          type: 'text',
          text: delta,
          raw: record,
        })
      }
    } else if (subType === 'error') {
      const errField = assistantEvent['error']
      const errorText =
        typeof errField === 'string'
          ? errField
          : isRecord(errField) && typeof errField['errorMessage'] === 'string'
            ? errField['errorMessage']
            : 'pi assistant stream error'
      emit({
        type: 'error',
        text: errorText,
        raw: record,
      })
    }
    return
  }

  if (type === 'tool_execution_start') {
    const toolCallId = typeof record['toolCallId'] === 'string' ? record['toolCallId'] : undefined
    const toolName = typeof record['toolName'] === 'string' ? record['toolName'] : undefined
    const toolArgs = record['args']
    emit({
      type: 'tool_call',
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      ...(toolName !== undefined ? { toolName } : {}),
      ...(toolArgs !== undefined ? { toolArgs } : {}),
      raw: record,
    })
    return
  }

  if (type === 'tool_execution_end') {
    const toolCallId = typeof record['toolCallId'] === 'string' ? record['toolCallId'] : undefined
    const toolName = typeof record['toolName'] === 'string' ? record['toolName'] : undefined
    const toolOutput = extractToolResultOutput(record['result'])
    emit({
      type: 'tool_result',
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      ...(toolName !== undefined ? { toolName } : {}),
      ...(toolOutput !== undefined ? { toolOutput } : {}),
      isError: record['isError'] === true,
      raw: record,
    })
    return
  }

  if (type === 'message_end') {
    const message = record['message']
    if (!isRecord(message) || message['role'] !== 'assistant') {
      return
    }

    const fullText = extractTextFromContentBlocks(message['content'])
    if (!state.streamedTextInMessage && fullText.length > 0) {
      emit({
        type: 'text',
        text: fullText,
        raw: record,
      })
    }
    if (fullText.length > 0) {
      state.lastAssistantText = fullText
    }

    const stopReason = message['stopReason']
    if (stopReason === 'error' || stopReason === 'aborted') {
      const errMsg = message['errorMessage']
      emit({
        type: 'error',
        text:
          typeof errMsg === 'string' && errMsg.length > 0
            ? errMsg
            : `pi assistant message ended with stopReason "${stopReason}"`,
        raw: record,
      })
    }

    const usage = message['usage']
    if (isRecord(usage)) {
      const tokensIn = readFiniteNumber(usage['input'])
      const tokensOut = readFiniteNumber(usage['output'])
      const costObj = isRecord(usage['cost']) ? usage['cost'] : undefined
      const costUsd = costObj !== undefined ? readFiniteNumber(costObj['total']) : undefined

      if (tokensIn !== undefined || tokensOut !== undefined || costUsd !== undefined) {
        emit({
          type: 'usage',
          ...(tokensIn !== undefined ? { tokensIn } : {}),
          ...(tokensOut !== undefined ? { tokensOut } : {}),
          ...(costUsd !== undefined ? { costUsd } : {}),
          raw: record,
        })
      }
    }
    return
  }

  if (type === 'agent_settled') {
    state.isStreaming = false
    emit({
      type: 'turn_complete',
      ...(state.lastAssistantText !== undefined ? { text: state.lastAssistantText } : {}),
      raw: record,
    })
    state.lastAssistantText = undefined
    return
  }

  if (type === 'extension_error') {
    const errorMessage =
      typeof record['error'] === 'string' && record['error'].length > 0
        ? record['error']
        : 'pi extension error'
    emit({
      type: 'error',
      text: errorMessage,
      raw: record,
    })
    return
  }

  if (type === 'extension_ui_request') {
    const method = record['method']
    const id = record['id']
    if (typeof method === 'string' && DIALOG_UI_METHODS.has(method) && typeof id === 'string') {
      cancelUiDialog(id)
    }
  }
}

export class PiDriver implements CliDriver {
  readonly kind = 'pi' as const
  private readonly defaultCommand: string
  private readonly probeTimeoutMs: number | undefined

  constructor(options: PiDriverOptions = {}) {
    this.defaultCommand = options.command ?? 'pi'
    this.probeTimeoutMs = options.probeTimeoutMs
  }

  async checkAvailable(): Promise<CliAvailabilityResult> {
    return probeCliAvailability(
      this.defaultCommand,
      this.probeTimeoutMs !== undefined ? { timeoutMs: this.probeTimeoutMs } : undefined,
    )
  }

  async start(options: AgentStartOptions, profile: HarnessProfile): Promise<AgentSessionHandle> {
    const command = profile.command ?? this.defaultCommand
    const paths = await preparePiSessionPaths(options)
    const args = buildPiArgs(options, profile, paths)
    const env = buildAgentEnv(options)

    const managed = spawnManagedProcess({
      command,
      args,
      cwd: options.workspacePath,
      env,
      ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
    })

    const queue = new AsyncEventQueue<AgentTurnEvent>()
    const splitter = new NdjsonLineSplitter()
    const parserState = createInitialPiParserState()
    const stderrChunks: string[] = []
    let turnCounter = 0
    let stoppedByCaller = false
    let cleanupDone = false

    const cleanupEphemeral = async (): Promise<void> => {
      if (cleanupDone || !paths.ownedByDriver) {
        return
      }
      cleanupDone = true
      await rm(paths.ephemeralDir, { recursive: true, force: true }).catch(() => {})
    }

    const cancelUiDialog = (requestId: string): void => {
      if (stoppedByCaller || !managed.isRunning) {
        return
      }
      void writeJsonLine(managed.child.stdin, {
        type: 'extension_ui_response',
        id: requestId,
        cancelled: true,
      }).catch(() => {
        // Ignore write failures if process is shutting down.
      })
    }

    const processLine = (line: string): void => {
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch (error) {
        queue.push({
          type: 'error',
          text: `Failed to parse pi rpc output: ${formatErrorMessage(error)}`,
          raw: line,
        })
        return
      }
      if (!isRecord(parsed)) {
        queue.push({
          type: 'error',
          text: 'Unexpected non-object JSON record from pi rpc output',
          raw: parsed,
        })
        return
      }
      handlePiRecord(parsed, parserState, {
        emit: (event) => queue.push(event),
        cancelUiDialog,
      })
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

      if (info.spawnError !== undefined) {
        queue.push({
          type: 'error',
          text: `Failed to spawn pi process: ${info.spawnError.message}`,
          raw: info.spawnError,
        })
      } else if (!stoppedByCaller && (info.exitCode !== 0 || info.signal !== null)) {
        const stderrText = stderrChunks.join('').trim()
        const detail =
          stderrText.length > 0
            ? stderrText
            : info.signal !== null
              ? `pi process terminated by signal ${info.signal}`
              : `pi process exited with code ${String(info.exitCode)}`
        queue.push({
          type: 'error',
          text: detail,
          ...(info.exitCode !== null ? { exitCode: info.exitCode } : {}),
        })
      }

      queue.push({
        type: 'exit',
        ...(info.exitCode !== null ? { exitCode: info.exitCode } : {}),
      })
      queue.close()
      await cleanupEphemeral()
    })

    const sendTurn = async (message: string): Promise<void> => {
      if (stoppedByCaller || !managed.isRunning) {
        throw new Error('Cannot send turn: pi session is no longer running')
      }
      turnCounter += 1
      const payload = {
        id: `sprawl-turn-${turnCounter}`,
        type: 'prompt',
        message,
        ...(parserState.isStreaming ? { streamingBehavior: 'followUp' as const } : {}),
      }
      await writeJsonLine(managed.child.stdin, payload)
    }

    try {
      await writeJsonLine(managed.child.stdin, {
        id: 'sprawl-get-state',
        type: 'get_state',
      })
      if (options.initialPrompt.length > 0) {
        await sendTurn(options.initialPrompt)
      }
    } catch (error) {
      const exitInfo = await Promise.race([managed.exited, Promise.resolve<undefined>(undefined)])
      if (exitInfo?.spawnError === undefined) {
        queue.push({
          type: 'error',
          text: `Failed to initialize pi rpc session: ${formatErrorMessage(error)}`,
          raw: error,
        })
      }
    }

    return {
      get pid(): number | undefined {
        return managed.pid
      },
      get sessionId(): string | undefined {
        return parserState.sessionId
      },
      sendTurn,
      events(): AsyncIterable<AgentTurnEvent> {
        return queue
      },
      async stop(signal?: NodeJS.Signals): Promise<void> {
        stoppedByCaller = true
        await managed.stop(signal ?? 'SIGTERM', { closeStdinFirst: true })
        await exitHandled
      },
    }
  }
}

export function createPiDriver(options?: PiDriverOptions): PiDriver {
  return new PiDriver(options)
}
