import { colorToRgb, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import type { RecentRunItem } from './launcher-types'
import { ResumePickerPane } from './resume-picker'
import { createExposureTheme } from './theme'

const SAMPLE_RUNS: readonly RecentRunItem[] = [
  {
    id: 'run-20261230-paused',
    status: 'paused_human',
    mode: 'repo',
    workspaceMode: 'worktree',
    prompt: 'Refactor query planner join ordering for lower p99 latency',
    totalAgents: 6,
    maxAgents: 20,
    maxDepthReached: 2,
    maxDepth: 3,
    updatedAt: '2026-12-30T14:55:00.000Z',
    ageLabel: '5m',
    reportPath: null,
  },
  {
    id: 'run-20261230-done',
    status: 'completed',
    mode: 'non-repo',
    workspaceMode: 'sandbox',
    prompt: 'Synthesize multi-region failover playbook with verification steps',
    totalAgents: 9,
    maxAgents: 20,
    maxDepthReached: 2,
    maxDepth: 3,
    updatedAt: '2026-12-30T12:00:00.000Z',
    ageLabel: '3h',
    reportPath: '/tmp/.sprawl/runs/run-20261230-done/result/SPRAWL_REPORT.md',
  },
  {
    id: 'run-20261230-failed',
    status: 'failed',
    mode: 'repo',
    workspaceMode: 'shared',
    prompt: 'Eliminate memory leak in websocket decoder',
    totalAgents: 3,
    maxAgents: 12,
    maxDepthReached: 1,
    maxDepth: 2,
    updatedAt: '2026-12-30T10:00:00.000Z',
    ageLabel: '5h',
    reportPath: null,
  },
]

describe('ResumePickerPane', () => {
  it('renders instructional empty state cleanly at 60, 90, 140 cols and NO_COLOR and triggers new run', () => {
    let startedNew = 0
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const picker = new ResumePickerPane([], theme, {
        onResume: () => {},
        onInspect: () => {},
        onStartNewRun: () => {
          startedNew += 1
        },
      })

      for (const width of [60, 90, 140]) {
        const lines = picker.render(width)
        const plain = stripTerminalSequences(lines.join('\n'))
        const normalized = plain.replace(/\s+/g, ' ')
        expect(normalized).toContain(
          'No prior sprawl runs discovered in .sprawl/runs/ or ~/.sprawl/runs/.',
        )
        expect(normalized).toContain(
          'Press [1] or [Enter] to configure and launch your first swarm run.',
        )
        expect(plain).toContain('New Run Configurator')
        expect(plain).not.toContain('…')
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      picker.handleInput('\r')
      picker.handleInput('n') // legacy VT 'n'
      picker.handleInput('\u001b[110u') // Kitty keyboard protocol 'n'
      picker.handleInput('x') // unrelated key ignored
    }
    expect(startedNew).toBe(6)
  })

  it('renders status hatches (░░/▓▓/╳╳), depth, age, and dispatches Resume vs Inspect', () => {
    const resumed: string[] = []
    const inspected: string[] = []

    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const picker = new ResumePickerPane(SAMPLE_RUNS, theme, {
        onResume: (run) => resumed.push(run.id),
        onInspect: (run) => inspected.push(run.id),
        onStartNewRun: () => {},
      })

      for (const width of [60, 90, 140]) {
        const lines = picker.render(width)
        const plain = stripTerminalSequences(lines.join('\n'))
        expect(plain).toContain('░░')
        expect(plain).toContain('▓▓')
        expect(plain).toContain('╳╳')
        expect(plain).toContain('run-20261230-paused')
        expect(plain).toContain('d2/3')
        expect(plain).toContain('5m')
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      // First item is paused_human -> Enter resumes, 'i' inspects
      picker.handleInput('\r')
      picker.handleInput('i')

      // Move down to completed run -> Enter opens read-only Inspect and no Force Resume is offered
      picker.handleInput('j')
      expect(picker.getSelectedRun()?.id).toBe('run-20261230-done')
      const completedPlain = stripTerminalSequences(picker.render(90).join('\n'))
      expect(completedPlain).not.toContain('Force Resume')
      picker.handleInput('r') // must be ignored on terminal run
      picker.handleInput('\r')

      // Move down to failed run -> terminal status also defaults to read-only Inspect (never crashes recovery)
      picker.handleInput('j')
      expect(picker.getSelectedRun()?.id).toBe('run-20261230-failed')
      const failedPlain = stripTerminalSequences(picker.render(90).join('\n'))
      expect(failedPlain).not.toContain('Force Resume')
      picker.handleInput('r')
      picker.handleInput('\r')
    }

    expect(resumed).toEqual(['run-20261230-paused', 'run-20261230-paused'])
    expect(inspected).toEqual([
      'run-20261230-paused',
      'run-20261230-done',
      'run-20261230-failed',
      'run-20261230-paused',
      'run-20261230-done',
      'run-20261230-failed',
    ])
  })

  it('truncates long prompts with ellipsis at 60/90 cols, preserves full run ID & status at 60 cols, uses Exposure focus marker, and handles blank prompts', () => {
    const edgeRuns: readonly RecentRunItem[] = [
      {
        id: 'run-20261230-8f3a9c12',
        status: 'paused_human',
        mode: 'repo',
        workspaceMode: 'worktree',
        prompt:
          'Optimize KV cache gather kernel to eliminate L2 bank conflicts across 32k prefill batches while keeping numerical accuracy within 1e-6',
        totalAgents: 9,
        maxAgents: 20,
        maxDepthReached: 2,
        maxDepth: 3,
        updatedAt: '2026-12-30T16:00:00.000Z',
        ageLabel: '14m',
        reportPath: '/tmp/SPRAWL_REPORT.md',
      },
      {
        id: 'run-20261230-blank',
        status: 'completed',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
        prompt: '   \n\t  ',
        totalAgents: 2,
        maxAgents: 6,
        maxDepthReached: 0,
        maxDepth: 2,
        updatedAt: '2026-12-30T15:00:00.000Z',
        ageLabel: '1h',
        reportPath: null,
      },
    ]

    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const picker = new ResumePickerPane(edgeRuns, theme, {
        onResume: () => {},
        onInspect: () => {},
        onStartNewRun: () => {},
      })

      for (const width of [60, 90, 140]) {
        const lines = picker.render(width)
        const plainLines = lines.map(stripTerminalSequences)
        const firstRow = plainLines[2] ?? ''
        // Cohesive Exposure focus bar (▎ in truecolor, > in NO_COLOR), never raw →
        expect(firstRow).not.toContain('→ ')
        expect(firstRow.startsWith(color === 'none' ? '> ' : '▎ ')).toBe(true)
        // Long prompt in row 0 ends cleanly with ellipsis instead of abrupt mid-word cut
        expect(firstRow.trimEnd().endsWith('…')).toBe(true)
        // Detail panel preserves full run ID and [paused_human] status even at 60 cols
        const detailText = plainLines.slice(5).join('\n')
        expect(detailText).toContain('run-20261230-8f3a9c12 [paused_human]')
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
      }

      // Move to blank-prompt run -> graceful fallback
      picker.handleInput('j')
      const blankPlain = stripTerminalSequences(picker.render(90).join('\n'))
      expect(blankPlain).toContain('(no prompt recorded)')
    }
  })

  it('handles left-click selection, second-click/double-click activation, wheel scroll, detail actions, and ignores press/drag without stealing focus', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const resumed: string[] = []
    const inspected: string[] = []
    const followUps: Array<{ id: string; prompt: string }> = []
    let startedNew = 0

    const picker = new ResumePickerPane(SAMPLE_RUNS, theme, {
      onResume: (run) => resumed.push(run.id),
      onInspect: (run) => inspected.push(run.id),
      onFollowUp: (run, prompt) => followUps.push({ id: run.id, prompt }),
      onStartNewRun: () => {
        startedNew += 1
      },
    })
    picker.render(90)

    const baseMouse = {
      button: 'left' as const,
      x: 10,
      y: 3, // header (0), divider (1), row 0 (2), row 1 (3)
      screenX: 10,
      screenY: 6,
      width: 90,
      height: 24,
      shift: false,
      alt: false,
      ctrl: false,
      clickCount: 1,
    }

    // press / drag / release must be ignored so native terminal drag-to-select stays intact
    expect(picker.handleMouse({ ...baseMouse, type: 'press' })).toBeUndefined()
    expect(picker.handleMouse({ ...baseMouse, type: 'drag' })).toBeUndefined()
    expect(picker.handleMouse({ ...baseMouse, type: 'release' })).toBeUndefined()
    expect(picker.getSelectedRun()?.id).toBe('run-20261230-paused')

    // First left-click on unselected row 1 selects it without triggering primary action
    const firstClick = picker.handleMouse({ ...baseMouse, type: 'click', y: 3 })
    expect(firstClick?.handled).toBe(true)
    expect(firstClick?.focus).toBeUndefined()
    expect(firstClick?.capture).toBeUndefined()
    expect(picker.getSelectedRun()?.id).toBe('run-20261230-done')
    expect(inspected).toEqual([])
    expect(resumed).toEqual([])

    // Second left-click on already-selected terminal row triggers Inspect
    const secondClick = picker.handleMouse({ ...baseMouse, type: 'click', y: 3 })
    expect(secondClick?.handled).toBe(true)
    expect(inspected).toEqual(['run-20261230-done'])

    // Double-click on unselected resumable row 0 selects AND triggers Resume
    const dblClick = picker.handleMouse({ ...baseMouse, type: 'click', y: 2, clickCount: 2 })
    expect(dblClick?.handled).toBe(true)
    expect(picker.getSelectedRun()?.id).toBe('run-20261230-paused')
    expect(resumed).toEqual(['run-20261230-paused'])

    // Wheel scroll moves selection down and up cleanly without stealing focus
    const wheelDown = picker.handleMouse({
      ...baseMouse,
      type: 'wheel',
      button: 'none',
      wheelDelta: 1,
      y: 2,
    })
    expect(wheelDown?.handled).toBe(true)
    expect(wheelDown?.focus).toBeUndefined()
    expect(picker.getSelectedRun()?.id).toBe('run-20261230-done')

    // Wheel events below the rendered SelectList rows (separator / Details card) return undefined so ScrollView scrolls
    expect(
      picker.handleMouse({
        ...baseMouse,
        type: 'wheel',
        button: 'none',
        wheelDelta: -1,
        y: 5, // 3 runs occupy rows 2..4; row 5 is below the list
      }),
    ).toBeUndefined()
    expect(
      picker.handleMouse({
        ...baseMouse,
        type: 'wheel',
        button: 'none',
        wheelDelta: -1,
        y: 8, // inside Details panel
      }),
    ).toBeUndefined()
    expect(picker.getSelectedRun()?.id).toBe('run-20261230-done')

    // When > 10 runs render a scroll-indicator row (y=12), wheeling on row 12 scrolls the list while y=13 falls through
    const manyRuns: RecentRunItem[] = Array.from({ length: 12 }, (_, idx) => ({
      ...SAMPLE_RUNS[0]!,
      id: `run-many-${String(idx + 1).padStart(2, '0')}`,
    }))
    const manyPicker = new ResumePickerPane(manyRuns, theme, {
      onResume: () => {},
      onInspect: () => {},
      onStartNewRun: () => {},
    })
    manyPicker.render(90)
    expect(
      manyPicker.handleMouse({
        ...baseMouse,
        type: 'wheel',
        button: 'none',
        wheelDelta: 1,
        y: 12, // 10 visible items (y=2..11) + scroll-indicator row (y=12)
      })?.handled,
    ).toBe(true)
    expect(manyPicker.getSelectedRun()?.id).toBe('run-many-02')
    expect(
      manyPicker.handleMouse({
        ...baseMouse,
        type: 'wheel',
        button: 'none',
        wheelDelta: 1,
        y: 13, // blank row below scroll indicator -> must fall through to ScrollView
      }),
    ).toBeUndefined()
    expect(manyPicker.getSelectedRun()?.id).toBe('run-many-02')

    // Click detail-card Follow up button on completed run -> opens inline follow-up prompt
    const lines = picker.render(90)
    const actionRow = lines.findIndex((line) =>
      stripTerminalSequences(line).includes('Follow up with a0'),
    )
    expect(actionRow).toBeGreaterThan(2)
    const actionPlain = stripTerminalSequences(lines[actionRow] ?? '')
    const followCol = actionPlain.indexOf('Follow up with a0')
    expect(
      picker.handleMouse({ ...baseMouse, type: 'click', x: followCol + 2, y: actionRow })?.handled,
    ).toBe(true)
    expect(picker.isFollowUpInputOpen()).toBe(true)

    // Click [Esc] Cancel on follow-up dock header closes it
    const dockLines = picker.render(90)
    const dockTopRow = dockLines.findIndex((line) =>
      stripTerminalSequences(line).includes('FOLLOW UP → a0'),
    )
    const escCol = stripTerminalSequences(dockLines[dockTopRow] ?? '').indexOf('[Esc] Cancel')
    expect(
      picker.handleMouse({ ...baseMouse, type: 'click', x: escCol + 2, y: dockTopRow })?.handled,
    ).toBe(true)
    expect(picker.isFollowUpInputOpen()).toBe(false)

    // Empty state [Enter] New Run Configurator button is clickable
    const emptyPicker = new ResumePickerPane([], theme, {
      onResume: () => {},
      onInspect: () => {},
      onStartNewRun: () => {
        startedNew += 1
      },
    })
    const emptyLines = emptyPicker.render(90)
    const btnRow = emptyLines.findIndex((line) =>
      stripTerminalSequences(line).includes('New Run Configurator'),
    )
    const btnCol = stripTerminalSequences(emptyLines[btnRow] ?? '').indexOf('New Run Configurator')
    expect(
      emptyPicker.handleMouse({ ...baseMouse, type: 'click', x: btnCol + 2, y: btnRow })?.handled,
    ).toBe(true)
    expect(startedNew).toBe(1)
  })

  it('opens inline FOLLOW UP → a0 prompt via [f] on completed/failed runs across 60/90/140 cols and NO_COLOR and dispatches onFollowUp', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const followUps: Array<{ id: string; prompt: string }> = []
      const modeChanges: boolean[] = []

      const picker = new ResumePickerPane(SAMPLE_RUNS, theme, {
        onResume: () => {},
        onInspect: () => {},
        onStartNewRun: () => {},
        onFollowUp: (run, prompt) => followUps.push({ id: run.id, prompt }),
        onFollowUpModeChanged: (open) => modeChanges.push(open),
      })
      picker.focused = true

      // On paused_human run (index 0), 'f' does NOT open follow-up prompt
      picker.handleInput('f')
      expect(picker.isFollowUpInputOpen()).toBe(false)

      // Move to completed run (index 1) -> detail shows [f] Follow up, pressing 'f' opens inline input
      picker.handleInput('j')
      expect(picker.getSelectedRun()?.id).toBe('run-20261230-done')
      expect(stripTerminalSequences(picker.render(90).join('\n'))).toContain('Follow up with a0')

      picker.handleInput('f')
      expect(picker.isFollowUpInputOpen()).toBe(true)
      const { r, g, b } = colorToRgb(theme.colors.FILTRATION)
      const filtrationRgb = `${String(r)};${String(g)};${String(b)}`
      for (const width of [60, 90, 140]) {
        const lines = picker.render(width)
        const plain = stripTerminalSequences(lines.join('\n'))
        expect(plain).toContain('FOLLOW UP → a0')
        // Disabled [f] / [Enter/i] actionLine must be hidden while inline input is open
        expect(plain).not.toContain('Follow up with a0')
        expect(plain).not.toContain('Inspect (read-only)')
        const followUpIdx = lines.findIndex((line) =>
          stripTerminalSequences(line).includes('FOLLOW UP → a0'),
        )
        expect(followUpIdx).toBeGreaterThan(0)
        // Lines above the inline FOLLOW UP dock must not contain stale FILTRATION hotkeys
        if (color === 'truecolor') {
          const detailLinesAboveDock = lines.slice(followUpIdx - 4, followUpIdx - 1)
          for (const detailLine of detailLinesAboveDock) {
            expect(detailLine).not.toContain(filtrationRgb)
          }
        }
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      // Esc cancels cleanly
      picker.handleInput('\u001b')
      expect(picker.isFollowUpInputOpen()).toBe(false)

      // Reopen via Kitty 'f', type text including '1', '2', 'q', and press Enter
      picker.handleInput('\u001b[102u')
      expect(picker.isFollowUpInputOpen()).toBe(true)
      for (const ch of 'q1 check failover') {
        picker.handleInput(ch)
      }
      picker.handleInput('\r')
      expect(picker.isFollowUpInputOpen()).toBe(false)
      expect(followUps).toEqual([{ id: 'run-20261230-done', prompt: 'q1 check failover' }])
      expect(modeChanges).toEqual([true, false, true, false])
    }
  })

  it('paints full-width Z5 selection highlight, explicit Z9 ink on unselected rows in Light theme, and fills viewport height via getMinRows', () => {
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'light' })
    const z5 = colorToRgb(theme.colors.Z5)
    const z9 = colorToRgb(theme.colors.Z9)
    const z5Bg = `\u001b[48;2;${String(z5.r)};${String(z5.g)};${String(z5.b)}m`
    const z9Fg = `\u001b[38;2;${String(z9.r)};${String(z9.g)};${String(z9.b)}m`

    const picker = new ResumePickerPane(SAMPLE_RUNS, theme, {
      onResume: () => {},
      onInspect: () => {},
      onStartNewRun: () => {},
      getMinRows: () => 22,
    })
    picker.focused = true

    const lines = picker.render(90)
    expect(lines.length).toBeGreaterThanOrEqual(22)
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(90)
      expect(line).toContain('\u001b[48;2;')
    }

    const selectedRow = lines.find((line) =>
      stripTerminalSequences(line).includes('run-20261230-paused'),
    )
    const unselectedRow = lines.find((line) =>
      stripTerminalSequences(line).includes('run-20261230-done'),
    )
    expect(selectedRow).toBeDefined()
    expect(unselectedRow).toBeDefined()
    expect(selectedRow?.startsWith(`\u001b[38;2;`)).toBe(true)
    expect(selectedRow).toContain(z5Bg)
    expect(unselectedRow).toContain(z9Fg)
  })
})
