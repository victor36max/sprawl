import { colorToRgb, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { createExposureTheme } from './theme'
import { TopZoneStripComponent, UrgencyBandComponent, VerticalDividerComponent } from './top-strip'
import type { ExposureState } from './types'

function makeState(overrides: Partial<ExposureState> = {}): ExposureState {
  return {
    runId: '8f3a',
    mode: 'repo',
    status: 'running',
    verifyMode: 'numeric',
    branchFactor: 3,
    activeSlots: 4,
    maxConcurrent: 6,
    totalNodes: 9,
    maxAgents: 20,
    currentDepth: 2,
    maxDepth: 3,
    stopDelta: '+33.6%',
    elapsedLabel: '42m 18s',
    agents: [],
    channelMessages: [],
    findings: [],
    deadEnds: [],
    streamEntries: [],
    ...overrides,
  }
}

describe('TopZoneStripComponent & UrgencyBandComponent', () => {
  it('renders wide, medium, and narrow top zone strip without width overflow', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const strip = new TopZoneStripComponent(makeState(), theme)

    for (const width of [140, 90, 60]) {
      const lines = strip.render(width)
      expect(lines).toHaveLength(1)
      expect(visibleWidth(lines[0] ?? '')).toBeLessThanOrEqual(width)
      const plain = stripTerminalSequences(lines[0] ?? '')
      expect(plain).toContain('SPRAWL')
      expect(plain).toContain('8f3a')
      expect(plain).toContain('▓▓▓▓░░')
      expect(plain).toContain('4/6')
      expect(plain).toContain('+33.6%')
    }

    // Caching preserves array reference for unchanged state & width
    const first = strip.render(140)
    expect(strip.render(140)).toBe(first)

    // Wide shows DEPTH and STOP Δ; Narrow collapses gracefully
    const widePlain = stripTerminalSequences(strip.render(140)[0] ?? '')
    expect(widePlain).toContain('DEPTH 2/3')
    expect(widePlain).toContain('STOP Δ +33.6%')

    const narrowPlain = stripTerminalSequences(strip.render(60)[0] ?? '')
    expect(narrowPlain).not.toContain('DEPTH')
  })

  it('shows [CAP] badge when caps are reached', () => {
    const theme = createExposureTheme({ color: 'none' })
    const strip = new TopZoneStripComponent(makeState({ totalNodes: 20, maxAgents: 20 }), theme)
    for (const width of [140, 90, 60]) {
      const plain = strip.render(width)[0] ?? ''
      expect(plain).toContain('[CAP]')
      expect(visibleWidth(plain)).toBeLessThanOrEqual(width)
    }
  })

  it('hides urgency band completely (0 rows) when idle and shows FILTER · GATE when active', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const band = new UrgencyBandComponent(makeState(), theme)
    expect(band.isActive()).toBe(false)
    expect(band.render(140)).toEqual([])

    band.setState(
      makeState({
        status: 'paused_human',
        pendingGate: {
          proposalId: 'p4',
          agentId: 'a1.2',
          harness: 'agy',
          summary: 'Warp-aligned KV gather passed Critic',
          deltaLabel: '+33.6%',
          criticVerdict: 'approved',
          criticNotes: 'Verified on 32k context prompts.',
        },
      }),
    )
    expect(band.isActive()).toBe(true)

    for (const width of [140, 90, 60]) {
      const lines = band.render(width)
      expect(lines).toHaveLength(1)
      expect(visibleWidth(lines[0] ?? '')).toBeLessThanOrEqual(width)
      const plain = stripTerminalSequences(lines[0] ?? '')
      expect(plain).toContain('FILTER · GATE')
      expect(plain).toContain('a1.2')
    }

    // Critical stall without pendingGate uses stall-appropriate default hints
    band.setState(
      makeState({
        status: 'running',
        pendingGate: null,
        urgency: {
          kind: 'critical_stall',
          agentId: 'a1',
          summary: 'No breakthroughs for 15m; watchdog ready to expand.',
        },
      }),
    )
    const stallWide = stripTerminalSequences(band.render(140)[0] ?? '')
    expect(stallWide).toContain('FILTER · STALL')
    expect(stallWide).toContain('[s] Steer · [x] Expand')
    expect(stallWide).not.toContain('[a] Accept')

    const stallNarrow = stripTerminalSequences(band.render(60)[0] ?? '')
    expect(stallNarrow).toContain('FILTER · STALL')
    expect(stallNarrow).toContain('[s/x]')
    expect(visibleWidth(stallNarrow)).toBeLessThanOrEqual(60)
  })

  it('renders VerticalDividerComponent at requested height', () => {
    const theme = createExposureTheme({ color: 'none' })
    const divider = new VerticalDividerComponent(theme, () => 12)
    const lines = divider.render(1)
    expect(lines).toHaveLength(12)
    expect(lines.every((line) => line === '│')).toBe(true)
    expect(divider.render(1)).toBe(lines)
  })

  it('shows [INSPECT] badge and strips interactive gate hotkeys from UrgencyBand in readOnly mode', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const { r, g, b } = colorToRgb(theme.colors.FILTRATION)
    const filtrationRgb = `${String(r)};${String(g)};${String(b)}`

    const readOnlyState = makeState({
      readOnly: true,
      status: 'paused_human',
      pendingGate: {
        proposalId: 'p4',
        agentId: 'a1.2',
        harness: 'agy',
        summary: 'Warp-aligned KV gather passed Critic',
        deltaLabel: '+33.6%',
        criticVerdict: 'approved',
        criticNotes: 'Clean.',
      },
    })

    const strip = new TopZoneStripComponent(readOnlyState, theme)
    const band = new UrgencyBandComponent(readOnlyState, theme)
    for (const width of [60, 90, 140]) {
      const stripLine = strip.render(width)[0] ?? ''
      expect(visibleWidth(stripLine)).toBeLessThanOrEqual(width)
      expect(stripTerminalSequences(stripLine)).toContain('[INSPECT]')

      const bandLine = band.render(width)[0] ?? ''
      expect(visibleWidth(bandLine)).toBeLessThanOrEqual(width)
      const bandPlain = stripTerminalSequences(bandLine)
      expect(bandPlain).toContain('FILTER · GATE')
      expect(bandPlain).toContain('READ-ONLY')
      expect(bandPlain).not.toContain('[a] Accept')
      expect(bandPlain).not.toContain('[a/s/e]')
      // Read-only urgency band must not paint FILTRATION anywhere (neither left pill nor right hint)
      expect(bandLine).not.toContain(filtrationRgb)
    }
  })

  it('omits disabled [x] Expand from UrgencyBand critical_stall when caps are reached', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const cappedStallState = makeState({
      totalNodes: 20,
      maxAgents: 20,
      pendingGate: null,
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
      expect(plain).toContain('FILTER · STALL')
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
        pendingGate: null,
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
          expect(plain).toContain('FILTER · STALL')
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
        pendingGate: null,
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
        pendingGate: null,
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
        pendingGate: null,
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
        pendingGate: null,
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
          pendingGate: null,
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

  it('strips FILTRATION and gate hotkeys from UrgencyBand gate banners when !canOpenGate or on terminal statuses', () => {
    const truecolorTheme = createExposureTheme({ color: 'truecolor' })
    const noColorTheme = createExposureTheme({ color: 'none' })
    const { r, g, b } = colorToRgb(truecolorTheme.colors.FILTRATION)
    const filtrationRgb = `${String(r)};${String(g)};${String(b)}`

    // 1. Stale human_gate urgency banner while pendingGate is null (!canOpenGate)
    const noGateState = makeState({
      status: 'running',
      pendingGate: null,
      urgency: {
        kind: 'human_gate',
        agentId: 'a1.2',
        summary: 'Gate proposal resolved.',
        actionsHint: '[a] Accept · [s] Steer · [e] Expand',
      },
    })
    for (const theme of [truecolorTheme, noColorTheme]) {
      const band = new UrgencyBandComponent(noGateState, theme)
      for (const width of [60, 90, 140]) {
        const line = band.render(width)[0] ?? ''
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        expect(line).not.toContain(filtrationRgb)
        const plain = stripTerminalSequences(line)
        expect(plain).toContain('FILTER · GATE')
        expect(plain).not.toContain('[a]')
        expect(plain).not.toContain('[a/s/e]')
        expect(plain).not.toContain('Accept')
      }
    }

    // 2. Terminal run statuses (completed/failed/cancelled) strip FILTRATION even when pendingGate is present
    for (const terminalStatus of ['completed', 'failed', 'cancelled'] as const) {
      const terminalGateState = makeState({
        status: terminalStatus,
        pendingGate: {
          proposalId: 'p4',
          agentId: 'a1.2',
          harness: 'agy',
          summary: 'Warp-aligned KV gather',
          deltaLabel: '+33.6%',
          criticVerdict: 'approved',
          criticNotes: 'Clean.',
        },
        urgency: {
          kind: 'human_gate',
          agentId: 'a1.2',
          summary: 'Gate archived on terminal run.',
          actionsHint: '[a] Accept · [s] Steer · [e] Expand',
        },
      })
      for (const theme of [truecolorTheme, noColorTheme]) {
        const band = new UrgencyBandComponent(terminalGateState, theme)
        for (const width of [60, 90, 140]) {
          const line = band.render(width)[0] ?? ''
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          expect(line).not.toContain(filtrationRgb)
          const plain = stripTerminalSequences(line)
          expect(plain).toContain('FILTER · GATE')
          expect(plain).toContain(terminalStatus.toUpperCase())
          expect(plain).not.toContain('[a]')
          expect(plain).not.toContain('[a/s/e]')
          expect(plain).not.toContain('Accept')
        }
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
            stopDelta: '+33.6%',
            elapsedLabel: '42m 18s',
          }),
          theme,
        )

        for (const width of [60, 80, 90, 140]) {
          const line = strip.render(width)[0] ?? ''
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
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
        stopDelta: '+33.6%',
        elapsedLabel: '42m 18s',
      }),
      theme,
    )
    const line = strip.render(38)[0] ?? ''
    expect(visibleWidth(line)).toBeLessThanOrEqual(38)
    expect(line).toContain('[INSPECT]')
  })

  it('suppresses critical_stall UrgencyBand when the referenced agent is terminal across widths 60, 90, 140 and NO_COLOR', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      for (const status of ['completed', 'pruned', 'failed', 'cancelled'] as const) {
        const band = new UrgencyBandComponent(
          makeState({
            status: 'running',
            pendingGate: null,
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
})
