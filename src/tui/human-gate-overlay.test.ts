import { colorToRgb, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { HumanGateOverlayComponent } from './human-gate-overlay'
import { createExposureTheme } from './theme'
import type { PromotionMode } from './types'

describe('HumanGateOverlayComponent', () => {
  it('renders repo and non-repo modes and dispatches a/s/e/b/Esc', () => {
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
    expect(repoOverlay.render(96).map(stripTerminalSequences).join('\n')).toContain(
      'Squash patch (.sprawl/runs/8f3a/result/winner.patch)',
    )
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

  it('keeps [a], [s], [e], and [Esc] Dismiss untruncated at minWidth 54 in both color and NO_COLOR', () => {
    for (const color of ['none', 'truecolor'] as const) {
      const theme = createExposureTheme({ color })
      const overlay = new HumanGateOverlayComponent(
        {
          proposalId: 'p4',
          agentId: 'a1.2',
          harness: 'agy',
          depth: 1,
          activeSiblingCount: 2,
          activeOtherAgentCount: 3,
          summary: 'Warp-aligned KV gather eliminates L2 bank conflicts.',
          deltaLabel: '+33.6%',
          criticVerdict: 'approved',
          criticNotes: 'Verified clean.',
          diffStats: { filesChanged: 2, insertions: 84, deletions: 12, files: ['src/kv.cu'] },
        },
        '8f3a',
        'repo',
        theme,
        { onAccept: () => {}, onSteer: () => {}, onExpand: () => {}, onClose: () => {} },
      )

      const lines54 = overlay.render(54)
      for (const line of lines54) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(54)
      }
      const actionLine54 = stripTerminalSequences(lines54[lines54.length - 2] ?? '')
      expect(actionLine54).toContain('Accept')
      expect(actionLine54).toContain('Revise')
      expect(actionLine54).toContain('Expand')
      expect(actionLine54).toContain('[Esc] Dismiss')
      expect(actionLine54).not.toContain('…')

      if (color === 'none') {
        expect(actionLine54).toContain('[a] Accept')
        expect(actionLine54).toContain('[s] Revise')
        expect(actionLine54).toContain('[e] Expand')
      }

      // 90-col terminal (overlayWidth 72, innerWidth 68) keeps Accept & Finish AND [b] branch/patch visible in both truecolor and NO_COLOR
      const lines72 = overlay.render(72)
      for (const line of lines72) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(72)
      }
      const actionLine72 = stripTerminalSequences(lines72[lines72.length - 2] ?? '')
      expect(actionLine72).toContain('Accept & Finish')
      expect(actionLine72).toContain('Revise')
      expect(actionLine72).toContain('Expand')
      expect(actionLine72).toContain('branch')
      expect(actionLine72).toContain('[Esc] Dismiss')
      if (color === 'none') {
        expect(actionLine72).toContain('[b] branch')
      }

      // 140-col terminal (overlayWidth 112, innerWidth 108) displays full verbose action labels
      const lines112 = overlay.render(112)
      for (const line of lines112) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(112)
      }
      const actionLine112 = stripTerminalSequences(lines112[lines112.length - 2] ?? '')
      expect(actionLine112).toContain('Accept & Finish Run')
      expect(actionLine112).toContain('Request Revision')
      expect(actionLine112).toContain('Expand More')
      expect(actionLine112).toContain('[Esc] Dismiss (Keep Running)')

      // Mid-tight overlay (width 62, innerWidth 58) in NO_COLOR prefers compactActionsWithPromo over dropping [b]
      const lines62 = overlay.render(62)
      for (const line of lines62) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(62)
      }
      const actionLine62 = stripTerminalSequences(lines62[lines62.length - 2] ?? '')
      expect(actionLine62).toContain('Accept')
      expect(actionLine62).toContain('branch')
      if (color === 'none') {
        expect(actionLine62).toContain('[b] branch')
      }

      // Toggle b -> patch remains visible at 90-col overlay width in both truecolor and NO_COLOR
      overlay.handleInput('b')
      const toggled72 = stripTerminalSequences(overlay.render(72)[lines72.length - 2] ?? '')
      expect(toggled72).toContain('patch')
      if (color === 'none') {
        expect(toggled72).toContain('[b] patch')
      }
    }
  })

  it('displays ROOT SYNTHESIS vs SUB-BRANCH scope, active sibling count, and explicit stop-agent warning above actions', () => {
    const theme = createExposureTheme({ color: 'truecolor' })

    const rootOverlay = new HumanGateOverlayComponent(
      {
        proposalId: 'p-root',
        agentId: 'a0',
        harness: 'claude',
        depth: 0,
        isRootSynthesis: true,
        activeSiblingCount: 0,
        activeOtherAgentCount: 0,
        summary: 'Complete synthesized answer across all tracks.',
        criticVerdict: 'approved',
        criticNotes: 'Verified complete.',
      },
      'run-root',
      'non-repo',
      theme,
      { onAccept: () => {}, onSteer: () => {}, onExpand: () => {}, onClose: () => {} },
    )
    const rootPlain = rootOverlay.render(108).map(stripTerminalSequences).join('\n')
    expect(rootPlain).toContain('ROOT SYNTHESIS · a0')
    expect(rootPlain).toContain('Accepting ends the run and promotes this solution.')
    expect(rootPlain).not.toContain('stops 0 active')

    const subOverlay = new HumanGateOverlayComponent(
      {
        proposalId: 'p-sub',
        agentId: 'a1',
        harness: 'agy',
        depth: 1,
        isRootSynthesis: false,
        activeSiblingCount: 2,
        activeOtherAgentCount: 3,
        summary: 'Narrow sub-branch proposal.',
        criticVerdict: 'approved',
        criticNotes: 'Verified sub-branch.',
      },
      'run-sub',
      'non-repo',
      createExposureTheme({ color: 'none' }),
      { onAccept: () => {}, onSteer: () => {}, onExpand: () => {}, onClose: () => {} },
    )
    const subLines = subOverlay.render(90)
    const subPlain = subLines.map(stripTerminalSequences).join('\n')
    expect(subPlain).toContain('SUB-BRANCH · a1 (depth 1)')
    expect(subPlain).toContain('Active siblings: 2')
    expect(subPlain).toContain('Accepting ends the run and stops 3 active agents')
    expect(stripTerminalSequences(subLines[subLines.length - 3] ?? '')).toContain(
      'Accepting ends the run and stops 3 active agents',
    )
  })

  it('preserves [b] branch/patch toggle on the footer divider at 60 cols (width 54) in NO_COLOR with 24-char run IDs in both non-scrolling and scrolling modes', () => {
    const theme = createExposureTheme({ color: 'none' })
    const fullRunId = 'run-20261230-171713-7325'

    // 1. Non-scrolling overlay (no maxHeight cap) at 60-col terminal minWidth=54
    const nonScrolling = new HumanGateOverlayComponent(
      {
        proposalId: 'p4',
        agentId: 'a1.2',
        harness: 'agy',
        summary: 'Warp-aligned KV gather eliminates L2 bank conflicts.',
        deltaLabel: '+33.6%',
        criticVerdict: 'approved',
        criticNotes: 'Verified clean.',
        diffStats: { filesChanged: 2, insertions: 84, deletions: 12, files: ['src/kv.cu'] },
      },
      fullRunId,
      'repo',
      theme,
      { onAccept: () => {}, onSteer: () => {}, onExpand: () => {}, onClose: () => {} },
    )

    const branchLines = nonScrolling.render(54)
    for (const line of branchLines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(54)
    }
    const branchFooterDivider = branchLines[branchLines.length - 4] ?? ''
    const branchActionsRow = branchLines[branchLines.length - 2] ?? ''
    expect(branchFooterDivider).toContain('[b] branch')
    expect(branchActionsRow).toContain('[a] Accept')
    expect(branchActionsRow).toContain('[s] Revise')
    expect(branchActionsRow).toContain('[e] Expand')
    expect(branchActionsRow).toContain('[Esc] Dismiss')

    // Toggle to patch mode -> footer divider updates to [b] patch even when body path truncates
    nonScrolling.handleInput('b')
    const patchLines = nonScrolling.render(54)
    for (const line of patchLines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(54)
    }
    expect(patchLines[patchLines.length - 4] ?? '').toContain('[b] patch')

    // 2. Scrolling overlay at width 54 preserves both [b] toggle and directional j/k scroll indicator on divider
    const scrolling = new HumanGateOverlayComponent(
      {
        proposalId: 'p4',
        agentId: 'a1.2',
        harness: 'agy',
        summary: 'Warp-aligned KV gather eliminates L2 bank conflicts.',
        deltaLabel: '+33.6%',
        criticVerdict: 'approved',
        criticNotes: 'Verified clean.',
        diffStats: {
          filesChanged: 6,
          insertions: 210,
          deletions: 34,
          files: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts'],
        },
        keyFindings: ['Finding 1', 'Finding 2', 'Finding 3'],
      },
      fullRunId,
      'repo',
      theme,
      { onAccept: () => {}, onSteer: () => {}, onExpand: () => {}, onClose: () => {} },
      () => 14,
    )

    const scrollBranch = scrolling.render(54)
    expect(scrollBranch.length).toBeLessThanOrEqual(14)
    for (const line of scrollBranch) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(54)
    }
    const scrollDividerBranch = scrollBranch[scrollBranch.length - 4] ?? ''
    expect(scrollDividerBranch).toContain('[b] branch')
    expect(scrollDividerBranch).toContain('·↓ j/k 1-')

    scrolling.handleInput('j')
    const scrollMid = scrolling.render(54)
    expect(scrollMid[scrollMid.length - 4] ?? '').toContain('↑↓ j/k 2-')

    scrolling.handleInput('b')
    const scrollPatch = scrolling.render(54)
    expect(scrollPatch[scrollPatch.length - 4] ?? '').toContain('[b] patch')
    expect(scrollPatch[scrollPatch.length - 4] ?? '').toContain('j/k 2-')
  })

  it('caches lines and pins header/footer actions within maxHeight with body scrolling', () => {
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
    // Sharp 0px Exposure Record Z4 sheet framed by Z5 hairlines (zero rounded corners or FILTRATION border)
    expect(plainFirst[0]).toMatch(/^─+$/)
    expect(plainFirst[plainFirst.length - 1]).toMatch(/^─+$/)
    expect(plainFirst.join('\n')).not.toContain('╭')
    expect(plainFirst.join('\n')).not.toContain('╰')
    const { r, g, b } = colorToRgb(theme.colors.FILTRATION)
    const filtrationRgb = `${String(r)};${String(g)};${String(b)}`
    expect(first[0]).not.toContain(filtrationRgb)
    expect(first[first.length - 1]).not.toContain(filtrationRgb)
    expect(first[1]).toContain(filtrationRgb)

    expect(plainFirst.join('\n')).toContain('FILTER · GATE')
    expect(plainFirst[plainFirst.length - 2]).toContain('Accept & Finish')
    expect(plainFirst[plainFirst.length - 2]).toContain('Revise')
    expect(plainFirst[plainFirst.length - 2]).toContain('Expand')
    expect(plainFirst[plainFirst.length - 2]).toContain('[Esc] Dismiss')
    // Sticky promotion mode remains visible even when body is scrolled above the fold
    expect(plainFirst.slice(-4).join('\n')).toContain('branch')

    // Scrolling updates scrollOffset and invalidates cache
    overlay.handleInput('j')
    expect(overlay.getScrollOffset()).toBe(1)
    const scrolled = overlay.render(72)
    expect(scrolled).not.toBe(first)
    expect(scrolled.length).toBeLessThanOrEqual(maxHeight)
    expect(stripTerminalSequences(scrolled[scrolled.length - 2] ?? '')).toContain('Accept & Finish')

    // Mouse wheel scrolls body and Home/End jump cleanly
    const wheelDown = overlay.handleMouse({
      type: 'wheel',
      button: 'none',
      wheelDelta: 1,
      x: 5,
      y: 5,
      screenX: 5,
      screenY: 5,
      width: 72,
      height: maxHeight,
      shift: false,
      alt: false,
      ctrl: false,
      clickCount: 0,
    })
    expect(wheelDown?.handled).toBe(true)
    expect(overlay.getScrollOffset()).toBeGreaterThan(1)
    overlay.handleInput('g')
    expect(overlay.getScrollOffset()).toBe(0)
    overlay.handleInput('G')
    expect(overlay.getScrollOffset()).toBeGreaterThan(0)

    // Toggling b updates sticky footer promotion mode to patch
    overlay.handleInput('b')
    const toggledPlain = overlay.render(72).map(stripTerminalSequences)
    expect(toggledPlain.slice(-4).join('\n')).toContain('patch')

    // Explicit invalidate() forces fresh render
    overlay.invalidate()
    expect(overlay.render(72)).not.toBe(scrolled)

    // Very short maxHeight still preserves actions row
    maxHeight = 2
    const tiny = overlay.render(72).map(stripTerminalSequences)
    expect(tiny).toHaveLength(2)
    expect(tiny.join('\n')).toContain('Accept & Finish')
  })

  it('enforces visibleWidth(line) <= width on tiny widths', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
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
      for (const line of overlay.render(width)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
    }
  })

  it('keeps agent ID and harness visible at narrow 54-col width, avoids Active siblings: 0 on ROOT SYNTHESIS, and never emits [Esc] Esc', () => {
    for (const appearance of ['dark', 'light'] as const) {
      const theme = createExposureTheme({ color: 'truecolor', appearance })
      const overlay = new HumanGateOverlayComponent(
        {
          proposalId: 'prop-4',
          agentId: 'a0',
          harness: 'agy',
          depth: 0,
          isRootSynthesis: true,
          activeSiblingCount: 0,
          activeOtherAgentCount: 2,
          deltaLabel: '+33.6%',
          summary: 'Adopt warp-aligned gather.',
          criticVerdict: 'approved',
          criticNotes: 'Verified clean.',
          diffStats: { filesChanged: 3, insertions: 100, deletions: 20, files: ['src/kv.cu'] },
        },
        'run-8f3a',
        'repo',
        theme,
        { onAccept: () => {}, onSteer: () => {}, onExpand: () => {}, onClose: () => {} },
        () => 19,
      )

      const lines = overlay.render(54)
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(54)
      }
      const headerPlain = stripTerminalSequences(lines[1] ?? '')
      expect(headerPlain).toContain('a0')
      expect(headerPlain).toContain('[agy]')
      expect(headerPlain).not.toContain('ROOT SYNTHESIS · …')

      const allPlain = lines.map(stripTerminalSequences).join('\n')
      expect(allPlain).toContain('ROOT SYNTHESIS · a0')
      expect(allPlain).toContain('Active child branches: 2')
      expect(allPlain).not.toContain('Active siblings: 0')
      expect(allPlain).not.toContain('[Esc] Esc')
    }
  })
})
