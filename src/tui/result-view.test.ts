import { pathToFileURL } from 'node:url'
import {
  colorToRgb,
  getOsc8LinkAtColumn,
  stripTerminalSequences,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { ResultFooterStripComponent, ResultInspectorView } from './result-view'
import { createExposureTheme } from './theme'
import type { ExposureState } from './types'

function makeCompletedState(overrides: Partial<ExposureState> = {}): ExposureState {
  return {
    runId: 'run-20261231-result',
    mode: 'repo',
    status: 'completed',
    branchFactor: 3,
    activeSlots: 0,
    maxConcurrent: 6,
    totalNodes: 4,
    maxAgents: 16,
    currentDepth: 1,
    maxDepth: 2,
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
      message: 'Lead agent a0 accepted proposal prop-final',
    },
    ...overrides,
  }
}

describe('ResultInspectorView & ResultFooterStripComponent', () => {
  it('renders full Markdown final answer, promotion metadata, report path, findings digest, and pinned footer across 60/90/140 cols in dark, light, and NO_COLOR', () => {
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
        expect(plain).not.toContain('VERIFICATION & CRITIC')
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

  it('re-renders cleanly when theme switches between dark and light and supports failed/read-only states and tiny widths', () => {
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const failedState = makeCompletedState({
      status: 'failed',
      readOnly: true,
      findings: [],
      completion: {
        outcome: 'failed',
        reportPath: '/tmp/repo/SPRAWL_REPORT.md',
        resumeCommand: 'sprawl resume run-failed',
        message: 'Exhausted agent cap before reaching convergence',
      },
    })

    const view = new ResultInspectorView(failedState, theme)
    const footer = new ResultFooterStripComponent(failedState, theme)

    const darkLines = view.render(90)
    const darkPlain = darkLines.map(stripTerminalSequences).join('\n')
    expect(darkPlain).toContain('RESULT · FAILED')
    expect(darkPlain).toContain('Exhausted agent cap')
    expect(darkPlain).toContain('sprawl resume run-failed')

    // DESIGN.md Filtration-Only Accent Rule: failed outcomes must emit zero FILTRATION accent
    const darkFiltration = colorToRgb(theme.colors.FILTRATION)
    const darkFiltrationRgb = `${String(darkFiltration.r)};${String(darkFiltration.g)};${String(darkFiltration.b)}`
    expect(darkLines.join('\n')).not.toContain(darkFiltrationRgb)

    // Live failed state (readOnly: false) also strips FILTRATION from header/chrome
    const liveFailedView = new ResultInspectorView(
      makeCompletedState({
        status: 'failed',
        readOnly: false,
        completion: {
          outcome: 'failed',
          resumeCommand: 'sprawl resume run-failed-live',
          message: 'Exhausted agent cap before reaching convergence',
        },
      }),
      theme,
    )
    const liveFailedLines = liveFailedView.render(90)
    expect(liveFailedLines.join('\n')).not.toContain(darkFiltrationRgb)

    // Read-only inspect of a completed run strips FILTRATION from banner, winnerProposalId, and sheets
    const readOnlyCompletedState = makeCompletedState({ readOnly: true })
    const roCompletedView = new ResultInspectorView(readOnlyCompletedState, theme)
    const roCompletedFooter = new ResultFooterStripComponent(readOnlyCompletedState, theme)
    expect(roCompletedView.render(90).join('\n')).not.toContain(darkFiltrationRgb)
    expect(roCompletedFooter.render(90).join('\n')).not.toContain(darkFiltrationRgb)

    // Live completed run keeps passive RESULT · COMPLETE banner neutral while accentuating breakthrough sheet
    const liveCompletedView = new ResultInspectorView(makeCompletedState(), theme)
    expect(liveCompletedView.render(90)[0]).not.toContain(darkFiltrationRgb)

    theme.setAppearance('light')
    view.invalidate()
    footer.invalidate()
    const lightLines = view.render(90)
    expect(lightLines).not.toBe(darkLines)
    expect(lightLines.join('\n')).not.toBe(darkLines.join('\n'))
    const lightFiltration = colorToRgb(theme.colors.FILTRATION)
    const lightFiltrationRgb = `${String(lightFiltration.r)};${String(lightFiltration.g)};${String(lightFiltration.b)}`
    expect(lightLines.join('\n')).not.toContain(lightFiltrationRgb)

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

  it('renders [n] Launcher alongside [f] Follow up and [q] Exit in ResultFooterStripComponent across 60/90/140 cols in dark, light, and NO_COLOR', () => {
    const state = makeCompletedState({ canReturnToLauncher: true })
    for (const [color, appearance] of [
      ['truecolor', 'dark'],
      ['truecolor', 'light'],
      ['none', 'dark'],
    ] as const) {
      const theme = createExposureTheme({ color, appearance })
      const footer = new ResultFooterStripComponent(state, theme)
      const hotkeyN = theme.hotkey('n', true)
      for (const width of [60, 90, 140]) {
        const lines = footer.render(width)
        expect(lines).toHaveLength(1)
        const line = lines[0] ?? ''
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        const plain = stripTerminalSequences(line)
        expect(plain.toLowerCase()).toMatch(/follow[- ]up/)
        expect(plain).toContain('Launcher')
        expect(plain).toContain('[q] Exit')
        if (color === 'none') {
          expect(plain).toContain('[n] Launcher')
          expect(line).not.toContain('\u001b[')
        } else {
          expect(line).toContain(hotkeyN)
        }
      }

      // Non-follow-up non-readOnly state with completion still shows [n] Launcher
      const pausedFooter = new ResultFooterStripComponent(
        makeCompletedState({ status: 'paused_human', canReturnToLauncher: true }),
        theme,
      )
      expect(stripTerminalSequences(pausedFooter.render(90)[0] ?? '')).toContain('Launcher')

      // Read-only inspect hides [n] Launcher even if canReturnToLauncher is set
      const roFooter = new ResultFooterStripComponent(
        makeCompletedState({ readOnly: true, canReturnToLauncher: true }),
        theme,
      )
      const roPlain = stripTerminalSequences(roFooter.render(90)[0] ?? '')
      expect(roPlain).toContain('[q/Esc] Back')
      expect(roPlain).not.toContain('Launcher')
    }
  })

  it('renders SPRAWL_REPORT.md as an OSC-8 file:// hyperlink when color is enabled, keeps plain text under NO_COLOR, and handles ResultFooterStripComponent clicks across 60/90/140', () => {
    const state = makeCompletedState({ canReturnToLauncher: true })
    const expectedUrl = pathToFileURL(
      '/tmp/repo/.sprawl/runs/run-20261231-result/result/SPRAWL_REPORT.md',
    ).href

    // Color enabled: OSC-8 file:// hyperlink on every wrapped chunk of reportPath
    const colorTheme = createExposureTheme({ color: 'truecolor' })
    const colorView = new ResultInspectorView(state, colorTheme)
    for (const width of [60, 90, 140]) {
      const lines = colorView.render(width)
      const pathLineIdx = lines.findIndex((line) =>
        stripTerminalSequences(line).includes('/tmp/repo'),
      )
      expect(pathLineIdx).toBeGreaterThan(0)
      const pathLine = lines[pathLineIdx] ?? ''
      const plainPathLine = stripTerminalSequences(pathLine)
      const pathStart = plainPathLine.indexOf('/tmp/repo')
      expect(pathStart).toBeGreaterThan(0)
      expect(getOsc8LinkAtColumn(pathLine, pathStart + 2)).toBe(expectedUrl)
      // REPORT: label itself must not be wrapped in an OSC-8 link
      const reportLabelIdx = lines.findIndex((line) =>
        stripTerminalSequences(line).includes('REPORT:'),
      )
      expect(reportLabelIdx).toBeGreaterThan(0)
      const reportLabelLine = lines[reportLabelIdx] ?? ''
      expect(
        getOsc8LinkAtColumn(
          reportLabelLine,
          stripTerminalSequences(reportLabelLine).indexOf('REPORT:'),
        ),
      ).toBeUndefined()
      if (!plainPathLine.includes('SPRAWL_REPORT.md')) {
        const nextLine = lines[pathLineIdx + 1] ?? ''
        const nextPlain = stripTerminalSequences(nextLine)
        const contCol = nextPlain.indexOf('.md')
        expect(contCol).toBeGreaterThan(0)
        expect(getOsc8LinkAtColumn(nextLine, contCol)).toBe(expectedUrl)
      }
    }

    // NO_COLOR: zero OSC-8 sequences, plain path text preserved
    const noColorTheme = createExposureTheme({ color: 'none' })
    const noColorView = new ResultInspectorView(state, noColorTheme)
    for (const width of [60, 90, 140]) {
      const joined = noColorView.render(width).join('\n')
      expect(joined).not.toContain('\u001b]8')
      expect(joined).toContain('REPORT:')
    }

    // ResultFooterStripComponent mouse clicks across 60/90/140 cols
    for (const width of [60, 90, 140]) {
      const actions: string[] = []
      const footer = new ResultFooterStripComponent(
        state,
        colorTheme,
        width < 80 ? 'narrow' : 'wide',
        (action) => actions.push(action),
      )
      const plain = stripTerminalSequences(footer.render(width)[0] ?? '')
      const clickAt = (col: number, type: 'click' | 'press' = 'click') =>
        footer.handleMouse({
          type,
          button: 'left',
          x: col,
          y: 0,
          screenX: col,
          screenY: 20,
          width,
          height: 1,
          shift: false,
          alt: false,
          ctrl: false,
        })

      const followCol = plain.toLowerCase().indexOf('follow')
      expect(clickAt(followCol, 'press')).toBeUndefined()
      const followRes = clickAt(followCol)
      expect(followRes?.handled).toBe(true)
      expect(followRes?.capture).toBeUndefined()

      expect(clickAt(plain.indexOf('Launcher'))?.handled).toBe(true)
      const navToken = width < 80 ? '[0-4]' : '[1-4]'
      if (plain.includes(navToken)) {
        expect(clickAt(plain.indexOf(navToken) + 1)?.handled).toBe(true)
      }
      expect(clickAt(plain.indexOf('[q] Exit') + 1)?.handled).toBe(true)

      if (plain.includes(navToken)) {
        expect(actions).toEqual(['follow-up', 'launcher', 'browse', 'quit'])
      } else {
        expect(actions).toEqual(['follow-up', 'launcher', 'quit'])
      }
    }
  })

  it('displays a subtle branch provenance badge (Composed: a1 + a2) across 60/90/140 columns and NO_COLOR when composedFrom is present', () => {
    const baseState = makeCompletedState()
    const state: ExposureState = {
      ...baseState,
      completion: {
        ...baseState.completion!,
        composedFrom: ['a1', 'a2'],
      },
    }

    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const view = new ResultInspectorView(state, theme)
      for (const width of [60, 90, 140]) {
        const lines = view.render(width)
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const plain = lines.map((line) => stripTerminalSequences(line)).join('\n')
        expect(plain).toContain('Composed: a1 + a2')
      }
    }
  })

  it('renders concise run usage summary line for metered and subscription zero-cost runs across 60/90/140 cols and dark/light/NO_COLOR', () => {
    const meteredState = makeCompletedState({
      totalNodes: 4,
      elapsedLabel: '12m 08s',
      usage: {
        tokensIn: 120_000,
        tokensOut: 62_000,
        totalTokens: 182_000,
        costUsd: 1.42,
      },
    })
    const subState = makeCompletedState({
      totalNodes: 3,
      elapsedLabel: '05m 40s',
      usage: {
        tokensIn: 40_000,
        tokensOut: 12_000,
        totalTokens: 52_000,
        costUsd: 0,
      },
    })

    for (const [color, appearance] of [
      ['truecolor', 'dark'],
      ['truecolor', 'light'],
      ['none', 'dark'],
    ] as const) {
      const theme = createExposureTheme({ color, appearance })
      const meteredView = new ResultInspectorView(meteredState, theme)
      const subView = new ResultInspectorView(subState, theme)

      for (const width of [60, 90, 140]) {
        const meteredLines = meteredView.render(width)
        const subLines = subView.render(width)
        for (const line of [...meteredLines, ...subLines]) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
        const meteredPlain = meteredLines
          .map((line) => stripTerminalSequences(line).trim())
          .join(' ')
        expect(meteredPlain).toContain('USAGE')
        expect(meteredPlain).toContain('182k tok (120k in / 62k out)')
        expect(meteredPlain).toContain('$1.42')
        expect(meteredPlain).toContain('4 agents')
        expect(meteredPlain).toContain('12m 08s')

        const subPlain = subLines.map((line) => stripTerminalSequences(line).trim()).join(' ')
        expect(subPlain).toContain('52k tok (40k in / 12k out)')
        expect(subPlain).toContain('3 agents')
        expect(subPlain).toContain('05m 40s')
        expect(subPlain).not.toContain('$0.00')
      }
    }
  })

  it('renders subtle clickable [d] Diff chip on ResultFooterStripComponent when deliverable has changes and hides it in shared mode or when clean', () => {
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const actions: string[] = []
    const state = makeCompletedState()
    const footer = new ResultFooterStripComponent(state, theme, 'wide', (action) =>
      actions.push(action),
    )

    const plain = stripTerminalSequences(footer.render(90)[0] ?? '')
    expect(plain).toContain('[d] Diff')
    const diffCol = plain.indexOf('[d] Diff')
    const clickRes = footer.handleMouse({
      type: 'click',
      button: 'left',
      x: diffCol + 1,
      y: 0,
      screenX: diffCol + 1,
      screenY: 20,
      width: 90,
      height: 1,
      shift: false,
      alt: false,
      ctrl: false,
    })
    expect(clickRes?.handled).toBe(true)
    expect(clickRes?.capture).toBeUndefined()
    expect(actions).toEqual(['diff'])

    // Clean diffStats (0 files, no artifacts) hides [d] Diff chip
    const cleanFooter = new ResultFooterStripComponent(
      makeCompletedState({
        completion: {
          ...state.completion!,
          diffStats: { filesChanged: 0, insertions: 0, deletions: 0, files: [] },
          artifacts: [],
        },
      }),
      theme,
    )
    expect(stripTerminalSequences(cleanFooter.render(90)[0] ?? '')).not.toContain('[d] Diff')

    // Shared workspace mode hides [d] Diff chip
    const sharedFooter = new ResultFooterStripComponent(
      makeCompletedState({
        settings: {
          workspaceMode: 'shared',
          sandbox: false,
          activePoolNames: ['claude-lead'],
        },
      }),
      theme,
    )
    expect(stripTerminalSequences(sharedFooter.render(90)[0] ?? '')).not.toContain('[d] Diff')
  })

  it('renders Promoted from provenance (standalone and combined with Composed) across 60, 90, and 140 columns including NO_COLOR', () => {
    const promotedOnlyState = makeCompletedState({
      completion: {
        ...makeCompletedState().completion!,
        promotedFrom: 'a2',
      },
    })
    const combinedState = makeCompletedState({
      completion: {
        ...makeCompletedState().completion!,
        promotedFrom: 'a2',
        composedFrom: ['a1', 'a3'],
      },
    })

    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color, appearance: 'dark' })
      const promotedView = new ResultInspectorView(promotedOnlyState, theme)
      const combinedView = new ResultInspectorView(combinedState, theme)

      for (const width of [60, 90, 140]) {
        const promotedLines = promotedView.render(width)
        for (const line of promotedLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const promotedPlain = promotedLines.map(stripTerminalSequences).join('\n')
        expect(promotedPlain).toContain('Promoted from: a2')

        const combinedLines = combinedView.render(width)
        for (const line of combinedLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const combinedPlain = combinedLines.map(stripTerminalSequences).join('\n')
        expect(combinedPlain).toContain('Promoted from: a2')
        expect(combinedPlain).toContain('Composed: a1 + a3')
        if (color === 'none') {
          expect(combinedLines.join('\n')).not.toContain('\u001b[')
        }
      }
    }
  })
})
