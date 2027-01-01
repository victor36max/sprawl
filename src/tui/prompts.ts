import {
  type Component,
  type Focusable,
  Input,
  Key,
  matchesKey,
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
  joinHitSegments,
  mouseHandled,
  positionInputCursorOnClick,
} from './mouse-hit'
import type { ExposureTheme } from './theme'
import {
  type AgentNodeView,
  canExpandAgent,
  canFollowUpRun,
  canPruneAgent,
  canReturnToLauncher,
  canShowBranchDiffChip,
  canSteerRun,
  type ExposureState,
  type FocusMode,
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
  readonly onResetTextSelection?: () => void
}

type SteerDockHit = 'toggle-target' | 'submit' | 'cancel'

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
  private headerHits: readonly HitSpan<SteerDockHit>[] = []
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

  getHeaderActionAtColumn(col: number): SteerDockHit | undefined {
    return findHitAt(this.headerHits, col, 0)
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.open || !isLeftClick(event)) {
      return undefined
    }
    if (event.y === 0) {
      const hit = this.getHeaderActionAtColumn(event.x)
      if (hit === 'toggle-target') {
        this.callbacks.onResetTextSelection?.()
        this.toggleTarget()
        return mouseHandled()
      }
      if (hit === 'submit') {
        this.callbacks.onResetTextSelection?.()
        this.activeInput().handleInput('\r')
        this.invalidate()
        return mouseHandled()
      }
      if (hit === 'cancel') {
        this.callbacks.onResetTextSelection?.()
        this.close()
        this.callbacks.onCancel()
        return mouseHandled()
      }
      return undefined
    }
    if (event.y === 1) {
      this.callbacks.onResetTextSelection?.()
      positionInputCursorOnClick(this.activeInput(), event, event.width >= 3 ? 2 : 0)
      this.invalidate()
      return { handled: true, focus: true, render: true }
    }
    return undefined
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
    this.steerInput.invalidate()
    this.followUpInput.invalidate()
  }

  render(width: number): readonly string[] {
    if (!this.open) {
      this.headerHits = []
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

    const rendered = renderPromptDockLines({
      theme,
      width: safeWidth,
      promptPrefix,
      targetLabel,
      headerRight,
      input: this.activeInput(),
    })

    const hits: HitSpan<SteerDockHit>[] = []
    const topLine = rendered[0]
    if (!isFollowUp) {
      const targetSpan = findPlainTextSpan<SteerDockHit>(topLine, targetLabel, 'toggle-target', 0)
      if (targetSpan) {
        hits.push(targetSpan)
      }
      const tabSpan =
        findPlainTextSpan<SteerDockHit>(topLine, '[Tab] Target', 'toggle-target', 0) ??
        findPlainTextSpan<SteerDockHit>(topLine, '[Tab]', 'toggle-target', 0)
      if (tabSpan) {
        hits.push(tabSpan)
      }
    }
    const submitSpan =
      findPlainTextSpan<SteerDockHit>(topLine, '[Enter] Post', 'submit', 0) ??
      findPlainTextSpan<SteerDockHit>(topLine, '[Enter] Send', 'submit', 0) ??
      findPlainTextSpan<SteerDockHit>(topLine, '[Enter]', 'submit', 0)
    if (submitSpan) {
      hits.push(submitSpan)
    }
    const cancelSpan =
      findPlainTextSpan<SteerDockHit>(topLine, '[Esc] Close', 'cancel', 0) ??
      findPlainTextSpan<SteerDockHit>(topLine, '[Esc]', 'cancel', 0)
    if (cancelSpan) {
      hits.push(cancelSpan)
    }

    this.headerHits = hits
    this.cachedWidth = safeWidth
    this.cachedLines = rendered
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

export type ConfirmBarAction = 'confirm' | 'cancel'

export class PruneConfirmBarComponent implements Component {
  private pending: PruneConfirmState | undefined
  private readonly theme: ExposureTheme
  private readonly callbacks: PruneConfirmCallbacks
  private hitSpans: readonly HitSpan<ConfirmBarAction>[] = []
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

  getActionAtColumn(col: number): ConfirmBarAction | undefined {
    return findHitAt(this.hitSpans, col, 0)
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.pending || !isLeftClick(event) || event.y !== 0) {
      return undefined
    }
    const action = this.getActionAtColumn(event.x)
    if (action === 'confirm') {
      const target = this.pending
      this.pending = undefined
      this.invalidate()
      this.callbacks.onConfirm(target.agentId, target.descendantCount)
      return mouseHandled()
    }
    if (action === 'cancel') {
      this.pending = undefined
      this.invalidate()
      this.callbacks.onCancel()
      return mouseHandled()
    }
    return mouseHandled(false)
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
  }

  render(width: number): readonly string[] {
    if (!this.pending) {
      this.hitSpans = []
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
    const { line, hits } = alignLeftRightWithHits<ConfirmBarAction>({
      theme,
      left: [{ text: ` ${prompt}` }],
      right: [
        { text: `${theme.hotkey('y', true)} ${theme.style('Yes', 'Z10')}`, hitId: 'confirm' },
        { text: '  ' },
        { text: theme.style('[n/Esc] Cancel', 'Z8'), hitId: 'cancel' },
        { text: ' ' },
      ],
      width: safeWidth,
      bgToken: 'GATE_BG',
      row: 0,
    })
    this.hitSpans = hits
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
  private hitSpans: readonly HitSpan<ConfirmBarAction>[] = []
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

  getActionAtColumn(col: number): ConfirmBarAction | undefined {
    return findHitAt(this.hitSpans, col, 0)
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.open || !isLeftClick(event) || event.y !== 0) {
      return undefined
    }
    const action = this.getActionAtColumn(event.x)
    if (action === 'confirm') {
      this.open = false
      this.invalidate()
      this.callbacks.onConfirm()
      return mouseHandled()
    }
    if (action === 'cancel') {
      this.open = false
      this.invalidate()
      this.callbacks.onCancel()
      return mouseHandled()
    }
    return mouseHandled(false)
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
  }

  render(width: number): readonly string[] {
    if (!this.open) {
      this.hitSpans = []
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

    const fullRightSegs: readonly HitSegment<ConfirmBarAction>[] = [
      { text: `${theme.hotkey('y', true)} ${theme.style('Yes', 'Z10')}`, hitId: 'confirm' },
      { text: '  ' },
      { text: theme.style('[n/Esc] Cancel', 'Z8'), hitId: 'cancel' },
      { text: ' ' },
    ]
    const tinyRightSegs: readonly HitSegment<ConfirmBarAction>[] = [
      { text: theme.hotkey('y', true), hitId: 'confirm' },
      { text: ' ' },
      { text: theme.style('[n/Esc]', 'Z8'), hitId: 'cancel' },
      { text: ' ' },
    ]
    const fullActionsWidth = fullRightSegs.reduce((sum, seg) => sum + visibleWidth(seg.text), 0)

    let leftText = tinyPrompt
    let rightSegs = tinyRightSegs
    if (visibleWidth(fullPrompt) + 1 + fullActionsWidth <= safeWidth) {
      leftText = fullPrompt
      rightSegs = fullRightSegs
    } else if (visibleWidth(compactPrompt) + 1 + fullActionsWidth <= safeWidth) {
      leftText = compactPrompt
      rightSegs = fullRightSegs
    }

    const { line, hits } = alignLeftRightWithHits<ConfirmBarAction>({
      theme,
      left: [{ text: leftText }],
      right: rightSegs,
      width: safeWidth,
      bgToken: 'GATE_BG',
      row: 0,
    })
    this.hitSpans = hits
    this.cachedWidth = safeWidth
    this.cachedLines = [line]
    return this.cachedLines
  }
}

export type BottomRailAction =
  | 'cycle-tab'
  | 'toggle-focus'
  | 'focus-composer'
  | 'steer'
  | 'diff'
  | 'prune'
  | 'expand'
  | 'config'
  | 'launcher'
  | 'follow-up'
  | 'quit'

function segmentsWidth(segments: readonly HitSegment<BottomRailAction>[]): number {
  return segments.reduce((sum, seg) => sum + visibleWidth(seg.text), 0)
}

export class BottomActionRailComponent implements Component {
  private state: ExposureState
  private selectedAgent: AgentNodeView | undefined
  private focusMode: FocusMode | undefined
  private readonly theme: ExposureTheme
  private readonly onAction: ((action: BottomRailAction) => void) | undefined
  private hitSpans: readonly HitSpan<BottomRailAction>[] = []
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    state: ExposureState,
    selectedAgent: AgentNodeView | undefined,
    theme: ExposureTheme,
    onAction?: (action: BottomRailAction) => void,
    focusMode?: FocusMode,
  ) {
    this.state = state
    this.selectedAgent = selectedAgent
    this.theme = theme
    this.onAction = onAction
    this.focusMode = focusMode
  }

  setState(
    state: ExposureState,
    selectedAgent: AgentNodeView | undefined,
    focusMode?: FocusMode,
  ): void {
    const nextFocusMode = focusMode ?? this.focusMode
    if (
      this.state === state &&
      this.selectedAgent === selectedAgent &&
      this.focusMode === nextFocusMode
    ) {
      return
    }
    this.state = state
    this.selectedAgent = selectedAgent
    this.focusMode = nextFocusMode
    this.invalidate()
  }

  getActionAtColumn(col: number): BottomRailAction | undefined {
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
    this.onAction?.(action)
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

    const { theme, state, selectedAgent } = this
    const breakpoint = resolveViewportBreakpoint(safeWidth)
    const sep = theme.style(' · ', 'Z6')

    const tabRange = hasResultTab(state) ? '1-5' : '1-4'
    const narrowPaneRange = hasResultTab(state) ? '0-5' : '0-4'

    const neutralSeg = (
      key: string,
      label: string,
      hitId?: BottomRailAction,
    ): HitSegment<BottomRailAction> => ({
      text: `${theme.style(key, 'Z10', undefined, { bold: true })} ${theme.style(label, 'Z8')}`,
      ...(hitId !== undefined ? { hitId } : {}),
    })

    const commit = (
      leftSegs: readonly HitSegment<BottomRailAction>[],
      rightSegs: readonly HitSegment<BottomRailAction>[],
    ): readonly string[] => {
      const { line, hits } = alignLeftRightWithHits<BottomRailAction>({
        theme,
        left: leftSegs,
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

    const showDiff = canShowBranchDiffChip(state, selectedAgent)
    const diffKeySeg = neutralSeg('d', 'Diff', 'diff')

    if (state.readOnly === true) {
      const rightSegs: readonly HitSegment<BottomRailAction>[] = [
        neutralSeg('q/Esc', breakpoint === 'wide' ? 'Back to Launcher' : 'Back', 'quit'),
        { text: ' ' },
      ]
      let leftSegs: HitSegment<BottomRailAction>[]
      if (breakpoint === 'narrow') {
        const withDiff = joinHitSegments<BottomRailAction>(
          [
            neutralSeg(narrowPaneRange, 'Pane', 'cycle-tab'),
            neutralSeg('j/k', 'Sel'),
            ...(showDiff ? [diffKeySeg] : []),
            { text: theme.style('READ-ONLY', 'Z7') },
          ],
          sep,
          ' ',
        )
        const compactWithDiff = joinHitSegments<BottomRailAction>(
          [
            neutralSeg(narrowPaneRange, 'Pane', 'cycle-tab'),
            neutralSeg('j/k', 'Sel'),
            ...(showDiff ? [diffKeySeg] : []),
          ],
          sep,
          ' ',
        )
        leftSegs =
          segmentsWidth(withDiff) + 1 + segmentsWidth(rightSegs) <= safeWidth
            ? withDiff
            : compactWithDiff
      } else {
        leftSegs = joinHitSegments<BottomRailAction>(
          [
            neutralSeg('j/k', 'Select'),
            neutralSeg(tabRange, 'Tab', 'cycle-tab'),
            ...(showDiff ? [diffKeySeg] : []),
            neutralSeg('^⇧F', 'Search'),
            {
              text: theme.style(breakpoint === 'medium' ? 'READ-ONLY' : 'READ-ONLY INSPECT', 'Z7'),
            },
          ],
          sep,
          ' ',
        )
      }
      return commit(leftSegs, rightSegs)
    }

    if (this.focusMode === 'composer') {
      const showLauncher = canReturnToLauncher(state)
      const tabHintKey = breakpoint === 'narrow' ? `Alt+${narrowPaneRange}` : `Alt+${tabRange}`
      const diffClickSeg: HitSegment<BottomRailAction> = {
        text: theme.style('Diff', 'Z9'),
        hitId: 'diff',
      }
      const configSeg: HitSegment<BottomRailAction> = {
        text: theme.style('Config', 'Z9'),
        hitId: 'config',
      }
      const launcherSeg: HitSegment<BottomRailAction> = {
        text: theme.style('Launcher', 'Z9'),
        hitId: 'launcher',
      }
      const quitRight: readonly HitSegment<BottomRailAction>[] = [
        neutralSeg('^C', 'Quit', 'quit'),
        { text: ' ' },
      ]

      let leftSegs: HitSegment<BottomRailAction>[]
      if (breakpoint === 'narrow') {
        const fullNarrow = joinHitSegments<BottomRailAction>(
          [
            neutralSeg(tabHintKey, 'Tab', 'cycle-tab'),
            neutralSeg('Tab', 'Nav', 'toggle-focus'),
            ...(showDiff ? [diffClickSeg] : []),
            ...(showLauncher ? [launcherSeg] : []),
          ],
          ' ',
          ' ',
        )
        const baseNarrow = joinHitSegments<BottomRailAction>(
          [
            neutralSeg(tabHintKey, 'Tab', 'cycle-tab'),
            neutralSeg('Tab', 'Nav', 'toggle-focus'),
            ...(showLauncher ? [launcherSeg] : []),
          ],
          ' ',
          ' ',
        )
        leftSegs =
          segmentsWidth(fullNarrow) + 1 + segmentsWidth(quitRight) <= safeWidth
            ? fullNarrow
            : baseNarrow
      } else if (breakpoint === 'medium') {
        leftSegs = joinHitSegments<BottomRailAction>(
          [
            neutralSeg(tabHintKey, 'Tab', 'cycle-tab'),
            neutralSeg('Tab', 'Nav', 'toggle-focus'),
            ...(showDiff ? [diffClickSeg] : []),
            configSeg,
            ...(showLauncher ? [launcherSeg] : []),
          ],
          sep,
          ' ',
        )
      } else {
        leftSegs = joinHitSegments<BottomRailAction>(
          [
            neutralSeg(tabHintKey, 'Tab', 'cycle-tab'),
            neutralSeg('Tab', 'Nav mode', 'toggle-focus'),
            neutralSeg('^⇧F', 'Search'),
            ...(showDiff ? [diffClickSeg] : []),
            configSeg,
            ...(showLauncher ? [launcherSeg] : []),
          ],
          sep,
          ' ',
        )
      }
      return commit(leftSegs, quitRight)
    }

    if (canFollowUpRun(state)) {
      const showLauncher = canReturnToLauncher(state)
      const followUpSeg: HitSegment<BottomRailAction> = {
        text: `${theme.hotkey('f', true)} ${theme.style('Follow up a0', 'Z10', undefined, { bold: true })}`,
        hitId: 'follow-up',
      }
      const followUpShortSeg: HitSegment<BottomRailAction> = {
        text: `${theme.hotkey('f', true)} ${theme.style('Follow up', 'Z10', undefined, { bold: true })}`,
        hitId: 'follow-up',
      }
      const launcherSeg: HitSegment<BottomRailAction> = {
        text: `${theme.hotkey('n', true)} ${theme.style('Launcher', 'Z10', undefined, { bold: true })}`,
        hitId: 'launcher',
      }
      const configSeg: HitSegment<BottomRailAction> = {
        text: `${theme.hotkey('c', true)} ${theme.style('Config', 'Z9')}`,
        hitId: 'config',
      }
      const shortQuitRight: readonly HitSegment<BottomRailAction>[] = [
        neutralSeg('q', 'Quit', 'quit'),
        { text: ' ' },
      ]
      const fullQuitRight: readonly HitSegment<BottomRailAction>[] = [
        neutralSeg('q', 'Quit (preserve summary)', 'quit'),
        { text: ' ' },
      ]

      let leftSegs: HitSegment<BottomRailAction>[]
      let rightSegs: readonly HitSegment<BottomRailAction>[]
      if (breakpoint === 'narrow') {
        const navSeg: HitSegment<BottomRailAction> = {
          text: theme.style(narrowPaneRange, 'Z10', undefined, { bold: true }),
          hitId: 'cycle-tab',
        }
        const candidates: HitSegment<BottomRailAction>[][] = []
        if (showLauncher) {
          if (showDiff) {
            candidates.push(
              joinHitSegments([navSeg, followUpShortSeg, diffKeySeg, launcherSeg], ' ', ' '),
            )
          }
          candidates.push(
            joinHitSegments([navSeg, followUpSeg, launcherSeg], ' ', ' '),
            joinHitSegments([navSeg, followUpShortSeg, launcherSeg], ' ', ' '),
          )
        } else {
          if (showDiff) {
            candidates.push(joinHitSegments([navSeg, followUpSeg, diffKeySeg], ' ', ' '))
            candidates.push(joinHitSegments([navSeg, followUpShortSeg, diffKeySeg], ' ', ' '))
          }
          candidates.push(joinHitSegments([navSeg, followUpSeg], ' ', ' '))
        }
        leftSegs =
          candidates.find(
            (candidate) =>
              segmentsWidth(candidate) + 1 + segmentsWidth(shortQuitRight) <= safeWidth,
          ) ??
          candidates[candidates.length - 1] ??
          []
        rightSegs = shortQuitRight
      } else if (breakpoint === 'medium') {
        const items: HitSegment<BottomRailAction>[] = [
          neutralSeg('j/k', 'Sel'),
          neutralSeg(tabRange, 'Tab', 'cycle-tab'),
          followUpSeg,
          ...(showDiff ? [diffKeySeg] : []),
          ...(showLauncher ? [launcherSeg] : []),
          configSeg,
        ]
        leftSegs = joinHitSegments(items, sep, ' ')
        rightSegs = shortQuitRight
      } else {
        const items: HitSegment<BottomRailAction>[] = [
          neutralSeg('j/k', 'Select'),
          neutralSeg(tabRange, 'Tab', 'cycle-tab'),
          neutralSeg('^⇧F', 'Search'),
          followUpSeg,
          ...(showDiff ? [diffKeySeg] : []),
          ...(showLauncher ? [launcherSeg] : []),
          configSeg,
        ]
        leftSegs = joinHitSegments(items, sep, ' ')
        rightSegs =
          segmentsWidth(leftSegs) + 1 + segmentsWidth(fullQuitRight) <= safeWidth
            ? fullQuitRight
            : shortQuitRight
      }

      return commit(leftSegs, rightSegs)
    }

    const steerEnabled = canSteerRun(state)
    const pruneEnabled = canPruneAgent(state, selectedAgent)
    const expandEnabled = canExpandAgent(state, selectedAgent)
    const configEnabled = true
    const showLauncher = canReturnToLauncher(state)

    const verbSeg = (
      key: string,
      label: string,
      enabled: boolean,
      hitId: BottomRailAction,
    ): HitSegment<BottomRailAction> => ({
      text: `${theme.hotkey(key, enabled)} ${theme.style(label, enabled ? 'Z9' : 'Z7')}`,
      hitId,
      enabled,
    })
    const tightVerbSeg = (
      key: string,
      label: string,
      enabled: boolean,
      hitId: BottomRailAction,
    ): HitSegment<BottomRailAction> => ({
      text: `${theme.hotkey(key, enabled)}${theme.style(label, enabled ? 'Z9' : 'Z7')}`,
      hitId,
      enabled,
    })

    const baseVerbList: HitSegment<BottomRailAction>[] = [
      this.focusMode === 'nav'
        ? verbSeg('i', 'Type', true, 'focus-composer')
        : verbSeg('s', 'Steer', steerEnabled, 'steer'),
      ...(showDiff ? [diffKeySeg] : []),
      verbSeg('p', 'Prune', pruneEnabled, 'prune'),
      verbSeg('x', 'Expand', expandEnabled, 'expand'),
      verbSeg('c', 'Config', configEnabled, 'config'),
    ]
    const verbList = showLauncher
      ? [...baseVerbList, verbSeg('n', 'Launcher', true, 'launcher')]
      : baseVerbList

    const shortRunId = truncateToWidth(state.runId, 14, '…', false)
    const shortPauseRight: readonly HitSegment<BottomRailAction>[] = [
      neutralSeg('q', 'Pause', 'quit'),
      { text: ' ' },
    ]
    const idPauseRight: readonly HitSegment<BottomRailAction>[] = [
      neutralSeg('q', `Pause (${shortRunId})`, 'quit'),
      { text: ' ' },
    ]
    const resumePauseRight: readonly HitSegment<BottomRailAction>[] = [
      neutralSeg('q', `Pause (sprawl resume ${shortRunId})`, 'quit'),
      { text: ' ' },
    ]

    let leftSegs: HitSegment<BottomRailAction>[]
    let rightSegs: readonly HitSegment<BottomRailAction>[]
    if (breakpoint === 'narrow') {
      const navSeg: HitSegment<BottomRailAction> = {
        text: theme.style(narrowPaneRange, 'Z10', undefined, { bold: true }),
        hitId: 'cycle-tab',
      }
      const primaryVerb =
        this.focusMode === 'nav'
          ? verbSeg('i', 'Type', true, 'focus-composer')
          : verbSeg('s', 'Steer', steerEnabled, 'steer')
      const tightPrimaryVerb =
        this.focusMode === 'nav'
          ? tightVerbSeg('i', 'Type', true, 'focus-composer')
          : tightVerbSeg('s', 'Steer', steerEnabled, 'steer')
      const baseNarrowVerbs: HitSegment<BottomRailAction>[] = [
        primaryVerb,
        verbSeg('p', 'Prune', pruneEnabled, 'prune'),
        verbSeg('x', 'Exp', expandEnabled, 'expand'),
        verbSeg('c', 'Cfg', configEnabled, 'config'),
      ]
      const diffNarrowVerbs = [primaryVerb, diffKeySeg, ...baseNarrowVerbs.slice(1)]
      const tightBase: HitSegment<BottomRailAction>[] = [
        navSeg,
        tightPrimaryVerb,
        tightVerbSeg('p', 'Prune', pruneEnabled, 'prune'),
        tightVerbSeg('x', 'Exp', expandEnabled, 'expand'),
        tightVerbSeg('c', 'Cfg', configEnabled, 'config'),
      ]
      const tightWithDiff = [navSeg, tightPrimaryVerb, diffKeySeg, ...tightBase.slice(2)]
      const candidates: HitSegment<BottomRailAction>[][] = []
      if (showLauncher) {
        const launcherFull = verbSeg('n', 'Launcher', true, 'launcher')
        const launcherShort = verbSeg('n', 'New', true, 'launcher')
        const launcherTight = tightVerbSeg('n', 'New', true, 'launcher')
        if (showDiff) {
          candidates.push(
            joinHitSegments([navSeg, ...diffNarrowVerbs, launcherFull], ' ', ' '),
            joinHitSegments([navSeg, ...diffNarrowVerbs, launcherShort], ' ', ' '),
            joinHitSegments([...tightWithDiff, launcherTight], ' ', ' '),
          )
        }
        candidates.push(
          joinHitSegments([navSeg, ...baseNarrowVerbs, launcherFull], ' ', ' '),
          joinHitSegments([navSeg, ...baseNarrowVerbs, launcherShort], ' ', ' '),
          joinHitSegments([...tightBase, launcherTight], ' ', ' '),
        )
      } else {
        if (showDiff) {
          candidates.push(
            joinHitSegments([navSeg, ...diffNarrowVerbs], ' ', ' '),
            joinHitSegments(tightWithDiff, ' ', ' '),
          )
        }
        candidates.push(
          joinHitSegments([navSeg, ...baseNarrowVerbs], ' ', ' '),
          joinHitSegments(tightBase, ' ', ' '),
        )
      }
      leftSegs =
        candidates.find(
          (candidate) => segmentsWidth(candidate) + 1 + segmentsWidth(shortPauseRight) <= safeWidth,
        ) ??
        candidates[candidates.length - 1] ??
        []
      rightSegs = shortPauseRight
    } else if (breakpoint === 'medium') {
      const fullMedium = joinHitSegments(
        [neutralSeg('j/k', 'Sel'), neutralSeg(tabRange, 'Tab', 'cycle-tab'), ...verbList],
        sep,
        ' ',
      )
      if (segmentsWidth(fullMedium) + 1 + segmentsWidth(idPauseRight) <= safeWidth) {
        leftSegs = fullMedium
        rightSegs = idPauseRight
      } else if (segmentsWidth(fullMedium) + 1 + segmentsWidth(shortPauseRight) <= safeWidth) {
        leftSegs = fullMedium
        rightSegs = shortPauseRight
      } else {
        const compactNav: HitSegment<BottomRailAction>[] = [
          { text: ' ' },
          { text: theme.style('j/k', 'Z10', undefined, { bold: true }) },
          { text: theme.style('·', 'Z6') },
          { text: theme.style(tabRange, 'Z10', undefined, { bold: true }), hitId: 'cycle-tab' },
        ]
        const compactDouble: HitSegment<BottomRailAction>[] = [
          ...compactNav,
          { text: '  ' },
          ...joinHitSegments(verbList, '  '),
        ]
        const compactSingle: HitSegment<BottomRailAction>[] = [
          ...compactNav,
          { text: ' ' },
          ...joinHitSegments(verbList, ' '),
        ]
        const compactShortLauncher: HitSegment<BottomRailAction>[] = [
          ...compactNav,
          { text: ' ' },
          ...joinHitSegments([...baseVerbList, verbSeg('n', 'New', true, 'launcher')], ' '),
        ]
        if (segmentsWidth(compactDouble) + 1 + segmentsWidth(shortPauseRight) <= safeWidth) {
          leftSegs = compactDouble
        } else if (segmentsWidth(compactSingle) + 1 + segmentsWidth(shortPauseRight) <= safeWidth) {
          leftSegs = compactSingle
        } else {
          leftSegs = showLauncher ? compactShortLauncher : compactDouble
        }
        rightSegs = shortPauseRight
      }
    } else {
      const fullWide = joinHitSegments(
        [
          neutralSeg('j/k', 'Select'),
          neutralSeg(tabRange, 'Tab', 'cycle-tab'),
          neutralSeg('^⇧F', 'Search'),
          ...verbList,
        ],
        sep,
        ' ',
      )
      const mediumNavWide = joinHitSegments(
        [neutralSeg('j/k', 'Sel'), neutralSeg(tabRange, 'Tab', 'cycle-tab'), ...verbList],
        sep,
        ' ',
      )
      if (segmentsWidth(fullWide) + 1 + segmentsWidth(resumePauseRight) <= safeWidth) {
        leftSegs = fullWide
        rightSegs = resumePauseRight
      } else if (segmentsWidth(fullWide) + 1 + segmentsWidth(idPauseRight) <= safeWidth) {
        leftSegs = fullWide
        rightSegs = idPauseRight
      } else if (segmentsWidth(fullWide) + 1 + segmentsWidth(shortPauseRight) <= safeWidth) {
        leftSegs = fullWide
        rightSegs = shortPauseRight
      } else {
        leftSegs = mediumNavWide
        rightSegs = shortPauseRight
      }
    }

    return commit(leftSegs, rightSegs)
  }
}
