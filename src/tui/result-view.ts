import {
  type Component,
  Markdown,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import { type ExposureTheme, padLinesToMinRows, type ZoneToken } from './theme'
import {
  canFollowUpRun,
  canReturnToLauncher,
  type CompletionSummaryView,
  type ExposureState,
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
    const bannerRight = state.stopDelta
      ? `${theme.style(state.stopDelta, showBreakthroughAccent ? 'FILTRATION' : 'Z10', undefined, { bold: true })} ${theme.style(state.elapsedLabel, 'Z8')} `
      : `${theme.style(state.elapsedLabel, 'Z8')} `
    lines.push(theme.alignLeftRight(bannerLeft, bannerRight, safeWidth, 'Z2'))
    lines.push(theme.paintLine('', safeWidth, 'Z3'))

    // 1. Primary Final Answer / Run Outcome Sheet
    const answerBg: ZoneToken = showBreakthroughAccent ? 'FILTRATION_SHEET_BG' : 'Z4'
    const answerContent: string[] = []

    if (completion?.winnerHypothesis) {
      for (const wrapped of wrapTextWithAnsi(
        `${theme.style('TRACK:', 'Z8')} ${theme.style(completion.winnerHypothesis, 'Z8')}`,
        proseWidth,
      )) {
        answerContent.push(wrapped)
      }
      answerContent.push('')
    }

    const trimmedWinnerSummary = completion?.winnerSummary?.trim() ?? ''
    if (trimmedWinnerSummary.length > 0) {
      const md = this.getAnswerMarkdown(trimmedWinnerSummary, answerBg)
      answerContent.push(...md.render(proseWidth))
    } else {
      const fallbackMessage =
        completion?.message?.trim() ||
        `Run ${state.runId} finished with status "${state.status}". No winning proposal summary was recorded.`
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
          `FINAL ANSWER · ${completion.winnerAgentId}${completion.winnerProfile ? ` (${completion.winnerProfile})` : completion.winnerHarness ? ` (${completion.winnerHarness})` : ''}`,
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

    // 2. Critic Verdict & Verification Summary Sheet
    const hasVerificationInfo =
      completion?.criticVerdict !== undefined ||
      (completion?.criticFeedback !== undefined && completion.criticFeedback.trim().length > 0) ||
      completion?.verifierScore !== undefined
    if (hasVerificationInfo && completion) {
      const verifyContent: string[] = []
      if (completion.verifierScore !== undefined) {
        const dirSuffix = completion.verifierDirection ? ` (${completion.verifierDirection})` : ''
        verifyContent.push(
          `${theme.style('VERIFIER SCORE:', 'Z8')} ${theme.style(`${String(completion.verifierScore)}${dirSuffix}`, showBreakthroughAccent ? 'FILTRATION' : 'Z10', undefined, { bold: true })}`,
        )
      }
      if (completion.criticFeedback && completion.criticFeedback.trim().length > 0) {
        if (verifyContent.length > 0) {
          verifyContent.push('')
        }
        for (const wrapped of wrapTextWithAnsi(
          theme.style(completion.criticFeedback.trim(), 'Z9'),
          proseWidth,
        )) {
          verifyContent.push(wrapped)
        }
      }
      if (verifyContent.length === 0) {
        verifyContent.push(
          theme.style(isCompleted ? 'Verified and accepted.' : 'Verification recorded.', 'Z9'),
        )
      }

      const verdictRight =
        completion.criticVerdict === 'approved'
          ? theme.style(
              'CRITIC APPROVED',
              showBreakthroughAccent ? 'FILTRATION' : 'Z10',
              undefined,
              {
                bold: true,
              },
            )
          : completion.criticVerdict === 'rejected'
            ? theme.style('CRITIC REJECTED ╳╳', 'Z7', undefined, { bold: true })
            : completion.criticVerdict === 'pending'
              ? theme.style('CRITIC PENDING', 'Z8')
              : isCompleted
                ? theme.style(
                    'VERIFIED',
                    showBreakthroughAccent ? 'FILTRATION' : 'Z10',
                    undefined,
                    {
                      bold: true,
                    },
                  )
                : theme.style('SCORE RECORDED', 'Z8')

      lines.push(
        ...renderResultSheet({
          theme,
          width: safeWidth,
          surfaceBg: 'Z4',
          highlighted: false,
          headerLeft: theme.style('VERIFICATION & CRITIC', 'Z8'),
          headerRight: verdictRight,
          contentLines: verifyContent,
        }),
      )
    }

    // 3. Promotion, Diff Stats, Report & Artifacts Sheet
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
        for (const wrapped of wrapTextWithAnsi(
          `${theme.style('REPORT:', 'Z8')} ${theme.style(completion.reportPath, 'Z9')}`,
          innerWidth,
        )) {
          metaContent.push(wrapped)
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

export class ResultFooterStripComponent implements Component {
  private state: ExposureState
  private readonly theme: ExposureTheme
  private readonly mode: ViewportBreakpoint | undefined
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(state: ExposureState, theme: ExposureTheme, mode?: ViewportBreakpoint) {
    this.state = state
    this.theme = theme
    this.mode = mode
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

    const { theme, state } = this
    const sep = theme.style(' · ', 'Z6')
    const isNarrow = (this.mode ?? resolveViewportBreakpoint(safeWidth)) === 'narrow'
    const navRange = isNarrow ? '[0-4]' : '[1-4]'

    const candidates: string[] = []
    const showLauncher = canReturnToLauncher(state)
    const launcherPart = `${theme.hotkey('n', true)} ${theme.style('Launcher', 'Z10', undefined, { bold: true })}`
    const browseFull = `${theme.style(navRange, 'Z10', undefined, { bold: true })} ${theme.style('Browse channels/stream', 'Z8')}`
    const browseCompact = `${theme.style(navRange, 'Z10', undefined, { bold: true })} ${theme.style(isNarrow ? 'Panes' : 'Channels', 'Z8')}`
    const browseTiny = `${theme.style(navRange, 'Z10', undefined, { bold: true })} ${theme.style(isNarrow ? 'Panes' : 'Tabs', 'Z8')}`
    const exitPart = `${theme.style('[q]', 'Z10', undefined, { bold: true })} ${theme.style('Exit', 'Z8')}`

    if (state.readOnly === true) {
      candidates.push(
        ` ${theme.style('READ-ONLY', 'Z7')}${sep}${browseFull}${sep}${theme.style('[q/Esc]', 'Z10', undefined, { bold: true })} ${theme.style('Back', 'Z8')} `,
        ` ${theme.style('READ-ONLY', 'Z7')}${sep}${browseCompact}${sep}${theme.style('[q]', 'Z10', undefined, { bold: true })} ${theme.style('Back', 'Z8')} `,
        ` ${browseTiny}${sep}${theme.style('[q]', 'Z10', undefined, { bold: true })} ${theme.style('Back', 'Z8')} `,
      )
    } else if (canFollowUpRun(state)) {
      const followFull = `${theme.hotkey('f', true)} ${theme.style('Ask a0 a follow-up', 'Z10', undefined, { bold: true })}`
      const followCompact = `${theme.hotkey('f', true)} ${theme.style('Follow up a0', 'Z10', undefined, { bold: true })}`
      const followTiny = `${theme.hotkey('f', true)} ${theme.style('Follow up', 'Z10', undefined, { bold: true })}`
      if (showLauncher) {
        candidates.push(
          ` ${followFull}${sep}${launcherPart}${sep}${browseFull}${sep}${exitPart} `,
          ` ${followCompact}${sep}${launcherPart}${sep}${browseCompact}${sep}${exitPart} `,
          ` ${followTiny}${sep}${launcherPart}${sep}${browseTiny}${sep}${exitPart} `,
          ` ${followTiny}${sep}${launcherPart}${sep}${exitPart} `,
          ` ${followTiny}${sep}${exitPart} `,
        )
      } else {
        candidates.push(
          ` ${followFull}${sep}${browseFull}${sep}${exitPart} `,
          ` ${followCompact}${sep}${browseCompact}${sep}${exitPart} `,
          ` ${followTiny}${sep}${browseTiny}${sep}${exitPart} `,
          ` ${followTiny}${sep}${exitPart} `,
        )
      }
    } else if (showLauncher) {
      candidates.push(
        ` ${launcherPart}${sep}${browseFull}${sep}${exitPart} `,
        ` ${launcherPart}${sep}${browseTiny}${sep}${exitPart} `,
        ` ${launcherPart}${sep}${exitPart} `,
      )
    } else {
      candidates.push(` ${browseFull}${sep}${exitPart} `, ` ${browseTiny}${sep}${exitPart} `)
    }

    let chosen = candidates[candidates.length - 1] ?? ''
    for (const candidate of candidates) {
      if (visibleWidth(candidate) <= safeWidth) {
        chosen = candidate
        break
      }
    }

    const line = theme.paintLine(chosen, safeWidth, 'Z2')
    this.cachedWidth = safeWidth
    this.cachedLines = [line]
    return this.cachedLines
  }
}
