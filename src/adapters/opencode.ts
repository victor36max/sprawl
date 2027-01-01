import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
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
  setupEphemeralDir,
  spawnManagedProcess,
  type ManagedProcess,
} from '@/adapters/process'
import { getProfileThinkingLevel } from '@/config/schema'

export const OPENCODE_CONFIG_SCHEMA_URL = 'https://opencode.ai/config.json'

export interface OpenCodeDriverOptions {
  readonly command?: string
  readonly probeTimeoutMs?: number
  readonly env?: Record<string, string>
}

export interface OpenCodePermissionRule {
  readonly action: string
  readonly resource: string
  readonly effect: 'allow' | 'deny' | 'ask'
}

export interface OpenCodeEphemeralPaths {
  readonly ephemeralDir: string
  readonly configPath: string
  readonly configContent: string
  readonly instructionsPath?: string
  readonly ownedByDriver: boolean
}

export function buildOpenCodeConfig(
  options: Pick<AgentStartOptions, 'mcpEndpointUrl' | 'sandbox'>,
  instructionsPath?: string,
): Record<string, unknown> {
  const permissions: OpenCodePermissionRule[] = options.sandbox
    ? [
        { action: '*', resource: '*', effect: 'deny' },
        { action: 'read', resource: '*', effect: 'allow' },
        { action: 'edit', resource: '*', effect: 'allow' },
        { action: 'glob', resource: '*', effect: 'allow' },
        { action: 'grep', resource: '*', effect: 'allow' },
        { action: 'external_directory', resource: '*', effect: 'deny' },
        { action: 'shell', resource: '*', effect: 'deny' },
        { action: 'webfetch', resource: '*', effect: 'deny' },
        { action: 'websearch', resource: '*', effect: 'deny' },
        { action: 'sprawl_*', resource: '*', effect: 'allow' },
      ]
    : [{ action: '*', resource: '*', effect: 'allow' }]

  const config: Record<string, unknown> = {
    $schema: OPENCODE_CONFIG_SCHEMA_URL,
    share: 'disabled',
    automations: false,
    permissions,
  }

  if (options.mcpEndpointUrl.length > 0) {
    config['mcp'] = {
      servers: {
        sprawl: {
          type: 'remote',
          url: options.mcpEndpointUrl,
          oauth: false,
          codemode: false,
        },
      },
    }
  }

  if (instructionsPath !== undefined && instructionsPath.length > 0) {
    config['instructions'] = [instructionsPath]
  }

  return config
}

export async function prepareOpenCodeEphemeralConfig(
  options: AgentStartOptions,
): Promise<OpenCodeEphemeralPaths> {
  return setupEphemeralDir(options, 'opencode', async ({ ephemeralDir, ownedByDriver }) => {
    let instructionsPath: string | undefined
    if (options.systemPrompt.trim().length > 0) {
      instructionsPath = path.join(ephemeralDir, 'sprawl-instructions.md')
      await writeFile(instructionsPath, `${options.systemPrompt.trim()}\n`, 'utf8')
    }

    const configObject = buildOpenCodeConfig(options, instructionsPath)
    const configContent = JSON.stringify(configObject)
    const configPath = path.join(ephemeralDir, 'opencode.json')
    await writeFile(configPath, `${JSON.stringify(configObject, null, 2)}\n`, 'utf8')

    return {
      ephemeralDir,
      configPath,
      configContent,
      ...(instructionsPath !== undefined ? { instructionsPath } : {}),
      ownedByDriver,
    }
  })
}

export function formatOpenCodeModelArg(
  profile: Pick<HarnessProfile, 'harness' | 'model' | 'effort' | 'thinking'>,
): string | undefined {
  const model = profile.model?.trim()
  if (model === undefined || model.length === 0) {
    return undefined
  }
  if (model.includes('#')) {
    return model
  }
  const variant = getProfileThinkingLevel(profile)
  if (variant === undefined) {
    return model
  }
  return `${model}#${variant}`
}

function hasExplicitServerModeArg(extraArgs: readonly string[] | undefined): boolean {
  if (extraArgs === undefined) {
    return false
  }
  return extraArgs.some(
    (arg) => arg === '--standalone' || arg === '--server' || arg.startsWith('--server='),
  )
}

export function buildOpenCodeArgs(
  options: Pick<AgentStartOptions, 'sandbox'>,
  profile: HarnessProfile,
  resumeSessionId?: string,
): string[] {
  const args: string[] = ['run']

  // Force a private standalone server unless the caller explicitly targets --server or --standalone,
  // so OPENCODE_CONFIG_CONTENT and SPRAWL_* env vars always apply instead of attaching to a user daemon.
  if (!hasExplicitServerModeArg(profile.extraArgs)) {
    args.push('--standalone')
  }

  args.push('--format', 'json', '--archived')

  if (!options.sandbox) {
    args.push('--auto')
  }

  if (resumeSessionId !== undefined && resumeSessionId.length > 0) {
    args.push('--session', resumeSessionId)
  }

  const modelArg = formatOpenCodeModelArg(profile)
  if (modelArg !== undefined) {
    args.push('--model', modelArg)
  }

  if (profile.extraArgs !== undefined && profile.extraArgs.length > 0) {
    args.push(...profile.extraArgs)
  }

  return args
}

function stringifyToolOutput(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value
  }
  if (value === undefined || value === null) {
    return undefined
  }
  if (isRecord(value) && typeof value['message'] === 'string') {
    return value['message']
  }
  return JSON.stringify(value)
}

function extractOpenCodeErrorMessage(record: Record<string, unknown>, fallback: string): string {
  const errField = record['error']
  if (typeof errField === 'string' && errField.length > 0) {
    return errField
  }
  if (isRecord(errField)) {
    if (typeof errField['message'] === 'string' && errField['message'].length > 0) {
      return errField['message']
    }
    const data = errField['data']
    if (isRecord(data) && typeof data['message'] === 'string' && data['message'].length > 0) {
      return data['message']
    }
  }
  if (typeof record['message'] === 'string' && record['message'].length > 0) {
    return record['message']
  }
  return fallback
}

interface OpenCodeSessionState {
  sessionId: string | undefined
  emittedSessionId: string | undefined
}

interface OpenCodeTurnParserState {
  announcedToolIds: Set<string>
  textParts: string[]
  sawError: boolean
}

function createTurnParserState(): OpenCodeTurnParserState {
  return {
    announcedToolIds: new Set<string>(),
    textParts: [],
    sawError: false,
  }
}

function captureSessionId(
  sessionState: OpenCodeSessionState,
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

function handleOpenCodeRecord(
  record: Record<string, unknown>,
  sessionState: OpenCodeSessionState,
  turnState: OpenCodeTurnParserState,
  emit: (event: AgentTurnEvent) => void,
): void {
  const part = isRecord(record['part']) ? record['part'] : undefined
  captureSessionId(
    sessionState,
    record['sessionID'] ?? record['sessionId'] ?? part?.['sessionID'] ?? part?.['sessionId'],
    record,
    emit,
  )

  const type = record['type']

  if (type === 'text') {
    const text =
      typeof part?.['text'] === 'string'
        ? part['text']
        : typeof record['text'] === 'string'
          ? record['text']
          : undefined
    if (text !== undefined && text.length > 0) {
      turnState.textParts.push(text)
      emit({
        type: 'text',
        text,
        raw: record,
      })
    }
    return
  }

  if (type === 'tool_use') {
    if (part === undefined) {
      return
    }
    const toolCallId =
      typeof part['id'] === 'string' && part['id'].length > 0
        ? part['id']
        : typeof part['callID'] === 'string' && part['callID'].length > 0
          ? part['callID']
          : typeof part['partID'] === 'string' && part['partID'].length > 0
            ? part['partID']
            : undefined
    const toolName =
      typeof part['tool'] === 'string' && part['tool'].length > 0 ? part['tool'] : 'tool'
    const state = isRecord(part['state']) ? part['state'] : undefined
    const toolArgs = state?.['input']

    const alreadyAnnounced = toolCallId !== undefined && turnState.announcedToolIds.has(toolCallId)
    if (!alreadyAnnounced) {
      if (toolCallId !== undefined) {
        turnState.announcedToolIds.add(toolCallId)
      }
      emit({
        type: 'tool_call',
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        toolName,
        ...(toolArgs !== undefined ? { toolArgs } : {}),
        raw: record,
      })
    }

    const status = state?.['status']
    if (status === 'completed' || status === 'error') {
      const isError = status === 'error'
      const toolOutput = stringifyToolOutput(
        isError ? (state?.['error'] ?? state?.['output']) : state?.['output'],
      )
      emit({
        type: 'tool_result',
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        toolName,
        ...(toolOutput !== undefined ? { toolOutput } : {}),
        isError,
        raw: record,
      })
    }
    return
  }

  if (type === 'step_finish') {
    const tokens = isRecord(part?.['tokens']) ? part['tokens'] : undefined
    const tokensIn = readFiniteNumber(tokens?.['input'])
    const tokensOut = readFiniteNumber(tokens?.['output'])
    const costUsd = readFiniteNumber(part?.['cost'] ?? record['cost'])

    if (tokensIn !== undefined || tokensOut !== undefined || costUsd !== undefined) {
      emit({
        type: 'usage',
        ...(tokensIn !== undefined ? { tokensIn } : {}),
        ...(tokensOut !== undefined ? { tokensOut } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
        raw: record,
      })
    }
    return
  }

  if (type === 'error') {
    turnState.sawError = true
    emit({
      type: 'error',
      text: extractOpenCodeErrorMessage(record, 'opencode stream error'),
      raw: record,
    })
  }
}

export class OpenCodeDriver implements CliDriver {
  readonly kind = 'opencode' as const
  readonly supportsLiveSteer = false as const
  private readonly defaultCommand: string
  private readonly probeTimeoutMs: number | undefined
  private readonly probeEnv: Record<string, string> | undefined

  constructor(options: OpenCodeDriverOptions = {}) {
    this.defaultCommand = options.command ?? 'opencode'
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
    const paths = await prepareOpenCodeEphemeralConfig(options)
    const env: Record<string, string> = {
      ...buildAgentEnv(options),
      OPENCODE_CONFIG_CONTENT: paths.configContent,
    }
    const queue = new AsyncEventQueue<AgentTurnEvent>()
    const sessionState: OpenCodeSessionState = {
      sessionId:
        options.resumeSessionId !== undefined && options.resumeSessionId.length > 0
          ? options.resumeSessionId
          : undefined,
      emittedSessionId: undefined,
    }

    const interruptedProcesses = new WeakSet<ManagedProcess>()
    let activeManaged: ManagedProcess | undefined
    let activeTurnDone: Promise<void> = Promise.resolve()
    let interruptInFlight: Promise<void> | undefined
    let turnLock: Promise<void> = Promise.resolve()
    let completedTurns = 0
    let stoppedByCaller = false
    let sessionEnded = false
    let exitEmitted = false
    let cleanupDone = false
    let stopPromise: Promise<void> | undefined

    const runCleanup = async (): Promise<void> => {
      if (cleanupDone || !paths.ownedByDriver) {
        return
      }
      cleanupDone = true
      await rm(paths.ephemeralDir, { recursive: true, force: true }).catch(() => {})
    }

    const emitExitAndClose = async (exitCode?: number): Promise<void> => {
      if (!exitEmitted) {
        exitEmitted = true
        sessionEnded = true
        queue.push({
          type: 'exit',
          ...(exitCode !== undefined ? { exitCode } : {}),
        })
        queue.close()
      }
      await runCleanup()
    }

    const launchTurn = async (rawMessage: string): Promise<void> => {
      const resumeId = sessionState.sessionId
      const args = buildOpenCodeArgs(options, profile, resumeId)

      let managed: ManagedProcess
      try {
        managed = spawnManagedProcess({
          command,
          args,
          cwd: options.workspacePath,
          env,
          ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
        })
      } catch (error) {
        await runCleanup()
        throw error
      }
      activeManaged = managed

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
            text: `Failed to parse opencode json output: ${formatErrorMessage(error)}`,
            raw: line,
          })
          return
        }
        if (!isRecord(parsed)) {
          queue.push({
            type: 'error',
            text: 'Unexpected non-object JSON record from opencode json output',
            raw: parsed,
          })
          return
        }
        handleOpenCodeRecord(parsed, sessionState, turnState, (event) => {
          queue.push(event)
        })
      }

      managed.child.stdin.on('error', () => {
        // Stdin write errors are surfaced by writeTextAndCloseStdin or process exit.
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

        if (stoppedByCaller || interruptedProcesses.has(managed)) {
          return
        }

        if (info.spawnError !== undefined) {
          queue.push({
            type: 'error',
            text: `Failed to spawn opencode process: ${info.spawnError.message}`,
            raw: info.spawnError,
          })
          await emitExitAndClose(info.exitCode ?? undefined)
          return
        }

        if (info.exitCode !== 0 || info.signal !== null) {
          const stderrText = stderrChunks.join('').trim()
          if (!turnState.sawError || stderrText.length > 0) {
            const detail =
              stderrText.length > 0
                ? stderrText
                : info.signal !== null
                  ? `opencode process terminated by signal ${info.signal}`
                  : `opencode process exited with code ${String(info.exitCode)}`
            queue.push({
              type: 'error',
              text: detail,
              ...(info.exitCode !== null ? { exitCode: info.exitCode } : {}),
            })
          }
          await emitExitAndClose(info.exitCode ?? undefined)
          return
        }

        completedTurns += 1
        const finalText = turnState.textParts.length > 0 ? turnState.textParts.join('') : undefined
        queue.push({
          type: 'turn_complete',
          ...(finalText !== undefined ? { text: finalText } : {}),
        })
      })

      void writeTextAndCloseStdin(managed.child.stdin, rawMessage, 'opencode').catch(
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
              text: `Failed to write prompt to opencode stdin: ${formatErrorMessage(error)}`,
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
          throw new Error('Cannot send turn: opencode session is no longer running')
        }
        if (completedTurns > 0 && sessionState.sessionId === undefined) {
          throw new Error('Cannot send turn: opencode session has no captured sessionID for resume')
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
          const info = await managed.stop(signal ?? 'SIGTERM')
          exitCode = info.exitCode ?? undefined
        }
        await activeTurnDone
        await emitExitAndClose(exitCode)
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

export function createOpenCodeDriver(options?: OpenCodeDriverOptions): OpenCodeDriver {
  return new OpenCodeDriver(options)
}
