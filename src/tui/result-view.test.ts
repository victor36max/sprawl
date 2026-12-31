import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { ResultFooterStripComponent, ResultInspectorView } from './result-view'
import { createExposureTheme } from './theme'
import type { ExposureState } from './types'

function makeCompletedState(overrides: Partial<ExposureState> = {}): ExposureState {
  return {
    runId: 'run-20261231-result',
    mode: 'repo',
    status: 'completed',
    verifyMode: 'open-ended',
    branchFactor: 3,
    activeSlots: 0,
    maxConcurrent: 6,
    totalNodes: 4,
    maxAgents: 16,
    currentDepth: 1,
    maxDepth: 2,
    stopDelta: '+33.6%',
    elapsedLabel: '12m 08s',
    agents: [
      {
        id: 'a0',
        parentId: null,
        depth: 0,
        hypothesis: 'Synthesize multi-track findings into final architecture',
        harness: 'claude',
        profileName: 'claude-lead',
        status: 'completed',
        isLeading: true,
        ageLabel: '1m',
      },
    ],
    channelMessages: [],
    findings: [
      {
        id: 1,
        channelKind: 'findings',
        agentId: 'a1',
        senderLabel: 'a1 (agy)',
        body: 'Request coalescing cuts origin stampedes by 84% under regional failover.',
        createdAt: '2026-12-31T05:00:00.000Z',
      },
      {
        id: 2,
        channelKind: 'findings',
        agentId: 'a2',
        senderLabel: 'a2 (pi)',
        body: 'Tiered PoP egress reduces monthly cross-region transfer by 41%.',
        createdAt: '2026-12-31T05:02:00.000Z',
      },
    ],
    deadEnds: [],
    streamEntries: [],
    completion: {
      outcome: 'completed',
      winnerAgentId: 'a0',
      winnerHarness: 'claude',
      winnerProfile: 'claude-lead',
      winnerHypothesis: 'Synthesize multi-track findings into final architecture',
      winnerProposalId: 'prop-final',
      winnerSummary: [
        '# Final Edge Caching Architecture',
        '',
        'Combine **stale-while-revalidate** with single-flight request coalescing:',
        '',
        '- Regional PoP L2 shield cuts origin stampedes by 84%.',
        '- Tiered egress topology saves 41% monthly bandwidth.',
        '',
        '```ts',
        'export const swrWindowMs = 30_000',
        '```',
      ].join('\n'),
      criticVerdict: 'approved',
      criticFeedback: 'Verified failover trade-offs, benchmarks, and operational rollback plan.',
      diffStats: {
        filesChanged: 3,
        insertions: 148,
        deletions: 22,
        files: ['src/cache/shield.ts', 'src/cache/coalesce.ts', 'src/cache/shield.test.ts'],
      },
      artifacts: ['shared/benchmarks.csv', 'final-memo.md'],
      promotionTarget: 'branch sprawl/run-20261231-result',
      reportPath: '/tmp/repo/.sprawl/runs/run-20261231-result/result/SPRAWL_REPORT.md',
      resumeCommand: 'sprawl resume run-20261231-result',
      message: 'Human accepted proposal prop-final from agent a0',
    },
    ...overrides,
  }
}

describe('ResultInspectorView & ResultFooterStripComponent', () => {
  it('renders full Markdown final answer, Critic summary, promotion metadata, report path, findings digest, and pinned footer across 60/90/140 cols in dark, light, and NO_COLOR', () => {
    const state = makeCompletedState()

    for (const [color, appearance] of [
      ['truecolor', 'dark'],
      ['truecolor', 'light'],
      ['none', 'dark'],
    ] as const) {
      const theme = createExposureTheme({ color, appearance })
      const view = new ResultInspectorView(state, theme)
      const footer = new ResultFooterStripComponent(state, theme)

      for (const width of [60, 90, 140]) {
        const lines = view.render(width)
        expect(view.render(width)).toBe(lines) // cached by reference
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }

        const plain = lines.map(stripTerminalSequences).join('\n')
        const unwrappedPathText = lines
          .map((line) =>
            stripTerminalSequences(line)
              .replace(/^\s*[│▎]\s*/, '')
              .trim(),
          )
          .join('')
        expect(plain).toContain('RESULT · COMPLETE')
        expect(plain).toContain('Final Edge Caching Architecture')
        expect(plain).toContain('stale-while-revalidate')
        expect(plain).toContain('export const swrWindowMs = 30_000')
        expect(plain).toContain('CRITIC APPROVED')
        expect(plain).toContain('Verified failover trade-offs')
        expect(plain).toContain('branch sprawl/run-20261231-result')
        expect(plain).toContain('3 files +148/-22')
        expect(unwrappedPathText).toContain('SPRAWL_REPORT.md')
        expect(plain).toContain('shared/benchmarks.csv')
        expect(plain).toContain('KEY #FINDINGS DIGEST')
        expect(plain).toContain('a1 (agy)')

        const footerLines = footer.render(width)
        expect(footerLines).toHaveLength(1)
        expect(visibleWidth(footerLines[0] ?? '')).toBeLessThanOrEqual(width)
        const footerPlain = stripTerminalSequences(footerLines[0] ?? '')
        if (width >= 90) {
          expect(footerPlain).toContain('Ask a0 a follow-up')
          expect(footerPlain).toContain('Browse channels/stream')
          expect(footerPlain).toContain('[q] Exit')
        } else {
          expect(footerPlain).toContain('Follow up')
          expect(footerPlain).toContain('[q] Exit')
        }
        if (color === 'none') {
          expect(footerLines[0]).not.toContain('\u001b[')
        }
      }
    }
  })

  it('re-renders cleanly when theme switches between dark and light and supports failed/read-only/numeric states and tiny widths', () => {
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const failedState = makeCompletedState({
      status: 'failed',
      readOnly: true,
      findings: [],
      completion: {
        outcome: 'failed',
        verifierScore: 42.5,
        verifierDirection: 'max',
        reportPath: '/tmp/repo/SPRAWL_REPORT.md',
        resumeCommand: 'sprawl resume run-failed',
        message: 'Exhausted agent cap before reaching target score',
      },
    })

    const view = new ResultInspectorView(failedState, theme)
    const footer = new ResultFooterStripComponent(failedState, theme)

    const darkLines = view.render(90)
    const darkPlain = darkLines.map(stripTerminalSequences).join('\n')
    expect(darkPlain).toContain('RESULT · FAILED')
    expect(darkPlain).toContain('Exhausted agent cap')
    expect(darkPlain).toContain('42.5 (max)')
    expect(darkPlain).toContain('sprawl resume run-failed')

    theme.setAppearance('light')
    view.invalidate()
    footer.invalidate()
    const lightLines = view.render(90)
    expect(lightLines).not.toBe(darkLines)
    expect(lightLines.join('\n')).not.toBe(darkLines.join('\n'))

    const roFooter = stripTerminalSequences(footer.render(90)[0] ?? '')
    expect(roFooter).toContain('READ-ONLY')
    expect(roFooter).toContain('[q/Esc] Back')
    expect(roFooter).not.toContain('follow-up')

    for (const width of [1, 2, 4, 12, 24]) {
      for (const line of view.render(width)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
      for (const line of footer.render(width)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
    }
  })
})
