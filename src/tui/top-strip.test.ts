import { colorToRgb, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { SPRAWL_MARK } from './brand'
import { createExposureTheme } from './theme'
import { TopZoneStripComponent, UrgencyBandComponent, VerticalDividerComponent } from './top-strip'
import type { ExposureState } from './types'

function makeState(overrides: Partial<ExposureState> = {}): ExposureState {
  return {
    runId: '8f3a',
    mode: 'repo',
    status: 'running',
    branchFactor: 3,
    activeSlots: 4,
    maxConcurrent: 6,
    totalNodes: 9,
    maxAgents: 20,
    currentDepth: 2,
    maxDepth: 3,
    elapsedLabel: '42m 18s',
    agents: [],
    channelMessages: [],
    findings: [],
    deadEnds: [],
    streamEntries: [],
    ...overrides,
  }
}

function renderStrip(strip: TopZoneStripComponent, width: number): string {
  const lines = strip.render(width)
  for (const line of lines) {
    expect(visibleWidth(line)).toBe(width)
  }
  return lines.join('\n')
}

describe('TopZoneStripComponent & UrgencyBandComponent', () => {
  it('renders wide, medium, and narrow top zone strip without width overflow', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const strip = new TopZoneStripComponent(makeState(), theme)

    for (const width of [140, 90, 60]) {
      const plain = stripTerminalSequences(renderStrip(strip, width))
      const lines = plain.split('\n')
      expect(lines).toHaveLength(width >= 80 ? 3 : 1)
      if (width >= 80) {
        SPRAWL_MARK.compact.forEach((stroke, index) => {
          expect(lines[index]?.startsWith(` ${stroke}`)).toBe(true)
        })
      }
      expect(plain).toContain('SPRAWL')
      expect(plain).toContain('8f3a')
      expect(plain).toContain('▓▓▓▓░░')
      expect(plain).toContain('4/6')
    }

    // Caching preserves array reference for unchanged state & width
    const first = strip.render(140)
    expect(strip.render(140)).toBe(first)

    // Wide shows DEPTH and elapsed; Medium shows AGENTS and elapsed; Narrow collapses gracefully
    const widePlain = stripTerminalSequences(renderStrip(strip, 140))
    expect(widePlain).toContain('ACTIVE')
    expect(widePlain).toContain('AGENTS 9/20')
    expect(widePlain).toContain('DEPTH 2/3')
    expect(widePlain).toContain('42m 18s')

    const mediumPlain = stripTerminalSequences(renderStrip(strip, 90))
    expect(mediumPlain).toContain('ACTIVE')
    expect(mediumPlain).toContain('AGENTS 9/20')
    expect(mediumPlain).toContain('42m 18s')
    expect(mediumPlain).not.toContain('DEPTH')

    const narrowPlain = stripTerminalSequences(renderStrip(strip, 60))
    expect(narrowPlain).not.toContain('DEPTH')
    expect(narrowPlain).not.toContain('AGENTS')
  })

  it('fits crowded status and read-only indicators when resizing through the masthead cutoff', () => {
    const state = makeState({
      runId: 'run-20261230-171713-7325',
      readOnly: true,
      leadWaitingReason: 'user_question',
      activeSlots: 12,
      maxConcurrent: 12,
      totalNodes: 100,
      maxAgents: 100,
      elapsedLabel: '1h 13m 39s',
      usage: { tokensIn: 120_000, tokensOut: 62_000, totalTokens: 182_000, costUsd: 1.42 },
    })
    for (const color of ['truecolor', 'none'] as const) {
      let height = 24
      const strip = new TopZoneStripComponent(state, createExposureTheme({ color }), () => height)
      for (const width of [60, 80, 90, 110, 140]) {
        for (height of [24, 23, 24]) {
          const text = stripTerminalSequences(renderStrip(strip, width))
          expect(text).toContain('SPRAWL')
          expect(text).toContain('[INSPECT]')
          expect(text).toContain('NEEDS INPUT')
          expect(text).toContain('[CAP]')
          expect(text).toContain('12/12')
          if (width >= 80) {
            expect(text).toContain('AGENTS 100/100')
            expect(text).toContain('1h 13m 39s')
          }
          if (width >= 80 && height >= 24) {
            expect(text).toContain(state.runId)
            expect(strip.render(width)).toHaveLength(3)
          } else {
            expect(strip.render(width)).toHaveLength(1)
          }
        }
      }
    }
  })

  it('shows [CAP] badge when caps are reached', () => {
    const theme = createExposureTheme({ color: 'none' })
    const strip = new TopZoneStripComponent(makeState({ totalNodes: 20, maxAgents: 20 }), theme)
    for (const width of [140, 90, 60]) {
      const plain = renderStrip(strip, width)
      expect(plain).toContain('[CAP]')
    }

    // Live non-terminal agent count drives AGENTS X/Y and clears [CAP] when completed/pruned children free slots
    strip.setState(makeState({ totalNodes: 8, liveNodes: 2, maxAgents: 4 }))
    for (const width of [140, 90, 60]) {
      const plain = renderStrip(strip, width)
      expect(plain).not.toContain('[CAP]')
      if (width >= 90) {
        expect(plain).toContain('AGENTS 2/4')
      }
    }
  })

  it('hides urgency band completely (0 rows) when idle and shows STALLED when active', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const band = new UrgencyBandComponent(makeState(), theme)
    expect(band.isActive()).toBe(false)
    expect(band.render(140)).toEqual([])

    band.setState(
      makeState({
        status: 'running',
        urgency: {
          kind: 'critical_stall',
          agentId: 'a1',
          summary: 'No breakthroughs for 15m; watchdog ready to expand.',
        },
      }),
    )
    expect(band.isActive()).toBe(true)

    for (const width of [140, 90, 60]) {
      const lines = band.render(width)
      expect(lines).toHaveLength(1)
      expect(visibleWidth(lines[0] ?? '')).toBeLessThanOrEqual(width)
      const plain = stripTerminalSequences(lines[0] ?? '')
      expect(plain).toContain('STALLED')
      expect(plain).toContain('a1')
      expect(plain).toContain(width < 80 ? '[s/x]' : '[s] Steer · [x] Expand')
    }
  })

  it('renders VerticalDividerComponent at requested height', () => {
    const theme = createExposureTheme({ color: 'none' })
    const divider = new VerticalDividerComponent(theme, () => 12)
    const lines = divider.render(1)
    expect(lines).toHaveLength(12)
    expect(lines.every((line) => line === '│')).toBe(true)
    expect(divider.render(1)).toBe(lines)
  })

  it('shows [INSPECT] badge and strips interactive stall hotkeys from UrgencyBand in readOnly mode', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const { r, g, b } = colorToRgb(theme.colors.FILTRATION)
    const filtrationRgb = `${String(r)};${String(g)};${String(b)}`

    const readOnlyState = makeState({
      readOnly: true,
      status: 'paused_human',
      urgency: {
        kind: 'critical_stall',
        agentId: 'a1.2',
        summary: 'No breakthroughs for 15m; watchdog ready to expand.',
      },
    })

    const strip = new TopZoneStripComponent(readOnlyState, theme)
    const band = new UrgencyBandComponent(readOnlyState, theme)
    for (const width of [60, 90, 140]) {
      const stripLine = renderStrip(strip, width)
      expect(stripTerminalSequences(stripLine)).toContain('[INSPECT]')

      const bandLine = band.render(width)[0] ?? ''
      expect(visibleWidth(bandLine)).toBeLessThanOrEqual(width)
      const bandPlain = stripTerminalSequences(bandLine)
      expect(bandPlain).toContain('STALLED')
      expect(bandPlain).toContain('READ-ONLY')
      expect(bandPlain).not.toContain('[s] Steer')
      expect(bandPlain).not.toContain('[x] Expand')
      expect(bandPlain).not.toContain('[s/x]')
      // Read-only urgency band must not paint FILTRATION anywhere (neither left pill nor right hint)
      expect(bandLine).not.toContain(filtrationRgb)
    }
  })

  it('omits disabled [x] Expand from UrgencyBand critical_stall when caps are reached', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const cappedStallState = makeState({
      totalNodes: 20,
      maxAgents: 20,
      urgency: {
        kind: 'critical_stall',
        agentId: 'a1',
        summary: 'Branch stalled at agent budget cap.',
      },
    })
    const band = new UrgencyBandComponent(cappedStallState, theme)

    for (const width of [60, 90, 140]) {
      const line = band.render(width)[0] ?? ''
      expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      const plain = stripTerminalSequences(line)
      expect(plain).toContain('STALLED')
      expect(plain).toContain(width < 80 ? '[s]' : '[s] Steer')
      expect(plain).not.toContain('Expand')
      expect(plain).not.toContain('[x]')
      expect(plain).not.toContain('[s/x]')
    }
  })

  it('enables [x] Expand whenever remainingBudget >= 1 (< branchFactor) and omits it when at maxAgents, maxDepth, or on terminal runs', () => {
    const truecolorTheme = createExposureTheme({ color: 'truecolor' })
    const noColorTheme = createExposureTheme({ color: 'none' })
    const { r, g, b } = colorToRgb(truecolorTheme.colors.FILTRATION)
    const filtrationRgb = `${String(r)};${String(g)};${String(b)}`

    // 1. Partial budget remaining (18/20 and 19/20 with -n 3): dynamic fan-out allows expansion with remainingBudget >= 1
    for (const totalNodes of [18, 19]) {
      const partialBudgetState = makeState({
        totalNodes,
        maxAgents: 20,
        branchFactor: 3,
        currentDepth: 2,
        maxDepth: 3,
        agents: [
          {
            id: 'a1.2',
            parentId: 'a1',
            depth: 1,
            hypothesis: 'KV gather alignment',
            harness: 'agy',
            status: 'running',
            isStalled: true,
            ageLabel: '15m',
          },
        ],
        urgency: {
          kind: 'critical_stall',
          agentId: 'a1.2',
          summary: 'No breakthroughs for 15m; budget allows dynamic expansion.',
        },
      })

      for (const theme of [truecolorTheme, noColorTheme]) {
        const band = new UrgencyBandComponent(partialBudgetState, theme)
        for (const width of [60, 90, 140]) {
          const line = band.render(width)[0] ?? ''
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          const plain = stripTerminalSequences(line)
          expect(plain).toContain('STALLED')
          expect(plain).toContain(width < 80 ? '[s/x]' : '[s] Steer · [x] Expand')
        }
      }
    }

    // Also enables [x] Expand when matching agent is absent from state.agents and remainingBudget >= 1
    const partialBudgetNoAgentBand = new UrgencyBandComponent(
      makeState({
        totalNodes: 19,
        maxAgents: 20,
        branchFactor: 3,
        agents: [],
        urgency: {
          kind: 'critical_stall',
          agentId: 'a1.2',
          summary: 'No breakthroughs for 15m.',
        },
      }),
      truecolorTheme,
    )
    expect(stripTerminalSequences(partialBudgetNoAgentBand.render(140)[0] ?? '')).toContain(
      '[s] Steer · [x] Expand',
    )

    // Still omits [x] Expand when totalNodes >= maxAgents (remainingBudget === 0)
    const zeroBudgetBand = new UrgencyBandComponent(
      makeState({
        totalNodes: 20,
        maxAgents: 20,
        branchFactor: 3,
        agents: [
          {
            id: 'a1.2',
            parentId: 'a1',
            depth: 1,
            hypothesis: 'KV gather alignment',
            harness: 'agy',
            status: 'running',
            isStalled: true,
            ageLabel: '15m',
          },
        ],
        urgency: {
          kind: 'critical_stall',
          agentId: 'a1.2',
          summary: 'No breakthroughs for 15m; budget exhausted.',
          actionsHint: '[s] Steer · [x] Expand',
        },
      }),
      truecolorTheme,
    )
    for (const width of [60, 90, 140]) {
      const plain = stripTerminalSequences(zeroBudgetBand.render(width)[0] ?? '')
      expect(plain).toContain(width < 80 ? '[s]' : '[s] Steer')
      expect(plain).not.toContain('Expand')
      expect(plain).not.toContain('[x]')
      expect(plain).not.toContain('[s/x]')
    }

    // 2. Stalled agent itself is at maxDepth (depth 3 of maxDepth 3) even while currentDepth < maxDepth
    const atMaxDepthBand = new UrgencyBandComponent(
      makeState({
        totalNodes: 9,
        maxAgents: 20,
        branchFactor: 3,
        currentDepth: 2,
        maxDepth: 3,
        agents: [
          {
            id: 'a1.2.1',
            parentId: 'a1.2',
            depth: 3,
            hypothesis: 'Deep leaf stalled',
            harness: 'agy',
            status: 'running',
            isStalled: true,
            ageLabel: '12m',
          },
        ],
        urgency: {
          kind: 'critical_stall',
          agentId: 'a1.2.1',
          summary: 'Leaf stalled at maximum recursion depth.',
        },
      }),
      truecolorTheme,
    )
    for (const width of [60, 90, 140]) {
      const plain = stripTerminalSequences(atMaxDepthBand.render(width)[0] ?? '')
      expect(plain).toContain(width < 80 ? '[s]' : '[s] Steer')
      expect(plain).not.toContain('Expand')
      expect(plain).not.toContain('[x]')
    }

    // 3. Stalled agent at shallow depth CAN expand even if another branch reached maxDepth
    const shallowAgentBand = new UrgencyBandComponent(
      makeState({
        totalNodes: 9,
        maxAgents: 20,
        branchFactor: 3,
        currentDepth: 3,
        maxDepth: 3,
        agents: [
          {
            id: 'a1',
            parentId: null,
            depth: 1,
            hypothesis: 'Shallow branch stalled',
            harness: 'agy',
            status: 'running',
            isStalled: true,
            ageLabel: '10m',
          },
        ],
        urgency: {
          kind: 'critical_stall',
          agentId: 'a1',
          summary: 'Root branch stalled; depth budget remains.',
        },
      }),
      truecolorTheme,
    )
    expect(stripTerminalSequences(shallowAgentBand.render(140)[0] ?? '')).toContain(
      '[s] Steer · [x] Expand',
    )

    // 4. Terminal run statuses omit both [s] and [x] and strip FILTRATION completely
    for (const terminalStatus of ['completed', 'failed', 'cancelled'] as const) {
      const terminalBand = new UrgencyBandComponent(
        makeState({
          status: terminalStatus,
          agents: [
            {
              id: 'a1',
              parentId: null,
              depth: 1,
              hypothesis: 'Finished run',
              harness: 'agy',
              status: 'running',
              isStalled: true,
              ageLabel: '20m',
            },
          ],
          urgency: {
            kind: 'critical_stall',
            agentId: 'a1',
            summary: 'Run ended while stalled.',
          },
        }),
        truecolorTheme,
      )
      for (const width of [60, 90, 140]) {
        const line = terminalBand.render(width)[0] ?? ''
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        expect(line).not.toContain(filtrationRgb)
        const plain = stripTerminalSequences(line)
        expect(plain).toContain(terminalStatus.toUpperCase())
        expect(plain).not.toContain('[s]')
        expect(plain).not.toContain('[x]')
        expect(plain).not.toContain('Expand')
      }
    }
  })

  it('keeps [INSPECT] fully visible with real 24-char run IDs across 60, 80, 90, and 140 cols in truecolor and NO_COLOR', () => {
    const fullRunId = 'run-20261230-171713-7325'
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      for (const totalNodes of [18, 20]) {
        const strip = new TopZoneStripComponent(
          makeState({
            runId: fullRunId,
            readOnly: true,
            totalNodes,
            maxAgents: 20,
            elapsedLabel: '42m 18s',
          }),
          theme,
        )

        for (const width of [60, 80, 90, 140]) {
          const line = renderStrip(strip, width)
          const plain = stripTerminalSequences(line)
          expect(plain).toContain('SPRAWL')
          expect(plain).toContain('[INSPECT]')
          if (width === 140) {
            expect(plain).toContain(fullRunId)
          }
          if (totalNodes === 20) {
            expect(plain).toContain('[CAP]')
          }
        }
      }
    }
  })

  it('preserves [INSPECT] instead of overflowing back to the widest prefix at ultra-narrow widths', () => {
    const theme = createExposureTheme({ color: 'none' })
    const strip = new TopZoneStripComponent(
      makeState({
        runId: 'run-20261230-171713-7325',
        readOnly: true,
        totalNodes: 20,
        maxAgents: 20,
        elapsedLabel: '42m 18s',
      }),
      theme,
    )
    const line = renderStrip(strip, 38)
    expect(line).toContain('[INSPECT]')
  })

  it('suppresses critical_stall UrgencyBand when the referenced agent is terminal across widths 60, 90, 140 and NO_COLOR', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      for (const status of ['completed', 'pruned', 'failed', 'cancelled'] as const) {
        const band = new UrgencyBandComponent(
          makeState({
            status: 'running',
            agents: [
              {
                id: 'a1',
                parentId: 'a0',
                depth: 1,
                hypothesis: 'Finished specialist track',
                harness: 'pi',
                status,
                ageLabel: '03m',
              },
            ],
            urgency: {
              kind: 'critical_stall',
              agentId: 'a1',
              summary: 'Stale stall banner',
            },
          }),
          theme,
        )
        expect(band.isActive()).toBe(false)
        for (const width of [60, 90, 140]) {
          expect(band.render(width)).toEqual([])
        }
      }
    }
  })

  it('handles left-click hit-maps on UrgencyBandComponent for agent ID, [s] Steer, and [x] Expand across 60/90/140 cols and respects disabled/passive states', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      for (const width of [60, 90, 140]) {
        const events: Array<{ action: string; agentId: string }> = []
        const band = new UrgencyBandComponent(
          makeState({
            urgency: {
              kind: 'critical_stall',
              agentId: 'a1.2',
              summary: 'Stalled 12m with no findings',
            },
          }),
          theme,
          (action, agentId) => events.push({ action, agentId }),
        )
        const plain = stripTerminalSequences(band.render(width)[0] ?? '')

        // Ignore press/drag
        expect(band.handleMouse(makeUrgencyMouse(plain.indexOf('a1.2'), 'press'))).toBeUndefined()
        expect(band.handleMouse(makeUrgencyMouse(plain.indexOf('a1.2'), 'drag'))).toBeUndefined()

        // Click agent ID
        const agentRes = band.handleMouse(makeUrgencyMouse(plain.indexOf('a1.2') + 1))
        expect(agentRes?.handled).toBe(true)
        expect(agentRes?.capture).toBeUndefined()

        // Click [s] Steer (or [s in narrow [s/x])
        const steerCol = width < 80 ? plain.indexOf('[s/x]') + 1 : plain.indexOf('[s] Steer') + 2
        expect(band.handleMouse(makeUrgencyMouse(steerCol))?.handled).toBe(true)

        // Click [x] Expand (or /x] in narrow [s/x])
        const expandCol = width < 80 ? plain.indexOf('[s/x]') + 3 : plain.indexOf('[x] Expand') + 2
        expect(band.handleMouse(makeUrgencyMouse(expandCol))?.handled).toBe(true)

        expect(events).toEqual([
          { action: 'select-agent', agentId: 'a1.2' },
          { action: 'steer', agentId: 'a1.2' },
          { action: 'expand', agentId: 'a1.2' },
        ])
      }
    }

    // Passive read-only band disables steer/expand clicks while keeping agent ID clickable
    const roEvents: string[] = []
    const roBand = new UrgencyBandComponent(
      makeState({
        readOnly: true,
        urgency: { kind: 'critical_stall', agentId: 'a1.2', summary: 'Historical stall' },
      }),
      createExposureTheme({ color: 'truecolor' }),
      (action, agentId) => roEvents.push(`${action}:${agentId}`),
    )
    const roPlain = stripTerminalSequences(roBand.render(90)[0] ?? '')
    expect(roBand.handleMouse(makeUrgencyMouse(roPlain.indexOf('READ-ONLY')))).toBeUndefined()
    expect(roBand.handleMouse(makeUrgencyMouse(roPlain.indexOf('a1.2')))?.handled).toBe(true)
    expect(roEvents).toEqual(['select-agent:a1.2'])

    // Custom urgency.actionsHint using compact [s/x] maps [s -> steer and /x] -> expand
    const customEvents: Array<{ action: string; agentId: string }> = []
    const customBand = new UrgencyBandComponent(
      makeState({
        urgency: {
          kind: 'critical_stall',
          agentId: 'a1.2',
          summary: 'Stalled 12m',
          actionsHint: 'Act [s/x]',
        },
      }),
      createExposureTheme({ color: 'truecolor' }),
      (action, agentId) => customEvents.push({ action, agentId }),
    )
    const customPlain = stripTerminalSequences(customBand.render(90)[0] ?? '')
    const pairCol = customPlain.indexOf('[s/x]')
    expect(pairCol).toBeGreaterThan(0)
    expect(customBand.handleMouse(makeUrgencyMouse(customPlain.indexOf('Act')))).toBeUndefined()
    expect(customBand.handleMouse(makeUrgencyMouse(pairCol + 1))?.handled).toBe(true)
    expect(customBand.handleMouse(makeUrgencyMouse(pairCol + 3))?.handled).toBe(true)
    expect(customEvents).toEqual([
      { action: 'steer', agentId: 'a1.2' },
      { action: 'expand', agentId: 'a1.2' },
    ])
  })

  it('displays live metered and subscription zero-cost token telemetry at wide/medium widths and collapses cleanly at 60 cols across dark, light, and NO_COLOR', () => {
    const meteredState = makeState({
      usage: { tokensIn: 120_000, tokensOut: 62_000, totalTokens: 182_000, costUsd: 1.42 },
    })
    const subscriptionState = makeState({
      usage: { tokensIn: 120_000, tokensOut: 62_000, totalTokens: 182_000, costUsd: 0 },
    })

    for (const themeOpts of [
      { color: 'truecolor' as const, appearance: 'dark' as const },
      { color: 'truecolor' as const, appearance: 'light' as const },
      { color: 'none' as const, appearance: 'dark' as const },
    ]) {
      const theme = createExposureTheme(themeOpts)
      const meteredStrip = new TopZoneStripComponent(meteredState, theme)
      const subStrip = new TopZoneStripComponent(subscriptionState, theme)

      for (const width of [140, 110, 90, 80, 60]) {
        const meteredLine = renderStrip(meteredStrip, width)
        const subLine = renderStrip(subStrip, width)
        if (themeOpts.color === 'none') {
          expect(meteredLine).not.toContain('\u001b[')
          expect(subLine).not.toContain('\u001b[')
        }
        const meteredPlain = stripTerminalSequences(meteredLine)
        const subPlain = stripTerminalSequences(subLine)

        if (width >= 90) {
          expect(meteredPlain).toContain('182k tok · $1.42')
          expect(subPlain).toContain('182k tok')
          expect(subPlain).not.toContain('$')
        } else if (width === 60) {
          expect(meteredPlain).toContain('SPRAWL')
          expect(meteredPlain).toContain('4/6')
          expect(meteredPlain).not.toContain('182k tok')
        }
      }
    }
  })

  it('displays a restrained NO_COLOR-safe NEEDS INPUT indicator across 60, 90, and 140 cols when a user question is pending', () => {
    const waitingState = makeState({
      leadWaitingReason: 'user_question',
      pendingQuestion: {
        id: 'q-top-1',
        agentId: 'a0',
        question: 'Choose deployment target?',
        status: 'pending',
        createdAt: '2027-01-02T03:00:00.000Z',
      },
    })

    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const strip = new TopZoneStripComponent(waitingState, theme)
      for (const width of [60, 90, 140]) {
        const line = renderStrip(strip, width)
        const plain = stripTerminalSequences(line)
        expect(plain).toContain(color === 'none' ? '[NEEDS INPUT]' : 'NEEDS INPUT')
      }
    }

    // Filtration-Only Accent Rule: readOnly non-terminal run suppresses FILTRATION,
    // and terminal runs hide NEEDS INPUT + emit zero FILTRATION.
    const truecolorTheme = createExposureTheme({ color: 'truecolor' })
    const { r, g, b } = colorToRgb(truecolorTheme.colors.FILTRATION)
    const filtrationRgb = `${String(r)};${String(g)};${String(b)}`

    const readOnlyStrip = new TopZoneStripComponent(
      { ...waitingState, status: 'paused_human', readOnly: true },
      truecolorTheme,
    )
    for (const width of [60, 90, 140]) {
      const line = renderStrip(readOnlyStrip, width)
      expect(line).not.toContain(filtrationRgb)
      expect(stripTerminalSequences(line)).toContain('NEEDS INPUT')
    }

    for (const terminalStatus of ['completed', 'failed', 'cancelled'] as const) {
      const terminalStrip = new TopZoneStripComponent(
        { ...waitingState, status: terminalStatus, readOnly: false },
        truecolorTheme,
      )
      for (const width of [60, 90, 140]) {
        const line = renderStrip(terminalStrip, width)
        expect(line).not.toContain(filtrationRgb)
        expect(stripTerminalSequences(line)).not.toContain('NEEDS INPUT')
      }
    }
  })

  it('renders restrained staged and available update badges across 60/90/140 cols, 3-row and 1-row mastheads, and NO_COLOR', () => {
    const truecolorTheme = createExposureTheme({ color: 'truecolor' })
    const noColorTheme = createExposureTheme({ color: 'none' })
    const { r, g, b } = colorToRgb(truecolorTheme.colors.FILTRATION)
    const filtrationRgb = `${String(r)};${String(g)};${String(b)}`

    const stagedState = makeState({
      updateNotice: { kind: 'staged', version: '0.34.0' },
    })
    for (const theme of [truecolorTheme, noColorTheme]) {
      for (const height of [24, 23]) {
        const strip = new TopZoneStripComponent(stagedState, theme, () => height, true)
        for (const width of [60, 90, 140]) {
          const lines = strip.render(width)
          expect(lines).toHaveLength(width >= 80 && height >= 24 ? 3 : 1)
          const joined = renderStrip(strip, width)
          const topLine = lines[0] ?? ''
          expect(visibleWidth(topLine)).toBe(width)
          if (!theme.isNoColor) {
            expect(joined).toContain(filtrationRgb)
          }
          const plain = stripTerminalSequences(topLine)
          expect(plain).toContain('0.34.0')
          expect(plain).toContain(theme.isNoColor ? '[U]' : 'U')
          if (width === 140 || (width === 90 && height >= 24)) {
            expect(plain).toContain('↑ v0.34.0 ready')
            expect(plain).toContain('reload')
          }
        }

        // Filtration-Only Accent Rule: when U reload is disabled (composer/modal/readOnly),
        // strip FILTRATION completely and render dim Z7 (or (U) in NO_COLOR).
        strip.setState(stagedState, false)
        for (const width of [60, 90, 140]) {
          const joined = renderStrip(strip, width)
          if (!theme.isNoColor) {
            expect(joined).not.toContain(filtrationRgb)
          } else {
            expect(joined).toContain('(U)')
            expect(joined).not.toContain('[U]')
          }
        }

        // readOnly inspect mode also suppresses FILTRATION even if reloadEnabled defaults/is true
        const roStrip = new TopZoneStripComponent(
          { ...stagedState, readOnly: true },
          theme,
          () => height,
          true,
        )
        for (const width of [60, 90, 140]) {
          const joined = renderStrip(roStrip, width)
          if (!theme.isNoColor) {
            expect(joined).not.toContain(filtrationRgb)
          } else {
            expect(joined).toContain('(U)')
          }
        }
      }
    }

    // Available (non-staged) badge stays passive neutral (no FILTRATION accent)
    const availableState = makeState({
      updateNotice: { kind: 'available', version: '0.35.0' },
    })
    for (const theme of [truecolorTheme, noColorTheme]) {
      for (const height of [24, 23]) {
        const strip = new TopZoneStripComponent(availableState, theme, () => height)
        for (const width of [60, 90, 140]) {
          const joined = renderStrip(strip, width)
          if (!theme.isNoColor) {
            expect(joined).not.toContain(filtrationRgb)
          }
          const plain = stripTerminalSequences(joined)
          expect(plain).toContain('0.35.0')
          if (width === 140 || (width === 90 && height >= 24)) {
            expect(plain).toContain('↑ v0.35.0 available')
          }
        }
      }
    }
  })
})

function makeUrgencyMouse(x: number, type: 'click' | 'press' | 'drag' = 'click') {
  return {
    type,
    button: 'left' as const,
    x,
    y: 0,
    screenX: x,
    screenY: 1,
    width: 140,
    height: 1,
    shift: false,
    alt: false,
    ctrl: false,
  }
}
