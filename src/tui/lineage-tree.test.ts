import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { formatAgentRoleMarker, LineageTreePane } from './lineage-tree'
import { createExposureTheme } from './theme'
import { canExpandAgent, type ExposureState } from './types'

function makeTreeState(): ExposureState {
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
    agents: [
      {
        id: 'a1',
        parentId: null,
        depth: 0,
        hypothesis: 'Block-table prefetch',
        harness: 'agy',
        status: 'sleeping',
        ageLabel: '42m',
      },
      {
        id: 'a1.1',
        parentId: 'a1',
        depth: 1,
        hypothesis: 'Async DMA ring',
        harness: 'pi',
        status: 'running',
        ageLabel: '18m',
      },
      {
        id: 'a1.2',
        parentId: 'a1',
        depth: 1,
        hypothesis: 'Warp-aligned index',
        harness: 'agy',
        status: 'running',
        isLeading: true,
        ageLabel: '21m',
      },
      {
        id: 'a1.3',
        parentId: 'a1',
        depth: 1,
        hypothesis: 'Static slab pool',
        harness: 'claude',
        status: 'pruned',
        ageLabel: '09m',
      },
      {
        id: 'a2',
        parentId: null,
        depth: 0,
        hypothesis: 'FP8 KV path',
        harness: 'pi',
        status: 'running',
        isStalled: true,
        stallSpawnCount: 3,
        ageLabel: '41m',
      },
      {
        id: 'a3',
        parentId: null,
        depth: 0,
        hypothesis: 'Speculative prefix',
        harness: 'codex',
        status: 'failed',
        errorReason: 'exit 137 OOM',
        ageLabel: '12m',
      },
      {
        id: 'a4',
        parentId: null,
        depth: 0,
        hypothesis: 'Split-K layout',
        harness: 'pi',
        status: 'queued',
        ageLabel: '02m',
      },
    ],
    channelMessages: [],
    findings: [],
    deadEnds: [],
    streamEntries: [],
  }
}

describe('LineageTreePane', () => {
  it('renders recursive hierarchy, hatch glyphs, selection marker, stall and error badges within width', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const selected: string[] = []
    const pane = new LineageTreePane(makeTreeState(), 'a1.2', theme, {
      onSelectAgent: (id) => selected.push(id),
    })

    for (const width of [50, 34, 60]) {
      const headerLines = pane.header.render(width)
      const rowLines = pane.list.render(width)
      for (const line of [...headerLines, ...rowLines]) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
      const headerPlain = headerLines.map(stripTerminalSequences).join('\n')
      if (width <= 36) {
        expect(headerPlain).toContain('AGENTS')
        expect(headerPlain).toContain('ST · AGE')
      } else {
        expect(headerPlain).toContain('AGENT TREE')
        expect(headerPlain).toContain('STATUS · AGE')
      }
      const joined = rowLines.map(stripTerminalSequences).join('\n')
      expect(joined).toContain('░░')
      expect(joined).toContain('▒▒')
      expect(joined).toContain('▓▓')
      expect(joined).toContain('╳╳')
      expect(joined).toContain('··')
      expect(joined).toContain('▎')
      expect(joined).toContain('├─ ')
      expect(joined).toContain('╰─ ')
      expect(joined).toContain('STALL')
      expect(joined).toContain('FAIL')
    }

    // Mouse click on row 1 selects a1.1
    const mouseResult = pane.scrollView.children[0]?.handleMouse?.({
      type: 'click',
      button: 'left',
      x: 5,
      y: 1,
      screenX: 5,
      screenY: 4,
      width: 50,
      height: 10,
      shift: false,
      alt: false,
      ctrl: false,
      clickCount: 1,
    })
    expect(mouseResult?.handled).toBe(true)
    expect(selected).toEqual(['a1.1'])
  })

  it('renders an instructional booting message when no agents exist yet', () => {
    const theme = createExposureTheme({ color: 'none' })
    const emptyState = { ...makeTreeState(), agents: [] }
    const pane = new LineageTreePane(emptyState, undefined, theme, { onSelectAgent: () => {} })
    const lines = pane.list.render(48)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('··')
    expect(lines[0]).toContain('Booting')
  })

  it('keeps sleeping hatch ░░ on stalled parent while surfacing ╳╳ STALL → SPAWNING N=3 in gutter with queued ·· children', () => {
    const theme = createExposureTheme({ color: 'none' })
    const stallState: ExposureState = {
      ...makeTreeState(),
      agents: [
        {
          id: 'a1',
          parentId: null,
          depth: 0,
          hypothesis: 'Stalled root',
          harness: 'agy',
          status: 'sleeping',
          isStalled: true,
          stallSpawnCount: 3,
          ageLabel: '25m',
        },
        {
          id: 'a1.1',
          parentId: 'a1',
          depth: 1,
          hypothesis: 'Child 1',
          harness: 'pi',
          status: 'queued',
          ageLabel: '0m',
        },
      ],
    }
    const pane = new LineageTreePane(stallState, 'a1', theme, { onSelectAgent: () => {} })

    const wideRows = pane.list.render(54)
    expect(wideRows[0]).toContain('░░')
    expect(wideRows[0]).toContain('╳╳ STALL → SPAWNING N=3')
    expect(wideRows[1]).toContain('··')

    const compactRows = pane.list.render(34)
    expect(compactRows[0]).toContain('░░')
    expect(compactRows[0]).toContain('╳╳ STALL→N=3')
    expect(visibleWidth(compactRows[0] ?? '')).toBeLessThanOrEqual(34)

    for (const width of [1, 5, 8]) {
      for (const line of [...pane.header.render(width), ...pane.list.render(width)]) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
    }
  })

  it('preserves full [harness] badges without mid-badge truncation at 60 and 50 cols', () => {
    const theme = createExposureTheme({ color: 'none' })
    const longHypState: ExposureState = {
      ...makeTreeState(),
      agents: [
        {
          id: 'a1',
          parentId: null,
          depth: 0,
          hypothesis: 'Root block-table prefetch pipeline',
          harness: 'agy',
          status: 'sleeping',
          ageLabel: '42m',
        },
        {
          id: 'a1.2',
          parentId: 'a1',
          depth: 1,
          hypothesis: 'Warp-aligned KV gather index optimization with vectorized loads',
          harness: 'agy',
          status: 'running',
          isLeading: true,
          ageLabel: '21m',
        },
        {
          id: 'a1.3',
          parentId: 'a1',
          depth: 1,
          hypothesis: 'Static slab allocator pool for fixed sequence length shards',
          harness: 'claude',
          status: 'pruned',
          ageLabel: '09m',
        },
      ],
    }
    const pane = new LineageTreePane(longHypState, 'a1.2', theme, { onSelectAgent: () => {} }, true)
    for (const width of [60, 50]) {
      const rows = pane.list.render(width)
      expect(rows[1]).toContain('[agy]')
      expect(rows[2]).toContain('[claude]')
      for (const row of rows) {
        expect(visibleWidth(row)).toBeLessThanOrEqual(width)
      }
    }
  })

  it('renders completed specialist children cleanly as done (never STALL or ╳╳ conflict) across 60, 90, and 140 cols plus NO_COLOR', () => {
    const completedState: ExposureState = {
      ...makeTreeState(),
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Root lead synthesis',
          harness: 'agy',
          status: 'running',
          ageLabel: '04m',
        },
        {
          id: 'a1',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Delivered specialist track',
          harness: 'pi',
          status: 'completed',
          isStalled: true, // stale flag must never override completed display
          ageLabel: '03m',
        },
        {
          id: 'a2',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Dead-end pruned track',
          harness: 'claude',
          status: 'pruned',
          isStalled: true,
          ageLabel: '02m',
        },
      ],
    }

    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const pane = new LineageTreePane(
        completedState,
        'a1',
        theme,
        { onSelectAgent: () => {} },
        true,
      )
      for (const width of [60, 90, 140]) {
        const rows = pane.list.render(width)
        for (const row of rows) {
          expect(visibleWidth(row)).toBeLessThanOrEqual(width)
        }
        const a1Plain = stripTerminalSequences(rows[1] ?? '')
        expect(a1Plain).toContain('▓▓')
        expect(a1Plain).toContain('done · 03m')
        expect(a1Plain).not.toContain('STALL')
        expect(a1Plain).not.toContain('╳╳')

        const a2Plain = stripTerminalSequences(rows[2] ?? '')
        expect(a2Plain).toContain('╳╳')
        expect(a2Plain).toContain('pruned · 02m')
        expect(a2Plain).not.toContain('STALL')
      }
    }
  })

  it('pulses running worker gutters across Exposure Cadence frames while freezing non-running rows and supporting static fallback', () => {
    const state = makeTreeState()
    const expectedGlyphs = ['░▒', '▒▓', '▓▒', '▒░'] as const

    for (const opts of [
      { color: 'truecolor' as const, appearance: 'dark' as const },
      { color: 'truecolor' as const, appearance: 'light' as const },
      { color: 'none' as const, appearance: 'dark' as const },
    ]) {
      const theme = createExposureTheme(opts)
      const pane = new LineageTreePane(state, 'a1.1', theme, { onSelectAgent: () => {} }, true)

      for (let frame = 0; frame < expectedGlyphs.length; frame++) {
        pane.setCadenceFrame(frame)
        const rows = pane.list.render(60)
        for (const row of rows) {
          expect(visibleWidth(row)).toBeLessThanOrEqual(60)
          if (opts.color === 'none') {
            expect(row).not.toContain('\u001b[')
          }
        }
        const plain = rows.map(stripTerminalSequences)
        // a1 (sleeping) freezes on ░░
        expect(plain[0]).toContain('░░')
        // a1.1 (running) and a1.2 (running, leading) pulse on Exposure Cadence
        expect(plain[1]).toContain(expectedGlyphs[frame]!)
        expect(plain[2]).toContain(expectedGlyphs[frame]!)
        // a1.3 (pruned), a2 (stalled), a3 (failed), a4 (queued) stay frozen
        expect(plain[3]).toContain('╳╳')
        expect(plain[4]).toContain('╳╳')
        expect(plain[5]).toContain('╳╳')
        expect(plain[6]).toContain('··')
      }

      // Clearing cadenceFrame falls back cleanly to static ▒▒ / ▓▓
      pane.setCadenceFrame(undefined)
      const staticPlain = pane.list.render(60).map(stripTerminalSequences)
      expect(staticPlain[1]).toContain('▒▒')
      expect(staticPlain[2]).toContain('▓▓')
    }
  })

  it('shows subtle unread-mention @ indicator only on waiting (sleeping/queued) targeted rows across 60/90/140 cols and NO_COLOR', () => {
    const state: ExposureState = {
      ...makeTreeState(),
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Root lead',
          harness: 'agy',
          status: 'sleeping',
          ageLabel: '1m',
          unreadMentions: 1,
        },
        {
          id: 'a1',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Waiting peer with two mentions',
          harness: 'pi',
          status: 'queued',
          ageLabel: '2m',
          unreadMentions: 2,
        },
        {
          id: 'a2',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Running peer (no waiting badge)',
          harness: 'claude',
          status: 'running',
          ageLabel: '3m',
          unreadMentions: 3,
        },
        {
          id: 'a3',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Untargeted sleeping peer',
          harness: 'codex',
          status: 'sleeping',
          ageLabel: '4m',
        },
      ],
    }

    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const pane = new LineageTreePane(state, 'a0', theme, { onSelectAgent: () => {} })
      for (const width of [34, 60, 90, 140]) {
        const rows = pane.list.render(width)
        for (const row of rows) {
          expect(visibleWidth(row)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(row).not.toContain('\u001b[')
          }
        }
        const plain = rows.map(stripTerminalSequences)
        expect(plain[0]).toContain('@ sleep · 1m')
        expect(plain[1]).toContain('@2 queue · 2m')
        expect(plain[2]).not.toContain('@3')
        expect(plain[3]).not.toContain('@')
      }
    }
  })

  it('keeps @ / @N unread-mention badges on leading waiting agents and downgrades badge accent from FILTRATION to Z10 in readOnly and terminal states', () => {
    const baseState: ExposureState = {
      ...makeTreeState(),
      status: 'running',
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Leading sleeping coordinator',
          harness: 'agy',
          status: 'sleeping',
          isLeading: true,
          ageLabel: '2m',
          unreadMentions: 1,
        },
        {
          id: 'a1',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Leading queued proposer',
          harness: 'pi',
          status: 'queued',
          isLeading: true,
          ageLabel: '1m',
          unreadMentions: 3,
        },
        {
          id: 'a2',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Regular sleeping peer',
          harness: 'claude',
          status: 'sleeping',
          ageLabel: '4m',
          unreadMentions: 2,
        },
      ],
    }

    const colorTheme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const filtrationFg = colorTheme.fgAnsi('FILTRATION')
    const z10Fg = colorTheme.fgAnsi('Z10')

    // 1. Live running state: leading waiting rows still show @ / @3, accented with FILTRATION
    // Select 'a1' so 'a0' and 'a2' have no selection-bar FILTRATION marker
    const livePane = new LineageTreePane(baseState, 'a1', colorTheme, { onSelectAgent: () => {} })
    const liveRows = livePane.list.render(90)
    expect(stripTerminalSequences(liveRows[0] ?? '')).toContain('@ sleep · 2m')
    expect(stripTerminalSequences(liveRows[1] ?? '')).toContain('@3 queue · 1m')
    expect(stripTerminalSequences(liveRows[2] ?? '')).toContain('@2 sleep · 4m')
    expect(liveRows[0]).toContain(`${filtrationFg}\u001b[1m@\u001b[22m`)
    expect(liveRows[1]).toContain(`${filtrationFg}\u001b[1m@3\u001b[22m`)
    expect(liveRows[2]).toContain(`${filtrationFg}\u001b[1m@2\u001b[22m`)

    // 2. readOnly inspect state: badges remain visible but downgrade from FILTRATION to Z10
    const readOnlyPane = new LineageTreePane(
      { ...baseState, readOnly: true },
      undefined,
      colorTheme,
      { onSelectAgent: () => {} },
    )
    for (const width of [60, 90, 140]) {
      const rows = readOnlyPane.list.render(width)
      for (const row of rows) {
        expect(visibleWidth(row)).toBeLessThanOrEqual(width)
        expect(row).not.toContain(filtrationFg)
      }
      expect(stripTerminalSequences(rows[0] ?? '')).toContain('@ sleep · 2m')
      expect(stripTerminalSequences(rows[1] ?? '')).toContain('@3 queue · 1m')
      expect(stripTerminalSequences(rows[2] ?? '')).toContain('@2 sleep · 4m')
      expect(rows[0]).toContain(`${z10Fg}\u001b[1m@\u001b[22m`)
      expect(rows[1]).toContain(`${z10Fg}\u001b[1m@3\u001b[22m`)
      expect(rows[2]).toContain(`${z10Fg}\u001b[1m@2\u001b[22m`)
    }

    // 3. Terminal run status (completed): badges also downgrade to Z10 without FILTRATION
    const terminalPane = new LineageTreePane(
      { ...baseState, status: 'completed', readOnly: false },
      undefined,
      colorTheme,
      { onSelectAgent: () => {} },
    )
    const terminalRows = terminalPane.list.render(90)
    for (const row of terminalRows) {
      expect(row).not.toContain(filtrationFg)
    }
    expect(terminalRows[0]).toContain(`${z10Fg}\u001b[1m@\u001b[22m`)

    // 4. NO_COLOR preserves leading waiting badges with zero ANSI escapes
    const noColorPane = new LineageTreePane(
      { ...baseState, readOnly: true },
      undefined,
      createExposureTheme({ color: 'none' }),
      { onSelectAgent: () => {} },
    )
    const noColorRows = noColorPane.list.render(90)
    expect(noColorRows[0]).toContain('@ sleep · 2m')
    expect(noColorRows[1]).toContain('@3 queue · 1m')
    for (const row of noColorRows) {
      expect(row).not.toContain('\u001b[')
    }
  })

  it('renders subtle neutral [fals] and [syn] role markers (omitting default [exp]) across wide/medium/narrow/compact widths and Dark/Light/NO_COLOR, and blocks expand on falsifier', () => {
    expect(formatAgentRoleMarker({ depth: 0, specialization: 'falsifier' })).toBe('')
    expect(formatAgentRoleMarker({ depth: 1, specialization: 'falsifier' })).toBe('[fals]')
    expect(formatAgentRoleMarker({ depth: 1, specialization: 'synthesizer' })).toBe('[syn]')
    expect(formatAgentRoleMarker({ depth: 1, specialization: 'explorer' })).toBe('')
    expect(
      formatAgentRoleMarker({ depth: 1, specialization: 'explorer' }, { includeExplorer: true }),
    ).toBe('[exp]')

    const roleState: ExposureState = {
      ...makeTreeState(),
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Root lead coordinator',
          harness: 'agy',
          status: 'sleeping',
          ageLabel: '5m',
        },
        {
          id: 'a1',
          parentId: 'a0',
          depth: 1,
          specialization: 'explorer',
          hypothesis: 'Default explorer track',
          harness: 'pi',
          status: 'running',
          ageLabel: '4m',
        },
        {
          id: 'a2',
          parentId: 'a0',
          depth: 1,
          specialization: 'falsifier',
          turnBudget: 2,
          hypothesis: 'Repro auth expiry bypass',
          harness: 'claude',
          status: 'running',
          ageLabel: '2m',
        },
        {
          id: 'a3',
          parentId: 'a0',
          depth: 1,
          specialization: 'synthesizer',
          turnBudget: 4,
          hypothesis: 'Integrate verified fix and tests',
          harness: 'codex',
          status: 'sleeping',
          ageLabel: '1m',
        },
        {
          id: 'a4',
          parentId: 'a0',
          depth: 1,
          specialization: 'falsifier',
          hypothesis: 'Pruned falsifier attempt',
          harness: 'pi',
          status: 'pruned',
          ageLabel: '3m',
        },
      ],
    }

    expect(canExpandAgent(roleState, roleState.agents[1])).toBe(true)
    expect(canExpandAgent(roleState, roleState.agents[2])).toBe(false)
    expect(canExpandAgent(roleState, roleState.agents[3])).toBe(true)

    for (const themeOpts of [
      { color: 'truecolor' as const, appearance: 'dark' as const },
      { color: 'truecolor' as const, appearance: 'light' as const },
      { color: 'none' as const, appearance: 'dark' as const },
    ]) {
      const theme = createExposureTheme(themeOpts)
      const filtrationFg = theme.fgAnsi('FILTRATION')
      const pane = new LineageTreePane(
        roleState,
        undefined,
        theme,
        { onSelectAgent: () => {} },
        true,
      )

      for (const width of [34, 60, 90, 140]) {
        const rows = pane.list.render(width)
        for (const row of rows) {
          expect(visibleWidth(row)).toBeLessThanOrEqual(width)
          if (themeOpts.color === 'none') {
            expect(row).not.toContain('\u001b[')
          } else {
            // Unselected rows must keep role markers strictly neutral (zero FILTRATION magenta)
            expect(row).not.toContain(filtrationFg)
          }
        }
        const plain = rows.map(stripTerminalSequences)
        expect(plain[0]).not.toContain('[exp]')
        expect(plain[0]).not.toContain('[fals]')
        expect(plain[1]).not.toContain('[exp]')
        expect(plain[2]).toContain('a2 [fals]')
        expect(plain[3]).toContain('a3 [syn]')
        expect(plain[4]).toContain('a4 [fals]')
        if (width >= 60) {
          expect(plain[2]).toContain('[claude]')
          expect(plain[3]).toContain('[codex]')
        }
      }

      // Degenerate tiny widths never overflow
      for (const tinyWidth of [5, 8, 12]) {
        for (const row of pane.list.render(tinyWidth)) {
          expect(visibleWidth(row)).toBeLessThanOrEqual(tinyWidth)
        }
      }
    }
  })

  it('displays compact per-agent token counts at wide widths and omits them cleanly at compact widths', () => {
    const tokenState: ExposureState = {
      ...makeTreeState(),
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead orchestrator',
          harness: 'claude',
          status: 'sleeping',
          ageLabel: '12m',
          tokensIn: 30_000,
          tokensOut: 12_000,
          totalTokens: 42_000,
          costUsd: 0.42,
        },
        {
          id: 'a1',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Runaway branch investigation',
          harness: 'agy',
          status: 'running',
          ageLabel: '5m',
          tokensIn: 1_100_000,
          tokensOut: 150_000,
          totalTokens: 1_250_000,
          costUsd: 0,
        },
        {
          id: 'a2',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Fresh branch',
          harness: 'pi',
          status: 'queued',
          ageLabel: '0s',
        },
      ],
    }

    for (const themeOpts of [
      { color: 'truecolor' as const, appearance: 'dark' as const },
      { color: 'truecolor' as const, appearance: 'light' as const },
      { color: 'none' as const, appearance: 'dark' as const },
    ]) {
      const theme = createExposureTheme(themeOpts)
      const pane = new LineageTreePane(tokenState, 'a1', theme, { onSelectAgent: () => {} })

      // Wide left pane (50 cols at 140-col viewport) shows TOK column and per-agent token counts
      const wideHeader = pane.header.render(50).map(stripTerminalSequences).join('\n')
      expect(wideHeader).toContain('TOK · STATUS · AGE')
      const wideRows = pane.list.render(50)
      for (const line of wideRows) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(50)
      }
      const widePlain = wideRows.map(stripTerminalSequences)
      expect(widePlain[0]).toContain('42k · sleep · 12m')
      expect(widePlain[1]).toContain('1.25M · run · 5m')
      expect(widePlain[2]).not.toContain('0 · queue')

      // Medium compact left pane (34 cols) omits token counts to avoid squeezing hypotheses
      const compactRows = pane.list.render(34)
      for (const line of compactRows) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(34)
      }
      const compactPlain = compactRows.map(stripTerminalSequences)
      expect(compactPlain[0]).not.toContain('42k')
      expect(compactPlain[1]).not.toContain('1.25M')
    }
  })

  it('auto-hides finished child branches during live runs behind a restrained clickable summary row, protects live descendants, and defaults expanded on terminal/read-only runs', () => {
    const liveState: ExposureState = {
      ...makeTreeState(),
      status: 'running',
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead',
          harness: 'claude',
          status: 'sleeping',
          ageLabel: '12m',
        },
        {
          id: 'a1',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Completed parent with live child',
          harness: 'pi',
          status: 'completed',
          ageLabel: '10m',
        },
        {
          id: 'a1.1',
          parentId: 'a1',
          depth: 2,
          hypothesis: 'Live grandchild',
          harness: 'agy',
          status: 'running',
          ageLabel: '2m',
        },
        {
          id: 'a2',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Done explorer',
          harness: 'pi',
          status: 'completed',
          ageLabel: '8m',
        },
        {
          id: 'a3',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Pruned branch',
          harness: 'claude',
          status: 'pruned',
          ageLabel: '6m',
        },
        {
          id: 'a4',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Failed branch',
          harness: 'codex',
          status: 'failed',
          ageLabel: '4m',
        },
      ],
    }

    for (const themeOpts of [
      { color: 'truecolor' as const, appearance: 'dark' as const },
      { color: 'truecolor' as const, appearance: 'light' as const },
      { color: 'none' as const, appearance: 'dark' as const },
    ]) {
      const theme = createExposureTheme(themeOpts)
      const filtrationFg = theme.fgAnsi('FILTRATION')
      const pane = new LineageTreePane(liveState, 'a0', theme, { onSelectAgent: () => {} })

      // Collapsed by default during live run: a0, a1 (protected ancestor), a1.1 (live), plus summary row
      expect(pane.isShowingFinished()).toBe(false)
      expect(pane.getCollapsibleFinishedCount()).toBe(3)
      expect(pane.getHiddenFinishedCount()).toBe(3)
      expect(pane.list.getRows().map((r) => r.agent.id)).toEqual(['a0', 'a1', 'a1.1'])

      for (const width of [34, 60, 90, 140]) {
        const rows = pane.list.render(width)
        expect(rows).toHaveLength(4)
        for (const row of rows) {
          expect(visibleWidth(row)).toBeLessThanOrEqual(width)
          if (themeOpts.color === 'none') {
            expect(row).not.toContain('\u001b[')
          }
        }
        const summaryRow = rows[3] ?? ''
        expect(stripTerminalSequences(summaryRow)).toContain('▸ 3 finished · h show')
        if (themeOpts.color !== 'none') {
          expect(summaryRow).not.toContain(filtrationFg)
        }
      }

      // Clicking the summary row toggles expanded state
      const toggleRowIndex = pane.list.getFinishedToggleRowIndex()
      expect(toggleRowIndex).toBe(3)
      const clickResult = pane.scrollView.children[0]?.handleMouse?.({
        type: 'click',
        button: 'left',
        x: 4,
        y: toggleRowIndex!,
        screenX: 4,
        screenY: 6,
        width: 60,
        height: 10,
        shift: false,
        alt: false,
        ctrl: false,
        clickCount: 1,
      })
      expect(clickResult?.handled).toBe(true)
      expect(pane.isShowingFinished()).toBe(true)
      expect(pane.getHiddenFinishedCount()).toBe(0)
      expect(pane.list.getRows().map((r) => r.agent.id)).toEqual([
        'a0',
        'a1',
        'a1.1',
        'a2',
        'a3',
        'a4',
      ])

      const expandedRows = pane.list.render(60)
      expect(expandedRows).toHaveLength(7)
      expect(stripTerminalSequences(expandedRows[6] ?? '')).toContain('▾ 3 finished · h hide')
      if (themeOpts.color !== 'none') {
        expect(expandedRows[6]).not.toContain(filtrationFg)
      }

      // Tiny widths truncate cleanly without overflowing
      for (const tinyWidth of [1, 5, 12]) {
        for (const row of pane.list.render(tinyWidth)) {
          expect(visibleWidth(row)).toBeLessThanOrEqual(tinyWidth)
        }
      }
    }

    // Terminal and read-only runs default to showing all finished branches
    const theme = createExposureTheme({ color: 'none' })
    const terminalPane = new LineageTreePane({ ...liveState, status: 'completed' }, 'a0', theme, {
      onSelectAgent: () => {},
    })
    expect(terminalPane.isShowingFinished()).toBe(true)
    expect(terminalPane.list.render(60).at(-1)).toContain('▾ 3 finished · h hide')

    const readOnlyPane = new LineageTreePane({ ...liveState, readOnly: true }, 'a0', theme, {
      onSelectAgent: () => {},
    })
    expect(readOnlyPane.isShowingFinished()).toBe(true)
    expect(readOnlyPane.list.render(60).at(-1)).toContain('▾ 3 finished · h hide')

    // No phantom toggle row when a terminal branch only stays visible for a live child
    const ancestorOnlyPane = new LineageTreePane(
      { ...liveState, agents: liveState.agents.slice(0, 3) },
      'a0',
      theme,
      { onSelectAgent: () => {} },
    )
    expect(ancestorOnlyPane.getCollapsibleFinishedCount()).toBe(0)
    expect(ancestorOnlyPane.list.getFinishedToggleRowIndex()).toBeUndefined()
    expect(ancestorOnlyPane.list.render(60)).toHaveLength(3)
  })
})
