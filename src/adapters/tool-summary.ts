import { isRecord } from '@/adapters/driver'
import { summarizeErrorMessage } from '@/adapters/error-summary'

export const MAX_STORED_TOOL_OUTPUT_CHARS = 4_096
export const MAX_STORED_TOOL_ARG_STRING_CHARS = 240
export const MAX_TOOL_TARGET_CHARS = 96
export const COMPACT_TOOL_PREVIEW_LINES = 3
export const VERBOSE_TOOL_PREVIEW_LINES = 20

export interface ToolOutputSummary {
  readonly summary: string
  readonly statsLabel: string
  readonly lineCount: number
  readonly byteLength: number
  readonly isJsonBlob: boolean
  readonly boundedOutput?: string
}

export interface NormalizedToolCallPayload {
  readonly text: string
  readonly toolCallId?: string
  readonly toolName?: string
  readonly toolArgs?: unknown
  readonly toolSummary?: string
}

export interface NormalizedToolResultPayload {
  readonly text: string
  readonly toolCallId?: string
  readonly toolName?: string
  readonly toolSummary: string
  readonly toolOutput?: string
  readonly toolOutputIsJson: boolean
  readonly isError: boolean
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function truncateInline(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return ''
  }
  if (text.length <= maxChars) {
    return text
  }
  if (maxChars === 1) {
    return '…'
  }
  return `${text.slice(0, maxChars - 1).trimEnd()}…`
}

function readFirstString(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'string') {
      const cleaned = collapseWhitespace(val)
      if (cleaned.length > 0) {
        return cleaned
      }
    }
  }
  return undefined
}

function readFirstNumber(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val
    }
  }
  return undefined
}

function normalizeToolCategoryName(toolName: string | undefined): string {
  if (toolName === undefined) {
    return ''
  }
  return toolName
    .trim()
    .replace(/^(?:mcp__sprawl__|sprawl[/_:]|default_api:)/i, '')
    .toLowerCase()
}

export function formatByteSize(bytes: number): string {
  const safeBytes = Math.max(0, Math.floor(bytes))
  if (safeBytes < 1_024) {
    return `${String(safeBytes)} B`
  }
  if (safeBytes < 1_024 * 1_024) {
    return `${(safeBytes / 1_024).toFixed(1)} KB`
  }
  return `${(safeBytes / (1_024 * 1_024)).toFixed(1)} MB`
}

function summarizeFileChangeArray(items: readonly unknown[]): string | undefined {
  const paths: string[] = []
  for (const item of items) {
    if (typeof item === 'string') {
      const cleaned = item.trim()
      if (cleaned.length > 0 && cleaned !== '{…}') {
        paths.push(cleaned)
      }
    } else if (isRecord(item)) {
      const p = readFirstString(item, ['path', 'file_path', 'filePath', 'file', 'target'])
      if (p !== undefined) {
        paths.push(p)
      }
    }
  }
  if (paths.length === 0) {
    return undefined
  }
  if (paths.length === 1) {
    return truncateInline(paths[0] ?? '', MAX_TOOL_TARGET_CHARS)
  }
  const first = paths[0] ?? ''
  const rest = paths.length - 1
  return truncateInline(`${first} (+${String(rest)} more)`, MAX_TOOL_TARGET_CHARS)
}

function formatLineRangeSuffix(record: Readonly<Record<string, unknown>>): string {
  const start = readFirstNumber(record, ['StartLine', 'start_line', 'startLine', 'offset'])
  const end = readFirstNumber(record, ['EndLine', 'end_line', 'endLine'])
  const limit = readFirstNumber(record, ['limit', 'Limit'])
  if (start !== undefined && end !== undefined) {
    return `:L${String(start)}-L${String(end)}`
  }
  if (start !== undefined && limit !== undefined) {
    return `:L${String(start)}+${String(limit)}`
  }
  if (start !== undefined) {
    return `:L${String(start)}`
  }
  return ''
}

function summarizeGenericRecord(record: Readonly<Record<string, unknown>>): string | undefined {
  const direct = readFirstString(record, [
    'Path',
    'path',
    'file_path',
    'filePath',
    'AbsolutePath',
    'TargetFile',
    'DirectoryPath',
    'SearchPath',
    'CommandLine',
    'command',
    'cmd',
    'pattern',
    'Pattern',
    'query',
    'Query',
    'url',
    'Url',
    'summary',
    'channel',
    'channel_name',
    'subject',
    'title',
    'name',
    'agent_id',
    'agentId',
    'id',
    'message',
  ])
  if (direct !== undefined) {
    return truncateInline(direct, MAX_TOOL_TARGET_CHARS)
  }

  const pairs: string[] = []
  for (const [key, val] of Object.entries(record)) {
    if (pairs.length >= 2) {
      break
    }
    if (typeof val === 'string') {
      const cleaned = collapseWhitespace(val)
      if (cleaned.length > 0) {
        pairs.push(`${key}=${truncateInline(cleaned, 36)}`)
      }
    } else if (typeof val === 'number' || typeof val === 'boolean') {
      pairs.push(`${key}=${String(val)}`)
    }
  }
  if (pairs.length === 0) {
    return undefined
  }
  return truncateInline(pairs.join(' '), MAX_TOOL_TARGET_CHARS)
}

/**
 * Extracts a concise human-readable target from `toolArgs` across `agy`, `pi`,
 * `claude`, `codex`, `opencode`, `shell`, and `sprawl` MCP tools.
 */
export function summarizeToolCallTarget(
  toolName: string | undefined,
  toolArgs: unknown,
): string | undefined {
  if (toolArgs === undefined || toolArgs === null) {
    return undefined
  }
  if (typeof toolArgs === 'string') {
    const cleaned = collapseWhitespace(toolArgs)
    return cleaned.length > 0 ? truncateInline(cleaned, MAX_TOOL_TARGET_CHARS) : undefined
  }
  if (Array.isArray(toolArgs)) {
    return summarizeFileChangeArray(toolArgs)
  }
  if (!isRecord(toolArgs)) {
    return undefined
  }

  const normalized = normalizeToolCategoryName(toolName)

  // File read / edit / write / listing tools
  if (
    normalized === 'read_file' ||
    normalized === 'read' ||
    normalized === 'view_file' ||
    normalized === 'edit_file' ||
    normalized === 'edit' ||
    normalized === 'multi_edit' ||
    normalized === 'multiedit' ||
    normalized === 'write_file' ||
    normalized === 'write' ||
    normalized === 'create_file' ||
    normalized === 'delete_file' ||
    normalized === 'list_dir' ||
    normalized === 'ls' ||
    normalized === 'glob' ||
    normalized === 'find_by_name' ||
    normalized === 'file_change'
  ) {
    if (Array.isArray(toolArgs['changes'])) {
      const changed = summarizeFileChangeArray(toolArgs['changes'])
      if (changed !== undefined) {
        return changed
      }
    }
    const filePath = readFirstString(toolArgs, [
      'Path',
      'path',
      'file_path',
      'filePath',
      'AbsolutePath',
      'TargetFile',
      'DirectoryPath',
      'SearchPath',
      'filename',
      'file',
      'pattern',
      'Pattern',
      'target',
      'uri',
    ])
    if (filePath !== undefined) {
      const suffix =
        normalized === 'read_file' || normalized === 'read' || normalized === 'view_file'
          ? formatLineRangeSuffix(toolArgs)
          : ''
      return truncateInline(`${filePath}${suffix}`, MAX_TOOL_TARGET_CHARS)
    }
  }

  // Shell / command execution tools
  if (
    normalized === 'run_command' ||
    normalized === 'bash' ||
    normalized === 'shell' ||
    normalized === 'command_execution' ||
    normalized === 'execute' ||
    normalized === 'exec' ||
    normalized === 'terminal'
  ) {
    const cmd = readFirstString(toolArgs, ['CommandLine', 'command', 'cmd', 'script'])
    if (cmd !== undefined) {
      return truncateInline(cmd, MAX_TOOL_TARGET_CHARS)
    }
    if (Array.isArray(toolArgs['command'])) {
      const joined = toolArgs['command']
        .filter((part): part is string => typeof part === 'string')
        .join(' ')
      const cleaned = collapseWhitespace(joined)
      if (cleaned.length > 0) {
        return truncateInline(cleaned, MAX_TOOL_TARGET_CHARS)
      }
    }
  }

  // Search / grep / web tools
  if (
    normalized === 'grep' ||
    normalized === 'grep_search' ||
    normalized === 'search' ||
    normalized === 'ripgrep' ||
    normalized === 'rg' ||
    normalized === 'find' ||
    normalized === 'web_search' ||
    normalized === 'search_web' ||
    normalized === 'webfetch' ||
    normalized === 'web_fetch' ||
    normalized === 'fetch' ||
    normalized === 'read_url'
  ) {
    const query = readFirstString(toolArgs, [
      'pattern',
      'Pattern',
      'query',
      'Query',
      'regex',
      'url',
      'Url',
      'URL',
    ])
    const scope = readFirstString(toolArgs, ['path', 'Path', 'SearchPath', 'directory', 'glob'])
    if (query !== undefined && scope !== undefined) {
      return truncateInline(`"${query}" in ${scope}`, MAX_TOOL_TARGET_CHARS)
    }
    if (query !== undefined) {
      return truncateInline(query, MAX_TOOL_TARGET_CHARS)
    }
  }

  // Sprawl MCP coordination tools
  if (normalized === 'post_message') {
    const channel = readFirstString(toolArgs, ['channel', 'channel_name', 'channelName'])
    const subject = readFirstString(toolArgs, ['subject', 'title', 'body', 'message'])
    if (channel !== undefined && subject !== undefined) {
      return truncateInline(`${channel}: ${subject}`, MAX_TOOL_TARGET_CHARS)
    }
    if (channel !== undefined) {
      return truncateInline(channel, MAX_TOOL_TARGET_CHARS)
    }
  }

  if (normalized === 'read_messages') {
    const channel = readFirstString(toolArgs, ['channel', 'channel_name', 'channelName'])
    if (channel !== undefined) {
      return truncateInline(channel, MAX_TOOL_TARGET_CHARS)
    }
  }

  if (normalized === 'spawn_children') {
    const children = Array.isArray(toolArgs['children']) ? toolArgs['children'] : undefined
    if (children !== undefined && children.length > 0) {
      const labels: string[] = []
      for (const child of children) {
        if (isRecord(child)) {
          const label = readFirstString(child, ['angle', 'hypothesis'])
          if (label !== undefined) {
            labels.push(truncateInline(label, 28))
          }
        }
      }
      const countLabel = `${String(children.length)} ${children.length === 1 ? 'child' : 'children'}`
      if (labels.length > 0) {
        return truncateInline(
          `${countLabel}: ${labels.slice(0, 3).join(', ')}`,
          MAX_TOOL_TARGET_CHARS,
        )
      }
      return countLabel
    }
  }

  if (normalized === 'propose_solution') {
    const source = readFirstString(toolArgs, ['source_agent_id', 'sourceAgentId'])
    const summary = readFirstString(toolArgs, ['summary', 'title'])
    if (source !== undefined && summary !== undefined) {
      return truncateInline(`from ${source} — ${summary}`, MAX_TOOL_TARGET_CHARS)
    }
    if (source !== undefined) {
      return truncateInline(`from ${source}`, MAX_TOOL_TARGET_CHARS)
    }
    if (summary !== undefined) {
      return truncateInline(summary, MAX_TOOL_TARGET_CHARS)
    }
  }

  if (normalized === 'prune_branch') {
    const target = readFirstString(toolArgs, ['child_agent_id', 'agent_id', 'agentId', 'target'])
    const reason = readFirstString(toolArgs, ['reason'])
    if (target !== undefined && reason !== undefined) {
      return truncateInline(`${target} — ${reason}`, MAX_TOOL_TARGET_CHARS)
    }
    if (target !== undefined) {
      return truncateInline(target, MAX_TOOL_TARGET_CHARS)
    }
  }

  if (normalized === 'complete_branch') {
    const target = readFirstString(toolArgs, ['child_agent_id', 'agent_id', 'agentId', 'target'])
    const summary = readFirstString(toolArgs, ['summary'])
    if (target !== undefined && summary !== undefined) {
      return truncateInline(`${target} — ${summary}`, MAX_TOOL_TARGET_CHARS)
    }
    if (target !== undefined) {
      return truncateInline(target, MAX_TOOL_TARGET_CHARS)
    }
    if (summary !== undefined) {
      return truncateInline(summary, MAX_TOOL_TARGET_CHARS)
    }
  }

  if (normalized === 'inspect_branch') {
    const target = readFirstString(toolArgs, ['agent_id', 'agentId', 'child_agent_id', 'target'])
    const paths = Array.isArray(toolArgs['paths'])
      ? summarizeFileChangeArray(toolArgs['paths'])
      : undefined
    if (target !== undefined && paths !== undefined) {
      return truncateInline(`${target} (${paths})`, MAX_TOOL_TARGET_CHARS)
    }
    if (target !== undefined) {
      return truncateInline(target, MAX_TOOL_TARGET_CHARS)
    }
  }

  if (normalized === 'cherry_pick_branch') {
    const source = readFirstString(toolArgs, ['source_agent_id', 'sourceAgentId', 'agent_id'])
    const paths = Array.isArray(toolArgs['paths'])
      ? summarizeFileChangeArray(toolArgs['paths'])
      : undefined
    const dryRun = toolArgs['dry_run'] === true
    if (source !== undefined) {
      const suffix = paths !== undefined ? ` (${paths})` : ''
      const drySuffix = dryRun ? ' [dry-run]' : ''
      return truncateInline(`${source}${suffix}${drySuffix}`, MAX_TOOL_TARGET_CHARS)
    }
  }

  return summarizeGenericRecord(toolArgs)
}

function formatToolCallText(
  toolName: string | undefined,
  target: string | undefined,
  fallbackText?: string,
): string {
  const name = toolName?.trim()
  if (name !== undefined && name.length > 0) {
    return target !== undefined && target.length > 0 ? `${name} ${target}` : name
  }
  if (target !== undefined && target.length > 0) {
    return target
  }
  if (fallbackText !== undefined && fallbackText.trim().length > 0) {
    return truncateInline(collapseWhitespace(fallbackText), MAX_TOOL_TARGET_CHARS)
  }
  return 'tool_call'
}

export function formatToolCallSummary(
  toolName: string | undefined,
  toolArgs: unknown,
  fallbackText?: string,
): string {
  const name = toolName?.trim()
  const target = summarizeToolCallTarget(name, toolArgs)
  return formatToolCallText(name, target, fallbackText)
}

/**
 * Bounds large nested strings in `toolArgs` (such as full file contents passed to
 * `write_file`/`edit_file`) so live stream state never retains multi-KB payloads.
 */
export function sanitizeToolArgsForStream(toolArgs: unknown, depth = 0): unknown {
  if (toolArgs === undefined || toolArgs === null) {
    return toolArgs
  }
  if (typeof toolArgs === 'string') {
    if (toolArgs.length <= MAX_STORED_TOOL_ARG_STRING_CHARS) {
      return toolArgs
    }
    return `${toolArgs.slice(0, MAX_STORED_TOOL_ARG_STRING_CHARS - 1)}…`
  }
  if (typeof toolArgs === 'number' || typeof toolArgs === 'boolean') {
    return toolArgs
  }
  if (depth >= 2) {
    return Array.isArray(toolArgs) ? `[${String(toolArgs.length)} items]` : '{…}'
  }
  if (Array.isArray(toolArgs)) {
    const capped = toolArgs.slice(0, 8).map((item) => sanitizeToolArgsForStream(item, depth + 1))
    return capped
  }
  if (isRecord(toolArgs)) {
    const result: Record<string, unknown> = {}
    let count = 0
    for (const [key, value] of Object.entries(toolArgs)) {
      if (count >= 10) {
        break
      }
      result[key] = sanitizeToolArgsForStream(value, depth + 1)
      count += 1
    }
    return result
  }
  return undefined
}

function stripControlSequencesForPreview(text: string): string {
  // Remove CSI/OSC ANSI escape sequences and normalize CRLF so tool previews stay clean.
  let out = ''
  for (let i = 0; i < text.length;) {
    const code = text.charCodeAt(i)
    if (code === 0x1b) {
      const next = text.charCodeAt(i + 1)
      if (next === 0x5b) {
        let j = i + 2
        while (j < text.length) {
          const c = text.charCodeAt(j)
          j += 1
          if (c >= 0x40 && c <= 0x7e) {
            break
          }
        }
        i = j
        continue
      }
      if (next === 0x5d) {
        let j = i + 2
        while (j < text.length) {
          const c = text.charCodeAt(j)
          if (c === 0x07) {
            j += 1
            break
          }
          if (c === 0x1b && text.charCodeAt(j + 1) === 0x5c) {
            j += 2
            break
          }
          j += 1
        }
        i = j
        continue
      }
    }
    if (code === 0x0d) {
      if (text.charCodeAt(i + 1) === 0x0a) {
        i += 2
      } else {
        i += 1
      }
      out += '\n'
      continue
    }
    out += text[i] ?? ''
    i += 1
  }
  return out
}

function looksLikeJsonBlob(trimmed: string): boolean {
  if (trimmed.length < 2) {
    return false
  }
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  if ((first === '{' && last === '}') || (first === '[' && last === ']')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return typeof parsed === 'object' && parsed !== null
    } catch {
      return false
    }
  }
  return false
}

export function summarizeToolOutput(
  toolOutput: string | undefined,
  isError = false,
): ToolOutputSummary {
  if (toolOutput === undefined || toolOutput.length === 0) {
    const statsLabel = isError ? 'error' : 'empty'
    return {
      summary: isError ? 'Tool failed with no output' : statsLabel,
      statsLabel,
      lineCount: 0,
      byteLength: 0,
      isJsonBlob: false,
    }
  }

  const byteLength = Buffer.byteLength(toolOutput, 'utf8')
  const normalized = stripControlSequencesForPreview(toolOutput)
  const rawLines = normalized.split('\n')
  // Drop a single trailing empty line caused by a final '\n'
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop()
  }
  const lineCount = rawLines.length
  const sizeLabel = formatByteSize(byteLength)
  const linesLabel = `${String(lineCount)} ${lineCount === 1 ? 'line' : 'lines'}`
  const statsLabel = `${linesLabel} · ${sizeLabel}`

  if (isError) {
    const sanitized = summarizeErrorMessage(normalized, { maxChars: 240 })
    const boundedOutput =
      normalized.length <= MAX_STORED_TOOL_OUTPUT_CHARS
        ? normalized
        : `${normalized.slice(0, MAX_STORED_TOOL_OUTPUT_CHARS)}…`
    return {
      summary: sanitized,
      statsLabel: `ERROR · ${statsLabel}`,
      lineCount,
      byteLength,
      isJsonBlob: false,
      boundedOutput,
    }
  }

  const trimmed = normalized.trim()
  const isJsonBlob = looksLikeJsonBlob(trimmed)
  const boundedOutput =
    normalized.length <= MAX_STORED_TOOL_OUTPUT_CHARS
      ? normalized
      : `${normalized.slice(0, MAX_STORED_TOOL_OUTPUT_CHARS)}\n… (${statsLabel} total)`

  return {
    summary: statsLabel,
    statsLabel,
    lineCount,
    byteLength,
    isJsonBlob,
    boundedOutput,
  }
}

export function normalizeToolCallStreamPayload(params: {
  readonly toolCallId?: string
  readonly toolName?: string
  readonly toolArgs?: unknown
  readonly toolSummary?: string
  readonly fallbackText?: string
  readonly preferFallbackText?: boolean
}): NormalizedToolCallPayload {
  // Extract human-readable target/text from raw toolArgs before bounding depth/strings for storage.
  const toolSummary =
    params.toolSummary ?? summarizeToolCallTarget(params.toolName, params.toolArgs)
  const text =
    params.preferFallbackText === true &&
    params.fallbackText !== undefined &&
    params.fallbackText.length > 0
      ? params.fallbackText
      : formatToolCallText(params.toolName, toolSummary, params.fallbackText)
  const sanitizedArgs = sanitizeToolArgsForStream(params.toolArgs)
  return {
    text,
    ...(params.toolCallId !== undefined ? { toolCallId: params.toolCallId } : {}),
    ...(params.toolName !== undefined ? { toolName: params.toolName } : {}),
    ...(sanitizedArgs !== undefined ? { toolArgs: sanitizedArgs } : {}),
    ...(toolSummary !== undefined ? { toolSummary } : {}),
  }
}

export function normalizeToolResultStreamPayload(params: {
  readonly toolCallId?: string
  readonly toolName?: string
  readonly toolOutput?: string
  readonly text?: string
  readonly toolSummary?: string
  readonly toolOutputIsJson?: boolean
  readonly isError?: boolean
}): NormalizedToolResultPayload {
  const isError = params.isError === true
  if (params.toolSummary !== undefined && params.toolOutputIsJson !== undefined) {
    return {
      text: params.text !== undefined && params.text.length > 0 ? params.text : params.toolSummary,
      ...(params.toolCallId !== undefined ? { toolCallId: params.toolCallId } : {}),
      ...(params.toolName !== undefined ? { toolName: params.toolName } : {}),
      toolSummary: params.toolSummary,
      ...(params.toolOutput !== undefined ? { toolOutput: params.toolOutput } : {}),
      toolOutputIsJson: params.toolOutputIsJson,
      isError,
    }
  }

  const explicitToolOutput = params.toolOutput
  const explicitText =
    params.text !== undefined && params.text !== params.toolSummary ? params.text : undefined
  const rawOutput = explicitToolOutput ?? explicitText
  const summarized = summarizeToolOutput(rawOutput, isError)
  const displayText =
    explicitToolOutput === undefined &&
    explicitText !== undefined &&
    explicitText.length > 0 &&
    !isError &&
    explicitText.length <= 240
      ? explicitText
      : summarized.summary
  return {
    text: displayText,
    ...(params.toolCallId !== undefined ? { toolCallId: params.toolCallId } : {}),
    ...(params.toolName !== undefined ? { toolName: params.toolName } : {}),
    toolSummary: params.toolSummary ?? summarized.statsLabel,
    ...(summarized.boundedOutput !== undefined ? { toolOutput: summarized.boundedOutput } : {}),
    toolOutputIsJson: params.toolOutputIsJson ?? summarized.isJsonBlob,
    isError,
  }
}

export function extractToolOutputLines(
  toolOutput: string | undefined,
  maxLines: number,
  options?: { readonly allowJsonBlob?: boolean; readonly maxLineChars?: number },
): { readonly lines: readonly string[]; readonly truncatedCount: number } {
  if (toolOutput === undefined || toolOutput.trim().length === 0) {
    return { lines: [], truncatedCount: 0 }
  }
  const normalized = stripControlSequencesForPreview(toolOutput)
  const trimmed = normalized.trim()
  if (options?.allowJsonBlob !== true && looksLikeJsonBlob(trimmed)) {
    return { lines: [], truncatedCount: 0 }
  }

  const maxChars = options?.maxLineChars ?? 180
  const rawLines = normalized.split('\n')
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop()
  }
  const nonEmpty = rawLines.map((line) => line.trimEnd()).filter((line) => line.trim().length > 0)
  const visible = nonEmpty.slice(0, maxLines).map((line) => truncateInline(line, maxChars))
  const truncatedCount = Math.max(0, nonEmpty.length - visible.length)
  return { lines: visible, truncatedCount }
}
