import {
  colorToRgb,
  stripTerminalSequences,
  type TuiMouseEvent,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import {
  buildFallbackDiffPeekData,
  type DiffPeekData,
  DiffPeekOverlayComponent,
} from './diff-overlay'
import { createExposureTheme } from './theme'
import type { ExposureState } from './types'

function makeMouse(
  x: number,
  y: number,
  type: TuiMouseEvent['type'] = 'click',
  extra: Partial<TuiMouseEvent> = {},
): TuiMouseEvent {
  return {
    type,
    button: type === 'wheel' ? 'none' : 'left',
    x,
    y,
    screenX: x,
    screenY: y,
    width: 90,
    height: 20,
    shift: false,
    alt: false,
    ctrl: false,
    ...extra,
  }
}

function makeSamplePatchData(overrides: Partial<DiffPeekData> = {}): DiffPeekData {
  return {
    agentId: 'a1',
    agentLabel: 'a1 (codex)',
    workspaceMode: 'worktree',
    kind: 'patch',
    summary: {
      filesChanged: 2,
      insertions: 14,
      deletions: 3,
      baseCommit: 'abc1234',
      headCommit: 'def5678',
    },
    files: [
      { path: 'src/cache/shield.ts', status: 'modified', insertions: 10, deletions: 3 },
      { path: 'src/cache/shield.test.ts', status: 'created', insertions: 4, deletions: 0 },
    ],
    patch: [
      'diff --git a/src/cache/shield.ts b/src/cache/shield.ts',
      'index 1111111..2222222 100644',
      '--- a/src/cache/shield.ts',
      '+++ b/src/cache/shield.ts',
      '@@ -1,6 +1,13 @@ export function coalesce() {',
      ' export function coalesce(key: string) {',
      '-  return fetchOrigin(key)',
      '-  // old retry path',
      '-  // removed',
      '+  const inflight = map.get(key)',
      '+  if (inflight) {',
      '+    return inflight',
      '+  }',
      '+  const promise = fetchOrigin(key)',
      '+  map.set(key, promise)',
      '+  return promise',
      ' }',
      'diff --git a/src/cache/shield.test.ts b/src/cache/shield.test.ts',
      'new file mode 100644',
      'index 0000000..3333333',
      '--- /dev/null',
      '+++ b/src/cache/shield.test.ts',
      '@@ -0,0 +1,4 @@',
      '+import { expect, it } from "vitest"',
      '+it("coalesces concurrent requests", () => {',
      '+  expect(true).toBe(true)',
      '+})',
      '\\ No newline at end of file',
    ].join('\n'),
    ...overrides,
  }
}

describe('DiffPeekOverlayComponent', () => {
  it('renders file summary and unified diff cleanly across 60/90/140 cols in Dark, Light, and NO_COLOR without rainbow ANSI or rounded corners', () => {
    const data = makeSamplePatchData({ isDeliverable: true })

    for (const [color, appearance] of [
      ['truecolor', 'dark'],
      ['truecolor', 'light'],
      ['none', 'dark'],
    ] as const) {
      const theme = createExposureTheme({ color, appearance })
      const overlay = new DiffPeekOverlayComponent(data, theme, { onClose: () => {} }, () => 30)

      for (const width of [60, 90, 140]) {
        const lines = overlay.render(width)
        expect(lines.length).toBeGreaterThan(8)
        expect(lines.length).toBeLessThanOrEqual(30)
        // Cached by reference when state & dimensions are unchanged
        expect(overlay.render(width)).toBe(lines)

        const plain = lines.map(stripTerminalSequences).join('\n')
        expect(plain).toContain('DIFF')
        expect(plain).toContain('Deliverable')
        expect(plain).toContain('a1 (codex)')
        expect(plain).toContain('FILES CHANGED')
        expect(plain).toContain('src/cache/shield.ts')
        expect(plain).toContain('diff --git a/src/cache/shield.ts')
        expect(plain).toContain('+  const inflight = map.get(key)')
        expect(plain).toContain('-  return fetchOrigin(key)')
        expect(plain).toContain('[Esc/d/q] Close')

        // Sharp 0px Exposure Record frame: zero rounded corners
        expect(plain).not.toContain('╭')
        expect(plain).not.toContain('╮')
        expect(plain).not.toContain('╰')
        expect(plain).not.toContain('╯')

        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          } else {
            // Zero rainbow standard red/green ANSI SGR codes
            const esc = String.fromCharCode(27)
            for (const code of ['31m', '32m', '91m', '92m', '41m', '42m']) {
              expect(line).not.toContain(`${esc}[${code}`)
            }
          }
        }

        if (color === 'truecolor') {
          // Strict Exposure Record: zero FILTRATION accent on read-only diff peek chrome
          const { r, g, b } = colorToRgb(theme.colors.FILTRATION)
          const filtrationRgb = `${String(r)};${String(g)};${String(b)}`
          expect(lines.join('\n')).not.toContain(filtrationRgb)
        }
      }
    }
  })

  it('renders truncation banner and full file summary cleanly when giant diffs are truncated', () => {
    const manyFiles = Array.from({ length: 45 }, (_, idx) => ({
      path: `src/module-${String(idx + 1).padStart(2, '0')}.ts`,
      status: 'modified' as const,
      insertions: 5,
      deletions: 1,
    }))
    const data = makeSamplePatchData({
      summary: { filesChanged: 45, insertions: 225, deletions: 45 },
      files: manyFiles,
      truncated: true,
      shownBytes: 128 * 1024,
      totalBytes: 512 * 1024,
      fallbackSource: 'winner-patch',
    })
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const overlay = new DiffPeekOverlayComponent(data, theme, { onClose: () => {} }, () => 80)

    const lines = overlay.render(90)
    const plain = lines.map(stripTerminalSequences).join('\n')
    expect(plain).toContain('45 files')
    expect(plain).toContain('saved winner.patch')
    expect(plain).toContain('… +5 more files')
    expect(plain).toContain('TRUNCATED')
    expect(plain).toContain('128 KB of 512 KB shown')
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(90)
    }
  })

  it('renders sandbox file previews with line numbers, binary notices, and truncation metadata', () => {
    const data: DiffPeekData = {
      agentId: 'a2',
      agentLabel: 'a2 (claude)',
      workspaceMode: 'sandbox',
      kind: 'sandbox',
      summary: { filesChanged: 3 },
      files: [
        { path: 'notes/memo.md', status: 'created', sizeBytes: 120, lineCount: 3, isBinary: false },
        {
          path: 'data/bench.csv',
          status: 'modified',
          sizeBytes: 42,
          lineCount: 2,
          isBinary: false,
        },
        {
          path: 'assets/chart.png',
          status: 'created',
          sizeBytes: 4096,
          lineCount: null,
          isBinary: true,
        },
      ],
      sandboxPreviews: [
        {
          path: 'notes/memo.md',
          status: 'created',
          content: '# Memo\n\nLine two content\nLine three',
          truncated: false,
          totalBytes: 38,
        },
        {
          path: 'data/bench.csv',
          status: 'modified',
          content: 'metric,value\nlatency,12ms',
          truncated: true,
          totalBytes: 2048,
        },
      ],
      skippedBinaryPaths: ['assets/chart.png'],
      truncated: true,
      shownBytes: 64,
    }

    const theme = createExposureTheme({ color: 'truecolor', appearance: 'light' })
    const overlay = new DiffPeekOverlayComponent(data, theme, { onClose: () => {} }, () => 40)
    const lines = overlay.render(90)
    const plain = lines.map(stripTerminalSequences).join('\n')

    expect(plain).toContain('sandbox · 3f')
    expect(plain).toContain('notes/memo.md')
    expect(plain).toContain('assets/chart.png')
    expect(plain).toContain('Binary files omitted from preview: assets/chart.png')
    expect(plain).toContain('FILE · notes/memo.md [CREATED')
    expect(plain).toContain('1 │ # Memo')
    expect(plain).toContain('FILE · data/bench.csv [MODIFIED')
    expect(plain).toContain('… preview truncated (2 KB total)')
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(90)
    }
  })

  it('renders graceful notices for loading, empty, shared, unavailable, and error states', () => {
    const theme = createExposureTheme({ color: 'none' })
    const overlay = new DiffPeekOverlayComponent(
      { targetLabel: 'a1 (agy)' },
      theme,
      { onClose: () => {} },
      () => 20,
    )
    expect(overlay.render(80).join('\n')).toContain(
      'Inspecting read-only workspace changes for a1 (agy)',
    )

    overlay.setData({
      agentId: 'a1',
      agentLabel: 'a1 (agy)',
      workspaceMode: 'worktree',
      kind: 'empty',
      files: [],
    })
    expect(overlay.render(80).join('\n')).toContain('NO WORKSPACE CHANGES')

    overlay.setData({
      agentId: 'a1',
      agentLabel: 'a1 (agy)',
      workspaceMode: 'shared',
      kind: 'shared',
      files: [],
    })
    const sharedText = overlay.render(80).join('\n')
    expect(sharedText).toContain('SHARED WORKSPACE MODE')
    expect(sharedText).toContain('git diff')

    overlay.setData({
      agentId: 'a1',
      agentLabel: 'a1 (agy)',
      workspaceMode: 'worktree',
      kind: 'unavailable',
      files: [],
      notice: 'Worktree already cleaned up.',
    })
    expect(overlay.render(80).join('\n')).toContain('Worktree already cleaned up.')

    overlay.setError('git diff timed out')
    const errText = overlay.render(80).join('\n')
    expect(errText).toContain('DIFF INSPECTION UNAVAILABLE')
    expect(errText).toContain('git diff timed out')
  })

  it('supports keyboard scrolling (j/k, Up/Down, PgUp/PgDn, g/G), mouse wheel scrolling, dismissal (Esc/d/q/click Close), and never captures drag-to-copy', () => {
    const longHunkLines = Array.from(
      { length: 80 },
      (_, idx) => `+const line${String(idx)} = ${String(idx)}`,
    )
    const data = makeSamplePatchData({
      patch: [
        'diff --git a/src/long.ts b/src/long.ts',
        '--- a/src/long.ts',
        '+++ b/src/long.ts',
        '@@ -1,1 +1,80 @@',
        ...longHunkLines,
      ].join('\n'),
    })

    let closed = 0
    let resetSelectionCalls = 0
    const theme = createExposureTheme({ color: 'truecolor' })
    const overlay = new DiffPeekOverlayComponent(
      data,
      theme,
      {
        onResetTextSelection: () => {
          resetSelectionCalls += 1
        },
        onClose: () => {
          closed += 1
        },
      },
      () => 16,
    )

    const initialLines = overlay.render(90)
    expect(initialLines).toHaveLength(16)
    expect(overlay.getScrollOffset()).toBe(0)
    expect(overlay.getMaxScrollOffset()).toBeGreaterThan(20)

    // j / k / Up / Down
    overlay.handleInput('j')
    expect(overlay.getScrollOffset()).toBe(1)
    overlay.handleInput('\u001b[B')
    expect(overlay.getScrollOffset()).toBe(2)
    overlay.handleInput('k')
    expect(overlay.getScrollOffset()).toBe(1)
    overlay.handleInput('\u001b[A')
    expect(overlay.getScrollOffset()).toBe(0)

    // PgDn / PgUp / G / g
    overlay.handleInput('\u001b[6~')
    const afterPgDn = overlay.getScrollOffset()
    expect(afterPgDn).toBeGreaterThan(5)
    overlay.handleInput('\u001b[5~')
    expect(overlay.getScrollOffset()).toBe(0)
    overlay.handleInput('G')
    expect(overlay.getScrollOffset()).toBe(overlay.getMaxScrollOffset())
    overlay.handleInput('g')
    expect(overlay.getScrollOffset()).toBe(0)

    // Mouse wheel scrolls without capture
    const wheelDown = overlay.handleMouse(makeMouse(10, 5, 'wheel', { wheelDelta: 4 }))
    expect(wheelDown?.handled).toBe(true)
    expect(wheelDown?.capture).toBeUndefined()
    expect(overlay.getScrollOffset()).toBe(4)

    const wheelUp = overlay.handleMouse(makeMouse(10, 5, 'wheel', { wheelDelta: -2 }))
    expect(wheelUp?.handled).toBe(true)
    expect(overlay.getScrollOffset()).toBe(2)

    // press / drag / release / move are NEVER handled or captured so native drag-to-copy works
    expect(overlay.handleMouse(makeMouse(10, 5, 'press'))).toBeUndefined()
    expect(overlay.handleMouse(makeMouse(15, 5, 'drag'))).toBeUndefined()
    expect(overlay.handleMouse(makeMouse(20, 5, 'release'))).toBeUndefined()
    expect(overlay.handleMouse(makeMouse(20, 5, 'move'))).toBeUndefined()

    // Clicking inside body does not close overlay
    expect(overlay.handleMouse(makeMouse(10, 5, 'click'))).toBeUndefined()
    expect(closed).toBe(0)

    // Clicking footer PgDn / PgUp / Close works cleanly
    const rendered = overlay.render(90)
    const footerRowIdx = rendered.length - 2
    const footerPlain = stripTerminalSequences(rendered[footerRowIdx] ?? '')
    const pgDnCol = footerPlain.indexOf('PgDn')
    expect(pgDnCol).toBeGreaterThan(0)
    expect(overlay.handleMouse(makeMouse(pgDnCol + 1, footerRowIdx, 'click'))?.handled).toBe(true)
    expect(overlay.getScrollOffset()).toBeGreaterThan(2)

    const closeCol = footerPlain.indexOf('[Esc/d/q] Close')
    expect(closeCol).toBeGreaterThan(0)
    expect(overlay.handleMouse(makeMouse(closeCol + 2, footerRowIdx, 'click'))?.handled).toBe(true)
    expect(closed).toBe(1)

    // Esc, d, q all dismiss cleanly
    overlay.handleInput('\u001b')
    overlay.handleInput('d')
    overlay.handleInput('q')
    expect(closed).toBe(4)
    expect(resetSelectionCalls).toBe(4)
  })

  it('builds clean fallback DiffPeekData for shared vs non-shared modes and handles tiny widths safely', () => {
    const baseState: ExposureState = {
      runId: 'run-fallback',
      mode: 'repo',
      status: 'running',
      branchFactor: 2,
      activeSlots: 1,
      maxConcurrent: 4,
      totalNodes: 1,
      maxAgents: 8,
      currentDepth: 0,
      maxDepth: 2,
      elapsedLabel: '00m 10s',
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead',
          harness: 'claude',
          profileName: 'claude-lead',
          status: 'running',
          ageLabel: '10s',
        },
      ],
      channelMessages: [],
      findings: [],
      deadEnds: [],
      streamEntries: [],
      settings: {
        workspaceMode: 'shared',
        sandbox: false,
        activePoolNames: ['claude-lead'],
      },
    }

    const sharedFallback = buildFallbackDiffPeekData(baseState, { agentId: 'a0' })
    expect(sharedFallback.kind).toBe('shared')
    expect(sharedFallback.agentLabel).toBe('a0 (claude-lead)')

    // Read-only inspect state without settings still classifies workspaceMode: 'shared' accurately
    const { settings: _omitted, ...withoutSettings } = baseState
    const readOnlySharedFallback = buildFallbackDiffPeekData(
      { ...withoutSettings, workspaceMode: 'shared', readOnly: true, canInspectDiff: false },
      { agentId: 'a0', isDeliverable: true },
    )
    expect(readOnlySharedFallback.kind).toBe('shared')
    expect(readOnlySharedFallback.workspaceMode).toBe('shared')

    const worktreeFallback = buildFallbackDiffPeekData(
      { ...baseState, settings: { ...baseState.settings!, workspaceMode: 'worktree' } },
      { agentId: 'a0', isDeliverable: true },
    )
    expect(worktreeFallback.kind).toBe('unavailable')
    expect(worktreeFallback.isDeliverable).toBe(true)

    const theme = createExposureTheme({ color: 'truecolor' })
    const overlay = new DiffPeekOverlayComponent(
      makeSamplePatchData(),
      theme,
      { onClose: () => {} },
      () => 8,
    )
    for (const width of [4, 10, 24]) {
      for (const line of overlay.render(width)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
    }
  })

  it('strips raw ANSI escape sequences and C0/C1 control characters from diff patches, sandbox previews, file paths, and notices', () => {
    const esc = String.fromCharCode(27)
    const bel = String.fromCharCode(7)
    const c1Csi = String.fromCharCode(0x9b)
    const redAnsi = `${esc}[31m`
    const resetAnsi = `${esc}[0m`
    const clearScreenAnsi = `${esc}[2J`
    const oscTitle = `${esc}]0;injected-title${bel}`
    const oscLinkOpen = `${esc}]8;;https://example.invalid${esc}\\`
    const oscLinkClose = `${esc}]8;;${esc}\\`

    const patchData = makeSamplePatchData({
      agentLabel: `a1 (${redAnsi}evil${resetAnsi})`,
      notice: `Note ${clearScreenAnsi}with ${oscTitle}safe text`,
      files: [
        {
          path: `src/${redAnsi}ansi${resetAnsi}/file.ts`,
          status: 'modified',
          insertions: 2,
          deletions: 1,
        },
      ],
      patch: [
        `diff --git a/src/file.ts b/src/${redAnsi}file.ts${resetAnsi}`,
        '--- a/src/file.ts',
        '+++ b/src/file.ts',
        '@@ -1,2 +1,3 @@',
        `-${redAnsi}old red${resetAnsi}`,
        `+${clearScreenAnsi}new clear ${oscTitle}${oscLinkOpen}link${oscLinkClose}`,
        `+raw ${bel}bell and ${c1Csi}2J control`,
      ].join('\n'),
    })

    const sandboxData: DiffPeekData = {
      agentId: 'a2',
      agentLabel: 'a2 (pi)',
      workspaceMode: 'sandbox',
      kind: 'sandbox',
      summary: { filesChanged: 1 },
      files: [{ path: `notes/${clearScreenAnsi}memo.md`, status: 'created', sizeBytes: 32 }],
      sandboxPreviews: [
        {
          path: `notes/${clearScreenAnsi}memo.md`,
          status: 'created',
          content: `${redAnsi}rainbow${resetAnsi} ${clearScreenAnsi}wipe ${oscTitle}ok`,
          truncated: false,
          totalBytes: 32,
        },
      ],
    }

    for (const [color, appearance] of [
      ['truecolor', 'dark'],
      ['truecolor', 'light'],
      ['none', 'dark'],
    ] as const) {
      const theme = createExposureTheme({ color, appearance })
      for (const dataset of [patchData, sandboxData]) {
        const overlay = new DiffPeekOverlayComponent(
          dataset,
          theme,
          { onClose: () => {} },
          () => 30,
        )
        const lines = overlay.render(90)
        const joined = lines.join('\n')

        expect(joined).not.toContain(clearScreenAnsi)
        expect(joined).not.toContain(redAnsi)
        expect(joined).not.toContain(`${esc}]0;`)
        expect(joined).not.toContain(`${esc}]8;`)
        expect(joined).not.toContain(bel)
        expect(joined).not.toContain(c1Csi)
        if (color === 'none') {
          expect(joined).not.toContain(esc)
        }

        const plain = lines.map(stripTerminalSequences).join('\n')
        if (dataset.kind === 'patch') {
          expect(plain).toContain('+new clear link')
          expect(plain).toContain('-old red')
          expect(plain).not.toContain('injected-title')
        } else {
          expect(plain).toContain('rainbow wipe ok')
          expect(plain).not.toContain('injected-title')
        }
      }
    }
  })

  it('caches resolved scrollable body layout across unchanged renders and scroll ticks without rebuilding body lines', () => {
    const longHunkLines = Array.from(
      { length: 80 },
      (_, idx) => `+const row${String(idx)} = ${String(idx)}`,
    )
    const rawPatch = [
      'diff --git a/src/cache-test.ts b/src/cache-test.ts',
      '--- a/src/cache-test.ts',
      '+++ b/src/cache-test.ts',
      '@@ -1,1 +1,80 @@',
      ...longHunkLines,
    ].join('\n')

    let patchReads = 0
    const baseData = makeSamplePatchData({ patch: rawPatch })
    const trackedData: DiffPeekData = {
      ...baseData,
      get patch() {
        patchReads += 1
        return rawPatch
      },
    }

    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const overlay = new DiffPeekOverlayComponent(
      trackedData,
      theme,
      { onClose: () => {} },
      () => 16,
    )

    // Initial render computes scrollable body layout once (probe + scrollbar-adjusted content width)
    const firstFrame = overlay.render(90)
    const readsAfterInitial = patchReads
    expect(readsAfterInitial).toBeGreaterThan(0)
    expect(readsAfterInitial).toBeLessThanOrEqual(2)

    // Unchanged no-op render hits cachedFrameKey immediately without recomputing body lines
    const sameFrame = overlay.render(90)
    expect(sameFrame).toBe(firstFrame)
    expect(patchReads).toBe(readsAfterInitial)

    // Scrolling via keyboard and mouse wheel reuses cached body lines without rebuilding
    overlay.handleInput('j')
    const afterDown = overlay.render(90)
    expect(afterDown).not.toBe(firstFrame)
    expect(patchReads).toBe(readsAfterInitial)

    overlay.handleInput('\u001b[6~')
    const afterPgDn = overlay.render(90)
    expect(afterPgDn.map(stripTerminalSequences).join('\n')).not.toBe(
      firstFrame.map(stripTerminalSequences).join('\n'),
    )
    expect(patchReads).toBe(readsAfterInitial)

    overlay.handleMouse(makeMouse(10, 5, 'wheel', { wheelDelta: 5 }))
    overlay.render(90)
    expect(patchReads).toBe(readsAfterInitial)

    overlay.handleInput('G')
    overlay.render(90)
    expect(patchReads).toBe(readsAfterInitial)

    overlay.handleInput('g')
    overlay.render(90)
    expect(patchReads).toBe(readsAfterInitial)

    // Width resize invalidates body layout cache and rebuilds for new width
    overlay.render(120)
    expect(patchReads).toBeGreaterThan(readsAfterInitial)
  })
})
