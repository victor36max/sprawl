import {
  type Component,
  type Focusable,
  Input,
  Key,
  matchesKey,
  visibleWidth,
} from '@earendil-works/pi-tui'
import type { ExposureTheme } from './theme'
import {
  type AgentNodeView,
  canAcceptBest,
  canExpandAgent,
  canOpenGate,
  canPruneAgent,
  canSteerRun,
  type ExposureState,
  resolveViewportBreakpoint,
  type SteerTarget,
} from './types'

const EMPTY_LINES: readonly string[] = Object.freeze([])

export interface SteerDockCallbacks {
  readonly onSubmit: (target: SteerTarget, message: string) => void
  readonly onCancel: () => void
  readonly onTargetChanged?: (target: SteerTarget) => void
}

export class SteerDockComponent implements Component, Focusable {
  private readonly input: Input
  private readonly theme: ExposureTheme
  private readonly callbacks: SteerDockCallbacks
  private open = false
  private scope: 'global' | 'agent' = 'global'
  private agentId: string | undefined
  private isFocused = false
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined
  readonly capturesViewportInput = true

  constructor(theme: ExposureTheme, callbacks: SteerDockCallbacks) {
    this.theme = theme
    this.callbacks = callbacks
    this.input = new Input({
      prompt: '▸ ',
      placeholder: 'Enter steering guidance…',
      placeholderStyle: (text: string) => theme.style(text, 'Z7'),
    })
    this.input.onSubmit = (value: string) => {
      const trimmed = value.trim()
      if (trimmed.length === 0) {
        this.close()
        this.callbacks.onCancel()
        return
      }
      const target = this.getTarget()
      this.close()
      this.callbacks.onSubmit(target, trimmed)
    }
    this.input.onEscape = () => {
      this.close()
      this.callbacks.onCancel()
    }
  }

  get focused(): boolean {
    return this.isFocused
  }

  set focused(value: boolean) {
    if (this.isFocused === value) {
      return
    }
    this.isFocused = value
    this.input.focused = value
    this.invalidate()
  }

  isOpen(): boolean {
    return this.open
  }

  getTarget(): SteerTarget {
    if (this.scope === 'agent' && this.agentId) {
      return { scope: 'agent', agentId: this.agentId }
    }
    return { scope: 'global' }
  }

  openFor(agentId: string | undefined, initialScope: 'global' | 'agent' = 'global'): void {
    this.agentId = agentId
    this.scope = initialScope === 'agent' && agentId ? 'agent' : 'global'
    this.input.setValue('')
    this.open = true
    this.invalidate()
  }

  close(): void {
    this.open = false
    this.input.setValue('')
    this.invalidate()
  }

  toggleTarget(): void {
    if (!this.agentId) {
      if (this.scope !== 'global') {
        this.scope = 'global'
        this.invalidate()
      }
      return
    }
    this.scope = this.scope === 'global' ? 'agent' : 'global'
    this.invalidate()
    this.callbacks.onTargetChanged?.(this.getTarget())
  }

  handleInput(data: string): void {
    if (!this.open) {
      return
    }
    if (matchesKey(data, Key.tab)) {
      this.toggleTarget()
      return
    }
    if (matchesKey(data, Key.escape)) {
      this.close()
      this.callbacks.onCancel()
      return
    }
    this.input.handleInput(data)
    this.invalidate()
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
    this.input.invalidate()
  }

  render(width: number): readonly string[] {
    if (!this.open) {
      return EMPTY_LINES
    }
    const safeWidth = Math.max(1, Math.floor(width))
    if (this.cachedLines !== undefined && this.cachedWidth === safeWidth) {
      return this.cachedLines
    }
    const { theme } = this
    const target = this.getTarget()
    const targetLabel = target.scope === 'global' ? '#global' : target.agentId

    const headerLeft = `${theme.style('▎', 'FILTRATION', undefined, { bold: true })} ${theme.style('STEER →', 'Z8')} ${theme.style(targetLabel, 'FILTRATION', undefined, { bold: true })}`
    const headerRight =
      safeWidth >= 70
        ? theme.style('[Tab] Target · [Enter] Post · [Esc] Close ', 'Z8')
        : safeWidth >= 36
          ? theme.style('[Tab] [Enter] [Esc] ', 'Z8')
          : ''
    const topRow = theme.alignLeftRight(headerLeft, headerRight, safeWidth, 'Z4')

    let middleRow: string
    if (safeWidth >= 3) {
      const inputWidth = safeWidth - 2
      const inputLines = this.input.render(inputWidth)
      const rawInputLine = inputLines[0] ?? ''
      middleRow = theme.paintLine(
        `${theme.style('▎', 'FILTRATION', undefined, { bold: true })} ${rawInputLine}`,
        safeWidth,
        'Z4',
      )
    } else {
      const inputLines = this.input.render(safeWidth)
      const rawInputLine = inputLines[0] ?? ''
      middleRow = theme.paintLine(rawInputLine, safeWidth, 'Z4')
    }

    const bottomRow = theme.paintLine(theme.style('─'.repeat(safeWidth), 'Z5'), safeWidth, 'Z2')
    this.cachedWidth = safeWidth
    this.cachedLines = [topRow, middleRow, bottomRow]
    return this.cachedLines
  }
}

export interface PruneConfirmState {
  readonly agentId: string
  readonly descendantCount: number
}

export interface PruneConfirmCallbacks {
  readonly onConfirm: (agentId: string, descendantCount: number) => void
  readonly onCancel: () => void
}

export class PruneConfirmBarComponent implements Component {
  private pending: PruneConfirmState | undefined
  private readonly theme: ExposureTheme
  private readonly callbacks: PruneConfirmCallbacks
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined
  readonly capturesViewportInput = true

  constructor(theme: ExposureTheme, callbacks: PruneConfirmCallbacks) {
    this.theme = theme
    this.callbacks = callbacks
  }

  isOpen(): boolean {
    return this.pending !== undefined
  }

  getPending(): PruneConfirmState | undefined {
    return this.pending
  }

  openFor(agentId: string, descendantCount: number): void {
    this.pending = { agentId, descendantCount }
    this.invalidate()
  }

  close(): void {
    if (this.pending === undefined) {
      return
    }
    this.pending = undefined
    this.invalidate()
  }

  handleInput(data: string): void {
    if (!this.pending) {
      return
    }
    if (matchesKey(data, 'y') || matchesKey(data, Key.enter)) {
      const target = this.pending
      this.pending = undefined
      this.invalidate()
      this.callbacks.onConfirm(target.agentId, target.descendantCount)
      return
    }
    if (matchesKey(data, 'n') || matchesKey(data, Key.escape)) {
      this.pending = undefined
      this.invalidate()
      this.callbacks.onCancel()
    }
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
  }

  render(width: number): readonly string[] {
    if (!this.pending) {
      return []
    }
    const safeWidth = Math.max(1, Math.floor(width))
    if (this.cachedLines !== undefined && this.cachedWidth === safeWidth) {
      return this.cachedLines
    }
    const { theme } = this
    const { agentId, descendantCount } = this.pending
    const childText =
      descendantCount > 0
        ? ` & ${String(descendantCount)} ${descendantCount === 1 ? 'child' : 'children'}`
        : ''
    const prompt = `${theme.style('╳╳', 'FILTRATION', undefined, { bold: true })} ${theme.style(`Prune ${agentId}${childText}?`, 'Z10', undefined, { bold: true })}`
    const actions = `${theme.hotkey('y', true)} ${theme.style('Yes', 'Z10')}  ${theme.style('[n/Esc] Cancel', 'Z8')}`
    const line = theme.alignLeftRight(` ${prompt}`, `${actions} `, safeWidth, 'GATE_BG')
    this.cachedWidth = safeWidth
    this.cachedLines = [line]
    return this.cachedLines
  }
}

export class BottomActionRailComponent implements Component {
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
    const breakpoint = resolveViewportBreakpoint(safeWidth)
    const sep = theme.style(' · ', 'Z6')

    let left: string
    let right: string
    if (state.readOnly === true) {
      if (breakpoint === 'narrow') {
        left = ` ${theme.style('0-4', 'Z10', undefined, { bold: true })} ${theme.style('Pane', 'Z8')}${sep}${theme.style('j/k', 'Z10', undefined, { bold: true })} ${theme.style('Sel', 'Z8')}${sep}${theme.style('READ-ONLY', 'Z7')}`
        right = `${theme.style('q/Esc', 'Z10', undefined, { bold: true })} ${theme.style('Back', 'Z8')} `
      } else if (breakpoint === 'medium') {
        left = ` ${theme.style('j/k', 'Z10', undefined, { bold: true })} ${theme.style('Select', 'Z8')}${sep}${theme.style('1-4', 'Z10', undefined, { bold: true })} ${theme.style('Tab', 'Z8')}${sep}${theme.style('^⇧F', 'Z10', undefined, { bold: true })} ${theme.style('Search', 'Z8')}${sep}${theme.style('READ-ONLY', 'Z7')}`
        right = `${theme.style('q/Esc', 'Z10', undefined, { bold: true })} ${theme.style('Back', 'Z8')} `
      } else {
        left = ` ${theme.style('j/k', 'Z10', undefined, { bold: true })} ${theme.style('Select', 'Z8')}${sep}${theme.style('1-4', 'Z10', undefined, { bold: true })} ${theme.style('Tab', 'Z8')}${sep}${theme.style('^⇧F', 'Z10', undefined, { bold: true })} ${theme.style('Search', 'Z8')}${sep}${theme.style('READ-ONLY INSPECT', 'Z7')}`
        right = `${theme.style('q/Esc', 'Z10', undefined, { bold: true })} ${theme.style('Back to Launcher', 'Z8')} `
      }
      const line = theme.alignLeftRight(left, right, safeWidth, 'Z2')
      this.cachedWidth = safeWidth
      this.cachedLines = [line]
      return this.cachedLines
    }

    const steerEnabled = canSteerRun(state)
    const pruneEnabled = canPruneAgent(state, selectedAgent)
    const expandEnabled = canExpandAgent(state, selectedAgent)
    const gateEnabled = canOpenGate(state)
    const acceptBestEnabled = canAcceptBest(state)
    const acceptEnabled = gateEnabled || acceptBestEnabled
    const acceptLabel = gateEnabled ? 'Gate' : state.verifyMode === 'numeric' ? 'Best' : 'Gate'
    const configEnabled = true

    const verb = (key: string, label: string, enabled: boolean): string =>
      `${theme.hotkey(key, enabled)} ${theme.style(label, enabled ? 'Z9' : 'Z7')}`

    const verbList = [
      verb('s', 'Steer', steerEnabled),
      verb('p', 'Prune', pruneEnabled),
      verb('x', 'Expand', expandEnabled),
      verb('a', acceptLabel, acceptEnabled),
      verb('c', 'Config', configEnabled),
    ]
    const verbs = verbList.join(sep)

    const shortRunId = state.runId.length > 14 ? `${state.runId.slice(0, 13)}…` : state.runId
    const shortPauseRight = `${theme.style('q', 'Z10', undefined, { bold: true })} ${theme.style('Pause', 'Z8')} `
    const idPauseRight = `${theme.style('q', 'Z10', undefined, { bold: true })} ${theme.style(`Pause (${shortRunId})`, 'Z8')} `
    const resumePauseRight = `${theme.style('q', 'Z10', undefined, { bold: true })} ${theme.style(`Pause (sprawl resume ${shortRunId})`, 'Z8')} `

    if (breakpoint === 'narrow') {
      const narrowVerbs = [
        verb('s', 'Steer', steerEnabled),
        verb('p', 'Prune', pruneEnabled),
        verb('x', 'Exp', expandEnabled),
        verb('a', acceptLabel, acceptEnabled),
        verb('c', 'Cfg', configEnabled),
      ].join(' ')
      const nav = theme.style('0-4', 'Z10', undefined, { bold: true })
      left = ` ${nav} ${narrowVerbs}`
      right = shortPauseRight
    } else if (breakpoint === 'medium') {
      const nav = [
        `${theme.style('j/k', 'Z10', undefined, { bold: true })} ${theme.style('Sel', 'Z8')}`,
        `${theme.style('1-4', 'Z10', undefined, { bold: true })} ${theme.style('Tab', 'Z8')}`,
      ].join(sep)
      const fullMediumLeft = ` ${nav}${sep}${verbs}`
      if (visibleWidth(fullMediumLeft) + 1 + visibleWidth(idPauseRight) <= safeWidth) {
        left = fullMediumLeft
        right = idPauseRight
      } else if (visibleWidth(fullMediumLeft) + 1 + visibleWidth(shortPauseRight) <= safeWidth) {
        left = fullMediumLeft
        right = shortPauseRight
      } else {
        const compactNav = `${theme.style('j/k', 'Z10', undefined, { bold: true })}${theme.style('·', 'Z6')}${theme.style('1-4', 'Z10', undefined, { bold: true })}`
        left = ` ${compactNav}  ${verbList.join('  ')}`
        right = shortPauseRight
      }
    } else {
      const nav = [
        `${theme.style('j/k', 'Z10', undefined, { bold: true })} ${theme.style('Select', 'Z8')}`,
        `${theme.style('1-4', 'Z10', undefined, { bold: true })} ${theme.style('Tab', 'Z8')}`,
        `${theme.style('^⇧F', 'Z10', undefined, { bold: true })} ${theme.style('Search', 'Z8')}`,
      ].join(sep)
      left = ` ${nav}${sep}${verbs}`
      if (visibleWidth(left) + 1 + visibleWidth(resumePauseRight) <= safeWidth) {
        right = resumePauseRight
      } else if (visibleWidth(left) + 1 + visibleWidth(idPauseRight) <= safeWidth) {
        right = idPauseRight
      } else {
        right = shortPauseRight
      }
    }

    const line = theme.alignLeftRight(left, right, safeWidth, 'Z2')
    this.cachedWidth = safeWidth
    this.cachedLines = [line]
    return this.cachedLines
  }
}
