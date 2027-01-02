import {
  type Component,
  CURSOR_MARKER,
  Editor,
  type Focusable,
  isKeyRelease,
  Key,
  matchesKey,
  renderFakeCursor,
  stripTerminalSequences,
  truncateToWidth,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@earendil-works/pi-tui'
import { harnessSupportsLiveSteer } from '@/adapters/driver'
import {
  formatLiveElapsedSeconds,
  getExposureCadenceGlyph,
  isLiveActiveRunState,
  resolveAgentLiveActivity,
} from './exposure-cadence'
import {
  alignLeftRightWithHits,
  findHitAt,
  type HitSegment,
  type HitSpan,
  isLeftClick,
  mouseHandled,
  sanitizeMouseResult,
} from './mouse-hit'
import { createExposureEditorTheme } from './settings-submenus'
import type { ExposureTheme } from './theme'
import {
  type AgentNodeView,
  type ComposerSubmitPayload,
  type ComposerWhiteboardCommand,
  type ExposureState,
  hasActivePendingQuestion,
  isTerminalAgentStatus,
  resolveViewportBreakpoint,
} from './types'

export const LEAD_AGENT_ID = 'a0'
export const MAX_COMPOSER_INPUT_ROWS = 4
export const ESC_DOUBLE_TAP_WINDOW_MS = 1_000

const EMPTY_LINES: readonly string[] = Object.freeze([])
const INLINE_MENTION_PREFIX = /^@(global|a\d+(?:\.\d+)*)(?:(\s+)([\s\S]*))?$/i
const WHITEBOARD_COMMAND_PREFIX = /^\/(dead-end|finding)(?:(\s+)([\s\S]*))?$/i
const FAKE_CURSOR_PREFIX = renderFakeCursor('\0').split('\0')[0] ?? ''

export interface ParsedComposerInput {
  readonly targetAgentId: string | null
  readonly displayTarget: string
  readonly message: string
  readonly hasInlineMention: boolean
  readonly mentionToken?: string
  readonly command?: ComposerWhiteboardCommand
  readonly commandToken?: string
  readonly isTargetValid: boolean
}

/**
 * Parses an optional leading `/dead-end <text>`, `/finding <text>`, `@aN <msg>`,
 * or `@global <msg>` prefix from composer input, falling back to `selectedTarget` (default `'a0'`).
 */
export function parseComposerInput(
  rawText: string,
  availableAgentIds: readonly string[],
  selectedTarget: string = LEAD_AGENT_ID,
): ParsedComposerInput {
  const leadingTrimmed = rawText.replace(/^\s+/, '')
  const slashMatch = WHITEBOARD_COMMAND_PREFIX.exec(leadingTrimmed)
  if (slashMatch !== null) {
    const rawCommand = slashMatch[1] ?? ''
    const hasSeparator = slashMatch[2] !== undefined
    const body = (slashMatch[3] ?? '').trim()
    const isDeadEnd = rawCommand.toLowerCase() === 'dead-end'
    return {
      targetAgentId: null,
      displayTarget: isDeadEnd ? '#dead-ends' : '#findings',
      message: hasSeparator ? body : '',
      hasInlineMention: false,
      command: isDeadEnd ? 'dead_end' : 'finding',
      commandToken: `/${rawCommand}`,
      isTargetValid: true,
    }
  }

  const match = INLINE_MENTION_PREFIX.exec(leadingTrimmed)
  if (match !== null) {
    const rawTarget = match[1] ?? ''
    const hasSeparator = match[2] !== undefined
    const body = (match[3] ?? '').trim()
    if (rawTarget.toLowerCase() === 'global') {
      return {
        targetAgentId: null,
        displayTarget: '#global',
        message: hasSeparator ? body : '',
        hasInlineMention: true,
        mentionToken: `@${rawTarget}`,
        isTargetValid: true,
      }
    }
    const matchedAgent = availableAgentIds.find(
      (id) => id.toLowerCase() === rawTarget.toLowerCase(),
    )
    const resolvedId = matchedAgent ?? rawTarget.toLowerCase()
    return {
      targetAgentId: resolvedId,
      displayTarget: resolvedId,
      message: hasSeparator ? body : '',
      hasInlineMention: true,
      mentionToken: `@${rawTarget}`,
      isTargetValid: matchedAgent !== undefined,
    }
  }

  return {
    targetAgentId: selectedTarget,
    displayTarget: selectedTarget,
    message: rawText.trim(),
    hasInlineMention: false,
    isTargetValid: true,
  }
}

export function listActiveChildAgents(state: ExposureState): readonly AgentNodeView[] {
  if (!isLiveActiveRunState(state)) {
    return []
  }
  return state.agents.filter(
    (agent) => agent.id !== LEAD_AGENT_ID && !isTerminalAgentStatus(agent.status),
  )
}

export function isLeadAgentBusy(state: ExposureState): boolean {
  if (!isLiveActiveRunState(state)) {
    return false
  }
  const lead = state.agents.find((agent) => agent.id === LEAD_AGENT_ID)
  if (!lead) {
    return state.status === 'booting'
  }
  return lead.status === 'running' || lead.status === 'queued'
}

export function isTargetAgentBusy(state: ExposureState, targetAgentId: string | null): boolean {
  if (!isLiveActiveRunState(state) || targetAgentId === null) {
    return false
  }
  if (targetAgentId === LEAD_AGENT_ID) {
    return isLeadAgentBusy(state)
  }
  const target = state.agents.find((agent) => agent.id === targetAgentId)
  return target !== undefined && (target.status === 'running' || target.status === 'queued')
}

export type ComposerDeliveryCue =
  | 'send'
  | 'steer_live'
  | 'queue_next'
  | 'post_dead_end'
  | 'post_finding'

/**
 * Resolves the truthful pre-send delivery cue for the currently targeted agent or whiteboard command:
 * - `'post_dead_end'` when typing a `/dead-end` hard-constraint note
 * - `'post_finding'` when typing a `/finding` broadcast note
 * - `'steer_live'` when the target agent is `running` and supports live mid-turn `steer()`
 * - `'queue_next'` when the target agent is `running` on a queued-only harness
 * - `'send'` otherwise (idle/sleeping/queued target, `#global`, or non-live run)
 */
export function resolveComposerDeliveryCue(
  state: ExposureState,
  parsed: Pick<ParsedComposerInput, 'targetAgentId' | 'isTargetValid' | 'command'>,
): ComposerDeliveryCue {
  if (parsed.command === 'dead_end') {
    return 'post_dead_end'
  }
  if (parsed.command === 'finding') {
    return 'post_finding'
  }
  if (!isLiveActiveRunState(state) || !parsed.isTargetValid || parsed.targetAgentId === null) {
    return 'send'
  }
  const target = state.agents.find((agent) => agent.id === parsed.targetAgentId)
  if (target === undefined || target.status !== 'running') {
    return 'send'
  }
  const liveSteer = target.supportsLiveSteer ?? harnessSupportsLiveSteer(target.harness)
  return liveSteer ? 'steer_live' : 'queue_next'
}

function highlightLeadingMentionInRow(
  rawLine: string,
  mentionToken: string,
  theme: ExposureTheme,
  isValid: boolean,
): string {
  // Only highlight when the raw line starts cleanly with optional spaces + the exact plain token
  // followed by whitespace (avoiding splitting ANSI cursor sequences if the cursor is inside the token).
  const leadingSpacesMatch = /^(\s*)/.exec(rawLine)
  const leadingSpaces = leadingSpacesMatch?.[1] ?? ''
  const rest = rawLine.slice(leadingSpaces.length)
  if (!rest.startsWith(mentionToken)) {
    return rawLine
  }
  const afterToken = rest.slice(mentionToken.length)
  if (afterToken.length > 0 && !/^\s/.test(stripTerminalSequences(afterToken))) {
    return rawLine
  }
  const styledToken = isValid
    ? theme.style(mentionToken, 'FILTRATION', 'Z4', { bold: true })
    : theme.style(mentionToken, 'Z8', 'Z4', { bold: true })
  return `${leadingSpaces}${styledToken}${afterToken}`
}

export type ComposerDockHit = 'cycle-target' | 'stop-lead' | 'stop-all' | 'send' | 'toggle-focus'

export interface ComposerDockCallbacks {
  readonly onSubmit: (payload: ComposerSubmitPayload) => void
  readonly onEscape: () => void
  readonly onNonEscapeInput?: () => void
  readonly onToggleFocus: () => void
  readonly onFocusRequested: () => void
  readonly onInterruptLead: () => void
  readonly onStopAllActive: () => void
  readonly onTargetChanged?: (targetAgentId: string) => void
  readonly onHeightChanged?: (height: number) => void
  readonly onResetTextSelection?: () => void
  readonly nowMs?: () => number
}

export class ComposerDockComponent implements Component, Focusable {
  get capturesViewportInput(): boolean {
    return this.editor.capturesViewportInput
  }

  private readonly editor: Editor
  private readonly theme: ExposureTheme
  private readonly callbacks: ComposerDockCallbacks
  private readonly nowMs: () => number

  private state: ExposureState
  private recipientTarget: string = LEAD_AGENT_ID
  private cadenceFrame: number | undefined
  private isFocused = false
  private headerHits: readonly HitSpan<ComposerDockHit>[] = []
  private lastWindowStart = 0
  private lastVisibleInputRows = 1
  private lastRenderedHeight = 3
  private lastEditorOffsetX = 4

  private cachedWidth: number | undefined
  private cachedClockKey: string | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    tui: TUI,
    state: ExposureState,
    theme: ExposureTheme,
    callbacks: ComposerDockCallbacks,
  ) {
    this.state = state
    this.theme = theme
    this.callbacks = callbacks
    this.nowMs = callbacks.nowMs ?? (() => Date.now())

    this.editor = new Editor(
      tui,
      createExposureEditorTheme(theme, () => this.isFocused),
      { paddingX: 0 },
    )
    this.editor.onChange = () => {
      this.invalidate()
    }
    this.editor.onSubmit = (rawText: string) => {
      this.submitRawText(rawText)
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
    this.editor.focused = value
    this.invalidate()
  }

  isVisible(): boolean {
    return this.state.readOnly !== true
  }

  getRecipientTarget(): string {
    return this.recipientTarget
  }

  setRecipientTarget(agentId: string): void {
    const normalized = agentId.trim() || LEAD_AGENT_ID
    if (this.recipientTarget === normalized) {
      return
    }
    this.recipientTarget = normalized
    this.invalidate()
    this.callbacks.onTargetChanged?.(this.recipientTarget)
  }

  getSelectableTargets(): readonly string[] {
    const targets: string[] = [LEAD_AGENT_ID]
    for (const child of listActiveChildAgents(this.state)) {
      if (!targets.includes(child.id)) {
        targets.push(child.id)
      }
    }
    return targets
  }

  cycleRecipientTarget(): string {
    const targets = this.getSelectableTargets()
    if (targets.length <= 1) {
      this.recipientTarget = LEAD_AGENT_ID
      this.invalidate()
      return this.recipientTarget
    }
    const idx = targets.indexOf(this.recipientTarget)
    const next = targets[(idx + 1) % targets.length] ?? LEAD_AGENT_ID
    this.recipientTarget = next
    this.invalidate()
    this.callbacks.onTargetChanged?.(this.recipientTarget)
    return this.recipientTarget
  }

  getText(): string {
    return this.editor.getText()
  }

  setText(text: string): void {
    this.editor.setText(text)
    this.invalidate()
  }

  getLastRenderedHeight(): number {
    return this.isVisible() ? this.lastRenderedHeight : 0
  }

  getHeaderActionAtColumn(col: number): ComposerDockHit | undefined {
    return findHitAt(this.headerHits, col, 0)
  }

  setState(state: ExposureState): void {
    if (this.state === state) {
      return
    }
    this.state = state
    if (this.recipientTarget !== LEAD_AGENT_ID) {
      const stillActive = listActiveChildAgents(state).some(
        (child) => child.id === this.recipientTarget,
      )
      if (!stillActive) {
        this.recipientTarget = LEAD_AGENT_ID
      }
    }
    this.invalidate()
  }

  setCadenceFrame(frame: number | undefined): boolean {
    if (this.cadenceFrame === frame) {
      return false
    }
    this.cadenceFrame = frame
    if (isLeadAgentBusy(this.state) || listActiveChildAgents(this.state).length > 0) {
      this.invalidate()
      return true
    }
    return false
  }

  refreshLiveClock(): boolean {
    const nextKey = this.computeClockKey(this.nowMs())
    if (nextKey === this.cachedClockKey) {
      return false
    }
    this.invalidate()
    return true
  }

  submitCurrentDraft(): boolean {
    const raw = this.editor.getText()
    if (raw.trim().length === 0) {
      return false
    }
    this.editor.setText('')
    return this.submitRawText(raw)
  }

  private submitRawText(rawText: string): boolean {
    const availableIds = this.getSelectableTargets()
    const parsed = parseComposerInput(rawText, availableIds, this.recipientTarget)
    if (parsed.message.length === 0 || (parsed.hasInlineMention && !parsed.isTargetValid)) {
      // Preserve incomplete `/dead-end`, `/finding`, or `@aN` prefixes in editor instead of discarding
      if ((parsed.hasInlineMention || parsed.command !== undefined) && rawText.trim().length > 0) {
        this.editor.setText(rawText)
      }
      this.invalidate()
      return false
    }
    this.editor.addToHistory(rawText.trim())
    this.invalidate()
    this.callbacks.onSubmit({
      targetAgentId: parsed.targetAgentId,
      message: parsed.message,
      rawInput: rawText.trim(),
      ...(parsed.command !== undefined ? { command: parsed.command } : {}),
    })
    return true
  }

  handleInput(data: string): void {
    if (!this.isVisible()) {
      return
    }
    if (matchesKey(data, Key.tab)) {
      this.callbacks.onToggleFocus()
      return
    }
    if (matchesKey(data, Key.escape)) {
      this.callbacks.onEscape()
      return
    }
    if (!isKeyRelease(data)) {
      this.callbacks.onNonEscapeInput?.()
    }
    this.editor.handleInput(data)
    this.invalidate()
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.isVisible() || !isLeftClick(event)) {
      return undefined
    }
    if (event.y === 0) {
      const hit = this.getHeaderActionAtColumn(event.x)
      this.callbacks.onResetTextSelection?.()
      if (hit === 'cycle-target') {
        this.cycleRecipientTarget()
        this.callbacks.onFocusRequested()
        return mouseHandled()
      }
      if (hit === 'stop-lead') {
        this.callbacks.onInterruptLead()
        return mouseHandled()
      }
      if (hit === 'stop-all') {
        this.callbacks.onStopAllActive()
        return mouseHandled()
      }
      if (hit === 'send') {
        this.callbacks.onFocusRequested()
        this.submitCurrentDraft()
        return mouseHandled()
      }
      if (hit === 'toggle-focus') {
        this.callbacks.onToggleFocus()
        return mouseHandled()
      }
      this.callbacks.onFocusRequested()
      return mouseHandled()
    }

    if (event.y >= 1 && event.y <= this.lastVisibleInputRows) {
      this.callbacks.onResetTextSelection?.()
      this.callbacks.onFocusRequested()
      const editorWidth = Math.max(1, event.width - this.lastEditorOffsetX)
      const editorRow = event.y - 1 + this.lastWindowStart + 1
      const res = this.editor.handleMouse({
        ...event,
        x: Math.max(0, event.x - this.lastEditorOffsetX),
        y: editorRow,
        width: editorWidth,
        height: this.lastVisibleInputRows + 2,
      })
      this.invalidate()
      return (
        sanitizeMouseResult(res, { keepFocus: true }) ?? {
          handled: true,
          focus: true,
          render: true,
        }
      )
    }

    return undefined
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedClockKey = undefined
    this.cachedLines = undefined
    this.editor.invalidate()
  }

  private computeClockKey(now: number): string {
    const lead = this.state.agents.find((agent) => agent.id === LEAD_AGENT_ID)
    if (lead && lead.status === 'running' && isLiveActiveRunState(this.state)) {
      const activity = resolveAgentLiveActivity(lead, this.state.streamEntries, now)
      return `lead:${activity.phase}:${activity.toolName ?? ''}:${formatLiveElapsedSeconds(activity.workingElapsedMs)}`
    }
    return `idle:${this.state.status}:${this.state.leadWaitingReason ?? ''}`
  }

  private buildHeaderSegments(
    safeWidth: number,
    parsed: ParsedComposerInput,
    now: number,
  ): {
    readonly left: HitSegment<ComposerDockHit>[]
    readonly right: HitSegment<ComposerDockHit>[]
  } {
    const { theme, state } = this
    const breakpoint = resolveViewportBreakpoint(safeWidth)
    const leadBusy = isLeadAgentBusy(state)
    const activeChildren = listActiveChildAgents(state)
    const activeChildCount = activeChildren.length
    const hasDraft = parsed.message.length > 0

    const focusBar = this.isFocused
      ? theme.style('▎', 'FILTRATION', undefined, { bold: true })
      : theme.style('│', 'Z6')

    const isWhiteboardCommand = parsed.command !== undefined
    const isChildOrOverrideTarget =
      !isWhiteboardCommand &&
      ((parsed.hasInlineMention && parsed.isTargetValid) || this.recipientTarget !== LEAD_AGENT_ID)
    const pillText = isWhiteboardCommand
      ? `To: ${parsed.displayTarget}`
      : `To: ${parsed.displayTarget} ▾`
    const styledPill = theme.isNoColor
      ? `[${pillText}]`
      : parsed.hasInlineMention && !parsed.isTargetValid
        ? theme.style(` ${pillText} `, 'Z8', 'Z5', { bold: true })
        : isChildOrOverrideTarget
          ? theme.style(` ${pillText} `, 'FILTRATION', 'Z5', { bold: true })
          : theme.style(` ${pillText} `, 'Z10', 'Z5', { bold: true })

    const left: HitSegment<ComposerDockHit>[] = [
      { text: `${focusBar} ` },
      { text: styledPill, hitId: 'cycle-target', enabled: !isWhiteboardCommand },
    ]

    const cadenceGlyph =
      this.cadenceFrame !== undefined ? getExposureCadenceGlyph(this.cadenceFrame) : '▒▒'

    const hasPendingQuestion = hasActivePendingQuestion(state)

    if (parsed.command === 'dead_end') {
      const cueLabel =
        breakpoint === 'wide' ? 'POST TO #dead-ends · HARD CONSTRAINT' : 'HARD CONSTRAINT'
      left.push({
        text: ` ${theme.style(cueLabel, this.isFocused && hasDraft ? 'Z9' : 'Z8')}`,
      })
    } else if (parsed.command === 'finding') {
      const cueLabel = breakpoint === 'wide' ? 'POST TO #findings · BROADCAST' : 'BROADCAST'
      left.push({
        text: ` ${theme.style(cueLabel, this.isFocused && hasDraft ? 'Z9' : 'Z8')}`,
      })
    } else if (parsed.hasInlineMention && !parsed.isTargetValid) {
      left.push({
        text: ` ${theme.style(breakpoint === 'narrow' ? 'inactive target' : `@${parsed.displayTarget} is not active`, 'Z8')}`,
      })
    } else if (hasPendingQuestion && !leadBusy && state.readOnly !== true) {
      left.push({
        text: ` ${theme.filtrationPill('NEEDS INPUT')}`,
      })
    } else if (leadBusy) {
      const lead = state.agents.find((agent) => agent.id === LEAD_AGENT_ID)
      const activity = lead
        ? resolveAgentLiveActivity(lead, state.streamEntries, now)
        : { phase: 'thinking' as const, phaseElapsedMs: 0, workingElapsedMs: 0 }
      const elapsed = formatLiveElapsedSeconds(activity.workingElapsedMs)
      const pulse = theme.style(cadenceGlyph, 'FILTRATION', undefined, { bold: true })
      if (breakpoint === 'narrow') {
        left.push({ text: ` ${pulse} ${theme.style(elapsed, 'Z9')}` })
      } else {
        const phaseLabel =
          activity.phase === 'tool' && activity.toolName
            ? `a0 ${activity.toolName} · ${elapsed}`
            : `a0 working · ${elapsed}`
        left.push({ text: ` ${pulse} ${theme.style(phaseLabel, 'Z9')}` })
      }
    } else if (activeChildCount > 0) {
      const pulse = theme.style(cadenceGlyph, 'Z9')
      const label =
        breakpoint === 'narrow'
          ? `${String(activeChildCount)} active`
          : `${String(activeChildCount)} ${activeChildCount === 1 ? 'child' : 'children'} running`
      left.push({ text: ` ${pulse} ${theme.style(label, 'Z8')}` })
    } else if (!this.isFocused) {
      const navBadge = theme.isNoColor ? '[NAV]' : theme.style(' NAV ', 'Z10', 'Z5', { bold: true })
      left.push({ text: ` ${navBadge}` })
    } else if (state.leadWaitingReason === 'interrupted') {
      left.push({
        text: ` ${theme.style(breakpoint === 'narrow' ? 'interrupted' : 'a0 interrupted · type to redirect', 'Z8')}`,
      })
    } else if (state.leadWaitingReason === 'stopped_all') {
      left.push({
        text: ` ${theme.style(breakpoint === 'narrow' ? 'stopped' : 'stopped · ready for next direction', 'Z8')}`,
      })
    }

    const sep = theme.style(' · ', 'Z6')
    const right: HitSegment<ComposerDockHit>[] = []
    const deliveryCue = resolveComposerDeliveryCue(state, parsed)
    const sendActionText =
      deliveryCue === 'post_dead_end'
        ? breakpoint === 'narrow'
          ? 'Post'
          : 'Post dead end'
        : deliveryCue === 'post_finding'
          ? breakpoint === 'narrow'
            ? 'Post'
            : 'Post finding'
          : deliveryCue === 'steer_live'
            ? 'Steer live'
            : deliveryCue === 'queue_next'
              ? 'Queue next'
              : 'Send'

    const sendSeg = (compact: boolean): HitSegment<ComposerDockHit> => {
      const label = `${compact ? '[↵]' : '[Enter]'} ${sendActionText}`
      return {
        text: hasDraft
          ? theme.style(label, 'FILTRATION', undefined, { bold: true })
          : deliveryCue === 'steer_live'
            ? theme.style(label, 'Z9')
            : theme.style(label, 'Z8'),
        hitId: 'send',
        enabled: true,
      }
    }

    if (leadBusy) {
      right.push(
        sendSeg(breakpoint !== 'wide'),
        { text: sep },
        {
          text: theme.style('[Esc] Interrupt', 'FILTRATION', undefined, { bold: true }),
          hitId: 'stop-lead',
          enabled: true,
        },
      )
      if (activeChildCount > 0 && breakpoint !== 'narrow') {
        const stopAllLabel =
          breakpoint === 'wide'
            ? `[Esc×2] Stop All (${String(activeChildCount)})`
            : `[×2] All(${String(activeChildCount)})`
        right.push(
          { text: sep },
          {
            text: theme.style(stopAllLabel, 'Z10', undefined, { bold: true }),
            hitId: 'stop-all',
            enabled: true,
          },
        )
      }
      right.push({ text: ' ' })
    } else if (activeChildCount > 0) {
      const stopAllLabel =
        breakpoint === 'narrow'
          ? `[×2] All(${String(activeChildCount)})`
          : `[Esc×2] Stop All (${String(activeChildCount)})`
      right.push(
        sendSeg(breakpoint !== 'wide'),
        { text: sep },
        {
          text: theme.style(stopAllLabel, 'FILTRATION', undefined, { bold: true }),
          hitId: 'stop-all',
          enabled: true,
        },
        { text: ' ' },
      )
    } else {
      const focusToggleLabel = this.isFocused
        ? breakpoint === 'narrow'
          ? '[Tab]'
          : '[Tab] Nav'
        : breakpoint === 'narrow'
          ? '[i] Type'
          : '[i/Tab] Type'
      if (breakpoint === 'wide') {
        right.push(
          sendSeg(false),
          { text: sep },
          { text: theme.style('[⇧Enter] Newline', 'Z8') },
          { text: sep },
          {
            text: theme.style(focusToggleLabel, this.isFocused ? 'Z8' : 'FILTRATION', undefined, {
              bold: !this.isFocused,
            }),
            hitId: 'toggle-focus',
            enabled: true,
          },
          { text: ' ' },
        )
      } else if (breakpoint === 'medium') {
        right.push(
          sendSeg(false),
          { text: sep },
          {
            text: theme.style(focusToggleLabel, this.isFocused ? 'Z8' : 'FILTRATION', undefined, {
              bold: !this.isFocused,
            }),
            hitId: 'toggle-focus',
            enabled: true,
          },
          { text: ' ' },
        )
      } else {
        right.push(
          sendSeg(true),
          { text: ' ' },
          {
            text: theme.style(focusToggleLabel, this.isFocused ? 'Z8' : 'FILTRATION', undefined, {
              bold: !this.isFocused,
            }),
            hitId: 'toggle-focus',
            enabled: true,
          },
          { text: ' ' },
        )
      }
    }

    return { left, right }
  }

  private renderEmptyInputRow(editorWidth: number, targetDisplay: string): string {
    const { theme, state } = this
    const hasPendingQuestion = hasActivePendingQuestion(state)
    const basePlaceholder =
      hasPendingQuestion && targetDisplay === LEAD_AGENT_ID
        ? "Reply to Lead's question..."
        : `Message ${targetDisplay}…`
    const placeholderText = this.isFocused
      ? basePlaceholder
      : `${basePlaceholder} (press i or Enter to type)`
    if (this.isFocused) {
      const cursor = `${CURSOR_MARKER}${renderFakeCursor(' ')}`
      const remaining = Math.max(0, editorWidth - 1)
      const fittedPlaceholder =
        remaining > 0 ? truncateToWidth(placeholderText, remaining, '…', false) : ''
      return fittedPlaceholder.length > 0
        ? `${cursor}${theme.style(fittedPlaceholder, 'Z7', 'Z4')}`
        : cursor
    }
    const fittedPlaceholder = truncateToWidth(placeholderText, editorWidth, '…', false)
    return theme.style(fittedPlaceholder, 'Z7', 'Z4')
  }

  render(width: number): readonly string[] {
    if (!this.isVisible()) {
      this.headerHits = []
      this.lastRenderedHeight = 0
      return EMPTY_LINES
    }

    const safeWidth = Math.max(1, Math.floor(width))
    const now = this.nowMs()
    const clockKey = this.computeClockKey(now)
    if (
      this.cachedLines !== undefined &&
      this.cachedWidth === safeWidth &&
      this.cachedClockKey === clockKey
    ) {
      return this.cachedLines
    }

    const { theme } = this
    const rawText = this.editor.getText()
    const availableIds = this.getSelectableTargets()
    const parsed = parseComposerInput(rawText, availableIds, this.recipientTarget)

    const { left, right } = this.buildHeaderSegments(safeWidth, parsed, now)
    const { line: headerRow, hits } = alignLeftRightWithHits<ComposerDockHit>({
      theme,
      left,
      right,
      width: safeWidth,
      bgToken: 'Z4',
      row: 0,
    })

    const hasGutter = safeWidth >= 6
    const editorOffsetX = hasGutter ? 4 : safeWidth >= 3 ? 2 : 0
    const editorWidth = Math.max(1, safeWidth - editorOffsetX)
    this.lastEditorOffsetX = editorOffsetX

    const focusBar = this.isFocused
      ? theme.style('▎', 'FILTRATION', undefined, { bold: true })
      : theme.style('│', 'Z6')

    const inputRows: string[] = []
    if (rawText.length === 0) {
      this.lastWindowStart = 0
      this.lastVisibleInputRows = 1
      const emptyContent = this.renderEmptyInputRow(editorWidth, parsed.displayTarget)
      const prefix = hasGutter
        ? `${focusBar} ${theme.style('▸', this.isFocused ? 'FILTRATION' : 'Z7', undefined, { bold: this.isFocused })} `
        : safeWidth >= 3
          ? `${focusBar} `
          : ''
      inputRows.push(theme.paintLine(`${prefix}${emptyContent}`, safeWidth, 'Z4', 'Z10'))
    } else {
      const renderedEditor = this.editor.render(editorWidth)
      const contentLines = renderedEditor.length >= 3 ? renderedEditor.slice(1, -1) : renderedEditor
      const safeContent = contentLines.length > 0 ? contentLines : ['']

      let windowStart = 0
      if (safeContent.length > MAX_COMPOSER_INPUT_ROWS) {
        let cursorRowIdx = safeContent.findIndex(
          (line) =>
            line.includes(CURSOR_MARKER) ||
            (FAKE_CURSOR_PREFIX.length > 0 && line.includes(FAKE_CURSOR_PREFIX)),
        )
        if (cursorRowIdx === -1) {
          cursorRowIdx = Math.min(safeContent.length - 1, this.editor.getCursor().line)
        }
        windowStart = Math.max(
          0,
          Math.min(
            safeContent.length - MAX_COMPOSER_INPUT_ROWS,
            cursorRowIdx - MAX_COMPOSER_INPUT_ROWS + 1,
          ),
        )
      }
      const visibleSlice = safeContent.slice(windowStart, windowStart + MAX_COMPOSER_INPUT_ROWS)
      this.lastWindowStart = windowStart
      this.lastVisibleInputRows = visibleSlice.length

      for (let i = 0; i < visibleSlice.length; i += 1) {
        let lineText = visibleSlice[i] ?? ''
        if (windowStart === 0 && i === 0) {
          if (parsed.hasInlineMention && parsed.mentionToken) {
            lineText = highlightLeadingMentionInRow(
              lineText,
              parsed.mentionToken,
              theme,
              parsed.isTargetValid,
            )
          } else if (parsed.command !== undefined && parsed.commandToken) {
            lineText = highlightLeadingMentionInRow(lineText, parsed.commandToken, theme, true)
          }
        }
        const prefix = hasGutter
          ? i === 0
            ? `${focusBar} ${theme.style('▸', this.isFocused ? 'FILTRATION' : 'Z7', undefined, { bold: this.isFocused })} `
            : `${focusBar}   `
          : safeWidth >= 3
            ? `${focusBar} `
            : ''
        inputRows.push(theme.paintLine(`${prefix}${lineText}`, safeWidth, 'Z4', 'Z10'))
      }
    }

    const bottomHairline = theme.paintLine(
      theme.style('─'.repeat(safeWidth), 'Z5'),
      safeWidth,
      'Z2',
    )
    const lines = [headerRow, ...inputRows, bottomHairline]

    const prevHeight = this.lastRenderedHeight
    this.lastRenderedHeight = lines.length
    this.headerHits = hits
    this.cachedWidth = safeWidth
    this.cachedClockKey = clockKey
    this.cachedLines = lines

    if (prevHeight !== lines.length) {
      this.callbacks.onHeightChanged?.(lines.length)
    }

    return lines
  }
}
