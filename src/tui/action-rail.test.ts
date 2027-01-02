import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { BottomActionRailComponent, type BottomRailAction } from './action-rail'
import { createExposureTheme } from './theme'
import type { AgentNodeView, ExposureState } from './types'

function makeMouse(x: number, y = 0) {
  return {
    type: 'click' as const,
    button: 'left' as const,
    x,
    y,
    screenX: x,
    screenY: y,
    width: 140,
    height: 1,
    shift: false,
    alt: false,
    ctrl: false,
  }
}

function makeState(overrides: Partial<ExposureState> = {}): ExposureState {
  const agents: AgentNodeView[] = [
    {
      id: 'a0',
      parentId: null,
      depth: 0,
      hypothesis: 'Lead',
      harness: 'pi',
      status: 'sleeping',
      ageLabel: '5m',
    },
    {
      id: 'a2',
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Candidate direction',
      harness: 'codex',
      status: 'running',
      ageLabel: '3m',
    },
    {
      id: 'a3',
      parentId: 'a0',
      depth: 1,
      specialization: 'falsifier',
      hypothesis: 'Falsify a2',
      harness: 'claude',
      status: 'running',
      ageLabel: '1m',
    },
    {
      id: 'a4',
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Pruned approach',
      harness: 'agy',
      status: 'pruned',
      ageLabel: '4m',
    },
  ]
  return {
    runId: 'run-rail',
    mode: 'repo',
    status: 'running',
    branchFactor: 3,
    activeSlots: 2,
    maxConcurrent: 6,
    totalNodes: 4,
    maxAgents: 20,
    currentDepth: 1,
    maxDepth: 3,
    elapsedLabel: '05m 10s',
    agents,
    channelMessages: [],
    findings: [],
    deadEnds: [],
    streamEntries: [],
    ...overrides,
  }
}

describe('BottomActionRailComponent co-pilot controls (v Challenge, f Favor)', () => {
  it('renders enabled v Challenge and f Favor with FILTRATION / mouse parity across 60, 90, and 140 cols plus NO_COLOR', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const filtrationV = theme.hotkey('v', true)
      const filtrationF = theme.hotkey('f', true)
      const state = makeState()
      const a2 = state.agents[1]!

      for (const width of [60, 90, 140]) {
        const fired: BottomRailAction[] = []
        const rail = new BottomActionRailComponent(state, a2, theme, (a) => fired.push(a), 'nav')
        const lines = rail.render(width)
        expect(lines).toHaveLength(1)
        const line = lines[0] ?? ''
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        const plain = stripTerminalSequences(line)

        if (color === 'none') {
          expect(line).not.toContain('\u001b[')
          expect(plain).toContain('[v]')
          expect(plain).toContain('[f]')
        } else {
          expect(line).toContain(filtrationV)
          expect(line).toContain(filtrationF)
        }

        const vCol = plain.indexOf(color === 'none' ? '[v]' : ' v ')
        const fCol = plain.indexOf(color === 'none' ? '[f]' : ' f ')
        expect(vCol).toBeGreaterThanOrEqual(0)
        expect(fCol).toBeGreaterThanOrEqual(0)
        expect(rail.handleMouse(makeMouse(vCol + 1))?.handled).toBe(true)
        expect(rail.handleMouse(makeMouse(fCol + 1))?.handled).toBe(true)
        expect(fired).toEqual(['challenge', 'favor'])
      }
    }
  })

  it('strips FILTRATION and disables mouse clicks on v/f for a0, pruned, failed, and falsifier branches', () => {
    const state = makeState()
    const ineligibleAgents = [
      state.agents[0]!, // a0 Lead
      state.agents[2]!, // a3 falsifier
      state.agents[3]!, // a4 pruned
      { ...state.agents[1]!, id: 'a5', status: 'failed' as const },
    ]

    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const filtrationV = theme.hotkey('v', true)
      const filtrationF = theme.hotkey('f', true)
      const dimV = theme.hotkey('v', false)
      const dimF = theme.hotkey('f', false)

      for (const agent of ineligibleAgents) {
        const fired: BottomRailAction[] = []
        const rail = new BottomActionRailComponent(state, agent, theme, (a) => fired.push(a), 'nav')
        const line = rail.render(140)[0] ?? ''
        const plain = stripTerminalSequences(line)
        expect(visibleWidth(line)).toBeLessThanOrEqual(140)
        expect(line).toContain(dimV)
        expect(line).toContain(dimF)
        if (color === 'truecolor') {
          expect(line).not.toContain(filtrationV)
          expect(line).not.toContain(filtrationF)
        } else {
          expect(plain).toContain('(v)')
          expect(plain).toContain('(f)')
        }
        const chalCol = plain.indexOf('Challenge')
        const favCol = plain.indexOf('Favor')
        expect(rail.handleMouse(makeMouse(chalCol))).toBeUndefined()
        expect(rail.handleMouse(makeMouse(favCol))).toBeUndefined()
        expect(fired).toEqual([])
      }
    }
  })

  it('strips FILTRATION from v when max_agents budget is exhausted while keeping f enabled and renders inline statusNotice cleanly', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const fullBudgetState = makeState({ totalNodes: 20, maxAgents: 20 })
    const a2 = fullBudgetState.agents[1]!
    const fired: BottomRailAction[] = []
    const rail = new BottomActionRailComponent(
      fullBudgetState,
      a2,
      theme,
      (a) => fired.push(a),
      'nav',
    )

    const line = rail.render(140)[0] ?? ''
    expect(line).toContain(theme.hotkey('v', false))
    expect(line).not.toContain(theme.hotkey('v', true))
    expect(line).toContain(theme.hotkey('f', true))

    // Clicking disabled-by-budget v still triggers 'challenge' so ExposureRecordTui can show inline feedback
    const plain = stripTerminalSequences(line)
    expect(rail.handleMouse(makeMouse(plain.indexOf('Challenge')))?.handled).toBe(true)
    expect(fired).toEqual(['challenge'])

    // Inline status notice renders cleanly across 60/90/140 cols with (20/20) visible and clickable Config
    rail.setState(fullBudgetState, a2, 'nav', 'Budget full (20/20) for a2 — raise max_agents')
    for (const width of [60, 90, 140]) {
      const noticeLine = rail.render(width)[0] ?? ''
      expect(visibleWidth(noticeLine)).toBeLessThanOrEqual(width)
      const noticePlain = stripTerminalSequences(noticeLine)
      expect(noticePlain).toContain('Budget full (20/20)')
      const cfgCol = noticePlain.lastIndexOf(width < 80 ? 'Cfg' : 'Config')
      expect(cfgCol).toBeGreaterThanOrEqual(0)
      expect(rail.handleMouse(makeMouse(cfgCol))?.handled).toBe(true)
      expect(fired.at(-1)).toBe('config')
    }
  })

  it('dims [v] Challenge and disables mouse click while [4] Stream captures v for Compact/Verbose, then restores when leaving Stream', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const state = makeState()
      const a2 = state.agents[1]!
      const fired: BottomRailAction[] = []
      const rail = new BottomActionRailComponent(
        state,
        a2,
        theme,
        (a) => fired.push(a),
        'nav',
        undefined,
        true,
      )

      for (const width of [60, 90, 140]) {
        const line = rail.render(width)[0] ?? ''
        const plain = stripTerminalSequences(line)
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        expect(line).toContain(theme.hotkey('v', false))
        expect(line).toContain(theme.hotkey('f', true))
        if (color === 'truecolor') {
          expect(line).not.toContain(theme.hotkey('v', true))
        } else {
          expect(plain).toContain('(v)')
          expect(plain).toContain('[f]')
        }

        const vCol = plain.indexOf(color === 'none' ? '(v)' : ' v ')
        const fCol = plain.indexOf(color === 'none' ? '[f]' : ' f ')
        expect(vCol).toBeGreaterThanOrEqual(0)
        expect(fCol).toBeGreaterThanOrEqual(0)
        expect(rail.handleMouse(makeMouse(vCol + 1))).toBeUndefined()
        expect(rail.handleMouse(makeMouse(fCol + 1))?.handled).toBe(true)
      }
      expect(fired).toEqual(['favor', 'favor', 'favor'])

      // Leaving [4] Stream re-enables FILTRATION-lit [v] Challenge and click affordance
      rail.setState(state, a2, 'nav', undefined, false)
      const restoredLine = rail.render(140)[0] ?? ''
      const restoredPlain = stripTerminalSequences(restoredLine)
      expect(restoredLine).toContain(theme.hotkey('v', true))
      expect(rail.handleMouse(makeMouse(restoredPlain.indexOf('Challenge')))?.handled).toBe(true)
      expect(fired.at(-1)).toBe('challenge')
    }
  })

  it('never lets a stale statusNotice mask [f] Follow up a0 / [q] Quit on terminal runs', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const terminalState = makeState({
        status: 'completed',
        totalNodes: 20,
        maxAgents: 20,
      })
      const a2 = terminalState.agents[1]!
      const rail = new BottomActionRailComponent(
        terminalState,
        a2,
        theme,
        undefined,
        'nav',
        'Budget full (20/20) for a2 — raise max_agents',
      )

      for (const width of [60, 90, 140]) {
        const line = rail.render(width)[0] ?? ''
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        const plain = stripTerminalSequences(line)
        expect(plain).not.toContain('Budget full')
        expect(plain).toContain('Follow up')
        expect(plain).toContain('Quit')
      }
    }
  })
})
