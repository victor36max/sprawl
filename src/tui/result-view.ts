import {
  type Component,
  Markdown,
  truncateToWidth,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import {
  findHitAt,
  formatOsc8FileLink,
  type HitSegment,
  type HitSpan,
  isLeftClick,
  joinHitSegments,
  mouseHandled,
  paintLineWithHits,
} from './mouse-hit'
import { type ExposureTheme, padLinesToMinRows, type ZoneToken } from './theme'
import {
  canFollowUpRun,
  canReturnToLauncher,
  canShowDeliverableDiffChip,
  type CompletionSummaryView,
  type ExposureState,
  formatResultUsageSummary,
  PROSE_MAX_MEASURE,
  resolveViewportBreakpoint,
  type ViewportBreakpoint,
} from './types'

function renderResultSheet(params: {
  readonly theme: ExposureTheme
  readonly width: number
  readonly surfaceBg: ZoneToken
  readonly highlighted: boolean
  readonly headerLeft: string
  readonly headerRight: string
  readonly contentLines: readonly string[]
}): string[] {
  const { theme, width, surfaceBg, highlighted, headerLeft, headerRight, contentLines } = params
  const safeWidth = Math.max(1, Math.floor(width))
  const framed = safeWidth >= 5
  const sheetWidth = framed ? safeWidth - 2 : safeWidth
  const innerWidth = framed ? Math.max(1, sheetWidth - 2) : safeWidth

  const borderGlyph = highlighted
    ? theme.style('▎', 'FILTRATION', undefined, { bold: true })
    : theme.style('│', 'Z6')

  const headerLine = theme.alignLeftRight(headerLeft, headerRight, innerWidth, surfaceBg)
  const rows: string[] = [
    headerLine,
    ...contentLines.map((row) => theme.paintLine(row, innerWidth, surfaceBg)),
  ]

  if (!framed) {
    return [...rows, theme.paintLine('', safeWidth, 'Z3')]
  }

  const padRow = theme.paintLine(`${borderGlyph} `, sheetWidth, surfaceBg)
  return [
    theme.paintLine(` ${padRow}`, safeWidth, 'Z3'),
    ...rows.map((row) =>
      theme.paintLine(
        ` ${theme.paintLine(`${borderGlyph} ${row}`, sheetWidth, surfaceBg)}`,
        safeWidth,
        'Z3',
      ),
    ),
    theme.paintLine(` ${padRow}`, safeWidth, 'Z3'),
    theme.paintLine('', safeWidth, 'Z3'),
  ]
}

function resolveOutcomeBadge(
  completion: CompletionSummaryView | null | undefined,
  status: ExposureState['status'],
): { readonly label: string; readonly isCompleted: boolean } {
  const outcome =
    completion?.outcome ??
    (status === 'completed'
      ? 'completed'
      : status === 'cancelled'
        ? 'cancelled'
        : status === 'failed'
          ? 'failed'
          : 'paused')
  if (outcome === 'completed') {
    return { label: 'RESULT · COMPLETE', isCompleted: true }
  }
  return { label: `RESULT · ${outcome.toUpperCase()}`, isCompleted: false }
}

export class ResultInspectorView implements Component {
  private state: ExposureState
  private readonly theme: ExposureTheme
  private readonly getMinRows: (() => number) | undefined
  private answerMarkdown: Markdown | undefined
  private answerMarkdownSource: string | undefined
  private answerMarkdownBg: ZoneToken | undefined
  private cachedWidth: number | undefined
  private cachedMinRows: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(state: ExposureState, theme: ExposureTheme, getMinRows?: () => number) {
    this.state = state
    this.theme = theme
    this.getMinRows = getMinRows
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
    this.cachedMinRows = undefined
    this.cachedLines = undefined
    this.answerMarkdown?.invalidate()
  }

  private getAnswerMarkdown(text: string, surfaceBg: ZoneToken): Markdown {
    if (
      this.answerMarkdown !== undefined &&
      this.answerMarkdownSource === text &&
      this.answerMarkdownBg === surfaceBg
    ) {
      return this.answerMarkdown
    }
    this.answerMarkdownSource = text
    this.answerMarkdownBg = surfaceBg
    this.answerMarkdown = new Markdown(text, 0, 0, this.theme.markdownTheme(surfaceBg), {
      color: (value: string) => this.theme.style(value, 'Z9'),
    })
    return this.answerMarkdown
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const minRows = Math.max(0, Math.floor(this.getMinRows?.() ?? 0))
    if (
      this.cachedLines !== undefined &&
      this.cachedWidth === safeWidth &&
      this.cachedMinRows === minRows
    ) {
      return this.cachedLines
    }

    const { theme, state } = this
    const completion = state.completion
    const { label: outcomeBadge, isCompleted } = resolveOutcomeBadge(completion, state.status)
    const isReadOnly = state.readOnly === true
    const showBreakthroughAccent = isCompleted && !isReadOnly
    const framed = safeWidth >= 5
    const innerWidth = framed ? Math.max(1, safeWidth - 4) : safeWidth
    const proseWidth = Math.min(PROSE_MAX_MEASURE, innerWidth)
    const lines: string[] = []

    // Top calibrated status strip on Z2 (passive banner chrome uses neutral tokens)
    const winnerLabel = completion?.winnerAgentId
      ? `${completion.winnerAgentId}${completion.winnerHarness ? ` [${completion.winnerHarness}]` : ''}`
      : state.status.toUpperCase()
    const bannerLeft = ` ${theme.style(outcomeBadge, 'Z10', undefined, { bold: true })} ${theme.style('·', 'Z6')} ${theme.style(winnerLabel, 'Z10', undefined, { bold: true })}`
    const bannerRight = `${theme.style(state.elapsedLabel, 'Z8')} `
    lines.push(theme.alignLeftRight(bannerLeft, bannerRight, safeWidth, 'Z2'))

    const usageSummary = formatResultUsageSummary({
      ...(state.usage !== undefined ? { usage: state.usage } : {}),
      totalAgents: state.totalNodes > 0 ? state.totalNodes : state.agents.length,
      elapsedLabel: state.elapsedLabel,
    })
    const usagePrefix = `${theme.style('USAGE', 'Z8')} ${theme.style('·', 'Z6')} `
    const usageLines = wrapTextWithAnsi(
      `${usagePrefix}${theme.style(usageSummary, 'Z9')}`,
      Math.max(1, safeWidth - 2),
    )
    for (const usageLine of usageLines) {
      lines.push(theme.paintLine(` ${usageLine}`, safeWidth, 'Z3'))
    }
    lines.push(theme.paintLine('', safeWidth, 'Z3'))

    // 1. Primary Final Answer / Run Outcome Sheet
    const answerBg: ZoneToken = showBreakthroughAccent ? 'FILTRATION_SHEET_BG' : 'Z4'
    const answerContent: string[] = []

    const hasTrackHeader = Boolean(completion?.winnerHypothesis)
    const provenanceParts: string[] = []
    if (completion?.promotedFrom) {
      provenanceParts.push(`Promoted from: ${completion.promotedFrom}`)
    }
    if (completion?.composedFrom !== undefined && completion.composedFrom.length > 0) {
      provenanceParts.push(`Composed: ${completion.composedFrom.join(' + ')}`)
    }
    const hasProvenanceBadge = provenanceParts.length > 0

    if (completion?.winnerHypothesis) {
      for (const wrapped of wrapTextWithAnsi(
        `${theme.style('GOAL:', 'Z8')} ${theme.style(completion.winnerHypothesis, 'Z8')}`,
        proseWidth,
      )) {
        answerContent.push(wrapped)
      }
    }
    if (hasProvenanceBadge) {
      const badgeLabel = provenanceParts.join(' · ')
      for (const wrapped of wrapTextWithAnsi(theme.style(badgeLabel, 'Z8'), proseWidth)) {
        answerContent.push(wrapped)
      }
    }
    if (hasTrackHeader || hasProvenanceBadge) {
      answerContent.push('')
    }

    const trimmedWinnerSummary = completion?.winnerSummary?.trim() ?? ''
    if (trimmedWinnerSummary.length > 0) {
      const md = this.getAnswerMarkdown(trimmedWinnerSummary, answerBg)
      answerContent.push(...md.render(proseWidth))
    } else {
      const fallbackMessage =
        completion?.message?.trim() ||
        `Run ${state.runId} finished with status "${state.status}". No deliverable summary was recorded.`
      const md = this.getAnswerMarkdown(fallbackMessage, answerBg)
      answerContent.push(...md.render(proseWidth))
    }

    if (
      completion?.message &&
      trimmedWinnerSummary.length > 0 &&
      completion.message.trim() !== trimmedWinnerSummary
    ) {
      answerContent.push('')
      for (const wrapped of wrapTextWithAnsi(
        theme.style(`Stop reason: ${completion.message.trim()}`, 'Z8'),
        proseWidth,
      )) {
        answerContent.push(wrapped)
      }
    }

    const answerHeaderLeft = completion?.winnerAgentId
      ? theme.style(
          `DELIVERABLE · ${completion.winnerAgentId}${completion.winnerProfile ? ` (${completion.winnerProfile})` : completion.winnerHarness ? ` (${completion.winnerHarness})` : ''}`,
          'Z8',
        )
      : theme.style(outcomeBadge, 'Z8')
    const answerHeaderRight = completion?.winnerProposalId
      ? theme.style(
          completion.winnerProposalId,
          showBreakthroughAccent ? 'FILTRATION' : 'Z8',
          undefined,
          { bold: showBreakthroughAccent },
        )
      : theme.style(
          state.status.toUpperCase(),
          showBreakthroughAccent ? 'FILTRATION' : 'Z8',
          undefined,
          { bold: showBreakthroughAccent },
        )

    lines.push(
      ...renderResultSheet({
        theme,
        width: safeWidth,
        surfaceBg: answerBg,
        highlighted: showBreakthroughAccent,
        headerLeft: answerHeaderLeft,
        headerRight: answerHeaderRight,
        contentLines: answerContent,
      }),
    )

    // 2. Promotion, Diff Stats, Report & Artifacts Sheet
    const hasPromotionMeta =
      completion !== undefined &&
      completion !== null &&
      (completion.promotionTarget !== undefined ||
        completion.diffStats !== undefined ||
        completion.reportPath !== undefined ||
        (completion.artifacts !== undefined && completion.artifacts.length > 0) ||
        !isCompleted)

    if (hasPromotionMeta && completion) {
      const metaContent: string[] = []
      if (completion.promotionTarget) {
        for (const wrapped of wrapTextWithAnsi(
          `${theme.style('PROMOTED:', 'Z8')} ${theme.style(completion.promotionTarget, 'Z10', undefined, { bold: true })}`,
          innerWidth,
        )) {
          metaContent.push(wrapped)
        }
      }
      if (completion.diffStats) {
        const { filesChanged, insertions, deletions, files } = completion.diffStats
        metaContent.push(
          `${theme.style('DIFF STATS:', 'Z8')} ${theme.style(`${String(filesChanged)} files`, 'Z10', undefined, { bold: true })} ${theme.style(`+${String(insertions)}/-${String(deletions)}`, 'Z9')}`,
        )
        if (files && files.length > 0) {
          for (const file of files.slice(0, 8)) {
            metaContent.push(theme.style(`  ${file}`, 'Z8'))
          }
          if (files.length > 8) {
            metaContent.push(theme.style(`  … +${String(files.length - 8)} more files`, 'Z7'))
          }
        }
      }
      if (completion.reportPath) {
        const enableLink = !theme.isNoColor
        const reportPrefix = 'REPORT: '
        const wrappedPlain = wrapTextWithAnsi(`${reportPrefix}${completion.reportPath}`, innerWidth)
        for (let idx = 0; idx < wrappedPlain.length; idx += 1) {
          const chunk = wrappedPlain[idx] ?? ''
          if (idx === 0 && (chunk === 'REPORT:' || chunk.startsWith(reportPrefix))) {
            const pathPart = chunk.startsWith(reportPrefix) ? chunk.slice(reportPrefix.length) : ''
            const styledPath =
              pathPart.length > 0
                ? formatOsc8FileLink(
                    completion.reportPath,
                    theme.style(pathPart, 'Z9', undefined, { underline: enableLink }),
                    enableLink,
                  )
                : ''
            metaContent.push(
              styledPath.length > 0
                ? `${theme.style('REPORT:', 'Z8')} ${styledPath}`
                : theme.style('REPORT:', 'Z8'),
            )
          } else {
            metaContent.push(
              formatOsc8FileLink(
                completion.reportPath,
                theme.style(chunk, 'Z9', undefined, { underline: enableLink }),
                enableLink,
              ),
            )
          }
        }
      }
      if (completion.artifacts && completion.artifacts.length > 0) {
        metaContent.push(theme.style('ARTIFACTS:', 'Z8'))
        for (const artifact of completion.artifacts.slice(0, 8)) {
          metaContent.push(theme.style(`  • ${artifact}`, 'Z9'))
        }
      }
      if (!isCompleted && completion.resumeCommand) {
        for (const wrapped of wrapTextWithAnsi(
          `${theme.style('RESUME:', 'Z8')} ${theme.style(completion.resumeCommand, 'Z10')}`,
          innerWidth,
        )) {
          metaContent.push(wrapped)
        }
      }

      if (metaContent.length > 0) {
        lines.push(
          ...renderResultSheet({
            theme,
            width: safeWidth,
            surfaceBg: 'Z4',
            highlighted: false,
            headerLeft: theme.style('PROMOTION & ARTIFACTS', 'Z8'),
            headerRight: theme.style(state.mode.toUpperCase(), 'Z8'),
            contentLines: metaContent,
          }),
        )
      }
    }

    // 4. Key #findings Digest Sheet (when findings exist)
    if (state.findings.length > 0) {
      const digestContent: string[] = []
      const selectedFindings = state.findings.slice(-5)
      for (const finding of selectedFindings) {
        const firstParagraph = finding.body.replace(/\s+/g, ' ').trim()
        const snippet = truncateToWidth(firstParagraph, Math.max(16, proseWidth - 16), '…', false)
        const entry = `${theme.style(`[${finding.senderLabel}]`, 'Z10', undefined, { bold: true })} ${theme.style(snippet, 'Z9')}`
        for (const wrapped of wrapTextWithAnsi(entry, proseWidth)) {
          digestContent.push(wrapped)
        }
      }

      lines.push(
        ...renderResultSheet({
          theme,
          width: safeWidth,
          surfaceBg: 'Z4',
          highlighted: false,
          headerLeft: theme.style('KEY #FINDINGS DIGEST', 'Z8'),
          headerRight: theme.style(`${String(state.findings.length)} total · [2] #findings`, 'Z8'),
          contentLines: digestContent,
        }),
      )
    }

    padLinesToMinRows(lines, minRows, safeWidth, theme, 'Z3')

    this.cachedWidth = safeWidth
    this.cachedMinRows = minRows
    this.cachedLines = lines
    return lines
  }
}

export type ResultFooterAction = 'follow-up' | 'diff' | 'launcher' | 'browse' | 'quit'

export class ResultFooterStripComponent implements Component {
  private state: ExposureState
  private readonly theme: ExposureTheme
  private readonly mode: ViewportBreakpoint | undefined
  private readonly onAction: ((action: ResultFooterAction) => void) | undefined
  private hitSpans: readonly HitSpan<ResultFooterAction>[] = []
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    state: ExposureState,
    theme: ExposureTheme,
    mode?: ViewportBreakpoint,
    onAction?: (action: ResultFooterAction) => void,
  ) {
    this.state = state
    this.theme = theme
    this.mode = mode
    this.onAction = onAction
  }

  setState(state: ExposureState): void {
    if (this.state === state) {
      return
    }
    this.state = state
    this.invalidate()
  }

  getActionAtColumn(col: number): ResultFooterAction | undefined {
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

    const { theme, state } = this
    const sep = theme.style(' · ', 'Z6')
    const isNarrow = (this.mode ?? resolveViewportBreakpoint(safeWidth)) === 'narrow'
    const navRange = isNarrow ? '[0-4]' : '[1-4]'

    const showLauncher = canReturnToLauncher(state)
    const showDiff = canShowDeliverableDiffChip(state)
    const diffSeg: HitSegment<ResultFooterAction> = {
      text: `${theme.style('[d]', 'Z10', undefined, { bold: true })} ${theme.style('Diff', 'Z8')}`,
      hitId: 'diff',
    }
    const launcherSeg: HitSegment<ResultFooterAction> = {
      text: `${theme.hotkey('n', true)} ${theme.style('Launcher', 'Z10', undefined, { bold: true })}`,
      hitId: 'launcher',
    }
    const browseFull: HitSegment<ResultFooterAction> = {
      text: `${theme.style(navRange, 'Z10', undefined, { bold: true })} ${theme.style('Browse channels/stream', 'Z8')}`,
      hitId: 'browse',
    }
    const browseCompact: HitSegment<ResultFooterAction> = {
      text: `${theme.style(navRange, 'Z10', undefined, { bold: true })} ${theme.style(isNarrow ? 'Panes' : 'Channels', 'Z8')}`,
      hitId: 'browse',
    }
    const browseTiny: HitSegment<ResultFooterAction> = {
      text: `${theme.style(navRange, 'Z10', undefined, { bold: true })} ${theme.style(isNarrow ? 'Panes' : 'Tabs', 'Z8')}`,
      hitId: 'browse',
    }
    const exitSeg: HitSegment<ResultFooterAction> = {
      text: `${theme.style('[q]', 'Z10', undefined, { bold: true })} ${theme.style('Exit', 'Z8')}`,
      hitId: 'quit',
    }
    const backFullSeg: HitSegment<ResultFooterAction> = {
      text: `${theme.style('[q/Esc]', 'Z10', undefined, { bold: true })} ${theme.style('Back', 'Z8')}`,
      hitId: 'quit',
    }
    const backShortSeg: HitSegment<ResultFooterAction> = {
      text: `${theme.style('[q]', 'Z10', undefined, { bold: true })} ${theme.style('Back', 'Z8')}`,
      hitId: 'quit',
    }
    const readOnlySeg: HitSegment<ResultFooterAction> = {
      text: theme.style('READ-ONLY', 'Z7'),
    }

    const candidates: HitSegment<ResultFooterAction>[][] = []
    if (state.readOnly === true) {
      if (showDiff) {
        candidates.push(
          joinHitSegments([readOnlySeg, diffSeg, browseFull, backFullSeg], sep, ' ', ' '),
          joinHitSegments([readOnlySeg, diffSeg, browseCompact, backShortSeg], sep, ' ', ' '),
          joinHitSegments([diffSeg, browseTiny, backShortSeg], sep, ' ', ' '),
        )
      }
      candidates.push(
        joinHitSegments([readOnlySeg, browseFull, backFullSeg], sep, ' ', ' '),
        joinHitSegments([readOnlySeg, browseCompact, backShortSeg], sep, ' ', ' '),
        joinHitSegments([browseTiny, backShortSeg], sep, ' ', ' '),
      )
    } else if (canFollowUpRun(state)) {
      const followFull: HitSegment<ResultFooterAction> = {
        text: `${theme.hotkey('f', true)} ${theme.style('Ask a0 a follow-up', 'Z10', undefined, { bold: true })}`,
        hitId: 'follow-up',
      }
      const followCompact: HitSegment<ResultFooterAction> = {
        text: `${theme.hotkey('f', true)} ${theme.style('Follow up a0', 'Z10', undefined, { bold: true })}`,
        hitId: 'follow-up',
      }
      const followTiny: HitSegment<ResultFooterAction> = {
        text: `${theme.hotkey('f', true)} ${theme.style('Follow up', 'Z10', undefined, { bold: true })}`,
        hitId: 'follow-up',
      }
      if (showLauncher) {
        if (showDiff) {
          candidates.push(
            joinHitSegments([followFull, diffSeg, launcherSeg, browseFull, exitSeg], sep, ' ', ' '),
            joinHitSegments(
              [followCompact, diffSeg, launcherSeg, browseFull, exitSeg],
              sep,
              ' ',
              ' ',
            ),
            joinHitSegments(
              [followCompact, diffSeg, launcherSeg, browseCompact, exitSeg],
              sep,
              ' ',
              ' ',
            ),
            joinHitSegments([followTiny, diffSeg, launcherSeg, browseTiny, exitSeg], sep, ' ', ' '),
            joinHitSegments([followTiny, diffSeg, launcherSeg, exitSeg], sep, ' ', ' '),
          )
        }
        candidates.push(
          joinHitSegments([followFull, launcherSeg, browseFull, exitSeg], sep, ' ', ' '),
          joinHitSegments([followCompact, launcherSeg, browseCompact, exitSeg], sep, ' ', ' '),
          joinHitSegments([followTiny, launcherSeg, browseTiny, exitSeg], sep, ' ', ' '),
          joinHitSegments([followTiny, launcherSeg, exitSeg], sep, ' ', ' '),
          joinHitSegments([followTiny, exitSeg], sep, ' ', ' '),
        )
      } else {
        if (showDiff) {
          candidates.push(
            joinHitSegments([followFull, diffSeg, browseFull, exitSeg], sep, ' ', ' '),
            ...(isNarrow
              ? []
              : [joinHitSegments([followFull, diffSeg, browseCompact, exitSeg], sep, ' ', ' ')]),
            joinHitSegments([followCompact, diffSeg, browseCompact, exitSeg], sep, ' ', ' '),
            joinHitSegments([followTiny, diffSeg, browseTiny, exitSeg], sep, ' ', ' '),
            joinHitSegments([followTiny, diffSeg, exitSeg], sep, ' ', ' '),
          )
        }
        candidates.push(
          joinHitSegments([followFull, browseFull, exitSeg], sep, ' ', ' '),
          joinHitSegments([followCompact, browseCompact, exitSeg], sep, ' ', ' '),
          joinHitSegments([followTiny, browseTiny, exitSeg], sep, ' ', ' '),
          joinHitSegments([followTiny, exitSeg], sep, ' ', ' '),
        )
      }
    } else if (showLauncher) {
      if (showDiff) {
        candidates.push(
          joinHitSegments([diffSeg, launcherSeg, browseFull, exitSeg], sep, ' ', ' '),
          joinHitSegments([diffSeg, launcherSeg, browseTiny, exitSeg], sep, ' ', ' '),
          joinHitSegments([diffSeg, launcherSeg, exitSeg], sep, ' ', ' '),
        )
      }
      candidates.push(
        joinHitSegments([launcherSeg, browseFull, exitSeg], sep, ' ', ' '),
        joinHitSegments([launcherSeg, browseTiny, exitSeg], sep, ' ', ' '),
        joinHitSegments([launcherSeg, exitSeg], sep, ' ', ' '),
      )
    } else {
      if (showDiff) {
        candidates.push(
          joinHitSegments([diffSeg, browseFull, exitSeg], sep, ' ', ' '),
          joinHitSegments([diffSeg, browseTiny, exitSeg], sep, ' ', ' '),
          joinHitSegments([diffSeg, exitSeg], sep, ' ', ' '),
        )
      }
      candidates.push(
        joinHitSegments([browseFull, exitSeg], sep, ' ', ' '),
        joinHitSegments([browseTiny, exitSeg], sep, ' ', ' '),
      )
    }

    let chosen = candidates[candidates.length - 1] ?? []
    for (const candidate of candidates) {
      const candidateWidth = candidate.reduce((sum, seg) => sum + visibleWidth(seg.text), 0)
      if (candidateWidth <= safeWidth) {
        chosen = candidate
        break
      }
    }

    const { line, hits } = paintLineWithHits<ResultFooterAction>({
      theme,
      segments: chosen,
      width: safeWidth,
      bgToken: 'Z2',
      row: 0,
    })
    this.hitSpans = hits
    this.cachedWidth = safeWidth
    this.cachedLines = [line]
    return this.cachedLines
  }
}
