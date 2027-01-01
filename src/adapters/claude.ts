import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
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

export interface ClaudeDriverOptions {
  readonly command?: string
  readonly probeTimeoutMs?: number
  readonly env?: Record<string, string>
}

export interface ClaudeEphemeralPaths {
  readonly ephemeralDir: string
  readonly mcpConfigPath?: string
  readonly settingsPath?: string
  readonly systemPromptPath?: string
  readonly ownedByDriver: boolean
}

export async function prepareClaudeEphemeralConfig(
  options: AgentStartOptions,
): Promise<ClaudeEphemeralPaths> {
  return setupEphemeralDir(options, 'claude', async ({ ephemeralDir, ownedByDriver }) => {
    let mcpConfigPath: string | undefined
    if (options.mcpEndpointUrl.length > 0) {
      mcpConfigPath = path.join(ephemeralDir, 'mcp-config.json')
      const mcpPayload = {
        mcpServers: {
          sprawl: {
            type: 'http',
            url: options.mcpEndpointUrl,
          },
        },
      }
      await writeFile(mcpConfigPath, `${JSON.stringify(mcpPayload, null, 2)}\n`, 'utf8')
    }

    let systemPromptPath: string | undefined
    if (options.systemPrompt.trim().length > 0) {
      systemPromptPath = path.join(ephemeralDir, 'system-prompt.md')
      await writeFile(systemPromptPath, `${options.systemPrompt.trim()}\n`, 'utf8')
    }

    let settingsPath: string | undefined
    if (options.sandbox) {
      settingsPath = path.join(ephemeralDir, 'settings.json')
      const settingsPayload = {
        sandbox: {
          enabled: true,
          autoAllowBashIfSandboxed: true,
          allowUnsandboxedCommands: false,
        },
        permissions: {
          defaultMode: 'acceptEdits',
          allow: ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'mcp__sprawl__*'],
        },
      }
      await writeFile(settingsPath, `${JSON.stringify(settingsPayload, null, 2)}\n`, 'utf8')
    }

    return {
      ephemeralDir,
      ...(mcpConfigPath !== undefined ? { mcpConfigPath } : {}),
      ...(settingsPath !== undefined ? { settingsPath } : {}),
      ...(systemPromptPath !== undefined ? { systemPromptPath } : {}),
      ownedByDriver,
    }
  })
}

export function buildClaudeArgs(
  options: AgentStartOptions,
  profile: HarnessProfile,
  paths: Pick<ClaudeEphemeralPaths, 'mcpConfigPath' | 'settingsPath' | 'systemPromptPath'>,
): string[] {
  const args: string[] = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--disable-slash-commands',
  ]

  if (paths.mcpConfigPath !== undefined) {
    args.push('--mcp-config', paths.mcpConfigPath, '--strict-mcp-config')
  }

  if (paths.systemPromptPath !== undefined) {
    args.push('--append-system-prompt-file', paths.systemPromptPath)
  }

  if (options.resumeSessionId !== undefined && options.resumeSessionId.length > 0) {
    args.push('--resume', options.resumeSessionId)
  }

  if (profile.model !== undefined && profile.model.length > 0) {
    args.push('--model', profile.model)
  }

  const effort = getProfileThinkingLevel(profile)
  if (effort !== undefined) {
    args.push('--effort', effort)
  }

  if (options.sandbox) {
    if (paths.settingsPath !== undefined) {
      args.push('--settings', paths.settingsPath)
    }
    args.push('--permission-mode', 'acceptEdits')
  } else {
    args.push('--dangerously-skip-permissions')
  }

  if (profile.extraArgs !== undefined && profile.extraArgs.length > 0) {
    args.push(...profile.extraArgs)
  }

  return args
}

export function buildClaudeUserMessage(content: string): {
  type: 'user'
  message: { role: 'user'; content: string }
  parent_tool_use_id: null
} {
  return {
    type: 'user',
    message: {
      role: 'user',
      content,
    },
    parent_tool_use_id: null,
  }
}

export interface ClaudeSteerMessage {
  readonly type: 'user'
  readonly message: { readonly role: 'user'; readonly content: string }
  readonly parent_tool_use_id: null
  readonly uuid: string
  readonly priority: 'next'
  readonly origin: { readonly kind: 'human' }
}

/**
 * Builds an official Claude Code `SDKUserMessage` for safe live mid-turn steering
 * over `--input-format stream-json`: `priority: "next"` delivers after active tool
 * calls finish without aborting or corrupting partial tool execution.
 */
export function buildClaudeSteerMessage(
  content: string,
  uuid: string = randomUUID(),
): ClaudeSteerMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content,
    },
    parent_tool_use_id: null,
    uuid,
    priority: 'next',
    origin: { kind: 'human' },
  }
}

function extractTextFromClaudeContent(content: unknown): string {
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

function extractToolResultText(content: unknown): string | undefined {
  if (typeof content === 'string') {
    return content
  }
  if (Array.isArray(content)) {
    const text = extractTextFromClaudeContent(content)
    if (text.length > 0) {
      return text
    }
    return content.length > 0 ? JSON.stringify(content) : undefined
  }
  if (isRecord(content)) {
    return JSON.stringify(content)
  }
  return undefined
}

interface ClaudeParserState {
  sessionId: string | undefined
  inTurn: boolean
  pendingSteerUuids: Set<string>
  prevCumulativeCostUsd: number
  emittedTextThisTurn: boolean
  streamedTextInAssistantMsg: boolean
  lastAssistantText: string
  announcedToolCallIds: Set<string>
  toolNamesById: Map<string, string>
}

function createInitialClaudeParserState(initialSessionId?: string): ClaudeParserState {
  return {
    sessionId:
      initialSessionId !== undefined && initialSessionId.length > 0 ? initialSessionId : undefined,
    inTurn: false,
    pendingSteerUuids: new Set<string>(),
    prevCumulativeCostUsd: 0,
    emittedTextThisTurn: false,
    streamedTextInAssistantMsg: false,
    lastAssistantText: '',
    announcedToolCallIds: new Set<string>(),
    toolNamesById: new Map<string, string>(),
  }
}

function clearClaudeTurnOutputState(state: ClaudeParserState): void {
  state.emittedTextThisTurn = false
  state.streamedTextInAssistantMsg = false
  state.lastAssistantText = ''
  state.announcedToolCallIds.clear()
  state.toolNamesById.clear()
}

function resetClaudeTurnParserState(state: ClaudeParserState): void {
  state.inTurn = false
  state.pendingSteerUuids.clear()
  clearClaudeTurnOutputState(state)
}

function captureSessionId(
  state: ClaudeParserState,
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

function formatClaudeResultError(record: Record<string, unknown>): string {
  if (typeof record['result'] === 'string' && record['result'].length > 0) {
    return record['result']
  }
  const errors = record['errors']
  if (Array.isArray(errors)) {
    const messages = errors.filter(
      (item): item is string => typeof item === 'string' && item.length > 0,
    )
    if (messages.length > 0) {
      return messages.join('; ')
    }
  }
  const subtype = typeof record['subtype'] === 'string' ? record['subtype'] : 'error'
  return `claude turn failed (${subtype})`
}

function handleClaudeRecord(
  record: Record<string, unknown>,
  state: ClaudeParserState,
  emit: (event: AgentTurnEvent) => void,
): void {
  captureSessionId(state, record['session_id'], record, emit)
  const recordType = record['type']

  if (recordType === 'system') {
    if (record['subtype'] === 'conversation_reset') {
      state.prevCumulativeCostUsd = 0
      return
    }
    const mcpErrors = record['mcp_server_errors']
    if (Array.isArray(mcpErrors) && mcpErrors.length > 0) {
      emit({
        type: 'error',
        text: `claude MCP server error: ${JSON.stringify(mcpErrors)}`,
        raw: record,
      })
    }
    if (record['subtype'] === 'init' && Array.isArray(record['mcp_servers'])) {
      const failedServers = record['mcp_servers'].filter(
        (entry): entry is Record<string, unknown> =>
          isRecord(entry) && entry['status'] === 'failed',
      )
      if (failedServers.length > 0) {
        emit({
          type: 'error',
          text: `claude MCP server failed to connect: ${JSON.stringify(failedServers)}`,
          raw: record,
        })
      }
    }
    if (record['subtype'] === 'error') {
      const msg =
        typeof record['message'] === 'string' && record['message'].length > 0
          ? record['message']
          : 'claude system error'
      emit({
        type: 'error',
        text: msg,
        raw: record,
      })
    }
    return
  }

  if (recordType === 'stream_event') {
    const innerEvent = record['event']
    if (!isRecord(innerEvent) || innerEvent['type'] !== 'content_block_delta') {
      return
    }
    const delta = innerEvent['delta']
    if (
      isRecord(delta) &&
      delta['type'] === 'text_delta' &&
      typeof delta['text'] === 'string' &&
      delta['text'].length > 0
    ) {
      state.emittedTextThisTurn = true
      state.streamedTextInAssistantMsg = true
      state.lastAssistantText += delta['text']
      emit({
        type: 'text',
        text: delta['text'],
        raw: record,
      })
    }
    return
  }

  if (recordType === 'assistant') {
    if (typeof record['error'] === 'string' && record['error'].length > 0) {
      emit({
        type: 'error',
        text: record['error'],
        raw: record,
      })
    }

    const message = record['message']
    if (!isRecord(message)) {
      state.streamedTextInAssistantMsg = false
      return
    }

    const content = message['content']
    if (typeof content === 'string' && content.length > 0) {
      if (!state.streamedTextInAssistantMsg) {
        state.emittedTextThisTurn = true
        state.lastAssistantText = content
        emit({
          type: 'text',
          text: content,
          raw: record,
        })
      }
    } else if (Array.isArray(content)) {
      const messageTextParts: string[] = []
      for (const block of content) {
        if (!isRecord(block)) {
          continue
        }
        if (
          block['type'] === 'text' &&
          typeof block['text'] === 'string' &&
          block['text'].length > 0
        ) {
          messageTextParts.push(block['text'])
          if (!state.streamedTextInAssistantMsg) {
            state.emittedTextThisTurn = true
            emit({
              type: 'text',
              text: block['text'],
              raw: record,
            })
          }
        } else if (block['type'] === 'tool_use') {
          const toolCallId = typeof block['id'] === 'string' ? block['id'] : undefined
          const toolName = typeof block['name'] === 'string' ? block['name'] : undefined
          if (toolCallId !== undefined && toolName !== undefined) {
            state.toolNamesById.set(toolCallId, toolName)
          }
          if (toolCallId !== undefined && state.announcedToolCallIds.has(toolCallId)) {
            continue
          }
          if (toolCallId !== undefined) {
            state.announcedToolCallIds.add(toolCallId)
          }
          emit({
            type: 'tool_call',
            ...(toolCallId !== undefined ? { toolCallId } : {}),
            ...(toolName !== undefined ? { toolName } : {}),
            ...(block['input'] !== undefined ? { toolArgs: block['input'] } : {}),
            raw: record,
          })
        }
      }
      if (!state.streamedTextInAssistantMsg && messageTextParts.length > 0) {
        state.lastAssistantText = messageTextParts.join('')
      }
    }

    state.streamedTextInAssistantMsg = false
    return
  }

  if (recordType === 'user') {
    const message = record['message']
    if (!isRecord(message) || !Array.isArray(message['content'])) {
      return
    }
    for (const block of message['content']) {
      if (!isRecord(block) || block['type'] !== 'tool_result') {
        continue
      }
      const toolCallId = typeof block['tool_use_id'] === 'string' ? block['tool_use_id'] : undefined
      const toolName = toolCallId !== undefined ? state.toolNamesById.get(toolCallId) : undefined
      const toolOutput = extractToolResultText(block['content'])
      emit({
        type: 'tool_result',
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        ...(toolName !== undefined ? { toolName } : {}),
        ...(toolOutput !== undefined ? { toolOutput } : {}),
        isError: block['is_error'] === true,
        raw: record,
      })
    }
    return
  }

  if (recordType === 'result') {
    const subtype = typeof record['subtype'] === 'string' ? record['subtype'] : ''
    const isError = record['is_error'] === true || subtype.startsWith('error')
    const resultText = typeof record['result'] === 'string' ? record['result'] : undefined

    if (isError) {
      emit({
        type: 'error',
        text: formatClaudeResultError(record),
        raw: record,
      })
    } else if (!state.emittedTextThisTurn && resultText !== undefined && resultText.length > 0) {
      emit({
        type: 'text',
        text: resultText,
        raw: record,
      })
    }

    const usage = isRecord(record['usage']) ? record['usage'] : undefined
    const tokensIn =
      readFiniteNumber(usage?.['input_tokens']) ?? readFiniteNumber(record['total_input_tokens'])
    const tokensOut =
      readFiniteNumber(usage?.['output_tokens']) ?? readFiniteNumber(record['total_output_tokens'])
    const cumulativeTotalCostUsd = readFiniteNumber(record['total_cost_usd'])
    const fallbackCostUsd = readFiniteNumber(record['cost_usd'])

    let costUsd: number | undefined
    if (cumulativeTotalCostUsd !== undefined) {
      // Per Claude Agent SDK streaming-input docs, `total_cost_usd` is cumulative across turns.
      if (cumulativeTotalCostUsd < state.prevCumulativeCostUsd) {
        costUsd = cumulativeTotalCostUsd
        state.prevCumulativeCostUsd = cumulativeTotalCostUsd
      } else {
        costUsd = Math.max(0, cumulativeTotalCostUsd - state.prevCumulativeCostUsd)
        state.prevCumulativeCostUsd = cumulativeTotalCostUsd
      }
    } else if (fallbackCostUsd !== undefined) {
      costUsd = fallbackCostUsd
    }

    if (tokensIn !== undefined || tokensOut !== undefined || costUsd !== undefined) {
      emit({
        type: 'usage',
        ...(tokensIn !== undefined ? { tokensIn } : {}),
        ...(tokensOut !== undefined ? { tokensOut } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
        raw: record,
      })
    }

    const finalText =
      resultText !== undefined && resultText.length > 0
        ? resultText
        : state.lastAssistantText.length > 0
          ? state.lastAssistantText
          : undefined

    let hasUserMessageAttribution = false
    if (Array.isArray(record['user_message_uuids'])) {
      hasUserMessageAttribution = true
      for (const id of record['user_message_uuids']) {
        if (typeof id === 'string') {
          state.pendingSteerUuids.delete(id)
        }
      }
    }
    if (typeof record['user_message_uuid'] === 'string' && record['user_message_uuid'].length > 0) {
      hasUserMessageAttribution = true
      state.pendingSteerUuids.delete(record['user_message_uuid'])
    }

    const queuedTurnCount = readFiniteNumber(record['queued_turn_count'])
    const hasQueuedSteerFollowOn =
      !isError &&
      state.pendingSteerUuids.size > 0 &&
      ((queuedTurnCount !== undefined && queuedTurnCount > 0) || hasUserMessageAttribution)

    if (hasQueuedSteerFollowOn) {
      // A mid-turn steer arrived at the turn boundary (either queued_turn_count > 0 or
      // Turn 1's result was already buffered before Claude read the steer frame from stdin
      // and therefore attributed only earlier user_message_uuid(s)); keep the turn active
      // until Claude finishes answering the pending steer.
      clearClaudeTurnOutputState(state)
      state.inTurn = true
      return
    }

    resetClaudeTurnParserState(state)

    emit({
      type: 'turn_complete',
      ...(finalText !== undefined ? { text: finalText } : {}),
      raw: record,
    })
  }
}

export class ClaudeDriver implements CliDriver {
  readonly kind = 'claude' as const
  readonly supportsLiveSteer = true as const
  private readonly defaultCommand: string
  private readonly probeTimeoutMs: number | undefined
  private readonly probeEnv: Record<string, string> | undefined

  constructor(options: ClaudeDriverOptions = {}) {
    this.defaultCommand = options.command ?? 'claude'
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
    const paths = await prepareClaudeEphemeralConfig(options)
    const args = buildClaudeArgs(options, profile, paths)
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

    const parserState = createInitialClaudeParserState(options.resumeSessionId)
    const session = createInterruptibleNdjsonSession({
      driverName: 'claude',
      protocolLabel: 'claude stream-json',
      onRecord: (record, emit) => {
        handleClaudeRecord(record, parserState, emit)
      },
      onTurnInterrupted: () => {
        resetClaudeTurnParserState(parserState)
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

    const sendTurn = async (message: string): Promise<void> => {
      await session.waitForInterrupt()
      const targetManaged = session.ensureRunningProcess(() => {
        const nextArgs = buildClaudeArgs(
          {
            ...options,
            ...(parserState.sessionId !== undefined
              ? { resumeSessionId: parserState.sessionId }
              : {}),
          },
          profile,
          paths,
        )
        return spawnManagedProcess({
          command,
          args: nextArgs,
          cwd: options.workspacePath,
          env,
          ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
        })
      })
      parserState.inTurn = true
      try {
        await writeJsonLine(targetManaged.child.stdin, buildClaudeUserMessage(message))
      } catch (error) {
        parserState.inTurn = false
        throw error
      }
    }

    const steer = async (message: string): Promise<boolean> => {
      if (
        session.isStoppedByCaller ||
        session.isClosed ||
        session.isInterruptInFlight ||
        !parserState.inTurn
      ) {
        return false
      }
      const targetManaged = session.activeManaged
      if (targetManaged === undefined || !targetManaged.isRunning) {
        return false
      }
      const steerPayload = buildClaudeSteerMessage(message)
      parserState.pendingSteerUuids.add(steerPayload.uuid)
      try {
        await writeJsonLine(targetManaged.child.stdin, steerPayload)
        return true
      } catch {
        parserState.pendingSteerUuids.delete(steerPayload.uuid)
        return false
      }
    }

    if (options.initialPrompt.length > 0) {
      try {
        await sendTurn(options.initialPrompt)
      } catch (error) {
        const exitInfo = await Promise.race([managed.exited, Promise.resolve<undefined>(undefined)])
        if (exitInfo?.spawnError === undefined) {
          session.emit({
            type: 'error',
            text: `Failed to send initial prompt to claude: ${formatErrorMessage(error)}`,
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
      supportsLiveSteer: true,
      sendTurn,
      steer,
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

export function createClaudeDriver(options?: ClaudeDriverOptions): ClaudeDriver {
  return new ClaudeDriver(options)
}
