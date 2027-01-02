import path from 'node:path'
import {
  buildAgentEnv,
  isRecord,
  readFiniteNumber,
  type AgentStartOptions,
  type AgentTurnEvent,
  type HarnessProfile,
} from '@/adapters/driver'
import { getProfileThinkingLevel } from '@/config/schema'

/**
 * Pure Agent Client Protocol (ACP) v1 JSON-RPC 2.0 protocol helpers.
 *
 * Verified against primary specification:
 * `agentclientprotocol/agent-client-protocol` `schema-v1.39.1`
 * (`schema/v1/meta.json`, `schema/v1/schema.json`, `docs/protocol/v1/*.mdx`).
 */
export const ACP_PROTOCOL_VERSION = 1
export const ACP_CLIENT_NAME = 'sprawl'
export const ACP_CLIENT_TITLE = 'sprawl'
export const ACP_DEFAULT_CLIENT_VERSION = '1.0.0'
export const ACP_DEFAULT_RPC_TIMEOUT_MS = 30_000
export const ACP_METHOD_NOT_FOUND_CODE = -32601
export const ACP_REQUEST_CANCELLED_CODE = -32800

const SANDBOX_ALLOWED_TOOL_KINDS = new Set(['read', 'edit', 'search', 'think'])

export interface AcpAgentCapabilities {
  readonly loadSession: boolean
  readonly mcpHttp: boolean
  readonly mcpSse: boolean
  readonly sessionResume: boolean
  readonly sessionSystemPrompt: boolean
  readonly sessionClose: boolean
}

export interface AcpMcpServerConfig {
  readonly type: 'http'
  readonly name: string
  readonly url: string
  readonly headers: readonly { readonly name: string; readonly value: string }[]
}

export interface AcpPermissionOption {
  readonly optionId: string
  readonly name: string
  readonly kind: string
}

export interface AcpPermissionRequestParams {
  readonly sessionId?: string
  readonly toolCall?: {
    readonly toolCallId?: string
    readonly title?: string | null
    readonly name?: string | null
    readonly kind?: string | null
  }
  readonly options: readonly AcpPermissionOption[]
}

export type AcpPermissionOutcome =
  | { readonly outcome: 'cancelled' }
  | { readonly outcome: 'selected'; readonly optionId: string }

export interface AcpJsonRpcError {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

export interface AcpTrackedToolCall {
  name: string
  emittedCall: boolean
  emittedResult: boolean
}

export interface AcpSessionState {
  sessionId: string | undefined
  sessionEventEmitted: boolean
  replayingHistory: boolean
  turnTextParts: string[]
  activeToolCalls: Map<string, AcpTrackedToolCall>
  cumulativeCostUsd: number
  interruptInFlight: boolean
  suppressCancelledTurn: boolean
}

export function createInitialAcpSessionState(initialSessionId?: string): AcpSessionState {
  return {
    sessionId:
      initialSessionId !== undefined && initialSessionId.length > 0 ? initialSessionId : undefined,
    sessionEventEmitted: false,
    replayingHistory: false,
    turnTextParts: [],
    activeToolCalls: new Map<string, AcpTrackedToolCall>(),
    cumulativeCostUsd: 0,
    interruptInFlight: false,
    suppressCancelledTurn: false,
  }
}

export function buildAcpEnv(
  options: AgentStartOptions,
  profile: HarnessProfile,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env = buildAgentEnv(options, baseEnv)
  env['SPRAWL_WORKSPACE_PATH'] = options.workspacePath
  env['SPRAWL_SANDBOX'] = options.sandbox ? '1' : '0'
  if (profile.model !== undefined && profile.model.length > 0) {
    env['SPRAWL_MODEL'] = profile.model
  }
  const effort = getProfileThinkingLevel(profile)
  if (effort !== undefined) {
    env['SPRAWL_EFFORT'] = effort
  }
  return env
}

export function buildAcpInitializeParams(
  clientVersion = ACP_DEFAULT_CLIENT_VERSION,
): Record<string, unknown> {
  return {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientCapabilities: {
      fs: {
        readTextFile: false,
        writeTextFile: false,
      },
      terminal: false,
    },
    clientInfo: {
      name: ACP_CLIENT_NAME,
      title: ACP_CLIENT_TITLE,
      version: clientVersion,
    },
  }
}

export function parseAcpAgentCapabilities(result: unknown): AcpAgentCapabilities {
  const root = isRecord(result) ? result : {}
  const caps = isRecord(root['agentCapabilities']) ? root['agentCapabilities'] : {}
  const mcpCaps = isRecord(caps['mcpCapabilities']) ? caps['mcpCapabilities'] : {}
  const sessionCaps = isRecord(caps['sessionCapabilities']) ? caps['sessionCapabilities'] : {}

  return {
    loadSession: caps['loadSession'] === true,
    mcpHttp: mcpCaps['http'] === true,
    mcpSse: mcpCaps['sse'] === true,
    sessionResume: isRecord(sessionCaps['resume']),
    sessionSystemPrompt: isRecord(sessionCaps['systemPrompt']),
    sessionClose: isRecord(sessionCaps['close']),
  }
}

/**
 * Builds ACP `mcpServers` entries for `session/new` / `session/load`.
 *
 * `LocalMcpServer` exposes a stateless Streamable HTTP (`POST`-only) MCP endpoint
 * and rejects `GET` (SSE) requests with HTTP 405. Only emit `{ type: 'http', ... }`
 * when the agent advertises `mcpCapabilities.http: true`; otherwise return `[]` so
 * SSE-only or non-HTTP agents fall back cleanly to `sprawl-ctl` on `PATH`.
 */
export function buildAcpMcpServers(
  mcpEndpointUrl: string,
  capabilities: Pick<AcpAgentCapabilities, 'mcpHttp'>,
): AcpMcpServerConfig[] {
  const trimmed = mcpEndpointUrl.trim()
  if (trimmed.length === 0 || !capabilities.mcpHttp) {
    return []
  }
  return [
    {
      type: 'http',
      name: 'sprawl',
      url: trimmed,
      headers: [],
    },
  ]
}

export function buildAcpSessionSetupParams(
  options: Pick<AgentStartOptions, 'workspacePath' | 'mcpEndpointUrl' | 'systemPrompt'>,
  capabilities: Pick<AcpAgentCapabilities, 'mcpHttp' | 'mcpSse' | 'sessionSystemPrompt'>,
  sessionId?: string,
): Record<string, unknown> {
  const params: Record<string, unknown> = {
    ...(sessionId !== undefined && sessionId.length > 0 ? { sessionId } : {}),
    cwd: path.resolve(options.workspacePath),
    mcpServers: buildAcpMcpServers(options.mcpEndpointUrl, capabilities),
  }

  const trimmedSystemPrompt = options.systemPrompt.trim()
  if (capabilities.sessionSystemPrompt && trimmedSystemPrompt.length > 0) {
    params['systemPrompt'] = {
      mode: 'append',
      content: [{ type: 'text', text: trimmedSystemPrompt }],
    }
  }

  return params
}

export function formatAcpFirstTurnPrompt(systemPrompt: string, userMessage: string): string {
  const trimmedSystem = systemPrompt.trim()
  if (trimmedSystem.length === 0) {
    return userMessage
  }
  return `${trimmedSystem}\n\n---\n\n${userMessage}`
}

function isSprawlMcpToolCall(toolCall: AcpPermissionRequestParams['toolCall']): boolean {
  const candidates = [toolCall?.name, toolCall?.title]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') {
      continue
    }
    const lower = candidate.trim().toLowerCase()
    if (
      lower.startsWith('sprawl') ||
      lower.startsWith('mcp__sprawl') ||
      lower.startsWith('mcp:sprawl')
    ) {
      return true
    }
  }
  return false
}

export function selectAcpPermissionOutcome(
  params: AcpPermissionRequestParams,
  sandbox: boolean,
  cancelled: boolean,
): AcpPermissionOutcome {
  if (cancelled) {
    return { outcome: 'cancelled' }
  }

  const findByKind = (kinds: readonly string[]): AcpPermissionOption | undefined => {
    for (const kind of kinds) {
      const match = params.options.find((opt) => opt.kind === kind)
      if (match !== undefined) {
        return match
      }
    }
    return undefined
  }

  const allow = !sandbox
    ? true
    : isSprawlMcpToolCall(params.toolCall) ||
      (typeof params.toolCall?.kind === 'string' &&
        SANDBOX_ALLOWED_TOOL_KINDS.has(params.toolCall.kind))

  if (allow) {
    const preferred = sandbox
      ? findByKind(['allow_once', 'allow_always'])
      : findByKind(['allow_always', 'allow_once'])
    if (preferred !== undefined) {
      return { outcome: 'selected', optionId: preferred.optionId }
    }
    return { outcome: 'cancelled' }
  }

  const rejected = findByKind(['reject_once', 'reject_always'])
  if (rejected !== undefined) {
    return { outcome: 'selected', optionId: rejected.optionId }
  }
  return { outcome: 'cancelled' }
}

export function parseAcpPermissionRequestParams(rawParams: unknown): AcpPermissionRequestParams {
  if (!isRecord(rawParams)) {
    return { options: [] }
  }
  const rawOptions = Array.isArray(rawParams['options']) ? rawParams['options'] : []
  const options: AcpPermissionOption[] = []
  for (const item of rawOptions) {
    if (
      isRecord(item) &&
      typeof item['optionId'] === 'string' &&
      typeof item['name'] === 'string' &&
      typeof item['kind'] === 'string'
    ) {
      options.push({
        optionId: item['optionId'],
        name: item['name'],
        kind: item['kind'],
      })
    }
  }

  const rawToolCall = isRecord(rawParams['toolCall']) ? rawParams['toolCall'] : undefined
  return {
    ...(typeof rawParams['sessionId'] === 'string' ? { sessionId: rawParams['sessionId'] } : {}),
    ...(rawToolCall !== undefined
      ? {
          toolCall: {
            ...(typeof rawToolCall['toolCallId'] === 'string'
              ? { toolCallId: rawToolCall['toolCallId'] }
              : {}),
            ...(typeof rawToolCall['title'] === 'string' ? { title: rawToolCall['title'] } : {}),
            ...(typeof rawToolCall['name'] === 'string' ? { name: rawToolCall['name'] } : {}),
            ...(typeof rawToolCall['kind'] === 'string' ? { kind: rawToolCall['kind'] } : {}),
          },
        }
      : {}),
    options,
  }
}

export function extractAcpContentText(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      const text = extractAcpContentText(block)
      if (text.length > 0) {
        parts.push(text)
      }
    }
    return parts.join('')
  }
  if (!isRecord(content)) {
    return ''
  }

  const type = content['type']
  if (type === 'text' && typeof content['text'] === 'string') {
    return content['text']
  }
  if (type === 'resource' && isRecord(content['resource'])) {
    const resText = content['resource']['text']
    if (typeof resText === 'string') {
      return resText
    }
  }
  if (type === 'resource_link' && typeof content['uri'] === 'string') {
    const name = typeof content['name'] === 'string' ? content['name'] : content['uri']
    return `[resource: ${name}]`
  }
  return ''
}

export function extractAcpToolOutput(content: unknown, rawOutput: unknown): string | undefined {
  const parts: string[] = []
  if (Array.isArray(content)) {
    for (const entry of content) {
      if (!isRecord(entry)) {
        continue
      }
      const type = entry['type']
      if (type === 'content') {
        const text = extractAcpContentText(entry['content'])
        if (text.length > 0) {
          parts.push(text)
        }
      } else if (type === 'diff' && typeof entry['path'] === 'string') {
        parts.push(`diff ${entry['path']}`)
      } else if (type === 'terminal' && typeof entry['terminalId'] === 'string') {
        parts.push(`[terminal:${entry['terminalId']}]`)
      }
    }
  }
  if (parts.length > 0) {
    return parts.join('\n')
  }
  if (typeof rawOutput === 'string') {
    return rawOutput
  }
  if (rawOutput !== undefined && rawOutput !== null) {
    return JSON.stringify(rawOutput)
  }
  return undefined
}

function resolveToolCallName(
  update: Record<string, unknown>,
  tracked: AcpTrackedToolCall | undefined,
): string {
  const name = typeof update['name'] === 'string' && update['name'].length > 0 ? update['name'] : ''
  if (name.length > 0) {
    return name
  }
  const title =
    typeof update['title'] === 'string' && update['title'].length > 0 ? update['title'] : ''
  if (title.length > 0) {
    return title
  }
  if (tracked !== undefined && tracked.name.length > 0) {
    return tracked.name
  }
  const kind = typeof update['kind'] === 'string' && update['kind'].length > 0 ? update['kind'] : ''
  return kind.length > 0 ? kind : 'tool'
}

export function emitAcpUsageFromObject(
  usage: Record<string, unknown>,
  raw: unknown,
  emit: (event: AgentTurnEvent) => void,
): boolean {
  const tokensIn =
    readFiniteNumber(usage['inputTokens']) ??
    readFiniteNumber(usage['input_tokens']) ??
    readFiniteNumber(usage['totalTokens'])
  const tokensOut =
    readFiniteNumber(usage['outputTokens']) ?? readFiniteNumber(usage['output_tokens'])
  if (tokensIn !== undefined || tokensOut !== undefined) {
    emit({
      type: 'usage',
      ...(tokensIn !== undefined ? { tokensIn } : {}),
      ...(tokensOut !== undefined ? { tokensOut } : {}),
      raw,
    })
    return true
  }
  return false
}

export function handleAcpSessionUpdate(
  record: Record<string, unknown>,
  params: Record<string, unknown>,
  state: AcpSessionState,
  emit: (event: AgentTurnEvent) => void,
): void {
  if (state.replayingHistory) {
    return
  }

  const update = params['update']
  if (!isRecord(update) || typeof update['sessionUpdate'] !== 'string') {
    return
  }

  const kind = update['sessionUpdate']

  if (kind === 'agent_message_chunk') {
    const text = extractAcpContentText(update['content'])
    if (text.length > 0) {
      state.turnTextParts.push(text)
      emit({
        type: 'text',
        text,
        raw: record,
      })
    }
    return
  }

  if (kind === 'tool_call' || kind === 'tool_call_update') {
    const toolCallId =
      typeof update['toolCallId'] === 'string' && update['toolCallId'].length > 0
        ? update['toolCallId']
        : undefined
    const existing = toolCallId !== undefined ? state.activeToolCalls.get(toolCallId) : undefined
    const toolName = resolveToolCallName(update, existing)
    const tracked: AcpTrackedToolCall = existing ?? {
      name: toolName,
      emittedCall: false,
      emittedResult: false,
    }
    tracked.name = toolName
    if (toolCallId !== undefined) {
      state.activeToolCalls.set(toolCallId, tracked)
    }

    if (!tracked.emittedCall) {
      tracked.emittedCall = true
      emit({
        type: 'tool_call',
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        toolName,
        ...(update['rawInput'] !== undefined ? { toolArgs: update['rawInput'] } : {}),
        raw: record,
      })
    }

    const status = update['status']
    if ((status === 'completed' || status === 'failed') && !tracked.emittedResult) {
      tracked.emittedResult = true
      const toolOutput = extractAcpToolOutput(update['content'], update['rawOutput'])
      emit({
        type: 'tool_result',
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        toolName,
        ...(toolOutput !== undefined ? { toolOutput } : {}),
        isError: status === 'failed',
        raw: record,
      })
      if (toolCallId !== undefined) {
        state.activeToolCalls.delete(toolCallId)
      }
    }
    return
  }

  if (kind === 'usage_update') {
    const cost = isRecord(update['cost']) ? update['cost'] : undefined
    let costDelta: number | undefined
    if (cost !== undefined) {
      const amount = readFiniteNumber(cost['amount'])
      const currency = typeof cost['currency'] === 'string' ? cost['currency'].toUpperCase() : ''
      if (amount !== undefined && amount >= 0 && (currency === 'USD' || currency.length === 0)) {
        if (amount >= state.cumulativeCostUsd) {
          const delta = amount - state.cumulativeCostUsd
          state.cumulativeCostUsd = amount
          if (delta > 0) {
            costDelta = delta
          }
        } else {
          state.cumulativeCostUsd = amount
          if (amount > 0) {
            costDelta = amount
          }
        }
      }
    }

    const tokensIn = readFiniteNumber(update['inputTokens'])
    const tokensOut = readFiniteNumber(update['outputTokens'])
    if (tokensIn !== undefined || tokensOut !== undefined || costDelta !== undefined) {
      emit({
        type: 'usage',
        ...(tokensIn !== undefined ? { tokensIn } : {}),
        ...(tokensOut !== undefined ? { tokensOut } : {}),
        ...(costDelta !== undefined ? { costUsd: costDelta } : {}),
        raw: record,
      })
    }
    return
  }

  if (kind === 'notice' && update['severity'] === 'error') {
    const title = typeof update['title'] === 'string' ? update['title'] : 'ACP agent error'
    const description =
      typeof update['description'] === 'string' && update['description'].length > 0
        ? `: ${update['description']}`
        : ''
    emit({
      type: 'error',
      text: `${title}${description}`,
      raw: record,
    })
  }
}

export interface AcpConfigOptionMatch {
  readonly id: string
  readonly currentValue?: string
}

export function findAcpConfigOption(
  configOptions: unknown,
  category: 'model' | 'thought_level',
): AcpConfigOptionMatch | undefined {
  if (!Array.isArray(configOptions)) {
    return undefined
  }
  for (const item of configOptions) {
    if (!isRecord(item) || typeof item['id'] !== 'string') {
      continue
    }
    if (item['category'] === category || item['id'] === category) {
      const currentValue =
        typeof item['currentValue'] === 'string' && item['currentValue'].length > 0
          ? item['currentValue']
          : undefined
      return {
        id: item['id'],
        ...(currentValue !== undefined ? { currentValue } : {}),
      }
    }
  }
  return undefined
}

export function findAcpConfigOptionId(
  configOptions: unknown,
  category: 'model' | 'thought_level',
): string | undefined {
  return findAcpConfigOption(configOptions, category)?.id
}

export function parseAcpJsonRpcError(rawError: unknown): AcpJsonRpcError {
  if (isRecord(rawError)) {
    const code = readFiniteNumber(rawError['code']) ?? -32603
    const message =
      typeof rawError['message'] === 'string' && rawError['message'].length > 0
        ? rawError['message']
        : `ACP JSON-RPC error (${String(code)})`
    return {
      code,
      message,
      ...(rawError['data'] !== undefined ? { data: rawError['data'] } : {}),
    }
  }
  return { code: -32603, message: 'ACP JSON-RPC error' }
}
