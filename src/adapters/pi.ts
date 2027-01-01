import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  buildAgentEnv,
  formatErrorMessage,
  isRecord,
  readFiniteNumber,
  writeJsonLine,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
  type CliAvailabilityResult,
  type CliDriver,
  type HarnessProfile,
} from '@/adapters/driver'
import {
  attachNdjsonProcessSession,
  DEFAULT_STOP_GRACE_MS,
  probeCliAvailability,
  setupEphemeralDir,
  spawnManagedProcessWithCleanup,
} from '@/adapters/process'
import { getProfileThinkingLevel } from '@/config/schema'

export interface PiDriverOptions {
  readonly command?: string
  readonly probeTimeoutMs?: number
  readonly env?: Record<string, string>
}

export interface PiSessionPaths {
  readonly ephemeralDir: string
  readonly sessionDir: string
  readonly sessionId: string
  readonly systemPromptPath?: string
  readonly mcpExtensionPath?: string
  readonly ownedByDriver: boolean
}

const DIALOG_UI_METHODS = new Set(['select', 'confirm', 'input', 'editor'])

/**
 * Pi session IDs must accept only `[A-Za-z0-9._-]` and start/end with `[A-Za-z0-9]`.
 */
export function sanitizePiSessionId(raw: string): string {
  const replaced = raw.replace(/[^A-Za-z0-9._-]+/g, '-')
  const trimmed = replaced.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')
  return trimmed.length > 0 ? trimmed : 'sprawl-session'
}

/**
 * Prepare isolated Pi session paths.
 *
 * When `options.sessionDir` or `options.runDir` is provided, `sessionDir` lives
 * outside `ephemeralDir` so Pi session history survives process exit for `sprawl resume`.
 * When neither is provided, `sessionDir` is placed inside the driver-owned `ephemeralDir`
 * and cleaned up automatically when the session exits.
 */
export async function preparePiSessionPaths(options: AgentStartOptions): Promise<PiSessionPaths> {
  return setupEphemeralDir(options, 'pi', async ({ ephemeralDir, ownedByDriver }) => {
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

    let mcpExtensionPath: string | undefined
    if (options.mcpEndpointUrl.length > 0) {
      mcpExtensionPath = path.join(ephemeralDir, 'sprawl-mcp-extension.mjs')
      const extensionSource = [
        'export default function (pi) {',
        `  pi.registerMcpServer('sprawl', {`,
        `    url: ${JSON.stringify(options.mcpEndpointUrl)},`,
        `    exposure: 'direct',`,
        `    description: 'sprawl multi-agent coordination board and lifecycle tools',`,
        '  })',
        '}',
        '',
      ].join('\n')
      await writeFile(mcpExtensionPath, extensionSource, 'utf8')
    }

    return {
      ephemeralDir,
      sessionDir,
      sessionId,
      ...(systemPromptPath !== undefined ? { systemPromptPath } : {}),
      ...(mcpExtensionPath !== undefined ? { mcpExtensionPath } : {}),
      ownedByDriver,
    }
  })
}

export function buildPiArgs(
  options: AgentStartOptions,
  profile: HarnessProfile,
  paths: Pick<PiSessionPaths, 'sessionDir' | 'sessionId' | 'systemPromptPath' | 'mcpExtensionPath'>,
): string[] {
  const extraArgs = profile.extraArgs ?? []
  const disablesMcp = extraArgs.includes('--no-mcp')
  const disablesExtensions = extraArgs.includes('--no-extensions') || extraArgs.includes('-ne')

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
  if (paths.mcpExtensionPath !== undefined && !disablesMcp) {
    if (disablesExtensions) {
      args.push('--extension', 'builtin:mcp')
    }
    args.push('--extension', paths.mcpExtensionPath)
  }
  if (profile.model !== undefined && profile.model.length > 0) {
    args.push('--model', profile.model)
  }

  const thinking = getProfileThinkingLevel(profile)
  if (thinking !== undefined) {
    args.push('--thinking', thinking)
  }

  if (options.sandbox) {
    args.push('--no-approve')
  } else {
    args.push('--approve')
  }

  if (extraArgs.length > 0) {
    args.push(...extraArgs)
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
  sessionEventEmitted: boolean
  isStreaming: boolean
  abortInFlight: boolean
  suppressAbortedTurnComplete: boolean
  streamedTextInMessage: boolean
  emittedErrorInMessage: boolean
  lastAssistantText: string | undefined
  pendingPromptIds: Set<string>
}

function createInitialPiParserState(initialSessionId?: string): PiParserState {
  return {
    sessionId: initialSessionId,
    sessionEventEmitted: false,
    isStreaming: false,
    abortInFlight: false,
    suppressAbortedTurnComplete: false,
    streamedTextInMessage: false,
    emittedErrorInMessage: false,
    lastAssistantText: undefined,
    pendingPromptIds: new Set<string>(),
  }
}

type PiRpcCommandKind = 'steer' | 'clear_queue' | 'abort'

interface PiRpcCommandResolution {
  readonly success: boolean
  readonly timedOut?: boolean
  readonly error?: string
  readonly data?: Record<string, unknown>
}

interface PiRecordCallbacks {
  readonly emit: (event: AgentTurnEvent) => void
  readonly cancelUiDialog: (requestId: string) => void
  readonly resolvePendingRpc: (
    requestId: string,
    resolution: PiRpcCommandResolution,
  ) => PiRpcCommandKind | null
}

function handlePiRecord(
  record: Record<string, unknown>,
  state: PiParserState,
  callbacks: PiRecordCallbacks,
): void {
  const { emit, cancelUiDialog, resolvePendingRpc } = callbacks
  const type = record['type']

  if (type === 'response') {
    const command = typeof record['command'] === 'string' ? record['command'] : 'unknown'
    const responseId = typeof record['id'] === 'string' ? record['id'] : undefined
    if (command === 'prompt' && responseId !== undefined) {
      state.pendingPromptIds.delete(responseId)
    }

    const data = isRecord(record['data']) ? record['data'] : undefined
    const errorMessage =
      typeof record['error'] === 'string' && record['error'].length > 0
        ? record['error']
        : `pi rpc command "${command}" failed`

    if (responseId !== undefined) {
      const resolvedKind = resolvePendingRpc(responseId, {
        success: record['success'] === true,
        ...(record['success'] === false ? { error: errorMessage } : {}),
        ...(data !== undefined ? { data } : {}),
      })
      if (resolvedKind === 'abort') {
        state.abortInFlight = false
        state.isStreaming = false
        state.pendingPromptIds.clear()
        state.lastAssistantText = undefined
        return
      }
      if (resolvedKind === 'steer' || resolvedKind === 'clear_queue') {
        return
      }
    }

    if (record['success'] === false) {
      emit({
        type: 'error',
        text: errorMessage,
        raw: record,
      })
      return
    }

    if (command === 'get_state' && data !== undefined) {
      const sid = data['sessionId']
      if (
        typeof sid === 'string' &&
        sid.length > 0 &&
        (!state.sessionEventEmitted || sid !== state.sessionId)
      ) {
        state.sessionId = sid
        state.sessionEventEmitted = true
        emit({
          type: 'session',
          sessionId: sid,
          raw: record,
        })
      }
      if (typeof data['isStreaming'] === 'boolean') {
        if (data['isStreaming'] || state.pendingPromptIds.size === 0) {
          state.isStreaming = data['isStreaming']
        }
      }
      return
    }

    if (command === 'prompt') {
      const disposition = data?.['disposition']
      if (disposition === 'handled') {
        emit({
          type: 'turn_complete',
          raw: record,
        })
      } else if (disposition === 'started' || disposition === undefined) {
        state.isStreaming = true
      }
    }
    return
  }

  if (type === 'agent_start') {
    state.isStreaming = true
    state.suppressAbortedTurnComplete = false
    return
  }

  if (type === 'message_start') {
    const message = isRecord(record['message']) ? record['message'] : undefined
    if (message?.['role'] === 'assistant') {
      state.streamedTextInMessage = false
      state.emittedErrorInMessage = false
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
      state.emittedErrorInMessage = true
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
    if (
      (stopReason === 'error' ||
        (stopReason === 'aborted' && !state.abortInFlight && !state.suppressAbortedTurnComplete)) &&
      !state.emittedErrorInMessage
    ) {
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
    state.streamedTextInMessage = false
    state.emittedErrorInMessage = false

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
    if (state.abortInFlight || state.suppressAbortedTurnComplete) {
      state.suppressAbortedTurnComplete = false
      state.lastAssistantText = undefined
      return
    }
    emit({
      type: 'turn_complete',
      ...(state.lastAssistantText !== undefined ? { text: state.lastAssistantText } : {}),
      raw: record,
    })
    state.lastAssistantText = undefined
    return
  }

  if (type === 'auto_retry_end') {
    if (record['success'] === false) {
      const finalError =
        typeof record['finalError'] === 'string' && record['finalError'].length > 0
          ? record['finalError']
          : 'pi auto-retry exhausted'
      emit({
        type: 'error',
        text: finalError,
        raw: record,
      })
    }
    return
  }

  if (type === 'compaction_end') {
    if (typeof record['errorMessage'] === 'string' && record['errorMessage'].length > 0) {
      emit({
        type: 'error',
        text: record['errorMessage'],
        raw: record,
      })
    }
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
  readonly supportsLiveSteer = true as const
  private readonly defaultCommand: string
  private readonly probeTimeoutMs: number | undefined
  private readonly probeEnv: Record<string, string> | undefined

  constructor(options: PiDriverOptions = {}) {
    this.defaultCommand = options.command ?? 'pi'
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
    const paths = await preparePiSessionPaths(options)
    const args = buildPiArgs(options, profile, paths)
    const env = buildAgentEnv(options)

    const managed = await spawnManagedProcessWithCleanup(
      {
        command,
        args,
        cwd: options.workspacePath,
        env,
        ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
      },
      paths,
    )

    const parserState = createInitialPiParserState(paths.sessionId)
    let turnCounter = 0
    let rpcCounter = 0
    let interruptInFlight: Promise<void> | undefined

    interface PendingRpcEntry {
      readonly kind: PiRpcCommandKind
      readonly resolve: (result: PiRpcCommandResolution) => void
      readonly timer: ReturnType<typeof setTimeout>
    }
    const pendingRpcResponses = new Map<string, PendingRpcEntry>()

    const resolvePendingRpc = (
      requestId: string,
      resolution: PiRpcCommandResolution,
    ): PiRpcCommandKind | null => {
      const entry = pendingRpcResponses.get(requestId)
      if (entry === undefined) {
        return null
      }
      pendingRpcResponses.delete(requestId)
      clearTimeout(entry.timer)
      entry.resolve(resolution)
      return entry.kind
    }

    const flushPendingRpcsOnExit = (): void => {
      for (const [requestId, entry] of pendingRpcResponses) {
        pendingRpcResponses.delete(requestId)
        clearTimeout(entry.timer)
        entry.resolve({ success: false, error: 'pi process exited' })
      }
    }

    void managed.exited.then(flushPendingRpcsOnExit)

    const waitForRpcCommand = (
      kind: PiRpcCommandKind,
      requestId: string,
      timeoutMs: number,
    ): Promise<PiRpcCommandResolution> =>
      new Promise<PiRpcCommandResolution>((resolve) => {
        const timer = setTimeout(() => {
          pendingRpcResponses.delete(requestId)
          resolve({ success: false, timedOut: true, error: `pi rpc "${kind}" timed out` })
        }, timeoutMs)
        timer.unref()
        pendingRpcResponses.set(requestId, { kind, resolve, timer })
      })

    let sessionRef: ReturnType<typeof attachNdjsonProcessSession> | undefined

    const cancelUiDialog = (requestId: string): void => {
      if (sessionRef?.isStoppedByCaller || !managed.isRunning) {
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

    const session = attachNdjsonProcessSession({
      driverName: 'pi',
      protocolLabel: 'pi rpc',
      managed,
      onRecord: (record, emit) => {
        handlePiRecord(record, parserState, {
          emit,
          cancelUiDialog,
          resolvePendingRpc,
        })
      },
      ...(paths.ownedByDriver
        ? {
            onCleanup: async () => {
              await rm(paths.ephemeralDir, { recursive: true, force: true })
            },
          }
        : {}),
    })
    sessionRef = session

    const sendTurn = async (message: string): Promise<void> => {
      if (interruptInFlight !== undefined) {
        await interruptInFlight
      }
      if (session.isStoppedByCaller || !managed.isRunning) {
        throw new Error('Cannot send turn: pi session is no longer running')
      }
      parserState.suppressAbortedTurnComplete = false
      turnCounter += 1
      const requestId = `sprawl-turn-${turnCounter}`
      const inFlight = parserState.isStreaming || parserState.pendingPromptIds.size > 0
      const payload = {
        id: requestId,
        type: 'prompt',
        message,
        ...(inFlight ? { streamingBehavior: 'followUp' as const } : {}),
      }
      parserState.pendingPromptIds.add(requestId)
      try {
        await writeJsonLine(managed.child.stdin, payload)
      } catch (error) {
        parserState.pendingPromptIds.delete(requestId)
        throw error
      }
    }

    const steer = async (message: string): Promise<boolean> => {
      if (session.isStoppedByCaller || !managed.isRunning) {
        return false
      }
      const inFlight = parserState.isStreaming || parserState.pendingPromptIds.size > 0
      if (!inFlight) {
        return false
      }
      rpcCounter += 1
      const requestId = `sprawl-steer-${rpcCounter}`
      const responsePromise = waitForRpcCommand(
        'steer',
        requestId,
        Math.max(1_000, options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS),
      )
      try {
        await writeJsonLine(managed.child.stdin, {
          id: requestId,
          type: 'steer',
          message,
        })
      } catch {
        resolvePendingRpc(requestId, { success: false })
        return false
      }
      const resolution = await responsePromise
      return resolution.success
    }

    const interrupt = async (): Promise<void> => {
      if (session.isStoppedByCaller || !managed.isRunning) {
        return
      }
      if (interruptInFlight !== undefined) {
        await interruptInFlight
        return
      }
      interruptInFlight = (async (): Promise<void> => {
        parserState.abortInFlight = true
        parserState.suppressAbortedTurnComplete = true
        const timeoutMs = Math.max(500, options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS)

        // Per Pi RPC protocol (`docs/rpc-commands.md`), clear queued steering/follow-up
        // messages before `abort` so previously steered prompts do not immediately run.
        rpcCounter += 1
        const clearQueueId = `sprawl-clear-queue-${rpcCounter}`
        const clearQueuePromise = waitForRpcCommand('clear_queue', clearQueueId, timeoutMs)
        try {
          await writeJsonLine(managed.child.stdin, {
            id: clearQueueId,
            type: 'clear_queue',
          })
        } catch {
          resolvePendingRpc(clearQueueId, { success: false })
          parserState.abortInFlight = false
          parserState.isStreaming = false
          parserState.pendingPromptIds.clear()
          return
        }
        const clearQueueResolution = await clearQueuePromise
        if (clearQueueResolution.timedOut === true) {
          parserState.abortInFlight = false
          parserState.isStreaming = false
          parserState.pendingPromptIds.clear()
          parserState.lastAssistantText = undefined
          if (managed.isRunning && !session.isStoppedByCaller) {
            await session.stop('SIGTERM')
          }
          return
        }
        if (session.isStoppedByCaller || !managed.isRunning) {
          parserState.abortInFlight = false
          parserState.isStreaming = false
          parserState.pendingPromptIds.clear()
          parserState.lastAssistantText = undefined
          return
        }

        rpcCounter += 1
        const requestId = `sprawl-abort-${rpcCounter}`
        const responsePromise = waitForRpcCommand('abort', requestId, timeoutMs)
        try {
          await writeJsonLine(managed.child.stdin, {
            id: requestId,
            type: 'abort',
          })
        } catch {
          resolvePendingRpc(requestId, { success: false })
          parserState.abortInFlight = false
          parserState.isStreaming = false
          parserState.pendingPromptIds.clear()
          return
        }
        const resolution = await responsePromise
        parserState.abortInFlight = false
        parserState.isStreaming = false
        parserState.pendingPromptIds.clear()
        parserState.lastAssistantText = undefined
        if (resolution.timedOut === true && managed.isRunning && !session.isStoppedByCaller) {
          await session.stop('SIGTERM')
        }
      })().finally(() => {
        interruptInFlight = undefined
      })
      await interruptInFlight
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
        session.emit({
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
      supportsLiveSteer: true,
      sendTurn,
      steer,
      interrupt,
      events(): AsyncIterable<AgentTurnEvent> {
        return session.queue
      },
      async stop(signal?: NodeJS.Signals): Promise<void> {
        flushPendingRpcsOnExit()
        await session.stop(signal)
      },
    }
  }
}

export function createPiDriver(options?: PiDriverOptions): PiDriver {
  return new PiDriver(options)
}
