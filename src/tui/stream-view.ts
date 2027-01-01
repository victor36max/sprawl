import {
  type Component,
  Markdown,
  stripTerminalSequences,
  truncateToWidth,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import { isRecord } from '@/adapters/driver'
import { summarizeErrorMessage } from '@/adapters/error-summary'
import {
  COMPACT_TOOL_PREVIEW_LINES,
  extractToolOutputLines,
  summarizeToolCallTarget,
  summarizeToolOutput,
  VERBOSE_TOOL_PREVIEW_LINES,
} from '@/adapters/tool-summary'
import {
  formatLiveElapsedSeconds,
  isLiveActiveRunState,
  renderStreamActivityFooterLine,
  resolveAgentLiveActivity,
} from './exposure-cadence'
import { findHitAt, findPlainTextSpan, type HitSpan, isLeftClick, mouseHandled } from './mouse-hit'
import { type ExposureTheme, padLinesToMinRows, type ZoneToken } from './theme'
import {
  type AgentNodeView,
  type ExposureState,
  isTerminalRunStatus,
  PROSE_MAX_MEASURE,
  type StreamEntryView,
  type StreamEventKind,
} from './types'

export type StreamRenderBlock =
  | {
      readonly kind: 'assistant_markdown'
      readonly id: string
      readonly agentId: string
      readonly timestamp: string
      readonly turnNumber?: number
      readonly markdown: string
    }
  | {
      readonly kind: 'legacy_output'
      readonly id: string
      readonly agentId: string
      readonly lines: readonly { readonly timestamp: string; readonly text: string }[]
    }
  | {
      readonly kind: 'tool_card'
      readonly id: string
      readonly agentId: string
      readonly timestamp: string
      readonly status: 'running' | 'done' | 'error'
      readonly toolCallId?: string
      readonly toolName: string
      readonly target?: string
      readonly toolArgs?: unknown
      readonly resultSummary?: string
      readonly toolOutput?: string
      readonly toolOutputIsJson?: boolean
      readonly errorText?: string
    }
  | {
      readonly kind: 'error_card'
      readonly id: string
      readonly agentId: string
      readonly timestamp: string
      readonly message: string
    }
  | {
      readonly kind: 'system_divider'
      readonly id: string
      readonly agentId: string
      readonly timestamp: string
      readonly label: string
    }

interface MutableAssistantMarkdownBlock {
  readonly kind: 'assistant_markdown'
  readonly id: string
  readonly agentId: string
  readonly timestamp: string
  readonly turnNumber?: number
  markdown: string
}

interface MutableLegacyOutputBlock {
  readonly kind: 'legacy_output'
  readonly id: string
  readonly agentId: string
  readonly lines: { readonly timestamp: string; readonly text: string }[]
}

interface MutableToolCardBlock {
  readonly kind: 'tool_card'
  readonly id: string
  readonly agentId: string
  readonly timestamp: string
  status: 'running' | 'done' | 'error'
  readonly toolCallId?: string
  readonly toolName: string
  readonly target?: string
  readonly toolArgs?: unknown
  resultSummary?: string
  toolOutput?: string
  toolOutputIsJson?: boolean
  errorText?: string
}

type MutableStreamBlock =
  | MutableAssistantMarkdownBlock
  | MutableLegacyOutputBlock
  | MutableToolCardBlock
  | Extract<StreamRenderBlock, { readonly kind: 'error_card' | 'system_divider' }>

function parseLegacyToolText(
  text: string,
  explicitName?: string,
): { readonly toolName: string; readonly target?: string } {
  const trimmed = text.trim()
  if (explicitName !== undefined && explicitName.trim().length > 0) {
    const cleanName = explicitName.trim()
    let rest = trimmed
    if (rest.startsWith(`tool_call ${cleanName}`)) {
      rest = rest.slice(`tool_call ${cleanName}`.length).trim()
    } else if (rest.startsWith(cleanName)) {
      rest = rest.slice(cleanName.length).trim()
    }
    return {
      toolName: cleanName,
      ...(rest.length > 0 ? { target: rest } : {}),
    }
  }
  const stripped = trimmed.startsWith('tool_call ')
    ? trimmed.slice('tool_call '.length).trim()
    : trimmed
  const spaceIdx = stripped.search(/\s/)
  if (spaceIdx === -1) {
    return { toolName: stripped.length > 0 ? stripped : 'tool' }
  }
  const name = stripped.slice(0, spaceIdx)
  const target = stripped.slice(spaceIdx + 1).trim()
  return {
    toolName: name.length > 0 ? name : 'tool',
    ...(target.length > 0 ? { target } : {}),
  }
}

function resolveEffectiveEventKind(
  entry: StreamEntryView,
): StreamEventKind | 'legacy_output' | 'legacy_tool' {
  if (entry.eventKind !== undefined) {
    return entry.eventKind
  }
  if (entry.kind === 'error') {
    return 'error'
  }
  if (entry.kind === 'system') {
    return 'system'
  }
  if (entry.kind === 'tool') {
    return 'legacy_tool'
  }
  return 'legacy_output'
}

function findMatchingOpenToolCall(
  openCalls: readonly MutableToolCardBlock[],
  entry: StreamEntryView,
): number {
  const resultCallId =
    entry.toolCallId !== undefined && entry.toolCallId.length > 0 ? entry.toolCallId : undefined
  if (resultCallId !== undefined) {
    for (let i = openCalls.length - 1; i >= 0; i--) {
      const candidate = openCalls[i]
      if (
        candidate !== undefined &&
        candidate.agentId === entry.agentId &&
        candidate.toolCallId === resultCallId
      ) {
        return i
      }
    }
    // Never pair a tool_result with an explicit toolCallId onto an unrelated open call.
    return -1
  }
  if (entry.toolName !== undefined && entry.toolName.length > 0) {
    let anyNameMatch = -1
    for (let i = openCalls.length - 1; i >= 0; i--) {
      const candidate = openCalls[i]
      if (
        candidate !== undefined &&
        candidate.agentId === entry.agentId &&
        candidate.toolName === entry.toolName
      ) {
        if (candidate.toolCallId === undefined || candidate.toolCallId.length === 0) {
          return i
        }
        if (anyNameMatch === -1) {
          anyNameMatch = i
        }
      }
    }
    return anyNameMatch
  }
  for (let i = openCalls.length - 1; i >= 0; i--) {
    const candidate = openCalls[i]
    if (
      candidate !== undefined &&
      candidate.agentId === entry.agentId &&
      (candidate.toolCallId === undefined || candidate.toolCallId.length === 0)
    ) {
      return i
    }
  }
  return -1
}

/**
 * Coalesces consecutive `assistant_text` deltas and pairs `tool_call` + `tool_result`
 * entries into structured harness-style render blocks while preserving backwards
 * compatibility with legacy plain `StreamEntryView` objects.
 */
export function buildStreamBlocks(entries: readonly StreamEntryView[]): StreamRenderBlock[] {
  const blocks: MutableStreamBlock[] = []
  const openCalls: MutableToolCardBlock[] = []

  for (const entry of entries) {
    const effectiveKind = resolveEffectiveEventKind(entry)

    if (effectiveKind === 'assistant_text') {
      const last = blocks[blocks.length - 1]
      const sameTurn =
        last?.kind === 'assistant_markdown' &&
        (last.turnNumber === entry.turnNumber ||
          last.turnNumber === undefined ||
          entry.turnNumber === undefined)
      if (last?.kind === 'assistant_markdown' && last.agentId === entry.agentId && sameTurn) {
        last.markdown += entry.text
      } else {
        blocks.push({
          kind: 'assistant_markdown',
          id: entry.id,
          agentId: entry.agentId,
          timestamp: entry.timestamp,
          ...(entry.turnNumber !== undefined ? { turnNumber: entry.turnNumber } : {}),
          markdown: entry.text,
        })
      }
      continue
    }

    if (effectiveKind === 'legacy_output') {
      const last = blocks[blocks.length - 1]
      if (last?.kind === 'legacy_output' && last.agentId === entry.agentId) {
        last.lines.push({ timestamp: entry.timestamp, text: entry.text })
      } else {
        blocks.push({
          kind: 'legacy_output',
          id: entry.id,
          agentId: entry.agentId,
          lines: [{ timestamp: entry.timestamp, text: entry.text }],
        })
      }
      continue
    }

    if (effectiveKind === 'tool_call') {
      const parsed = parseLegacyToolText(entry.text, entry.toolName)
      const target =
        entry.toolSummary ??
        summarizeToolCallTarget(parsed.toolName, entry.toolArgs) ??
        parsed.target
      const card: MutableToolCardBlock = {
        kind: 'tool_card',
        id: entry.id,
        agentId: entry.agentId,
        timestamp: entry.timestamp,
        status: 'running',
        ...(entry.toolCallId !== undefined ? { toolCallId: entry.toolCallId } : {}),
        toolName: parsed.toolName,
        ...(target !== undefined && target.length > 0 ? { target } : {}),
        ...(entry.toolArgs !== undefined ? { toolArgs: entry.toolArgs } : {}),
      }
      blocks.push(card)
      openCalls.push(card)
      continue
    }

    if (effectiveKind === 'tool_result') {
      const isError = entry.isError === true
      const isAlreadyNormalized =
        entry.toolSummary !== undefined && entry.toolOutputIsJson !== undefined
      const rawOutput =
        entry.toolOutput !== undefined
          ? entry.toolOutput
          : !isAlreadyNormalized && entry.text.length > 0 && entry.text !== entry.toolSummary
            ? entry.text
            : undefined
      const summaryMeta =
        entry.toolSummary === undefined || entry.toolOutputIsJson === undefined
          ? summarizeToolOutput(rawOutput, isError)
          : undefined
      const resultSummary =
        entry.toolSummary ?? summaryMeta?.statsLabel ?? (isError ? 'error' : 'done')
      const toolOutputIsJson = entry.toolOutputIsJson ?? summaryMeta?.isJsonBlob ?? false
      const errorText = isError
        ? summarizeErrorMessage(rawOutput ?? entry.text ?? 'Tool execution failed', {
            maxChars: 240,
          })
        : undefined

      const matchIndex = findMatchingOpenToolCall(openCalls, entry)
      if (matchIndex !== -1) {
        const matched = openCalls[matchIndex]
        openCalls.splice(matchIndex, 1)
        if (matched !== undefined) {
          matched.status = isError ? 'error' : 'done'
          matched.resultSummary = resultSummary
          if (rawOutput !== undefined) {
            matched.toolOutput = rawOutput
          }
          matched.toolOutputIsJson = toolOutputIsJson
          if (errorText !== undefined) {
            matched.errorText = errorText
          }
          continue
        }
      }

      blocks.push({
        kind: 'tool_card',
        id: entry.id,
        agentId: entry.agentId,
        timestamp: entry.timestamp,
        status: isError ? 'error' : 'done',
        ...(entry.toolCallId !== undefined ? { toolCallId: entry.toolCallId } : {}),
        toolName: entry.toolName?.trim() || 'tool',
        resultSummary,
        ...(rawOutput !== undefined ? { toolOutput: rawOutput } : {}),
        toolOutputIsJson,
        ...(errorText !== undefined ? { errorText } : {}),
      })
      continue
    }

    if (effectiveKind === 'legacy_tool') {
      const parsed = parseLegacyToolText(entry.text, entry.toolName)
      const isError = entry.isError === true
      const target =
        entry.toolSummary ??
        summarizeToolCallTarget(parsed.toolName, entry.toolArgs) ??
        parsed.target
      const summaryMeta =
        entry.toolOutput !== undefined ? summarizeToolOutput(entry.toolOutput, isError) : undefined
      const toolOutputIsJson = entry.toolOutputIsJson ?? summaryMeta?.isJsonBlob
      blocks.push({
        kind: 'tool_card',
        id: entry.id,
        agentId: entry.agentId,
        timestamp: entry.timestamp,
        status: isError ? 'error' : 'done',
        ...(entry.toolCallId !== undefined ? { toolCallId: entry.toolCallId } : {}),
        toolName: parsed.toolName,
        ...(target !== undefined && target.length > 0 ? { target } : {}),
        ...(entry.toolArgs !== undefined ? { toolArgs: entry.toolArgs } : {}),
        ...(summaryMeta !== undefined ? { resultSummary: summaryMeta.statsLabel } : {}),
        ...(entry.toolOutput !== undefined ? { toolOutput: entry.toolOutput } : {}),
        ...(toolOutputIsJson !== undefined ? { toolOutputIsJson } : {}),
        ...(isError
          ? {
              errorText: summarizeErrorMessage(entry.toolOutput ?? entry.text, { maxChars: 240 }),
            }
          : {}),
      })
      continue
    }

    if (effectiveKind === 'error') {
      blocks.push({
        kind: 'error_card',
        id: entry.id,
        agentId: entry.agentId,
        timestamp: entry.timestamp,
        message: summarizeErrorMessage(entry.text, { maxChars: 280 }),
      })
      continue
    }

    const label = entry.text.trim()
    if (label.length > 0) {
      blocks.push({
        kind: 'system_divider',
        id: entry.id,
        agentId: entry.agentId,
        timestamp: entry.timestamp,
        label,
      })
    }
  }

  return blocks.filter(
    (block) => block.kind !== 'assistant_markdown' || block.markdown.trim().length > 0,
  )
}

function formatVerboseArgsLines(toolArgs: unknown, maxWidth: number): string[] {
  if (toolArgs === undefined || toolArgs === null) {
    return []
  }
  if (typeof toolArgs === 'string') {
    const cleaned = toolArgs.replace(/\s+/g, ' ').trim()
    if (cleaned.length === 0) {
      return []
    }
    return [truncateToWidth(`args: ${cleaned}`, maxWidth, '…', false)]
  }
  if (Array.isArray(toolArgs)) {
    return [
      truncateToWidth(
        `args: [${String(toolArgs.length)} ${toolArgs.length === 1 ? 'item' : 'items'}]`,
        maxWidth,
        '…',
        false,
      ),
    ]
  }
  if (!isRecord(toolArgs)) {
    return []
  }
  const parts: string[] = []
  for (const [key, val] of Object.entries(toolArgs)) {
    if (parts.length >= 4) {
      parts.push('…')
      break
    }
    if (typeof val === 'string') {
      const compact = val.replace(/\s+/g, ' ').trim()
      parts.push(`${key}=${truncateToWidth(compact, 40, '…', false)}`)
    } else if (typeof val === 'number' || typeof val === 'boolean') {
      parts.push(`${key}=${String(val)}`)
    } else if (Array.isArray(val)) {
      parts.push(`${key}=[${String(val.length)}]`)
    } else if (isRecord(val)) {
      parts.push(`${key}={…}`)
    }
  }
  if (parts.length === 0) {
    return []
  }
  return [truncateToWidth(`args: ${parts.join(', ')}`, maxWidth, '…', false)]
}

function renderFramedSheet(params: {
  readonly theme: ExposureTheme
  readonly width: number
  readonly surfaceBg: ZoneToken
  readonly borderAccent: 'filtration' | 'neutral'
  readonly contentLines: readonly string[]
}): string[] {
  const { theme, width, surfaceBg, borderAccent, contentLines } = params
  const safeWidth = Math.max(1, Math.floor(width))
  const framed = safeWidth >= 5
  const sheetWidth = framed ? safeWidth - 2 : safeWidth
  const innerWidth = framed ? Math.max(1, sheetWidth - 2) : safeWidth

  const borderGlyph =
    borderAccent === 'filtration'
      ? theme.style('▎', 'FILTRATION', undefined, { bold: true })
      : theme.style('│', 'Z6')

  const painted = contentLines.map((row) => theme.paintLine(row, innerWidth, surfaceBg))
  if (!framed) {
    return [...painted, theme.paintLine('', safeWidth, 'Z3')]
  }

  return [
    ...painted.map((row) =>
      theme.paintLine(
        ` ${theme.paintLine(`${borderGlyph} ${row}`, sheetWidth, surfaceBg)}`,
        safeWidth,
        'Z3',
      ),
    ),
    theme.paintLine('', safeWidth, 'Z3'),
  ]
}

function renderEmptyStreamSheet(
  heading: string,
  guidance: string,
  width: number,
  theme: ExposureTheme,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width))
  const indent = safeWidth >= 5 ? '  ' : ''
  const innerWidth = Math.max(1, safeWidth - indent.length * 2)
  const proseWidth = Math.min(PROSE_MAX_MEASURE, innerWidth)
  const lines: string[] = [
    theme.paintLine('', safeWidth, 'Z3'),
    theme.paintLine(
      `${indent}${theme.style(heading, 'Z10', undefined, { bold: true })}`,
      safeWidth,
      'Z3',
    ),
  ]
  for (const wrapped of wrapTextWithAnsi(theme.style(guidance, 'Z8'), proseWidth)) {
    lines.push(theme.paintLine(`${indent}${wrapped}`, safeWidth, 'Z3'))
  }
  lines.push(theme.paintLine('', safeWidth, 'Z3'))
  return lines
}

function renderSystemDivider(
  label: string,
  timestamp: string,
  width: number,
  theme: ExposureTheme,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width))
  const pad = safeWidth >= 5 ? ' ' : ''
  const innerWidth = Math.max(1, safeWidth - pad.length * 2)
  const tagText = timestamp.length > 0 ? `${label} · ${timestamp}` : label
  const maxLabelWidth = Math.max(1, innerWidth - 8)
  const fittedLabel = truncateToWidth(tagText, maxLabelWidth, '…', false)
  const labelCols = visibleWidth(fittedLabel)
  const leftRuleLen = innerWidth >= labelCols + 6 ? 3 : 0
  const rightRuleLen = Math.max(0, innerWidth - leftRuleLen - labelCols - (leftRuleLen > 0 ? 2 : 0))
  const row =
    leftRuleLen > 0
      ? `${pad}${theme.style('─'.repeat(leftRuleLen), 'Z5')} ${theme.style(fittedLabel, 'Z8')} ${theme.style('─'.repeat(rightRuleLen), 'Z5')}`
      : `${pad}${theme.style(fittedLabel, 'Z8')}`
  return [theme.paintLine(row, safeWidth, 'Z3'), theme.paintLine('', safeWidth, 'Z3')]
}

interface RenderedToolCard {
  readonly lines: string[]
  readonly toggleRowOffsets: readonly number[]
}

function renderToolCard(
  card: Extract<StreamRenderBlock, { readonly kind: 'tool_card' }>,
  width: number,
  theme: ExposureTheme,
  verbose: boolean,
  allowFiltration: boolean,
): RenderedToolCard {
  const safeWidth = Math.max(1, Math.floor(width))
  const framed = safeWidth >= 5
  const innerWidth = framed ? Math.max(1, safeWidth - 4) : safeWidth
  const proseWidth = Math.min(PROSE_MAX_MEASURE, Math.max(1, innerWidth - 2))
  const isError = card.status === 'error'
  const isRunning = card.status === 'running'
  const surfaceBg: ZoneToken = isError && allowFiltration ? 'GATE_BG' : 'Z4'
  const borderAccent: 'filtration' | 'neutral' =
    allowFiltration && (isError || isRunning) ? 'filtration' : 'neutral'

  const glyph = isRunning
    ? theme.style('▸', allowFiltration ? 'FILTRATION' : 'Z10', undefined, { bold: true })
    : isError
      ? theme.style('✕', allowFiltration ? 'FILTRATION' : 'Z10', undefined, { bold: true })
      : theme.style('✓', 'Z10', undefined, { bold: true })

  const nameStyled = theme.style(card.toolName, 'Z10', undefined, { bold: true })
  const targetStyled = card.target ? ` ${theme.style(card.target, 'Z9')}` : ''
  const headerLeft = `${glyph} ${nameStyled}${targetStyled}`

  const rightText = isRunning
    ? 'running…'
    : isError
      ? (card.resultSummary ?? 'ERROR')
      : (card.resultSummary ?? 'done')
  const headerRight = isRunning
    ? theme.style(rightText, allowFiltration ? 'FILTRATION' : 'Z8')
    : isError
      ? theme.style(rightText, allowFiltration ? 'FILTRATION' : 'Z10', undefined, { bold: true })
      : theme.style(rightText, 'Z8')

  const contentLines: string[] = [
    theme.alignLeftRight(headerLeft, headerRight, innerWidth, surfaceBg),
  ]
  const toggleRowOffsets: number[] = []

  const bodyIndent = innerWidth >= 6 ? '  ' : ''
  const previewWidth = Math.max(1, innerWidth - bodyIndent.length)

  if (isError) {
    const errorMsg = card.errorText ?? 'Tool execution failed'
    for (const wrapped of wrapTextWithAnsi(theme.style(errorMsg, 'Z10'), proseWidth)) {
      contentLines.push(`${bodyIndent}${wrapped}`)
    }
    if (verbose && card.toolOutput !== undefined && card.toolOutput.trim().length > 0) {
      const { lines: extraLines, truncatedCount } = extractToolOutputLines(
        card.toolOutput,
        VERBOSE_TOOL_PREVIEW_LINES,
        { allowJsonBlob: true, maxLineChars: Math.max(24, previewWidth) },
      )
      for (const line of extraLines) {
        if (line.trim() !== errorMsg.trim()) {
          contentLines.push(`${bodyIndent}${theme.style(line, 'Z8')}`)
        }
      }
      if (truncatedCount > 0) {
        toggleRowOffsets.push(contentLines.length)
        contentLines.push(
          `${bodyIndent}${theme.style(`… +${String(truncatedCount)} more lines · [v] collapse`, 'Z7')}`,
        )
      }
    }
  } else {
    if (verbose && card.toolArgs !== undefined) {
      for (const argLine of formatVerboseArgsLines(card.toolArgs, previewWidth)) {
        contentLines.push(`${bodyIndent}${theme.style(argLine, 'Z8')}`)
      }
    }

    if (card.toolOutput !== undefined && card.toolOutput.trim().length > 0) {
      const maxLines = verbose ? VERBOSE_TOOL_PREVIEW_LINES : COMPACT_TOOL_PREVIEW_LINES
      const isJsonBlob =
        card.toolOutputIsJson === true ||
        (card.toolOutputIsJson === undefined &&
          summarizeToolOutput(card.toolOutput, false).isJsonBlob)
      if (!verbose && isJsonBlob) {
        const stats = card.resultSummary ?? summarizeToolOutput(card.toolOutput, false).statsLabel
        toggleRowOffsets.push(contentLines.length)
        contentLines.push(
          `${bodyIndent}${theme.style(`JSON output (${stats}) · [v] expand`, 'Z8')}`,
        )
      } else {
        const extracted = extractToolOutputLines(card.toolOutput, maxLines, {
          allowJsonBlob: verbose,
          maxLineChars: Math.max(24, previewWidth),
        })
        for (const line of extracted.lines) {
          contentLines.push(
            `${bodyIndent}${theme.style(truncateToWidth(line, previewWidth, '…', false), 'Z8')}`,
          )
        }
        if (extracted.truncatedCount > 0) {
          const hint = verbose
            ? `… +${String(extracted.truncatedCount)} more lines · [v] collapse`
            : `… +${String(extracted.truncatedCount)} lines · [v] expand`
          toggleRowOffsets.push(contentLines.length)
          contentLines.push(`${bodyIndent}${theme.style(hint, 'Z8')}`)
        } else if (verbose && (isJsonBlob || extracted.lines.length > COMPACT_TOOL_PREVIEW_LINES)) {
          toggleRowOffsets.push(contentLines.length)
          contentLines.push(`${bodyIndent}${theme.style('[v] collapse', 'Z8')}`)
        }
      }
    }
  }

  return {
    lines: renderFramedSheet({
      theme,
      width: safeWidth,
      surfaceBg,
      borderAccent,
      contentLines,
    }),
    toggleRowOffsets,
  }
}

function renderErrorCard(
  card: Extract<StreamRenderBlock, { readonly kind: 'error_card' }>,
  width: number,
  theme: ExposureTheme,
  allowFiltration: boolean,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width))
  const framed = safeWidth >= 5
  const innerWidth = framed ? Math.max(1, safeWidth - 4) : safeWidth
  const proseWidth = Math.min(PROSE_MAX_MEASURE, innerWidth)
  const surfaceBg: ZoneToken = allowFiltration ? 'GATE_BG' : 'Z4'
  const headerToken: ZoneToken = allowFiltration ? 'FILTRATION' : 'Z10'
  const headerLeft = `${theme.style('✕', headerToken, undefined, { bold: true })} ${theme.style('ERROR', headerToken, undefined, { bold: true })}`
  const headerRight = theme.style(card.timestamp, 'Z8')

  const contentLines: string[] = [
    theme.alignLeftRight(headerLeft, headerRight, innerWidth, surfaceBg),
    ...wrapTextWithAnsi(theme.style(card.message, 'Z10'), proseWidth),
  ]

  return renderFramedSheet({
    theme,
    width: safeWidth,
    surfaceBg,
    borderAccent: allowFiltration ? 'filtration' : 'neutral',
    contentLines,
  })
}

function renderFailedAgentBanner(
  agent: AgentNodeView,
  width: number,
  theme: ExposureTheme,
  allowFiltration: boolean,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width))
  const framed = safeWidth >= 5
  const innerWidth = framed ? Math.max(1, safeWidth - 4) : safeWidth
  const proseWidth = Math.min(PROSE_MAX_MEASURE, innerWidth)
  const surfaceBg: ZoneToken = allowFiltration ? 'FILTRATION_SHEET_BG' : 'Z4'

  const headerLeft = theme.style(`╳╳ FAIL · ${agent.id} (${agent.harness})`, 'Z8')
  const headerRight = theme.style(
    `HARNESS ERROR · ${agent.ageLabel}`,
    allowFiltration ? 'FILTRATION' : 'Z10',
    undefined,
    { bold: true },
  )
  const titleLines = wrapTextWithAnsi(
    theme.style('Agent process exited abnormally', 'Z10', undefined, { bold: true }),
    proseWidth,
  )
  const bodyLines = wrapTextWithAnsi(
    theme.style(agent.errorReason ?? 'Harness exited with a non-zero status.', 'Z9'),
    proseWidth,
  )

  return renderFramedSheet({
    theme,
    width: safeWidth,
    surfaceBg,
    borderAccent: allowFiltration ? 'filtration' : 'neutral',
    contentLines: [
      theme.alignLeftRight(headerLeft, headerRight, innerWidth, surfaceBg),
      ...titleLines,
      ...bodyLines,
    ],
  })
}

function renderStreamHeaderLine(params: {
  readonly state: ExposureState
  readonly selectedAgent: AgentNodeView | undefined
  readonly verboseTools: boolean
  readonly theme: ExposureTheme
  readonly safeWidth: number
}): { readonly line: string; readonly toggleHit: HitSpan<'toggle-verbose'> | undefined } {
  const { state, selectedAgent, verboseTools, theme, safeWidth } = params
  const allowFiltration = state.readOnly !== true && !isTerminalRunStatus(state.status)
  const agentLabel = selectedAgent
    ? `${theme.style('STREAM', 'Z8')} · ${theme.style(selectedAgent.id, 'Z10', undefined, { bold: true })} ${theme.style(`[${selectedAgent.harness}]`, 'Z8')} · ${theme.style(selectedAgent.status.toUpperCase(), selectedAgent.status === 'failed' && allowFiltration ? 'FILTRATION' : 'Z9')}`
    : `${theme.style('STREAM', 'Z8')} · ${theme.style('No agent selected', 'Z7')}`

  const keyHint = allowFiltration
    ? theme.hotkey('v', true)
    : theme.style('[v]', 'Z10', undefined, { bold: true })
  const modeRight =
    safeWidth >= 54
      ? `${keyHint} ${theme.style(verboseTools ? 'Verbose' : 'Compact', 'Z8')} `
      : safeWidth >= 34
        ? `${keyHint} ${theme.style(verboseTools ? 'Full' : 'Cmp', 'Z8')} `
        : ''

  const line = theme.alignLeftRight(` ${agentLabel}`, modeRight, safeWidth, 'Z2')
  const modePlain = stripTerminalSequences(modeRight).trim()
  const toggleHit =
    modePlain.length > 0
      ? findPlainTextSpan<'toggle-verbose'>(line, modePlain, 'toggle-verbose', 0)
      : undefined
  return { line, toggleHit }
}

export class StreamHeaderStripComponent implements Component {
  private state: ExposureState
  private selectedAgent: AgentNodeView | undefined
  private verboseTools = false
  private readonly theme: ExposureTheme
  private readonly onToggleVerbose: (() => void) | undefined
  private toggleHit: HitSpan<'toggle-verbose'> | undefined
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    state: ExposureState,
    selectedAgent: AgentNodeView | undefined,
    theme: ExposureTheme,
    onToggleVerbose?: () => void,
  ) {
    this.state = state
    this.selectedAgent = selectedAgent
    this.theme = theme
    this.onToggleVerbose = onToggleVerbose
  }

  setState(state: ExposureState, selectedAgent: AgentNodeView | undefined): void {
    if (this.state === state && this.selectedAgent === selectedAgent) {
      return
    }
    this.state = state
    this.selectedAgent = selectedAgent
    this.invalidate()
  }

  setVerbose(verbose: boolean): void {
    if (this.verboseTools === verbose) {
      return
    }
    this.verboseTools = verbose
    this.invalidate()
  }

  isToggleAtColumn(col: number): boolean {
    return this.toggleHit !== undefined && col >= this.toggleHit.start && col < this.toggleHit.end
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!isLeftClick(event) || event.y !== 0 || !this.isToggleAtColumn(event.x)) {
      return undefined
    }
    this.onToggleVerbose?.()
    return mouseHandled()
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    if (this.cachedLines !== undefined && this.cachedWidth === safeWidth) {
      return this.cachedLines
    }
    const { line, toggleHit } = renderStreamHeaderLine({
      state: this.state,
      selectedAgent: this.selectedAgent,
      verboseTools: this.verboseTools,
      theme: this.theme,
      safeWidth,
    })
    this.toggleHit = toggleHit
    this.cachedWidth = safeWidth
    this.cachedLines = [line]
    return this.cachedLines
  }
}

export interface StreamInspectorViewOptions {
  readonly includeHeader?: boolean
  readonly getMinRows?: () => number
  readonly onToggleVerbose?: () => void
}

export class StreamInspectorView implements Component {
  private state: ExposureState
  private selectedAgent: AgentNodeView | undefined
  private verboseTools = false
  private readonly theme: ExposureTheme
  private readonly includeHeader: boolean
  private readonly getMinRows: (() => number) | undefined
  private readonly onToggleVerbose: (() => void) | undefined
  private readonly markdownCache = new Map<
    string,
    { readonly source: string; readonly md: Markdown }
  >()
  private toggleHits: readonly HitSpan<'toggle-verbose'>[] = []
  private cachedWidth: number | undefined
  private cachedMinRows: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    state: ExposureState,
    selectedAgent: AgentNodeView | undefined,
    theme: ExposureTheme,
    options: StreamInspectorViewOptions = {},
  ) {
    this.state = state
    this.selectedAgent = selectedAgent
    this.theme = theme
    this.includeHeader = options.includeHeader ?? true
    this.getMinRows = options.getMinRows
    this.onToggleVerbose = options.onToggleVerbose
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!isLeftClick(event) || findHitAt(this.toggleHits, event.x, event.y) === undefined) {
      return undefined
    }
    if (this.onToggleVerbose) {
      this.onToggleVerbose()
    } else {
      this.toggleVerbose()
    }
    return mouseHandled()
  }

  isVerbose(): boolean {
    return this.verboseTools
  }

  setVerbose(verbose: boolean): void {
    if (this.verboseTools === verbose) {
      return
    }
    this.verboseTools = verbose
    this.invalidate()
  }

  toggleVerbose(): boolean {
    this.verboseTools = !this.verboseTools
    this.invalidate()
    return this.verboseTools
  }

  setState(state: ExposureState, selectedAgent: AgentNodeView | undefined): void {
    if (this.state === state && this.selectedAgent === selectedAgent) {
      return
    }
    this.state = state
    this.selectedAgent = selectedAgent
    this.cachedWidth = undefined
    this.cachedMinRows = undefined
    this.cachedLines = undefined
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedMinRows = undefined
    this.cachedLines = undefined
    this.markdownCache.clear()
  }

  private getMarkdownComponent(blockId: string, source: string): Markdown {
    const cached = this.markdownCache.get(blockId)
    if (cached !== undefined && cached.source === source) {
      return cached.md
    }
    const md = new Markdown(source, 0, 0, this.theme.markdownTheme('Z3'), {
      color: (text: string) => this.theme.style(text, 'Z9'),
    })
    this.markdownCache.set(blockId, { source, md })
    return md
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const minRows = Math.max(0, Math.floor(this.getMinRows?.() ?? 0))
    if (
      this.cachedLines !== undefined &&
      this.cachedWidth === safeWidth &&
      this.cachedMinRows === minRows
    ) {
      return this.cachedLines
    }

    const { theme, state, selectedAgent } = this
    const allowFiltration = state.readOnly !== true && !isTerminalRunStatus(state.status)
    const lines: string[] = []
    const hits: HitSpan<'toggle-verbose'>[] = []

    if (this.includeHeader) {
      const header = renderStreamHeaderLine({
        state,
        selectedAgent,
        verboseTools: this.verboseTools,
        theme,
        safeWidth,
      })
      lines.push(header.line)
      if (header.toggleHit) {
        hits.push(header.toggleHit)
      }
    }
    lines.push(theme.paintLine('', safeWidth, 'Z3'))

    if (selectedAgent?.status === 'failed') {
      lines.push(...renderFailedAgentBanner(selectedAgent, safeWidth, theme, allowFiltration))
    }

    const filtered = selectedAgent
      ? state.streamEntries.filter((entry) => entry.agentId === selectedAgent.id)
      : state.streamEntries

    const blocks = buildStreamBlocks(filtered)
    const activeMarkdownIds = new Set<string>()

    if (blocks.length === 0) {
      lines.push(
        ...renderEmptyStreamSheet(
          'No stream activity yet',
          selectedAgent
            ? `Structured assistant responses and tool calls for ${selectedAgent.id} will appear here as the agent runs.`
            : 'Select a branch to inspect its live CLI output stream.',
          safeWidth,
          theme,
        ),
      )
    } else {
      const indent = safeWidth >= 5 ? '  ' : ''
      const innerWidth = Math.max(1, safeWidth - indent.length * 2)
      const proseWidth = Math.min(PROSE_MAX_MEASURE, innerWidth)
      const legacyTextWidth = Math.max(1, safeWidth - (safeWidth >= 3 ? 2 : 0))
      const legacyPad = safeWidth >= 3 ? ' ' : ''

      for (const block of blocks) {
        switch (block.kind) {
          case 'assistant_markdown': {
            const trimmed = block.markdown.trim()
            if (trimmed.length === 0) {
              break
            }
            activeMarkdownIds.add(block.id)
            const md = this.getMarkdownComponent(block.id, trimmed)
            const renderedMd = md.render(proseWidth)
            for (const mdLine of renderedMd) {
              lines.push(theme.paintLine(`${indent}${mdLine}`, safeWidth, 'Z3'))
            }
            lines.push(theme.paintLine('', safeWidth, 'Z3'))
            break
          }

          case 'legacy_output': {
            for (const item of block.lines) {
              const prefix =
                item.timestamp.length > 0 ? `${theme.style(item.timestamp, 'Z7')} ` : ''
              const body = theme.style(item.text, 'Z9')
              for (const wrapped of wrapTextWithAnsi(`${prefix}${body}`, legacyTextWidth)) {
                lines.push(theme.paintLine(`${legacyPad}${wrapped}`, safeWidth, 'Z3'))
              }
            }
            lines.push(theme.paintLine('', safeWidth, 'Z3'))
            break
          }

          case 'tool_card': {
            const cardStartRow = lines.length
            const renderedCard = renderToolCard(
              block,
              safeWidth,
              theme,
              this.verboseTools,
              allowFiltration,
            )
            lines.push(...renderedCard.lines)
            const startCol = Math.min(safeWidth, safeWidth >= 5 ? 3 : 0)
            const endCol = Math.max(startCol, safeWidth - (safeWidth >= 5 ? 1 : 0))
            for (const offset of renderedCard.toggleRowOffsets) {
              hits.push({
                id: 'toggle-verbose',
                row: cardStartRow + offset,
                start: startCol,
                end: endCol,
              })
            }
            break
          }

          case 'error_card': {
            lines.push(...renderErrorCard(block, safeWidth, theme, allowFiltration))
            break
          }

          case 'system_divider': {
            lines.push(...renderSystemDivider(block.label, block.timestamp, safeWidth, theme))
            break
          }
        }
      }
    }

    // Prune stale Markdown cache entries for removed blocks
    for (const cachedId of this.markdownCache.keys()) {
      if (!activeMarkdownIds.has(cachedId)) {
        this.markdownCache.delete(cachedId)
      }
    }

    padLinesToMinRows(lines, minRows, safeWidth, theme, 'Z3')

    this.toggleHits = hits
    this.cachedWidth = safeWidth
    this.cachedMinRows = minRows
    this.cachedLines = lines
    return lines
  }
}

export class StreamActivityFooterComponent implements Component {
  private state: ExposureState
  private selectedAgent: AgentNodeView | undefined
  private readonly theme: ExposureTheme
  private readonly nowMs: () => number
  private cachedWidth: number | undefined
  private cachedKey: string | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    state: ExposureState,
    selectedAgent: AgentNodeView | undefined,
    theme: ExposureTheme,
    nowMs: () => number = () => Date.now(),
  ) {
    this.state = state
    this.selectedAgent = selectedAgent
    this.theme = theme
    this.nowMs = nowMs
  }

  isVisible(): boolean {
    if (!isLiveActiveRunState(this.state)) {
      return false
    }
    return this.selectedAgent !== undefined && this.selectedAgent.status === 'running'
  }

  setState(state: ExposureState, selectedAgent: AgentNodeView | undefined): void {
    if (this.state === state && this.selectedAgent === selectedAgent) {
      return
    }
    this.state = state
    this.selectedAgent = selectedAgent
    this.invalidate()
  }

  private computeRenderKey(now: number): string | undefined {
    if (!this.isVisible() || this.selectedAgent === undefined) {
      return undefined
    }
    const activity = resolveAgentLiveActivity(this.selectedAgent, this.state.streamEntries, now)
    const elapsed = formatLiveElapsedSeconds(activity.phaseElapsedMs)
    return `${this.selectedAgent.id}:${activity.phase}:${activity.toolName ?? ''}:${activity.toolTarget ?? ''}:${elapsed}`
  }

  refreshClock(): boolean {
    const nextKey = this.computeRenderKey(this.nowMs())
    if (nextKey === this.cachedKey) {
      return false
    }
    this.invalidate()
    return true
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedKey = undefined
    this.cachedLines = undefined
  }

  render(width: number): readonly string[] {
    if (!this.isVisible() || this.selectedAgent === undefined) {
      this.cachedWidth = undefined
      this.cachedKey = undefined
      this.cachedLines = []
      return this.cachedLines
    }
    const safeWidth = Math.max(1, Math.floor(width))
    const now = this.nowMs()
    const activity = resolveAgentLiveActivity(this.selectedAgent, this.state.streamEntries, now)
    const elapsed = formatLiveElapsedSeconds(activity.phaseElapsedMs)
    const key = `${this.selectedAgent.id}:${activity.phase}:${activity.toolName ?? ''}:${activity.toolTarget ?? ''}:${elapsed}`
    if (
      this.cachedLines !== undefined &&
      this.cachedWidth === safeWidth &&
      this.cachedKey === key
    ) {
      return this.cachedLines
    }

    this.cachedWidth = safeWidth
    this.cachedKey = key
    this.cachedLines = [
      renderStreamActivityFooterLine({
        activity,
        width: safeWidth,
        theme: this.theme,
      }),
    ]
    return this.cachedLines
  }
}
