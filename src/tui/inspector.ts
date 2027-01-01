import {
  type Component,
  Markdown,
  MouseRegion,
  ScrollView,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  VStack,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import {
  findChannelWorkingAgent,
  formatLiveElapsedSeconds,
  renderChannelWorkingStatusLine,
  resolveAgentLiveActivity,
} from './exposure-cadence'
import { findHitAt, findPlainTextSpan, type HitSpan, isLeftClick, mouseHandled } from './mouse-hit'
import {
  type ResultFooterAction,
  ResultFooterStripComponent,
  ResultInspectorView,
} from './result-view'
import {
  StreamActivityFooterComponent,
  StreamHeaderStripComponent,
  StreamInspectorView,
} from './stream-view'
import { type ExposureTheme, padLinesToMinRows } from './theme'
import {
  type AgentNodeView,
  type ChannelMessageView,
  type ExposureState,
  hasResultTab,
  type InspectorTab,
  type NarrowPane,
  PROSE_MAX_MEASURE,
  type ViewportBreakpoint,
} from './types'

export interface InspectorUnreadCounts {
  readonly channel: number
  readonly findings: number
  readonly deadEnds: number
  readonly stream: number
}

interface TabSpec {
  readonly id: NarrowPane
  readonly key: string
  readonly wideLabel: string
  readonly mediumLabel: string
  readonly narrowLabel: string
  readonly ultraCompactLabel: string
  readonly count?: number
}

interface TabSpan {
  readonly id: NarrowPane
  readonly start: number
  readonly end: number
}

export class InspectorTabBarComponent implements Component {
  private activePane: NarrowPane
  private unread: InspectorUnreadCounts
  private showResultTab: boolean
  private readonly mode: ViewportBreakpoint
  private readonly theme: ExposureTheme
  private spans: TabSpan[] = []
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    activePane: NarrowPane,
    unread: InspectorUnreadCounts,
    theme: ExposureTheme,
    mode: ViewportBreakpoint = 'wide',
    showResultTab = false,
  ) {
    this.activePane = activePane
    this.unread = unread
    this.theme = theme
    this.mode = mode
    this.showResultTab = showResultTab
  }

  update(activePane: NarrowPane, unread: InspectorUnreadCounts, showResultTab?: boolean): void {
    const nextShowResult = showResultTab ?? this.showResultTab
    if (
      this.activePane === activePane &&
      this.showResultTab === nextShowResult &&
      this.unread.channel === unread.channel &&
      this.unread.findings === unread.findings &&
      this.unread.deadEnds === unread.deadEnds &&
      this.unread.stream === unread.stream
    ) {
      return
    }
    this.activePane = activePane
    this.unread = unread
    this.showResultTab = nextShowResult
    this.invalidate()
  }

  getTabAtColumn(column: number): NarrowPane | undefined {
    for (const span of this.spans) {
      if (column >= span.start && column < span.end) {
        return span.id
      }
    }
    return undefined
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
  }

  private buildSpecs(): readonly TabSpec[] {
    const base: TabSpec[] = [
      {
        id: 'channel',
        key: '1',
        wideLabel: 'Channel',
        mediumLabel: 'Chan',
        narrowLabel: 'Chan',
        ultraCompactLabel: 'Ch',
        count: this.unread.channel,
      },
      {
        id: 'findings',
        key: '2',
        wideLabel: '#findings',
        mediumLabel: 'Find',
        narrowLabel: 'Find',
        ultraCompactLabel: 'Fn',
        count: this.unread.findings,
      },
      {
        id: 'dead-ends',
        key: '3',
        wideLabel: '#dead-ends',
        mediumLabel: 'Dead',
        narrowLabel: 'Dead',
        ultraCompactLabel: 'Dd',
        count: this.unread.deadEnds,
      },
      {
        id: 'stream',
        key: '4',
        wideLabel: 'Stream',
        mediumLabel: 'Log',
        narrowLabel: 'Log',
        ultraCompactLabel: 'Lg',
        count: this.unread.stream,
      },
    ]
    if (this.showResultTab) {
      base.push({
        id: 'result',
        key: '5',
        wideLabel: 'Result',
        mediumLabel: 'Res',
        narrowLabel: 'Res',
        ultraCompactLabel: 'Res',
      })
    }
    if (this.mode === 'narrow') {
      return [
        {
          id: 'tree',
          key: '0',
          wideLabel: 'Tree',
          mediumLabel: 'Tree',
          narrowLabel: 'Tree',
          ultraCompactLabel: 'Tr',
        },
        ...base,
      ]
    }
    return base
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    if (this.cachedLines !== undefined && this.cachedWidth === safeWidth) {
      return this.cachedLines
    }

    const specs = this.buildSpecs()
    const isNarrow = this.mode === 'narrow'
    let wideContentWidth = 0
    let compactContentWidth = 0
    for (const spec of specs) {
      const wideCount = spec.count !== undefined && spec.count > 0 ? ` (${String(spec.count)})` : ''
      const compactCount =
        spec.count !== undefined && spec.count > 0 ? `·${String(spec.count)}` : ''
      wideContentWidth += visibleWidth(`[${spec.key}] ${spec.wideLabel}${wideCount}`)
      compactContentWidth += visibleWidth(
        `[${spec.key}] ${isNarrow ? spec.narrowLabel : spec.mediumLabel}${compactCount}`,
      )
    }

    const gapSlots = Math.max(0, specs.length - 1)
    const compactWidthWithGap2 = 1 + compactContentWidth + gapSlots * 2
    const compactWidthWithGap1 = 1 + compactContentWidth + gapSlots

    let compact: boolean
    let ultraCompact = false
    let gap: number
    if (this.mode === 'wide') {
      if (1 + wideContentWidth + gapSlots * 3 <= safeWidth) {
        compact = false
        gap = 3
      } else if (1 + wideContentWidth + gapSlots * 2 <= safeWidth) {
        compact = false
        gap = 2
      } else if (1 + wideContentWidth + gapSlots <= safeWidth) {
        compact = false
        gap = 1
      } else {
        compact = true
        gap = compactWidthWithGap2 <= safeWidth ? 2 : 1
        ultraCompact = compactWidthWithGap1 > safeWidth
      }
    } else if (this.mode === 'medium') {
      compact = true
      gap = compactWidthWithGap2 <= safeWidth ? 2 : 1
      ultraCompact = compactWidthWithGap1 > safeWidth
    } else {
      compact = true
      gap = 1
      ultraCompact = compactWidthWithGap1 > safeWidth
    }
    const { theme } = this

    const spans: TabSpan[] = []
    let cursor = 1
    let labelLine = ' '
    const underlineChars: string[] = Array.from({ length: safeWidth }, () => '─')
    let activeSpan: TabSpan | undefined

    for (let index = 0; index < specs.length; index++) {
      const spec = specs[index]
      if (!spec) {
        continue
      }
      if (index > 0) {
        labelLine += ' '.repeat(gap)
        cursor += gap
      }
      const isActive = spec.id === this.activePane
      const countSuffix =
        spec.count !== undefined && spec.count > 0
          ? compact
            ? `·${String(spec.count)}`
            : ` (${String(spec.count)})`
          : ''
      const baseName = ultraCompact
        ? spec.ultraCompactLabel
        : isNarrow
          ? spec.narrowLabel
          : compact
            ? spec.mediumLabel
            : spec.wideLabel
      const rawText = ultraCompact
        ? `${spec.key}:${baseName}${countSuffix}`
        : `[${spec.key}] ${baseName}${countSuffix}`
      const textWidth = visibleWidth(rawText)

      const start = cursor
      const end = Math.min(safeWidth, cursor + textWidth)
      const span: TabSpan = { id: spec.id, start, end }
      spans.push(span)
      if (isActive) {
        activeSpan = span
      }

      const styledText = isActive
        ? theme.style(rawText, 'Z10', undefined, { bold: true })
        : theme.style(rawText, 'Z8')
      labelLine += styledText
      cursor += textWidth
    }

    this.spans = spans

    let underlineRow: string
    if (activeSpan && activeSpan.start < activeSpan.end) {
      const before = '─'.repeat(Math.min(safeWidth, activeSpan.start))
      const activeLen = Math.max(0, Math.min(safeWidth, activeSpan.end) - activeSpan.start)
      const activeBar = '━'.repeat(activeLen)
      const afterLen = Math.max(0, safeWidth - activeSpan.start - activeLen)
      const after = '─'.repeat(afterLen)
      underlineRow = theme.paintLine(
        `${theme.style(before, 'Z5')}${theme.style(activeBar, 'FILTRATION', undefined, { bold: true })}${theme.style(after, 'Z5')}`,
        safeWidth,
        'Z1',
      )
    } else {
      underlineRow = theme.paintLine(theme.style(underlineChars.join(''), 'Z5'), safeWidth, 'Z1')
    }

    const renderedLabel = theme.paintLine(labelLine, safeWidth, 'Z1')
    this.cachedWidth = safeWidth
    this.cachedLines = [renderedLabel, underlineRow]
    return this.cachedLines
  }
}

function renderSheetLines(
  message: ChannelMessageView,
  width: number,
  theme: ExposureTheme,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width))
  const isHighlighted = message.highlighted === true
  const surfaceBg = isHighlighted ? 'FILTRATION_SHEET_BG' : 'Z4'
  const borderGlyph = isHighlighted
    ? theme.style('▎', 'FILTRATION', undefined, { bold: true })
    : theme.style('│', 'Z6')

  // Clear-zone prose rule: 1-col outer margin + 1-col border + 1-col inner pad, body capped at 72ch
  const framed = safeWidth >= 5
  const sheetWidth = framed ? safeWidth - 2 : safeWidth
  const innerWidth = framed ? Math.max(1, sheetWidth - 2) : safeWidth
  const proseWidth = Math.min(PROSE_MAX_MEASURE, innerWidth)

  const badgeText = message.badge ?? (message.isConflict ? 'CONFLICT ╳╳' : 'NOTE')
  const senderSuffix = message.harness
    ? ` · ${message.senderLabel} (${message.harness})`
    : ` · ${message.senderLabel}`
  const topLeft = theme.style(`${badgeText}${senderSuffix}`, 'Z8')
  const topRightRaw = message.statusTag ?? message.ageLabel ?? ''
  const topRight = isHighlighted
    ? theme.style(topRightRaw, 'FILTRATION', undefined, { bold: true })
    : theme.style(topRightRaw, 'Z8')

  const headerLine = theme.alignLeftRight(topLeft, topRight, innerWidth, surfaceBg)
  const contentLines: string[] = [headerLine]

  if (message.title) {
    const wrappedTitle = wrapTextWithAnsi(
      theme.style(message.title, 'Z10', undefined, { bold: true }),
      proseWidth,
    )
    for (const titleLine of wrappedTitle) {
      contentLines.push(theme.paintLine(titleLine, innerWidth, surfaceBg))
    }
  }

  const md = new Markdown(message.body, 0, 0, theme.markdownTheme(surfaceBg), {
    color: (text: string) => theme.style(text, 'Z9'),
  })
  const bodyLines = md.render(proseWidth)
  for (const bodyLine of bodyLines) {
    contentLines.push(theme.paintLine(bodyLine, innerWidth, surfaceBg))
  }

  if (!framed) {
    return [...contentLines, theme.paintLine('', safeWidth, 'Z3')]
  }

  // Frame sheet on cleared reading field (Z3) with 1-cell horizontal margins
  const topPad = theme.paintLine(`${borderGlyph} `, sheetWidth, surfaceBg)
  const framedRows = contentLines.map((row) =>
    theme.paintLine(`${borderGlyph} ${row}`, sheetWidth, surfaceBg),
  )
  const sheetLines: string[] = [
    theme.paintLine(` ${topPad}`, safeWidth, 'Z3'),
    ...framedRows.map((row) => theme.paintLine(` ${row}`, safeWidth, 'Z3')),
    theme.paintLine(` ${topPad}`, safeWidth, 'Z3'),
    theme.paintLine('', safeWidth, 'Z3'),
  ]
  return sheetLines
}

function renderEmptySheet(
  heading: string,
  guidance: string,
  width: number,
  theme: ExposureTheme,
  summaryLine?: string,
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
  if (summaryLine !== undefined && summaryLine.length > 0) {
    for (const wrapped of wrapTextWithAnsi(theme.style(summaryLine, 'Z9'), proseWidth)) {
      lines.push(theme.paintLine(`${indent}${wrapped}`, safeWidth, 'Z3'))
    }
  }
  for (const wrapped of wrapTextWithAnsi(theme.style(guidance, 'Z8'), proseWidth)) {
    lines.push(theme.paintLine(`${indent}${wrapped}`, safeWidth, 'Z3'))
  }
  lines.push(theme.paintLine('', safeWidth, 'Z3'))
  return lines
}

function resolveScopedChannelLabel(selectedAgent: AgentNodeView | undefined): string {
  if (!selectedAgent) {
    return '#global'
  }
  if (selectedAgent.scopedChannelName && selectedAgent.scopedChannelName.trim().length > 0) {
    return selectedAgent.scopedChannelName.trim()
  }
  if (selectedAgent.parentId !== null) {
    return `#cohort-${selectedAgent.parentId}`
  }
  return '#root'
}

function renderChannelBannerLine(
  selectedAgent: AgentNodeView | undefined,
  theme: ExposureTheme,
  safeWidth: number,
): string {
  const agentBanner = selectedAgent
    ? `${theme.style('CHANNEL', 'Z8')} · ${theme.style(selectedAgent.id, 'Z10', undefined, { bold: true })} ${theme.style(`[${selectedAgent.harness}]`, 'Z8')} ${theme.style(selectedAgent.hypothesis, 'Z9')}`
    : `${theme.style('CHANNEL', 'Z8')} · ${theme.style('#global', 'Z10', undefined, { bold: true })}`
  return theme.paintLine(` ${agentBanner}`, safeWidth, 'Z2')
}

export class ChannelHeaderStripComponent implements Component {
  private selectedAgent: AgentNodeView | undefined
  private readonly theme: ExposureTheme
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(selectedAgent: AgentNodeView | undefined, theme: ExposureTheme) {
    this.selectedAgent = selectedAgent
    this.theme = theme
  }

  setAgent(selectedAgent: AgentNodeView | undefined): void {
    if (this.selectedAgent === selectedAgent) {
      return
    }
    this.selectedAgent = selectedAgent
    this.invalidate()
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
    this.cachedWidth = safeWidth
    this.cachedLines = [renderChannelBannerLine(this.selectedAgent, this.theme, safeWidth)]
    return this.cachedLines
  }
}

export interface ChannelInspectorViewOptions {
  readonly includeHeader?: boolean
  readonly getMinRows?: () => number
  readonly nowMs?: () => number
  readonly onJumpToStream?: () => void
}

export class ChannelInspectorView implements Component {
  private state: ExposureState
  private selectedAgent: AgentNodeView | undefined
  private readonly theme: ExposureTheme
  private readonly includeHeader: boolean
  private readonly getMinRows: (() => number) | undefined
  private readonly nowMs: () => number
  private readonly onJumpToStream: (() => void) | undefined
  private streamJumpHits: readonly HitSpan<'stream'>[] = []
  private cachedWidth: number | undefined
  private cachedMinRows: number | undefined
  private cachedWorkingKey: string | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    state: ExposureState,
    selectedAgent: AgentNodeView | undefined,
    theme: ExposureTheme,
    options: ChannelInspectorViewOptions = {},
  ) {
    this.state = state
    this.selectedAgent = selectedAgent
    this.theme = theme
    this.includeHeader = options.includeHeader ?? true
    this.getMinRows = options.getMinRows
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.onJumpToStream = options.onJumpToStream
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!isLeftClick(event) || findHitAt(this.streamJumpHits, event.x, event.y) === undefined) {
      return undefined
    }
    this.onJumpToStream?.()
    return mouseHandled()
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

    const { theme, state, selectedAgent } = this
    const lines: string[] = []

    if (this.includeHeader) {
      lines.push(renderChannelBannerLine(selectedAgent, theme, safeWidth))
    }
    lines.push(theme.paintLine('', safeWidth, 'Z3'))

    const scopedId = selectedAgent?.scopedChannelId
    const filtered = state.channelMessages.filter((msg) => {
      if (msg.channelKind === 'global') {
        return true
      }
      if (!selectedAgent) {
        return true
      }
      if (scopedId && msg.channelId === scopedId) {
        return true
      }
      return msg.agentId === selectedAgent.id
    })

    if (filtered.length === 0) {
      const channelLabel = resolveScopedChannelLabel(selectedAgent)
      const crossTabParts: string[] = []
      if (state.findings.length > 0) {
        crossTabParts.push(`${String(state.findings.length)} in [2] #findings`)
      }
      if (state.deadEnds.length > 0) {
        crossTabParts.push(`${String(state.deadEnds.length)} in [3] #dead-ends`)
      }

      if (crossTabParts.length > 0) {
        const summaryLine = selectedAgent
          ? `No scoped messages in ${channelLabel} yet — ${crossTabParts.join(', ')}.`
          : `No #global messages yet — ${crossTabParts.join(', ')}.`
        const tabHint =
          state.findings.length > 0 && state.deadEnds.length > 0
            ? 'Press [2] or [3] to inspect active boards, or [s] to steer #global or the selected branch.'
            : state.findings.length > 0
              ? 'Press [2] to inspect #findings, or [s] to steer #global or the selected branch.'
              : 'Press [3] to inspect #dead-ends, or [s] to steer #global or the selected branch.'
        lines.push(
          ...renderEmptySheet('Awaiting cohort dialogue', tabHint, safeWidth, theme, summaryLine),
        )
      } else {
        const emptyGuidance = selectedAgent
          ? `No scoped messages in ${channelLabel} or #global yet. Press [s] to steer #global or the selected branch.`
          : 'No scoped channel or #global messages yet. Press [s] to steer #global or the selected branch.'
        lines.push(...renderEmptySheet('Awaiting cohort dialogue', emptyGuidance, safeWidth, theme))
      }
    } else {
      for (const message of filtered) {
        lines.push(...renderSheetLines(message, safeWidth, theme))
      }
    }

    const jumpHits: HitSpan<'stream'>[] = []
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
        findPlainTextSpan<'stream'>(
          workingLine,
          '[4] Stream to watch live',
          'stream',
          workingRow,
        ) ?? findPlainTextSpan<'stream'>(workingLine, '[4] Stream', 'stream', workingRow)
      if (jumpSpan) {
        jumpHits.push(jumpSpan)
      }
      lines.push(theme.paintLine('', safeWidth, 'Z3'))
    }

    padLinesToMinRows(lines, minRows, safeWidth, theme, 'Z3')

    this.streamJumpHits = jumpHits
    this.cachedWidth = safeWidth
    this.cachedMinRows = minRows
    this.cachedWorkingKey = workingKey
    this.cachedLines = lines
    return lines
  }
}

export class FindingsInspectorView implements Component {
  private state: ExposureState
  private readonly theme: ExposureTheme
  private readonly getMinRows: (() => number) | undefined
  private cachedWidth: number | undefined
  private cachedMinRows: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(state: ExposureState, theme: ExposureTheme, getMinRows?: () => number) {
    this.state = state
    this.theme = theme
    this.getMinRows = getMinRows
  }

  setState(state: ExposureState): void {
    if (this.state === state) {
      return
    }
    this.state = state
    this.invalidate()
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedMinRows = undefined
    this.cachedLines = undefined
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

    const { theme, state } = this
    const lines: string[] = []

    const legend =
      safeWidth >= 72
        ? `${theme.style('GLYPHS:', 'Z8')} ${theme.hatch('queued')} queued · ${theme.hatch('sleeping')} sleep · ${theme.hatch('running')} run · ${theme.hatch('leading')} done/lead · ${theme.hatch('conflict')} conflict`
        : `${theme.hatch('queued')} q · ${theme.hatch('sleeping')} slp · ${theme.hatch('running')} run · ${theme.hatch('leading')} lead · ${theme.hatch('conflict')} fail`
    lines.push(theme.paintLine(` ${legend}`, safeWidth, 'Z2'))
    lines.push(theme.paintLine('', safeWidth, 'Z3'))

    if (state.findings.length === 0) {
      lines.push(
        ...renderEmptySheet(
          'No verified #findings yet',
          'Distilled breakthroughs, verified evidence, and specialist deliverables posted by active branches will accumulate here.',
          safeWidth,
          theme,
        ),
      )
    } else {
      for (const finding of state.findings) {
        lines.push(...renderSheetLines(finding, safeWidth, theme))
      }
    }

    padLinesToMinRows(lines, minRows, safeWidth, theme, 'Z3')

    this.cachedWidth = safeWidth
    this.cachedMinRows = minRows
    this.cachedLines = lines
    return lines
  }
}

export class DeadEndsInspectorView implements Component {
  private state: ExposureState
  private readonly theme: ExposureTheme
  private readonly getMinRows: (() => number) | undefined
  private cachedWidth: number | undefined
  private cachedMinRows: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(state: ExposureState, theme: ExposureTheme, getMinRows?: () => number) {
    this.state = state
    this.theme = theme
    this.getMinRows = getMinRows
  }

  setState(state: ExposureState): void {
    if (this.state === state) {
      return
    }
    this.state = state
    this.invalidate()
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedMinRows = undefined
    this.cachedLines = undefined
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

    const { theme, state } = this
    const lines: string[] = [theme.paintLine('', safeWidth, 'Z3')]

    if (state.deadEnds.length === 0) {
      lines.push(
        ...renderEmptySheet(
          'No #dead-ends recorded',
          'Refuted approaches, failed hypotheses, and pruned branches are logged here so sibling and child cohorts never repeat wasted work.',
          safeWidth,
          theme,
        ),
      )
    } else {
      for (const entry of state.deadEnds) {
        lines.push(...renderSheetLines({ ...entry, isConflict: true }, safeWidth, theme))
      }
    }

    padLinesToMinRows(lines, minRows, safeWidth, theme, 'Z3')

    this.cachedWidth = safeWidth
    this.cachedMinRows = minRows
    this.cachedLines = lines
    return lines
  }
}

export interface InspectorPaneCallbacks {
  readonly onSelectPane: (pane: NarrowPane) => void
  readonly onToggleStreamVerbose?: () => void
  readonly onResultAction?: (action: ResultFooterAction) => void
  readonly getMinBodyRows?: () => number
  readonly nowMs?: () => number
}

export function createClickableTabBar(
  tabBar: InspectorTabBarComponent,
  onSelectPane: (pane: NarrowPane) => void,
): MouseRegion {
  return new MouseRegion(tabBar, (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
    if (event.type !== 'click' || event.button !== 'left' || event.y !== 0) {
      return undefined
    }
    const clicked = tabBar.getTabAtColumn(event.x)
    if (!clicked) {
      return undefined
    }
    onSelectPane(clicked)
    return { handled: true, render: true }
  })
}

export class InspectorPane {
  readonly tabBar: InspectorTabBarComponent
  readonly mediumTabBar: InspectorTabBarComponent | undefined
  readonly channelHeader: ChannelHeaderStripComponent
  readonly streamHeader: StreamHeaderStripComponent
  readonly streamActivityFooter: StreamActivityFooterComponent
  readonly channelView: ChannelInspectorView
  readonly findingsView: FindingsInspectorView
  readonly deadEndsView: DeadEndsInspectorView
  readonly streamView: StreamInspectorView
  readonly resultView: ResultInspectorView
  readonly resultFooter: ResultFooterStripComponent

  readonly channelScroll: ScrollView
  readonly channelContainer: VStack
  readonly findingsScroll: ScrollView
  readonly deadEndsScroll: ScrollView
  readonly streamScroll: ScrollView
  readonly streamContainer: VStack
  readonly resultScroll: ScrollView
  readonly resultContainer: VStack

  readonly container: VStack
  readonly mediumContainer: VStack | undefined
  private activeTab: InspectorTab

  constructor(
    state: ExposureState,
    selectedAgent: AgentNodeView | undefined,
    activeTab: InspectorTab,
    unread: InspectorUnreadCounts,
    theme: ExposureTheme,
    callbacks: InspectorPaneCallbacks,
    mode: ViewportBreakpoint = 'wide',
  ) {
    this.activeTab = activeTab
    const showResultTab = hasResultTab(state)
    this.tabBar = new InspectorTabBarComponent(activeTab, unread, theme, mode, showResultTab)
    const clickableTabs = createClickableTabBar(this.tabBar, callbacks.onSelectPane)
    const getBodyRows = callbacks.getMinBodyRows
    const getSubRows = getBodyRows ? () => Math.max(0, getBodyRows() - 1) : undefined
    const nowMs = callbacks.nowMs ?? (() => Date.now())

    this.channelHeader = new ChannelHeaderStripComponent(selectedAgent, theme)
    this.streamHeader = new StreamHeaderStripComponent(
      state,
      selectedAgent,
      theme,
      callbacks.onToggleStreamVerbose,
    )
    this.streamActivityFooter = new StreamActivityFooterComponent(
      state,
      selectedAgent,
      theme,
      nowMs,
    )
    const getStreamSubRows = getBodyRows
      ? () => Math.max(0, getBodyRows() - (this.streamActivityFooter.isVisible() ? 2 : 1))
      : undefined
    this.channelView = new ChannelInspectorView(state, selectedAgent, theme, {
      includeHeader: false,
      nowMs,
      onJumpToStream: () => callbacks.onSelectPane('stream'),
      ...(getSubRows !== undefined ? { getMinRows: getSubRows } : {}),
    })
    this.findingsView = new FindingsInspectorView(state, theme, getBodyRows)
    this.deadEndsView = new DeadEndsInspectorView(state, theme, getBodyRows)
    this.streamView = new StreamInspectorView(state, selectedAgent, theme, {
      includeHeader: false,
      ...(callbacks.onToggleStreamVerbose !== undefined
        ? { onToggleVerbose: callbacks.onToggleStreamVerbose }
        : {}),
      ...(getStreamSubRows !== undefined ? { getMinRows: getStreamSubRows } : {}),
    })
    this.resultView = new ResultInspectorView(state, theme, getSubRows)
    this.resultFooter = new ResultFooterStripComponent(state, theme, mode, callbacks.onResultAction)

    const scrollbarTrackStyle = (text: string): string => theme.style(text, 'Z5')
    const scrollbarThumbStyle = (text: string): string => theme.style(text, 'Z8')

    this.channelScroll = new ScrollView(this.channelView, {
      follow: 'end',
      primary: true,
      overscroll: 'chain',
      scrollbar: 'auto',
      scrollbarTrackStyle,
      scrollbarThumbStyle,
    })
    this.channelContainer = new VStack([
      { component: this.channelHeader, basis: 1, minSize: 1, maxSize: 1 },
      { component: this.channelScroll, basis: 0, grow: 1, minSize: 1 },
    ])
    this.findingsScroll = new ScrollView(this.findingsView, {
      follow: 'none',
      primary: true,
      overscroll: 'chain',
      scrollbar: 'auto',
      scrollbarTrackStyle,
      scrollbarThumbStyle,
    })
    this.deadEndsScroll = new ScrollView(this.deadEndsView, {
      follow: 'none',
      primary: true,
      overscroll: 'chain',
      scrollbar: 'auto',
      scrollbarTrackStyle,
      scrollbarThumbStyle,
    })
    this.streamScroll = new ScrollView(this.streamView, {
      follow: 'end',
      primary: true,
      overscroll: 'chain',
      scrollbar: 'auto',
      scrollbarTrackStyle,
      scrollbarThumbStyle,
    })
    this.streamContainer = new VStack([
      { component: this.streamHeader, basis: 1, minSize: 1, maxSize: 1 },
      { component: this.streamScroll, basis: 0, grow: 1, minSize: 1 },
      {
        component: this.streamActivityFooter,
        basis: 1,
        minSize: 1,
        maxSize: 1,
        visible: () => this.streamActivityFooter.isVisible(),
      },
    ])
    this.resultScroll = new ScrollView(this.resultView, {
      follow: 'none',
      primary: true,
      overscroll: 'chain',
      scrollbar: 'auto',
      scrollbarTrackStyle,
      scrollbarThumbStyle,
    })
    this.resultContainer = new VStack([
      {
        component: this.resultScroll,
        basis: 0,
        grow: 1,
        minSize: 1,
      },
      {
        component: this.resultFooter,
        basis: 1,
        minSize: 1,
        maxSize: 1,
      },
    ])

    const buildPaneContainer = (tabHeader: MouseRegion): VStack =>
      new VStack([
        { component: tabHeader, basis: 2, minSize: 2, maxSize: 2 },
        {
          component: this.channelContainer,
          basis: 0,
          grow: 1,
          minSize: 1,
          visible: () => this.activeTab === 'channel',
        },
        {
          component: this.findingsScroll,
          basis: 0,
          grow: 1,
          minSize: 1,
          visible: () => this.activeTab === 'findings',
        },
        {
          component: this.deadEndsScroll,
          basis: 0,
          grow: 1,
          minSize: 1,
          visible: () => this.activeTab === 'dead-ends',
        },
        {
          component: this.streamContainer,
          basis: 0,
          grow: 1,
          minSize: 1,
          visible: () => this.activeTab === 'stream',
        },
        {
          component: this.resultContainer,
          basis: 0,
          grow: 1,
          minSize: 1,
          visible: () => this.activeTab === 'result',
        },
      ])

    this.container = buildPaneContainer(clickableTabs)

    if (mode === 'wide') {
      this.mediumTabBar = new InspectorTabBarComponent(
        activeTab,
        unread,
        theme,
        'medium',
        showResultTab,
      )
      const clickableMediumTabs = createClickableTabBar(this.mediumTabBar, callbacks.onSelectPane)
      this.mediumContainer = buildPaneContainer(clickableMediumTabs)
    }
  }

  getActiveScrollView(): ScrollView {
    switch (this.activeTab) {
      case 'channel':
        return this.channelScroll
      case 'findings':
        return this.findingsScroll
      case 'dead-ends':
        return this.deadEndsScroll
      case 'result':
        return this.resultScroll
      case 'stream':
      default:
        return this.streamScroll
    }
  }

  setStreamVerbose(verbose: boolean): void {
    this.streamHeader.setVerbose(verbose)
    this.streamView.setVerbose(verbose)
  }

  invalidateBodies(): void {
    this.channelView.invalidate()
    this.findingsView.invalidate()
    this.deadEndsView.invalidate()
    this.streamView.invalidate()
    this.streamActivityFooter.invalidate()
    this.resultView.invalidate()
  }

  refreshLiveActivity(): boolean {
    const streamChanged = this.streamActivityFooter.refreshClock()
    const channelChanged = this.channelView.refreshClock()
    return streamChanged || channelChanged
  }

  update(
    state: ExposureState,
    selectedAgent: AgentNodeView | undefined,
    activeTab: InspectorTab,
    unread: InspectorUnreadCounts,
  ): void {
    this.activeTab = activeTab
    const showResultTab = hasResultTab(state)
    const prevFooterVisible = this.streamActivityFooter.isVisible()
    this.tabBar.update(activeTab, unread, showResultTab)
    this.mediumTabBar?.update(activeTab, unread, showResultTab)
    this.channelHeader.setAgent(selectedAgent)
    this.streamHeader.setState(state, selectedAgent)
    this.streamActivityFooter.setState(state, selectedAgent)
    this.channelView.setState(state, selectedAgent)
    this.findingsView.setState(state)
    this.deadEndsView.setState(state)
    this.streamView.setState(state, selectedAgent)
    if (prevFooterVisible !== this.streamActivityFooter.isVisible()) {
      this.streamView.invalidate()
    }
    this.resultView.setState(state)
    this.resultFooter.setState(state)
  }
}
