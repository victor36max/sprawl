import {
  ACP_DEFAULT_CLIENT_VERSION,
  ACP_DEFAULT_RPC_TIMEOUT_MS,
  ACP_METHOD_NOT_FOUND_CODE,
  ACP_PROTOCOL_VERSION,
  ACP_REQUEST_CANCELLED_CODE,
  buildAcpEnv,
  buildAcpInitializeParams,
  buildAcpSessionSetupParams,
  createInitialAcpSessionState,
  emitAcpUsageFromObject,
  findAcpConfigOption,
  formatAcpFirstTurnPrompt,
  handleAcpSessionUpdate,
  parseAcpAgentCapabilities,
  parseAcpJsonRpcError,
  parseAcpPermissionRequestParams,
  selectAcpPermissionOutcome,
  type AcpAgentCapabilities,
} from '@/adapters/acp-protocol'
import {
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
import { mergeEnvRecords } from '@/adapters/path-utils'
import {
  attachNdjsonProcessSession,
  DEFAULT_STOP_GRACE_MS,
  resolveExecutableOnPath,
  spawnManagedProcess,
} from '@/adapters/process'
import { getProfileThinkingLevel } from '@/config/schema'

export {
  ACP_CLIENT_NAME,
  ACP_CLIENT_TITLE,
  ACP_DEFAULT_CLIENT_VERSION,
  ACP_DEFAULT_RPC_TIMEOUT_MS,
  ACP_METHOD_NOT_FOUND_CODE,
  ACP_PROTOCOL_VERSION,
  ACP_REQUEST_CANCELLED_CODE,
  buildAcpEnv,
  buildAcpInitializeParams,
  buildAcpMcpServers,
  buildAcpSessionSetupParams,
  extractAcpContentText,
  extractAcpToolOutput,
  formatAcpFirstTurnPrompt,
  parseAcpAgentCapabilities,
  selectAcpPermissionOutcome,
  type AcpAgentCapabilities,
  type AcpMcpServerConfig,
  type AcpPermissionOption,
  type AcpPermissionOutcome,
  type AcpPermissionRequestParams,
} from '@/adapters/acp-protocol'

export interface AcpDriverOptions {
  readonly command?: string
  readonly defaultArgs?: readonly string[]
  readonly env?: Record<string, string>
  readonly rpcTimeoutMs?: number
  readonly clientVersion?: string
}

export interface RunAcpSessionConfig {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Record<string, string>
  readonly driverName?: string
  readonly protocolLabel?: string
  readonly rpcTimeoutMs?: number
  readonly clientVersion?: string
  /**
   * Optional hook invoked immediately after `initialize` succeeds and before
   * `session/resume`, `session/load`, or `session/new`. When it returns a non-undefined
   * object, an ACP `authenticate` JSON-RPC request is sent with those params.
   */
  readonly resolveAuthRequest?: (
    initResult: unknown,
    env: Record<string, string>,
  ) => Record<string, unknown> | undefined
  /**
   * Optional sanitizer applied to stderr exit errors and RPC error messages
   * (e.g., `summarizeErrorMessage`).
   */
  readonly formatErrorText?: (raw: string) => string
}

interface AcpPendingRpc {
  readonly method: string
  readonly resolve: (result: unknown) => void
  readonly reject: (error: AcpRpcCallError) => void
  readonly timer?: ReturnType<typeof setTimeout>
}

class AcpRpcCallError extends Error {
  readonly code: number | undefined
  readonly raw: unknown

  constructor(message: string, code?: number, raw?: unknown) {
    super(message)
    this.name = 'AcpRpcCallError'
    this.code = code
    this.raw = raw
  }
}

export class AcpCliDriver implements CliDriver {
  readonly kind = 'acp' as const
  readonly supportsLiveSteer = false as const
  private readonly defaultCommand: string | undefined
  private readonly defaultArgs: readonly string[]
  private readonly probeEnv: Record<string, string> | undefined
  private readonly rpcTimeoutMs: number
  private readonly clientVersion: string

  constructor(options: AcpDriverOptions = {}) {
    this.defaultCommand = options.command
    this.defaultArgs = options.defaultArgs ?? []
    this.probeEnv = options.env
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? ACP_DEFAULT_RPC_TIMEOUT_MS
    this.clientVersion = options.clientVersion ?? ACP_DEFAULT_CLIENT_VERSION
  }

  async checkAvailable(): Promise<CliAvailabilityResult> {
    if (this.defaultCommand === undefined || this.defaultCommand.trim().length === 0) {
      return {
        available: false,
        reason: 'ACP driver requires an explicit command in HarnessProfile.command',
      }
    }

    const env =
      this.probeEnv !== undefined ? mergeEnvRecords(process.env, this.probeEnv) : process.env
    const resolved = await resolveExecutableOnPath(this.defaultCommand, { env })
    if (resolved === undefined) {
      return {
        available: false,
        reason: `Command "${this.defaultCommand}" not found on PATH`,
      }
    }
    return { available: true }
  }

  async start(options: AgentStartOptions, profile: HarnessProfile): Promise<AgentSessionHandle> {
    const command = profile.command ?? this.defaultCommand
    if (command === undefined || command.trim().length === 0) {
      throw new Error('ACP driver requires a non-empty command in HarnessProfile.command')
    }

    const args = [...(profile.extraArgs ?? this.defaultArgs)]
    const env = buildAcpEnv(options, profile)
    return runAcpSession(options, profile, {
      command,
      args,
      env,
      rpcTimeoutMs: this.rpcTimeoutMs,
      clientVersion: this.clientVersion,
    })
  }
}

export async function runAcpSession(
  options: AgentStartOptions,
  profile: HarnessProfile,
  config: RunAcpSessionConfig,
): Promise<AgentSessionHandle> {
  const { command, args, env } = config
  const driverName = config.driverName ?? 'acp'
  const protocolLabel = config.protocolLabel ?? 'acp json-rpc'
  const rpcTimeoutMs = config.rpcTimeoutMs ?? ACP_DEFAULT_RPC_TIMEOUT_MS
  const clientVersion = config.clientVersion ?? ACP_DEFAULT_CLIENT_VERSION
  const formatErrorText = (raw: string): string =>
    config.formatErrorText !== undefined ? config.formatErrorText(raw) : raw

  const managed = spawnManagedProcess({
    command,
    args,
    cwd: options.workspacePath,
    env,
    ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
  })

  const state = createInitialAcpSessionState(options.resumeSessionId)
  let nextRpcId = 1
  let turnLock: Promise<void> = Promise.resolve()
  let activePromptId: number | undefined
  let activePromptDone: Promise<void> = Promise.resolve()
  let resolveActivePromptDone: (() => void) | undefined
  let interruptInFlight: Promise<void> | undefined
  let capabilities: AcpAgentCapabilities = {
    loadSession: false,
    mcpHttp: false,
    mcpSse: false,
    sessionResume: false,
    sessionSystemPrompt: false,
    sessionClose: false,
  }
  let prependSystemPromptOnFirstTurn = false
  let sentFirstTurn = false
  let initialized = false

  const pendingRpcs = new Map<string, AcpPendingRpc>()

  const rejectAllPending = (reason: string): void => {
    for (const [key, pending] of pendingRpcs) {
      pendingRpcs.delete(key)
      if (pending.timer !== undefined) {
        clearTimeout(pending.timer)
      }
      pending.reject(new AcpRpcCallError(reason))
    }
    if (activePromptId !== undefined) {
      activePromptId = undefined
      resolveActivePromptDone?.()
      resolveActivePromptDone = undefined
    }
  }

  void managed.exited.then(() => {
    rejectAllPending('ACP agent process exited')
  })

  const writeResponse = (payload: Record<string, unknown>): void => {
    if (!managed.isRunning) {
      return
    }
    void writeJsonLine(managed.child.stdin, payload).catch(() => {
      // Ignore write failures if process is shutting down.
    })
  }

  const finishActivePrompt = (): void => {
    activePromptId = undefined
    state.turnTextParts = []
    state.activeToolCalls.clear()
    resolveActivePromptDone?.()
    resolveActivePromptDone = undefined
  }

  const handleClientRequest = (record: Record<string, unknown>): void => {
    const id = record['id']
    const method = record['method']
    if (typeof method !== 'string') {
      return
    }

    if (method === 'session/request_permission') {
      const params = parseAcpPermissionRequestParams(record['params'])
      const outcome = selectAcpPermissionOutcome(
        params,
        options.sandbox,
        state.interruptInFlight || session.isStoppedByCaller,
      )
      writeResponse({
        jsonrpc: '2.0',
        id,
        result: { outcome },
      })
      return
    }

    writeResponse({
      jsonrpc: '2.0',
      id,
      error: {
        code: ACP_METHOD_NOT_FOUND_CODE,
        message: `Method not supported by sprawl ACP client: ${method}`,
      },
    })
  }

  const handlePromptResponse = (
    record: Record<string, unknown>,
    emit: (event: AgentTurnEvent) => void,
  ): void => {
    const combinedText = state.turnTextParts.join('')
    const wasCancelledByCaller = state.interruptInFlight || state.suppressCancelledTurn
    state.suppressCancelledTurn = false

    if (record['error'] !== undefined) {
      const rpcError = parseAcpJsonRpcError(record['error'])
      finishActivePrompt()
      if (wasCancelledByCaller && rpcError.code === ACP_REQUEST_CANCELLED_CODE) {
        return
      }
      emit({
        type: 'error',
        text: formatErrorText(rpcError.message),
        raw: record,
      })
      emit({
        type: 'turn_complete',
        ...(combinedText.length > 0 ? { text: combinedText } : {}),
        raw: record,
      })
      return
    }

    const result = isRecord(record['result']) ? record['result'] : {}
    const stopReason = typeof result['stopReason'] === 'string' ? result['stopReason'] : undefined

    if (isRecord(result['usage'])) {
      emitAcpUsageFromObject(result['usage'], record, emit)
    }

    finishActivePrompt()

    if (stopReason === 'cancelled') {
      if (wasCancelledByCaller) {
        return
      }
      emit({
        type: 'error',
        text: 'ACP prompt turn was cancelled by agent',
        raw: record,
      })
      emit({
        type: 'turn_complete',
        ...(combinedText.length > 0 ? { text: combinedText } : {}),
        raw: record,
      })
      return
    }

    if (stopReason === 'refusal') {
      emit({
        type: 'error',
        text: 'ACP agent refused the prompt',
        raw: record,
      })
    }

    emit({
      type: 'turn_complete',
      ...(combinedText.length > 0 ? { text: combinedText } : {}),
      raw: record,
    })
  }

  const session = attachNdjsonProcessSession({
    driverName,
    protocolLabel,
    managed,
    ...(config.formatErrorText !== undefined ? { formatStderrError: config.formatErrorText } : {}),
    onRecord: (record, emit) => {
      const hasId = record['id'] !== undefined && record['id'] !== null
      const method = typeof record['method'] === 'string' ? record['method'] : undefined

      if (!hasId && method !== undefined) {
        if (method === 'session/update' && isRecord(record['params'])) {
          handleAcpSessionUpdate(record, record['params'], state, emit)
        }
        return
      }

      if (hasId && method !== undefined) {
        handleClientRequest(record)
        return
      }

      if (hasId) {
        const idKey = String(record['id'])
        if (activePromptId !== undefined && idKey === String(activePromptId)) {
          handlePromptResponse(record, emit)
          return
        }

        const pending = pendingRpcs.get(idKey)
        if (pending === undefined) {
          return
        }
        pendingRpcs.delete(idKey)
        if (pending.timer !== undefined) {
          clearTimeout(pending.timer)
        }

        if (record['error'] !== undefined) {
          const rpcError = parseAcpJsonRpcError(record['error'])
          pending.reject(new AcpRpcCallError(rpcError.message, rpcError.code, record))
          return
        }
        pending.resolve(record['result'])
      }
    },
  })

  const sendRpcRequest = async (
    method: string,
    params: Record<string, unknown>,
    timeoutMs = rpcTimeoutMs,
  ): Promise<unknown> => {
    if (session.isStoppedByCaller || !managed.isRunning) {
      throw new AcpRpcCallError(`Cannot send ACP "${method}": agent process is not running`)
    }
    const id = nextRpcId
    nextRpcId += 1
    const idKey = String(id)

    const responsePromise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpcs.delete(idKey)
        reject(new AcpRpcCallError(`ACP "${method}" request timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref()
      pendingRpcs.set(idKey, { method, resolve, reject, timer })
    })

    try {
      await writeJsonLine(managed.child.stdin, {
        jsonrpc: '2.0',
        id,
        method,
        params,
      })
    } catch (error) {
      const pending = pendingRpcs.get(idKey)
      if (pending !== undefined) {
        pendingRpcs.delete(idKey)
        if (pending.timer !== undefined) {
          clearTimeout(pending.timer)
        }
      }
      throw new AcpRpcCallError(formatErrorMessage(error), undefined, error)
    }

    return responsePromise
  }

  const dispatchPromptTurn = async (rawMessage: string): Promise<void> => {
    if (!initialized || state.sessionId === undefined) {
      throw new Error('Cannot send turn: ACP session is not initialized')
    }
    if (session.isStoppedByCaller || !managed.isRunning) {
      throw new Error('Cannot send turn: ACP session is no longer running')
    }

    const text =
      !sentFirstTurn && prependSystemPromptOnFirstTurn
        ? formatAcpFirstTurnPrompt(options.systemPrompt, rawMessage)
        : rawMessage
    sentFirstTurn = true

    const id = nextRpcId
    nextRpcId += 1
    state.turnTextParts = []
    state.activeToolCalls.clear()
    state.suppressCancelledTurn = false
    activePromptId = id
    activePromptDone = new Promise<void>((resolve) => {
      resolveActivePromptDone = resolve
    })

    try {
      await writeJsonLine(managed.child.stdin, {
        jsonrpc: '2.0',
        id,
        method: 'session/prompt',
        params: {
          sessionId: state.sessionId,
          prompt: [{ type: 'text', text }],
        },
      })
    } catch (error) {
      finishActivePrompt()
      throw error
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
      if (interruptInFlight !== undefined) {
        await interruptInFlight
      }
      await activePromptDone
      if (session.isStoppedByCaller || !managed.isRunning) {
        throw new Error('Cannot send turn: ACP session is no longer running')
      }
      await dispatchPromptTurn(message)
    } finally {
      releaseLock?.()
    }
  }

  const interrupt = async (): Promise<void> => {
    if (session.isStoppedByCaller || !managed.isRunning) {
      return
    }
    if (interruptInFlight !== undefined) {
      await interruptInFlight
      return
    }
    if (activePromptId === undefined || state.sessionId === undefined) {
      return
    }

    const pendingTurnDone = activePromptDone
    interruptInFlight = (async (): Promise<void> => {
      state.interruptInFlight = true
      state.suppressCancelledTurn = true
      try {
        await writeJsonLine(managed.child.stdin, {
          jsonrpc: '2.0',
          method: 'session/cancel',
          params: { sessionId: state.sessionId },
        })
      } catch {
        finishActivePrompt()
        return
      }

      const graceMs = Math.max(500, options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS)
      let timedOut = false
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          pendingTurnDone,
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true
              resolve()
            }, graceMs)
            timer.unref()
          }),
        ])
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer)
        }
      }

      if (timedOut && managed.isRunning && !session.isStoppedByCaller) {
        await session.stop('SIGTERM')
      }
    })().finally(() => {
      state.interruptInFlight = false
      interruptInFlight = undefined
    })

    await interruptInFlight
  }

  const applySessionConfigOptions = async (
    sessionId: string,
    configOptions: unknown,
  ): Promise<void> => {
    const modelOption =
      profile.model !== undefined && profile.model.length > 0
        ? findAcpConfigOption(configOptions, 'model')
        : undefined
    if (
      modelOption !== undefined &&
      profile.model !== undefined &&
      modelOption.currentValue !== profile.model
    ) {
      try {
        await sendRpcRequest('session/set_config_option', {
          sessionId,
          configId: modelOption.id,
          value: profile.model,
        })
      } catch (error) {
        session.emit({
          type: 'error',
          text: formatErrorText(
            `ACP session/set_config_option(model) failed: ${formatErrorMessage(error)}`,
          ),
          raw: error,
        })
      }
    }

    const effort = getProfileThinkingLevel(profile)
    const thoughtOption =
      effort !== undefined ? findAcpConfigOption(configOptions, 'thought_level') : undefined
    if (
      thoughtOption !== undefined &&
      effort !== undefined &&
      thoughtOption.currentValue !== effort
    ) {
      try {
        await sendRpcRequest('session/set_config_option', {
          sessionId,
          configId: thoughtOption.id,
          value: effort,
        })
      } catch (error) {
        session.emit({
          type: 'error',
          text: formatErrorText(
            `ACP session/set_config_option(thought_level) failed: ${formatErrorMessage(error)}`,
          ),
          raw: error,
        })
      }
    }
  }

  try {
    const initResult = await sendRpcRequest('initialize', buildAcpInitializeParams(clientVersion))
    const initRecord = isRecord(initResult) ? initResult : {}
    const negotiatedVersion = readFiniteNumber(initRecord['protocolVersion'])
    if (negotiatedVersion !== undefined && negotiatedVersion !== ACP_PROTOCOL_VERSION) {
      throw new AcpRpcCallError(
        `Unsupported ACP protocolVersion ${String(negotiatedVersion)} (expected ${String(ACP_PROTOCOL_VERSION)})`,
      )
    }
    capabilities = parseAcpAgentCapabilities(initResult)

    const authParams = config.resolveAuthRequest?.(initResult, env)
    if (authParams !== undefined) {
      await sendRpcRequest('authenticate', authParams)
    }

    let activeSessionId: string | undefined
    let sessionConfigOptions: unknown
    let resumedExisting = false

    const requestedResumeId =
      options.resumeSessionId !== undefined && options.resumeSessionId.length > 0
        ? options.resumeSessionId
        : undefined

    if (requestedResumeId !== undefined && capabilities.sessionResume) {
      try {
        const resumeResult = await sendRpcRequest(
          'session/resume',
          buildAcpSessionSetupParams(options, capabilities, requestedResumeId),
        )
        activeSessionId = requestedResumeId
        resumedExisting = true
        if (isRecord(resumeResult)) {
          sessionConfigOptions = resumeResult['configOptions']
        }
      } catch {
        // Fall through to session/load or session/new if resume fails.
      }
    }

    if (
      activeSessionId === undefined &&
      requestedResumeId !== undefined &&
      capabilities.loadSession
    ) {
      state.replayingHistory = true
      try {
        const loadResult = await sendRpcRequest(
          'session/load',
          buildAcpSessionSetupParams(options, capabilities, requestedResumeId),
        )
        activeSessionId = requestedResumeId
        resumedExisting = true
        if (isRecord(loadResult)) {
          sessionConfigOptions = loadResult['configOptions']
        }
      } catch {
        // Fall through to session/new if load fails.
      } finally {
        state.replayingHistory = false
      }
    }

    if (activeSessionId === undefined) {
      const newResult = await sendRpcRequest(
        'session/new',
        buildAcpSessionSetupParams(options, capabilities),
      )
      const newRecord = isRecord(newResult) ? newResult : {}
      if (typeof newRecord['sessionId'] !== 'string' || newRecord['sessionId'].length === 0) {
        throw new AcpRpcCallError('ACP session/new response missing valid "sessionId"')
      }
      activeSessionId = newRecord['sessionId']
      sessionConfigOptions = newRecord['configOptions']
    }

    state.sessionId = activeSessionId
    state.sessionEventEmitted = true
    initialized = true
    prependSystemPromptOnFirstTurn =
      !resumedExisting &&
      !capabilities.sessionSystemPrompt &&
      options.systemPrompt.trim().length > 0

    session.emit({
      type: 'session',
      sessionId: activeSessionId,
    })

    await applySessionConfigOptions(activeSessionId, sessionConfigOptions)

    if (options.initialPrompt.length > 0) {
      await dispatchPromptTurn(options.initialPrompt)
    }
  } catch (error) {
    const exitInfo = await Promise.race([managed.exited, Promise.resolve<undefined>(undefined)])
    if (exitInfo?.spawnError === undefined && !session.isStoppedByCaller) {
      session.emit({
        type: 'error',
        text: formatErrorText(`Failed to initialize ACP session: ${formatErrorMessage(error)}`),
        raw: error,
      })
      if (managed.isRunning) {
        await session.stop('SIGTERM')
      }
    }
  }

  const stop = async (signal?: NodeJS.Signals): Promise<void> => {
    if (
      !session.isStoppedByCaller &&
      managed.isRunning &&
      initialized &&
      capabilities.sessionClose &&
      state.sessionId !== undefined &&
      signal !== 'SIGKILL'
    ) {
      try {
        await sendRpcRequest(
          'session/close',
          { sessionId: state.sessionId },
          Math.min(1_000, Math.max(250, options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS)),
        )
      } catch {
        // Proceed to process teardown even if session/close fails or times out.
      }
    }
    await session.stop(signal)
  }

  return {
    get pid(): number | undefined {
      return managed.pid
    },
    get sessionId(): string | undefined {
      return state.sessionId
    },
    supportsLiveSteer: false,
    sendTurn,
    interrupt,
    events(): AsyncIterable<AgentTurnEvent> {
      return session.queue
    },
    stop,
  }
}

export function createAcpDriver(options?: AcpDriverOptions): AcpCliDriver {
  return new AcpCliDriver(options)
}
