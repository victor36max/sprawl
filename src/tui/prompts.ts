import {
  type Component,
  type Focusable,
  Input,
  Key,
  Markdown,
  matchesKey,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import type { ExposureTheme } from './theme'
import {
  type AgentNodeView,
  canExpandAgent,
  canOpenGate,
  canPruneAgent,
  canSteerRun,
  type ExposureState,
  type HumanGateProposalView,
  PROSE_MAX_MEASURE,
  type PromotionMode,
  resolveViewportBreakpoint,
  type RunMode,
  type SteerTarget,
} from './types'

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
    this.isFocused = value
    this.input.focused = value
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
  }

  close(): void {
    this.open = false
    this.input.setValue('')
  }

  toggleTarget(): void {
    if (!this.agentId) {
      this.scope = 'global'
      return
    }
    this.scope = this.scope === 'global' ? 'agent' : 'global'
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
  }

  invalidate(): void {
    this.input.invalidate()
  }

  render(width: number): readonly string[] {
    if (!this.open) {
      return []
    }
    const safeWidth = Math.max(10, Math.floor(width))
    const { theme } = this
    const target = this.getTarget()
    const targetLabel = target.scope === 'global' ? '#global' : target.agentId

    const headerLeft = `${theme.style('▎', 'FILTRATION', undefined, { bold: true })} ${theme.style('STEER →', 'Z8')} ${theme.style(targetLabel, 'FILTRATION', undefined, { bold: true })}`
    const headerRight =
      safeWidth >= 70
        ? theme.style('[Tab] Target · [Enter] Post · [Esc] Close', 'Z8')
        : theme.style('[Tab] [Enter] [Esc]', 'Z8')
    const topRow = theme.alignLeftRight(headerLeft, headerRight, safeWidth, 'Z4')

    const inputWidth = Math.max(4, safeWidth - 2)
    const inputLines = this.input.render(inputWidth)
    const rawInputLine = inputLines[0] ?? ''
    const middleRow = theme.paintLine(
      `${theme.style('▎', 'FILTRATION', undefined, { bold: true })} ${rawInputLine}`,
      safeWidth,
      'Z4',
    )

    const bottomRow = theme.paintLine(theme.style('─'.repeat(safeWidth), 'Z5'), safeWidth, 'Z2')
    return [topRow, middleRow, bottomRow]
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
  }

  close(): void {
    this.pending = undefined
  }

  handleInput(data: string): void {
    if (!this.pending) {
      return
    }
    if (matchesKey(data, 'y') || matchesKey(data, Key.enter)) {
      const target = this.pending
      this.pending = undefined
      this.callbacks.onConfirm(target.agentId, target.descendantCount)
      return
    }
    if (matchesKey(data, 'n') || matchesKey(data, Key.escape)) {
      this.pending = undefined
      this.callbacks.onCancel()
    }
  }

  invalidate(): void {}

  render(width: number): readonly string[] {
    if (!this.pending) {
      return []
    }
    const safeWidth = Math.max(10, Math.floor(width))
    const { theme } = this
    const { agentId, descendantCount } = this.pending
    const childText =
      descendantCount > 0
        ? ` & ${String(descendantCount)} ${descendantCount === 1 ? 'child' : 'children'}`
        : ''
    const prompt = `${theme.style('╳╳', 'FILTRATION', undefined, { bold: true })} ${theme.style(`Prune ${agentId}${childText}?`, 'Z10', undefined, { bold: true })}`
    const actions = `${theme.hotkey('y', true)} ${theme.style('Yes', 'Z10')}  ${theme.style('[n/Esc] Cancel', 'Z8')}`
    return [theme.alignLeftRight(` ${prompt}`, `${actions} `, safeWidth, 'GATE_BG')]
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

    const steerEnabled = canSteerRun(state)
    const pruneEnabled = canPruneAgent(state, selectedAgent)
    const expandEnabled = canExpandAgent(state, selectedAgent)
    const gateEnabled = canOpenGate(state)

    const verb = (key: string, label: string, enabled: boolean): string =>
      `${theme.hotkey(key, enabled)} ${theme.style(label, enabled ? 'Z9' : 'Z7')}`

    const sep = theme.style(' · ', 'Z6')
    const verbs = [
      verb('s', 'Steer', steerEnabled),
      verb('p', 'Prune', pruneEnabled),
      verb('x', 'Expand', expandEnabled),
      verb('a', 'Gate', gateEnabled),
    ].join(sep)

    let left: string
    let right: string
    if (breakpoint === 'narrow') {
      const narrowVerbs = [
        verb('s', 'Steer', steerEnabled),
        verb('p', 'Prune', pruneEnabled),
        verb('x', 'Exp', expandEnabled),
        verb('a', 'Gate', gateEnabled),
      ].join(' ')
      const nav = theme.style('0-4', 'Z10', undefined, { bold: true })
      left = ` ${nav} ${narrowVerbs}`
      right = `${theme.style('q', 'Z10', undefined, { bold: true })} ${theme.style('Pause', 'Z8')} `
    } else if (breakpoint === 'medium') {
      const nav = [
        `${theme.style('j/k', 'Z10', undefined, { bold: true })} ${theme.style('Sel', 'Z8')}`,
        `${theme.style('1-4', 'Z10', undefined, { bold: true })} ${theme.style('Tab', 'Z8')}`,
      ].join(sep)
      left = ` ${nav}${sep}${verbs}`
      right = `${theme.style('q', 'Z10', undefined, { bold: true })} ${theme.style(`Pause (${state.runId})`, 'Z8')} `
    } else {
      const nav = [
        `${theme.style('j/k', 'Z10', undefined, { bold: true })} ${theme.style('Select', 'Z8')}`,
        `${theme.style('1-4', 'Z10', undefined, { bold: true })} ${theme.style('Tab', 'Z8')}`,
        `${theme.style('^⇧F', 'Z10', undefined, { bold: true })} ${theme.style('Search', 'Z8')}`,
      ].join(sep)
      left = ` ${nav}${sep}${verbs}`
      right = `${theme.style('q', 'Z10', undefined, { bold: true })} ${theme.style(`Pause (sprawl resume ${state.runId})`, 'Z8')} `
    }

    const line = theme.alignLeftRight(left, right, safeWidth, 'Z2')
    this.cachedWidth = safeWidth
    this.cachedLines = [line]
    return this.cachedLines
  }
}

export interface HumanGateOverlayCallbacks {
  readonly onAccept: (proposalId: string, promotionMode: PromotionMode) => void
  readonly onSteer: (proposalId: string) => void
  readonly onExpand: (proposalId: string) => void
  readonly onClose: () => void
}

export class HumanGateOverlayComponent implements Component {
  private readonly proposal: HumanGateProposalView
  private readonly runId: string
  private readonly mode: RunMode
  private readonly theme: ExposureTheme
  private readonly callbacks: HumanGateOverlayCallbacks
  private promotionMode: PromotionMode
  readonly capturesViewportInput = true

  constructor(
    proposal: HumanGateProposalView,
    runId: string,
    mode: RunMode,
    theme: ExposureTheme,
    callbacks: HumanGateOverlayCallbacks,
  ) {
    this.proposal = proposal
    this.runId = runId
    this.mode = mode
    this.theme = theme
    this.callbacks = callbacks
    this.promotionMode = mode === 'repo' ? 'branch' : 'export'
  }

  getPromotionMode(): PromotionMode {
    return this.promotionMode
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.callbacks.onClose()
      return
    }
    if (matchesKey(data, 'b') && this.mode === 'repo') {
      this.promotionMode = this.promotionMode === 'branch' ? 'patch' : 'branch'
      return
    }
    if (matchesKey(data, 'a')) {
      this.callbacks.onAccept(this.proposal.proposalId, this.promotionMode)
      return
    }
    if (matchesKey(data, 's')) {
      this.callbacks.onSteer(this.proposal.proposalId)
      return
    }
    if (matchesKey(data, 'e')) {
      this.callbacks.onExpand(this.proposal.proposalId)
    }
  }

  invalidate(): void {}

  render(width: number): readonly string[] {
    const safeWidth = Math.max(40, Math.floor(width))
    const innerWidth = Math.max(20, safeWidth - 4)
    const proseWidth = Math.min(PROSE_MAX_MEASURE, innerWidth)
    const { theme, proposal } = this

    const frameTop = theme.paintLine(
      theme.style(`╭${'─'.repeat(Math.max(0, safeWidth - 2))}╮`, 'FILTRATION'),
      safeWidth,
      'Z4',
    )
    const frameBottom = theme.paintLine(
      theme.style(`╰${'─'.repeat(Math.max(0, safeWidth - 2))}╯`, 'FILTRATION'),
      safeWidth,
      'Z4',
    )
    const frameRow = (content: string): string =>
      theme.paintLine(
        `${theme.style('│', 'FILTRATION')} ${theme.paintLine(content, innerWidth, 'Z4')} ${theme.style('│', 'FILTRATION')}`,
        safeWidth,
        'Z4',
      )

    const lines: string[] = [frameTop]

    const headerLeft = `${theme.filtrationPill('FILTER · GATE')} ${theme.style(`${proposal.agentId} [${proposal.harness}]`, 'Z10', undefined, { bold: true })}`
    const headerRight = theme.style(
      `${proposal.proposalId}${proposal.deltaLabel ? ` · ${proposal.deltaLabel}` : ''}`,
      'FILTRATION',
      undefined,
      { bold: true },
    )
    lines.push(frameRow(theme.alignLeftRight(headerLeft, headerRight, innerWidth, 'Z4')))
    lines.push(frameRow(theme.style('─'.repeat(innerWidth), 'Z5')))

    // Proposal summary
    lines.push(frameRow(theme.style('PROPOSAL SUMMARY', 'Z8')))
    const summaryMd = new Markdown(proposal.summary, 0, 0, theme.markdownTheme('Z4'), {
      color: (text: string) => theme.style(text, 'Z9'),
    })
    for (const row of summaryMd.render(proseWidth)) {
      lines.push(frameRow(row))
    }
    lines.push(frameRow(''))

    // Adversarial Critic verdict & notes
    const verdictLabel =
      proposal.criticVerdict === 'approved'
        ? theme.style('CRITIC APPROVED', 'FILTRATION', undefined, { bold: true })
        : proposal.criticVerdict === 'rejected'
          ? theme.style('CRITIC REJECTED ╳╳', 'Z7', undefined, { bold: true })
          : theme.style('CRITIC PENDING', 'Z8')
    lines.push(frameRow(`${theme.style('ADVERSARIAL CRITIC', 'Z8')} · ${verdictLabel}`))
    for (const row of wrapTextWithAnsi(theme.style(proposal.criticNotes, 'Z9'), proseWidth)) {
      lines.push(frameRow(row))
    }
    lines.push(frameRow(''))

    // Mode-aware diff stats or artifacts
    if (this.mode === 'repo' && proposal.diffStats) {
      const { filesChanged, insertions, deletions, files } = proposal.diffStats
      lines.push(
        frameRow(
          `${theme.style('DIFF STATS', 'Z8')} · ${theme.style(`${String(filesChanged)} files`, 'Z10', undefined, { bold: true })} ${theme.style(`+${String(insertions)}/-${String(deletions)}`, 'Z9')}`,
        ),
      )
      if (files && files.length > 0) {
        for (const file of files.slice(0, 6)) {
          lines.push(frameRow(theme.style(`  ${file}`, 'Z8')))
        }
      }
      const modeDesc =
        this.promotionMode === 'branch'
          ? `Branch (sprawl/${this.runId})`
          : `Squash patch (.sprawl/runs/${this.runId}/result/solution.patch)`
      lines.push(
        frameRow(
          `${theme.style('PROMOTION', 'Z8')} · ${theme.style(modeDesc, 'Z10', undefined, { bold: true })}  ${theme.style('[b] Toggle', 'Z8')}`,
        ),
      )
      lines.push(frameRow(''))
    } else if (proposal.artifacts && proposal.artifacts.length > 0) {
      lines.push(frameRow(theme.style('ARTIFACTS', 'Z8')))
      for (const artifact of proposal.artifacts.slice(0, 6)) {
        lines.push(frameRow(theme.style(`  • ${artifact}`, 'Z9')))
      }
      lines.push(frameRow(''))
    }

    if (proposal.keyFindings && proposal.keyFindings.length > 0) {
      lines.push(frameRow(theme.style('KEY #FINDINGS', 'Z8')))
      for (const finding of proposal.keyFindings.slice(0, 4)) {
        for (const wrapped of wrapTextWithAnsi(theme.style(`  · ${finding}`, 'Z9'), proseWidth)) {
          lines.push(frameRow(wrapped))
        }
      }
      lines.push(frameRow(''))
    }

    lines.push(frameRow(theme.style('─'.repeat(innerWidth), 'Z5')))
    const actionsLine = [
      `${theme.hotkey('a', true)} ${theme.style('Accept & Promote', 'Z10', undefined, { bold: true })}`,
      `${theme.hotkey('s', true)} ${theme.style('Steer', 'Z9')}`,
      `${theme.hotkey('e', true)} ${theme.style('Expand', 'Z9')}`,
      theme.style('[Esc] Back', 'Z8'),
    ].join('  ')
    lines.push(frameRow(actionsLine))
    lines.push(frameBottom)

    return lines
  }
}
