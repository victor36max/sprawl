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
import type { ExposureTheme } from './theme'
import {
  type AgentNodeView,
  buildScoreSparkline,
  type ChannelMessageView,
  type ExposureState,
  type InspectorTab,
  type NarrowPane,
  PROSE_MAX_MEASURE,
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
  private readonly isNarrowBar: boolean
  private readonly theme: ExposureTheme
  private spans: TabSpan[] = []
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    activePane: NarrowPane,
    unread: InspectorUnreadCounts,
    theme: ExposureTheme,
    isNarrowBar = false,
  ) {
    this.activePane = activePane
    this.unread = unread
    this.theme = theme
    this.isNarrowBar = isNarrowBar
  }

  update(activePane: NarrowPane, unread: InspectorUnreadCounts): void {
    if (
      this.activePane === activePane &&
      this.unread.channel === unread.channel &&
      this.unread.findings === unread.findings &&
      this.unread.deadEnds === unread.deadEnds &&
      this.unread.stream === unread.stream
    ) {
      return
    }
    this.activePane = activePane
    this.unread = unread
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
        count: this.unread.channel,
      },
      {
        id: 'findings',
        key: '2',
        wideLabel: '#findings',
        mediumLabel: 'Find',
        narrowLabel: 'Find',
        count: this.unread.findings,
      },
      {
        id: 'dead-ends',
        key: '3',
        wideLabel: '#dead-ends',
        mediumLabel: 'Dead',
        narrowLabel: 'Dead',
        count: this.unread.deadEnds,
      },
      {
        id: 'stream',
        key: '4',
        wideLabel: 'Stream',
        mediumLabel: 'Log',
        narrowLabel: 'Log',
        count: this.unread.stream,
      },
    ]
    if (this.isNarrowBar) {
      return [
        {
          id: 'tree',
          key: '0',
          wideLabel: 'Tree',
          mediumLabel: 'Tree',
          narrowLabel: 'Tree',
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
    let wideTotalWidth = 1
    let compactTotalWidth = 1
    for (let index = 0; index < specs.length; index++) {
      const spec = specs[index]
      if (!spec) {
        continue
      }
      if (index > 0) {
        wideTotalWidth += 3
        compactTotalWidth += 2
      }
      const wideCount = spec.count !== undefined && spec.count > 0 ? ` (${String(spec.count)})` : ''
      const compactCount =
        spec.count !== undefined && spec.count > 0 ? `·${String(spec.count)}` : ''
      wideTotalWidth += visibleWidth(`[${spec.key}] ${spec.wideLabel}${wideCount}`)
      compactTotalWidth += visibleWidth(
        `[${spec.key}] ${this.isNarrowBar ? spec.narrowLabel : spec.mediumLabel}${compactCount}`,
      )
    }

    // Medium breakpoint (80–109 cols) allocates 45–74 cols to the right inspector, so < 75 uses
    // compact tab labels; also fall back to compact whenever wide labels exceed safeWidth.
    const compact = this.isNarrowBar || safeWidth < 75 || wideTotalWidth > safeWidth
    const gap = this.isNarrowBar ? 1 : compact ? (compactTotalWidth > safeWidth ? 1 : 2) : 3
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
      const baseName = this.isNarrowBar
        ? spec.narrowLabel
        : compact
          ? spec.mediumLabel
          : spec.wideLabel
      const rawText = `[${spec.key}] ${baseName}${countSuffix}`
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

export class ChannelInspectorView implements Component {
  private state: ExposureState
  private selectedAgent: AgentNodeView | undefined
  private readonly theme: ExposureTheme
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    state: ExposureState,
    selectedAgent: AgentNodeView | undefined,
    theme: ExposureTheme,
  ) {
    this.state = state
    this.selectedAgent = selectedAgent
    this.theme = theme
  }

  setState(state: ExposureState, selectedAgent: AgentNodeView | undefined): void {
    if (this.state === state && this.selectedAgent === selectedAgent) {
      return
    }
    this.state = state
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

    const { theme, state, selectedAgent } = this
    const lines: string[] = []

    const agentBanner = selectedAgent
      ? `${theme.style('CHANNEL', 'Z8')} · ${theme.style(selectedAgent.id, 'Z10', undefined, { bold: true })} ${theme.style(`[${selectedAgent.harness}]`, 'Z8')} ${theme.style(selectedAgent.hypothesis, 'Z9')}`
      : `${theme.style('CHANNEL', 'Z8')} · ${theme.style('#global', 'Z10', undefined, { bold: true })}`
    lines.push(theme.paintLine(` ${agentBanner}`, safeWidth, 'Z2'))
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
      lines.push(
        ...renderEmptySheet(
          'Awaiting cohort dialogue',
          'No scoped channel or #global messages yet. Press [s] to steer #global or the selected branch.',
          safeWidth,
          theme,
        ),
      )
    } else {
      for (const message of filtered) {
        lines.push(...renderSheetLines(message, safeWidth, theme))
      }
    }

    this.cachedWidth = safeWidth
    this.cachedLines = lines
    return lines
  }
}

export class FindingsInspectorView implements Component {
  private state: ExposureState
  private readonly theme: ExposureTheme
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(state: ExposureState, theme: ExposureTheme) {
    this.state = state
    this.theme = theme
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
    this.cachedLines = undefined
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    if (this.cachedLines !== undefined && this.cachedWidth === safeWidth) {
      return this.cachedLines
    }

    const { theme, state } = this
    const lines: string[] = []

    const legend =
      safeWidth >= 68
        ? `${theme.style('GLYPHS:', 'Z8')} ${theme.hatch('queued')} queued · ${theme.hatch('sleeping')} sleep · ${theme.hatch('running')} run · ${theme.hatch('leading')} lead · ${theme.hatch('conflict')} conflict`
        : `${theme.hatch('queued')} q · ${theme.hatch('sleeping')} slp · ${theme.hatch('running')} run · ${theme.hatch('leading')} lead · ${theme.hatch('conflict')} fail`
    lines.push(theme.paintLine(` ${legend}`, safeWidth, 'Z2'))

    if (state.scoreTrajectory && state.scoreTrajectory.length > 0) {
      const sparkline = buildScoreSparkline(state.scoreTrajectory)
      const label = theme.style('TRAJECTORY', 'Z8')
      const curve = theme.style(sparkline, 'FILTRATION', undefined, { bold: true })
      lines.push(theme.alignLeftRight(` ${label}`, `${curve} `, safeWidth, 'Z2'))
    }

    lines.push(theme.paintLine('', safeWidth, 'Z3'))

    if (state.findings.length === 0) {
      lines.push(
        ...renderEmptySheet(
          'No verified #findings yet',
          'Distilled breakthroughs, numeric score jumps, and Critic-approved records posted by active branches will accumulate here.',
          safeWidth,
          theme,
        ),
      )
    } else {
      for (const finding of state.findings) {
        lines.push(...renderSheetLines(finding, safeWidth, theme))
      }
    }

    this.cachedWidth = safeWidth
    this.cachedLines = lines
    return lines
  }
}

export class DeadEndsInspectorView implements Component {
  private state: ExposureState
  private readonly theme: ExposureTheme
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(state: ExposureState, theme: ExposureTheme) {
    this.state = state
    this.theme = theme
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
    this.cachedLines = undefined
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    if (this.cachedLines !== undefined && this.cachedWidth === safeWidth) {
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

    this.cachedWidth = safeWidth
    this.cachedLines = lines
    return lines
  }
}

export class StreamInspectorView implements Component {
  private state: ExposureState
  private selectedAgent: AgentNodeView | undefined
  private readonly theme: ExposureTheme
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    state: ExposureState,
    selectedAgent: AgentNodeView | undefined,
    theme: ExposureTheme,
  ) {
    this.state = state
    this.selectedAgent = selectedAgent
    this.theme = theme
  }

  setState(state: ExposureState, selectedAgent: AgentNodeView | undefined): void {
    if (this.state === state && this.selectedAgent === selectedAgent) {
      return
    }
    this.state = state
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

    const { theme, state, selectedAgent } = this
    const lines: string[] = []

    const agentLabel = selectedAgent
      ? `${theme.style('STREAM', 'Z8')} · ${theme.style(selectedAgent.id, 'Z10', undefined, { bold: true })} ${theme.style(`[${selectedAgent.harness}]`, 'Z8')} · ${theme.style(selectedAgent.status.toUpperCase(), selectedAgent.status === 'failed' ? 'FILTRATION' : 'Z9')}`
      : `${theme.style('STREAM', 'Z8')} · ${theme.style('No agent selected', 'Z7')}`
    lines.push(theme.paintLine(` ${agentLabel}`, safeWidth, 'Z2'))
    lines.push(theme.paintLine('', safeWidth, 'Z3'))

    if (selectedAgent?.status === 'failed') {
      lines.push(
        ...renderSheetLines(
          {
            id: -1,
            channelKind: 'scoped',
            senderLabel: selectedAgent.id,
            harness: selectedAgent.harness,
            badge: '╳╳ FAIL',
            statusTag: `DRIVER ERROR · ${selectedAgent.ageLabel}`,
            highlighted: true,
            isConflict: true,
            title: 'Worker process exited abnormally',
            body: selectedAgent.errorReason ?? 'Driver exited with a non-zero status.',
            createdAt: '',
          },
          safeWidth,
          theme,
        ),
      )
    }

    const filtered = selectedAgent
      ? state.streamEntries.filter((entry) => entry.agentId === selectedAgent.id)
      : state.streamEntries

    if (filtered.length === 0) {
      lines.push(
        ...renderEmptySheet(
          'No raw stream lines yet',
          selectedAgent
            ? `Raw stdout and tool telemetry for ${selectedAgent.id} will stream here on demand.`
            : 'Select a branch to inspect its live CLI output stream.',
          safeWidth,
          theme,
        ),
      )
    } else {
      const textWidth = Math.max(1, safeWidth - (safeWidth >= 3 ? 2 : 0))
      const padLeft = safeWidth >= 3 ? ' ' : ''
      for (const entry of filtered) {
        const tag =
          entry.kind === 'error'
            ? theme.style('ERR', 'FILTRATION', undefined, { bold: true })
            : entry.kind === 'tool'
              ? theme.style('TOOL', 'Z10', undefined, { bold: true })
              : entry.kind === 'system'
                ? theme.style('SYS', 'Z8')
                : theme.style('OUT', 'Z7')
        const prefix = `${theme.style(entry.timestamp, 'Z7')} ${tag} `
        const body =
          entry.kind === 'error' ? theme.style(entry.text, 'Z10') : theme.style(entry.text, 'Z9')
        for (const wrapped of wrapTextWithAnsi(`${prefix}${body}`, textWidth)) {
          lines.push(theme.paintLine(`${padLeft}${wrapped}`, safeWidth, 'Z3'))
        }
      }
      lines.push(theme.paintLine('', safeWidth, 'Z3'))
    }

    this.cachedWidth = safeWidth
    this.cachedLines = lines
    return lines
  }
}

export interface InspectorPaneCallbacks {
  readonly onSelectPane: (pane: NarrowPane) => void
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
  readonly channelView: ChannelInspectorView
  readonly findingsView: FindingsInspectorView
  readonly deadEndsView: DeadEndsInspectorView
  readonly streamView: StreamInspectorView

  readonly channelScroll: ScrollView
  readonly findingsScroll: ScrollView
  readonly deadEndsScroll: ScrollView
  readonly streamScroll: ScrollView

  readonly container: VStack
  private activeTab: InspectorTab

  constructor(
    state: ExposureState,
    selectedAgent: AgentNodeView | undefined,
    activeTab: InspectorTab,
    unread: InspectorUnreadCounts,
    theme: ExposureTheme,
    callbacks: InspectorPaneCallbacks,
    isNarrowBar = false,
  ) {
    this.activeTab = activeTab
    this.tabBar = new InspectorTabBarComponent(activeTab, unread, theme, isNarrowBar)

    const clickableTabs = createClickableTabBar(this.tabBar, callbacks.onSelectPane)

    this.channelView = new ChannelInspectorView(state, selectedAgent, theme)
    this.findingsView = new FindingsInspectorView(state, theme)
    this.deadEndsView = new DeadEndsInspectorView(state, theme)
    this.streamView = new StreamInspectorView(state, selectedAgent, theme)

    const scrollbarTrackStyle = (text: string): string => theme.style(text, 'Z5')
    const scrollbarThumbStyle = (text: string): string => theme.style(text, 'Z7')

    this.channelScroll = new ScrollView(this.channelView, {
      follow: 'end',
      primary: true,
      overscroll: 'chain',
      scrollbar: 'auto',
      scrollbarTrackStyle,
      scrollbarThumbStyle,
    })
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

    this.container = new VStack([
      { component: clickableTabs, basis: 2, minSize: 2, maxSize: 2 },
      {
        component: this.channelScroll,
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
        component: this.streamScroll,
        basis: 0,
        grow: 1,
        minSize: 1,
        visible: () => this.activeTab === 'stream',
      },
    ])
  }

  getActiveScrollView(): ScrollView {
    switch (this.activeTab) {
      case 'channel':
        return this.channelScroll
      case 'findings':
        return this.findingsScroll
      case 'dead-ends':
        return this.deadEndsScroll
      case 'stream':
      default:
        return this.streamScroll
    }
  }

  update(
    state: ExposureState,
    selectedAgent: AgentNodeView | undefined,
    activeTab: InspectorTab,
    unread: InspectorUnreadCounts,
  ): void {
    this.activeTab = activeTab
    this.tabBar.update(activeTab, unread)
    this.channelView.setState(state, selectedAgent)
    this.findingsView.setState(state)
    this.deadEndsView.setState(state)
    this.streamView.setState(state, selectedAgent)
  }
}
