import { type Component, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import type { ExposureTheme } from './theme'
import {
  canExpandAgent,
  canSteerRun,
  type ExposureState,
  isCapsReached,
  isTerminalAgentStatus,
  isTerminalRunStatus,
  resolveViewportBreakpoint,
} from './types'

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
    const compactBrand = ` ${theme.style('SPRAWL', 'Z10', undefined, { bold: true })}`

    let line: string
    if (breakpoint === 'narrow') {
      const right = `${gauge} ${theme.style(slotRatio, 'Z10', undefined, { bold: true })}${capTag} `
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
      const parts = [
        `${theme.style('SLOTS', 'Z8')} ${gauge} ${theme.style(slotRatio, 'Z10', undefined, { bold: true })}`,
        `${theme.style('NODES', 'Z8')} ${theme.style(`${String(state.totalNodes)}/${String(state.maxAgents)}`, 'Z10', undefined, { bold: true })}`,
      ]
      if (capped) {
        parts.push(theme.style('[CAP]', 'Z10', 'Z5', { bold: true }))
      }
      parts.push(theme.style(state.elapsedLabel, 'Z9'))
      const right = `${parts.join('  ')} `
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
      const parts = [
        `${theme.style('SLOTS', 'Z8')} ${gauge} ${theme.style(slotRatio, 'Z10', undefined, { bold: true })}`,
        `${theme.style('NODES', 'Z8')} ${theme.style(`${String(state.totalNodes)}/${String(state.maxAgents)}`, 'Z10', undefined, { bold: true })}`,
        `${theme.style('DEPTH', 'Z8')} ${theme.style(`${String(state.currentDepth)}/${String(state.maxDepth)}`, 'Z10', undefined, { bold: true })}`,
      ]
      if (capped) {
        parts.push(theme.style('[CAP]', 'Z10', 'Z5', { bold: true }))
      }
      parts.push(theme.style(state.elapsedLabel, 'Z9'))
      const right = `${parts.join('   ')} `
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
      this.cachedWidth = safeWidth
      this.cachedLines = []
      return this.cachedLines
    }

    const { theme, state } = this
    const pillLabel = 'FILTER · STALL'
    const agentId = urgency.agentId
    const summary = urgency.summary

    const isTerminalStatus = isTerminalRunStatus(state.status)
    const targetAgent = agentId ? state.agents.find((agent) => agent.id === agentId) : undefined
    const canSteer = canSteerRun(state)
    const canExpand = targetAgent
      ? canExpandAgent(state, targetAgent)
      : state.readOnly !== true &&
        !isTerminalStatus &&
        !isCapsReached(state) &&
        state.totalNodes < state.maxAgents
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
    const actionsText =
      isPassiveBand || !canExpand || !canSteer
        ? defaultActions
        : (urgency.actionsHint ?? defaultActions)

    const pill = isPassiveBand
      ? theme.isNoColor
        ? `[${pillLabel}]`
        : theme.style(` ${pillLabel} `, 'Z10', 'Z5', { bold: true })
      : theme.filtrationPill(pillLabel)
    const left = ` ${pill} ${theme.style(agentId, 'Z10', undefined, { bold: true })} ${theme.style(summary, 'Z9')}`
    const right = isPassiveBand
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
