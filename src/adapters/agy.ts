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

export interface AgyDriverOptions {
  readonly command?: string
  readonly probeTimeoutMs?: number
}

export interface AgyEphemeralPaths {
  readonly ephemeralDir: string
  readonly settingsPath: string
  readonly mcpConfigPath?: string
  readonly systemRulePath?: string
  readonly ownedByDriver: boolean
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function sanitizePathSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned.length > 0 ? cleaned : 'agent'
}

export async function prepareAgyEphemeralConfig(
  options: AgentStartOptions,
): Promise<AgyEphemeralPaths> {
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
      path.join(parentDir, `agy-${sanitizePathSegment(options.agentId)}-`),
    )
    ownedByDriver = true
  } else {
    ephemeralDir = await mkdtemp(path.join(os.tmpdir(), 'sprawl-agy-'))
    ownedByDriver = true
  }

  const settingsPath = path.join(ephemeralDir, 'settings.json')
  const settingsPayload = {
    artifactReviewPolicy: 'always-proceed',
    disableSlashCommands: true,
    trustedWorkspaces: [options.workspacePath, ephemeralDir],
  }
  await writeFile(settingsPath, `${JSON.stringify(settingsPayload, null, 2)}\n`, 'utf8')

  let mcpConfigPath: string | undefined
  if (options.mcpEndpointUrl.length > 0) {
    const agentsDir = path.join(ephemeralDir, '.agents')
    await mkdir(agentsDir, { recursive: true })
    mcpConfigPath = path.join(agentsDir, 'mcp_config.json')
    const mcpPayload = {
      mcpServers: {
        sprawl: {
          serverUrl: options.mcpEndpointUrl,
        },
      },
    }
    await writeFile(mcpConfigPath, `${JSON.stringify(mcpPayload, null, 2)}\n`, 'utf8')
  }

  let systemRulePath: string | undefined
  if (options.systemPrompt.trim().length > 0) {
    const rulesDir = path.join(ephemeralDir, '.agents', 'rules')
    await mkdir(rulesDir, { recursive: true })
    systemRulePath = path.join(rulesDir, 'sprawl-system.md')
    const ruleContent = `---\ntrigger: always_on\n---\n${options.systemPrompt.trim()}\n`
    await writeFile(systemRulePath, ruleContent, 'utf8')
  }

  return {
    ephemeralDir,
    settingsPath,
    ...(mcpConfigPath !== undefined ? { mcpConfigPath } : {}),
    ...(systemRulePath !== undefined ? { systemRulePath } : {}),
    ownedByDriver,
  }
}

export function buildAgyArgs(
  options: AgentStartOptions,
  profile: HarnessProfile,
  paths: Pick<AgyEphemeralPaths, 'ephemeralDir' | 'settingsPath'>,
): string[] {
  const args: string[] = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--settings',
    paths.settingsPath,
    '--add-dir',
    paths.ephemeralDir,
    '--dangerously-skip-permissions',
    '--mode',
    'auto',
    '--disable-slash-commands',
  ]

  if (options.sandbox) {
    args.push('--sandbox')
  }
  if (options.resumeSessionId !== undefined && options.resumeSessionId.length > 0) {
    args.push('--conversation', options.resumeSessionId)
  }
  if (profile.model !== undefined && profile.model.length > 0) {
    args.push('--model', profile.model)
  }
  if (profile.effort !== undefined && profile.effort.length > 0) {
    args.push('--effort', profile.effort)
  }
  if (profile.extraArgs !== undefined && profile.extraArgs.length > 0) {
    args.push(...profile.extraArgs)
  }

  return args
}

export function buildAgyUserMessage(content: string): {
  event: 'user'
  message: { content: string }
} {
  return {
    event: 'user',
    message: { content },
  }
}

interface AgyParserState {
  sessionId: string | undefined
  prevCumulativeIn: number
  prevCumulativeOut: number
  turnStepIn: number
  turnStepOut: number
  sawTurnStepUsage: boolean
  emittedTextThisTurn: boolean
  announcedToolSteps: Set<number>
}

function createInitialAgyParserState(): AgyParserState {
  return {
    sessionId: undefined,
    prevCumulativeIn: 0,
    prevCumulativeOut: 0,
    turnStepIn: 0,
    turnStepOut: 0,
    sawTurnStepUsage: false,
    emittedTextThisTurn: false,
    announcedToolSteps: new Set<number>(),
  }
}

function captureSessionId(
  state: AgyParserState,
  candidate: unknown,
  raw: unknown,
  emit: (event: AgentTurnEvent) => void,
): void {
  if (typeof candidate === 'string' && candidate.length > 0 && candidate !== state.sessionId) {
    state.sessionId = candidate
    emit({
      type: 'session',
      sessionId: candidate,
      raw,
    })
  }
}

function handleAgyRecord(
  record: Record<string, unknown>,
  state: AgyParserState,
  emit: (event: AgentTurnEvent) => void,
): void {
  const eventKind = record['event']

  if (eventKind === 'init') {
    captureSessionId(state, record['conversation_id'], record, emit)
    return
  }

  if (eventKind === 'step_update') {
    const step = record['step_update']
    if (!isRecord(step)) {
      return
    }
    captureSessionId(state, step['conversation_id'], record, emit)

    const stepType = step['step_type']
    const stepState = step['state']
    const stepIndex = readFiniteNumber(step['step_index'])

    if (stepType === 'agent_response') {
      const textDelta = step['text_delta']
      if (typeof textDelta === 'string' && textDelta.length > 0) {
        state.emittedTextThisTurn = true
        emit({
          type: 'text',
          text: textDelta,
          raw: record,
        })
      }
    } else if (stepType === 'tool') {
      const toolInfo = isRecord(step['tool_info']) ? step['tool_info'] : undefined
      const toolName =
        typeof step['tool_name'] === 'string'
          ? step['tool_name']
          : typeof toolInfo?.['name'] === 'string'
            ? toolInfo['name']
            : undefined
      const toolArgs = toolInfo?.['parameters']

      const alreadyAnnounced = stepIndex !== undefined && state.announcedToolSteps.has(stepIndex)
      if (stepState === 'ACTIVE' || (stepState === 'DONE' && !alreadyAnnounced)) {
        if (stepIndex !== undefined) {
          state.announcedToolSteps.add(stepIndex)
        }
        emit({
          type: 'tool_call',
          ...(toolName !== undefined ? { toolName } : {}),
          ...(toolArgs !== undefined ? { toolArgs } : {}),
          raw: record,
        })
      }

      if (stepState === 'DONE') {
        const toolError = isRecord(toolInfo?.['error']) ? toolInfo['error'] : undefined
        const errorMessage =
          typeof toolError?.['message'] === 'string' ? toolError['message'] : undefined
        const toolOutput =
          typeof toolInfo?.['output'] === 'string' ? toolInfo['output'] : errorMessage
        emit({
          type: 'tool_result',
          ...(toolName !== undefined ? { toolName } : {}),
          ...(toolOutput !== undefined ? { toolOutput } : {}),
          isError: toolError !== undefined,
          raw: record,
        })
      }
    }

    if (stepState === 'DONE' && isRecord(step['usage'])) {
      const inTok = readFiniteNumber(step['usage']['input_tokens'])
      const outTok = readFiniteNumber(step['usage']['output_tokens'])
      if (inTok !== undefined || outTok !== undefined) {
        state.sawTurnStepUsage = true
        state.turnStepIn += inTok ?? 0
        state.turnStepOut += outTok ?? 0
      }
    }
    return
  }

  if (eventKind === 'result') {
    const result = record['result']
    if (!isRecord(result)) {
      return
    }
    captureSessionId(state, result['conversation_id'], record, emit)

    const status = typeof result['status'] === 'string' ? result['status'] : 'UNKNOWN'
    const responseText = typeof result['response'] === 'string' ? result['response'] : undefined
    const errorText = typeof result['error'] === 'string' ? result['error'] : undefined

    if (status !== 'SUCCESS') {
      emit({
        type: 'error',
        text:
          errorText !== undefined && errorText.length > 0
            ? errorText
            : `agy turn ended with status ${status}`,
        raw: record,
      })
    } else if (
      !state.emittedTextThisTurn &&
      responseText !== undefined &&
      responseText.length > 0
    ) {
      emit({
        type: 'text',
        text: responseText,
        raw: record,
      })
    }

    const usage = result['usage']
    if (isRecord(usage)) {
      const cumIn = readFiniteNumber(usage['input_tokens'])
      const cumOut = readFiniteNumber(usage['output_tokens'])
      const costUsd = readFiniteNumber(usage['cost_usd'])

      const deltaIn = cumIn !== undefined ? Math.max(0, cumIn - state.prevCumulativeIn) : undefined
      const deltaOut =
        cumOut !== undefined ? Math.max(0, cumOut - state.prevCumulativeOut) : undefined

      if (cumIn !== undefined) {
        state.prevCumulativeIn = Math.max(state.prevCumulativeIn, cumIn)
      }
      if (cumOut !== undefined) {
        state.prevCumulativeOut = Math.max(state.prevCumulativeOut, cumOut)
      }

      if (deltaIn !== undefined || deltaOut !== undefined || costUsd !== undefined) {
        emit({
          type: 'usage',
          ...(deltaIn !== undefined ? { tokensIn: deltaIn } : {}),
          ...(deltaOut !== undefined ? { tokensOut: deltaOut } : {}),
          ...(costUsd !== undefined ? { costUsd } : {}),
          raw: record,
        })
      }
    } else if (state.sawTurnStepUsage) {
      emit({
        type: 'usage',
        tokensIn: state.turnStepIn,
        tokensOut: state.turnStepOut,
        raw: record,
      })
    }

    emit({
      type: 'turn_complete',
      ...(responseText !== undefined ? { text: responseText } : {}),
      raw: record,
    })

    state.emittedTextThisTurn = false
    state.turnStepIn = 0
    state.turnStepOut = 0
    state.sawTurnStepUsage = false
    state.announcedToolSteps.clear()
  }
}

export class AgyDriver implements CliDriver {
  readonly kind = 'agy' as const
  private readonly defaultCommand: string
  private readonly probeTimeoutMs: number | undefined

  constructor(options: AgyDriverOptions = {}) {
    this.defaultCommand = options.command ?? 'agy'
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
    const paths = await prepareAgyEphemeralConfig(options)
    const args = buildAgyArgs(options, profile, paths)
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
    const parserState = createInitialAgyParserState()
    const stderrChunks: string[] = []
    let stoppedByCaller = false
    let cleanupDone = false

    const cleanupEphemeral = async (): Promise<void> => {
      if (cleanupDone || !paths.ownedByDriver) {
        return
      }
      cleanupDone = true
      await rm(paths.ephemeralDir, { recursive: true, force: true }).catch(() => {})
    }

    const processLine = (line: string): void => {
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch (error) {
        queue.push({
          type: 'error',
          text: `Failed to parse agy stream-json output: ${formatErrorMessage(error)}`,
          raw: line,
        })
        return
      }
      if (!isRecord(parsed)) {
        queue.push({
          type: 'error',
          text: 'Unexpected non-object JSON record from agy stream-json output',
          raw: parsed,
        })
        return
      }
      handleAgyRecord(parsed, parserState, (event) => queue.push(event))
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
          text: `Failed to spawn agy process: ${info.spawnError.message}`,
          raw: info.spawnError,
        })
      } else if (!stoppedByCaller && (info.exitCode !== 0 || info.signal !== null)) {
        const stderrText = stderrChunks.join('').trim()
        const detail =
          stderrText.length > 0
            ? stderrText
            : info.signal !== null
              ? `agy process terminated by signal ${info.signal}`
              : `agy process exited with code ${String(info.exitCode)}`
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
        throw new Error('Cannot send turn: agy session is no longer running')
      }
      await writeJsonLine(managed.child.stdin, buildAgyUserMessage(message))
    }

    if (options.initialPrompt.length > 0) {
      try {
        await sendTurn(options.initialPrompt)
      } catch (error) {
        // If spawn failed immediately (e.g., ENOENT), exitHandled will emit error + exit.
        const exitInfo = await Promise.race([managed.exited, Promise.resolve<undefined>(undefined)])
        if (exitInfo?.spawnError === undefined) {
          queue.push({
            type: 'error',
            text: `Failed to send initial prompt to agy: ${formatErrorMessage(error)}`,
            raw: error,
          })
        }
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

export function createAgyDriver(options?: AgyDriverOptions): AgyDriver {
  return new AgyDriver(options)
}
