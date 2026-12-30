import type { Component } from '@earendil-works/pi-tui'
import type { ExposureTheme } from './theme'
import { type ExposureState, isCapsReached, resolveViewportBreakpoint } from './types'

export class TopZoneStripComponent implements Component {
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

    const breakpoint = resolveViewportBreakpoint(safeWidth)
    const { state, theme } = this
    const capped = isCapsReached(state)
    const gauge = theme.slotGauge(state.activeSlots, state.maxConcurrent)
    const slotRatio = `${String(state.activeSlots)}/${String(state.maxConcurrent)}`
    const capTag = capped ? ` ${theme.style('[CAP]', 'Z10', 'Z5', { bold: true })}` : ''
    const inspectTag = state.readOnly
      ? ` ${theme.style('[INSPECT]', 'Z10', 'Z5', { bold: true })}`
      : ''

    let line: string
    if (breakpoint === 'narrow') {
      const left = ` ${theme.style('SPRAWL', 'Z10', undefined, { bold: true })} ${theme.style(state.runId, 'Z9')}${inspectTag}`
      const deltaPart = state.stopDelta
        ? `  ${theme.style(state.stopDelta, 'FILTRATION', undefined, { bold: true })}`
        : ''
      const right = `${gauge} ${theme.style(slotRatio, 'Z10', undefined, { bold: true })}${capTag}${deltaPart} `
      line = theme.alignLeftRight(left, right, safeWidth, 'Z2')
    } else if (breakpoint === 'medium') {
      const left = ` ${theme.zoneSwatch()} ${theme.style('SPRAWL', 'Z10', undefined, { bold: true })} ${theme.style('·', 'Z6')} ${theme.style(state.runId, 'Z10')}${inspectTag}`
      const parts = [
        `${theme.style('SLOTS', 'Z8')} ${gauge} ${theme.style(slotRatio, 'Z10', undefined, { bold: true })}`,
        `${theme.style('NODES', 'Z8')} ${theme.style(`${String(state.totalNodes)}/${String(state.maxAgents)}`, 'Z10', undefined, { bold: true })}`,
      ]
      if (capped) {
        parts.push(theme.style('[CAP]', 'Z10', 'Z5', { bold: true }))
      }
      if (state.stopDelta) {
        parts.push(theme.style(`Δ ${state.stopDelta}`, 'FILTRATION', undefined, { bold: true }))
      }
      parts.push(theme.style(state.elapsedLabel, 'Z9'))
      line = theme.alignLeftRight(left, `${parts.join('  ')} `, safeWidth, 'Z2')
    } else {
      const left = ` ${theme.zoneSwatch()}  ${theme.style('SPRAWL', 'Z10', undefined, { bold: true })} ${theme.style('·', 'Z6')} ${theme.style(state.runId, 'Z10', undefined, { bold: true })}${inspectTag}`
      const parts = [
        `${theme.style('SLOTS', 'Z8')} ${gauge} ${theme.style(slotRatio, 'Z10', undefined, { bold: true })}`,
        `${theme.style('NODES', 'Z8')} ${theme.style(`${String(state.totalNodes)}/${String(state.maxAgents)}`, 'Z10', undefined, { bold: true })}`,
        `${theme.style('DEPTH', 'Z8')} ${theme.style(`${String(state.currentDepth)}/${String(state.maxDepth)}`, 'Z10', undefined, { bold: true })}`,
      ]
      if (capped) {
        parts.push(theme.style('[CAP]', 'Z10', 'Z5', { bold: true }))
      }
      if (state.stopDelta) {
        parts.push(
          theme.style(`STOP Δ ${state.stopDelta}`, 'FILTRATION', undefined, { bold: true }),
        )
      }
      parts.push(theme.style(state.elapsedLabel, 'Z9'))
      line = theme.alignLeftRight(left, `${parts.join('   ')} `, safeWidth, 'Z2')
    }

    this.cachedWidth = safeWidth
    this.cachedLines = [line]
    return this.cachedLines
  }
}

export class UrgencyBandComponent implements Component {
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

  isActive(): boolean {
    return (
      (this.state.urgency !== undefined && this.state.urgency !== null) ||
      (this.state.pendingGate !== undefined && this.state.pendingGate !== null)
    )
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

    if (!this.isActive()) {
      this.cachedWidth = safeWidth
      this.cachedLines = []
      return this.cachedLines
    }

    const { theme, state } = this
    const urgency = state.urgency
    const gate = state.pendingGate
    const isStallOnly = urgency?.kind === 'critical_stall' && !gate

    const pillLabel = isStallOnly ? 'FILTER · STALL' : 'FILTER · GATE'
    const agentId = urgency?.agentId ?? gate?.agentId ?? ''
    const summary =
      urgency?.summary ??
      (gate
        ? `${gate.summary}${gate.deltaLabel ? ` (${gate.deltaLabel})` : ''}. Ready for decision.`
        : '')

    const capped = isCapsReached(state)
    const breakpoint = resolveViewportBreakpoint(safeWidth)
    const defaultActions = state.readOnly
      ? breakpoint === 'narrow'
        ? 'READ-ONLY'
        : 'READ-ONLY · Inspect via [1-4]'
      : isStallOnly
        ? capped
          ? breakpoint === 'narrow'
            ? '[s]'
            : '[s] Steer'
          : breakpoint === 'narrow'
            ? '[s/x]'
            : '[s] Steer · [x] Expand'
        : breakpoint === 'narrow'
          ? '[a/s/e]'
          : '[a] Accept · [s] Steer · [e] Expand'
    const actionsText =
      state.readOnly || (isStallOnly && capped)
        ? defaultActions
        : (urgency?.actionsHint ?? defaultActions)

    const pill = state.readOnly
      ? theme.isNoColor
        ? `[${pillLabel}]`
        : theme.style(` ${pillLabel} `, 'Z10', 'Z5', { bold: true })
      : theme.filtrationPill(pillLabel)
    const left = ` ${pill} ${theme.style(agentId, 'Z10', undefined, { bold: true })} ${theme.style(summary, 'Z9')}`
    const right = state.readOnly
      ? theme.style(`${actionsText} `, 'Z8')
      : theme.style(`${actionsText} `, 'FILTRATION', undefined, { bold: true })
    const line = theme.alignLeftRight(left, right, safeWidth, 'GATE_BG')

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
