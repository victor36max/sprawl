import {
  type Component,
  type Focusable,
  Input,
  Key,
  matchesKey,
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
  positionInputCursorOnClick,
} from './mouse-hit'
import type { ExposureTheme } from './theme'
import type { SteerDockMode, SteerTarget } from './types'

export { BottomActionRailComponent, type BottomRailAction } from './action-rail'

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
  readonly onConfirm: (agentId: string, descendantCount: number, reason?: string) => void
  readonly onCancel: () => void
}

export type ConfirmBarAction = 'confirm' | 'cancel'

export const PRUNE_REASON_PLACEHOLDER = 'reason (optional, #dead-ends)…'

export class PruneConfirmBarComponent implements Component, Focusable {
  private pending: PruneConfirmState | undefined
  private readonly reasonInput: Input
  private readonly theme: ExposureTheme
  private readonly callbacks: PruneConfirmCallbacks
  private isFocused = false
  private inputStartCol: number | undefined
  private inputEndCol: number | undefined
  private hitSpans: readonly HitSpan<ConfirmBarAction>[] = []
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined
  readonly capturesViewportInput = true

  constructor(theme: ExposureTheme, callbacks: PruneConfirmCallbacks) {
    this.theme = theme
    this.callbacks = callbacks
    this.reasonInput = new Input({
      prompt: '▸ ',
      placeholder: PRUNE_REASON_PLACEHOLDER,
      placeholderStyle: (text: string) => theme.style(text, 'Z7'),
    })
  }

  get focused(): boolean {
    return this.isFocused
  }

  set focused(value: boolean) {
    if (this.isFocused === value) {
      return
    }
    this.isFocused = value
    this.reasonInput.focused = value && this.pending !== undefined
    this.invalidate()
  }

  isOpen(): boolean {
    return this.pending !== undefined
  }

  getPending(): PruneConfirmState | undefined {
    return this.pending
  }

  getReason(): string {
    return this.reasonInput.getValue()
  }

  openFor(agentId: string, descendantCount: number): void {
    this.pending = { agentId, descendantCount }
    this.reasonInput.setValue('')
    this.reasonInput.focused = this.isFocused
    this.invalidate()
  }

  private resetPendingState(): void {
    this.pending = undefined
    this.reasonInput.setValue('')
    this.reasonInput.focused = false
    this.inputStartCol = undefined
    this.inputEndCol = undefined
    this.invalidate()
  }

  close(): void {
    if (this.pending === undefined) {
      return
    }
    this.resetPendingState()
  }

  private confirmPending(): void {
    if (!this.pending) {
      return
    }
    const target = this.pending
    const trimmed = this.reasonInput.getValue().trim()
    this.resetPendingState()
    this.callbacks.onConfirm(
      target.agentId,
      target.descendantCount,
      trimmed.length > 0 ? trimmed : undefined,
    )
  }

  private cancelPending(): void {
    if (!this.pending) {
      return
    }
    this.resetPendingState()
    this.callbacks.onCancel()
  }

  handleInput(data: string): void {
    if (!this.pending) {
      return
    }
    if (matchesKey(data, Key.escape)) {
      this.cancelPending()
      return
    }
    if (matchesKey(data, Key.enter)) {
      this.confirmPending()
      return
    }
    if (this.reasonInput.getValue().length === 0) {
      if (matchesKey(data, 'y')) {
        this.confirmPending()
        return
      }
      if (matchesKey(data, 'n')) {
        this.cancelPending()
        return
      }
    }
    this.reasonInput.handleInput(data)
    this.invalidate()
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
      this.confirmPending()
      return mouseHandled()
    }
    if (action === 'cancel') {
      this.cancelPending()
      return mouseHandled()
    }
    if (
      this.inputStartCol !== undefined &&
      this.inputEndCol !== undefined &&
      event.x >= this.inputStartCol &&
      event.x < this.inputEndCol
    ) {
      positionInputCursorOnClick(this.reasonInput, event, this.inputStartCol)
      this.invalidate()
      return { handled: true, focus: true, render: true }
    }
    return mouseHandled(false)
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
    this.reasonInput.invalidate()
  }

  render(width: number): readonly string[] {
    if (!this.pending) {
      this.hitSpans = []
      this.inputStartCol = undefined
      this.inputEndCol = undefined
      return EMPTY_LINES
    }
    const safeWidth = Math.max(1, Math.floor(width))
    if (this.cachedLines !== undefined && this.cachedWidth === safeWidth) {
      return this.cachedLines
    }
    const { theme } = this
    const { agentId, descendantCount } = this.pending
    const hasReason = this.reasonInput.getValue().length > 0
    const fullChildText =
      descendantCount > 0
        ? ` & ${String(descendantCount)} ${descendantCount === 1 ? 'child' : 'children'}`
        : ''
    const compactChildText = descendantCount > 0 ? ` +${String(descendantCount)}c` : ''
    const makeLeftPrompt = (childText: string): string =>
      ` ${theme.style('╳╳', 'FILTRATION', undefined, { bold: true })} ${theme.style(`Prune ${agentId}${childText}?`, 'Z10', undefined, { bold: true })}`

    const fullLeftPrompt = makeLeftPrompt(fullChildText)
    const compactLeftPrompt = makeLeftPrompt(compactChildText)

    const fullRightSegs: readonly HitSegment<ConfirmBarAction>[] = [
      {
        text: `${theme.hotkey(hasReason ? '↵' : 'y', true)} ${theme.style('Yes', 'Z10')}`,
        hitId: 'confirm',
      },
      { text: '  ' },
      {
        text: theme.style(hasReason ? '[Esc] Cancel' : '[n/Esc] Cancel', 'Z8'),
        hitId: 'cancel',
      },
      { text: ' ' },
    ]
    const compactRightSegs: readonly HitSegment<ConfirmBarAction>[] = [
      {
        text: `${theme.hotkey(hasReason ? '↵' : 'y', true)} ${theme.style('Yes', 'Z10')}`,
        hitId: 'confirm',
      },
      { text: ' ' },
      { text: theme.style('[Esc]', 'Z8'), hitId: 'cancel' },
      { text: ' ' },
    ]

    const separator = theme.style(' │ ', 'Z6')
    const sepWidth = visibleWidth(separator)
    const segsWidth = (segs: readonly HitSegment<ConfirmBarAction>[]): number =>
      segs.reduce((sum, seg) => sum + visibleWidth(seg.text), 0)

    const tiers = [
      { leftPrompt: fullLeftPrompt, rightSegs: fullRightSegs },
      { leftPrompt: fullLeftPrompt, rightSegs: compactRightSegs },
      { leftPrompt: compactLeftPrompt, rightSegs: compactRightSegs },
    ].map((tier) => {
      const leftWidth = visibleWidth(tier.leftPrompt)
      const rightWidth = segsWidth(tier.rightSegs)
      const midWidth = safeWidth - leftWidth - sepWidth - rightWidth - 1
      return { ...tier, leftWidth, midWidth }
    })

    const COMFORTABLE_INPUT_WIDTH = 18
    const MIN_INPUT_WIDTH = 10
    const chosen =
      tiers.find((tier) => tier.midWidth >= COMFORTABLE_INPUT_WIDTH) ??
      tiers.find((tier) => tier.midWidth >= MIN_INPUT_WIDTH) ??
      tiers[tiers.length - 1]!

    let leftSegs: readonly HitSegment<ConfirmBarAction>[]
    if (chosen.midWidth >= MIN_INPUT_WIDTH) {
      const rawInput = this.reasonInput.render(chosen.midWidth)[0] ?? ''
      const paintedInput = theme.paintLine(rawInput, chosen.midWidth, 'GATE_BG', 'Z10')
      this.inputStartCol = chosen.leftWidth + sepWidth
      this.inputEndCol = this.inputStartCol + chosen.midWidth
      leftSegs = [{ text: chosen.leftPrompt }, { text: separator }, { text: paintedInput }]
    } else {
      this.inputStartCol = undefined
      this.inputEndCol = undefined
      leftSegs = [{ text: chosen.leftPrompt }]
    }

    const { line, hits } = alignLeftRightWithHits<ConfirmBarAction>({
      theme,
      left: leftSegs,
      right: chosen.rightSegs,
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
