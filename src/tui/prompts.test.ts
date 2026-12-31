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
    verifyMode: 'open-ended',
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

  it('confirms or cancels inline 1-row PruneConfirmBarComponent', () => {
    const theme = createExposureTheme({ color: 'none' })
    const pruned: Array<{ id: string; count: number }> = []
    let cancelled = 0

    const bar = new PruneConfirmBarComponent(theme, {
      onConfirm: (id, count) => pruned.push({ id, count }),
      onCancel: () => {
        cancelled += 1
      },
    })

    expect(bar.render(80)).toEqual([])
    bar.openFor('a1', 3)
    const rendered = bar.render(90)
    expect(bar.render(90)).toBe(rendered)
    expect(rendered).toHaveLength(1)
    expect(rendered[0]).toContain('Prune a1 & 3 children?')
    expect(visibleWidth(rendered[0] ?? '')).toBeLessThanOrEqual(90)

    bar.handleInput('n')
    expect(cancelled).toBe(1)
    expect(bar.isOpen()).toBe(false)

    bar.openFor('a1.2', 0)
    expect(bar.render(90)[0]).toContain('Prune a1.2?')
    bar.handleInput('y')
    expect(pruned).toEqual([{ id: 'a1.2', count: 0 }])
  })

  it('dims inapplicable action verbs in BottomActionRailComponent and stays within width', () => {
    const theme = createExposureTheme({ color: 'none' })
    const cappedState = makeState({ totalNodes: 20, maxAgents: 20, pendingGate: null })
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
      expect(text).toContain('(a) Gate')
    }
  })

  it('highlights a Best in FILTRATION when numeric accept-best is active and dims it before a leading candidate exists', () => {
    const noColorTheme = createExposureTheme({ color: 'none' })
    const colorTheme = createExposureTheme({ color: 'truecolor' })

    const numericWithoutLeader = makeState({
      verifyMode: 'numeric',
      pendingGate: null,
      agents: [
        {
          id: 'a1',
          parentId: null,
          depth: 0,
          hypothesis: 'Candidate A',
          harness: 'agy',
          status: 'running',
          ageLabel: '2m',
        },
      ],
    })
    const dimmedRail = new BottomActionRailComponent(
      numericWithoutLeader,
      numericWithoutLeader.agents[0],
      noColorTheme,
    )
    for (const width of [140, 90, 60]) {
      const line = dimmedRail.render(width)[0] ?? ''
      expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      expect(line).toContain('(a) Best')
    }

    const numericWithLeader = makeState({
      verifyMode: 'numeric',
      pendingGate: null,
      agents: [
        {
          id: 'a1',
          parentId: null,
          depth: 0,
          hypothesis: 'Candidate A',
          harness: 'agy',
          status: 'running',
          isLeading: true,
          deltaLabel: '+25%',
          ageLabel: '5m',
        },
      ],
    })
    const activeNoColorRail = new BottomActionRailComponent(
      numericWithLeader,
      numericWithLeader.agents[0],
      noColorTheme,
    )
    const activeColorRail = new BottomActionRailComponent(
      numericWithLeader,
      numericWithLeader.agents[0],
      colorTheme,
    )
    const filtrationHotkey = colorTheme.hotkey('a', true)
    for (const width of [140, 90, 60]) {
      const noColorLine = activeNoColorRail.render(width)[0] ?? ''
      expect(visibleWidth(noColorLine)).toBeLessThanOrEqual(width)
      expect(noColorLine).toContain('[a] Best')

      const colorLine = activeColorRail.render(width)[0] ?? ''
      expect(visibleWidth(colorLine)).toBeLessThanOrEqual(width)
      expect(colorLine).toContain(filtrationHotkey)
      expect(stripTerminalSequences(colorLine)).toContain('a Best')
    }

    // When a Human Gate is open, 'a' renders highlighted 'Gate' even in numeric mode
    const numericWithGate = makeState({
      verifyMode: 'numeric',
      agents: numericWithLeader.agents,
      pendingGate: {
        proposalId: 'p1',
        agentId: 'a1',
        harness: 'agy',
        summary: 'Approved proposal',
        criticVerdict: 'approved',
        criticNotes: 'Clean',
      },
    })
    const gateRail = new BottomActionRailComponent(
      numericWithGate,
      numericWithGate.agents[0],
      noColorTheme,
    )
    expect(gateRail.render(120)[0] ?? '').toContain('[a] Gate')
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
        expect(plain).toContain('Gate')
        expect(plain).toContain(width < 80 ? 'Cfg' : 'Config')
        expect(plain).toContain('q Pause')
        if (color === 'none') {
          expect(plain).toContain('[s] Steer')
          expect(plain).toContain('[p] Prune')
          expect(plain).toContain(width < 80 ? '[x] Exp' : '[x] Expand')
          expect(plain).toContain('(a) Gate')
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
        expect(plain).toContain('Gate')
        expect(plain).toContain(width < 80 ? 'Cfg' : 'Config')
        expect(plain).toContain('q Pause')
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
})
