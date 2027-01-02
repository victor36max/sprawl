import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { renderUserQuestionCard } from './question-card'
import { createExposureTheme } from './theme'
import type { ChannelMessageView } from './types'
import { PROSE_MAX_MEASURE } from './types'

function makePendingQuestionMessage(): ChannelMessageView {
  return {
    id: -2000001,
    channelKind: 'scoped',
    agentId: 'a0',
    senderLabel: 'a0 (pi)',
    harness: 'pi',
    badge: 'QUESTION',
    statusTag: 'NEEDS INPUT',
    highlighted: true,
    body: 'Which persistence layer should we target for session state?',
    createdAt: '2027-01-02T03:00:00.000Z',
    chatKind: 'user_question',
    userQuestion: {
      id: 'q-abc123',
      agentId: 'a0',
      question: 'Which persistence layer should we target for session state?',
      context: 'SQLite is zero-config; PostgreSQL supports multi-host clustering.',
      options: [
        { label: 'SQLite WAL', description: 'Local single-file store' },
        { label: 'PostgreSQL', description: 'Shared remote database' },
      ],
      status: 'pending',
      createdAt: '2027-01-02T03:00:00.000Z',
    },
  }
}

describe('renderUserQuestionCard', () => {
  it('renders pending question card within width across 60, 90, and 140 cols and registers clickable option hits', () => {
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const message = makePendingQuestionMessage()

    for (const width of [60, 90, 140]) {
      const { lines, hits } = renderUserQuestionCard({
        message,
        width,
        theme,
        readOnly: false,
        startRow: 5,
      })

      expect(lines.length).toBeGreaterThan(5)
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }

      const plain = lines.map((line) => stripTerminalSequences(line)).join('\n')
      expect(plain).toContain('QUESTION')
      expect(plain).toContain('NEEDS INPUT')
      expect(plain).toContain('[1] SQLite WAL')
      expect(plain).toContain('[2] PostgreSQL')
      expect(hits).toHaveLength(2)
      expect(hits[0]?.id).toEqual({
        kind: 'question-option',
        questionId: 'q-abc123',
        optionIndex: 1,
        label: 'SQLite WAL',
      })
      expect(hits[1]?.id).toEqual({
        kind: 'question-option',
        questionId: 'q-abc123',
        optionIndex: 2,
        label: 'PostgreSQL',
      })
    }
  })

  it('renders NO_COLOR-safe pending and answered cards without clickable hits when resolved or readOnly', () => {
    const theme = createExposureTheme({ color: 'none' })
    const pending = makePendingQuestionMessage()

    const noColorPending = renderUserQuestionCard({
      message: pending,
      width: 90,
      theme,
      readOnly: false,
      startRow: 0,
    })
    const pendingPlain = noColorPending.lines.join('\n')
    expect(pendingPlain).toContain('[NEEDS INPUT]')
    expect(noColorPending.hits).toHaveLength(2)

    const answeredMessage: ChannelMessageView = {
      ...pending,
      highlighted: false,
      statusTag: 'ANSWERED',
      userQuestion: {
        ...pending.userQuestion!,
        status: 'answered',
        answer: 'SQLite WAL',
        answeredAt: '2027-01-02T03:01:00.000Z',
      },
    }
    const answered = renderUserQuestionCard({
      message: answeredMessage,
      width: 90,
      theme,
      readOnly: false,
      startRow: 0,
    })
    const answeredPlain = answered.lines.join('\n')
    expect(answeredPlain).toContain('ANSWERED')
    expect(answeredPlain).toContain('ANSWER: SQLite WAL')
    expect(answered.hits).toHaveLength(0)

    const readOnlyPending = renderUserQuestionCard({
      message: pending,
      width: 90,
      theme,
      readOnly: true,
      startRow: 0,
    })
    expect(readOnlyPending.hits).toHaveLength(0)
  })

  it('wraps long option descriptions to PROSE_MAX_MEASURE (72 cols) on wide terminals while preserving clickable option hits', () => {
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const longOptionMessage: ChannelMessageView = {
      ...makePendingQuestionMessage(),
      userQuestion: {
        ...makePendingQuestionMessage().userQuestion!,
        options: [
          {
            label: 'SQLite WAL',
            description:
              'Zero-config local single-file persistence with write-ahead logging, crash recovery, and atomic multi-reader concurrency across processes',
          },
          {
            label: 'PostgreSQL',
            description:
              'Remote multi-host relational database server suitable for distributed cluster topologies and horizontal read replicas',
          },
        ],
      },
    }

    const { lines, hits } = renderUserQuestionCard({
      message: longOptionMessage,
      width: 140,
      theme,
      readOnly: false,
      startRow: 3,
    })

    expect(hits).toHaveLength(2)
    expect(hits[0]?.id.optionIndex).toBe(1)
    expect(hits[1]?.id.optionIndex).toBe(2)

    // Every content row inside the framed card (stripping outer gutter + border + trailing padding)
    // must keep option description prose within PROSE_MAX_MEASURE (72 cols).
    const optionLines = lines
      .map((line) => stripTerminalSequences(line))
      .filter((plain) => plain.includes('▎'))
      .slice(2, -1) // skip top pad row, header row, bottom pad row
    for (const row of optionLines) {
      const innerContent = row.replace(/^\s*▎\s/, '').trimEnd()
      expect(visibleWidth(innerContent)).toBeLessThanOrEqual(PROSE_MAX_MEASURE)
    }
    const joined = optionLines.join('\n')
    expect(joined).toContain('write-ahead logging')
    expect(joined).toContain('horizontal read replicas')
  })
})
