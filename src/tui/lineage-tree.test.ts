import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { LineageTreePane } from './lineage-tree'
import { createExposureTheme } from './theme'
import type { ExposureState } from './types'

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
        expect(headerPlain).toContain('LINEAGE')
        expect(headerPlain).toContain('ST · AGE')
      } else {
        expect(headerPlain).toContain('LINEAGE · LOAD HATCH')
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
    const pane = new LineageTreePane(longHypState, 'a1.2', theme, { onSelectAgent: () => {} })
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
      const pane = new LineageTreePane(completedState, 'a1', theme, { onSelectAgent: () => {} })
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
})
