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
})
