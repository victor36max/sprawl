import {
  type Component,
  truncateToWidth,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { SPRAWL_MARK } from './brand'
import {
  alignLeftRightWithHits,
  findHitAt,
  findPlainTextSpan,
  type HitSegment,
  type HitSpan,
  isLeftClick,
  mouseHandled,
} from './mouse-hit'
import type { ExposureTheme } from './theme'
import {
  canExpandAgent,
  canSteerRun,
  type ExposureState,
  formatCompactTokenCount,
  formatCompactUsageTelemetry,
  getLiveNodeCount,
  hasActivePendingQuestion,
  isCapsReached,
  isTerminalAgentStatus,
  isTerminalRunStatus,
  MEDIUM_BREAKPOINT,
  resolveViewportBreakpoint,
  type UpdateNoticeView,
} from './types'

const MASTHEAD_MIN_ROWS = 24

export function formatTopBarUpdateBadge(
  notice: UpdateNoticeView | null | undefined,
  theme: ExposureTheme,
  variant: 'full' | 'compact',
  reloadEnabled = true,
): string {
  if (notice === null || notice === undefined) {
    return ''
  }
  if (notice.kind === 'staged') {
    if (variant === 'compact') {
      return `${theme.style(`↑v${notice.version}`, reloadEnabled ? 'Z9' : 'Z8')} ${theme.hotkey('U', reloadEnabled)}`
    }
    return `${theme.style(`↑ v${notice.version} ready`, reloadEnabled ? 'Z9' : 'Z8')} ${theme.style('·', 'Z6')} ${theme.hotkey('U', reloadEnabled)} ${theme.style('reload', reloadEnabled ? 'Z9' : 'Z7')}`
  }
  if (variant === 'compact') {
    return theme.style(`↑v${notice.version}`, 'Z8')
  }
  return theme.style(`↑ v${notice.version} available`, 'Z8')
}

export function mastheadRows(width: number, height: number): 1 | 3 {
  return width >= MEDIUM_BREAKPOINT && height >= MASTHEAD_MIN_ROWS ? SPRAWL_MARK.compact.length : 1
}

export function selectMastheadTopRight(
  width: number,
  fullBadge: string,
  compactBadge: string,
): string {
  const topBudget = width - visibleWidth(` ${SPRAWL_MARK.compact[0]}  `) - 1
  if (fullBadge.length > 0 && visibleWidth(fullBadge) <= topBudget) {
    return fullBadge
  }
  if (compactBadge.length > 0 && visibleWidth(compactBadge) <= topBudget) {
    return compactBadge
  }
  return ''
}

export function renderMasthead(
  theme: ExposureTheme,
  width: number,
  rows: 1 | 3,
  title: string,
  status: string,
  badge = '',
  topRight = '',
): readonly string[] {
  const brand = theme.style('SPRAWL', 'Z10', undefined, { bold: true })
  const separator = width < MEDIUM_BREAKPOINT ? ' ' : ` ${theme.style('·', 'Z6')} `
  if (rows === 1) {
    // Drop the run ID before sacrificing the read-only indicator.
    const room = width - visibleWidth(status) - visibleWidth(badge) - 1
    const titleRoom = room - visibleWidth(brand) - visibleWidth(separator) - 1
    const label = titleRoom > 0 ? separator + truncateToWidth(title, titleRoom, '…') : ''
    const left = room >= visibleWidth(brand) + 1 ? ` ${brand}${label}${badge}` : badge.trimStart()
    return [theme.alignLeftRight(left, status, width, 'Z2')]
  }

  const [top, middle, bottom] = SPRAWL_MARK.compact
  const mark = (line: string): string => ` ${theme.style(line, 'Z10')}`
  const prefix = `${mark(middle)}  ${brand}${separator}`
  const heading =
    prefix + truncateToWidth(title, width - visibleWidth(prefix + badge) - 1, '…') + badge
  // A long run ID or busy status line can use the space beside the lower stroke.
  const wrap = visibleWidth(heading) + visibleWidth(status) + 1 > width
  const lowerStatus = wrap
    ? truncateToWidth(status, width - visibleWidth(mark(bottom)) - 2, '…')
    : ''
  const topLine =
    topRight.length > 0
      ? theme.alignLeftRight(mark(top), `${topRight} `, width, 'Z2')
      : theme.paintLine(mark(top), width, 'Z2')
  return [
    topLine,
    theme.alignLeftRight(heading, wrap ? '' : status, width, 'Z2'),
    theme.alignLeftRight(mark(bottom), lowerStatus, width, 'Z2'),
  ]
}

export class TopZoneStripComponent implements Component {
  private state: ExposureState
  private reloadEnabled: boolean
  private readonly theme: ExposureTheme
  private readonly getViewportRows: () => number
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    state: ExposureState,
    theme: ExposureTheme,
    getViewportRows: () => number = () => MASTHEAD_MIN_ROWS,
    reloadEnabled?: boolean,
  ) {
    this.getViewportRows = getViewportRows
    this.state = state
    this.theme = theme
    this.reloadEnabled = reloadEnabled ?? state.readOnly !== true
  }

  setState(state: ExposureState, reloadEnabled?: boolean): void {
    const nextReloadEnabled =
      reloadEnabled !== undefined
        ? reloadEnabled
        : state.readOnly === true
          ? false
          : this.reloadEnabled
    if (this.state === state && this.reloadEnabled === nextReloadEnabled) {
      return
    }
    this.state = state
    this.reloadEnabled = nextReloadEnabled
    this.invalidate()
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const rows = mastheadRows(safeWidth, this.getViewportRows())
    if (this.cachedLines?.length === rows && this.cachedWidth === safeWidth) {
      return this.cachedLines
    }

    const breakpoint = resolveViewportBreakpoint(safeWidth)
    const { state, theme } = this
    const capped = isCapsReached(state)
    const liveNodes = getLiveNodeCount(state)
    const needsInput = hasActivePendingQuestion(state)
    const gauge = theme.slotGauge(state.activeSlots, state.maxConcurrent)
    const slotRatio = `${String(state.activeSlots)}/${String(state.maxConcurrent)}`
    const needsInputPill = needsInput
      ? state.readOnly === true
        ? theme.isNoColor
          ? '[NEEDS INPUT]'
          : theme.style(' NEEDS INPUT ', 'Z10', 'Z5', { bold: true })
        : theme.filtrationPill('NEEDS INPUT')
      : ''
    const capTag = capped ? theme.style('[CAP]', 'Z10', 'Z5', { bold: true }) : ''
    const inspectTag = state.readOnly
      ? ` ${theme.style('[INSPECT]', 'Z10', 'Z5', { bold: true })}`
      : ''
    const effectiveReloadEnabled = this.reloadEnabled && state.readOnly !== true
    const fullUpdateBadge = formatTopBarUpdateBadge(
      state.updateNotice,
      theme,
      'full',
      effectiveReloadEnabled,
    )
    const compactUpdateBadge = formatTopBarUpdateBadge(
      state.updateNotice,
      theme,
      'compact',
      effectiveReloadEnabled,
    )
    const topRight =
      rows === 3 ? selectMastheadTopRight(safeWidth, fullUpdateBadge, compactUpdateBadge) : ''

    const ratio = theme.style(slotRatio, 'Z10', undefined, { bold: true })
    const slots = `${gauge} ${ratio}`
    // Allow status to occupy the bottom row beside the mark, or leave space
    // for the wordmark and read-only badge in a single-row header.
    const budget =
      safeWidth -
      visibleWidth(rows === 3 ? ` ${SPRAWL_MARK.compact[2]}  ` : ` SPRAWL${inspectTag} `)
    let right: string
    if (breakpoint === 'narrow') {
      const compact = (slotText: string, updatePart: string): string =>
        [needsInputPill, updatePart, slotText, capTag].filter(Boolean).join(' ') + ' '
      right = compact(slots, compactUpdateBadge)
      if (visibleWidth(right) > budget) right = compact(ratio, compactUpdateBadge)
      if (visibleWidth(right) > budget && compactUpdateBadge.length > 0) right = compact(slots, '')
      if (visibleWidth(right) > budget) right = compact(ratio, '')
    } else {
      const active = `${theme.style('ACTIVE', 'Z8')} ${slots}`
      const agents = `${theme.style('AGENTS', 'Z8')} ${theme.style(`${String(liveNodes)}/${String(state.maxAgents)}`, 'Z10', undefined, { bold: true })}`
      const depth =
        breakpoint === 'wide'
          ? `${theme.style('DEPTH', 'Z8')} ${theme.style(`${String(state.currentDepth)}/${String(state.maxDepth)}`, 'Z10', undefined, { bold: true })}`
          : ''
      const elapsed = theme.style(state.elapsedLabel, 'Z9')
      const status = (usage: string, gap: string, activity = active, updatePart = ''): string =>
        [
          needsInputPill,
          updatePart,
          activity,
          agents,
          depth,
          theme.style(usage, 'Z9'),
          capTag,
          elapsed,
        ]
          .filter(Boolean)
          .join(gap) + ' '

      const inlineFull = rows === 1 ? fullUpdateBadge : ''
      const inlineCompact = rows === 1 ? compactUpdateBadge : ''
      const telemetry = formatCompactUsageTelemetry(state.usage) ?? ''
      right = status(telemetry, breakpoint === 'wide' ? '   ' : '  ', active, inlineFull)
      if (visibleWidth(right) > budget) right = status(telemetry, ' ', active, inlineFull)
      if (visibleWidth(right) > budget && inlineCompact !== inlineFull) {
        right = status(telemetry, ' ', active, inlineCompact)
      }
      if (visibleWidth(right) > budget && state.usage && state.usage.totalTokens > 0) {
        right = status(
          `${formatCompactTokenCount(state.usage.totalTokens)} tok`,
          ' ',
          active,
          inlineCompact,
        )
      }
      if (visibleWidth(right) > budget) right = status('', ' ', active, inlineCompact)
      if (visibleWidth(right) > budget && inlineCompact.length > 0) {
        right = status('', ' ', active, '')
      }
      if (visibleWidth(right) > budget) right = status('', ' ', slots, '')
    }

    this.cachedWidth = safeWidth
    const title = theme.style(state.runId, breakpoint === 'narrow' ? 'Z9' : 'Z10', undefined, {
      bold: breakpoint === 'wide',
    })
    this.cachedLines = renderMasthead(theme, safeWidth, rows, title, right, inspectTag, topRight)
    return this.cachedLines
  }
}

export type UrgencyBandAction = 'select-agent' | 'steer' | 'expand'

export class UrgencyBandComponent implements Component {
  private state: ExposureState
  private readonly theme: ExposureTheme
  private readonly onAction: ((action: UrgencyBandAction, agentId: string) => void) | undefined
  private hitSpans: readonly HitSpan<UrgencyBandAction>[] = []
  private activeAgentId = ''
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    state: ExposureState,
    theme: ExposureTheme,
    onAction?: (action: UrgencyBandAction, agentId: string) => void,
  ) {
    this.state = state
    this.theme = theme
    this.onAction = onAction
  }

  setState(state: ExposureState): void {
    if (this.state === state) {
      return
    }
    this.state = state
    this.invalidate()
  }

  isActive(): boolean {
    const urgency = this.state.urgency
    if (urgency === undefined || urgency === null) {
      return false
    }
    const target = this.state.agents.find((agent) => agent.id === urgency.agentId)
    if (target !== undefined && isTerminalAgentStatus(target.status)) {
      return false
    }
    return true
  }

  getActionAtColumn(col: number): UrgencyBandAction | undefined {
    return findHitAt(this.hitSpans, col, 0)
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.isActive() || !isLeftClick(event) || event.y !== 0) {
      return undefined
    }
    const action = this.getActionAtColumn(event.x)
    if (!action) {
      return undefined
    }
    this.onAction?.(action, this.activeAgentId)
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

    const urgency = this.state.urgency
    if (!this.isActive() || urgency === undefined || urgency === null) {
      this.hitSpans = []
      this.activeAgentId = ''
      this.cachedWidth = safeWidth
      this.cachedLines = []
      return this.cachedLines
    }

    const { theme, state } = this
    const pillLabel = 'STALLED'
    const agentId = urgency.agentId
    this.activeAgentId = agentId
    const summary = urgency.summary

    const isTerminalStatus = isTerminalRunStatus(state.status)
    const targetAgent = agentId ? state.agents.find((agent) => agent.id === agentId) : undefined
    const canSteer = canSteerRun(state)
    const canExpand = targetAgent
      ? canExpandAgent(state, targetAgent)
      : state.readOnly !== true &&
        !isTerminalStatus &&
        !isCapsReached(state) &&
        getLiveNodeCount(state) < state.maxAgents
    const stallHasNoLiveActions = !canSteer && !canExpand
    const isPassiveBand = state.readOnly === true || stallHasNoLiveActions

    const breakpoint = resolveViewportBreakpoint(safeWidth)
    const passiveStatusHint = isTerminalStatus
      ? breakpoint === 'narrow'
        ? state.status.toUpperCase()
        : `${state.status.toUpperCase()} · Inspect via [1-4]`
      : breakpoint === 'narrow'
        ? 'INSPECT'
        : 'Inspect via [1-4]'
    const defaultActions = state.readOnly
      ? breakpoint === 'narrow'
        ? 'READ-ONLY'
        : 'READ-ONLY · Inspect via [1-4]'
      : stallHasNoLiveActions
        ? passiveStatusHint
        : canExpand
          ? breakpoint === 'narrow'
            ? '[s/x]'
            : '[s] Steer · [x] Expand'
          : breakpoint === 'narrow'
            ? '[s]'
            : '[s] Steer'
    const useCustomHint =
      !isPassiveBand && canExpand && canSteer && urgency.actionsHint !== undefined
    const actionsText = useCustomHint ? (urgency.actionsHint ?? defaultActions) : defaultActions

    const pill = isPassiveBand
      ? theme.isNoColor
        ? `[${pillLabel}]`
        : theme.style(` ${pillLabel} `, 'Z10', 'Z5', { bold: true })
      : theme.filtrationPill(pillLabel)

    const leftSegs: HitSegment<UrgencyBandAction>[] = [
      { text: ` ${pill} ` },
      {
        text: theme.style(agentId, 'Z10', undefined, { bold: true }),
        hitId: 'select-agent',
        enabled: agentId.length > 0,
      },
      { text: ` ${theme.style(summary, 'Z9')}` },
    ]

    const rightSegs: HitSegment<UrgencyBandAction>[] = []
    if (isPassiveBand || useCustomHint) {
      rightSegs.push({
        text: isPassiveBand
          ? theme.style(`${actionsText} `, 'Z8')
          : theme.style(`${actionsText} `, 'FILTRATION', undefined, { bold: true }),
      })
    } else if (canExpand && canSteer) {
      if (breakpoint === 'narrow') {
        rightSegs.push(
          { text: theme.style('[s', 'FILTRATION', undefined, { bold: true }), hitId: 'steer' },
          { text: theme.style('/x]', 'FILTRATION', undefined, { bold: true }), hitId: 'expand' },
          { text: theme.style(' ', 'FILTRATION', undefined, { bold: true }) },
        )
      } else {
        rightSegs.push(
          {
            text: theme.style('[s] Steer', 'FILTRATION', undefined, { bold: true }),
            hitId: 'steer',
          },
          { text: theme.style(' · ', 'FILTRATION', undefined, { bold: true }) },
          {
            text: theme.style('[x] Expand', 'FILTRATION', undefined, { bold: true }),
            hitId: 'expand',
          },
          { text: theme.style(' ', 'FILTRATION', undefined, { bold: true }) },
        )
      }
    } else if (canSteer) {
      rightSegs.push(
        {
          text: theme.style(
            breakpoint === 'narrow' ? '[s]' : '[s] Steer',
            'FILTRATION',
            undefined,
            { bold: true },
          ),
          hitId: 'steer',
        },
        { text: theme.style(' ', 'FILTRATION', undefined, { bold: true }) },
      )
    } else if (canExpand) {
      rightSegs.push(
        {
          text: theme.style(
            breakpoint === 'narrow' ? '[x]' : '[x] Expand',
            'FILTRATION',
            undefined,
            { bold: true },
          ),
          hitId: 'expand',
        },
        { text: theme.style(' ', 'FILTRATION', undefined, { bold: true }) },
      )
    }

    const { line, hits } = alignLeftRightWithHits<UrgencyBandAction>({
      theme,
      left: leftSegs,
      right: rightSegs,
      width: safeWidth,
      bgToken: 'GATE_BG',
      row: 0,
    })

    if (useCustomHint) {
      const steerSpan =
        findPlainTextSpan<UrgencyBandAction>(line, '[s] Steer', 'steer', 0) ??
        findPlainTextSpan<UrgencyBandAction>(line, '[s]', 'steer', 0)
      const expandSpan =
        findPlainTextSpan<UrgencyBandAction>(line, '[x] Expand', 'expand', 0) ??
        findPlainTextSpan<UrgencyBandAction>(line, '[x]', 'expand', 0)
      const compactPair =
        steerSpan === undefined && expandSpan === undefined
          ? findPlainTextSpan<UrgencyBandAction>(line, '[s/x]', 'steer', 0)
          : undefined
      if (compactPair) {
        hits.push(
          { id: 'steer', row: 0, start: compactPair.start, end: compactPair.start + 2 },
          { id: 'expand', row: 0, start: compactPair.start + 2, end: compactPair.end },
        )
      } else {
        if (steerSpan) {
          hits.push(steerSpan)
        }
        if (expandSpan) {
          hits.push(expandSpan)
        }
      }
    }

    this.hitSpans = hits
    this.cachedWidth = safeWidth
    this.cachedLines = [line]
    return this.cachedLines
  }
}

export class VerticalDividerComponent implements Component {
  private readonly theme: ExposureTheme
  private readonly getHeight: () => number
  private cachedHeight: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(theme: ExposureTheme, getHeight: () => number) {
    this.theme = theme
    this.getHeight = getHeight
  }

  invalidate(): void {
    this.cachedHeight = undefined
    this.cachedLines = undefined
  }

  render(_width: number): readonly string[] {
    const height = Math.max(1, Math.floor(this.getHeight()))
    if (this.cachedLines !== undefined && this.cachedHeight === height) {
      return this.cachedLines
    }
    const cell = this.theme.style('│', 'Z5', 'Z1')
    this.cachedHeight = height
    this.cachedLines = Array.from({ length: height }, () => cell)
    return this.cachedLines
  }
}
