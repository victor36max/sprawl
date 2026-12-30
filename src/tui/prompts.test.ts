import {
  CURSOR_MARKER,
  renderFakeCursor,
  stripTerminalSequences,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import {
  BottomActionRailComponent,
  HumanGateOverlayComponent,
  PruneConfirmBarComponent,
  SteerDockComponent,
} from './prompts'
import { createExposureTheme } from './theme'
import type { ExposureState, PromotionMode, SteerTarget } from './types'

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

describe('Docked prompts, Bottom Action Rail, and Human Gate Overlay', () => {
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

    const overlay = new HumanGateOverlayComponent(
      {
        proposalId: 'p4',
        agentId: 'a1.2',
        harness: 'agy',
        summary: 'Warp-aligned KV gather eliminates L2 bank conflicts.',
        criticVerdict: 'approved',
        criticNotes: 'Verified clean.',
        diffStats: { filesChanged: 2, insertions: 10, deletions: 4, files: ['src/kv.cu'] },
      },
      '8f3a',
      'repo',
      theme,
      { onAccept: () => {}, onSteer: () => {}, onExpand: () => {}, onClose: () => {} },
      () => 10,
    )

    for (const width of [1, 2, 4, 8, 20]) {
      for (const component of [dock, pruneBar, rail, overlay]) {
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

  it('renders HumanGateOverlayComponent for repo and non-repo modes and dispatches a/s/e/b/Esc', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const accepted: Array<{ id: string; mode: PromotionMode }> = []
    const steered: string[] = []
    const expanded: string[] = []
    let closed = 0

    const repoOverlay = new HumanGateOverlayComponent(
      {
        proposalId: 'p4',
        agentId: 'a1.2',
        harness: 'agy',
        summary: 'Warp-aligned KV gather eliminates L2 bank conflicts.',
        deltaLabel: '+33.6%',
        criticVerdict: 'approved',
        criticNotes: 'Zero regressions observed across 32k prompts.',
        diffStats: { filesChanged: 3, insertions: 142, deletions: 28, files: ['src/kv.cu'] },
        keyFindings: ['128B warp stride eliminates bank conflicts'],
      },
      '8f3a',
      'repo',
      theme,
      {
        onAccept: (id, mode) => accepted.push({ id, mode }),
        onSteer: (id) => steered.push(id),
        onExpand: (id) => expanded.push(id),
        onClose: () => {
          closed += 1
        },
      },
    )

    const lines = repoOverlay.render(76)
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(76)
    }
    const plain = lines.map(stripTerminalSequences).join('\n')
    expect(plain).toContain('FILTER · GATE')
    expect(plain).toContain('CRITIC APPROVED')
    expect(plain).toContain('3 files +142/-28')
    expect(plain).toContain('Branch (sprawl/8f3a)')

    // Toggle promotion mode to patch and accept
    repoOverlay.handleInput('b')
    expect(repoOverlay.getPromotionMode()).toBe('patch')
    repoOverlay.handleInput('a')
    repoOverlay.handleInput('s')
    repoOverlay.handleInput('e')
    repoOverlay.handleInput('\u001b')

    expect(accepted).toEqual([{ id: 'p4', mode: 'patch' }])
    expect(steered).toEqual(['p4'])
    expect(expanded).toEqual(['p4'])
    expect(closed).toBe(1)

    // Non-repo mode renders artifacts list
    const nonRepoOverlay = new HumanGateOverlayComponent(
      {
        proposalId: 'p5',
        agentId: 'a2',
        harness: 'pi',
        summary: 'Architecture comparison report',
        criticVerdict: 'approved',
        criticNotes: 'Well-cited synthesis.',
        artifacts: ['shared/report.md', 'shared/matrix.csv'],
      },
      '9c1b',
      'non-repo',
      createExposureTheme({ color: 'none' }),
      {
        onAccept: () => {},
        onSteer: () => {},
        onExpand: () => {},
        onClose: () => {},
      },
    )
    const nonRepoText = nonRepoOverlay.render(64).join('\n')
    expect(nonRepoText).toContain('ARTIFACTS')
    expect(nonRepoText).toContain('shared/report.md')
  })

  it('caches HumanGateOverlayComponent lines and pins header/footer actions within maxHeight with body scrolling', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    let maxHeight = 16
    const overlay = new HumanGateOverlayComponent(
      {
        proposalId: 'p4',
        agentId: 'a1.2',
        harness: 'agy',
        summary:
          'Warp-aligned block-table gather eliminates L2 bank conflicts across 32k context prompts.',
        deltaLabel: '+33.6%',
        criticVerdict: 'approved',
        criticNotes: 'Zero regressions across decode and prefill benchmarks.',
        diffStats: {
          filesChanged: 6,
          insertions: 310,
          deletions: 44,
          files: [
            'src/kernels/kv_gather.cu',
            'src/kernels/kv_index.cu',
            'src/kernels/fp8_dequant.cu',
            'src/runtime/scheduler.ts',
            'src/runtime/cache_table.ts',
            'src/runtime/cache_table.test.ts',
          ],
        },
        keyFindings: [
          '128B warp stride eliminates bank conflicts',
          'Fused FP8 dequantization hides memory latency',
          'Zero register spill at 64 concurrent requests',
          'Passes deterministic parity check against reference',
        ],
      },
      '8f3a',
      'repo',
      theme,
      { onAccept: () => {}, onSteer: () => {}, onExpand: () => {}, onClose: () => {} },
      () => maxHeight,
    )

    const first = overlay.render(72)
    expect(overlay.render(72)).toBe(first)
    expect(first.length).toBeLessThanOrEqual(maxHeight)
    for (const line of first) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(72)
    }

    const plainFirst = first.map(stripTerminalSequences)
    expect(plainFirst[0]).toContain('╭')
    expect(plainFirst.join('\n')).toContain('FILTER · GATE')
    expect(plainFirst[plainFirst.length - 2]).toContain('Accept & Promote')
    expect(plainFirst[plainFirst.length - 2]).toContain('Steer')
    expect(plainFirst[plainFirst.length - 2]).toContain('Expand')
    expect(plainFirst[plainFirst.length - 2]).toContain('[Esc] Back')
    expect(plainFirst[plainFirst.length - 1]).toContain('╰')

    // Scrolling updates scrollOffset and invalidates cache
    overlay.handleInput('j')
    expect(overlay.getScrollOffset()).toBe(1)
    const scrolled = overlay.render(72)
    expect(scrolled).not.toBe(first)
    expect(scrolled.length).toBeLessThanOrEqual(maxHeight)
    expect(stripTerminalSequences(scrolled[scrolled.length - 2] ?? '')).toContain(
      'Accept & Promote',
    )

    // Explicit invalidate() forces fresh render
    overlay.invalidate()
    expect(overlay.render(72)).not.toBe(scrolled)

    // Very short maxHeight still preserves actions row
    maxHeight = 2
    const tiny = overlay.render(72).map(stripTerminalSequences)
    expect(tiny).toHaveLength(2)
    expect(tiny.join('\n')).toContain('Accept & Promote')
  })
})
