import {
  type Component,
  Markdown,
  truncateToWidth,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import { LEAD_AGENT_ID, listActiveChildAgents } from './composer-dock'
import {
  findChannelWorkingAgent,
  formatLiveElapsedSeconds,
  renderChannelWorkingStatusLine,
  resolveAgentLiveActivity,
} from './exposure-cadence'
import { formatMentionsHeaderSuffix, highlightMentionsInAnsiLine } from './mentions'
import {
  alignLeftRightWithHits,
  findHitAt,
  findPlainTextSpan,
  formatOsc8FileLink,
  type HitSegment,
  type HitSpan,
  isLeftClick,
  mouseHandled,
} from './mouse-hit'
import { type ExposureTheme, padLinesToMinRows, type ZoneToken } from './theme'
import { type QuestionOptionHit, renderUserQuestionCard } from './question-card'
import {
  type AgentNodeView,
  type ChannelMessageView,
  type ChatEntryKind,
  type ExposureState,
  hasResultTab,
  isTerminalRunStatus,
  PROSE_MAX_MEASURE,
} from './types'

export type ChatHeaderHit = 'stream' | 'result'
export type ChatViewHit = ChatHeaderHit | QuestionOptionHit

export function resolveChatEntryKind(message: ChannelMessageView): ChatEntryKind {
  if (message.chatKind !== undefined) {
    return message.chatKind
  }
  if (message.userQuestion !== undefined) {
    return 'user_question'
  }
  if (message.deliverable !== undefined) {
    return 'deliverable'
  }
  const senderLower = message.senderLabel.toLowerCase()
  if (senderLower === 'human' || senderLower === 'you') {
    return 'human'
  }
  if (message.agentId === LEAD_AGENT_ID) {
    return 'lead_reply'
  }
  return 'message'
}

function formatClockFromIso(iso: string): string | undefined {
  const match = /T(\d{2}:\d{2})/.exec(iso)
  return match?.[1]
}

function renderFramedSheet(params: {
  readonly theme: ExposureTheme
  readonly width: number
  readonly surfaceBg: ZoneToken
  readonly borderGlyph: string
  readonly headerLeft: string
  readonly headerRight: string
  readonly contentLines: readonly string[]
}): { readonly lines: string[]; readonly contentRowOffset: number } {
  const { theme, width, surfaceBg, borderGlyph, headerLeft, headerRight, contentLines } = params
  const safeWidth = Math.max(1, Math.floor(width))
  const framed = safeWidth >= 5
  const sheetWidth = framed ? safeWidth - 2 : safeWidth
  const innerWidth = framed ? Math.max(1, sheetWidth - 2) : safeWidth

  const headerLine = theme.alignLeftRight(headerLeft, headerRight, innerWidth, surfaceBg)
  const bodyRows: string[] = [
    headerLine,
    ...contentLines.map((row) => theme.paintLine(row, innerWidth, surfaceBg)),
  ]

  if (!framed) {
    return {
      lines: [...bodyRows, theme.paintLine('', safeWidth, 'Z3')],
      contentRowOffset: 1,
    }
  }

  const padRow = theme.paintLine(`${borderGlyph} `, sheetWidth, surfaceBg)
  const lines = [
    theme.paintLine(` ${padRow}`, safeWidth, 'Z3'),
    ...bodyRows.map((row) =>
      theme.paintLine(
        ` ${theme.paintLine(`${borderGlyph} ${row}`, sheetWidth, surfaceBg)}`,
        safeWidth,
        'Z3',
      ),
    ),
    theme.paintLine(` ${padRow}`, safeWidth, 'Z3'),
    theme.paintLine('', safeWidth, 'Z3'),
  ]
  return { lines, contentRowOffset: 2 }
}

function renderHumanTurnSheet(
  message: ChannelMessageView,
  width: number,
  theme: ExposureTheme,
  passive: boolean,
  knownAgentIds?: ReadonlySet<string>,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width))
  const framed = safeWidth >= 5
  const innerWidth = framed ? Math.max(1, safeWidth - 4) : safeWidth
  const proseWidth = Math.min(PROSE_MAX_MEASURE, innerWidth)
  const useAccent = !passive

  const targetDisplay =
    message.targetAgentId === null
      ? '#global'
      : message.targetAgentId !== undefined && message.targetAgentId !== LEAD_AGENT_ID
        ? `@${message.targetAgentId}`
        : LEAD_AGENT_ID

  const targetToken: ZoneToken = useAccent && targetDisplay !== LEAD_AGENT_ID ? 'FILTRATION' : 'Z10'
  const headerLeft = `${theme.style('YOU', 'Z10', undefined, { bold: true })} ${theme.style('→', 'Z6')} ${theme.style(targetDisplay, targetToken, undefined, { bold: true })}`

  const clock = message.clockTime ?? formatClockFromIso(message.createdAt) ?? message.ageLabel ?? ''
  let headerRight = theme.style(clock, 'Z8')
  if (message.deliveryStatus === 'steered') {
    const tag = theme.isNoColor
      ? '[STEERED]'
      : useAccent
        ? theme.style(' STEERED ', 'Z0', 'FILTRATION', { bold: true })
        : theme.style(' STEERED ', 'Z10', 'Z5', { bold: true })
    headerRight = clock.length > 0 ? `${tag} ${theme.style(clock, 'Z8')}` : tag
  } else if (message.deliveryStatus === 'queued') {
    const tag = theme.isNoColor ? '[QUEUED]' : theme.style(' QUEUED ', 'Z10', 'Z5', { bold: true })
    headerRight = clock.length > 0 ? `${tag} ${theme.style(clock, 'Z8')}` : tag
  } else if (message.statusTag && message.statusTag.length > 0) {
    headerRight = theme.style(message.statusTag, 'Z8')
  }

  const contentLines: string[] = []
  const rawParagraphs = message.body.split('\n')
  for (const para of rawParagraphs) {
    if (para.length === 0) {
      contentLines.push('')
      continue
    }
    for (const wrapped of wrapTextWithAnsi(theme.style(para, 'Z10'), proseWidth)) {
      contentLines.push(
        highlightMentionsInAnsiLine(wrapped, theme, {
          bgToken: 'Z4',
          restoreFgToken: 'Z10',
          ...(knownAgentIds !== undefined ? { knownAgentIds } : {}),
          passive,
        }),
      )
    }
  }

  const borderGlyph = theme.style('▎', 'Z8', undefined, { bold: true })
  return renderFramedSheet({
    theme,
    width: safeWidth,
    surfaceBg: 'Z4',
    borderGlyph,
    headerLeft,
    headerRight,
    contentLines,
  }).lines
}

function renderLeadReplySheet(
  message: ChannelMessageView,
  width: number,
  theme: ExposureTheme,
  passive = false,
  knownAgentIds?: ReadonlySet<string>,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width))
  const framed = safeWidth >= 5
  const innerWidth = framed ? Math.max(1, safeWidth - 4) : safeWidth
  const proseWidth = Math.min(PROSE_MAX_MEASURE, innerWidth)

  const speaker = message.agentId ?? message.senderLabel
  const harnessSuffix = message.harness ? ` ${theme.style(`[${message.harness}]`, 'Z8')}` : ''
  const mentionsSuffix = formatMentionsHeaderSuffix(message.mentions, theme, passive)
  const headerLeft = `${theme.style(speaker, 'Z10', undefined, { bold: true })}${harnessSuffix}${mentionsSuffix}`
  const clock = message.clockTime ?? formatClockFromIso(message.createdAt) ?? message.ageLabel ?? ''
  const headerRight = theme.style(clock, 'Z8')

  const md = new Markdown(message.body, 0, 0, theme.markdownTheme('Z4'), {
    color: (text: string) => theme.style(text, 'Z9'),
  })
  const contentLines = md.render(proseWidth).map((line) =>
    highlightMentionsInAnsiLine(line, theme, {
      bgToken: 'Z4',
      restoreFgToken: 'Z9',
      ...(knownAgentIds !== undefined ? { knownAgentIds } : {}),
      passive,
    }),
  )

  const borderGlyph = theme.style('│', 'Z6')
  return renderFramedSheet({
    theme,
    width: safeWidth,
    surfaceBg: 'Z4',
    borderGlyph,
    headerLeft,
    headerRight,
    contentLines,
  }).lines
}

function renderMilestoneDivider(
  message: ChannelMessageView,
  width: number,
  theme: ExposureTheme,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width))
  const indent = safeWidth >= 5 ? '  ' : ''
  const clock = message.clockTime ?? formatClockFromIso(message.createdAt)
  const cleanBody = message.body.replace(/\s+/g, ' ').trim()
  const timeSuffix = clock ? ` · ${clock}` : ''
  const maxBodyWidth = Math.max(8, safeWidth - indent.length - 4 - timeSuffix.length)
  const fittedBody = truncateToWidth(cleanBody, maxBodyWidth, '…', false)
  const line = `${indent}${theme.style('──', 'Z6')} ${theme.style(fittedBody, 'Z8')}${timeSuffix.length > 0 ? theme.style(timeSuffix, 'Z8') : ''}`
  return [theme.paintLine(line, safeWidth, 'Z3')]
}

function renderDeliverableCard(params: {
  readonly message: ChannelMessageView
  readonly width: number
  readonly theme: ExposureTheme
  readonly readOnly: boolean
  readonly startRow: number
}): { readonly lines: string[]; readonly hits: HitSpan<ChatViewHit>[] } {
  const { message, width, theme, readOnly, startRow } = params
  const safeWidth = Math.max(1, Math.floor(width))
  const framed = safeWidth >= 5
  const innerWidth = framed ? Math.max(1, safeWidth - 4) : safeWidth
  const proseWidth = Math.min(PROSE_MAX_MEASURE, innerWidth)
  const card = message.deliverable

  const useAccent = !readOnly
  const surfaceBg: ZoneToken = useAccent ? 'FILTRATION_SHEET_BG' : 'Z4'
  const borderGlyph = useAccent
    ? theme.style('▎', 'FILTRATION', undefined, { bold: true })
    : theme.style('│', 'Z6')

  const checkpointLabel =
    card?.checkpointNumber !== undefined && card.checkpointNumber > 1
      ? `DELIVERABLE #${String(card.checkpointNumber)}`
      : 'DELIVERABLE'
  const speaker = message.agentId ?? LEAD_AGENT_ID
  const harnessPart = message.harness ? ` [${message.harness}]` : ''
  const headerLeft = `${theme.style(checkpointLabel, useAccent ? 'FILTRATION' : 'Z10', undefined, { bold: true })} ${theme.style(`· ${speaker}${harnessPart}`, 'Z8')}`
  const headerRightText = card?.proposalId ?? message.statusTag ?? 'READY'
  const headerRight = theme.style(headerRightText, useAccent ? 'FILTRATION' : 'Z8', undefined, {
    bold: useAccent,
  })

  const summaryMarkdown = card?.summary.trim() || message.body.trim()
  const md = new Markdown(summaryMarkdown, 0, 0, theme.markdownTheme(surfaceBg), {
    color: (text: string) => theme.style(text, 'Z10'),
  })
  const contentLines: string[] = [...md.render(proseWidth)]

  const hasMeta =
    card !== undefined &&
    (card.promotionTarget !== undefined ||
      card.diffStats !== undefined ||
      card.reportPath !== undefined ||
      (card.artifacts !== undefined && card.artifacts.length > 0))

  if (hasMeta && card !== undefined) {
    contentLines.push('')
    if (card.promotionTarget) {
      const diffSuffix = card.diffStats
        ? ` (${String(card.diffStats.filesChanged)} files, +${String(card.diffStats.insertions)}/-${String(card.diffStats.deletions)})`
        : ''
      for (const wrapped of wrapTextWithAnsi(
        `${theme.style('PROMOTED:', 'Z8')} ${theme.style(card.promotionTarget, 'Z10', undefined, { bold: true })}${diffSuffix.length > 0 ? theme.style(diffSuffix, 'Z8') : ''}`,
        innerWidth,
      )) {
        contentLines.push(wrapped)
      }
    }
    if (card.reportPath) {
      const enableLink = !theme.isNoColor
      const reportPrefix = 'REPORT: '
      const wrappedPlain = wrapTextWithAnsi(`${reportPrefix}${card.reportPath}`, innerWidth)
      for (let idx = 0; idx < wrappedPlain.length; idx += 1) {
        const chunk = wrappedPlain[idx] ?? ''
        if (idx === 0 && (chunk === 'REPORT:' || chunk.startsWith(reportPrefix))) {
          const pathPart = chunk.startsWith(reportPrefix) ? chunk.slice(reportPrefix.length) : ''
          const styledPath =
            pathPart.length > 0
              ? formatOsc8FileLink(
                  card.reportPath,
                  theme.style(pathPart, 'Z9', undefined, { underline: enableLink }),
                  enableLink,
                )
              : ''
          contentLines.push(
            styledPath.length > 0
              ? `${theme.style('REPORT:', 'Z8')} ${styledPath}`
              : theme.style('REPORT:', 'Z8'),
          )
        } else {
          contentLines.push(
            formatOsc8FileLink(
              card.reportPath,
              theme.style(chunk, 'Z9', undefined, { underline: enableLink }),
              enableLink,
            ),
          )
        }
      }
    }
    if (card.artifacts && card.artifacts.length > 0) {
      const preview = card.artifacts.slice(0, 4).join(', ')
      const extra = card.artifacts.length > 4 ? ` (+${String(card.artifacts.length - 4)} more)` : ''
      for (const wrapped of wrapTextWithAnsi(
        `${theme.style('ARTIFACTS:', 'Z8')} ${theme.style(`${preview}${extra}`, 'Z9')}`,
        innerWidth,
      )) {
        contentLines.push(wrapped)
      }
    }
  }

  contentLines.push('')
  const shortcutIndex = contentLines.length
  const openResultText = useAccent
    ? `${theme.style('[5]', 'FILTRATION', undefined, { bold: true })} ${theme.style('Open in Result', 'FILTRATION', undefined, { bold: true })}`
    : `${theme.style('[5]', 'Z10', undefined, { bold: true })} ${theme.style('Open in Result', 'Z9')}`
  contentLines.push(openResultText)

  const { lines, contentRowOffset } = renderFramedSheet({
    theme,
    width: safeWidth,
    surfaceBg,
    borderGlyph,
    headerLeft,
    headerRight,
    contentLines,
  })

  const hits: HitSpan<ChatViewHit>[] = []
  const shortcutRowInCard = contentRowOffset + shortcutIndex
  const shortcutLine = lines[shortcutRowInCard]
  if (shortcutLine !== undefined) {
    const span = findPlainTextSpan<ChatViewHit>(
      shortcutLine,
      '[5] Open in Result',
      'result',
      startRow + shortcutRowInCard,
    )
    if (span) {
      hits.push(span)
    }
  }

  return { lines, hits }
}

function renderDeliverableFailedSheet(
  message: ChannelMessageView,
  width: number,
  theme: ExposureTheme,
  readOnly: boolean,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width))
  const framed = safeWidth >= 5
  const innerWidth = framed ? Math.max(1, safeWidth - 4) : safeWidth
  const proseWidth = Math.min(PROSE_MAX_MEASURE, innerWidth)
  const useAccent = !readOnly

  const headerLeft = theme.style(
    '╳╳ DELIVERABLE FAILED',
    useAccent ? 'FILTRATION' : 'Z10',
    undefined,
    { bold: true },
  )
  const clock = message.clockTime ?? formatClockFromIso(message.createdAt) ?? ''
  const headerRight = theme.style(clock, 'Z8')
  const contentLines = wrapTextWithAnsi(theme.style(message.body, 'Z10'), proseWidth)

  return renderFramedSheet({
    theme,
    width: safeWidth,
    surfaceBg: useAccent ? 'GATE_BG' : 'Z4',
    borderGlyph: useAccent
      ? theme.style('▎', 'FILTRATION', undefined, { bold: true })
      : theme.style('│', 'Z6'),
    headerLeft,
    headerRight,
    contentLines,
  }).lines
}

function renderGenericMessageSheet(
  message: ChannelMessageView,
  width: number,
  theme: ExposureTheme,
  passive: boolean,
  knownAgentIds?: ReadonlySet<string>,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width))
  const framed = safeWidth >= 5
  const innerWidth = framed ? Math.max(1, safeWidth - 4) : safeWidth
  const proseWidth = Math.min(PROSE_MAX_MEASURE, innerWidth)
  const isHighlighted = message.highlighted === true && !passive
  const surfaceBg: ZoneToken = isHighlighted ? 'FILTRATION_SHEET_BG' : 'Z4'
  const borderGlyph = isHighlighted
    ? theme.style('▎', 'FILTRATION', undefined, { bold: true })
    : theme.style('│', 'Z6')

  const badgeText = message.badge ?? (message.isConflict ? 'DEAD END' : 'NOTE')
  const senderSuffix = message.harness
    ? ` · ${message.senderLabel} (${message.harness})`
    : ` · ${message.senderLabel}`
  const mentionsSuffix = formatMentionsHeaderSuffix(message.mentions, theme, passive)
  const headerLeft = `${theme.style(`${badgeText}${senderSuffix}`, 'Z8')}${mentionsSuffix}`
  const topRightRaw = message.statusTag ?? message.ageLabel ?? ''
  const headerRight = isHighlighted
    ? theme.style(topRightRaw, 'FILTRATION', undefined, { bold: true })
    : theme.style(topRightRaw, 'Z8')

  const contentLines: string[] = []
  if (message.title) {
    for (const titleLine of wrapTextWithAnsi(
      theme.style(message.title, 'Z10', undefined, { bold: true }),
      proseWidth,
    )) {
      contentLines.push(titleLine)
    }
  }
  const md = new Markdown(message.body, 0, 0, theme.markdownTheme(surfaceBg), {
    color: (text: string) => theme.style(text, 'Z9'),
  })
  contentLines.push(
    ...md.render(proseWidth).map((line) =>
      highlightMentionsInAnsiLine(line, theme, {
        bgToken: surfaceBg,
        restoreFgToken: 'Z9',
        ...(knownAgentIds !== undefined ? { knownAgentIds } : {}),
        passive,
      }),
    ),
  )

  return renderFramedSheet({
    theme,
    width: safeWidth,
    surfaceBg,
    borderGlyph,
    headerLeft,
    headerRight,
    contentLines,
  }).lines
}

export class ChatHeaderStripComponent implements Component {
  private state: ExposureState
  private readonly theme: ExposureTheme
  private readonly onNavigate: ((target: ChatHeaderHit) => void) | undefined
  private hitSpans: readonly HitSpan<ChatHeaderHit>[] = []
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    state: ExposureState,
    theme: ExposureTheme,
    onNavigate?: (target: ChatHeaderHit) => void,
  ) {
    this.state = state
    this.theme = theme
    this.onNavigate = onNavigate
  }

  setState(state: ExposureState): void {
    if (this.state === state) {
      return
    }
    this.state = state
    this.invalidate()
  }

  getActionAtColumn(col: number): ChatHeaderHit | undefined {
    return findHitAt(this.hitSpans, col, 0)
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!isLeftClick(event) || event.y !== 0) {
      return undefined
    }
    const action = this.getActionAtColumn(event.x)
    if (!action) {
      return undefined
    }
    this.onNavigate?.(action)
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
    const { theme, state } = this
    const lead = state.agents.find((agent) => agent.id === LEAD_AGENT_ID)
    const activeChildren = listActiveChildAgents(state)

    const statusCue =
      state.readOnly === true
        ? 'archive'
        : state.pendingQuestion != null || state.leadWaitingReason === 'user_question'
          ? 'needs input'
          : lead?.status === 'running'
            ? 'working'
            : state.leadWaitingReason === 'interrupted'
              ? 'interrupted'
              : state.leadWaitingReason === 'deliverable_ready'
                ? 'deliverable ready'
                : state.leadWaitingReason === 'stopped_all'
                  ? 'stopped'
                  : lead !== undefined
                    ? 'ready'
                    : state.status

    const leftText = lead
      ? ` ${theme.style('CHAT', 'Z8')} · ${theme.style(lead.id, 'Z10', undefined, { bold: true })} ${theme.style(`[${lead.harness}]`, 'Z8')} ${theme.style(`· ${statusCue}`, 'Z9')}`
      : ` ${theme.style('CHAT', 'Z8')} · ${theme.style(LEAD_AGENT_ID, 'Z10', undefined, { bold: true })} ${theme.style(`· ${statusCue}`, 'Z9')}`

    const rightSegs: HitSegment<ChatHeaderHit>[] = []
    if (activeChildren.length > 0 && safeWidth >= 68) {
      rightSegs.push({
        text: `${theme.style(`${String(activeChildren.length)} active`, 'Z8')} ${theme.style('·', 'Z6')} `,
      })
    }
    if (hasResultTab(state)) {
      rightSegs.push(
        {
          text: theme.style('[5] Result', 'Z9'),
          hitId: 'result',
          enabled: true,
        },
        { text: theme.style(' · ', 'Z6') },
      )
    }
    rightSegs.push(
      {
        text: theme.style('[4] Stream', 'Z8'),
        hitId: 'stream',
        enabled: true,
      },
      { text: ' ' },
    )

    const { line, hits } = alignLeftRightWithHits<ChatHeaderHit>({
      theme,
      left: [{ text: leftText }],
      right: rightSegs,
      width: safeWidth,
      bgToken: 'Z2',
      row: 0,
    })

    this.hitSpans = hits
    this.cachedWidth = safeWidth
    this.cachedLines = [line]
    return this.cachedLines
  }
}

export interface ChatTimelineViewOptions {
  readonly includeHeader?: boolean
  readonly getMinRows?: () => number
  readonly nowMs?: () => number
  readonly onJumpToStream?: () => void
  readonly onOpenResult?: () => void
  readonly onSelectQuestionOption?: (questionId: string, optionIndex: number, label: string) => void
}

export class ChatTimelineView implements Component {
  private state: ExposureState
  private selectedAgent: AgentNodeView | undefined
  private readonly theme: ExposureTheme
  private readonly includeHeader: boolean
  private readonly getMinRows: (() => number) | undefined
  private readonly nowMs: () => number
  private readonly onJumpToStream: (() => void) | undefined
  private readonly onOpenResult: (() => void) | undefined
  private readonly onSelectQuestionOption:
    | ((questionId: string, optionIndex: number, label: string) => void)
    | undefined

  private hitSpans: readonly HitSpan<ChatViewHit>[] = []
  private cachedWidth: number | undefined
  private cachedMinRows: number | undefined
  private cachedWorkingKey: string | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    state: ExposureState,
    selectedAgent: AgentNodeView | undefined,
    theme: ExposureTheme,
    options: ChatTimelineViewOptions = {},
  ) {
    this.state = state
    this.selectedAgent = selectedAgent
    this.theme = theme
    this.includeHeader = options.includeHeader ?? false
    this.getMinRows = options.getMinRows
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.onJumpToStream = options.onJumpToStream
    this.onOpenResult = options.onOpenResult
    this.onSelectQuestionOption = options.onSelectQuestionOption
  }

  getActionAt(x: number, y: number): ChatViewHit | undefined {
    return findHitAt(this.hitSpans, x, y)
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!isLeftClick(event)) {
      return undefined
    }
    const hit = findHitAt(this.hitSpans, event.x, event.y)
    if (hit === 'stream') {
      this.onJumpToStream?.()
      return mouseHandled()
    }
    if (hit === 'result') {
      this.onOpenResult?.()
      return mouseHandled()
    }
    if (hit !== undefined && typeof hit === 'object' && hit.kind === 'question-option') {
      this.onSelectQuestionOption?.(hit.questionId, hit.optionIndex, hit.label)
      return mouseHandled()
    }
    return undefined
  }

  setState(state: ExposureState, selectedAgent: AgentNodeView | undefined): void {
    if (this.state === state && this.selectedAgent === selectedAgent) {
      return
    }
    this.state = state
    this.selectedAgent = selectedAgent
    this.invalidate()
  }

  private computeWorkingKey(now: number): string | undefined {
    const workingAgent = findChannelWorkingAgent(this.state, this.selectedAgent)
    if (workingAgent === undefined) {
      return undefined
    }
    const activity = resolveAgentLiveActivity(workingAgent, this.state.streamEntries, now)
    return `${workingAgent.id}:${workingAgent.harness}:${formatLiveElapsedSeconds(activity.workingElapsedMs)}`
  }

  refreshClock(): boolean {
    const nextKey = this.computeWorkingKey(this.nowMs())
    if (nextKey === this.cachedWorkingKey) {
      return false
    }
    this.invalidate()
    return true
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedMinRows = undefined
    this.cachedWorkingKey = undefined
    this.cachedLines = undefined
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const minRows = Math.max(0, Math.floor(this.getMinRows?.() ?? 0))
    const now = this.nowMs()
    const workingAgent = findChannelWorkingAgent(this.state, this.selectedAgent)
    const workingActivity =
      workingAgent !== undefined
        ? resolveAgentLiveActivity(workingAgent, this.state.streamEntries, now)
        : undefined
    const workingKey =
      workingAgent !== undefined && workingActivity !== undefined
        ? `${workingAgent.id}:${workingAgent.harness}:${formatLiveElapsedSeconds(workingActivity.workingElapsedMs)}`
        : undefined

    if (
      this.cachedLines !== undefined &&
      this.cachedWidth === safeWidth &&
      this.cachedMinRows === minRows &&
      this.cachedWorkingKey === workingKey
    ) {
      return this.cachedLines
    }

    const { theme, state } = this
    const lines: string[] = []
    const hits: HitSpan<ChatViewHit>[] = []

    if (this.includeHeader) {
      const header = new ChatHeaderStripComponent(state, theme)
      lines.push(...header.render(safeWidth))
    }
    lines.push(theme.paintLine('', safeWidth, 'Z3'))

    const messages = state.channelMessages
    if (messages.length === 0) {
      const indent = safeWidth >= 5 ? '  ' : ''
      const innerWidth = Math.max(1, safeWidth - indent.length * 2)
      const proseWidth = Math.min(PROSE_MAX_MEASURE, innerWidth)

      const crossTabParts: string[] = []
      if (state.findings.length > 0) {
        crossTabParts.push(`${String(state.findings.length)} in [2] #findings`)
      }
      if (state.deadEnds.length > 0) {
        crossTabParts.push(`${String(state.deadEnds.length)} in [3] #dead-ends`)
      }

      lines.push(
        theme.paintLine('', safeWidth, 'Z3'),
        theme.paintLine(
          `${indent}${theme.style('Conversation with a0', 'Z10', undefined, { bold: true })}`,
          safeWidth,
          'Z3',
        ),
      )
      if (crossTabParts.length > 0) {
        for (const wrapped of wrapTextWithAnsi(
          theme.style(`Swarm activity recorded: ${crossTabParts.join(', ')}.`, 'Z9'),
          proseWidth,
        )) {
          lines.push(theme.paintLine(`${indent}${wrapped}`, safeWidth, 'Z3'))
        }
      }
      const guidance =
        state.readOnly === true
          ? 'No conversation turns were recorded in this run. Browse [2] #findings, [3] #dead-ends, or [4] Stream.'
          : 'Type below to talk directly with a0, steer mid-turn, or address an agent with @aN. Press Tab for Nav mode.'
      for (const wrapped of wrapTextWithAnsi(theme.style(guidance, 'Z8'), proseWidth)) {
        lines.push(theme.paintLine(`${indent}${wrapped}`, safeWidth, 'Z3'))
      }
      lines.push(theme.paintLine('', safeWidth, 'Z3'))
    } else {
      const knownAgentIds = new Set(state.agents.map((agent) => agent.id))
      const readOnly = state.readOnly === true
      const passive = readOnly || isTerminalRunStatus(state.status)
      for (let i = 0; i < messages.length; i += 1) {
        const message = messages[i]
        if (!message) {
          continue
        }
        const kind = resolveChatEntryKind(message)
        if (kind === 'human') {
          lines.push(...renderHumanTurnSheet(message, safeWidth, theme, passive, knownAgentIds))
        } else if (kind === 'lead_reply') {
          lines.push(...renderLeadReplySheet(message, safeWidth, theme, passive, knownAgentIds))
        } else if (kind === 'milestone') {
          lines.push(...renderMilestoneDivider(message, safeWidth, theme))
          const nextMsg = messages[i + 1]
          if (nextMsg === undefined || resolveChatEntryKind(nextMsg) !== 'milestone') {
            lines.push(theme.paintLine('', safeWidth, 'Z3'))
          }
        } else if (kind === 'user_question') {
          const card = renderUserQuestionCard({
            message,
            width: safeWidth,
            theme,
            readOnly,
            startRow: lines.length,
          })
          lines.push(...card.lines)
          hits.push(...card.hits)
        } else if (kind === 'deliverable') {
          const card = renderDeliverableCard({
            message,
            width: safeWidth,
            theme,
            readOnly,
            startRow: lines.length,
          })
          lines.push(...card.lines)
          hits.push(...card.hits)
        } else if (kind === 'deliverable_failed') {
          lines.push(...renderDeliverableFailedSheet(message, safeWidth, theme, readOnly))
        } else {
          lines.push(
            ...renderGenericMessageSheet(message, safeWidth, theme, passive, knownAgentIds),
          )
        }
      }
    }

    if (workingAgent !== undefined && workingActivity !== undefined) {
      const workingRow = lines.length
      const workingLine = renderChannelWorkingStatusLine({
        agent: workingAgent,
        activity: workingActivity,
        width: safeWidth,
        theme,
      })
      lines.push(workingLine)
      const jumpSpan =
        findPlainTextSpan<ChatViewHit>(
          workingLine,
          '[4] Stream to watch live',
          'stream',
          workingRow,
        ) ?? findPlainTextSpan<ChatViewHit>(workingLine, '[4] Stream', 'stream', workingRow)
      if (jumpSpan) {
        hits.push(jumpSpan)
      }
      lines.push(theme.paintLine('', safeWidth, 'Z3'))
    }

    padLinesToMinRows(lines, minRows, safeWidth, theme, 'Z3')

    this.hitSpans = hits
    this.cachedWidth = safeWidth
    this.cachedMinRows = minRows
    this.cachedWorkingKey = workingKey
    this.cachedLines = lines
    return lines
  }
}
