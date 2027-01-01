import { stripTerminalSequences, TuiAltScreen, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { InspectorPane } from './inspector'
import { createExposureTheme } from './theme'
import type { ExposureState, NarrowPane } from './types'
import { VirtualTerminal } from './virtual-terminal'

function makeInspectorState(overrides: Partial<ExposureState> = {}): ExposureState {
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
        id: 'a1.2',
        parentId: 'a1',
        depth: 1,
        hypothesis: 'Warp-aligned KV gather',
        harness: 'agy',
        status: 'running',
        isLeading: true,
        ageLabel: '21m',
        scopedChannelId: 'ch-a1',
      },
      {
        id: 'a3',
        parentId: null,
        depth: 0,
        hypothesis: 'Broken SIMD kernel',
        harness: 'codex',
        status: 'failed',
        errorReason: 'SIGKILL (exit 137) while compiling kernel',
        ageLabel: '5m',
      },
    ],
    channelMessages: [
      {
        id: 1,
        channelKind: 'scoped',
        channelId: 'ch-a1',
        agentId: 'a1.2',
        senderLabel: 'a1.2',
        harness: 'agy',
        badge: 'SCOPED',
        title: 'Synced warp stride alignment',
        body: 'Aligned KV block-table gather to 128B warp boundaries to eliminate L2 bank conflicts across 32k context prompts without adding register pressure.',
        createdAt: '2026-12-30T10:00:00.000Z',
        ageLabel: '2m ago',
      },
    ],
    findings: [
      {
        id: 2,
        channelKind: 'findings',
        agentId: 'a1.2',
        senderLabel: 'a1.2',
        harness: 'agy',
        badge: 'RECORD #p4',
        statusTag: 'VERIFIED BY a0',
        highlighted: true,
        title: 'Warp-aligned block-table gather eliminates L2 bank conflicts',
        body: '128B warp-strided KV index lookup reduces prefill stall cycles by 31% on 32k context prompts and cleanly composes with FP8 dequantization across decode waves.',
        createdAt: '2026-12-30T10:05:00.000Z',
      },
    ],
    deadEnds: [
      {
        id: 3,
        channelKind: 'dead_ends',
        agentId: 'a1.3',
        senderLabel: 'a1.3',
        harness: 'claude',
        badge: 'DEAD END',
        statusTag: 'PRUNED BY a1 · 11m ago',
        isConflict: true,
        title: 'Static slab pool regressed p99 latency at 64 concurrent requests',
        body: 'Refuted by benchmark profiling; fixed slab allocator causes severe tail queueing.',
        createdAt: '2026-12-30T10:02:00.000Z',
      },
    ],
    streamEntries: [
      {
        id: 's1',
        agentId: 'a1.2',
        timestamp: '10:04:12',
        kind: 'tool',
        text: 'propose_solution --summary "Warp-aligned KV gather"',
      },
      {
        id: 's2',
        agentId: 'a3',
        timestamp: '10:04:30',
        kind: 'error',
        text: 'fatal error: out of memory',
      },
    ],
    ...overrides,
  }
}

describe('InspectorPane', () => {
  it('renders all 4 tabs, glyph legend, 72ch prose measure, and click-to-switch tabs within width', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const state = makeInspectorState()
    const clicks: NarrowPane[] = []
    const pane = new InspectorPane(
      state,
      state.agents[0],
      'findings',
      { channel: 2, findings: 5, deadEnds: 3, stream: 0 },
      theme,
      { onSelectPane: (tab) => clicks.push(tab) },
      'wide',
    )

    for (const width of [90, 55]) {
      const tabLines = pane.tabBar.render(width)
      expect(tabLines).toHaveLength(2)
      for (const line of tabLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }

      const views = [
        pane.channelView.render(width),
        pane.findingsView.render(width),
        pane.deadEndsView.render(width),
        pane.streamView.render(width),
      ]
      for (const lines of views) {
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
      }
    }

    // Findings body renders glyph legend, caps prose width at 72ch, and caches by (state, width)
    const findingsFirst = pane.findingsView.render(120)
    expect(pane.findingsView.render(120)).toBe(findingsFirst)
    const findingsPlain = findingsFirst.map(stripTerminalSequences)
    expect(findingsPlain[0]).toContain('STATUS:')
    expect(findingsPlain[0]).toContain('dead end')
    expect(findingsPlain.join('\n')).toContain('RECORD #p4')
    const proseLines = findingsPlain.filter((line) => line.includes('128B warp-strided'))
    expect(proseLines.length).toBeGreaterThan(0)
    for (const line of proseLines) {
      expect(line.trim().length).toBeLessThanOrEqual(76)
    }

    // Click on tab 3 in tab bar
    pane.tabBar.render(90)
    const tabLine = stripTerminalSequences(pane.tabBar.render(90)[0] ?? '')
    const col3 = tabLine.indexOf('[3]')
    expect(col3).toBeGreaterThan(0)
    expect(pane.tabBar.getTabAtColumn(col3 + 1)).toBe('dead-ends')

    const clickResult = pane.container.children[0]?.handleMouse?.({
      type: 'click',
      button: 'left',
      x: col3 + 1,
      y: 0,
      screenX: col3 + 1,
      screenY: 2,
      width: 90,
      height: 2,
      shift: false,
      alt: false,
      ctrl: false,
      clickCount: 1,
    })
    expect(clickResult?.handled).toBe(true)
    expect(clicks).toEqual(['dead-ends'])
  })

  it('scrolls #findings smoothly inside findingsScroll across long finding lists', () => {
    const theme = createExposureTheme({ color: 'none' })
    const manyFindings = Array.from({ length: 12 }, (_, index) => ({
      id: 100 + index,
      channelKind: 'findings' as const,
      agentId: 'a1.2',
      senderLabel: 'a1.2',
      harness: 'agy',
      badge: `FINDING #f${String(index + 1)}`,
      title: `Breakthrough number ${String(index + 1)}`,
      body: `Detailed explanation for finding #f${String(index + 1)} verifying scroll retention.`,
      createdAt: '2026-12-30T10:05:00.000Z',
    }))
    const state = makeInspectorState({ findings: manyFindings })
    const pane = new InspectorPane(
      state,
      state.agents[0],
      'findings',
      { channel: 0, findings: 0, deadEnds: 0, stream: 0 },
      theme,
      { onSelectPane: () => {} },
      'wide',
    )

    const terminal = new VirtualTerminal({ columns: 80, rows: 14 })
    const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false })
    tui.setLayoutRoot(pane.container)
    tui.start()
    tui.renderNow()

    const initialLines = tui.getScreenLines().map(stripTerminalSequences)
    expect(initialLines[2]).toContain('STATUS:')
    expect(initialLines.join('\n')).toContain('FINDING #f1')

    // Scroll #findings down so FINDING #f1 leaves the viewport and later findings appear
    pane.findingsScroll.scrollTo(20)
    tui.renderNow()
    const scrolledLines = tui.getScreenLines().map(stripTerminalSequences)
    expect(scrolledLines.join('\n')).not.toContain('FINDING #f1')
    expect(scrolledLines.join('\n')).toContain('FINDING #f')
    tui.stop({ preserveScreen: true })
  })

  it('renders instructional empty states when booting and driver error banner on failed agent', () => {
    const theme = createExposureTheme({ color: 'none' })
    const emptyState = makeInspectorState({
      channelMessages: [],
      findings: [],
      deadEnds: [],
      streamEntries: [],
    })
    const pane = new InspectorPane(
      emptyState,
      emptyState.agents[1],
      'stream',
      { channel: 0, findings: 0, deadEnds: 0, stream: 0 },
      theme,
      { onSelectPane: () => {} },
      'narrow',
    )

    const channelOut = pane.channelView.render(60).join(' ').replace(/\s+/g, ' ')
    expect(channelOut).toContain('Conversation with a0')
    expect(channelOut).toContain('Type below to talk directly')
    expect(pane.findingsView.render(60).join('\n')).toContain('No verified #findings yet')
    expect(pane.deadEndsView.render(60).join('\n')).toContain('No #dead-ends recorded')
    const streamOut = pane.streamView.render(60).join('\n')
    expect(streamOut).toContain('╳╳ FAIL')
    expect(streamOut).toContain('SIGKILL (exit 137)')
    expect(pane.tabBar.render(60)[0]).toContain('[0] Tree')
  })

  it('uses compact tab labels on Medium (80-109 cols) and Wide tab labels whenever they fit on Wide (>=110 cols)', () => {
    const theme = createExposureTheme({ color: 'none' })
    const state = makeInspectorState()
    const unread = { channel: 2, findings: 5, deadEnds: 3, stream: 4 }

    const mediumPane = new InspectorPane(
      state,
      state.agents[0],
      'findings',
      unread,
      theme,
      { onSelectPane: () => {} },
      'medium',
    )

    // Medium terminal widths 80, 95, 100, 109 give right-pane widths 45, 60, 65, 74
    for (const rightPaneWidth of [45, 60, 65, 74]) {
      const tabLines = mediumPane.tabBar.render(rightPaneWidth)
      const tabRow = tabLines[0] ?? ''
      expect(visibleWidth(tabRow)).toBeLessThanOrEqual(rightPaneWidth)
      expect(tabRow).toContain('[1] Chat·2')
      expect(tabRow).toContain('[2] Find·5')
      expect(tabRow).toContain('[3] Dead·3')
      expect(tabRow).toContain('[4] Log·4')

      const col4 = tabRow.indexOf('[4]')
      expect(col4).toBeGreaterThan(0)
      expect(mediumPane.tabBar.getTabAtColumn(col4 + 1)).toBe('stream')
    }

    // Wide terminal widths 110 (right=69) and 120 (right=76) keep Wide tab labels
    const widePane = new InspectorPane(
      state,
      state.agents[0],
      'findings',
      unread,
      theme,
      { onSelectPane: () => {} },
      'wide',
    )
    for (const rightPaneWidth of [69, 76, 89]) {
      const tabRow = widePane.tabBar.render(rightPaneWidth)[0] ?? ''
      expect(visibleWidth(tabRow)).toBeLessThanOrEqual(rightPaneWidth)
      expect(tabRow).toContain('[1] Chat (2)')
      expect(tabRow).toContain('[2] #findings (5)')
      expect(tabRow).toContain('[3] #dead-ends (3)')
      expect(tabRow).toContain('[4] Stream (4)')
    }

    // Falls back to compact only when Wide labels genuinely exceed available width
    const fallbackRow = widePane.tabBar.render(50)[0] ?? ''
    expect(visibleWidth(fallbackRow)).toBeLessThanOrEqual(50)
    expect(fallbackRow).toContain('[1] Chat·2')
  })

  it('never exceeds width on tiny widths across all inspector views', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const populatedState = makeInspectorState()
    const emptyState = makeInspectorState({
      channelMessages: [],
      findings: [],
      deadEnds: [],
      streamEntries: [],
    })

    for (const state of [populatedState, emptyState]) {
      const pane = new InspectorPane(
        state,
        state.agents[0],
        'channel',
        { channel: 1, findings: 2, deadEnds: 3, stream: 4 },
        theme,
        { onSelectPane: () => {} },
        'wide',
      )
      for (const width of [1, 4, 8, 11]) {
        for (const view of [
          pane.tabBar,
          pane.channelView,
          pane.findingsView,
          pane.deadEndsView,
          pane.streamView,
        ]) {
          for (const line of view.render(width)) {
            expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          }
        }
      }
    }
  })

  it('shows live cross-tab counts in empty [1] Channel view across 60/90/140 cols and NO_COLOR, and keeps clean copy when all tabs are empty', () => {
    const sevenFindings = Array.from({ length: 7 }, (_, i) => ({
      id: 10 + i,
      channelKind: 'findings' as const,
      agentId: 'a1',
      senderLabel: 'a1',
      body: `Finding ${String(i + 1)}`,
      createdAt: '2026-12-30T10:00:00.000Z',
    }))
    const twoDeadEnds = Array.from({ length: 2 }, (_, i) => ({
      id: 30 + i,
      channelKind: 'dead_ends' as const,
      agentId: 'a2',
      senderLabel: 'a2',
      body: `Dead end ${String(i + 1)}`,
      createdAt: '2026-12-30T10:01:00.000Z',
    }))
    const rootAgent = {
      id: 'a1',
      parentId: null,
      depth: 0,
      hypothesis: 'Root empirical synthesis',
      harness: 'agy',
      status: 'running' as const,
      ageLabel: '2m',
      scopedChannelId: 'ch-root',
      scopedChannelName: '#root',
    }
    const childAgent = {
      id: 'a1.1',
      parentId: 'a1',
      depth: 1,
      hypothesis: 'Child cohort branch',
      harness: 'pi',
      status: 'running' as const,
      ageLabel: '1m',
      scopedChannelId: 'ch-cohort-a1',
      scopedChannelName: '#cohort-a1',
    }

    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })

      // 1. Both #findings (7) and #dead-ends (2) populated while [1] Channel is empty
      const populatedOtherTabs = makeInspectorState({
        agents: [rootAgent, childAgent],
        channelMessages: [],
        findings: sevenFindings,
        deadEnds: twoDeadEnds,
      })
      const paneBoth = new InspectorPane(
        populatedOtherTabs,
        rootAgent,
        'channel',
        { channel: 0, findings: 7, deadEnds: 2, stream: 0 },
        theme,
        { onSelectPane: () => {} },
        'wide',
      )
      for (const width of [60, 90, 140]) {
        const rendered = paneBoth.channelView.render(width)
        for (const line of rendered) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const plain = rendered.map(stripTerminalSequences).join(' ').replace(/\s+/g, ' ')
        expect(plain).toContain('Conversation with a0')
        expect(plain).toContain('Swarm activity recorded: 7 in [2] #findings, 2 in [3] #dead-ends.')
        expect(plain).toContain('Type below to talk directly')
        if (color === 'none') {
          expect(rendered.join('\n')).not.toContain('\x1b[')
        }
      }

      // 2. Child agent with only #findings populated shows single cross-tab count
      const findingsOnlyState = makeInspectorState({
        agents: [rootAgent, childAgent],
        channelMessages: [],
        findings: sevenFindings.slice(0, 3),
        deadEnds: [],
      })
      paneBoth.channelView.setState(findingsOnlyState, childAgent)
      for (const width of [60, 90, 140]) {
        const rendered = paneBoth.channelView.render(width)
        for (const line of rendered) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const childPlain = rendered.map(stripTerminalSequences).join(' ').replace(/\s+/g, ' ')
        expect(childPlain).toContain('Swarm activity recorded: 3 in [2] #findings.')
        expect(childPlain).not.toContain('[3] #dead-ends')
        if (color === 'none') {
          expect(rendered.join('\n')).not.toContain('\x1b[')
        }
      }

      // 3. Only #dead-ends populated shows single #dead-ends count
      const deadEndsOnlyState = makeInspectorState({
        agents: [rootAgent, childAgent],
        channelMessages: [],
        findings: [],
        deadEnds: twoDeadEnds,
      })
      paneBoth.channelView.setState(deadEndsOnlyState, rootAgent)
      for (const width of [60, 90, 140]) {
        const rendered = paneBoth.channelView.render(width)
        for (const line of rendered) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const deadPlain = rendered.map(stripTerminalSequences).join(' ').replace(/\s+/g, ' ')
        expect(deadPlain).toContain('Swarm activity recorded: 2 in [3] #dead-ends.')
        expect(deadPlain).not.toContain('[2] #findings')
        if (color === 'none') {
          expect(rendered.join('\n')).not.toContain('\x1b[')
        }
      }

      // 4. #global (selectedAgent === undefined) keeps unified chat empty copy
      paneBoth.channelView.setState(populatedOtherTabs, undefined)
      for (const width of [60, 90, 140]) {
        const rendered = paneBoth.channelView.render(width)
        for (const line of rendered) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const globalPopulatedPlain = rendered
          .map(stripTerminalSequences)
          .join(' ')
          .replace(/\s+/g, ' ')
        expect(globalPopulatedPlain).toContain(
          'Swarm activity recorded: 7 in [2] #findings, 2 in [3] #dead-ends.',
        )
        expect(globalPopulatedPlain).toContain('Type below to talk directly')
        if (color === 'none') {
          expect(rendered.join('\n')).not.toContain('\x1b[')
        }
      }

      // 5. All tabs empty keeps clean instructional copy with zero cross-tab clutter
      const allEmptyState = makeInspectorState({
        agents: [rootAgent, childAgent],
        channelMessages: [],
        findings: [],
        deadEnds: [],
      })
      paneBoth.channelView.setState(allEmptyState, rootAgent)
      for (const width of [60, 90, 140]) {
        const rendered = paneBoth.channelView.render(width)
        for (const line of rendered) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const plain = rendered.map(stripTerminalSequences).join(' ').replace(/\s+/g, ' ')
        expect(plain).toContain('Conversation with a0')
        expect(plain).toContain('Type below to talk directly')
        expect(plain).not.toContain('[2] #findings')
        expect(plain).not.toContain('[3] #dead-ends')
      }

      paneBoth.channelView.setState(allEmptyState, undefined)
      for (const width of [60, 90, 140]) {
        const rendered = paneBoth.channelView.render(width)
        for (const line of rendered) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const globalEmptyPlain = rendered.map(stripTerminalSequences).join(' ').replace(/\s+/g, ' ')
        expect(globalEmptyPlain).toContain('Conversation with a0')
        expect(globalEmptyPlain).toContain('Type below to talk directly')
        expect(globalEmptyPlain).not.toContain('[2] #findings')
        expect(globalEmptyPlain).not.toContain('[3] #dead-ends')
        if (color === 'none') {
          expect(rendered.join('\n')).not.toContain('\x1b[')
        }
      }
    }
  })

  it('pins Stream and Channel header strips above follow-end ScrollViews and matches Result footer tab ranges to viewport mode', () => {
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'light' })
    const longStream = Array.from({ length: 30 }, (_, idx) => ({
      id: `st-${String(idx)}`,
      agentId: 'a1.2',
      timestamp: '10:05:00',
      kind: 'output' as const,
      eventKind: 'assistant_text' as const,
      turnNumber: idx + 1,
      text: `Streaming step ${String(idx + 1)} verified output line.`,
    }))
    const longChannel = Array.from({ length: 15 }, (_, idx) => ({
      id: 200 + idx,
      channelKind: 'scoped' as const,
      channelId: 'ch-a1',
      agentId: 'a1.2',
      senderLabel: 'a1.2',
      harness: 'agy',
      badge: `MSG #${String(idx + 1)}`,
      body: `Scoped message body ${String(idx + 1)} verifying pinned header.`,
      createdAt: '2026-12-30T10:05:00.000Z',
    }))
    const state = makeInspectorState({
      status: 'completed',
      streamEntries: longStream,
      channelMessages: longChannel,
      completion: {
        outcome: 'completed',
        winnerAgentId: 'a1.2',
        winnerSummary: 'Done.',
        resumeCommand: 'sprawl resume 8f3a',
      },
    })

    // Stream header stays pinned on row 2 even when streamScroll follows end of 30+ lines
    const splitPane = new InspectorPane(
      state,
      state.agents[0],
      'stream',
      { channel: 0, findings: 0, deadEnds: 0, stream: 0 },
      theme,
      { onSelectPane: () => {} },
      'wide',
    )
    const term = new VirtualTerminal({ columns: 80, rows: 14 })
    const tui = new TuiAltScreen(term, false, undefined, { mouse: false })
    tui.setLayoutRoot(splitPane.container)
    tui.start()
    tui.renderNow()
    const streamScreen = tui.getScreenLines().map(stripTerminalSequences)
    expect(streamScreen[2]).toContain('STREAM · a1.2')
    expect(streamScreen[2]).toContain('Compact')
    expect(streamScreen.join('\n')).toContain('Streaming step 30')

    // Chat header stays pinned on row 2 even when channelScroll follows end
    splitPane.update(state, state.agents[0], 'channel', {
      channel: 0,
      findings: 0,
      deadEnds: 0,
      stream: 0,
    })
    tui.renderNow()
    const channelScreen = tui.getScreenLines().map(stripTerminalSequences)
    expect(channelScreen[2]).toContain('CHAT · a0')
    expect(channelScreen.join('\n')).toContain('Scoped message body 15')
    tui.stop({ preserveScreen: true })

    // ResultFooterStripComponent matches split ('wide'/'medium' -> [1-4]) vs narrow ([0-4])
    const splitFooterPlain = stripTerminalSequences(splitPane.resultFooter.render(55)[0] ?? '')
    expect(splitFooterPlain).toContain('[1-4]')
    expect(splitFooterPlain).not.toContain('[0-4]')

    const narrowPane = new InspectorPane(
      state,
      state.agents[0],
      'result',
      { channel: 0, findings: 0, deadEnds: 0, stream: 0 },
      theme,
      { onSelectPane: () => {} },
      'narrow',
    )
    const narrowFooterPlain = stripTerminalSequences(narrowPane.resultFooter.render(60)[0] ?? '')
    expect(narrowFooterPlain).toContain('[0-4]')
  })

  it('pins Stream live activity footer and renders inline Channel working row while running, hiding both when settled', () => {
    let now = 5_000_000
    const runningLead = {
      id: 'a0',
      parentId: null,
      depth: 0,
      hypothesis: 'Root lead',
      harness: 'pi',
      status: 'running' as const,
      ageLabel: '18s',
      scopedChannelId: 'ch-root',
      scopedChannelName: '#root',
      liveActivity: {
        phase: 'tool' as const,
        toolName: 'bash',
        toolTarget: 'bun test',
        phaseStartedAtMs: now - 11_000,
        runningSinceMs: now - 18_000,
      },
    }
    const longStream = Array.from({ length: 24 }, (_, idx) => ({
      id: `st-live-${String(idx)}`,
      agentId: 'a0',
      timestamp: '10:05:00',
      kind: 'output' as const,
      eventKind: 'assistant_text' as const,
      turnNumber: idx + 1,
      text: `Live turn line ${String(idx + 1)}`,
    }))
    const followUpMessage = {
      id: 42,
      channelKind: 'scoped' as const,
      channelId: 'ch-root',
      agentId: null,
      senderLabel: 'human',
      badge: 'FOLLOW-UP',
      body: 'Double check edge cases.',
      createdAt: '2026-12-30T10:05:00.000Z',
    }
    const activeState = makeInspectorState({
      status: 'running',
      agents: [runningLead],
      channelMessages: [followUpMessage],
      streamEntries: longStream,
    })

    for (const opts of [
      { color: 'truecolor' as const, appearance: 'dark' as const },
      { color: 'truecolor' as const, appearance: 'light' as const },
      { color: 'none' as const, appearance: 'dark' as const },
    ]) {
      const theme = createExposureTheme(opts)
      const pane = new InspectorPane(
        activeState,
        runningLead,
        'stream',
        { channel: 0, findings: 0, deadEnds: 0, stream: 0 },
        theme,
        { onSelectPane: () => {}, nowMs: () => now },
        'wide',
      )

      // 1. Pinned bottom activity footer in [4] Stream across 60/90/140 cols
      for (const cols of [60, 90, 140]) {
        const term = new VirtualTerminal({ columns: cols, rows: 14 })
        const tui = new TuiAltScreen(term, false, undefined, { mouse: false })
        tui.setLayoutRoot(pane.container)
        tui.start()
        tui.renderNow()
        const screen = tui.getScreenLines()
        for (const line of screen) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(cols)
          if (opts.color === 'none') {
            expect(line).not.toContain('\u001b[38;')
            expect(line).not.toContain('\u001b[48;')
          }
        }
        if (opts.color === 'none') {
          expect(pane.streamActivityFooter.render(cols).join('\n')).not.toContain('\u001b[')
        }
        const plainLines = screen.map(stripTerminalSequences)
        expect(plainLines[plainLines.length - 1]).toContain('▓ Running bash (bun test) · 11s')
        tui.stop({ preserveScreen: true })
      }

      // 2. Inline working acknowledgment at bottom of [1] Channel right after FOLLOW-UP
      pane.update(activeState, runningLead, 'channel', {
        channel: 0,
        findings: 0,
        deadEnds: 0,
        stream: 0,
      })
      for (const width of [60, 90, 140]) {
        const channelLines = pane.channelView.render(width)
        for (const line of channelLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (opts.color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
        const channelPlain = channelLines.map(stripTerminalSequences).join('\n')
        expect(channelPlain).toContain('Double check edge cases.')
        expect(channelPlain).toContain('▒ a0 [pi] working · 18s · [4] Stream to watch live')
      }

      // 3. Advancing clock updates elapsed seconds cleanly via refreshLiveActivity()
      now += 2_000
      expect(pane.refreshLiveActivity()).toBe(true)
      expect(pane.channelView.render(90).map(stripTerminalSequences).join('\n')).toContain(
        '▒ a0 [pi] working · 20s · [4] Stream to watch live',
      )
      now -= 2_000

      // 4. Settling agent hides both Stream footer and Channel working row
      const settledLead = { ...runningLead, status: 'completed' as const }
      const settledState = makeInspectorState({
        status: 'completed',
        agents: [settledLead],
        channelMessages: [followUpMessage],
        streamEntries: longStream,
      })
      pane.update(settledState, settledLead, 'channel', {
        channel: 0,
        findings: 0,
        deadEnds: 0,
        stream: 0,
      })
      expect(pane.streamActivityFooter.isVisible()).toBe(false)
      expect(pane.channelView.render(90).map(stripTerminalSequences).join('\n')).not.toContain(
        'working ·',
      )
    }
  })

  it('makes [4] Stream clickable in Channel live working strip and forwards Stream toggle and Result footer actions', () => {
    const now = 1_735_689_620_000
    const runningLead = {
      id: 'a0',
      parentId: null,
      depth: 0,
      hypothesis: 'Lead orchestrator',
      harness: 'pi',
      status: 'running' as const,
      ageLabel: '10s',
      liveActivity: {
        phase: 'thinking' as const,
        phaseStartedAtMs: now - 5_000,
        runningSinceMs: now - 10_000,
      },
    }
    const state = makeInspectorState({
      status: 'running',
      agents: [runningLead],
      channelMessages: [],
      streamEntries: [],
    })
    const selectedPanes: string[] = []
    let verboseToggles = 0
    const resultActions: string[] = []
    const pane = new InspectorPane(
      state,
      runningLead,
      'channel',
      { channel: 0, findings: 0, deadEnds: 0, stream: 0 },
      createExposureTheme({ color: 'truecolor' }),
      {
        onSelectPane: (next) => selectedPanes.push(next),
        onToggleStreamVerbose: () => {
          verboseToggles += 1
        },
        onResultAction: (action) => resultActions.push(action),
        nowMs: () => now,
      },
    )

    const channelLines = pane.channelView.render(90)
    const jumpRow = channelLines.findIndex((line) =>
      stripTerminalSequences(line).includes('[4] Stream'),
    )
    expect(jumpRow).toBeGreaterThanOrEqual(0)
    const jumpCol = stripTerminalSequences(channelLines[jumpRow] ?? '').indexOf('[4] Stream')
    // Non-click ignored
    expect(
      pane.channelView.handleMouse({
        type: 'press',
        button: 'left',
        x: jumpCol + 2,
        y: jumpRow,
        screenX: jumpCol + 2,
        screenY: jumpRow,
        width: 90,
        height: 20,
        shift: false,
        alt: false,
        ctrl: false,
      }),
    ).toBeUndefined()
    // Left-click jumps to stream
    const jumpRes = pane.channelView.handleMouse({
      type: 'click',
      button: 'left',
      x: jumpCol + 2,
      y: jumpRow,
      screenX: jumpCol + 2,
      screenY: jumpRow,
      width: 90,
      height: 20,
      shift: false,
      alt: false,
      ctrl: false,
    })
    expect(jumpRes?.handled).toBe(true)
    expect(jumpRes?.capture).toBeUndefined()
    expect(selectedPanes).toEqual(['stream'])

    // Stream header click forwards to onToggleStreamVerbose
    const streamHeaderPlain = stripTerminalSequences(pane.streamHeader.render(90)[0] ?? '')
    const compactCol = streamHeaderPlain.indexOf('Compact')
    expect(
      pane.streamHeader.handleMouse({
        type: 'click',
        button: 'left',
        x: compactCol,
        y: 0,
        screenX: compactCol,
        screenY: 2,
        width: 90,
        height: 1,
        shift: false,
        alt: false,
        ctrl: false,
      })?.handled,
    ).toBe(true)
    expect(verboseToggles).toBe(1)

    // Result footer click forwards to onResultAction
    const footerPlain = stripTerminalSequences(pane.resultFooter.render(90)[0] ?? '')
    const quitCol = footerPlain.indexOf('[q] Exit')
    expect(
      pane.resultFooter.handleMouse({
        type: 'click',
        button: 'left',
        x: quitCol + 1,
        y: 0,
        screenX: quitCol + 1,
        screenY: 20,
        width: 90,
        height: 1,
        shift: false,
        alt: false,
        ctrl: false,
      })?.handled,
    ).toBe(true)
    expect(resultActions).toEqual(['quit'])
  })

  it('highlights inline @agentId mentions and explicit target header suffixes in Findings across 60/90/140 cols and NO_COLOR', () => {
    const state = makeInspectorState({
      findings: [
        {
          id: 9,
          channelKind: 'findings',
          agentId: 'a1.2',
          senderLabel: 'a1.2',
          harness: 'agy',
          badge: 'FINDING #f1',
          mentions: ['a3', 'all'],
          body: 'Verified speedup; ping @a3 and @all to adopt the new layout.',
          createdAt: '2026-12-30T10:05:00.000Z',
          ageLabel: '1m ago',
        },
      ],
    })

    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const pane = new InspectorPane(
        state,
        state.agents[0],
        'findings',
        { channel: 0, findings: 1, deadEnds: 0, stream: 0 },
        theme,
        { onSelectPane: () => {} },
        'wide',
      )
      for (const width of [60, 90, 140]) {
        const lines = pane.findingsView.render(width)
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
        const raw = lines.join('\n')
        const plain = lines.map(stripTerminalSequences).join('\n')
        expect(plain).toContain('→ @a3, @all')
        expect(plain).toContain('@a3')
        expect(plain).toContain('@all')
        if (color === 'truecolor') {
          expect(raw).toContain('\u001b[1m@a3\u001b[22m')
          expect(raw).toContain('\u001b[1m@all\u001b[22m')
        }
      }
    }
  })

  it('suppresses FILTRATION accents in Findings on terminal/read-only runs and always suppresses FILTRATION & wake-target badges on #dead-ends', () => {
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const filtrationFg = theme.fgAnsi('FILTRATION')
    const filtrationSheetBg = theme.style('X', undefined, 'FILTRATION_SHEET_BG').split('X')[0] ?? ''
    const z10Fg = theme.fgAnsi('Z10')

    const findings = [
      {
        id: 21,
        channelKind: 'findings' as const,
        agentId: 'a1.2',
        senderLabel: 'a1.2',
        harness: 'agy',
        badge: 'FINDING #f1',
        statusTag: 'LEADING',
        highlighted: true,
        mentions: ['a3'],
        body: 'Ping @a3 to adopt the verified layout.',
        createdAt: '2026-12-30T10:05:00.000Z',
      },
    ]
    const deadEnds = [
      {
        id: 22,
        channelKind: 'dead_ends' as const,
        agentId: 'a1.2',
        senderLabel: 'a1.2',
        harness: 'claude',
        badge: 'DEAD END',
        isConflict: true,
        highlighted: true,
        mentions: ['a3'],
        body: 'Refuted hypothesis originally explored with @a3.',
        createdAt: '2026-12-30T10:06:00.000Z',
      },
    ]

    // Live running state: Findings uses FILTRATION; DeadEnds ALWAYS suppresses FILTRATION and omits → @target badges
    const liveState = makeInspectorState({
      status: 'running',
      readOnly: false,
      findings,
      deadEnds,
    })
    const livePane = new InspectorPane(
      liveState,
      liveState.agents[0],
      'findings',
      { channel: 0, findings: 1, deadEnds: 1, stream: 0 },
      theme,
      { onSelectPane: () => {} },
      'wide',
    )
    const liveFindingsOut = livePane.findingsView.render(90).join('\n')
    expect(liveFindingsOut).toContain(filtrationFg)
    expect(liveFindingsOut).toContain(filtrationSheetBg)

    const liveDeadEndsOut = livePane.deadEndsView.render(90).join('\n')
    expect(liveDeadEndsOut).not.toContain(filtrationFg)
    expect(liveDeadEndsOut).not.toContain(filtrationSheetBg)
    expect(liveDeadEndsOut).toContain(z10Fg)
    expect(liveDeadEndsOut).toContain('\u001b[1m@a3\u001b[22m')
    const deadEndsPlain = stripTerminalSequences(liveDeadEndsOut)
    expect(deadEndsPlain).toContain('@a3')
    expect(deadEndsPlain).not.toContain('→ @a3')

    // Terminal statuses (completed/failed/cancelled) and readOnly downgrade Findings mentions & highlights from FILTRATION to Z10
    for (const overrides of [
      { status: 'completed' as const, readOnly: false },
      { status: 'failed' as const, readOnly: false },
      { status: 'cancelled' as const, readOnly: false },
      { status: 'running' as const, readOnly: true },
    ]) {
      const terminalState = makeInspectorState({ ...overrides, findings, deadEnds })
      const terminalPane = new InspectorPane(
        terminalState,
        terminalState.agents[0],
        'findings',
        { channel: 0, findings: 1, deadEnds: 1, stream: 0 },
        theme,
        { onSelectPane: () => {} },
        'wide',
      )
      const out = terminalPane.findingsView.render(90).join('\n')
      expect(out).not.toContain(filtrationFg)
      expect(out).not.toContain(filtrationSheetBg)
      expect(out).toContain(z10Fg)
      expect(stripTerminalSequences(out)).toContain('→ @a3')
      expect(stripTerminalSequences(out)).toContain('@a3')
    }
  })

  it('formats structured Root Cause / Evidence / Reopen If inside [3] Dead-Ends across 60/90/140 cols and Dark/Light/NO_COLOR', () => {
    const structuredDeadEndsState = makeInspectorState({
      deadEnds: [
        {
          id: 42,
          channelKind: 'dead_ends',
          agentId: 'a0',
          senderLabel: 'a0 (agy)',
          harness: 'agy',
          badge: 'DEAD END',
          statusTag: '#42 · 4m ago',
          isConflict: true,
          highlighted: true,
          title: 'Static slab pool allocator for 4KB request frames',
          body: 'Pruned `a1.1` · Angle: Fixed contiguous slab ring · 2 agents pruned',
          deadEnd: {
            hypothesis: 'Static slab pool allocator for 4KB request frames',
            rootCause: 'Head-of-line queueing past 64 concurrent requests stalled p99 latency',
            evidence: 'bench/slab.test.ts failed with p99=88ms vs 18ms baseline',
            reopenIf: 'Dynamic spillover queue is added or max concurrency <= 16',
          },
          createdAt: '2026-12-30T10:02:00.000Z',
        },
        {
          id: 43,
          channelKind: 'dead_ends',
          agentId: 'a2',
          senderLabel: 'a2 (pi)',
          harness: 'pi',
          badge: 'DEAD END',
          statusTag: '#43 · 2m ago',
          isConflict: true,
          title: 'Bloom filter precheck fails at 1M keys',
          body: '',
          deadEnd: {
            hypothesis: 'Bloom filter precheck fails at 1M keys',
            rootCause: '10-bit hash window saturated past 12% load factor',
            reopenIf: 'Memory budget increases past 512MB',
          },
          createdAt: '2026-12-30T10:04:00.000Z',
        },
      ],
    })

    const themes = [
      {
        label: 'dark',
        theme: createExposureTheme({ color: 'truecolor', appearance: 'dark' }),
        noColor: false,
      },
      {
        label: 'light',
        theme: createExposureTheme({ color: 'truecolor', appearance: 'light' }),
        noColor: false,
      },
      {
        label: 'no-color',
        theme: createExposureTheme({ color: 'none' }),
        noColor: true,
      },
    ] as const

    for (const { theme, noColor } of themes) {
      const pane = new InspectorPane(
        structuredDeadEndsState,
        structuredDeadEndsState.agents[0],
        'dead-ends',
        { channel: 0, findings: 0, deadEnds: 2, stream: 0 },
        theme,
        { onSelectPane: () => {} },
        'wide',
      )

      for (const width of [60, 90, 140]) {
        const lines = pane.deadEndsView.render(width)
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const raw = lines.join('\n')
        if (noColor) {
          expect(raw).not.toContain('\u001b[')
        } else {
          // Dead-ends sheets remain strictly neutral (never emit FILTRATION accent)
          const filtrationFg = theme.fgAnsi('FILTRATION')
          const filtrationSheetBg =
            theme.style('X', undefined, 'FILTRATION_SHEET_BG').split('X')[0] ?? ''
          expect(raw).not.toContain(filtrationFg)
          expect(raw).not.toContain(filtrationSheetBg)
        }

        const plain = stripTerminalSequences(raw)
        const collapsed = plain.replace(/[│\s]+/g, ' ')
        expect(collapsed).toContain('Static slab pool allocator for 4KB request frames')
        expect(plain).toContain('#42 · 4m ago')
        expect(plain).toContain('Root Cause:')
        expect(collapsed).toContain('Head-of-line queueing past 64 concurrent requests')
        expect(plain).toContain('Evidence:')
        expect(collapsed).toContain('bench/slab.test.ts failed with p99=88ms')
        expect(plain).toContain('Reopen If:')
        expect(collapsed).toContain('Dynamic spillover queue is added')
        expect(collapsed).toContain('Bloom filter precheck fails at 1M keys')
        expect(collapsed).toContain('10-bit hash window saturated past 12% load factor')
        expect(collapsed).toContain('Memory budget increases past 512MB')
      }
    }
  })

  it('renders findings_checkpoint sheets with neutral CHECKPOINT styling (no FILTRATION) while retaining full immutable findings across 60/90/140 cols and Dark/Light/NO_COLOR', () => {
    const state = makeInspectorState({
      findings: [
        {
          id: 1,
          channelKind: 'findings',
          agentId: 'a1',
          senderLabel: 'a1 (pi)',
          harness: 'pi',
          badge: 'FINDING #f1',
          body: 'Early foundational discovery: lock inversion in queue.',
          createdAt: '2026-12-30T10:01:00.000Z',
          ageLabel: '5m ago',
        },
        {
          id: 2,
          channelKind: 'findings',
          agentId: 'a0',
          senderLabel: 'a0 (agy)',
          harness: 'agy',
          badge: 'CHECKPOINT',
          isCheckpoint: true,
          supersedesUpToMessageId: 1,
          statusTag: 'through #1 · 3m ago',
          body: 'Earlier superseded checkpoint preserving early lock inversion finding.',
          createdAt: '2026-12-30T10:03:00.000Z',
          ageLabel: '3m ago',
        },
        {
          id: 3,
          channelKind: 'findings',
          agentId: 'a2',
          senderLabel: 'a2 (claude)',
          harness: 'claude',
          badge: 'FINDING #f2',
          body: 'Follow-up measurement after checkpoint.',
          createdAt: '2026-12-30T10:05:00.000Z',
          ageLabel: '1m ago',
        },
        {
          id: 4,
          channelKind: 'findings',
          agentId: 'a0',
          senderLabel: 'a0 (agy)',
          harness: 'agy',
          badge: 'CHECKPOINT',
          isCheckpoint: true,
          supersedesUpToMessageId: 3,
          statusTag: 'through #3 · 30s ago',
          body: 'Latest distilled checkpoint covering #1 through #3.',
          createdAt: '2026-12-30T10:06:00.000Z',
          ageLabel: '30s ago',
        },
      ],
    })

    const themes = [
      { theme: createExposureTheme({ color: 'truecolor', appearance: 'dark' }), noColor: false },
      { theme: createExposureTheme({ color: 'truecolor', appearance: 'light' }), noColor: false },
      { theme: createExposureTheme({ color: 'none' }), noColor: true },
    ] as const

    for (const { theme, noColor } of themes) {
      const filtrationFg = theme.fgAnsi('FILTRATION')
      const filtrationSheetBg =
        theme.style('X', undefined, 'FILTRATION_SHEET_BG').split('X')[0] ?? ''

      for (const status of ['running', 'completed'] as const) {
        const pane = new InspectorPane(
          { ...state, status },
          state.agents[0],
          'findings',
          { channel: 0, findings: 4, deadEnds: 0, stream: 0 },
          theme,
          { onSelectPane: () => {} },
          'wide',
        )

        for (const width of [60, 90, 140]) {
          const lines = pane.findingsView.render(width)
          for (const line of lines) {
            expect(visibleWidth(line)).toBeLessThanOrEqual(width)
            if (noColor) {
              expect(line).not.toContain('\u001b[')
            }
          }
          const raw = lines.join('\n')
          if (!noColor) {
            // Filtration-Only Accent Rule: checkpoint sheets (active, superseded, or passive)
            // stay strictly neutral on Z4 and never paint FILTRATION / FILTRATION_SHEET_BG.
            expect(raw).not.toContain(filtrationFg)
            expect(raw).not.toContain(filtrationSheetBg)
          }
          const plain = lines.map(stripTerminalSequences).join('\n')
          expect(plain).toContain('FINDING #f1')
          expect(plain).toContain('CHECKPOINT')
          expect(plain).toContain('through #1 · 3m ago')
          expect(plain).toContain('through #3 · 30s ago')
          expect(plain).toContain('FINDING #f2')
          expect(plain).toContain('Early foundational discovery')
          expect(plain).toContain('Earlier superseded checkpoint')
          expect(plain).toContain('Latest distilled checkpoint')
          expect(plain).toContain('Follow-up measurement')
        }
      }
    }
  })
})
