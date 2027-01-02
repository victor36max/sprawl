import {
  CURSOR_MARKER,
  renderFakeCursor,
  stripTerminalSequences,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import {
  BottomActionRailComponent,
  PruneConfirmBarComponent,
  ReturnToLauncherConfirmBarComponent,
  SteerDockComponent,
} from './prompts'
import { createExposureTheme } from './theme'
import type { ExposureState, SteerTarget } from './types'

function makeState(overrides: Partial<ExposureState> = {}): ExposureState {
  return {
    runId: '8f3a',
    mode: 'repo',
    status: 'running',
    branchFactor: 3,
    activeSlots: 3,
    maxConcurrent: 6,
    totalNodes: 6,
    maxAgents: 20,
    currentDepth: 1,
    maxDepth: 3,
    elapsedLabel: '12m 04s',
    agents: [
      {
        id: 'a1',
        parentId: null,
        depth: 0,
        hypothesis: 'Root hypothesis',
        harness: 'agy',
        status: 'running',
        ageLabel: '12m',
      },
    ],
    channelMessages: [],
    findings: [],
    deadEnds: [],
    streamEntries: [],
    ...overrides,
  }
}

describe('Docked prompts and Bottom Action Rail', () => {
  it('routes IME-safe focus, Tab target toggle, Enter submit, and Esc cancel in SteerDockComponent', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const submitted: Array<{ target: SteerTarget; message: string }> = []
    let cancelled = 0

    const dock = new SteerDockComponent(theme, {
      onSubmit: (target, message) => submitted.push({ target, message }),
      onCancel: () => {
        cancelled += 1
      },
    })

    expect(dock.render(80)).toEqual([])
    dock.openFor('a1.2', 'global')
    dock.focused = true
    expect(dock.focused).toBe(true)

    const linesGlobal = dock.render(90)
    expect(linesGlobal).toHaveLength(3)
    expect(linesGlobal.join('\n')).toContain(CURSOR_MARKER)
    expect(stripTerminalSequences(linesGlobal[0] ?? '')).toContain('STEER → #global')

    // Tab toggles target to selected agent
    dock.handleInput('\t')
    expect(dock.getTarget()).toEqual({ scope: 'agent', agentId: 'a1.2' })
    expect(stripTerminalSequences(dock.render(90)[0] ?? '')).toContain('STEER → a1.2')

    // Type message and submit
    for (const ch of 'focus on cache locality') {
      dock.handleInput(ch)
    }
    dock.handleInput('\r')
    expect(submitted).toEqual([
      { target: { scope: 'agent', agentId: 'a1.2' }, message: 'focus on cache locality' },
    ])
    expect(dock.isOpen()).toBe(false)

    // Reopen and cancel via Escape
    dock.openFor('a1.2', 'global')
    dock.handleInput('\u001b')
    expect(cancelled).toBe(1)
    expect(dock.isOpen()).toBe(false)
  })

  it('caches SteerDockComponent lines by (state, width) and invalidates on every state mutation', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const dock = new SteerDockComponent(theme, {
      onSubmit: () => {},
      onCancel: () => {},
    })

    // Closed dock returns cached empty array reference
    const closedA = dock.render(90)
    expect(closedA).toEqual([])
    expect(dock.render(90)).toBe(closedA)

    // Open dock caches rendered lines for identical (state, width)
    dock.openFor('a1.2', 'global')
    const first = dock.render(90)
    expect(dock.render(90)).toBe(first)

    // Width change invalidates cache
    const resized = dock.render(70)
    expect(resized).not.toBe(first)
    expect(dock.render(70)).toBe(resized)

    // set focused invalidates cache
    dock.focused = true
    const focused = dock.render(70)
    expect(focused).not.toBe(resized)
    expect(dock.render(70)).toBe(focused)

    // toggleTarget invalidates cache
    dock.toggleTarget()
    const toggled = dock.render(70)
    expect(toggled).not.toBe(focused)
    expect(stripTerminalSequences(toggled[0] ?? '')).toContain('STEER → a1.2')

    // handleInput invalidates cache
    dock.handleInput('x')
    const typed = dock.render(70)
    expect(typed).not.toBe(toggled)
    expect(stripTerminalSequences(typed[1] ?? '')).toContain('x')

    // Explicit invalidate() clears cache
    dock.invalidate()
    const afterInvalidate = dock.render(70)
    expect(afterInvalidate).not.toBe(typed)

    // openFor resets and invalidates cache
    dock.openFor('a2', 'agent')
    const reopened = dock.render(70)
    expect(reopened).not.toBe(afterInvalidate)
    expect(stripTerminalSequences(reopened[0] ?? '')).toContain('STEER → a2')

    // close invalidates and returns empty
    dock.close()
    expect(dock.render(70)).toEqual([])
  })

  it('preserves CURSOR_MARKER and fake-cursor APC markers in NO_COLOR mode in SteerDockComponent', () => {
    const theme = createExposureTheme({ color: 'none' })
    const dock = new SteerDockComponent(theme, {
      onSubmit: () => {},
      onCancel: () => {},
    })

    dock.openFor('a1.2', 'global')
    dock.focused = true

    const lines = dock.render(80)
    expect(lines).toHaveLength(3)
    const inputRow = lines[1] ?? ''
    expect(inputRow).toContain(CURSOR_MARKER)
    expect(inputRow).toContain(renderFakeCursor('E'))
    expect(inputRow).not.toContain('\u001b[')
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(80)
    }
  })

  it('enforces visibleWidth(line) <= width for tiny widths across all prompt components', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const state = makeState()
    const dock = new SteerDockComponent(theme, { onSubmit: () => {}, onCancel: () => {} })
    dock.openFor('a1', 'agent')
    dock.focused = true

    const pruneBar = new PruneConfirmBarComponent(theme, {
      onConfirm: () => {},
      onCancel: () => {},
    })
    pruneBar.openFor('a1', 3)

    const rail = new BottomActionRailComponent(state, state.agents[0], theme)

    for (const width of [1, 2, 4, 8, 20]) {
      for (const component of [dock, pruneBar, rail]) {
        for (const line of component.render(width)) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
      }
    }
  })

  it('confirms or cancels inline 1-row PruneConfirmBarComponent with instant 1-key confirm and optional inline reason input', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const pruned: Array<{ id: string; count: number; reason?: string }> = []
      let cancelled = 0

      const bar = new PruneConfirmBarComponent(theme, {
        onConfirm: (id, count, reason) =>
          pruned.push({ id, count, ...(reason !== undefined ? { reason } : {}) }),
        onCancel: () => {
          cancelled += 1
        },
      })

      expect(bar.render(80)).toEqual([])
      bar.openFor('a1', 3)
      bar.focused = true
      expect(bar.focused).toBe(true)

      const rendered = bar.render(90)
      expect(bar.render(90)).toBe(rendered)
      expect(rendered).toHaveLength(1)
      expect(stripTerminalSequences(rendered[0] ?? '')).toContain('Prune a1 & 3 children?')
      expect(rendered[0] ?? '').toContain(CURSOR_MARKER)
      expect(visibleWidth(rendered[0] ?? '')).toBeLessThanOrEqual(90)

      // 1-key cancel on empty reason via 'n'
      bar.handleInput('n')
      expect(cancelled).toBe(1)
      expect(bar.isOpen()).toBe(false)

      // 1-key instant confirm on empty reason via 'y'
      bar.openFor('a1.2', 0)
      expect(stripTerminalSequences(bar.render(90)[0] ?? '')).toContain('Prune a1.2?')
      bar.handleInput('y')
      expect(pruned).toEqual([{ id: 'a1.2', count: 0 }])

      // 1-key instant confirm on empty reason via Enter
      bar.openFor('a1.3', 1)
      bar.handleInput('\r')
      expect(pruned).toEqual([
        { id: 'a1.2', count: 0 },
        { id: 'a1.3', count: 1 },
      ])

      // Typing an inline reason (including 'n' and 'y' inside the text!) submits reason on Enter
      bar.openFor('a2', 2)
      bar.focused = true
      // Even at 60 cols with descendants, the inline reason Input (with CURSOR_MARKER) stays visible!
      const narrowEmptyLine = bar.render(60)[0] ?? ''
      expect(visibleWidth(narrowEmptyLine)).toBeLessThanOrEqual(60)
      expect(narrowEmptyLine).toContain(CURSOR_MARKER)
      const narrowEmptyPlain = stripTerminalSequences(narrowEmptyLine)
      expect(narrowEmptyPlain).toContain(
        color === 'none' ? 'Prune a2 +2c?' : 'Prune a2 & 2 children?',
      )
      expect(narrowEmptyPlain).toContain('│')
      expect(narrowEmptyPlain).toContain('▸')
      expect(narrowEmptyPlain).toContain('[Esc]')

      // Long branch ID + double-digit descendants compacts to +12c so input remains visible at 60 cols in both color modes
      bar.openFor('a1.2.3', 12)
      bar.focused = true
      const veryNarrowLine = bar.render(60)[0] ?? ''
      expect(visibleWidth(veryNarrowLine)).toBeLessThanOrEqual(60)
      expect(veryNarrowLine).toContain(CURSOR_MARKER)
      const veryNarrowPlain = stripTerminalSequences(veryNarrowLine)
      expect(veryNarrowPlain).toContain('Prune a1.2.3 +12c?')
      expect(veryNarrowPlain).toContain('│')
      expect(veryNarrowPlain).toContain('▸')
      expect(veryNarrowPlain).toContain('[Esc]')

      bar.openFor('a2', 2)
      bar.focused = true
      for (const ch of 'conflicts with v2 API — no retry yet') {
        bar.handleInput(ch)
      }
      expect(bar.getReason()).toBe('conflicts with v2 API — no retry yet')
      for (const width of [60, 90, 140]) {
        const lines = bar.render(width)
        expect(lines).toHaveLength(1)
        const line = lines[0] ?? ''
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        expect(line).toContain(CURSOR_MARKER)
        expect(stripTerminalSequences(line)).toContain('│')
      }
      bar.handleInput('\r')
      expect(pruned.at(-1)).toEqual({
        id: 'a2',
        count: 2,
        reason: 'conflicts with v2 API — no retry yet',
      })
      expect(bar.isOpen()).toBe(false)

      // Clicking inside the input region focuses & moves cursor; Escape cancels while typing
      bar.openFor('a3', 0)
      bar.focused = true
      const plainWithInput = stripTerminalSequences(bar.render(120)[0] ?? '')
      const sepCol = plainWithInput.indexOf('│')
      expect(sepCol).toBeGreaterThan(0)
      const clickRes = bar.handleMouse(makePromptMouse(sepCol + 4, 0))
      expect(clickRes).toEqual({ handled: true, focus: true, render: true })
      bar.handleInput('x')
      bar.handleInput('\u001b')
      expect(bar.isOpen()).toBe(false)
      expect(cancelled).toBe(2)
    }
  })

  it('dims inapplicable action verbs in BottomActionRailComponent and stays within width', () => {
    const theme = createExposureTheme({ color: 'none' })
    const cappedState = makeState({ totalNodes: 20, maxAgents: 20 })
    const rail = new BottomActionRailComponent(cappedState, cappedState.agents[0], theme)

    for (const width of [140, 90, 60]) {
      const lines = rail.render(width)
      expect(lines).toHaveLength(1)
      expect(visibleWidth(lines[0] ?? '')).toBeLessThanOrEqual(width)
      const text = lines[0] ?? ''
      // Enabled verbs use [key] in NO_COLOR; disabled verbs use (key)
      expect(text).toContain('[s] Steer')
      expect(text).toContain('[p] Prune')
      expect(text).toContain(width < 80 ? '(x) Exp' : '(x) Expand')
      expect(text).toContain(width < 80 ? '[c] Cfg' : '[c] Config')
      expect(text).not.toContain('Gate')
      expect(text).not.toContain('Best')
    }
  })

  it('renders a clean read-only BottomActionRail without disabled mutation verbs and protects live verbs from long run IDs', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const readOnlyRail = new BottomActionRailComponent(
        makeState({ readOnly: true }),
        makeState().agents[0],
        theme,
      )
      for (const width of [60, 90, 140]) {
        const line = readOnlyRail.render(width)[0] ?? ''
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        const plain = stripTerminalSequences(line)
        expect(plain).toContain('READ-ONLY')
        expect(plain).toContain('q/Esc Back')
        expect(plain).not.toContain('Steer')
        expect(plain).not.toContain('Prune')
      }

      const longIdState = makeState({ runId: 'run-20261230-very-long-identifier-99999' })
      const liveRail = new BottomActionRailComponent(longIdState, longIdState.agents[0], theme)
      for (const width of [60, 80, 90, 110, 140]) {
        const line = liveRail.render(width)[0] ?? ''
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        const plain = stripTerminalSequences(line)
        expect(plain).toContain('Steer')
        expect(plain).toContain('Prune')
        expect(plain).toContain(width < 80 ? 'Exp' : 'Expand')
        expect(plain).toContain(width < 80 ? 'Cfg' : 'Config')
        expect(plain).toContain('q Pause')
        expect(plain).not.toContain('Gate')
        if (color === 'none') {
          expect(plain).toContain('[s] Steer')
          expect(plain).toContain('[p] Prune')
          expect(plain).toContain(width < 80 ? '[x] Exp' : '[x] Expand')
          expect(plain).toContain(width < 80 ? '[c] Cfg' : '[c] Config')
        }
      }
    }
  })

  it('supports FOLLOW UP → a0 mode in SteerDockComponent and highlights [f] Follow up a0 in post-completion BottomActionRail across 60/90/140 cols and NO_COLOR', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const followUps: string[] = []
      let cancels = 0

      const dock = new SteerDockComponent(theme, {
        onSubmit: () => {},
        onFollowUpSubmit: (message) => followUps.push(message),
        onCancel: () => {
          cancels += 1
        },
      })

      dock.openFollowUp()
      dock.focused = true
      expect(dock.isOpen()).toBe(true)
      expect(dock.getMode()).toBe('follow-up')

      for (const width of [60, 90, 140]) {
        const lines = dock.render(width)
        expect(lines).toHaveLength(3)
        const plain = stripTerminalSequences(lines.join('\n'))
        expect(plain).toContain('FOLLOW UP → a0')
        expect(lines[1] ?? '').toContain(CURSOR_MARKER)
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
      }

      // Tab does not change target away from a0 in follow-up mode
      dock.handleInput('\t')
      expect(stripTerminalSequences(dock.render(90)[0] ?? '')).toContain('FOLLOW UP → a0')

      for (const ch of 'compare latency with memory') {
        dock.handleInput(ch)
      }
      dock.handleInput('\r')
      expect(followUps).toEqual(['compare latency with memory'])
      expect(dock.isOpen()).toBe(false)

      dock.openFollowUp()
      dock.handleInput('\u001b')
      expect(cancels).toBe(1)
      expect(dock.isOpen()).toBe(false)

      const completedState = makeState({ status: 'completed' })
      const postRail = new BottomActionRailComponent(
        completedState,
        completedState.agents[0],
        theme,
      )
      const filtrationF = theme.hotkey('f', true)
      for (const width of [60, 90, 140]) {
        const line = postRail.render(width)[0] ?? ''
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        const plain = stripTerminalSequences(line)
        expect(plain).toContain('Follow up a0')
        expect(plain).toContain('q Quit')
        if (color === 'none') {
          expect(plain).toContain('[f] Follow up a0')
          expect(line).not.toContain('\u001b[')
        } else {
          expect(line).toContain(filtrationF)
        }
      }

      // Live/fallthrough branch also advertises 0-5 / 1-5 when hasResultTab(state) is true
      const runningWithCompletion = makeState({
        status: 'running',
        completion: {
          outcome: 'completed',
          winnerSummary: 'Previous accepted result',
          resumeCommand: 'sprawl resume 8f3a',
        },
      })
      const liveResultRail = new BottomActionRailComponent(
        runningWithCompletion,
        runningWithCompletion.agents[0],
        theme,
      )
      expect(stripTerminalSequences(liveResultRail.render(60)[0] ?? '')).toContain('0-5')
      expect(stripTerminalSequences(liveResultRail.render(90)[0] ?? '')).toContain('1-5')
      expect(stripTerminalSequences(liveResultRail.render(140)[0] ?? '')).toContain('1-5')
    }
  })

  it('confirms or cancels inline 1-row ReturnToLauncherConfirmBarComponent across 60/90/140 cols, tiny widths, and NO_COLOR', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      let confirms = 0
      let cancels = 0
      const bar = new ReturnToLauncherConfirmBarComponent(theme, {
        onConfirm: () => {
          confirms += 1
        },
        onCancel: () => {
          cancels += 1
        },
      })

      const closed = bar.render(90)
      expect(closed).toEqual([])
      expect(bar.render(90)).toBe(closed)

      bar.openConfirm()
      expect(bar.isOpen()).toBe(true)
      const cached90 = bar.render(90)
      expect(bar.render(90)).toBe(cached90)

      for (const width of [60, 90, 140]) {
        const lines = bar.render(width)
        expect(lines).toHaveLength(1)
        const line = lines[0] ?? ''
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        const plain = stripTerminalSequences(line)
        expect(plain).toContain('return to Launcher?')
        expect(plain).toContain('Yes')
        expect(plain).toContain('[n/Esc] Cancel')
        if (color === 'none') {
          expect(line).not.toContain('\u001b[')
          expect(plain).toContain('[y] Yes')
        }
      }

      for (const width of [1, 2, 4, 12, 24]) {
        for (const line of bar.render(width)) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
      }

      // Esc and 'n' cancel without confirming
      bar.handleInput('\u001b')
      expect(bar.isOpen()).toBe(false)
      expect(cancels).toBe(1)
      expect(confirms).toBe(0)

      bar.openConfirm()
      bar.handleInput('n')
      expect(bar.isOpen()).toBe(false)
      expect(cancels).toBe(2)

      // 'y' and Enter confirm
      bar.openConfirm()
      bar.handleInput('y')
      expect(bar.isOpen()).toBe(false)
      expect(confirms).toBe(1)

      bar.openConfirm()
      bar.handleInput('\r')
      expect(bar.isOpen()).toBe(false)
      expect(confirms).toBe(2)
    }
  })

  it('renders [n] Launcher action in BottomActionRailComponent for both post-completion and live runs across 60/80/90/110/140 cols and NO_COLOR', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const filtrationN = theme.hotkey('n', true)

      // Post-completion (completed & failed)
      for (const status of ['completed', 'failed'] as const) {
        const postState = makeState({ status, canReturnToLauncher: true })
        const postRail = new BottomActionRailComponent(postState, postState.agents[0], theme)
        for (const width of [60, 90, 140]) {
          const line = postRail.render(width)[0] ?? ''
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          const plain = stripTerminalSequences(line)
          expect(plain).toContain('Follow up')
          expect(plain).toContain('Launcher')
          expect(plain).toContain('q Quit')
          if (color === 'none') {
            expect(plain).toContain('[n] Launcher')
            expect(line).not.toContain('\u001b[')
          } else {
            expect(line).toContain(filtrationN)
          }
        }
      }

      // Live active run
      const liveState = makeState({
        status: 'running',
        runId: 'run-20261231-launcher-return-test',
        canReturnToLauncher: true,
      })
      const liveRail = new BottomActionRailComponent(liveState, liveState.agents[0], theme)
      for (const width of [60, 80, 90, 110, 140]) {
        const line = liveRail.render(width)[0] ?? ''
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        const plain = stripTerminalSequences(line)
        expect(plain).toContain('Steer')
        expect(plain).toContain('Prune')
        expect(plain).toContain(width < 80 ? 'Exp' : 'Expand')
        expect(plain).toContain(width < 80 ? 'Cfg' : 'Config')
        expect(plain).toContain('q Pause')
        expect(plain).not.toContain('Gate')
        if (width >= 90 || color === 'truecolor') {
          expect(plain).toContain('Launcher')
        } else {
          expect(plain).toContain('[n]')
        }
        if (color === 'none') {
          expect(line).not.toContain('\u001b[')
        } else {
          expect(line).toContain(filtrationN)
        }
      }

      // Read-only inspect suppresses [n] Launcher even if canReturnToLauncher is set
      const roState = makeState({ readOnly: true, canReturnToLauncher: true })
      const roRail = new BottomActionRailComponent(roState, roState.agents[0], theme)
      expect(stripTerminalSequences(roRail.render(90)[0] ?? '')).not.toContain('[n]')
    }
  })

  it('handles left-click hit-maps on BottomActionRailComponent across 60/90/140 cols, respects disabled controls, and ignores press/drag/release', () => {
    for (const width of [60, 90, 140]) {
      const fired: string[] = []
      const liveState = makeState({ status: 'running', canReturnToLauncher: true })
      const rail = new BottomActionRailComponent(
        liveState,
        liveState.agents[0],
        createExposureTheme({ color: 'truecolor' }),
        (action) => fired.push(action),
      )
      const plain = stripTerminalSequences(rail.render(width)[0] ?? '')

      // press/drag/release never handled or captured
      const steerCol = plain.indexOf('Steer')
      expect(rail.handleMouse(makePromptMouse(steerCol, 0, 'press'))).toBeUndefined()
      expect(rail.handleMouse(makePromptMouse(steerCol, 0, 'drag'))).toBeUndefined()
      expect(rail.handleMouse(makePromptMouse(steerCol, 0, 'release'))).toBeUndefined()

      // Enabled actions fire cleanly
      for (const [needle, expected] of [
        ['Steer', 'steer'],
        ['Prune', 'prune'],
        [width < 80 ? 'Exp' : 'Expand', 'expand'],
        [width < 80 ? 'Cfg' : 'Config', 'config'],
        [plain.includes('Launcher') ? 'Launcher' : 'New', 'launcher'],
        ['Pause', 'quit'],
      ] as const) {
        const col = plain.indexOf(needle)
        expect(col).toBeGreaterThanOrEqual(0)
        const res = rail.handleMouse(makePromptMouse(col))
        expect(res?.handled).toBe(true)
        expect(res?.capture).toBeUndefined()
        expect(fired.at(-1)).toBe(expected)
      }

      // Tab hint is clickable
      const tabCol = plain.indexOf(width < 80 ? '0-4' : '1-4')
      expect(tabCol).toBeGreaterThanOrEqual(0)
      expect(rail.handleMouse(makePromptMouse(tabCol))?.handled).toBe(true)
      expect(fired.at(-1)).toBe('cycle-tab')

      // Disabled Prune (on completed/pruned agent) and Expand (at cap) are clean no-ops
      const cappedState = makeState({
        status: 'running',
        totalNodes: 20,
        maxAgents: 20,
        agents: [
          {
            id: 'a0',
            parentId: null,
            depth: 0,
            hypothesis: 'Lead',
            harness: 'claude',
            status: 'completed',
            ageLabel: '1m',
          },
        ],
      })
      rail.setState(cappedState, cappedState.agents[0])
      const cappedPlain = stripTerminalSequences(rail.render(width)[0] ?? '')
      const beforeCount = fired.length
      expect(rail.handleMouse(makePromptMouse(cappedPlain.indexOf('Prune')))).toBeUndefined()
      expect(
        rail.handleMouse(makePromptMouse(cappedPlain.indexOf(width < 80 ? 'Exp' : 'Expand'))),
      ).toBeUndefined()
      expect(fired.length).toBe(beforeCount)
    }

    // Completed follow-up rail & read-only rail clicks
    const followFired: string[] = []
    const completedState = makeState({ status: 'completed', canReturnToLauncher: true })
    const followRail = new BottomActionRailComponent(
      completedState,
      completedState.agents[0],
      createExposureTheme({ color: 'none' }),
      (action) => followFired.push(action),
    )
    const followPlain = stripTerminalSequences(followRail.render(90)[0] ?? '')
    expect(followRail.handleMouse(makePromptMouse(followPlain.indexOf('Follow up')))?.handled).toBe(
      true,
    )
    expect(followRail.handleMouse(makePromptMouse(followPlain.indexOf('Launcher')))?.handled).toBe(
      true,
    )
    expect(followRail.handleMouse(makePromptMouse(followPlain.indexOf('Quit')))?.handled).toBe(true)
    expect(followFired).toEqual(['follow-up', 'launcher', 'quit'])
  })

  it('handles mouse clicks on PruneConfirmBarComponent, ReturnToLauncherConfirmBarComponent, and SteerDockComponent', () => {
    const theme = createExposureTheme({ color: 'truecolor' })

    // PruneConfirmBarComponent
    const pruneEvents: string[] = []
    const pruneBar = new PruneConfirmBarComponent(theme, {
      onConfirm: (id, desc) => pruneEvents.push(`confirm:${id}:${String(desc)}`),
      onCancel: () => pruneEvents.push('cancel'),
    })
    pruneBar.openFor('a1', 2)
    const prunePlain = stripTerminalSequences(pruneBar.render(90)[0] ?? '')
    // Clicking non-button text on the bar itself consumes click without cancelling
    expect(pruneBar.handleMouse(makePromptMouse(2, 0))).toEqual({ handled: true, render: false })
    expect(pruneBar.isOpen()).toBe(true)
    // Clicking [n/Esc] Cancel cancels
    expect(
      pruneBar.handleMouse(makePromptMouse(prunePlain.indexOf('[n/Esc] Cancel') + 2, 0))?.handled,
    ).toBe(true)
    expect(pruneBar.isOpen()).toBe(false)
    // Clicking y Yes confirms
    pruneBar.openFor('a1', 2)
    const prunePlain2 = stripTerminalSequences(pruneBar.render(90)[0] ?? '')
    expect(pruneBar.handleMouse(makePromptMouse(prunePlain2.indexOf('Yes'), 0))?.handled).toBe(true)
    expect(pruneEvents).toEqual(['cancel', 'confirm:a1:2'])

    // ReturnToLauncherConfirmBarComponent across 60/90/140 cols
    const returnEvents: string[] = []
    const returnBar = new ReturnToLauncherConfirmBarComponent(theme, {
      onConfirm: () => returnEvents.push('confirm'),
      onCancel: () => returnEvents.push('cancel'),
    })
    for (const width of [60, 90, 140]) {
      returnBar.openConfirm()
      const retPlain = stripTerminalSequences(returnBar.render(width)[0] ?? '')
      const yesCol = retPlain.includes('Yes') ? retPlain.indexOf('Yes') : retPlain.indexOf('y ')
      expect(returnBar.handleMouse(makePromptMouse(yesCol, 0))?.handled).toBe(true)
      returnBar.openConfirm()
      const cancelCol = retPlain.indexOf('[n/Esc]')
      expect(returnBar.handleMouse(makePromptMouse(cancelCol + 1, 0))?.handled).toBe(true)
    }
    expect(returnEvents).toEqual(['confirm', 'cancel', 'confirm', 'cancel', 'confirm', 'cancel'])

    // SteerDockComponent: target toggle, input focus, submit, and cancel
    const steerEvents: string[] = []
    const dock = new SteerDockComponent(theme, {
      onSubmit: (target, message) =>
        steerEvents.push(
          `submit:${target.scope}:${target.scope === 'agent' ? target.agentId : ''}:${message}`,
        ),
      onCancel: () => steerEvents.push('cancel'),
    })
    dock.openFor('a1.2', 'global')
    const topPlain = stripTerminalSequences(dock.render(90)[0] ?? '')
    // Click #global target label toggles to a1.2
    expect(dock.handleMouse(makePromptMouse(topPlain.indexOf('#global') + 1, 0))?.handled).toBe(
      true,
    )
    expect(dock.getTarget()).toEqual({ scope: 'agent', agentId: 'a1.2' })
    // Click [Tab] Target toggles back to #global
    const topPlain2 = stripTerminalSequences(dock.render(90)[0] ?? '')
    expect(
      dock.handleMouse(makePromptMouse(topPlain2.indexOf('[Tab] Target') + 2, 0))?.handled,
    ).toBe(true)
    expect(dock.getTarget()).toEqual({ scope: 'global' })
    // Click inside input row (y=1) requests focus without capture
    const inputRes = dock.handleMouse(makePromptMouse(10, 1))
    expect(inputRes?.handled).toBe(true)
    expect(inputRes?.focus).toBe(true)
    expect(inputRes?.capture).toBeUndefined()
    // Type guidance and click [Enter] Post to submit
    for (const ch of 'focus cache') {
      dock.handleInput(ch)
    }
    const topPlain3 = stripTerminalSequences(dock.render(90)[0] ?? '')
    expect(
      dock.handleMouse(makePromptMouse(topPlain3.indexOf('[Enter] Post') + 2, 0))?.handled,
    ).toBe(true)
    // Reopen and click [Esc] Close to cancel
    dock.openFor('a1.2', 'global')
    const topPlain4 = stripTerminalSequences(dock.render(90)[0] ?? '')
    expect(
      dock.handleMouse(makePromptMouse(topPlain4.indexOf('[Esc] Close') + 2, 0))?.handled,
    ).toBe(true)
    expect(dock.isOpen()).toBe(false)
    expect(steerEvents).toEqual(['submit:global::focus cache', 'cancel'])
  })

  it('uses i Type (focus-composer) in tightNarrow Nav-mode rail fallback instead of s Steer', () => {
    const theme = createExposureTheme({ color: 'none' })
    const state = makeState({ canReturnToLauncher: true })
    const clicked: string[] = []
    const navRail = new BottomActionRailComponent(
      state,
      state.agents[0],
      theme,
      (action) => clicked.push(action),
      'nav',
    )

    // Width 50 forces tightNarrow fallback when showLauncher === true
    const tightLine = navRail.render(50)[0] ?? ''
    expect(visibleWidth(tightLine)).toBeLessThanOrEqual(50)
    const plain = stripTerminalSequences(tightLine)
    expect(plain).toContain('[i]Type')
    expect(plain).not.toContain('Steer')

    const typeCol = plain.indexOf('[i]Type')
    expect(navRail.getActionAtColumn(typeCol + 1)).toBe('focus-composer')
    expect(navRail.handleMouse(makePromptMouse(typeCol + 1, 0))?.handled).toBe(true)
    expect(clicked).toEqual(['focus-composer'])
  })

  it('renders clickable Diff chip on BottomActionRailComponent across nav, composer, follow-up, and read-only modes when canInspectDiff is enabled', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const clicked: string[] = []

    const navState = makeState({ canInspectDiff: true })
    const navRail = new BottomActionRailComponent(
      navState,
      navState.agents[0],
      theme,
      (action) => clicked.push(action),
      'nav',
    )
    const navPlain = stripTerminalSequences(navRail.render(120)[0] ?? '')
    expect(navPlain).toContain('d Diff')
    expect(navRail.handleMouse(makePromptMouse(navPlain.indexOf('d Diff') + 1, 0))?.handled).toBe(
      true,
    )

    const composerRail = new BottomActionRailComponent(
      navState,
      navState.agents[0],
      theme,
      (action) => clicked.push(action),
      'composer',
    )
    const composerPlain = stripTerminalSequences(composerRail.render(120)[0] ?? '')
    expect(composerPlain).toContain('Diff')
    expect(
      composerRail.handleMouse(makePromptMouse(composerPlain.indexOf('Diff') + 1, 0))?.handled,
    ).toBe(true)

    const roRail = new BottomActionRailComponent(
      makeState({ readOnly: true, canInspectDiff: true }),
      navState.agents[0],
      theme,
      (action) => clicked.push(action),
      'nav',
    )
    const roPlain = stripTerminalSequences(roRail.render(100)[0] ?? '')
    expect(roPlain).toContain('d Diff')
    expect(roRail.handleMouse(makePromptMouse(roPlain.indexOf('d Diff') + 1, 0))?.handled).toBe(
      true,
    )

    // Shared workspace mode hides Diff chip on the bottom rail
    const sharedRail = new BottomActionRailComponent(
      makeState({
        canInspectDiff: true,
        settings: { workspaceMode: 'shared', sandbox: false, activePoolNames: ['agy'] },
      }),
      navState.agents[0],
      theme,
      (action) => clicked.push(action),
      'nav',
    )
    expect(stripTerminalSequences(sharedRail.render(120)[0] ?? '')).not.toContain('Diff')

    expect(clicked).toEqual(['diff', 'diff', 'diff'])
  })

  it('includes clickable d Diff chip in narrow 60-col active-run Nav bottom rail when width permits', () => {
    for (const color of ['truecolor', 'none'] as const) {
      for (const canReturnToLauncher of [false, true]) {
        const theme = createExposureTheme({ color })
        const clicked: string[] = []
        const state = makeState({
          status: 'running',
          canInspectDiff: true,
          canReturnToLauncher,
        })
        const navRail = new BottomActionRailComponent(
          state,
          state.agents[0],
          theme,
          (action) => clicked.push(action),
          'nav',
        )
        const line = navRail.render(60)[0] ?? ''
        expect(visibleWidth(line)).toBeLessThanOrEqual(60)
        const plain = stripTerminalSequences(line)
        expect(plain).toContain('d Diff')
        expect(plain).toContain('Type')
        expect(plain).toContain('Prune')
        expect(plain).toContain('Pause')
        const diffCol = plain.indexOf('d Diff')
        expect(navRail.getActionAtColumn(diffCol + 1)).toBe('diff')
        expect(navRail.handleMouse(makePromptMouse(diffCol + 1, 0))?.handled).toBe(true)
        expect(clicked).toEqual(['diff'])
      }
    }
  })
})

function makePromptMouse(x: number, y = 0, type: 'click' | 'press' | 'drag' | 'release' = 'click') {
  return {
    type,
    button: 'left' as const,
    x,
    y,
    screenX: x,
    screenY: y,
    width: 90,
    height: 3,
    shift: false,
    alt: false,
    ctrl: false,
  }
}
