import {
  type Component,
  type Focusable,
  Input,
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui'
import type { ExposureTheme } from './theme'
import {
  type AgentNodeView,
  canAcceptBest,
  canExpandAgent,
  canFollowUpRun,
  canOpenGate,
  canPruneAgent,
  canReturnToLauncher,
  canSteerRun,
  type ExposureState,
  hasResultTab,
  resolveViewportBreakpoint,
  type SteerDockMode,
  type SteerTarget,
} from './types'

const EMPTY_LINES: readonly string[] = Object.freeze([])

export const FOLLOW_UP_INPUT_PLACEHOLDER = 'Ask a0 a follow-up question or refinement…'

export function renderPromptDockLines(params: {
  readonly theme: ExposureTheme
  readonly width: number
  readonly promptPrefix: string
  readonly targetLabel: string
  readonly targetDetail?: string
  readonly headerRight: string
  readonly input: Input
}): readonly [string, string, string] {
  const { theme, width, promptPrefix, targetLabel, targetDetail, headerRight, input } = params
  const detailPart = targetDetail ? ` ${theme.style(targetDetail, 'Z8')}` : ''
  const headerLeft = `${theme.style('▎', 'FILTRATION', undefined, { bold: true })} ${theme.style(promptPrefix, 'Z8')} ${theme.style(targetLabel, 'FILTRATION', undefined, { bold: true })}${detailPart}`
  const topRow = theme.alignLeftRight(headerLeft, headerRight, width, 'Z4')

  let middleRow: string
  if (width >= 3) {
    const inputLines = input.render(width - 2)
    const rawInputLine = inputLines[0] ?? ''
    middleRow = theme.paintLine(
      `${theme.style('▎', 'FILTRATION', undefined, { bold: true })} ${rawInputLine}`,
      width,
      'Z4',
      'Z10',
    )
  } else {
    const inputLines = input.render(width)
    const rawInputLine = inputLines[0] ?? ''
    middleRow = theme.paintLine(rawInputLine, width, 'Z4', 'Z10')
  }

  const bottomRow = theme.paintLine(theme.style('─'.repeat(width), 'Z5'), width, 'Z2')
  return [topRow, middleRow, bottomRow]
}

export interface SteerDockCallbacks {
  readonly onSubmit: (target: SteerTarget, message: string) => void
  readonly onFollowUpSubmit?: (message: string) => void
  readonly onCancel: () => void
  readonly onTargetChanged?: (target: SteerTarget) => void
}

export class SteerDockComponent implements Component, Focusable {
  private readonly steerInput: Input
  private readonly followUpInput: Input
  private readonly theme: ExposureTheme
  private readonly callbacks: SteerDockCallbacks
  private open = false
  private mode: SteerDockMode = 'steer'
  private scope: 'global' | 'agent' = 'global'
  private agentId: string | undefined
  private isFocused = false
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined
  readonly capturesViewportInput = true

  constructor(theme: ExposureTheme, callbacks: SteerDockCallbacks) {
    this.theme = theme
    this.callbacks = callbacks
    this.steerInput = new Input({
      prompt: '▸ ',
      placeholder: 'Enter steering guidance…',
      placeholderStyle: (text: string) => theme.style(text, 'Z7'),
    })
    this.followUpInput = new Input({
      prompt: '▸ ',
      placeholder: FOLLOW_UP_INPUT_PLACEHOLDER,
      placeholderStyle: (text: string) => theme.style(text, 'Z7'),
    })

    const wireInput = (input: Input, mode: SteerDockMode): void => {
      input.onSubmit = (value: string) => {
        const trimmed = value.trim()
        if (trimmed.length === 0) {
          this.close()
          this.callbacks.onCancel()
          return
        }
        const target = this.getTarget()
        this.close()
        if (mode === 'follow-up') {
          this.callbacks.onFollowUpSubmit?.(trimmed)
        } else {
          this.callbacks.onSubmit(target, trimmed)
        }
      }
      input.onEscape = () => {
        this.close()
        this.callbacks.onCancel()
      }
    }

    wireInput(this.steerInput, 'steer')
    wireInput(this.followUpInput, 'follow-up')
  }

  private activeInput(): Input {
    return this.mode === 'follow-up' ? this.followUpInput : this.steerInput
  }

  get focused(): boolean {
    return this.isFocused
  }

  set focused(value: boolean) {
    if (this.isFocused === value) {
      return
    }
    this.isFocused = value
    this.steerInput.focused = value && this.mode === 'steer'
    this.followUpInput.focused = value && this.mode === 'follow-up'
    this.invalidate()
  }

  isOpen(): boolean {
    return this.open
  }

  getMode(): SteerDockMode {
    return this.mode
  }

  getTarget(): SteerTarget {
    if (this.scope === 'agent' && this.agentId) {
      return { scope: 'agent', agentId: this.agentId }
    }
    return { scope: 'global' }
  }

  openFor(agentId: string | undefined, initialScope: 'global' | 'agent' = 'global'): void {
    this.mode = 'steer'
    this.agentId = agentId
    this.scope = initialScope === 'agent' && agentId ? 'agent' : 'global'
    this.steerInput.setValue('')
    this.followUpInput.setValue('')
    this.steerInput.focused = this.isFocused
    this.followUpInput.focused = false
    this.open = true
    this.invalidate()
  }

  openFollowUp(): void {
    this.mode = 'follow-up'
    this.agentId = 'a0'
    this.scope = 'agent'
    this.steerInput.setValue('')
    this.followUpInput.setValue('')
    this.steerInput.focused = false
    this.followUpInput.focused = this.isFocused
    this.open = true
    this.invalidate()
  }

  close(): void {
    this.open = false
    this.steerInput.setValue('')
    this.followUpInput.setValue('')
    this.invalidate()
  }

  toggleTarget(): void {
    if (this.mode === 'follow-up') {
      return
    }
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
    this.activeInput().handleInput(data)
    this.invalidate()
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
    this.steerInput.invalidate()
    this.followUpInput.invalidate()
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
    const isFollowUp = this.mode === 'follow-up'
    const target = this.getTarget()
    const targetLabel = isFollowUp ? 'a0' : target.scope === 'global' ? '#global' : target.agentId
    const promptPrefix = isFollowUp ? 'FOLLOW UP →' : 'STEER →'

    const headerRight = isFollowUp
      ? safeWidth >= 70
        ? theme.style('[Enter] Send · [Esc] Close ', 'Z8')
        : safeWidth >= 36
          ? theme.style('[Enter] [Esc] ', 'Z8')
          : ''
      : safeWidth >= 70
        ? theme.style('[Tab] Target · [Enter] Post · [Esc] Close ', 'Z8')
        : safeWidth >= 36
          ? theme.style('[Tab] [Enter] [Esc] ', 'Z8')
          : ''

    this.cachedWidth = safeWidth
    this.cachedLines = renderPromptDockLines({
      theme,
      width: safeWidth,
      promptPrefix,
      targetLabel,
      headerRight,
      input: this.activeInput(),
    })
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

export interface ReturnToLauncherConfirmCallbacks {
  readonly onConfirm: () => void
  readonly onCancel: () => void
}

export class ReturnToLauncherConfirmBarComponent implements Component {
  private open = false
  private readonly theme: ExposureTheme
  private readonly callbacks: ReturnToLauncherConfirmCallbacks
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined
  readonly capturesViewportInput = true

  constructor(theme: ExposureTheme, callbacks: ReturnToLauncherConfirmCallbacks) {
    this.theme = theme
    this.callbacks = callbacks
  }

  isOpen(): boolean {
    return this.open
  }

  openConfirm(): void {
    if (this.open) {
      return
    }
    this.open = true
    this.invalidate()
  }

  close(): void {
    if (!this.open) {
      return
    }
    this.open = false
    this.invalidate()
  }

  handleInput(data: string): void {
    if (!this.open) {
      return
    }
    if (matchesKey(data, 'y') || matchesKey(data, Key.enter)) {
      this.open = false
      this.invalidate()
      this.callbacks.onConfirm()
      return
    }
    if (matchesKey(data, 'n') || matchesKey(data, Key.escape)) {
      this.open = false
      this.invalidate()
      this.callbacks.onCancel()
    }
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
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
    const marker = theme.style('▎', 'FILTRATION', undefined, { bold: true })
    const fullPrompt = ` ${marker} ${theme.style('Pause current run and return to Launcher?', 'Z10', undefined, { bold: true })}`
    const compactPrompt = ` ${marker} ${theme.style('Pause & return to Launcher?', 'Z10', undefined, { bold: true })}`
    const tinyPrompt = ` ${theme.style('Return to Launcher?', 'Z10', undefined, { bold: true })}`
    const fullActions = `${theme.hotkey('y', true)} ${theme.style('Yes', 'Z10')}  ${theme.style('[n/Esc] Cancel', 'Z8')} `
    const tinyActions = `${theme.hotkey('y', true)} ${theme.style('[n/Esc]', 'Z8')} `

    let left = tinyPrompt
    let right = tinyActions
    if (visibleWidth(fullPrompt) + 1 + visibleWidth(fullActions) <= safeWidth) {
      left = fullPrompt
      right = fullActions
    } else if (visibleWidth(compactPrompt) + 1 + visibleWidth(fullActions) <= safeWidth) {
      left = compactPrompt
      right = fullActions
    }

    const line = theme.alignLeftRight(left, right, safeWidth, 'GATE_BG')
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

    const tabRange = hasResultTab(state) ? '1-5' : '1-4'
    const narrowPaneRange = hasResultTab(state) ? '0-5' : '0-4'

    let left: string
    let right: string
    if (state.readOnly === true) {
      if (breakpoint === 'narrow') {
        left = ` ${theme.style(narrowPaneRange, 'Z10', undefined, { bold: true })} ${theme.style('Pane', 'Z8')}${sep}${theme.style('j/k', 'Z10', undefined, { bold: true })} ${theme.style('Sel', 'Z8')}${sep}${theme.style('READ-ONLY', 'Z7')}`
        right = `${theme.style('q/Esc', 'Z10', undefined, { bold: true })} ${theme.style('Back', 'Z8')} `
      } else if (breakpoint === 'medium') {
        left = ` ${theme.style('j/k', 'Z10', undefined, { bold: true })} ${theme.style('Select', 'Z8')}${sep}${theme.style(tabRange, 'Z10', undefined, { bold: true })} ${theme.style('Tab', 'Z8')}${sep}${theme.style('^⇧F', 'Z10', undefined, { bold: true })} ${theme.style('Search', 'Z8')}${sep}${theme.style('READ-ONLY', 'Z7')}`
        right = `${theme.style('q/Esc', 'Z10', undefined, { bold: true })} ${theme.style('Back', 'Z8')} `
      } else {
        left = ` ${theme.style('j/k', 'Z10', undefined, { bold: true })} ${theme.style('Select', 'Z8')}${sep}${theme.style(tabRange, 'Z10', undefined, { bold: true })} ${theme.style('Tab', 'Z8')}${sep}${theme.style('^⇧F', 'Z10', undefined, { bold: true })} ${theme.style('Search', 'Z8')}${sep}${theme.style('READ-ONLY INSPECT', 'Z7')}`
        right = `${theme.style('q/Esc', 'Z10', undefined, { bold: true })} ${theme.style('Back to Launcher', 'Z8')} `
      }
      const line = theme.alignLeftRight(left, right, safeWidth, 'Z2')
      this.cachedWidth = safeWidth
      this.cachedLines = [line]
      return this.cachedLines
    }

    if (canFollowUpRun(state)) {
      const showLauncher = canReturnToLauncher(state)
      const followUpVerb = `${theme.hotkey('f', true)} ${theme.style('Follow up a0', 'Z10', undefined, { bold: true })}`
      const followUpShortVerb = `${theme.hotkey('f', true)} ${theme.style('Follow up', 'Z10', undefined, { bold: true })}`
      const launcherVerb = `${theme.hotkey('n', true)} ${theme.style('Launcher', 'Z10', undefined, { bold: true })}`
      const configVerb = `${theme.hotkey('c', true)} ${theme.style('Config', 'Z9')}`
      const shortQuitRight = `${theme.style('q', 'Z10', undefined, { bold: true })} ${theme.style('Quit', 'Z8')} `
      const fullQuitRight = `${theme.style('q', 'Z10', undefined, { bold: true })} ${theme.style('Quit (preserve summary)', 'Z8')} `

      if (breakpoint === 'narrow') {
        const nav = theme.style(narrowPaneRange, 'Z10', undefined, { bold: true })
        if (showLauncher) {
          const fullNarrowLeft = ` ${nav} ${followUpVerb} ${launcherVerb}`
          left =
            visibleWidth(fullNarrowLeft) + 1 + visibleWidth(shortQuitRight) <= safeWidth
              ? fullNarrowLeft
              : ` ${nav} ${followUpShortVerb} ${launcherVerb}`
        } else {
          left = ` ${nav} ${followUpVerb}`
        }
        right = shortQuitRight
      } else if (breakpoint === 'medium') {
        const nav = [
          `${theme.style('j/k', 'Z10', undefined, { bold: true })} ${theme.style('Sel', 'Z8')}`,
          `${theme.style(tabRange, 'Z10', undefined, { bold: true })} ${theme.style('Tab', 'Z8')}`,
        ].join(sep)
        left = showLauncher
          ? ` ${nav}${sep}${followUpVerb}${sep}${launcherVerb}${sep}${configVerb}`
          : ` ${nav}${sep}${followUpVerb}${sep}${configVerb}`
        right = shortQuitRight
      } else {
        const nav = [
          `${theme.style('j/k', 'Z10', undefined, { bold: true })} ${theme.style('Select', 'Z8')}`,
          `${theme.style(tabRange, 'Z10', undefined, { bold: true })} ${theme.style('Tab', 'Z8')}`,
          `${theme.style('^⇧F', 'Z10', undefined, { bold: true })} ${theme.style('Search', 'Z8')}`,
        ].join(sep)
        left = showLauncher
          ? ` ${nav}${sep}${followUpVerb}${sep}${launcherVerb}${sep}${configVerb}`
          : ` ${nav}${sep}${followUpVerb}${sep}${configVerb}`
        right =
          visibleWidth(left) + 1 + visibleWidth(fullQuitRight) <= safeWidth
            ? fullQuitRight
            : shortQuitRight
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
    const showLauncher = canReturnToLauncher(state)

    const verb = (key: string, label: string, enabled: boolean): string =>
      `${theme.hotkey(key, enabled)} ${theme.style(label, enabled ? 'Z9' : 'Z7')}`
    const tightVerb = (key: string, label: string, enabled: boolean): string =>
      `${theme.hotkey(key, enabled)}${theme.style(label, enabled ? 'Z9' : 'Z7')}`

    const baseVerbList = [
      verb('s', 'Steer', steerEnabled),
      verb('p', 'Prune', pruneEnabled),
      verb('x', 'Expand', expandEnabled),
      verb('a', acceptLabel, acceptEnabled),
      verb('c', 'Config', configEnabled),
    ]
    const verbList = showLauncher ? [...baseVerbList, verb('n', 'Launcher', true)] : baseVerbList
    const verbs = verbList.join(sep)

    const shortRunId = truncateToWidth(state.runId, 14, '…', false)
    const shortPauseRight = `${theme.style('q', 'Z10', undefined, { bold: true })} ${theme.style('Pause', 'Z8')} `
    const idPauseRight = `${theme.style('q', 'Z10', undefined, { bold: true })} ${theme.style(`Pause (${shortRunId})`, 'Z8')} `
    const resumePauseRight = `${theme.style('q', 'Z10', undefined, { bold: true })} ${theme.style(`Pause (sprawl resume ${shortRunId})`, 'Z8')} `

    if (breakpoint === 'narrow') {
      const nav = theme.style(narrowPaneRange, 'Z10', undefined, { bold: true })
      const baseNarrowVerbs = [
        verb('s', 'Steer', steerEnabled),
        verb('p', 'Prune', pruneEnabled),
        verb('x', 'Exp', expandEnabled),
        verb('a', acceptLabel, acceptEnabled),
        verb('c', 'Cfg', configEnabled),
      ]
      if (showLauncher) {
        const fullNarrowLeft = ` ${nav} ${[...baseNarrowVerbs, verb('n', 'Launcher', true)].join(' ')}`
        const shortNarrowLeft = ` ${nav} ${[...baseNarrowVerbs, verb('n', 'New', true)].join(' ')}`
        const tightNarrowLeft = ` ${nav} ${[
          tightVerb('s', 'Steer', steerEnabled),
          tightVerb('p', 'Prune', pruneEnabled),
          tightVerb('x', 'Exp', expandEnabled),
          tightVerb('a', acceptLabel, acceptEnabled),
          tightVerb('c', 'Cfg', configEnabled),
          tightVerb('n', 'New', true),
        ].join(' ')}`
        if (visibleWidth(fullNarrowLeft) + 1 + visibleWidth(shortPauseRight) <= safeWidth) {
          left = fullNarrowLeft
        } else if (visibleWidth(shortNarrowLeft) + 1 + visibleWidth(shortPauseRight) <= safeWidth) {
          left = shortNarrowLeft
        } else {
          left = tightNarrowLeft
        }
      } else {
        left = ` ${nav} ${baseNarrowVerbs.join(' ')}`
      }
      right = shortPauseRight
    } else if (breakpoint === 'medium') {
      const nav = [
        `${theme.style('j/k', 'Z10', undefined, { bold: true })} ${theme.style('Sel', 'Z8')}`,
        `${theme.style(tabRange, 'Z10', undefined, { bold: true })} ${theme.style('Tab', 'Z8')}`,
      ].join(sep)
      const fullMediumLeft = ` ${nav}${sep}${verbs}`
      if (visibleWidth(fullMediumLeft) + 1 + visibleWidth(idPauseRight) <= safeWidth) {
        left = fullMediumLeft
        right = idPauseRight
      } else if (visibleWidth(fullMediumLeft) + 1 + visibleWidth(shortPauseRight) <= safeWidth) {
        left = fullMediumLeft
        right = shortPauseRight
      } else {
        const compactNav = `${theme.style('j/k', 'Z10', undefined, { bold: true })}${theme.style('·', 'Z6')}${theme.style(tabRange, 'Z10', undefined, { bold: true })}`
        const compactDoubleLeft = ` ${compactNav}  ${verbList.join('  ')}`
        const compactSingleLeft = ` ${compactNav} ${verbList.join(' ')}`
        const compactShortLauncherLeft = ` ${compactNav} ${[...baseVerbList, verb('n', 'New', true)].join(' ')}`
        if (visibleWidth(compactDoubleLeft) + 1 + visibleWidth(shortPauseRight) <= safeWidth) {
          left = compactDoubleLeft
        } else if (
          visibleWidth(compactSingleLeft) + 1 + visibleWidth(shortPauseRight) <=
          safeWidth
        ) {
          left = compactSingleLeft
        } else {
          left = showLauncher ? compactShortLauncherLeft : compactDoubleLeft
        }
        right = shortPauseRight
      }
    } else {
      const nav = [
        `${theme.style('j/k', 'Z10', undefined, { bold: true })} ${theme.style('Select', 'Z8')}`,
        `${theme.style(tabRange, 'Z10', undefined, { bold: true })} ${theme.style('Tab', 'Z8')}`,
        `${theme.style('^⇧F', 'Z10', undefined, { bold: true })} ${theme.style('Search', 'Z8')}`,
      ].join(sep)
      const fullWideLeft = ` ${nav}${sep}${verbs}`
      const mediumNavWideLeft = ` ${theme.style('j/k', 'Z10', undefined, { bold: true })} ${theme.style('Sel', 'Z8')}${sep}${theme.style(tabRange, 'Z10', undefined, { bold: true })} ${theme.style('Tab', 'Z8')}${sep}${verbs}`
      if (visibleWidth(fullWideLeft) + 1 + visibleWidth(resumePauseRight) <= safeWidth) {
        left = fullWideLeft
        right = resumePauseRight
      } else if (visibleWidth(fullWideLeft) + 1 + visibleWidth(idPauseRight) <= safeWidth) {
        left = fullWideLeft
        right = idPauseRight
      } else if (visibleWidth(fullWideLeft) + 1 + visibleWidth(shortPauseRight) <= safeWidth) {
        left = fullWideLeft
        right = shortPauseRight
      } else {
        left = mediumNavWideLeft
        right = shortPauseRight
      }
    }

    const line = theme.alignLeftRight(left, right, safeWidth, 'Z2')
    this.cachedWidth = safeWidth
    this.cachedLines = [line]
    return this.cachedLines
  }
}
