import {
  type Component,
  truncateToWidth,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
} from '@earendil-works/pi-tui'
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
  resolveViewportBreakpoint,
  type UpdateNoticeView,
} from './types'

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

export class TopZoneStripComponent implements Component {
  private state: ExposureState
  private reloadEnabled: boolean
  private readonly theme: ExposureTheme
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(state: ExposureState, theme: ExposureTheme, reloadEnabled?: boolean) {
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
    if (this.cachedLines !== undefined && this.cachedWidth === safeWidth) {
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
    const capTag = capped ? ` ${theme.style('[CAP]', 'Z10', 'Z5', { bold: true })}` : ''
    const inspectTag = state.readOnly
      ? ` ${theme.style('[INSPECT]', 'Z10', 'Z5', { bold: true })}`
      : ''
    const compactBrand = ` ${theme.style('SPRAWL', 'Z10', undefined, { bold: true })}`
    const usageTelemetry = formatCompactUsageTelemetry(state.usage)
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

    let line: string
    if (breakpoint === 'narrow') {
      const needsInputPrefix = needsInputPill.length > 0 ? `${needsInputPill} ` : ''
      const updatePrefix = compactUpdateBadge.length > 0 ? `${compactUpdateBadge} ` : ''
      const right = `${needsInputPrefix}${updatePrefix}${gauge} ${theme.style(slotRatio, 'Z10', undefined, { bold: true })}${capTag} `
      const left = this.buildLeft(
        `${compactBrand} `,
        compactBrand,
        (runId) => theme.style(runId, 'Z9'),
        inspectTag,
        right,
        safeWidth,
      )
      line = theme.alignLeftRight(left, right, safeWidth, 'Z2')
    } else if (breakpoint === 'medium') {
      const buildMediumRight = (usagePart?: string, updatePart?: string): string => {
        const parts: string[] = []
        if (needsInputPill.length > 0) {
          parts.push(needsInputPill)
        }
        if (updatePart !== undefined && updatePart.length > 0) {
          parts.push(updatePart)
        }
        parts.push(
          `${theme.style('ACTIVE', 'Z8')} ${gauge} ${theme.style(slotRatio, 'Z10', undefined, { bold: true })}`,
          `${theme.style('AGENTS', 'Z8')} ${theme.style(`${String(liveNodes)}/${String(state.maxAgents)}`, 'Z10', undefined, { bold: true })}`,
        )
        if (usagePart !== undefined) {
          parts.push(theme.style(usagePart, 'Z9'))
        }
        if (capped) {
          parts.push(theme.style('[CAP]', 'Z10', 'Z5', { bold: true }))
        }
        parts.push(theme.style(state.elapsedLabel, 'Z9'))
        return `${parts.join('  ')} `
      }
      const chosenUpdate = fullUpdateBadge.length > 0 ? fullUpdateBadge : undefined
      let right = buildMediumRight(usageTelemetry, chosenUpdate)
      if (visibleWidth(right) > safeWidth - 18) {
        const compactTokens =
          state.usage !== undefined && state.usage.totalTokens > 0
            ? `${formatCompactTokenCount(state.usage.totalTokens)} tok`
            : undefined
        const compactUpd = compactUpdateBadge.length > 0 ? compactUpdateBadge : undefined
        const candidates = [
          buildMediumRight(usageTelemetry, compactUpd),
          buildMediumRight(compactTokens, compactUpd),
          buildMediumRight(undefined, compactUpd),
          buildMediumRight(undefined, undefined),
        ]
        right =
          candidates.find((candidate) => visibleWidth(candidate) <= safeWidth - 18) ??
          buildMediumRight(undefined, compactUpd)
      }
      const left = this.buildLeft(
        ` ${theme.zoneSwatch()} ${theme.style('SPRAWL', 'Z10', undefined, { bold: true })} ${theme.style('·', 'Z6')} `,
        compactBrand,
        (runId) => theme.style(runId, 'Z10'),
        inspectTag,
        right,
        safeWidth,
      )
      line = theme.alignLeftRight(left, right, safeWidth, 'Z2')
    } else {
      const buildWideParts = (updatePart: string): string[] => {
        const parts: string[] = []
        if (needsInputPill.length > 0) {
          parts.push(needsInputPill)
        }
        if (updatePart.length > 0) {
          parts.push(updatePart)
        }
        parts.push(
          `${theme.style('ACTIVE', 'Z8')} ${gauge} ${theme.style(slotRatio, 'Z10', undefined, { bold: true })}`,
          `${theme.style('AGENTS', 'Z8')} ${theme.style(`${String(liveNodes)}/${String(state.maxAgents)}`, 'Z10', undefined, { bold: true })}`,
          `${theme.style('DEPTH', 'Z8')} ${theme.style(`${String(state.currentDepth)}/${String(state.maxDepth)}`, 'Z10', undefined, { bold: true })}`,
        )
        if (usageTelemetry !== undefined) {
          parts.push(theme.style(usageTelemetry, 'Z9'))
        }
        if (capped) {
          parts.push(theme.style('[CAP]', 'Z10', 'Z5', { bold: true }))
        }
        parts.push(theme.style(state.elapsedLabel, 'Z9'))
        return parts
      }
      const fullParts = buildWideParts(fullUpdateBadge)
      const wideRight = `${fullParts.join('   ')} `
      const tightRight = `${fullParts.join('  ')} `
      const compactParts = buildWideParts(compactUpdateBadge)
      const right =
        visibleWidth(wideRight) <= safeWidth - 22
          ? wideRight
          : visibleWidth(tightRight) <= safeWidth - 22
            ? tightRight
            : `${compactParts.join('  ')} `
      const left = this.buildLeft(
        ` ${theme.zoneSwatch()}  ${theme.style('SPRAWL', 'Z10', undefined, { bold: true })} ${theme.style('·', 'Z6')} `,
        compactBrand,
        (runId) => theme.style(runId, 'Z10', undefined, { bold: true }),
        inspectTag,
        right,
        safeWidth,
      )
      line = theme.alignLeftRight(left, right, safeWidth, 'Z2')
    }

    this.cachedWidth = safeWidth
    this.cachedLines = [line]
    return this.cachedLines
  }

  private buildLeft(
    prefix: string,
    compactBrand: string,
    runIdStyle: (runId: string) => string,
    inspectTag: string,
    right: string,
    safeWidth: number,
  ): string {
    if (inspectTag.length === 0) {
      return `${prefix}${runIdStyle(this.state.runId)}`
    }
    const maxLeftWidth = Math.max(0, safeWidth - visibleWidth(right) - 1)
    const inspectWidth = visibleWidth(inspectTag)
    const runIdBudget = maxLeftWidth - visibleWidth(prefix) - inspectWidth
    if (runIdBudget >= 1) {
      const fittedRunId = truncateToWidth(this.state.runId, runIdBudget, '…', false)
      return `${prefix}${runIdStyle(fittedRunId)}${inspectTag}`
    }

    const compactBrandWidth = visibleWidth(compactBrand)
    const compactRunIdBudget = maxLeftWidth - compactBrandWidth - 1 - inspectWidth
    if (compactRunIdBudget >= 1) {
      const fittedRunId = truncateToWidth(this.state.runId, compactRunIdBudget, '…', false)
      return `${compactBrand} ${runIdStyle(fittedRunId)}${inspectTag}`
    }
    if (maxLeftWidth >= compactBrandWidth + inspectWidth) {
      return `${compactBrand}${inspectTag}`
    }
    return inspectTag.trimStart()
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
