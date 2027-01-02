import {
  type Component,
  MouseRegion,
  ScrollView,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  VStack,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { getExposureCadenceGlyph } from './exposure-cadence'
import { type ExposureTheme, padLinesToMinRows } from './theme'
import {
  type AgentNodeView,
  buildTreeRows,
  type ExposureState,
  type FlattenedTreeRow,
  formatCompactTokenCount,
  isTerminalAgentStatus,
  isTerminalRunStatus,
} from './types'

const WIDE_TREE_TOKEN_MIN_WIDTH = 44

function getAgentTotalTokens(agent: AgentNodeView): number {
  if (agent.totalTokens !== undefined && Number.isFinite(agent.totalTokens)) {
    return Math.max(0, Math.round(agent.totalTokens))
  }
  const tokensIn =
    agent.tokensIn !== undefined && Number.isFinite(agent.tokensIn)
      ? Math.max(0, agent.tokensIn)
      : 0
  const tokensOut =
    agent.tokensOut !== undefined && Number.isFinite(agent.tokensOut)
      ? Math.max(0, agent.tokensOut)
      : 0
  return Math.round(tokensIn + tokensOut)
}

/**
 * Formats a compact neutral role marker (`[exp]`, `[fals]`, `[syn]`) for child Lineage rows.
 * By default omits `[exp]` on explorer rows and omits markers on root depth-0 rows to keep
 * standard rows uncluttered.
 */
export function formatAgentRoleMarker(
  agent: Pick<AgentNodeView, 'depth' | 'specialization'>,
  options: { readonly includeExplorer?: boolean } = {},
): string {
  if (agent.depth <= 0 || agent.specialization === undefined) {
    return ''
  }
  switch (agent.specialization) {
    case 'falsifier':
      return '[fals]'
    case 'synthesizer':
      return '[syn]'
    case 'explorer':
      return options.includeExplorer === true ? '[exp]' : ''
    default:
      return ''
  }
}

export interface LineageTreeCallbacks {
  readonly onSelectAgent: (agentId: string) => void
  readonly getMinRows?: () => number
}

export class LineageTreeHeaderComponent implements Component {
  private readonly theme: ExposureTheme
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(theme: ExposureTheme) {
    this.theme = theme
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

    const compact = safeWidth <= 36
    const showTokens = safeWidth >= WIDE_TREE_TOKEN_MIN_WIDTH
    const left = this.theme.style(compact ? 'AGENTS' : ' AGENT TREE', 'Z8')
    const right = this.theme.style(
      compact ? 'ST · AGE' : showTokens ? 'TOK · STATUS · AGE ' : 'STATUS · AGE ',
      'Z8',
    )
    const headerRow = this.theme.alignLeftRight(left, right, safeWidth, 'Z1')
    const ruleRow = this.theme.paintLine(
      this.theme.style('─'.repeat(safeWidth), 'Z5'),
      safeWidth,
      'Z1',
    )

    this.cachedWidth = safeWidth
    this.cachedLines = [headerRow, ruleRow]
    return this.cachedLines
  }
}

export class LineageTreeRowsComponent implements Component {
  private state: ExposureState
  private selectedAgentId: string | undefined
  private cadenceFrame: number | undefined
  private readonly theme: ExposureTheme
  private readonly getMinRows: (() => number) | undefined
  private rows: readonly FlattenedTreeRow[]
  private cachedWidth: number | undefined
  private cachedMinRows: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    state: ExposureState,
    selectedAgentId: string | undefined,
    theme: ExposureTheme,
    getMinRows?: () => number,
  ) {
    this.state = state
    this.selectedAgentId = selectedAgentId
    this.theme = theme
    this.getMinRows = getMinRows
    this.rows = buildTreeRows(state.agents)
  }

  setState(state: ExposureState, selectedAgentId: string | undefined): void {
    const sameState = this.state === state
    const sameSelection = this.selectedAgentId === selectedAgentId
    if (sameState && sameSelection) {
      return
    }
    this.state = state
    this.selectedAgentId = selectedAgentId
    if (!sameState) {
      this.rows = buildTreeRows(state.agents)
    }
    this.invalidate()
  }

  setCadenceFrame(frame: number | undefined): boolean {
    if (this.cadenceFrame === frame) {
      return false
    }
    this.cadenceFrame = frame
    const hasAnimatedRow = this.rows.some(
      (row) => row.agent.status === 'running' && !this.isEffectivelyStalled(row.agent),
    )
    if (hasAnimatedRow) {
      this.invalidate()
      return true
    }
    return false
  }

  getRows(): readonly FlattenedTreeRow[] {
    return this.rows
  }

  getAgentAtRow(rowIndex: number): string | undefined {
    return this.rows[rowIndex]?.agent.id
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedMinRows = undefined
    this.cachedLines = undefined
  }

  private isEffectivelyStalled(agent: FlattenedTreeRow['agent']): boolean {
    return agent.isStalled === true && !isTerminalAgentStatus(agent.status)
  }

  private formatRightGutter(row: FlattenedTreeRow, compact: boolean, showTokens: boolean): string {
    const { agent } = row
    const { theme } = this

    if (this.isEffectivelyStalled(agent)) {
      const spawnText =
        agent.stallSpawnCount !== undefined
          ? compact
            ? `╳╳ STALL→N=${String(agent.stallSpawnCount)}`
            : `╳╳ STALL → SPAWNING N=${String(agent.stallSpawnCount)}`
          : '╳╳ STALL'
      return theme.style(spawnText, 'FILTRATION', undefined, { bold: true })
    }

    if (agent.needsInput === true && !isTerminalAgentStatus(agent.status)) {
      const label = theme.isNoColor ? '[NEEDS INPUT]' : 'NEEDS INPUT'
      const token =
        this.state.readOnly === true || isTerminalRunStatus(this.state.status)
          ? 'Z10'
          : 'FILTRATION'
      return theme.style(label, token, undefined, { bold: true })
    }

    const totalTokens = showTokens ? getAgentTotalTokens(agent) : 0
    const tokenPrefix =
      totalTokens > 0
        ? `${theme.style(
            formatCompactTokenCount(totalTokens),
            row.isStruck ? 'Z7' : 'Z8',
            undefined,
            row.isStruck ? { strikethrough: true } : {},
          )}${theme.style(' · ', row.isStruck ? 'Z7' : 'Z6', undefined, row.isStruck ? { strikethrough: true } : {})}`
        : ''

    if (agent.status === 'failed') {
      const label = compact ? 'FAIL' : `FAIL · ${agent.ageLabel}`
      return `${tokenPrefix}${theme.style(label, 'Z7', undefined, { bold: true })}`
    }

    const statusLabel =
      agent.status === 'sleeping'
        ? 'sleep'
        : agent.status === 'queued'
          ? 'queue'
          : agent.status === 'pruned'
            ? 'pruned'
            : agent.status === 'cancelled'
              ? 'cancel'
              : agent.status === 'completed'
                ? 'done'
                : 'run'

    const combined = `${statusLabel} · ${agent.ageLabel}`

    if (row.isStruck) {
      return `${tokenPrefix}${theme.style(combined, 'Z7', undefined, { strikethrough: true })}`
    }
    const isWaiting = agent.status === 'sleeping' || agent.status === 'queued'
    const styledStatus = agent.isLeading
      ? theme.style(combined, 'Z10', undefined, { bold: true })
      : isWaiting
        ? theme.style(combined, 'Z8')
        : theme.style(combined, 'Z9')

    const statusWithTokens = `${tokenPrefix}${styledStatus}`

    if (isWaiting) {
      const unreadMentions = agent.unreadMentions ?? 0
      if (unreadMentions > 0) {
        const mentionLabel = unreadMentions === 1 ? '@' : `@${String(unreadMentions)}`
        const mentionToken =
          this.state.readOnly === true || isTerminalRunStatus(this.state.status)
            ? 'Z10'
            : 'FILTRATION'
        const styledMention = theme.style(mentionLabel, mentionToken, undefined, { bold: true })
        return `${styledMention} ${statusWithTokens}`
      }
    }
    return statusWithTokens
  }

  private renderRow(row: FlattenedTreeRow, width: number): string {
    const { agent, prefix, hatchState, isDimmed, isStruck } = row
    const { theme } = this
    const isSelected = agent.id === this.selectedAgentId
    const compact = width <= 36
    const showTokens = width >= WIDE_TREE_TOKEN_MIN_WIDTH
    const rowBg = isSelected ? 'Z5' : 'Z1'

    const marker = isSelected ? theme.style('▎', 'FILTRATION', undefined, { bold: true }) : ' '
    const styledPrefix = prefix.length > 0 ? theme.style(prefix, 'Z6') : ''
    const isPulsingRunning =
      this.cadenceFrame !== undefined &&
      agent.status === 'running' &&
      !this.isEffectivelyStalled(agent)
    const hatch = theme.hatch(
      hatchState,
      isSelected && (hatchState === 'leading' || this.isEffectivelyStalled(agent)),
      isPulsingRunning ? getExposureCadenceGlyph(this.cadenceFrame ?? 0) : undefined,
    )
    const rightGutter = this.formatRightGutter(row, compact, showTokens)
    const paddedRight = compact ? rightGutter : `${rightGutter} `
    const rightWidth = visibleWidth(paddedRight)

    const fixedLeft = `${marker}${styledPrefix}${hatch} `
    const fixedLeftWidth = visibleWidth(fixedLeft)
    const availableForLabel = Math.max(4, width - fixedLeftWidth - rightWidth - 1)

    const badge = compact ? '' : ` [${agent.harness}]`
    const badgeWidth = visibleWidth(badge)
    const roleMarker = formatAgentRoleMarker(agent)

    const styleLabelText = (text: string): string =>
      isStruck
        ? theme.style(text, 'Z7', undefined, { strikethrough: true })
        : isDimmed
          ? theme.style(text, 'Z7')
          : isSelected
            ? theme.style(text, 'Z10', undefined, { bold: true })
            : agent.isLeading
              ? theme.style(text, 'Z10')
              : theme.style(text, 'Z9')

    let styledLabel: string
    if (roleMarker.length > 0) {
      const idPrefix = `${agent.id} `
      const idPrefixWidth = visibleWidth(idPrefix)
      const roleWidth = visibleWidth(roleMarker)
      if (availableForLabel >= idPrefixWidth + roleWidth) {
        const useBadge =
          badge.length > 0 && availableForLabel > idPrefixWidth + roleWidth + badgeWidth + 2
        const reservedSuffixWidth = useBadge ? badgeWidth : 0
        const remainingForHyp = availableForLabel - idPrefixWidth - roleWidth - reservedSuffixWidth
        const hypSegment =
          remainingForHyp >= 2
            ? truncateToWidth(` ${agent.hypothesis}`, remainingForHyp, '…', false)
            : ''
        const styledRoleMarker = isStruck
          ? theme.style(roleMarker, 'Z7', undefined, { strikethrough: true })
          : isDimmed
            ? theme.style(roleMarker, 'Z7')
            : theme.style(roleMarker, 'Z8')
        const styledBadge = useBadge ? styleLabelText(badge) : ''
        styledLabel = `${styleLabelText(idPrefix)}${styledRoleMarker}${styleLabelText(hypSegment)}${styledBadge}`
      } else {
        styledLabel = styleLabelText(
          truncateToWidth(
            `${agent.id} ${roleMarker} ${agent.hypothesis}${badge}`,
            availableForLabel,
            '…',
            false,
          ),
        )
      }
    } else {
      const rawIdAndHyp = `${agent.id} ${agent.hypothesis}`
      const fittedText =
        badge.length > 0 && availableForLabel > badgeWidth + 4
          ? `${truncateToWidth(rawIdAndHyp, availableForLabel - badgeWidth, '…', false)}${badge}`
          : truncateToWidth(`${rawIdAndHyp}${badge}`, availableForLabel, '…', false)
      styledLabel = styleLabelText(fittedText)
    }

    return theme.alignLeftRight(`${fixedLeft}${styledLabel}`, paddedRight, width, rowBg)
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

    if (this.rows.length === 0) {
      const emptyLines = [
        this.theme.paintLine(
          `${this.theme.hatch('queued')} ${this.theme.style('Booting Lead agent…', 'Z8')}`,
          safeWidth,
          'Z1',
        ),
      ]
      padLinesToMinRows(emptyLines, minRows, safeWidth, this.theme, 'Z1')
      this.cachedWidth = safeWidth
      this.cachedMinRows = minRows
      this.cachedLines = emptyLines
      return this.cachedLines
    }

    const lines = this.rows.map((row) => this.renderRow(row, safeWidth))
    padLinesToMinRows(lines, minRows, safeWidth, this.theme, 'Z1')
    this.cachedWidth = safeWidth
    this.cachedMinRows = minRows
    this.cachedLines = lines
    return lines
  }
}

export class LineageTreePane {
  readonly header: LineageTreeHeaderComponent
  readonly list: LineageTreeRowsComponent
  readonly scrollView: ScrollView
  readonly container: VStack

  constructor(
    state: ExposureState,
    selectedAgentId: string | undefined,
    theme: ExposureTheme,
    callbacks: LineageTreeCallbacks,
  ) {
    this.header = new LineageTreeHeaderComponent(theme)
    this.list = new LineageTreeRowsComponent(state, selectedAgentId, theme, callbacks.getMinRows)

    const clickableList = new MouseRegion(
      this.list,
      (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
        if (event.type !== 'click' || event.button !== 'left') {
          return undefined
        }
        const clickedId = this.list.getAgentAtRow(event.y)
        if (!clickedId) {
          return undefined
        }
        callbacks.onSelectAgent(clickedId)
        return { handled: true, render: true }
      },
    )

    this.scrollView = new ScrollView(clickableList, {
      follow: 'none',
      primary: false,
      overscroll: 'chain',
      scrollbar: 'auto',
      scrollbarTrackStyle: (text: string) => theme.style(text, 'Z5'),
      scrollbarThumbStyle: (text: string) => theme.style(text, 'Z8'),
    })

    this.container = new VStack([
      { component: this.header, basis: 2, minSize: 2, maxSize: 2 },
      { component: this.scrollView, basis: 0, grow: 1, minSize: 1 },
    ])
  }

  setState(state: ExposureState, selectedAgentId: string | undefined): void {
    this.list.setState(state, selectedAgentId)
  }

  setCadenceFrame(frame: number | undefined): boolean {
    return this.list.setCadenceFrame(frame)
  }

  scrollToAgent(agentId: string): void {
    const rows = this.list.getRows()
    const rowIndex = rows.findIndex((row) => row.agent.id === agentId)
    if (rowIndex === -1) {
      return
    }
    const viewportHeight = this.scrollView.viewportHeight
    if (viewportHeight <= 0) {
      return
    }
    if (rowIndex < this.scrollView.scrollTop) {
      this.scrollView.scrollTo(rowIndex)
    } else if (rowIndex >= this.scrollView.scrollTop + viewportHeight) {
      this.scrollView.scrollTo(rowIndex - viewportHeight + 1)
    }
  }
}
