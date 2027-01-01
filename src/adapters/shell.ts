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
import { mergeEnvRecords } from '@/adapters/path-utils'
import {
  isProcessGroupAlive,
  resolveExecutableOnPath,
  spawnManagedProcess,
  type ManagedProcess,
} from '@/adapters/process'
import { getProfileThinkingLevel } from '@/config/schema'

export interface ShellDriverOptions {
  readonly command?: string
  readonly defaultArgs?: readonly string[]
  readonly env?: Record<string, string>
}

export interface ShellTemplateVariables {
  readonly prompt: string
  readonly systemPrompt: string
  readonly workspace: string
  readonly agentId: string
  readonly runId: string
  readonly sessionId: string
  readonly model: string
  readonly turn: string
}

export interface ExpandedShellArgs {
  readonly args: string[]
  readonly promptInterpolated: boolean
}

const TEMPLATE_PATTERN =
  /\{\{(prompt|systemPrompt|workspace|agentId|runId|sessionId|model|turn)\}\}/g

export function expandShellArgs(
  templateArgs: readonly string[],
  variables: ShellTemplateVariables,
): ExpandedShellArgs {
  let promptInterpolated = false
  const args = templateArgs.map((arg) =>
    arg.replace(TEMPLATE_PATTERN, (_match, key: keyof ShellTemplateVariables) => {
      if (key === 'prompt') {
        promptInterpolated = true
      }
      return variables[key]
    }),
  )
  return { args, promptInterpolated }
}

export function buildShellEnv(
  options: AgentStartOptions,
  profile: HarnessProfile,
  turnIndex: number,
  sessionId?: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env = buildAgentEnv(options, baseEnv)
  env['SPRAWL_WORKSPACE_PATH'] = options.workspacePath
  env['SPRAWL_SYSTEM_PROMPT'] = options.systemPrompt
  env['SPRAWL_SANDBOX'] = options.sandbox ? '1' : '0'
  env['SPRAWL_TURN_INDEX'] = String(turnIndex)
  if (sessionId !== undefined && sessionId.length > 0) {
    env['SPRAWL_SESSION_ID'] = sessionId
  }
  if (profile.model !== undefined && profile.model.length > 0) {
    env['SPRAWL_MODEL'] = profile.model
  }
  const effort = getProfileThinkingLevel(profile)
  if (effort !== undefined) {
    env['SPRAWL_EFFORT'] = effort
  }
  return env
}

interface ShellSessionState {
  sessionId: string | undefined
}

function tryHandleStructuredShellLine(
  line: string,
  sessionState: ShellSessionState,
  textLines: string[],
  emit: (event: AgentTurnEvent) => void,
): boolean {
  if (!line.trimStart().startsWith('{')) {
    return false
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return false
  }
  if (!isRecord(parsed) || typeof parsed['type'] !== 'string') {
    return false
  }

  const eventType = parsed['type']

  if (eventType === 'session') {
    const sid =
      typeof parsed['sessionId'] === 'string'
        ? parsed['sessionId']
        : typeof parsed['session_id'] === 'string'
          ? parsed['session_id']
          : undefined
    if (sid !== undefined && sid.length > 0) {
      if (sid !== sessionState.sessionId) {
        sessionState.sessionId = sid
        emit({ type: 'session', sessionId: sid, raw: parsed })
      }
      return true
    }
    return false
  }

  if (eventType === 'usage') {
    const tokensIn =
      readFiniteNumber(parsed['tokensIn']) ?? readFiniteNumber(parsed['input_tokens'])
    const tokensOut =
      readFiniteNumber(parsed['tokensOut']) ?? readFiniteNumber(parsed['output_tokens'])
    const costUsd = readFiniteNumber(parsed['costUsd']) ?? readFiniteNumber(parsed['cost_usd'])
    if (tokensIn !== undefined || tokensOut !== undefined || costUsd !== undefined) {
      emit({
        type: 'usage',
        ...(tokensIn !== undefined ? { tokensIn } : {}),
        ...(tokensOut !== undefined ? { tokensOut } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
        raw: parsed,
      })
      return true
    }
    return false
  }

  if (eventType === 'tool_call' && typeof parsed['toolName'] === 'string') {
    const toolCallId = typeof parsed['toolCallId'] === 'string' ? parsed['toolCallId'] : undefined
    emit({
      type: 'tool_call',
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      toolName: parsed['toolName'],
      ...(parsed['toolArgs'] !== undefined ? { toolArgs: parsed['toolArgs'] } : {}),
      raw: parsed,
    })
    return true
  }

  if (
    eventType === 'tool_result' &&
    (typeof parsed['toolName'] === 'string' || typeof parsed['toolOutput'] === 'string')
  ) {
    const toolCallId = typeof parsed['toolCallId'] === 'string' ? parsed['toolCallId'] : undefined
    const toolName = typeof parsed['toolName'] === 'string' ? parsed['toolName'] : undefined
    const toolOutput = typeof parsed['toolOutput'] === 'string' ? parsed['toolOutput'] : undefined
    emit({
      type: 'tool_result',
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      ...(toolName !== undefined ? { toolName } : {}),
      ...(toolOutput !== undefined ? { toolOutput } : {}),
      isError: parsed['isError'] === true,
      raw: parsed,
    })
    return true
  }

  if (eventType === 'error') {
    const text =
      typeof parsed['text'] === 'string'
        ? parsed['text']
        : typeof parsed['message'] === 'string'
          ? parsed['message']
          : undefined
    if (text !== undefined && text.length > 0) {
      emit({ type: 'error', text, raw: parsed })
      return true
    }
    return false
  }

  if (eventType === 'text' && typeof parsed['text'] === 'string') {
    if (parsed['text'].length > 0) {
      textLines.push(parsed['text'])
      emit({ type: 'text', text: parsed['text'], raw: parsed })
    }
    return true
  }

  return false
}

export class ShellDriver implements CliDriver {
  readonly kind = 'shell' as const
  readonly supportsLiveSteer = false as const
  private readonly defaultCommand: string | undefined
  private readonly defaultArgs: readonly string[]
  private readonly probeEnv: Record<string, string> | undefined

  constructor(options: ShellDriverOptions = {}) {
    this.defaultCommand = options.command
    this.defaultArgs = options.defaultArgs ?? []
    this.probeEnv = options.env
  }

  async checkAvailable(): Promise<CliAvailabilityResult> {
    if (this.defaultCommand === undefined || this.defaultCommand.trim().length === 0) {
      return {
        available: false,
        reason: 'Shell driver requires an explicit command in HarnessProfile.command',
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
      throw new Error('Shell driver requires a non-empty command in HarnessProfile.command')
    }

    const templateArgs = profile.extraArgs ?? this.defaultArgs
    const queue = new AsyncEventQueue<AgentTurnEvent>()
    const sessionState: ShellSessionState = {
      sessionId:
        options.resumeSessionId !== undefined && options.resumeSessionId.length > 0
          ? options.resumeSessionId
          : undefined,
    }

    const interruptedProcesses = new WeakSet<ManagedProcess>()
    let activeManaged: ManagedProcess | undefined
    let activeTurnDone: Promise<void> = Promise.resolve()
    let interruptInFlight: Promise<void> | undefined
    let turnLock: Promise<void> = Promise.resolve()
    let turnIndex = 0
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

    const launchTurn = async (prompt: string): Promise<void> => {
      turnIndex += 1
      const expanded = expandShellArgs(templateArgs, {
        prompt,
        systemPrompt: options.systemPrompt,
        workspace: options.workspacePath,
        agentId: options.agentId,
        runId: options.runId,
        sessionId: sessionState.sessionId ?? '',
        model: profile.model ?? '',
        turn: String(turnIndex),
      })

      const env = buildShellEnv(options, profile, turnIndex, sessionState.sessionId)
      const managed = spawnManagedProcess({
        command,
        args: expanded.args,
        cwd: options.workspacePath,
        env,
        ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
      })
      activeManaged = managed

      const splitter = new NdjsonLineSplitter()
      const textLines: string[] = []
      const stderrChunks: string[] = []

      const processLine = (line: string, hasTrailingNewline: boolean): void => {
        if (tryHandleStructuredShellLine(line, sessionState, textLines, (e) => queue.push(e))) {
          return
        }
        textLines.push(line)
        queue.push({
          type: 'text',
          text: hasTrailingNewline ? `${line}\n` : line,
          raw: line,
        })
      }

      managed.child.stdin.on('error', () => {
        // Stdin write errors are handled by writeTextAndCloseStdin or process exit.
      })
      managed.child.stdout.on('data', (chunk: Buffer) => {
        for (const line of splitter.push(chunk)) {
          processLine(line, true)
        }
      })
      managed.child.stderr.on('data', (chunk: Buffer) => {
        stderrChunks.push(chunk.toString('utf8'))
      })

      activeTurnDone = managed.exited.then(async (info) => {
        for (const line of splitter.flush()) {
          processLine(line, false)
        }
        if (managed.pid !== undefined && isProcessGroupAlive(managed.pid)) {
          await managed.stop('SIGTERM')
        }
        if (activeManaged === managed) {
          activeManaged = undefined
        }

        if (stoppedByCaller || interruptedProcesses.has(managed)) {
          return
        }

        if (info.spawnError !== undefined) {
          queue.push({
            type: 'error',
            text: `Failed to spawn shell process: ${info.spawnError.message}`,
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
                ? `shell process terminated by signal ${info.signal}`
                : `shell process exited with code ${String(info.exitCode)}`
          queue.push({
            type: 'error',
            text: detail,
            ...(info.exitCode !== null ? { exitCode: info.exitCode } : {}),
          })
          emitExitAndClose(info.exitCode ?? undefined)
          return
        }

        const combinedText = textLines.join('\n')
        queue.push({
          type: 'turn_complete',
          ...(combinedText.length > 0 ? { text: combinedText } : {}),
        })
      })

      if (expanded.promptInterpolated) {
        managed.child.stdin.end()
      } else {
        void writeTextAndCloseStdin(managed.child.stdin, prompt, 'shell').catch(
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
                text: `Failed to write prompt to shell stdin: ${formatErrorMessage(error)}`,
                raw: error,
              })
            }
          },
        )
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
        await activeTurnDone
        if (stoppedByCaller || sessionEnded) {
          throw new Error('Cannot send turn: shell session is no longer running')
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
        if (activeManaged !== undefined) {
          const info = await activeManaged.stop(signal ?? 'SIGTERM')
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

export function createShellDriver(options?: ShellDriverOptions): ShellDriver {
  return new ShellDriver(options)
}
