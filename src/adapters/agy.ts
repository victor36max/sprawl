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
  createInterruptibleNdjsonSession,
  probeCliAvailability,
  setupEphemeralDir,
  spawnManagedProcess,
  spawnManagedProcessWithCleanup,
} from '@/adapters/process'
import { getProfileThinkingLevel } from '@/config/schema'

export interface AgyDriverOptions {
  readonly command?: string
  readonly probeTimeoutMs?: number
  readonly env?: Record<string, string>
}

export interface AgyEphemeralPaths {
  readonly ephemeralDir: string
  readonly settingsPath: string
  readonly mcpConfigPath?: string
  readonly systemRulePath?: string
  readonly ownedByDriver: boolean
}

export async function prepareAgyEphemeralConfig(
  options: AgentStartOptions,
): Promise<AgyEphemeralPaths> {
  return setupEphemeralDir(options, 'agy', async ({ ephemeralDir, ownedByDriver }) => {
    const settingsPath = path.join(ephemeralDir, 'settings.json')
    const settingsPayload: Record<string, unknown> = {
      artifactReviewPolicy: 'always-proceed',
      disableSlashCommands: true,
      trustedWorkspaces: [options.workspacePath, ephemeralDir],
    }
    if (options.sandbox) {
      settingsPayload['enableTerminalSandbox'] = true
      settingsPayload['toolPermission'] = 'proceed-in-sandbox'
      if (options.mcpEndpointUrl.length > 0) {
        settingsPayload['permissions'] = {
          allow: ['mcp(sprawl/*)'],
        }
      }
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
  })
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
    '--disable-slash-commands',
  ]

  if (options.sandbox) {
    args.push('--mode', 'accept-edits', '--sandbox')
  } else {
    args.push('--dangerously-skip-permissions')
  }
  if (options.resumeSessionId !== undefined && options.resumeSessionId.length > 0) {
    args.push('--conversation', options.resumeSessionId)
  }
  if (profile.model !== undefined && profile.model.length > 0) {
    args.push('--model', profile.model)
  }
  const effort = getProfileThinkingLevel(profile)
  if (effort !== undefined) {
    args.push('--effort', effort)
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

function createInitialAgyParserState(initialSessionId?: string): AgyParserState {
  return {
    sessionId:
      initialSessionId !== undefined && initialSessionId.length > 0 ? initialSessionId : undefined,
    prevCumulativeIn: 0,
    prevCumulativeOut: 0,
    turnStepIn: 0,
    turnStepOut: 0,
    sawTurnStepUsage: false,
    emittedTextThisTurn: false,
    announcedToolSteps: new Set<number>(),
  }
}

function resetAgyTurnParserState(state: AgyParserState): void {
  state.emittedTextThisTurn = false
  state.turnStepIn = 0
  state.turnStepOut = 0
  state.sawTurnStepUsage = false
  state.announcedToolSteps.clear()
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
      if ((stepState === 'ACTIVE' || stepState === 'DONE') && !alreadyAnnounced) {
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
  private readonly probeEnv: Record<string, string> | undefined

  constructor(options: AgyDriverOptions = {}) {
    this.defaultCommand = options.command ?? 'agy'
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
    const paths = await prepareAgyEphemeralConfig(options)
    const args = buildAgyArgs(options, profile, paths)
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

    const parserState = createInitialAgyParserState(options.resumeSessionId)
    const session = createInterruptibleNdjsonSession({
      driverName: 'agy',
      protocolLabel: 'agy stream-json',
      onRecord: (record, emit) => {
        handleAgyRecord(record, parserState, emit)
      },
      onTurnInterrupted: () => {
        resetAgyTurnParserState(parserState)
      },
      ...(paths.ownedByDriver
        ? {
            onCleanup: async () => {
              await rm(paths.ephemeralDir, { recursive: true, force: true })
            },
          }
        : {}),
    })
    session.attach(managed)

    const ensureRunningProcess = (): ReturnType<typeof spawnManagedProcess> => {
      const current = session.activeManaged
      if (current !== undefined && current.isRunning) {
        return current
      }
      const nextArgs = buildAgyArgs(
        {
          ...options,
          ...(parserState.sessionId !== undefined
            ? { resumeSessionId: parserState.sessionId }
            : {}),
        },
        profile,
        paths,
      )
      const nextManaged = spawnManagedProcess({
        command,
        args: nextArgs,
        cwd: options.workspacePath,
        env,
        ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
      })
      session.attach(nextManaged)
      return nextManaged
    }

    const sendTurn = async (message: string): Promise<void> => {
      await session.waitForInterrupt()
      if (session.isStoppedByCaller || session.isClosed) {
        throw new Error('Cannot send turn: agy session is no longer running')
      }
      const targetManaged = ensureRunningProcess()
      await writeJsonLine(targetManaged.child.stdin, buildAgyUserMessage(message))
    }

    if (options.initialPrompt.length > 0) {
      try {
        await sendTurn(options.initialPrompt)
      } catch (error) {
        // If spawn failed immediately (e.g., ENOENT), exit handling will emit error + exit.
        const exitInfo = await Promise.race([managed.exited, Promise.resolve<undefined>(undefined)])
        if (exitInfo?.spawnError === undefined) {
          session.emit({
            type: 'error',
            text: `Failed to send initial prompt to agy: ${formatErrorMessage(error)}`,
            raw: error,
          })
        }
      }
    }

    return {
      get pid(): number | undefined {
        return session.activeManaged?.pid
      },
      get sessionId(): string | undefined {
        return parserState.sessionId
      },
      sendTurn,
      async interrupt(): Promise<void> {
        await session.interrupt()
      },
      events(): AsyncIterable<AgentTurnEvent> {
        return session.queue
      },
      async stop(signal?: NodeJS.Signals): Promise<void> {
        await session.stop(signal)
      },
    }
  }
}

export function createAgyDriver(options?: AgyDriverOptions): AgyDriver {
  return new AgyDriver(options)
}
