import {
  type Component,
  decodePrintableKey,
  Key,
  Markdown,
  matchesKey,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import { WINNER_PATCH_FILENAME } from '@/workspace/index'
import type { ExposureTheme } from './theme'
import {
  type HumanGateProposalView,
  PROSE_MAX_MEASURE,
  type PromotionMode,
  type RunMode,
} from './types'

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
  private readonly getMaxHeight: (() => number | undefined) | undefined
  private readonly summaryMarkdown: Markdown
  private promotionMode: PromotionMode
  private scrollOffset = 0
  private lastBodyCount = 0
  private lastVisibleBodyCount = 0
  private cachedWidth: number | undefined
  private cachedMaxHeight: number | undefined
  private cachedPromotionMode: PromotionMode | undefined
  private cachedScrollOffset: number | undefined
  private cachedLines: readonly string[] | undefined
  readonly capturesViewportInput = true

  constructor(
    proposal: HumanGateProposalView,
    runId: string,
    mode: RunMode,
    theme: ExposureTheme,
    callbacks: HumanGateOverlayCallbacks,
    getMaxHeight?: () => number | undefined,
  ) {
    this.proposal = proposal
    this.runId = runId
    this.mode = mode
    this.theme = theme
    this.callbacks = callbacks
    this.getMaxHeight = getMaxHeight
    this.promotionMode = mode === 'repo' ? 'branch' : 'export'
    this.summaryMarkdown = new Markdown(proposal.summary, 0, 0, theme.markdownTheme('Z4'), {
      color: (text: string) => theme.style(text, 'Z9'),
    })
  }

  getPromotionMode(): PromotionMode {
    return this.promotionMode
  }

  getScrollOffset(): number {
    return this.scrollOffset
  }

  private scrollBy(delta: number): void {
    const maxOffset = Math.max(0, this.lastBodyCount - this.lastVisibleBodyCount)
    const next = Math.max(0, Math.min(maxOffset, this.scrollOffset + delta))
    if (next !== this.scrollOffset) {
      this.scrollOffset = next
      this.invalidate()
    }
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.callbacks.onClose()
      return
    }
    if (matchesKey(data, 'b') && this.mode === 'repo' && this.proposal.diffStats !== undefined) {
      this.promotionMode = this.promotionMode === 'branch' ? 'patch' : 'branch'
      this.invalidate()
      return
    }
    if (matchesKey(data, 'j') || matchesKey(data, Key.down)) {
      this.scrollBy(1)
      return
    }
    if (matchesKey(data, 'k') || matchesKey(data, Key.up)) {
      this.scrollBy(-1)
      return
    }
    if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.space)) {
      this.scrollBy(Math.max(1, this.lastVisibleBodyCount - 1))
      return
    }
    if (matchesKey(data, Key.pageUp)) {
      this.scrollBy(-Math.max(1, this.lastVisibleBodyCount - 1))
      return
    }
    if (matchesKey(data, Key.home) || matchesKey(data, 'g')) {
      this.scrollBy(-this.lastBodyCount)
      return
    }
    if (
      matchesKey(data, Key.end) ||
      matchesKey(data, Key.shift('g')) ||
      (decodePrintableKey(data) ?? data) === 'G'
    ) {
      this.scrollBy(this.lastBodyCount)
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

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === 'wheel' && event.wheelDelta) {
      const before = this.scrollOffset
      this.scrollBy(event.wheelDelta < 0 ? -3 : 3)
      return { handled: true, render: this.scrollOffset !== before }
    }
    return undefined
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedMaxHeight = undefined
    this.cachedPromotionMode = undefined
    this.cachedScrollOffset = undefined
    this.cachedLines = undefined
    this.summaryMarkdown.invalidate()
  }

  private isRootSynthesisProposal(): boolean {
    const { proposal } = this
    return (
      proposal.isRootSynthesis === true ||
      (proposal.agentId === 'a0' && (proposal.depth === undefined || proposal.depth === 0))
    )
  }

  private formatScopeLabel(compact = false): string {
    const { proposal } = this
    if (this.isRootSynthesisProposal()) {
      return compact ? `ROOT · ${proposal.agentId}` : `ROOT SYNTHESIS · ${proposal.agentId}`
    }
    if (proposal.depth !== undefined && proposal.depth > 0) {
      return compact
        ? `BRANCH · ${proposal.agentId} (d${String(proposal.depth)})`
        : `SUB-BRANCH · ${proposal.agentId} (depth ${String(proposal.depth)})`
    }
    return compact ? `ROOT · ${proposal.agentId}` : `ROOT BRANCH · ${proposal.agentId}`
  }

  private buildConsequenceLines(
    innerWidth: number,
    framed: boolean,
    safeWidth: number,
  ): readonly string[] {
    const { theme, proposal } = this
    const stopCount = proposal.activeOtherAgentCount ?? proposal.activeSiblingCount ?? 0
    const isWarning = stopCount > 0
    const surfaceBg = isWarning ? 'GATE_BG' : 'Z4'
    const rawText = isWarning
      ? `! Accepting ends the run and stops ${String(stopCount)} active agent${stopCount === 1 ? '' : 's'}`
      : 'Accepting ends the run and promotes this solution.'

    const styled = isWarning
      ? `${theme.style('!', 'FILTRATION', surfaceBg, { bold: true })} ${theme.style(rawText.slice(2), 'Z10', surfaceBg, { bold: true })}`
      : theme.style(rawText, 'Z8', surfaceBg)

    const wrapped = wrapTextWithAnsi(styled, Math.max(1, innerWidth))
    return wrapped.map((line) =>
      framed
        ? theme.paintLine(
            `${theme.style('│', 'Z5', 'Z4')} ${theme.paintLine(line, innerWidth, surfaceBg)} ${theme.style('│', 'Z5', 'Z4')}`,
            safeWidth,
            'Z4',
          )
        : theme.paintLine(line, safeWidth, surfaceBg),
    )
  }

  private buildActionsLine(
    innerWidth: number,
    canTogglePromo: boolean,
    promoTag: string,
  ): { readonly line: string; readonly includesPromo: boolean } {
    const { theme } = this
    const acceptFull = `${theme.hotkey('a', true)} ${theme.style('Accept & Finish Run', 'Z10', undefined, { bold: true })}`
    const acceptMedium = `${theme.hotkey('a', true)} ${theme.style('Accept & Finish', 'Z10', undefined, { bold: true })}`
    const acceptCompact = `${theme.hotkey('a', true)} ${theme.style('Accept', 'Z10', undefined, { bold: true })}`
    const steerFull = `${theme.hotkey('s', true)} ${theme.style('Request Revision', 'Z9')}`
    const steerCompact = `${theme.hotkey('s', true)} ${theme.style('Revise', 'Z9')}`
    const expandFull = `${theme.hotkey('e', true)} ${theme.style('Expand More', 'Z9')}`
    const expandCompact = `${theme.hotkey('e', true)} ${theme.style('Expand', 'Z9')}`
    const dismissFull = theme.style('[Esc] Dismiss (Keep Running)', 'Z8')
    const dismissCompact = theme.style('[Esc] Dismiss', 'Z8')
    const dismissTiny = theme.style('[Esc] Back', 'Z8')

    const candidates: Array<{ readonly line: string; readonly includesPromo: boolean }> = []
    if (canTogglePromo) {
      const promoFull = `${theme.hotkey('b', true)} ${theme.style(`Mode:${promoTag}`, 'Z9')}`
      const promoCompact = `${theme.hotkey('b', true)} ${theme.style(promoTag, 'Z9')}`
      candidates.push(
        {
          line: [acceptFull, steerFull, expandFull, promoFull, dismissFull].join('  '),
          includesPromo: true,
        },
        {
          line: [acceptFull, steerFull, expandFull, promoCompact, dismissFull].join('  '),
          includesPromo: true,
        },
        {
          line: [acceptFull, steerFull, expandFull, promoCompact, dismissCompact].join('  '),
          includesPromo: true,
        },
        {
          line: [acceptMedium, steerCompact, expandCompact, promoCompact, dismissCompact].join(
            '  ',
          ),
          includesPromo: true,
        },
        {
          line: [acceptMedium, steerCompact, expandCompact, promoCompact, dismissCompact].join(' '),
          includesPromo: true,
        },
        {
          line: [acceptCompact, steerCompact, expandCompact, promoCompact, dismissCompact].join(
            ' ',
          ),
          includesPromo: true,
        },
      )
    }
    candidates.push(
      { line: [acceptFull, steerFull, expandFull, dismissFull].join('  '), includesPromo: false },
      {
        line: [acceptFull, steerFull, expandFull, dismissCompact].join('  '),
        includesPromo: false,
      },
      {
        line: [acceptMedium, steerCompact, expandCompact, dismissCompact].join('  '),
        includesPromo: false,
      },
      {
        line: [acceptCompact, steerCompact, expandCompact, dismissCompact].join('  '),
        includesPromo: false,
      },
      {
        line: [acceptCompact, steerCompact, expandCompact, dismissTiny].join(' '),
        includesPromo: false,
      },
    )

    for (const candidate of candidates) {
      if (visibleWidth(candidate.line) <= innerWidth) {
        return candidate
      }
    }
    return candidates[candidates.length - 1] ?? { line: '', includesPromo: false }
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const rawMaxHeight = this.getMaxHeight?.()
    const maxHeight = rawMaxHeight !== undefined ? Math.max(1, Math.floor(rawMaxHeight)) : undefined

    if (
      this.cachedLines !== undefined &&
      this.cachedWidth === safeWidth &&
      this.cachedMaxHeight === maxHeight &&
      this.cachedPromotionMode === this.promotionMode &&
      this.cachedScrollOffset === this.scrollOffset
    ) {
      return this.cachedLines
    }

    const framed = safeWidth >= 5
    const innerWidth = framed ? safeWidth - 4 : safeWidth
    const proseWidth = Math.min(PROSE_MAX_MEASURE, innerWidth)
    const { theme, proposal } = this

    // Sharp 0px Exposure Record Z4 sheet framed by single Z5 hairline rules (zero FILTRATION on chrome).
    const frameTop = theme.paintLine(theme.style('─'.repeat(safeWidth), 'Z5'), safeWidth, 'Z4')
    const frameBottom = frameTop
    const frameRow = (content: string): string =>
      framed
        ? theme.paintLine(
            `${theme.style('│', 'Z5')} ${theme.paintLine(content, innerWidth, 'Z4')} ${theme.style('│', 'Z5')}`,
            safeWidth,
            'Z4',
          )
        : theme.paintLine(content, safeWidth, 'Z4')

    const scopeLabel = this.formatScopeLabel(false)
    const compactScopeLabel = this.formatScopeLabel(true)
    const headerRight = theme.style(
      `${proposal.proposalId}${proposal.deltaLabel ? ` · ${proposal.deltaLabel}` : ''}`,
      'FILTRATION',
      undefined,
      { bold: true },
    )
    const fullHeaderLeft = `${theme.filtrationPill('FILTER · GATE')} ${theme.style(scopeLabel, 'Z10', undefined, { bold: true })} ${theme.style(`[${proposal.harness}]`, 'Z8')}`
    const compactHeaderLeft = `${theme.filtrationPill('GATE')} ${theme.style(compactScopeLabel, 'Z10', undefined, { bold: true })} ${theme.style(`[${proposal.harness}]`, 'Z8')}`
    const headerLeft =
      visibleWidth(fullHeaderLeft) + 1 + visibleWidth(headerRight) <= innerWidth
        ? fullHeaderLeft
        : compactHeaderLeft
    const headerRow = frameRow(theme.alignLeftRight(headerLeft, headerRight, innerWidth, 'Z4'))
    const dividerRow = frameRow(theme.style('─'.repeat(innerWidth), 'Z5'))

    const bodyLines: string[] = []

    // Scope & active sibling metadata row when provided
    const isRootSynthesis = this.isRootSynthesisProposal()
    const metaParts: string[] = [scopeLabel]
    if (
      proposal.activeSiblingCount !== undefined &&
      !(
        isRootSynthesis &&
        proposal.activeSiblingCount === 0 &&
        proposal.activeOtherAgentCount !== undefined
      )
    ) {
      metaParts.push(`Active siblings: ${String(proposal.activeSiblingCount)}`)
    }
    if (proposal.activeOtherAgentCount !== undefined) {
      metaParts.push(
        isRootSynthesis
          ? `Active child branches: ${String(proposal.activeOtherAgentCount)}`
          : `Other active agents: ${String(proposal.activeOtherAgentCount)}`,
      )
    }
    if (metaParts.length > 1 || headerLeft !== fullHeaderLeft) {
      for (const wrapped of wrapTextWithAnsi(
        theme.style(metaParts.join(' · '), 'Z8'),
        Math.max(1, innerWidth),
      )) {
        bodyLines.push(frameRow(wrapped))
      }
      bodyLines.push(frameRow(''))
    }

    // Proposal summary
    bodyLines.push(frameRow(theme.style('PROPOSAL SUMMARY', 'Z8')))
    for (const row of this.summaryMarkdown.render(proseWidth)) {
      bodyLines.push(frameRow(row))
    }
    bodyLines.push(frameRow(''))

    // Adversarial Critic verdict & notes
    const verdictLabel =
      proposal.criticVerdict === 'approved'
        ? theme.style('CRITIC APPROVED', 'FILTRATION', undefined, { bold: true })
        : proposal.criticVerdict === 'rejected'
          ? theme.style('CRITIC REJECTED ╳╳', 'Z7', undefined, { bold: true })
          : theme.style('CRITIC PENDING', 'Z8')
    bodyLines.push(frameRow(`${theme.style('ADVERSARIAL CRITIC', 'Z8')} · ${verdictLabel}`))
    for (const row of wrapTextWithAnsi(theme.style(proposal.criticNotes, 'Z9'), proseWidth)) {
      bodyLines.push(frameRow(row))
    }
    bodyLines.push(frameRow(''))

    // Mode-aware diff stats or artifacts
    if (this.mode === 'repo' && proposal.diffStats) {
      const { filesChanged, insertions, deletions, files } = proposal.diffStats
      bodyLines.push(
        frameRow(
          `${theme.style('DIFF STATS', 'Z8')} · ${theme.style(`${String(filesChanged)} files`, 'Z10', undefined, { bold: true })} ${theme.style(`+${String(insertions)}/-${String(deletions)}`, 'Z9')}`,
        ),
      )
      if (files && files.length > 0) {
        for (const file of files.slice(0, 6)) {
          bodyLines.push(frameRow(theme.style(`  ${file}`, 'Z8')))
        }
      }
      const modeDesc =
        this.promotionMode === 'branch'
          ? `Branch (sprawl/${this.runId})`
          : `Squash patch (.sprawl/runs/${this.runId}/result/${WINNER_PATCH_FILENAME})`
      bodyLines.push(
        frameRow(
          `${theme.style('PROMOTION', 'Z8')} · ${theme.style(modeDesc, 'Z10', undefined, { bold: true })}  ${theme.style('[b] Toggle', 'Z8')}`,
        ),
      )
      bodyLines.push(frameRow(''))
    } else if (proposal.artifacts && proposal.artifacts.length > 0) {
      bodyLines.push(frameRow(theme.style('ARTIFACTS', 'Z8')))
      for (const artifact of proposal.artifacts.slice(0, 6)) {
        bodyLines.push(frameRow(theme.style(`  • ${artifact}`, 'Z9')))
      }
      bodyLines.push(frameRow(''))
    }

    if (proposal.keyFindings && proposal.keyFindings.length > 0) {
      bodyLines.push(frameRow(theme.style('KEY #FINDINGS', 'Z8')))
      for (const finding of proposal.keyFindings.slice(0, 4)) {
        for (const wrapped of wrapTextWithAnsi(theme.style(`  · ${finding}`, 'Z9'), proseWidth)) {
          bodyLines.push(frameRow(wrapped))
        }
      }
      bodyLines.push(frameRow(''))
    }

    const canTogglePromo = this.mode === 'repo' && proposal.diffStats !== undefined
    const promoTag = this.promotionMode === 'branch' ? 'branch' : 'patch'
    const { line: actionsLine, includesPromo } = this.buildActionsLine(
      innerWidth,
      canTogglePromo,
      promoTag,
    )
    const actionsRow = frameRow(actionsLine)
    const consequenceRows = this.buildConsequenceLines(innerWidth, framed, safeWidth)
    const promoHint =
      canTogglePromo && !includesPromo
        ? `${theme.hotkey('b', true)} ${theme.style(promoTag, 'Z9')}`
        : ''
    const buildFooterDivider = (rightHint: string): string => {
      if (rightHint.length === 0) {
        return dividerRow
      }
      const ruleLen = Math.max(1, innerWidth - visibleWidth(rightHint) - 2)
      return frameRow(
        theme.alignLeftRight(theme.style('─'.repeat(ruleLen), 'Z5'), rightHint, innerWidth, 'Z4'),
      )
    }

    const headerLines = framed ? [frameTop, headerRow, dividerRow] : [headerRow]
    const footerChromeCount = (framed ? 3 : 1) + consequenceRows.length
    const fullCount = headerLines.length + bodyLines.length + footerChromeCount

    let lines: string[]
    let visibleBodyCount = bodyLines.length

    if (maxHeight !== undefined && fullCount > maxHeight) {
      const availableBody = maxHeight - headerLines.length - footerChromeCount
      if (availableBody >= 0) {
        visibleBodyCount = availableBody
        const maxOffset = Math.max(0, bodyLines.length - availableBody)
        if (this.scrollOffset > maxOffset) {
          this.scrollOffset = maxOffset
        }
        const visibleBody = bodyLines.slice(this.scrollOffset, this.scrollOffset + availableBody)
        if (framed) {
          const rangeStart = bodyLines.length === 0 ? 0 : this.scrollOffset + 1
          const rangeEnd = Math.min(bodyLines.length, this.scrollOffset + availableBody)
          const hasAbove = this.scrollOffset > 0
          const hasBelow = this.scrollOffset + availableBody < bodyLines.length
          const arrows = `${hasAbove ? '↑' : '·'}${hasBelow ? '↓' : '·'}`
          const scrollRange = theme.style(
            `${arrows} j/k ${String(rangeStart)}-${String(rangeEnd)}/${String(bodyLines.length)}`,
            'Z8',
          )
          const scrollHint = promoHint
            ? `${promoHint}${theme.style(' · ', 'Z8')}${scrollRange}`
            : scrollRange
          const scrollDivider = buildFooterDivider(scrollHint)
          lines = [
            ...headerLines,
            ...visibleBody,
            scrollDivider,
            ...consequenceRows,
            actionsRow,
            frameBottom,
          ]
        } else {
          lines = [...headerLines, ...visibleBody, ...consequenceRows, actionsRow]
        }
      } else {
        visibleBodyCount = 0
        this.scrollOffset = 0
        if (maxHeight === 1) {
          lines = [actionsRow]
        } else if (maxHeight === 2) {
          lines = [headerRow, actionsRow]
        } else {
          const compactFramed = [frameTop, headerRow, ...consequenceRows, actionsRow, frameBottom]
          lines =
            compactFramed.length <= maxHeight
              ? compactFramed
              : [headerRow, ...consequenceRows, actionsRow].slice(0, maxHeight)
        }
      }
    } else {
      this.scrollOffset = 0
      lines = framed
        ? [
            ...headerLines,
            ...bodyLines,
            buildFooterDivider(promoHint),
            ...consequenceRows,
            actionsRow,
            frameBottom,
          ]
        : [...headerLines, ...bodyLines, ...consequenceRows, actionsRow]
    }

    this.lastBodyCount = bodyLines.length
    this.lastVisibleBodyCount = visibleBodyCount
    this.cachedWidth = safeWidth
    this.cachedMaxHeight = maxHeight
    this.cachedPromotionMode = this.promotionMode
    this.cachedScrollOffset = this.scrollOffset
    this.cachedLines = lines
    return lines
  }
}
