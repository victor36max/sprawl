import {
  AsyncEventQueue,
  buildAgentEnv,
  formatErrorMessage,
  isRecord,
  NdjsonLineSplitter,
  readFiniteNumber,
  writeTextAndCloseStdin,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
  type CliAvailabilityResult,
  type CliDriver,
  type HarnessProfile,
} from '@/adapters/driver'
import {
  isProcessGroupAlive,
  probeCliAvailability,
  spawnManagedProcess,
  type ManagedProcess,
} from '@/adapters/process'
import { getProfileThinkingLevel } from '@/config/schema'

export interface CodexDriverOptions {
  readonly command?: string
  readonly probeTimeoutMs?: number
  readonly env?: Record<string, string>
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
  const args: string[] = ['exec']

  // `--sandbox` is an `exec`-level option (not `global = true` in clap), so it must appear
  // before the `resume <session-id>` subcommand. `--dangerously-bypass-approvals-and-sandbox`
  // replaces the removed `--full-auto` flag for autonomous non-sandboxed execution.
  if (options.sandbox) {
    args.push('--sandbox', 'workspace-write', '-c', 'approval_policy="never"')
  } else {
    args.push('--dangerously-bypass-approvals-and-sandbox')
  }

  if (resumeSessionId !== undefined && resumeSessionId.length > 0) {
    args.push('resume', resumeSessionId)
  }

  args.push('--json', '--skip-git-repo-check')

  if (profile.model !== undefined && profile.model.length > 0) {
    args.push('--model', profile.model)
  }

  const effort = getProfileThinkingLevel(profile)
  if (effort !== undefined) {
    args.push('--effort', effort)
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
  pendingTurnComplete: AgentTurnEvent | undefined
}

function createTurnParserState(): CodexTurnParserState {
  return {
    announcedItemIds: new Set<string>(),
    lastAgentText: undefined,
    pendingTurnComplete: undefined,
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

interface CodexToolCallSpec {
  readonly toolName: string
  readonly toolArgs?: unknown
}

function resolveCodexToolCallSpec(item: Record<string, unknown>): CodexToolCallSpec | undefined {
  const itemType = item['type']
  if (itemType === 'command_execution') {
    return {
      toolName: 'command_execution',
      ...(item['command'] !== undefined ? { toolArgs: { command: item['command'] } } : {}),
    }
  }
  if (itemType === 'mcp_tool_call') {
    return {
      toolName: resolveMcpToolName(item),
      ...(item['arguments'] !== undefined ? { toolArgs: item['arguments'] } : {}),
    }
  }
  if (itemType === 'file_change') {
    return {
      toolName: 'file_change',
      ...(item['changes'] !== undefined ? { toolArgs: item['changes'] } : {}),
    }
  }
  return undefined
}

function announceCodexToolCall(
  item: Record<string, unknown>,
  itemId: string | undefined,
  record: Record<string, unknown>,
  turnState: CodexTurnParserState,
  emit: (event: AgentTurnEvent) => void,
): CodexToolCallSpec | undefined {
  const spec = resolveCodexToolCallSpec(item)
  if (spec === undefined) {
    return undefined
  }
  if (itemId !== undefined && turnState.announcedItemIds.has(itemId)) {
    return spec
  }
  if (itemId !== undefined) {
    turnState.announcedItemIds.add(itemId)
  }
  emit({
    type: 'tool_call',
    ...(itemId !== undefined ? { toolCallId: itemId } : {}),
    toolName: spec.toolName,
    ...(spec.toolArgs !== undefined ? { toolArgs: spec.toolArgs } : {}),
    raw: record,
  })
  return spec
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
    announceCodexToolCall(item, itemId, record, turnState, emit)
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

    const toolSpec = announceCodexToolCall(item, itemId, record, turnState, emit)
    if (toolSpec !== undefined) {
      let isError = false
      let toolOutput: string | undefined
      if (itemType === 'command_execution') {
        const exitCode = readFiniteNumber(item['exit_code'])
        isError =
          item['status'] === 'failed' ||
          item['status'] === 'declined' ||
          (exitCode !== undefined && exitCode !== 0)
        toolOutput = stringifyOutput(item['aggregated_output'] ?? item['output'])
      } else if (itemType === 'mcp_tool_call') {
        isError =
          item['status'] === 'failed' || (item['error'] !== undefined && item['error'] !== null)
        toolOutput = stringifyOutput(isError ? (item['error'] ?? item['result']) : item['result'])
      } else {
        isError = item['status'] === 'failed'
        toolOutput = stringifyOutput(item['changes'])
      }
      emit({
        type: 'tool_result',
        ...(itemId !== undefined ? { toolCallId: itemId } : {}),
        toolName: toolSpec.toolName,
        ...(toolOutput !== undefined ? { toolOutput } : {}),
        isError,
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

    turnState.pendingTurnComplete = {
      type: 'turn_complete',
      ...(turnState.lastAgentText !== undefined ? { text: turnState.lastAgentText } : {}),
      raw: record,
    }
    return
  }

  if (type === 'turn.failed') {
    emit({
      type: 'error',
      text: extractCodexErrorMessage(record, 'codex turn failed'),
      raw: record,
    })
    turnState.pendingTurnComplete = {
      type: 'turn_complete',
      raw: record,
    }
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
  readonly supportsLiveSteer = false as const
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

    const interruptedProcesses = new WeakSet<ManagedProcess>()
    let activeManaged: ManagedProcess | undefined
    let activeTurnDone: Promise<void> = Promise.resolve()
    let activeTurnCompleted = false
    let interruptInFlight: Promise<void> | undefined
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
          queue.push(event)
        })
        if (turnState.pendingTurnComplete !== undefined) {
          activeTurnCompleted = true
        }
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

      activeTurnDone = managed.exited.then(async (info) => {
        for (const line of splitter.flush()) {
          processLine(line)
        }
        if (managed.pid !== undefined && isProcessGroupAlive(managed.pid)) {
          await managed.stop('SIGTERM')
        }
        if (activeManaged === managed) {
          activeManaged = undefined
        }

        if (stoppedByCaller) {
          return
        }

        if (interruptedProcesses.has(managed)) {
          if (sessionState.sessionId === undefined) {
            usedSystemPrompt = false
          }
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
          if (turnState.pendingTurnComplete !== undefined) {
            queue.push(turnState.pendingTurnComplete)
          }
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
        queue.push(
          turnState.pendingTurnComplete ?? {
            type: 'turn_complete',
            ...(turnState.lastAgentText !== undefined ? { text: turnState.lastAgentText } : {}),
          },
        )
      })

      void writeTextAndCloseStdin(managed.child.stdin, promptPayload, 'codex').catch(
        async (error: unknown) => {
          const exitInfo = await Promise.race([
            managed.exited,
            Promise.resolve<undefined>(undefined),
          ])
          if (
            exitInfo?.spawnError === undefined &&
            !stoppedByCaller &&
            !interruptedProcesses.has(managed)
          ) {
            queue.push({
              type: 'error',
              text: `Failed to write prompt to codex stdin: ${formatErrorMessage(error)}`,
              raw: error,
            })
          }
        },
      )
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

    const interrupt = (): Promise<void> => {
      if (stoppedByCaller || sessionEnded) {
        return Promise.resolve()
      }
      if (interruptInFlight !== undefined) {
        return interruptInFlight
      }
      const managed = activeManaged
      const turnDone = activeTurnDone
      if (managed === undefined) {
        return Promise.resolve()
      }
      interruptedProcesses.add(managed)
      interruptInFlight = (async (): Promise<void> => {
        await managed.stop('SIGTERM')
        await turnDone
      })().finally(() => {
        interruptInFlight = undefined
      })
      return interruptInFlight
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
      supportsLiveSteer: false,
      sendTurn,
      interrupt,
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
