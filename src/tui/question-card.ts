import { Markdown, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui'
import { findPlainTextSpan, type HitSpan } from './mouse-hit'
import type { ExposureTheme, ZoneToken } from './theme'
import { type ChannelMessageView, PROSE_MAX_MEASURE, type UserQuestionCardView } from './types'

export interface QuestionOptionHit {
  readonly kind: 'question-option'
  readonly questionId: string
  readonly optionIndex: number
  readonly label: string
}

function renderFramedQuestionSheet(params: {
  readonly theme: ExposureTheme
  readonly width: number
  readonly surfaceBg: ZoneToken
  readonly borderGlyph: string
  readonly headerLeft: string
  readonly headerRight: string
  readonly contentLines: readonly string[]
}): { readonly lines: string[]; readonly contentRowOffset: number } {
  const { theme, width, surfaceBg, borderGlyph, headerLeft, headerRight, contentLines } = params
  const safeWidth = Math.max(1, Math.floor(width))
  const framed = safeWidth >= 5
  const sheetWidth = framed ? safeWidth - 2 : safeWidth
  const innerWidth = framed ? Math.max(1, sheetWidth - 2) : safeWidth

  const headerLine = theme.alignLeftRight(headerLeft, headerRight, innerWidth, surfaceBg)
  const bodyRows: string[] = [
    headerLine,
    ...contentLines.map((row) => theme.paintLine(row, innerWidth, surfaceBg)),
  ]

  if (!framed) {
    return {
      lines: [...bodyRows, theme.paintLine('', safeWidth, 'Z3')],
      contentRowOffset: 1,
    }
  }

  const padRow = theme.paintLine(`${borderGlyph} `, sheetWidth, surfaceBg)
  const lines = [
    theme.paintLine(` ${padRow}`, safeWidth, 'Z3'),
    ...bodyRows.map((row) =>
      theme.paintLine(
        ` ${theme.paintLine(`${borderGlyph} ${row}`, sheetWidth, surfaceBg)}`,
        safeWidth,
        'Z3',
      ),
    ),
    theme.paintLine(` ${padRow}`, safeWidth, 'Z3'),
    theme.paintLine('', safeWidth, 'Z3'),
  ]
  return { lines, contentRowOffset: 2 }
}

function statusLabelForQuestion(status: UserQuestionCardView['status']): string {
  switch (status) {
    case 'pending':
      return 'NEEDS INPUT'
    case 'answered':
      return 'ANSWERED'
    case 'auto_proceeded':
      return 'AUTO-PROCEEDED'
    case 'dismissed':
    default:
      return 'DISMISSED'
  }
}

export function renderUserQuestionCard(params: {
  readonly message: ChannelMessageView
  readonly width: number
  readonly theme: ExposureTheme
  readonly readOnly: boolean
  readonly startRow: number
}): { readonly lines: string[]; readonly hits: HitSpan<QuestionOptionHit>[] } {
  const { message, width, theme, readOnly, startRow } = params
  const card: UserQuestionCardView = message.userQuestion ?? {
    id: `q-${String(message.id)}`,
    agentId: message.agentId ?? 'a0',
    question: message.body,
    status: 'pending',
    createdAt: message.createdAt,
  }
  const safeWidth = Math.max(1, Math.floor(width))
  const framed = safeWidth >= 5
  const innerWidth = framed ? Math.max(1, safeWidth - 4) : safeWidth
  const proseWidth = Math.min(PROSE_MAX_MEASURE, innerWidth)

  const isPending = card.status === 'pending'
  const isInteractive = isPending && !readOnly
  const useAccent = isPending && !readOnly
  const surfaceBg: ZoneToken = useAccent ? 'FILTRATION_SHEET_BG' : 'Z4'
  const borderGlyph = useAccent
    ? theme.style('▎', 'FILTRATION', undefined, { bold: true })
    : theme.style('│', 'Z6')

  const speaker = card.agentId || message.agentId || 'a0'
  const harnessPart = message.harness ? ` [${message.harness}]` : ''
  const headerLeft = `${theme.style('QUESTION', useAccent ? 'FILTRATION' : 'Z10', undefined, { bold: true })} ${theme.style(`· ${speaker}${harnessPart}`, 'Z8')}`
  const statusText = statusLabelForQuestion(card.status)
  const headerRight = isPending
    ? useAccent
      ? theme.filtrationPill(statusText)
      : theme.isNoColor
        ? `[${statusText}]`
        : theme.style(` ${statusText} `, 'Z10', 'Z5', { bold: true })
    : theme.style(statusText, 'Z8')

  const contentLines: string[] = []
  for (const wrapped of wrapTextWithAnsi(
    theme.style(card.question.trim(), 'Z10', undefined, { bold: true }),
    proseWidth,
  )) {
    contentLines.push(wrapped)
  }

  if (card.context !== undefined && card.context.trim().length > 0) {
    contentLines.push('')
    const md = new Markdown(card.context.trim(), 0, 0, theme.markdownTheme(surfaceBg), {
      color: (text: string) => theme.style(text, 'Z9'),
    })
    contentLines.push(...md.render(proseWidth))
  }

  const pendingOptionRows: Array<{
    readonly rowIndex: number
    readonly matchText: string
    readonly optionIndex: number
    readonly label: string
  }> = []

  if (card.options !== undefined && card.options.length > 0) {
    contentLines.push('')
    for (let i = 0; i < card.options.length; i += 1) {
      const opt = card.options[i]
      if (!opt) {
        continue
      }
      const num = i + 1
      const pillPlain = `[${String(num)}] ${opt.label}`
      const isChosen =
        !isPending &&
        card.answer !== undefined &&
        card.answer.trim().toLowerCase() === opt.label.trim().toLowerCase()
      const styledPill = isInteractive
        ? theme.isNoColor
          ? pillPlain
          : theme.style(` ${pillPlain} `, 'Z0', 'FILTRATION', { bold: true })
        : isChosen
          ? theme.style(`${pillPlain} ✓`, 'Z10', undefined, { bold: true })
          : theme.style(pillPlain, 'Z8')
      const descPart =
        opt.description !== undefined && opt.description.trim().length > 0
          ? ` ${theme.style(`— ${opt.description.trim()}`, isPending ? 'Z9' : 'Z8')}`
          : ''

      const rowIndex = contentLines.length
      const fullLine = `${styledPill}${descPart}`
      if (visibleWidth(fullLine) <= innerWidth) {
        contentLines.push(fullLine)
      } else {
        const wrappedLines = wrapTextWithAnsi(fullLine, innerWidth)
        contentLines.push(...wrappedLines)
      }

      if (isInteractive) {
        pendingOptionRows.push({
          rowIndex,
          matchText: theme.isNoColor ? pillPlain : ` ${pillPlain} `,
          optionIndex: num,
          label: opt.label,
        })
      }
    }
  }

  if (isInteractive) {
    contentLines.push('')
    const hint =
      card.options !== undefined && card.options.length > 0
        ? `Click an option or type 1–${String(card.options.length)} / a custom reply below.`
        : "Type your reply to Lead's question below."
    for (const wrapped of wrapTextWithAnsi(theme.style(hint, 'Z8'), proseWidth)) {
      contentLines.push(wrapped)
    }
  } else if (card.answer !== undefined && card.answer.trim().length > 0) {
    contentLines.push('')
    const answerLabel = card.status === 'auto_proceeded' ? 'ASSUMPTION:' : 'ANSWER:'
    for (const wrapped of wrapTextWithAnsi(
      `${theme.style(answerLabel, 'Z8')} ${theme.style(card.answer.trim(), 'Z10')}`,
      proseWidth,
    )) {
      contentLines.push(wrapped)
    }
  }

  const { lines, contentRowOffset } = renderFramedQuestionSheet({
    theme,
    width: safeWidth,
    surfaceBg,
    borderGlyph,
    headerLeft,
    headerRight,
    contentLines,
  })

  const hits: HitSpan<QuestionOptionHit>[] = []
  for (const pendingOpt of pendingOptionRows) {
    const rowInCard = contentRowOffset + pendingOpt.rowIndex
    const renderedLine = lines[rowInCard]
    if (renderedLine === undefined) {
      continue
    }
    const payload: QuestionOptionHit = {
      kind: 'question-option',
      questionId: card.id,
      optionIndex: pendingOpt.optionIndex,
      label: pendingOpt.label,
    }
    const span =
      findPlainTextSpan<QuestionOptionHit>(
        renderedLine,
        pendingOpt.matchText,
        payload,
        startRow + rowInCard,
      ) ??
      findPlainTextSpan<QuestionOptionHit>(
        renderedLine,
        `[${String(pendingOpt.optionIndex)}]`,
        payload,
        startRow + rowInCard,
      )
    if (span !== undefined) {
      hits.push(span)
    }
  }

  return { lines, hits }
}
