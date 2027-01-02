import { colorToRgb, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SPRAWL_MARK } from './brand'
import { ExposureRecordTui } from './exposure-app'
import { createExposureTheme } from './theme'
import type { ExposureState, SteerTarget } from './types'
import { VirtualTerminal } from './virtual-terminal'

function hasColorOrStyleSgr(line: string): boolean {
  const esc = String.fromCharCode(27)
  const parts = line.split(`${esc}[`)
  for (let i = 1; i < parts.length; i++) {
    const seq = parts[i] ?? ''
    // Allow TuiAltScreen's segment reset (0m) and pi-tui fake cursor reverse-video (7m/27m)
    if (!seq.startsWith('0m') && !seq.startsWith('7m') && !seq.startsWith('27m')) {
      return true
    }
  }
  return false
}

function createRunningState(overrides: Partial<ExposureState> = {}): ExposureState {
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
        scopedChannelId: 'ch-a1',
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
        scopedChannelId: 'ch-a1',
      },
      {
        id: 'a1.3',
        parentId: 'a1',
        depth: 1,
        hypothesis: 'Static slab pool',
        harness: 'claude',
        status: 'pruned',
        ageLabel: '09m',
        scopedChannelId: 'ch-a1',
      },
      {
        id: 'a2',
        parentId: null,
        depth: 0,
        hypothesis: 'Quantized FP8 KV path',
        harness: 'pi',
        status: 'running',
        ageLabel: '41m',
      },
      {
        id: 'a3',
        parentId: null,
        depth: 0,
        hypothesis: 'Split-K layout',
        harness: 'codex',
        status: 'queued',
        ageLabel: '02m',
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
        title: 'Shared block-table stride result',
        body: 'Warp-aligned gather cut L2 stall cycles by 31%.',
        createdAt: '2026-12-30T10:00:00.000Z',
        ageLabel: '4m ago',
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
        body: '128B warp-strided KV index lookup reduces prefill stall cycles 31% on 32k context prompts.',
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
        title: 'Static slab pool regressed p99 latency',
        body: 'Refuted by benchmark profiling at 64 concurrent requests.',
        createdAt: '2026-12-30T10:02:00.000Z',
      },
    ],
    streamEntries: [
      {
        id: 'st1',
        agentId: 'a1.2',
        timestamp: '10:04:01',
        kind: 'output',
        text: 'bench: 32k prefill 1.41ms',
      },
      { id: 'st2', agentId: 'a1.2', timestamp: '10:04:05', kind: 'tool', text: 'propose_solution' },
    ],
    ...overrides,
  }
}

describe('ExposureRecordTui stateful lifecycle & viewport tests', () => {
  it('renders cleanly across 60, 90, and 140 columns and NO_COLOR with zero width overflow', () => {
    const state = createRunningState({
      urgency: {
        kind: 'critical_stall',
        agentId: 'a1.2',
        summary: 'No breakthroughs for 15m; watchdog ready to expand.',
      },
    })

    for (const color of ['truecolor', '256color', 'none'] as const) {
      for (const width of [60, 90, 100, 140]) {
        const terminal = new VirtualTerminal({ columns: width, rows: 28 })
        const app = new ExposureRecordTui({
          state,
          terminal,
          themeOptions: { color },
        })
        app.start()
        const screen = app.tui.getScreenLines()
        expect(screen.length).toBeGreaterThan(0)
        for (const line of screen) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[38;')
            expect(line).not.toContain('\u001b[48;')
          }
        }

        const doc = app.render(width)
        expect(doc.length).toBeGreaterThan(0)
        for (const line of doc) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(hasColorOrStyleSgr(line)).toBe(false)
          }
        }

        const frame = app.renderFrame(width, 28)
        expect(frame).toHaveLength(28)
        for (const line of frame) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(hasColorOrStyleSgr(line)).toBe(false)
          }
        }

        const plain = frame.map(stripTerminalSequences).join('\n')
        expect(plain).toContain('SPRAWL')
        expect(plain).toContain('8f3a')
        expect(plain).toContain('STALLED')
        expect(plain).toContain('To: a0 ▾')
        if (width >= 80) {
          // Split layout shows both tree and inspector simultaneously
          expect(plain).toContain('a1.2')
          if (width < 110) {
            expect(plain).toContain('[1] Chat')
            expect(plain).toContain('[2] Find')
            expect(plain).toContain('[3] Dead')
            expect(plain).toContain('[4] Log')
          } else {
            expect(plain).toContain('[1] Chat')
            expect(plain).toContain('[2] #findings')
            expect(plain).toContain('[3] #dead-ends')
            expect(plain).toContain('[4] Stream')
          }
        } else {
          // Narrow layout lands on [1] Chat with [0] Tree switcher visible
          expect(plain).toContain('[0] Tree')
          expect(plain).toContain('[1] Chat')
        }

        app.stop(false)
      }
    }
  })

  it('keeps the composer and urgency band usable across live masthead resizes', () => {
    const terminal = new VirtualTerminal({ columns: 90, rows: 24 })
    const app = new ExposureRecordTui({
      state: createRunningState({
        urgency: { kind: 'critical_stall', agentId: 'a1.2', summary: 'Stalled' },
      }),
      terminal,
      themeOptions: { color: 'none' },
    })
    app.start()
    try {
      terminal.sendInput('z')
      for (const [width, height, headerRows] of [
        [90, 24, 3],
        [90, 23, 1],
        [60, 24, 1],
        [140, 30, 3],
      ] as const) {
        terminal.resize(width, height)
        app.tui.renderNow()
        const lines = app.tui.getScreenLines().map(stripTerminalSequences)
        expect(lines).toHaveLength(height)
        expect(lines[headerRows]).toContain('STALLED')
        expect(lines[height - 4]).toContain('To: a0')
        expect(app.getComposerText()).toBe('z')
        expect(app.getFocusMode()).toBe('composer')
        if (headerRows === 3) {
          expect(lines[1]).toContain(SPRAWL_MARK.compact[1])
          expect(lines.filter((line) => line.includes('│'))).toHaveLength(height - headerRows - 5)
        } else {
          expect(lines[0]).toContain('SPRAWL')
        }
      }
    } finally {
      app.stop(false)
    }
  })

  it('allocates ~36% left pane (38-56 cols) and Wide tab labels at 110, 120, and 140 cols', () => {
    const state = createRunningState()
    for (const { width, expectedLeft } of [
      { width: 110, expectedLeft: 40 },
      { width: 120, expectedLeft: 43 },
      { width: 140, expectedLeft: 50 },
    ]) {
      const terminal = new VirtualTerminal({ columns: width, rows: 28 })
      const app = new ExposureRecordTui({
        state,
        terminal,
        themeOptions: { color: 'none' },
      })
      const frame = app.renderFrame(width, 28)
      const tabRow = stripTerminalSequences(frame[3] ?? '')
      const dividerCol = tabRow.indexOf('│')
      expect(dividerCol).toBe(expectedLeft)
      expect(dividerCol).toBeGreaterThanOrEqual(38)
      expect(dividerCol).toBeLessThanOrEqual(56)
      expect(dividerCol / width).toBeGreaterThanOrEqual(0.34)
      expect(dividerCol / width).toBeLessThanOrEqual(0.38)

      // Wide tab labels remain visible on the right pane without degrading to Medium compact labels
      expect(tabRow).toContain('[1] Chat')
      expect(tabRow).toContain('[2] #findings')
      expect(tabRow).toContain('[3] #dead-ends')
      expect(tabRow).toContain('[4] Stream')
      for (const line of frame) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
    }
  })

  it('scrolls #findings smoothly in ExposureRecordTui', () => {
    const manyFindings = Array.from({ length: 12 }, (_, index) => ({
      id: 200 + index,
      channelKind: 'findings' as const,
      agentId: 'a1.2',
      senderLabel: 'a1.2',
      harness: 'agy',
      badge: `FINDING #f${String(index + 1)}`,
      title: `Optimization milestone ${String(index + 1)}`,
      body: `Measured gain for milestone ${String(index + 1)} across 32k context prompts.`,
      createdAt: '2026-12-30T10:05:00.000Z',
    }))
    const terminal = new VirtualTerminal({ columns: 120, rows: 20 })
    const app = new ExposureRecordTui({
      state: createRunningState({ findings: manyFindings }),
      terminal,
      themeOptions: { color: 'none' },
      initialTab: 'findings',
    })
    app.start()
    const before = app.tui.getScreenLines().join('\n')
    expect(before).toContain('STATUS:')
    expect(before).toContain('FINDING #f1')

    app.getActiveInspectorScrollView().scrollTo(24)
    app.tui.renderNow()
    const after = app.tui.getScreenLines().join('\n')
    expect(after).not.toContain('FINDING #f1')
    expect(after).toContain('FINDING #f')
    app.stop(false)
  })

  it('uses CSI 2026 synchronized output and emits zero full-screen \\x1b[2J wipes on differential redraws', () => {
    const terminal = new VirtualTerminal({ columns: 140, rows: 30 })
    const app = new ExposureRecordTui({
      state: createRunningState(),
      terminal,
      themeOptions: { color: 'truecolor' },
    })

    app.start()
    const initialOutput = terminal.getCombinedOutput()
    expect(initialOutput).toContain('\u001b[?2026h')
    expect(initialOutput).toContain('\u001b[?2026l')

    // Clear initial alt-screen entry writes; subsequent redraws must NOT emit \x1b[2J
    terminal.clearWrites()
    app.selectAgent('a2')
    app.tui.renderNow()
    app.selectPane('dead-ends')
    app.tui.renderNow()

    const diffOutput = terminal.getCombinedOutput()
    expect(diffOutput).toContain('\u001b[?2026h')
    expect(diffOutput).toContain('\u001b[?2026l')
    expect(diffOutput).not.toContain('\u001b[2J')

    app.stop(false)
  })

  it('covers all 7 required material states deterministically', () => {
    const terminal = new VirtualTerminal({ columns: 140, rows: 30 })
    const printed: string[] = []
    const app = new ExposureRecordTui({
      state: createRunningState({
        status: 'booting',
        activeSlots: 0,
        totalNodes: 3,
        currentDepth: 0,
        agents: [
          {
            id: 'a1',
            parentId: null,
            depth: 0,
            hypothesis: 'Hypothesis 1',
            harness: 'agy',
            status: 'queued',
            ageLabel: '0m',
          },
          {
            id: 'a2',
            parentId: null,
            depth: 0,
            hypothesis: 'Hypothesis 2',
            harness: 'pi',
            status: 'queued',
            ageLabel: '0m',
          },
          {
            id: 'a3',
            parentId: null,
            depth: 0,
            hypothesis: 'Hypothesis 3',
            harness: 'claude',
            status: 'queued',
            ageLabel: '0m',
          },
        ],
        channelMessages: [],
        findings: [],
        deadEnds: [],
        streamEntries: [],
      }),
      terminal,
      themeOptions: { color: 'none' },
      writeOutput: (text) => printed.push(text),
    })

    // 1. Booting / Empty
    app.selectPane('findings')
    let plain = app.renderFrame(140, 28).join('\n')
    expect(plain).toContain('··')
    expect(plain).toContain('No verified #findings yet')

    // 2. Running / Streaming + unread counters clear on tab view + manual scroll indicator
    const longStream = Array.from({ length: 40 }, (_, i) => ({
      id: `l-${String(i)}`,
      agentId: 'a1.2',
      timestamp: `10:00:${String(i).padStart(2, '0')}`,
      kind: 'output' as const,
      text: `step ${String(i)} running kernel benchmark`,
    }))
    app.updateState(createRunningState({ streamEntries: longStream }))
    expect(app.getUnreadCounts().stream).toBe(40)
    app.selectAgent('a1.2')
    app.selectPane('stream')
    expect(app.getUnreadCounts().stream).toBe(0)

    app.start()
    app.tui.renderNow()
    const scrollView = app.getActiveInspectorScrollView()
    expect(scrollView.isFollowingEnd).toBe(true)
    scrollView.scrollTo(0)
    expect(scrollView.isFollowingEnd).toBe(false)
    app.tui.renderNow()
    expect(app.tui.getScreenLines().join('\n')).toContain('Jump to live end')

    // 3. Active #findings + status legend
    app.selectPane('findings')
    plain = app.renderFrame(140, 28).join('\n')
    expect(plain).toContain('STATUS:')
    expect(plain).toContain('RECORD #p4')

    // 4. Stall / Watchdog Expansion
    app.updateState(
      createRunningState({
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
            hypothesis: 'Child A',
            harness: 'pi',
            status: 'queued',
            ageLabel: '0m',
          },
          {
            id: 'a1.2',
            parentId: 'a1',
            depth: 1,
            hypothesis: 'Child B',
            harness: 'claude',
            status: 'queued',
            ageLabel: '0m',
          },
          {
            id: 'a1.3',
            parentId: 'a1',
            depth: 1,
            hypothesis: 'Child C',
            harness: 'codex',
            status: 'queued',
            ageLabel: '0m',
          },
        ],
      }),
    )
    plain = app.renderFrame(140, 28).join('\n')
    expect(plain).toContain('░░')
    expect(plain).toContain('╳╳ STALL → SPAWNING N=3')
    expect(plain).toContain('··')

    // 5. Caps Reached ([CAP] + disabled x hotkey in Nav mode)
    app.focusNav()
    app.updateState(createRunningState({ totalNodes: 20, maxAgents: 20 }))
    plain = app.renderFrame(140, 28).join('\n')
    expect(plain).toContain('[CAP]')
    expect(plain).toContain('(x) Expand')

    // 6. Driver Crash / Error (╳╳ FAIL + exit reason in Stream tab while responsive)
    app.updateState(
      createRunningState({
        agents: [
          {
            id: 'a3',
            parentId: null,
            depth: 0,
            hypothesis: 'Crashed worker',
            harness: 'codex',
            status: 'failed',
            errorReason: 'exit code 137 (OOMKilled)',
            ageLabel: '7m',
          },
        ],
      }),
    )
    app.selectAgent('a3')
    app.selectPane('stream')
    plain = app.renderFrame(140, 28).join('\n')
    expect(plain).toContain('╳╳')
    expect(plain).toContain('FAIL')
    expect(plain).toContain('exit code 137 (OOMKilled)')

    // 7. Completed / Graceful Shutdown with preserveScreen + summary in scrollback
    app.updateState(
      createRunningState({
        status: 'completed',
        completion: {
          outcome: 'completed',
          winnerAgentId: 'a1.2',
          promotionTarget: 'branch sprawl/8f3a',
          reportPath: '.sprawl/runs/8f3a/result/SPRAWL_REPORT.md',
          resumeCommand: 'sprawl resume 8f3a',
        },
      }),
    )
    terminal.clearWrites()
    app.stop(true)
    // Exit alt screen without full document wipe (preserveScreen: true)
    expect(terminal.getCombinedOutput()).toContain('\u001b[?1049l')
    expect(printed.join('')).toContain('SPRAWL COMPLETE · 8f3a')
    expect(printed.join('')).toContain('branch sprawl/8f3a')
  })

  it('routes keyboard focus across nav, Steer dock, inline Prune confirm, Narrow 0-4 flip, and Ctrl-C', () => {
    const terminal = new VirtualTerminal({ columns: 140, rows: 30 })
    const steered: Array<{ target: SteerTarget; message: string }> = []
    const pruned: Array<{ id: string; count: number }> = []
    const expanded: string[] = []
    const quits: string[] = []

    const runningState = createRunningState()

    const app = new ExposureRecordTui({
      state: runningState,
      terminal,
      themeOptions: { color: 'truecolor' },
      actions: {
        onSteer: (target, message) => {
          steered.push({ target, message })
        },
        onPrune: (id, count) => {
          pruned.push({ id, count })
        },
        onExpand: (id) => {
          expanded.push(id)
        },
        onPauseOrQuit: (reason) => {
          quits.push(reason)
        },
      },
    })

    app.start()
    expect(app.getFocusMode()).toBe('composer')

    // Composer-first input: typing goes straight in and Enter sends cleanly
    for (const ch of '@a1.2 check 64k ctx') {
      terminal.sendInput(ch)
    }
    terminal.sendInput('\r')
    expect(steered).toEqual([
      { target: { scope: 'agent', agentId: 'a1.2' }, message: 'check 64k ctx' },
    ])

    // Tab switches to Nav mode; k moves up to a1.1, j moves back down
    terminal.sendInput('\t')
    expect(app.getFocusMode()).toBe('nav')
    expect(app.getSelectedAgentId()).toBe('a1.2')
    terminal.sendInput('k')
    expect(app.getSelectedAgentId()).toBe('a1.1')
    terminal.sendInput('j')
    expect(app.getSelectedAgentId()).toBe('a1.2')

    // Tab switching 1-4 in Nav mode
    terminal.sendInput('1')
    expect(app.getActiveTab()).toBe('channel')
    terminal.sendInput('3')
    expect(app.getActiveTab()).toBe('dead-ends')
    terminal.sendInput('2')
    expect(app.getActiveTab()).toBe('findings')

    // Expand selected agent via x
    terminal.sendInput('x')
    expect(expanded).toEqual(['a1.2'])

    // Inline Prune confirm on parent a1 (3 children): select a1 -> p -> y
    app.selectAgent('a1')
    terminal.sendInput('p')
    expect(app.isPruneConfirmOpen()).toBe(true)
    terminal.sendInput('y')
    expect(app.isPruneConfirmOpen()).toBe(false)
    expect(pruned).toEqual([{ id: 'a1', count: 3 }])

    // Narrow 60-col viewport flips single-pane via 0-4 and Shift+Tab
    terminal.resize(60, 26)
    expect(app.getNarrowPane()).toBe('findings')
    terminal.sendInput('0')
    expect(app.getNarrowPane()).toBe('tree')
    terminal.sendInput('\u001b[Z') // Shift+Tab cycles backward
    expect(app.getNarrowPane()).toBe('stream')
    terminal.sendInput('1')
    expect(app.getNarrowPane()).toBe('channel')

    // Ctrl-C performs graceful shutdown with sigint reason
    terminal.sendInput('\u0003')
    expect(quits).toEqual(['sigint'])
  })

  it('ignores x expand when caps are reached and handles q graceful pause', () => {
    const terminal = new VirtualTerminal({ columns: 90, rows: 24 })
    const expanded: string[] = []
    const quits: string[] = []

    const app = new ExposureRecordTui({
      state: createRunningState({ totalNodes: 20, maxAgents: 20 }),
      terminal,
      themeOptions: { color: '256color' },
      actions: {
        onExpand: (id) => {
          expanded.push(id)
        },
        onPauseOrQuit: (reason) => {
          quits.push(reason)
        },
      },
    })

    app.start()
    terminal.sendInput('\t')
    terminal.sendInput('x')
    expect(expanded).toEqual([])
    terminal.sendInput('q')
    expect(quits).toEqual(['user_quit'])
  })

  it('supports built-in Ctrl+Shift+F search on primary ScrollView without firing nav hotkeys while searching', () => {
    const terminal = new VirtualTerminal({ columns: 140, rows: 28 })
    const quits: string[] = []
    const app = new ExposureRecordTui({
      state: createRunningState(),
      terminal,
      themeOptions: { color: 'truecolor' },
      actions: {
        onPauseOrQuit: (reason) => {
          quits.push(reason)
        },
      },
    })

    app.start()
    // Switch to Nav mode via Tab, then open built-in Ctrl+Shift+F search
    terminal.sendInput('\t')
    // Kitty CSI-u sequence for Ctrl+Shift+F (102;6u)
    terminal.sendInput('\u001b[102;6u')
    // Typing 'q' or 's' inside search must NOT quit or focus composer
    terminal.sendInput('q')
    terminal.sendInput('s')
    expect(quits).toEqual([])
    expect(app.getFocusMode()).toBe('nav')

    // Escape closes search; subsequent 'q' quits cleanly
    terminal.sendInput('\u001b')
    terminal.sendInput('q')
    expect(quits).toEqual(['user_quit'])
  })

  it('aligns Urgency Band hints and s/x hotkeys on critical_stall', () => {
    const steered: Array<{ target: SteerTarget; message: string }> = []
    const expanded: string[] = []

    const terminal = new VirtualTerminal({ columns: 120, rows: 24 })
    const app = new ExposureRecordTui({
      state: createRunningState({
        status: 'running',
        urgency: {
          kind: 'critical_stall',
          agentId: 'a1',
          summary: 'Root branch stalled for 15m.',
        },
      }),
      terminal,
      themeOptions: { color: 'none' },
      actions: {
        onSteer: (target, message) => {
          steered.push({ target, message })
        },
        onExpand: (id) => {
          expanded.push(id)
        },
      },
    })

    app.start()
    const stallScreen = app.tui.getScreenLines().join('\n')
    expect(stallScreen).toContain('STALLED')
    expect(stallScreen).toContain('[s] Steer · [x] Expand')

    // Switch to Nav mode: x expands selected branch, s focuses composer to steer
    terminal.sendInput('\t')
    terminal.sendInput('x')
    expect(expanded).toEqual(['a1.2'])
    terminal.sendInput('s')
    for (const ch of '@global unblock stall') {
      terminal.sendInput(ch)
    }
    terminal.sendInput('\r')
    expect(steered).toEqual([{ target: { scope: 'global' }, message: 'unblock stall' }])
    app.stop(false)
  })

  it('opens in-run Settings overlay via c, edits runtime guardrail, and closes cleanly on Esc without breaking navigation focus', () => {
    const terminal = new VirtualTerminal({ columns: 120, rows: 30 })
    const guardrailUpdates: Array<{ maxConcurrent?: number; maxAgents?: number }> = []
    const app = new ExposureRecordTui({
      state: createRunningState({
        settings: {
          workspaceMode: 'worktree',
          sandbox: false,
          activePoolNames: ['agy', 'pi'],
          defaultSaveScope: 'project',
        },
      }),
      terminal,
      themeOptions: { color: 'none' },
      actions: {
        onUpdateGuardrails: (patch) => {
          guardrailUpdates.push({
            ...(patch.maxConcurrent !== undefined ? { maxConcurrent: patch.maxConcurrent } : {}),
            ...(patch.maxAgents !== undefined ? { maxAgents: patch.maxAgents } : {}),
          })
        },
      },
    })
    app.start()

    const initialSelected = app.getSelectedAgentId()
    terminal.sendInput('\t')
    terminal.sendInput('c')
    expect(app.isSettingsOverlayOpen()).toBe(true)
    app.tui.renderNow()
    const overlayScreen = app.tui.getScreenLines().join('\n')
    expect(overlayScreen).toContain('SETTINGS')
    expect(overlayScreen).toContain('Max concurrent')

    // Edit Max concurrent (item 0): Enter -> replace with 9 -> Enter
    terminal.sendInput('\r')
    terminal.sendInput('\u0015')
    terminal.sendInput('9')
    terminal.sendInput('\r')
    expect(guardrailUpdates).toEqual([{ maxConcurrent: 9 }])

    // Close overlay on Esc -> navigation focus is restored and j moves tree selection
    terminal.sendInput('\u001b')
    expect(app.isSettingsOverlayOpen()).toBe(false)
    terminal.sendInput('j')
    expect(app.getSelectedAgentId()).not.toBe(initialSelected)
    app.stop(false)
  })

  it('disables s/p/x/c hotkeys and FILTRATION accent in read-only inspect mode even for running runs', () => {
    const terminal = new VirtualTerminal({ columns: 140, rows: 30 })
    const invoked: string[] = []
    const app = new ExposureRecordTui({
      state: createRunningState({
        status: 'running',
        readOnly: true,
      }),
      terminal,
      themeOptions: { color: 'truecolor' },
      actions: {
        onSteer: () => {
          invoked.push('steer')
        },
        onPrune: () => {
          invoked.push('prune')
        },
        onExpand: () => {
          invoked.push('expand')
        },
        onPauseOrQuit: () => {
          invoked.push('quit')
        },
      },
    })

    app.start()
    app.tui.renderNow()
    const { r, g, b } = colorToRgb(app.theme.colors.FILTRATION)
    const filtrationRgb = `${String(r)};${String(g)};${String(b)}`
    const lines = app.tui.getScreenLines()
    const bottomRail = lines[lines.length - 1] ?? ''
    // Bottom rail must NOT highlight s/p/x/c in FILTRATION in read-only mode
    expect(bottomRail).not.toContain(filtrationRgb)

    // Pressing mutating hotkeys must be ignored
    for (const key of ['s', 'p', 'x', 'c']) {
      terminal.sendInput(key)
    }
    expect(app.isSteerOpen()).toBe(false)
    expect(app.isPruneConfirmOpen()).toBe(false)
    expect(app.isSettingsOverlayOpen()).toBe(false)
    expect(invoked).toEqual([])

    // Esc exits read-only inspect cleanly
    terminal.sendInput('\u001b')
    expect(invoked).toEqual(['quit'])
  })

  it('ignores Kitty Ctrl+C key-release events while still shutting down on Ctrl+C key-press', () => {
    const terminal = new VirtualTerminal({ columns: 90, rows: 30 })
    const reasons: string[] = []
    const app = new ExposureRecordTui({
      state: createRunningState(),
      terminal,
      themeOptions: { color: 'none' },
      actions: {
        onPauseOrQuit: (reason) => {
          reasons.push(reason)
        },
      },
    })

    app.start()
    // Kitty keyboard protocol flag 2 key-release for Ctrl+C must NOT trigger sigint shutdown
    terminal.sendInput('\u001b[99;5:3u')
    expect(reasons).toEqual([])
    expect(terminal.isStarted).toBe(true)

    // Subsequent real Kitty Ctrl+C key-press triggers sigint shutdown cleanly
    terminal.sendInput('\u001b[99;5u')
    expect(reasons).toEqual(['sigint'])
    expect(terminal.isStarted).toBe(false)
  })

  it('renders and closes the in-run c Settings overlay cleanly across 60, 90, and 140 columns in NO_COLOR', () => {
    for (const columns of [60, 90, 140] as const) {
      const terminal = new VirtualTerminal({ columns, rows: 28 })
      const app = new ExposureRecordTui({
        state: createRunningState({
          settings: {
            workspaceMode: 'worktree',
            sandbox: false,
            activePoolNames: ['agy', 'pi'],
            defaultSaveScope: 'project',
          },
        }),
        terminal,
        themeOptions: { color: 'none' },
      })

      app.start()
      terminal.sendInput('\t')
      terminal.sendInput('c')
      expect(app.isSettingsOverlayOpen()).toBe(true)
      app.tui.renderNow()
      const screenLines = app.tui.getScreenLines()
      for (const line of screenLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(columns)
        expect(hasColorOrStyleSgr(line)).toBe(false)
      }
      const plain = stripTerminalSequences(screenLines.join('\n'))
      expect(plain).toContain('SETTINGS')
      expect(plain).toContain('Max concurrent')

      terminal.sendInput('\u001b')
      expect(app.isSettingsOverlayOpen()).toBe(false)
      app.stop(false)
    }
  })

  it('supports Shift+Tab backward tab cycling in wide/medium mode, auto-closes stale docks on state transition, syncs open Settings overlay, and resizes cleanly', () => {
    const terminal = new VirtualTerminal({ columns: 140, rows: 28 })
    const initial = createRunningState({
      settings: {
        workspaceMode: 'worktree',
        sandbox: false,
        activePoolNames: ['agy', 'pi'],
        defaultSaveScope: 'project',
      },
    })
    const app = new ExposureRecordTui({
      state: initial,
      terminal,
      themeOptions: { color: 'truecolor' },
    })

    app.start()
    terminal.clearWrites()

    // Starts in Composer mode on [1] Chat; Tab switches to Nav, Shift+Tab cycles backward cleanly
    expect(app.getActiveTab()).toBe('channel')
    expect(app.getFocusMode()).toBe('composer')
    terminal.sendInput('\t')
    expect(app.getFocusMode()).toBe('nav')
    terminal.sendInput('2')
    expect(app.getActiveTab()).toBe('findings')
    terminal.sendInput('\u001b[Z')
    expect(app.getActiveTab()).toBe('channel')
    terminal.sendInput('\u001b[Z')
    expect(app.getActiveTab()).toBe('stream')

    // Open Prune confirm on a1.2, then transition a1.2 to pruned -> PruneConfirmBar auto-closes and restores nav focus
    app.selectAgent('a1.2')
    terminal.sendInput('p')
    expect(app.isPruneConfirmOpen()).toBe(true)
    app.updateState({
      ...initial,
      agents: initial.agents.map((agent) =>
        agent.id === 'a1.2' ? { ...agent, status: 'pruned' } : agent,
      ),
    })
    expect(app.isPruneConfirmOpen()).toBe(false)

    // Open Settings overlay and update live guardrails (zero \x1b[2J on differential redraws)
    terminal.sendInput('c')
    expect(app.isSettingsOverlayOpen()).toBe(true)
    app.updateState({ ...initial, maxConcurrent: 9, maxAgents: 30 })
    app.tui.renderNow()
    expect(terminal.getCombinedOutput()).not.toContain('\u001b[2J')

    // Resize cleanly across 90 -> 60 -> 140 cols while overlay stays open
    for (const cols of [90, 60, 140]) {
      terminal.resize(cols, 28)
      app.tui.renderNow()
      const screen = app.tui.getScreenLines()
      for (const line of screen) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(cols)
      }
      const plain = stripTerminalSequences(screen.join('\n'))
      expect(plain).toContain('SETTINGS')
      expect(plain).toContain('9')
    }
    terminal.clearWrites()
    terminal.sendInput('\u001b')
    expect(app.isSettingsOverlayOpen()).toBe(false)

    // Composer stays visible after completion (continuous conversation) without \x1b[2J
    app.focusComposer()
    expect(app.getFocusMode()).toBe('composer')
    app.updateState({ ...initial, status: 'completed' })
    app.tui.renderNow()
    expect(app.getComposerDock().isVisible()).toBe(true)
    expect(terminal.getCombinedOutput()).not.toContain('\u001b[2J')
    app.stop(false)
  })

  it('cleans up divider height, docks, and overlays across overlapping transitions and readOnly/terminal updates', () => {
    const terminal = new VirtualTerminal({ columns: 120, rows: 28 })
    const steered: Array<{ target: SteerTarget; message: string }> = []

    const baseSettings = {
      workspaceMode: 'worktree' as const,
      sandbox: false,
      activePoolNames: ['agy', 'pi'],
      defaultSaveScope: 'project' as const,
    }
    const stallState = createRunningState({
      status: 'running',
      urgency: {
        kind: 'critical_stall',
        agentId: 'a1.2',
        summary: 'Branch stalled for 15m.',
      },
      settings: baseSettings,
    })

    const app = new ExposureRecordTui({
      state: stallState,
      terminal,
      themeOptions: { color: 'none' },
      actions: {
        onSteer: (target, message) => {
          steered.push({ target, message })
        },
      },
    })

    const countDividerRows = (): number => {
      app.tui.renderNow()
      const screen = app.tui.getScreenLines().map(stripTerminalSequences)
      // Three masthead rows and one urgency row precede the workspace.
      return screen.slice(4, -1).filter((line) => line.includes('│')).length
    }

    app.start()
    const dockedDividerRows = countDividerRows()
    // Interactive mode always shows the 3-row Composer Dock above the bottom rail (23 - 3 = 20)
    expect(dockedDividerRows).toBe(20)

    // 1. Composer accepts direct steering message cleanly
    for (const ch of '@global normal steer') {
      terminal.sendInput(ch)
    }
    terminal.sendInput('\r')
    expect(steered).toEqual([{ target: { scope: 'global' }, message: 'normal steer' }])

    // 2. Open Prune confirm -> cancel -> open Settings overlay
    app.openPruneConfirm()
    expect(app.isPruneConfirmOpen()).toBe(true)
    terminal.sendInput('n')
    expect(app.isPruneConfirmOpen()).toBe(false)

    app.openSettingsOverlay()
    expect(app.isSettingsOverlayOpen()).toBe(true)

    // 3. readOnly transition closes open Settings overlay, hides Composer Dock (+3 divider rows), and restores nav focus
    terminal.clearWrites()
    app.updateState({ ...stallState, readOnly: true })
    app.tui.renderNow()
    expect(app.isSettingsOverlayOpen()).toBe(false)
    expect(app.getComposerDock().isVisible()).toBe(false)
    expect(countDividerRows()).toBe(23)
    expect(terminal.getCombinedOutput()).not.toContain('\u001b[2J')

    const beforeNav = app.getSelectedAgentId()
    terminal.sendInput('k')
    expect(app.getSelectedAgentId()).not.toBe(beforeNav)
    app.stop(false)
  })

  it('stays open on completion with RESULT sheet and [f]/[s] follow-up dock, re-enters running mode cleanly, and exits via q with preserveScreen across 60/90/140 cols and NO_COLOR', () => {
    for (const color of ['truecolor', 'none'] as const) {
      for (const width of [60, 90, 140]) {
        const terminal = new VirtualTerminal({ columns: width, rows: 28 })
        const followUps: string[] = []
        const quitReasons: string[] = []
        const printed: string[] = []

        const completedState = createRunningState({
          status: 'completed',
          activeSlots: 0,
          urgency: null,
          completion: {
            outcome: 'completed',
            winnerAgentId: 'a0',
            winnerSummary: 'Delivered final architecture memo',
            promotionTarget: 'export /tmp/out',
            reportPath: '/tmp/out/SPRAWL_REPORT.md',
            resumeCommand: 'sprawl resume 8f3a',
            message: 'Accepted by user',
          },
        })

        const app = new ExposureRecordTui({
          state: completedState,
          terminal,
          themeOptions: { color },
          writeOutput: (text) => printed.push(text),
          actions: {
            onFollowUp: (message) => {
              followUps.push(message)
            },
            onPauseOrQuit: (reason) => {
              quitReasons.push(reason)
            },
          },
        })

        app.start()
        expect(app.getActiveTab()).toBe('result')
        expect(app.getNarrowPane()).toBe('result')
        const screen = app.tui.getScreenLines()
        for (const line of screen) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[38;')
            expect(line).not.toContain('\u001b[48;')
          }
        }
        const plain = screen.map(stripTerminalSequences).join('\n')
        expect(plain).toContain('RESULT · COMPLETE')
        expect(plain).toContain('Delivered final architecture memo')
        expect(plain).toContain('To: a0 ▾')
        expect(plain).toContain('Quit')

        // Switch to Nav mode via Tab, then jump to [2] #findings
        terminal.sendInput('\t')
        terminal.sendInput('2')
        app.tui.renderNow()
        expect(app.getActiveTab()).toBe('findings')
        const findingsScreen = app.tui.getScreenLines().map(stripTerminalSequences).join('\n')
        expect(findingsScreen).not.toContain('RESULT · COMPLETE')

        // Switch back to [5] Result via 'r' hotkey and verify '5' also works
        terminal.sendInput('r')
        app.tui.renderNow()
        expect(app.getActiveTab()).toBe('result')
        terminal.sendInput('1')
        terminal.sendInput('5')
        app.tui.renderNow()
        expect(app.getActiveTab()).toBe('result')

        // Press 'f' to focus Composer Dock and submit follow-up directly
        terminal.clearWrites()
        terminal.sendInput('f')
        expect(app.getFocusMode()).toBe('composer')
        app.tui.renderNow()
        const withDock = app.tui.getScreenLines()
        for (const line of withDock) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        expect(terminal.getCombinedOutput()).not.toContain('\u001b[2J')

        // Submit follow-up and transition back to running mode (Result tab hides & activeTab falls back to [1] Chat)
        for (const ch of 'dig deeper into failover') {
          terminal.sendInput(ch)
        }
        terminal.sendInput('\r')
        expect(followUps).toEqual(['dig deeper into failover'])

        app.updateState(createRunningState({ status: 'running', completion: null }))
        app.tui.renderNow()
        expect(app.getActiveTab()).toBe('channel')

        // Complete again -> switch to Nav via Tab -> 'q' exits preserving summary
        app.updateState(completedState)
        terminal.sendInput('\t')
        terminal.sendInput('q')
        expect(quitReasons).toEqual(['user_quit'])
        expect(printed.join('')).toContain('SPRAWL COMPLETE · 8f3a')
      }
    }
  })

  it('auto-detects light terminal via COLORFGBG, OSC 11, DEC mode 2031, and toggles Theme live inside Settings overlay across 60/90/140 cols & NO_COLOR', async () => {
    const lightZ2Rgb = (() => {
      const t = createExposureTheme({ color: 'truecolor', appearance: 'light' })
      const { r, g, b } = colorToRgb(t.colors.Z2)
      return `48;2;${String(r)};${String(g)};${String(b)}`
    })()
    const darkZ2Rgb = (() => {
      const t = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
      const { r, g, b } = colorToRgb(t.colors.Z2)
      return `48;2;${String(r)};${String(g)};${String(b)}`
    })()

    // 1. COLORFGBG="0;15" renders light archival-paper palette cleanly across 60/90/140 cols & NO_COLOR
    for (const color of ['truecolor', 'none'] as const) {
      for (const width of [60, 90, 140]) {
        const term = new VirtualTerminal({ columns: width, rows: 30 })
        const app = new ExposureRecordTui({
          state: createRunningState(),
          terminal: term,
          themeOptions: {
            color,
            mode: 'auto',
            env: { COLORFGBG: '0;15' },
            disableTerminalColorQuery: true,
          },
        })
        expect(app.getThemeAppearance()).toBe('light')
        const frame = app.renderFrame(width, 30)
        for (const line of frame) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[38;')
            expect(line).not.toContain('\u001b[48;')
          }
        }
        if (color === 'truecolor') {
          expect(frame[0]).toContain(lightZ2Rgb)
        }
      }
    }

    // 2. Live OSC 11 reply, DEC mode 2031 scheme change, and Settings overlay Theme toggle re-render without \x1b[2J
    const savedPayloads: Array<{ scope: string; theme?: string }> = []
    const terminal = new VirtualTerminal({ columns: 140, rows: 30 })
    const app = new ExposureRecordTui({
      state: createRunningState({
        settings: {
          workspaceMode: 'worktree',
          sandbox: false,
          activePoolNames: ['agy', 'pi'],
          defaultSaveScope: 'project',
          theme: 'auto',
        },
      }),
      terminal,
      themeOptions: {
        color: 'truecolor',
        mode: 'auto',
        env: {},
        terminalColorQueryTimeoutMs: 50,
      },
      actions: {
        onPersistTheme: (themeMode) => {
          savedPayloads.push({ scope: 'user', theme: themeMode })
          return '/home/user/.sprawl/config.json'
        },
        onSaveDefaults: (scope, guardrails) => {
          savedPayloads.push({
            scope,
            ...(guardrails.theme !== undefined ? { theme: guardrails.theme } : {}),
          })
          return '/tmp/.sprawl/config.json'
        },
      },
    })

    app.start()
    expect(app.getThemeAppearance()).toBe('dark')
    expect(app.tui.getScreenLines()[0]).toContain(darkZ2Rgb)

    terminal.clearWrites()
    // OSC 11 light reply + DA1 triggers instant light re-theme
    terminal.sendInput('\u001b]11;rgb:ffff/ffff/ffff\u0007')
    terminal.sendInput('\u001b[?1;2c')
    await Promise.resolve()
    app.tui.renderNow()
    expect(app.getThemeAppearance()).toBe('light')
    expect(app.tui.getScreenLines()[0]).toContain(lightZ2Rgb)
    expect(terminal.getCombinedOutput()).not.toContain('\u001b[2J')

    // DEC mode 2031 switch back to dark re-themes cleanly
    terminal.sendInput('\u001b[?997;1n')
    app.tui.renderNow()
    expect(app.getThemeAppearance()).toBe('dark')
    expect(app.tui.getScreenLines()[0]).toContain(darkZ2Rgb)

    // Switch to Nav mode via Tab, open 'c' Settings overlay, navigate down 5 times to Theme, toggle auto -> dark -> light (auto-persists globally)
    terminal.sendInput('\t')
    terminal.sendInput('c')
    expect(app.isSettingsOverlayOpen()).toBe(true)
    for (let i = 0; i < 5; i += 1) {
      terminal.sendInput('\u001b[B')
    }
    terminal.sendInput(' ') // auto -> dark
    expect(app.getThemePreference()).toBe('dark')
    terminal.sendInput(' ') // dark -> light
    expect(app.getThemePreference()).toBe('light')
    expect(app.getThemeAppearance()).toBe('light')
    app.tui.renderNow()
    expect(app.tui.getScreenLines()[0]).toContain(lightZ2Rgb)

    // [s] Save Defaults saves project guardrails without theme; Theme auto-persisted globally to user scope
    terminal.sendInput('s')
    expect(savedPayloads).toEqual([
      { scope: 'user', theme: 'dark' },
      { scope: 'user', theme: 'light' },
      { scope: 'project' },
    ])

    app.stop(false)
  })

  it('auto-focuses dedicated [5] Result tab in read-only inspect mode with scrollable long Markdown across 60/90/140 cols in dark and light themes', () => {
    const longMarkdown = [
      '# Comprehensive Synthesis',
      '',
      ...Array.from(
        { length: 24 },
        (_, i) => `- Section ${String(i + 1)}: verified detail line for scrolling verification.`,
      ),
    ].join('\n')

    for (const appearance of ['dark', 'light'] as const) {
      for (const width of [60, 90, 140]) {
        const terminal = new VirtualTerminal({ columns: width, rows: 18 })
        const app = new ExposureRecordTui({
          state: createRunningState({
            status: 'completed',
            readOnly: true,
            completion: {
              outcome: 'completed',
              winnerAgentId: 'a0',
              winnerHarness: 'claude',
              winnerProposalId: 'prop-long',
              winnerSummary: longMarkdown,
              promotionTarget: 'branch sprawl/8f3a',
              reportPath: '/tmp/8f3a/SPRAWL_REPORT.md',
              resumeCommand: 'sprawl resume 8f3a',
            },
          }),
          terminal,
          themeOptions: { color: 'truecolor', appearance },
        })

        app.start()
        expect(app.getActiveTab()).toBe('result')
        expect(app.getNarrowPane()).toBe('result')

        const topScreen = app.tui.getScreenLines()
        for (const line of topScreen) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const topPlain = topScreen.map(stripTerminalSequences).join('\n')
        expect(topPlain).toContain('Comprehensive Synthesis')
        expect(topPlain).toContain('Section 1:')
        expect(topPlain).toContain('READ-ONLY')

        // Scroll Result view down and verify scrollTop advances while pinned footer stays visible
        const scrollView = app.getActiveInspectorScrollView()
        expect(scrollView.scrollTop).toBe(0)
        scrollView.scrollBy(15)
        app.tui.renderNow()
        expect(scrollView.scrollTop).toBeGreaterThan(0)
        const scrolledPlain = app.tui.getScreenLines().map(stripTerminalSequences).join('\n')
        expect(scrolledPlain).toContain('READ-ONLY')

        app.stop(false)
      }
    }
  })

  it('toggles compact vs verbose Stream tool previews with v only when Stream tab/pane is active across wide, narrow, and read-only inspect modes', () => {
    const multiLineOut = Array.from({ length: 10 }, (_, i) => `row-${String(i + 1)} payload`).join(
      '\n',
    )
    const structuredStreamState = createRunningState({
      streamEntries: [
        {
          id: 'st-call',
          agentId: 'a1.2',
          timestamp: '10:04:12',
          kind: 'tool',
          eventKind: 'tool_call',
          toolCallId: 'tc-v1',
          toolName: 'run_command',
          toolArgs: { CommandLine: 'bun test' },
          toolSummary: 'bun test',
          text: 'run_command bun test',
        },
        {
          id: 'st-res',
          agentId: 'a1.2',
          timestamp: '10:04:13',
          kind: 'tool',
          eventKind: 'tool_result',
          toolCallId: 'tc-v1',
          toolName: 'run_command',
          toolOutput: multiLineOut,
          toolSummary: '10 lines · 150 B',
          isError: false,
          text: '10 lines · 150 B',
        },
      ],
    })

    // Wide live mode: 'v' does nothing on #findings, toggles on [4] Stream
    const wideTerm = new VirtualTerminal({ columns: 140, rows: 30 })
    const wideApp = new ExposureRecordTui({
      state: structuredStreamState,
      terminal: wideTerm,
      themeOptions: { color: 'none' },
    })
    wideApp.start()
    expect(wideApp.getActiveTab()).toBe('channel')
    wideTerm.sendInput('\t') // Switch to Nav mode
    wideTerm.sendInput('v')
    expect(wideApp.isStreamVerbose()).toBe(false)

    wideTerm.sendInput('4')
    expect(wideApp.getActiveTab()).toBe('stream')
    wideApp.tui.renderNow()
    const compactWide = wideApp.tui.getScreenLines().map(stripTerminalSequences).join('\n')
    expect(compactWide).toContain('Compact')
    expect(compactWide).toContain('row-1 payload')
    expect(compactWide).not.toContain('row-9 payload')

    wideTerm.sendInput('v')
    expect(wideApp.isStreamVerbose()).toBe(true)
    wideApp.tui.renderNow()
    const verboseWide = wideApp.tui.getScreenLines().map(stripTerminalSequences).join('\n')
    expect(verboseWide).toContain('Verbose')
    expect(verboseWide).toContain('row-9 payload')
    wideApp.stop(false)

    // Narrow read-only inspect mode (60 cols): 'v' ignored on [0] Tree, active on [4] Stream
    const narrowTerm = new VirtualTerminal({ columns: 60, rows: 28 })
    const narrowApp = new ExposureRecordTui({
      state: { ...structuredStreamState, readOnly: true },
      terminal: narrowTerm,
      themeOptions: { color: 'truecolor', appearance: 'light' },
      initialNarrowPane: 'tree',
    })
    narrowApp.start()
    narrowTerm.sendInput('v')
    expect(narrowApp.isStreamVerbose()).toBe(false)

    narrowTerm.sendInput('4')
    expect(narrowApp.getNarrowPane()).toBe('stream')
    narrowTerm.sendInput('v')
    expect(narrowApp.isStreamVerbose()).toBe(true)
    narrowApp.tui.renderNow()
    const narrowLines = narrowApp.tui.getScreenLines()
    for (const line of narrowLines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(60)
    }
    expect(narrowLines.map(stripTerminalSequences).join('\n')).toContain('row-9 payload')
    narrowApp.stop(false)
  })

  it('supports [n] Launcher directly on completed/failed runs and with inline pause confirmation during active runs without hotkey collisions', () => {
    // 1. Mid-run confirmation across 60/90/140 cols & NO_COLOR: n opens confirm, Esc/n cancels, y/Enter confirms
    for (const color of ['truecolor', 'none'] as const) {
      for (const width of [60, 90, 140]) {
        const terminal = new VirtualTerminal({ columns: width, rows: 28 })
        let returnCount = 0
        const printed: string[] = []
        const app = new ExposureRecordTui({
          state: createRunningState({ status: 'running', canReturnToLauncher: true }),
          terminal,
          themeOptions: { color },
          writeOutput: (text) => printed.push(text),
          actions: {
            onReturnToLauncher: () => {
              returnCount += 1
            },
          },
        })

        app.start()
        terminal.sendInput('\t') // Switch Composer -> Nav mode
        terminal.clearWrites()
        terminal.sendInput('n')
        expect(app.isReturnConfirmOpen()).toBe(true)
        app.tui.renderNow()
        const confirmLines = app.tui.getScreenLines()
        for (const line of confirmLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        expect(confirmLines.map(stripTerminalSequences).join('\n')).toContain('return to Launcher?')
        expect(terminal.getCombinedOutput()).not.toContain('\u001b[2J')

        // Esc cancels immediately without interrupting run
        terminal.sendInput('\u001b')
        expect(app.isReturnConfirmOpen()).toBe(false)
        expect(returnCount).toBe(0)
        expect(terminal.isStarted).toBe(true)

        // Second 'n' then 'n' also cancels cleanly
        terminal.sendInput('n')
        expect(app.isReturnConfirmOpen()).toBe(true)
        terminal.sendInput('n')
        expect(app.isReturnConfirmOpen()).toBe(false)
        expect(returnCount).toBe(0)

        // 'n' then 'y' confirms, stops TUI cleanly without dumping shutdown summary, and invokes onReturnToLauncher
        terminal.sendInput('n')
        expect(app.isReturnConfirmOpen()).toBe(true)
        terminal.sendInput('y')
        expect(app.isReturnConfirmOpen()).toBe(false)
        expect(returnCount).toBe(1)
        expect(terminal.isStarted).toBe(false)
        expect(printed).toEqual([])
      }
    }

    // 2. Pressing 'n' while Steer dock, Prune confirm, or Settings overlay is focused must NOT trigger return-to-Launcher
    const guardTerm = new VirtualTerminal({ columns: 120, rows: 28 })
    let guardReturns = 0
    const steeredMessages: string[] = []
    const guardState = createRunningState({
      status: 'running',
      canReturnToLauncher: true,
    })
    const guardApp = new ExposureRecordTui({
      state: guardState,
      terminal: guardTerm,
      themeOptions: { color: 'none' },
      actions: {
        onSteer: (_target, msg) => {
          steeredMessages.push(msg)
        },
        onReturnToLauncher: () => {
          guardReturns += 1
        },
      },
    })
    guardApp.start()

    // Composer captures 'n' as text
    guardTerm.sendInput('n')
    guardTerm.sendInput('o')
    guardTerm.sendInput('w')
    guardTerm.sendInput('\r')
    expect(steeredMessages).toEqual(['now'])
    expect(guardApp.isReturnConfirmOpen()).toBe(false)
    expect(guardReturns).toBe(0)

    // Switch to Nav mode via Tab: Prune confirm bar captures 'n' as cancel
    guardTerm.sendInput('\t')
    guardTerm.sendInput('p')
    expect(guardApp.isPruneConfirmOpen()).toBe(true)
    guardTerm.sendInput('n')
    expect(guardApp.isPruneConfirmOpen()).toBe(false)
    expect(guardApp.isReturnConfirmOpen()).toBe(false)

    // Settings overlay prevents top-level 'n'
    guardTerm.sendInput('c')
    expect(guardApp.isSettingsOverlayOpen()).toBe(true)
    guardTerm.sendInput('n')
    expect(guardApp.isReturnConfirmOpen()).toBe(false)
    guardTerm.sendInput('\u001b')

    // Auto-closes open return confirm bar if run completes in the background
    guardTerm.sendInput('n')
    expect(guardApp.isReturnConfirmOpen()).toBe(true)
    guardApp.updateState({
      ...guardState,
      status: 'completed',
      completion: {
        outcome: 'completed',
        winnerAgentId: 'a0',
        winnerSummary: 'Done',
        resumeCommand: 'sprawl resume 8f3a',
      },
    })
    expect(guardApp.isReturnConfirmOpen()).toBe(false)

    // Post-completion: Composer captures 'n' as text; Nav-mode 'n' returns immediately without confirmation
    guardTerm.sendInput('f')
    expect(guardApp.getFocusMode()).toBe('composer')
    guardTerm.sendInput('n')
    expect(guardReturns).toBe(0)
    guardTerm.sendInput('\t')
    expect(guardApp.getFocusMode()).toBe('nav')

    guardTerm.sendInput('n')
    expect(guardReturns).toBe(1)
    expect(guardTerm.isStarted).toBe(false)

    // 3. When canReturnToLauncher is false/unset, 'n' is a no-op on both live and completed states
    const disabledTerm = new VirtualTerminal({ columns: 120, rows: 28 })
    let disabledReturns = 0
    const disabledApp = new ExposureRecordTui({
      state: createRunningState({ status: 'completed', canReturnToLauncher: false }),
      terminal: disabledTerm,
      themeOptions: { color: 'none' },
      actions: {
        onReturnToLauncher: () => {
          disabledReturns += 1
        },
      },
    })
    disabledApp.start()
    disabledTerm.sendInput('\t')
    disabledTerm.sendInput('n')
    expect(disabledReturns).toBe(0)
    expect(disabledTerm.isStarted).toBe(true)
    disabledApp.stop(false)
  })

  it('passes full-matrix 60/90/140 x dark/light/256/NO_COLOR audit with full-bleed zone fills, pinned Stream header, truthful Result footer, and zero stale unread badges on terminal runs', () => {
    const longStream = Array.from({ length: 28 }, (_, i) => ({
      id: `m-${String(i)}`,
      agentId: 'a1.2',
      timestamp: '10:05:00',
      kind: 'output' as const,
      eventKind: 'assistant_text' as const,
      turnNumber: i + 1,
      text: `Stream turn ${String(i + 1)} verified output.`,
    }))
    const completedMatrixState = createRunningState({
      status: 'completed',
      activeSlots: 0,
      canReturnToLauncher: true,
      urgency: null,
      streamEntries: longStream,
      completion: {
        outcome: 'completed',
        winnerAgentId: 'a1.2',
        winnerHarness: 'agy',
        winnerProposalId: 'p4',
        winnerSummary: 'Adopted warp-aligned gather with +33.6% speedup.',
        promotionTarget: 'branch sprawl/8f3a',
        reportPath: '/tmp/8f3a/SPRAWL_REPORT.md',
        resumeCommand: 'sprawl resume 8f3a',
      },
    })

    const modes = [
      { color: 'truecolor' as const, appearance: 'dark' as const },
      { color: 'truecolor' as const, appearance: 'light' as const },
      { color: '256color' as const, appearance: 'light' as const },
      { color: 'none' as const, appearance: 'dark' as const },
    ]
    const viewports = [
      { w: 60, h: 24 },
      { w: 90, h: 30 },
      { w: 140, h: 40 },
    ]

    for (const mode of modes) {
      for (const vp of viewports) {
        // 1. Completed run opens cleanly on [5] Result with zero stale unread badges
        const appComp = new ExposureRecordTui({
          state: completedMatrixState,
          terminal: new VirtualTerminal({ columns: vp.w, rows: vp.h }),
          themeOptions: { ...mode, disableTerminalColorQuery: true },
        })
        expect(appComp.getUnreadCounts()).toEqual({
          channel: 0,
          findings: 0,
          deadEnds: 0,
          stream: 0,
        })
        const resultFrame = appComp.renderFrame(vp.w, vp.h)
        expect(resultFrame).toHaveLength(vp.h)
        const resultPlain = resultFrame.map(stripTerminalSequences).join('\n')
        if (vp.w >= 80) {
          expect(resultPlain).toContain('[1-4]')
          expect(resultPlain).not.toContain('[0-4] Panes')
        } else {
          expect(resultPlain).toContain('[0-4] Panes')
        }
        for (const line of resultFrame) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(vp.w)
          if (mode.color === 'none') {
            expect(line).not.toContain('\u001b[38;')
            expect(line).not.toContain('\u001b[48;')
          } else {
            assertFullRowBackgroundCoverage(line, vp.w)
          }
        }
        appComp.stop(false)

        // 2. Live run tabs [1] Channel, [2] #findings, [3] #dead-ends, [4] Stream + Settings overlay
        const liveMatrixState = createRunningState({
          streamEntries: longStream,
          canReturnToLauncher: true,
          settings: {
            workspaceMode: 'worktree',
            sandbox: false,
            activePoolNames: ['agy', 'pi'],
            defaultSaveScope: 'project',
          },
        })
        const liveTerm = new VirtualTerminal({ columns: vp.w, rows: vp.h })
        const appLive = new ExposureRecordTui({
          state: liveMatrixState,
          terminal: liveTerm,
          themeOptions: { ...mode, disableTerminalColorQuery: true },
          initialTab: 'channel',
          initialNarrowPane: 'channel',
        })
        appLive.start()

        const checkLiveScreen = (lines: readonly string[]): void => {
          expect(lines).toHaveLength(vp.h)
          for (const line of lines) {
            expect(visibleWidth(line)).toBeLessThanOrEqual(vp.w)
            if (mode.color === 'none') {
              expect(line).not.toContain('\u001b[38;')
              expect(line).not.toContain('\u001b[48;')
            } else {
              assertFullRowBackgroundCoverage(line, vp.w)
            }
          }
        }

        // [1] Channel, [2] #findings, [3] #dead-ends, [4] Stream
        for (const tab of ['channel', 'findings', 'dead-ends', 'stream'] as const) {
          appLive.selectPane(tab)
          appLive.tui.renderNow()
          const screen = appLive.tui.getScreenLines()
          checkLiveScreen(screen)
          if (tab === 'stream') {
            const streamPlain = screen.map(stripTerminalSequences).join('\n')
            expect(streamPlain).toContain('STREAM · a1.2')
            expect(streamPlain).toContain('Compact')
          }
        }

        // Switch to Nav mode via Tab, then open SettingsOverlay via 'c' (verifies 50-col overlay on 60-col viewport has zero mid-token truncation)
        liveTerm.sendInput('\t')
        liveTerm.sendInput('c')
        expect(appLive.isSettingsOverlayOpen()).toBe(true)
        appLive.tui.renderNow()
        const settingsScreen = appLive.tui.getScreenLines()
        checkLiveScreen(settingsScreen)
        const settingsPlain = settingsScreen.map(stripTerminalSequences).join('\n')
        expect(settingsPlain).toContain('SETTINGS')
        expect(settingsPlain).toContain('Save Defaults')
        expect(settingsPlain).toContain('[Esc] Close')
        if (vp.h >= 30) {
          expect(settingsPlain).toContain('[j/k/↑↓] Move · [Enter/Space] Change')
        }
        expect(settingsPlain).not.toContain('[E...')
        expect(settingsPlain).not.toContain('...')
        if (vp.w === 60 && vp.h === 24) {
          // Also resize to 60x30 (overlay 50 cols x maxHeight 24) so SettingsList hint row is visible and untruncated
          liveTerm.resize(60, 30)
          appLive.tui.renderNow()
          const tallSettingsScreen = appLive.tui.getScreenLines()
          const tallSettingsPlain = tallSettingsScreen.map(stripTerminalSequences).join('\n')
          expect(tallSettingsPlain).toContain('[j/k/↑↓] Move · [Enter/Space] Change')
          expect(tallSettingsPlain).not.toContain('[E...')
          expect(tallSettingsPlain).not.toContain('...')
          liveTerm.resize(vp.w, vp.h)
        }
        liveTerm.sendInput('\u001b')
        expect(appLive.isSettingsOverlayOpen()).toBe(false)

        appLive.stop(false)
      }
    }
  })

  it('recomputes full-height background fills on live vertical resize (140x30->140x36, 60x24->60x30) and openSteer -> tab switch -> Esc close with zero unstyled voids across left and right panes', () => {
    const shortLiveState = createRunningState({
      urgency: null,
      channelMessages: [],
      findings: [],
      deadEnds: [],
      streamEntries: [],
    })

    // 1. Wide Light live vertical resize (140x30 -> 140x36) across all inspector tabs + Result tab
    const wideTerm = new VirtualTerminal({ columns: 140, rows: 30 })
    const wideApp = new ExposureRecordTui({
      state: shortLiveState,
      terminal: wideTerm,
      themeOptions: { color: 'truecolor', appearance: 'light', disableTerminalColorQuery: true },
      initialTab: 'findings',
    })
    wideApp.start()
    for (const row of wideApp.tui.getScreenLines()) {
      assertFullRowBackgroundCoverage(row, 140)
    }

    wideTerm.resize(140, 36)
    wideApp.tui.renderNow()
    const resizedWide = wideApp.tui.getScreenLines()
    expect(resizedWide).toHaveLength(36)
    for (const row of resizedWide) {
      assertFullRowBackgroundCoverage(row, 140)
    }

    // 2. openSteer -> switch tabs (channel / dead-ends / stream / findings) -> Esc close at 140x30 Light
    wideTerm.resize(140, 30)
    wideApp.tui.renderNow()
    wideApp.openSteer('global')
    wideApp.tui.renderNow()
    expect(wideApp.isSteerOpen()).toBe(true)
    for (const row of wideApp.tui.getScreenLines()) {
      assertFullRowBackgroundCoverage(row, 140)
    }

    for (const tab of ['channel', 'dead-ends', 'stream', 'findings'] as const) {
      wideApp.selectPane(tab)
      wideApp.tui.renderNow()
      for (const row of wideApp.tui.getScreenLines()) {
        assertFullRowBackgroundCoverage(row, 140)
      }
    }

    wideTerm.sendInput('\u001b')
    expect(wideApp.isSteerOpen()).toBe(false)
    wideApp.tui.renderNow()
    const afterCloseWide = wideApp.tui.getScreenLines()
    expect(afterCloseWide).toHaveLength(30)
    for (const row of afterCloseWide) {
      assertFullRowBackgroundCoverage(row, 140)
    }

    // Also verify every previously-cached tab re-expands to full height after Esc close
    for (const tab of ['channel', 'dead-ends', 'stream'] as const) {
      wideApp.selectPane(tab)
      wideApp.tui.renderNow()
      for (const row of wideApp.tui.getScreenLines()) {
        assertFullRowBackgroundCoverage(row, 140)
      }
    }

    // Transition to completed (Result tab) and resize vertically 140x30 -> 140x38
    wideApp.updateState(
      createRunningState({
        status: 'completed',
        urgency: null,
        findings: [],
        completion: {
          outcome: 'completed',
          winnerAgentId: 'a0',
          winnerSummary: 'Short final answer.',
          resumeCommand: 'sprawl resume 8f3a',
        },
      }),
    )
    wideApp.selectPane('result')
    wideApp.tui.renderNow()
    wideTerm.resize(140, 38)
    wideApp.tui.renderNow()
    const resizedResult = wideApp.tui.getScreenLines()
    expect(resizedResult).toHaveLength(38)
    for (const row of resizedResult) {
      assertFullRowBackgroundCoverage(row, 140)
    }
    wideApp.stop(false)

    // 3. Narrow Light live vertical resize (60x24 -> 60x30) across Tree and Inspector panes
    const narrowTerm = new VirtualTerminal({ columns: 60, rows: 24 })
    const narrowApp = new ExposureRecordTui({
      state: shortLiveState,
      terminal: narrowTerm,
      themeOptions: { color: 'truecolor', appearance: 'light', disableTerminalColorQuery: true },
      initialNarrowPane: 'tree',
    })
    narrowApp.start()
    narrowTerm.resize(60, 30)
    narrowApp.tui.renderNow()
    const resizedNarrowTree = narrowApp.tui.getScreenLines()
    expect(resizedNarrowTree).toHaveLength(30)
    for (const row of resizedNarrowTree) {
      assertFullRowBackgroundCoverage(row, 60)
    }

    for (const pane of ['channel', 'findings', 'dead-ends', 'stream'] as const) {
      narrowTerm.resize(60, 24)
      narrowApp.selectPane(pane)
      narrowApp.tui.renderNow()
      narrowTerm.resize(60, 30)
      narrowApp.tui.renderNow()
      const resizedNarrowPane = narrowApp.tui.getScreenLines()
      expect(resizedNarrowPane).toHaveLength(30)
      for (const row of resizedNarrowPane) {
        assertFullRowBackgroundCoverage(row, 60)
      }
    }
    narrowApp.stop(false)
  })

  describe('Exposure Cadence live timer lifecycle & reduced-motion fallback', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('runs the ~400ms Exposure Cadence timer only while workers are running, pulses Lineage gutter & Stream/Channel timers without \\x1b[2J wipes, and stops cleanly on idle', () => {
      vi.useFakeTimers()
      const baseNow = 10_000_000
      vi.setSystemTime(baseNow)

      const makeLiveState = (
        status: 'running' | 'sleeping' | 'completed',
        runStatus: 'running' | 'completed' = 'running',
      ): ExposureState =>
        createRunningState({
          status: runStatus,
          agents: [
            {
              id: 'a0',
              parentId: null,
              depth: 0,
              hypothesis: 'Lead synthesis',
              harness: 'pi',
              status,
              ageLabel: '14s',
              scopedChannelId: 'ch-root',
              scopedChannelName: '#root',
              ...(status === 'running'
                ? {
                    liveActivity: {
                      phase: 'thinking' as const,
                      phaseStartedAtMs: baseNow - 14_000,
                      runningSinceMs: baseNow - 18_000,
                    },
                  }
                : {}),
            },
          ],
          channelMessages: [
            {
              id: 90,
              channelKind: 'scoped',
              channelId: 'ch-root',
              agentId: null,
              senderLabel: 'human',
              badge: 'FOLLOW-UP',
              body: 'Verify edge case handling.',
              createdAt: '2026-12-30T10:05:00.000Z',
            },
          ],
          streamEntries: [
            {
              id: 'st-live-1',
              agentId: 'a0',
              timestamp: '10:05:01',
              kind: 'output',
              eventKind: 'assistant_text',
              text: 'Inspecting edge cases…',
            },
          ],
        })

      const terminal = new VirtualTerminal({ columns: 120, rows: 24 })
      const app = new ExposureRecordTui({
        state: makeLiveState('running'),
        terminal,
        themeOptions: { color: 'truecolor', appearance: 'dark', env: {} },
        initialTab: 'stream',
        nowMs: () => Date.now(),
      })

      // Before start(): no timer running, static fallback frame
      expect(app.isCadenceTimerActive()).toBe(false)
      expect(app.getCadenceFrame()).toBeUndefined()

      app.start()
      expect(app.isCadenceTimerActive()).toBe(true)
      expect(app.getCadenceFrame()).toBe(0)

      const firstScreen = app.tui.getScreenLines().map(stripTerminalSequences).join('\n')
      expect(firstScreen).toContain('░▒')
      expect(firstScreen).toContain('▒ Thinking… · 14s')

      // Advance 400ms * 3: cycles ▒▓ -> ▓▒ -> ▒░ and advances elapsed seconds via differential render only
      terminal.clearWrites()
      vi.advanceTimersByTime(400)
      app.tui.renderNow()
      expect(app.getCadenceFrame()).toBe(1)
      expect(app.tui.getScreenLines().map(stripTerminalSequences).join('\n')).toContain('▒▓')

      vi.advanceTimersByTime(400)
      app.tui.renderNow()
      expect(app.getCadenceFrame()).toBe(2)
      expect(app.tui.getScreenLines().map(stripTerminalSequences).join('\n')).toContain('▓▒')

      vi.advanceTimersByTime(400)
      app.tui.renderNow()
      expect(app.getCadenceFrame()).toBe(3)
      const screenAfter1200 = app.tui.getScreenLines().map(stripTerminalSequences).join('\n')
      expect(screenAfter1200).toContain('▒░')
      expect(screenAfter1200).toContain('▒ Thinking… · 15s')

      // Zero full-screen \x1b[2J wipes during cadence differential updates
      expect(terminal.getCombinedOutput()).not.toContain('\u001b[2J')

      // Switch to [1] Channel -> immediately displays quiet live inline working row
      app.selectPane('channel')
      app.tui.renderNow()
      const channelScreen = app.tui.getScreenLines().map(stripTerminalSequences).join('\n')
      expect(channelScreen).toContain('Verify edge case handling.')
      expect(channelScreen).toContain('▒ a0 [pi] working · 19s · [4] Stream to watch live')

      // Transition all agents to sleeping -> cadence timer stops immediately (0 idle CPU)
      app.updateState(makeLiveState('sleeping'))
      app.tui.renderNow()
      expect(app.isCadenceTimerActive()).toBe(false)
      expect(app.getCadenceFrame()).toBeUndefined()
      const sleepingScreen = app.tui.getScreenLines().map(stripTerminalSequences).join('\n')
      expect(sleepingScreen).toContain('░░')
      expect(sleepingScreen).not.toContain('working ·')

      terminal.clearWrites()
      vi.advanceTimersByTime(4_000)
      expect(terminal.getCombinedOutput()).toBe('')

      // Restarting work resumes the cadence timer cleanly, and stop() clears it
      app.updateState(makeLiveState('running'))
      expect(app.isCadenceTimerActive()).toBe(true)
      app.stop(false)
      expect(app.isCadenceTimerActive()).toBe(false)
      expect(app.getCadenceFrame()).toBeUndefined()
    })

    it('honors SPRAWL_REDUCED_MOTION=1 and REDUCED_MOTION=1 with static ▒▒ gutter and zero cadence timer while keeping live Stream/Channel strips across 60/90/140 and NO_COLOR', () => {
      vi.useFakeTimers()
      const now = 20_000_000
      vi.setSystemTime(now)

      const state = createRunningState({
        agents: [
          {
            id: 'a0',
            parentId: null,
            depth: 0,
            hypothesis: 'Reduced motion worker',
            harness: 'pi',
            status: 'running',
            ageLabel: '18s',
            liveActivity: {
              phase: 'tool',
              toolName: 'read_file',
              toolTarget: 'src/tui/exposure-app.ts',
              phaseStartedAtMs: now - 11_000,
              runningSinceMs: now - 18_000,
            },
          },
        ],
      })

      for (const env of [{ SPRAWL_REDUCED_MOTION: '1' }, { REDUCED_MOTION: '1' }]) {
        for (const { width, color, appearance } of [
          { width: 60, color: 'none' as const, appearance: 'dark' as const },
          { width: 90, color: 'truecolor' as const, appearance: 'light' as const },
          { width: 140, color: 'truecolor' as const, appearance: 'dark' as const },
        ]) {
          const terminal = new VirtualTerminal({ columns: width, rows: 24 })
          const app = new ExposureRecordTui({
            state,
            terminal,
            themeOptions: { color, appearance, env },
            initialTab: 'stream',
            initialNarrowPane: 'tree',
            nowMs: () => now,
          })
          app.start()
          expect(app.isReducedMotion()).toBe(true)
          expect(app.isCadenceTimerActive()).toBe(false)
          expect(app.getCadenceFrame()).toBeUndefined()

          // Static ▒▒ gutter never animates across elapsed fake timer ticks
          vi.advanceTimersByTime(1_600)
          app.tui.renderNow()
          const initialPlain = app.tui.getScreenLines().map(stripTerminalSequences).join('\n')
          expect(initialPlain).toContain('▒▒')

          // Stream tab still shows live tool activity footer without exceeding width
          app.selectPane('stream')
          app.tui.renderNow()
          const streamLines = app.tui.getScreenLines()
          for (const line of streamLines) {
            expect(visibleWidth(line)).toBeLessThanOrEqual(width)
            if (color === 'none') {
              expect(hasColorOrStyleSgr(line)).toBe(false)
            }
          }
          const streamPlain = streamLines.map(stripTerminalSequences).join('\n')
          expect(streamPlain).toContain('▓ Running read_file (')
          expect(streamPlain).toContain('· 11s')

          // Channel tab still shows quiet live working status row
          app.selectPane('channel')
          app.tui.renderNow()
          const channelLines = app.tui.getScreenLines()
          for (const line of channelLines) {
            expect(visibleWidth(line)).toBeLessThanOrEqual(width)
            if (color === 'none') {
              expect(hasColorOrStyleSgr(line)).toBe(false)
            }
          }
          expect(channelLines.map(stripTerminalSequences).join('\n')).toContain(
            '▒ a0 [pi] working · 18s',
          )

          app.stop(false)
        }
      }
    })
  })

  it('supports end-to-end SGR mouse clicks across Dashboard rail, Urgency band, Steer dock, Confirm bars, Settings overlay, Stream, Channel, Result, outside-click dismissal, and native drag-to-select', () => {
    const clickNeedleOnScreen = (
      term: VirtualTerminal,
      lines: readonly string[],
      needle: string,
      rowFilter?: (rowIdx: number) => boolean,
    ): { row: number; col: number } => {
      for (let r = 0; r < lines.length; r += 1) {
        if (rowFilter && !rowFilter(r)) {
          continue
        }
        const plain = stripTerminalSequences(lines[r] ?? '')
        const idx = plain.indexOf(needle)
        if (idx >= 0) {
          sendSgrClick(term, idx + 1, r)
          return { row: r, col: idx }
        }
      }
      throw new Error(`Could not find "${needle}" on screen`)
    }

    const longToolOutput = Array.from({ length: 14 }, (_, i) => `tool-row-${String(i + 1)}`).join(
      '\n',
    )
    const now = 1_735_689_620_000
    const liveState = createRunningState({
      canReturnToLauncher: true,
      urgency: {
        kind: 'critical_stall',
        agentId: 'a1.2',
        summary: 'No breakthroughs for 12m; ready to expand.',
      },
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead orchestrator',
          harness: 'claude',
          status: 'running',
          ageLabel: '10s',
          liveActivity: {
            phase: 'thinking',
            phaseStartedAtMs: now - 5_000,
            runningSinceMs: now - 10_000,
          },
        },
        {
          id: 'a1',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Partitioned lock-free ring buffer',
          harness: 'agy',
          status: 'running',
          isLeading: true,
          ageLabel: '4m',
        },
        {
          id: 'a1.2',
          parentId: 'a1',
          depth: 2,
          hypothesis: 'Adaptive backoff queue',
          harness: 'pi',
          status: 'running',
          ageLabel: '12m',
        },
      ],
      streamEntries: [
        {
          id: 's-tc',
          agentId: 'a1.2',
          timestamp: '10:00:01',
          kind: 'tool',
          eventKind: 'tool_call',
          toolCallId: 'c1',
          toolName: 'bash',
          text: 'bash bench',
        },
        {
          id: 's-tr',
          agentId: 'a1.2',
          timestamp: '10:00:02',
          kind: 'tool',
          eventKind: 'tool_result',
          toolCallId: 'c1',
          toolName: 'bash',
          toolOutput: longToolOutput,
          text: longToolOutput,
        },
      ],
    })

    const expanded: string[] = []
    const pruned: string[] = []
    const steered: Array<{ scope: string; message: string }> = []
    const guardrailUpdates: Array<Record<string, unknown>> = []
    let returnedToLauncher = 0
    let quitCount = 0

    const term = new VirtualTerminal({ columns: 140, rows: 32 })
    const app = new ExposureRecordTui({
      state: liveState,
      terminal: term,
      initialTab: 'channel',
      themeOptions: { color: 'truecolor', disableTerminalColorQuery: true },
      nowMs: () => now,
      actions: {
        onExpand: (id) => {
          expanded.push(id)
        },
        onPrune: (id) => {
          pruned.push(id)
        },
        onSteer: (target, message) => {
          steered.push({ scope: target.scope, message })
        },
        onUpdateGuardrails: (patch) => {
          guardrailUpdates.push({ ...patch })
        },
        onReturnToLauncher: () => {
          returnedToLauncher += 1
        },
        onPauseOrQuit: () => {
          quitCount += 1
        },
      },
    })
    app.start()

    // 1. Urgency band clicks: agent ID selects a1.2 (composer stays addressed to a0!), [x] Expand expands a1.2, [s] Steer targets a1.2
    expect(app.getSelectedAgentId()).toBe('a1')
    expect(app.getComposerTarget()).toBe('a0')
    const urgencyRow = app.tui.getScreenLines().findIndex((line) => line.includes('STALLED'))
    expect(urgencyRow).toBe(3)
    clickNeedleOnScreen(term, app.tui.getScreenLines(), 'a1.2', (r) => r === urgencyRow)
    app.tui.renderNow()
    expect(app.getSelectedAgentId()).toBe('a1.2')
    expect(app.getComposerTarget()).toBe('a0')

    clickNeedleOnScreen(term, app.tui.getScreenLines(), '[x] Expand', (r) => r === urgencyRow)
    app.tui.renderNow()
    expect(expanded).toEqual(['a1.2'])

    clickNeedleOnScreen(term, app.tui.getScreenLines(), '[s] Steer', (r) => r === urgencyRow)
    app.tui.renderNow()
    expect(app.getFocusMode()).toBe('composer')
    expect(app.getComposerTarget()).toBe('a1.2')

    // 2. ComposerDock clicks: cycle target pill back to a0
    clickNeedleOnScreen(term, app.tui.getScreenLines(), 'To: a1.2 ▾')
    app.tui.renderNow()
    expect(app.getComposerTarget()).toBe('a0')

    // 3. Chat live working strip [4] Stream click switches to Stream tab
    clickNeedleOnScreen(term, app.tui.getScreenLines(), '[4] Stream')
    app.tui.renderNow()
    expect(app.getActiveTab()).toBe('stream')

    // 4. Stream header v Compact pill & tool card [v] collapse row toggle verbosity
    expect(app.isStreamVerbose()).toBe(false)
    clickNeedleOnScreen(term, app.tui.getScreenLines(), 'Compact')
    app.tui.renderNow()
    expect(app.isStreamVerbose()).toBe(true)
    clickNeedleOnScreen(term, app.tui.getScreenLines(), '[v] collapse')
    app.tui.renderNow()
    expect(app.isStreamVerbose()).toBe(false)
    clickNeedleOnScreen(term, app.tui.getScreenLines(), '[v] expand')
    app.tui.renderNow()
    expect(app.isStreamVerbose()).toBe(true)

    // 5. Switch to Nav mode via Tab on rail click, then click Prune -> opens PruneConfirmBar -> click OUTSIDE confirm bar cancels cleanly!
    clickNeedleOnScreen(term, app.tui.getScreenLines(), 'Nav mode', (r) => r === 31)
    app.tui.renderNow()
    expect(app.getFocusMode()).toBe('nav')
    clickNeedleOnScreen(term, app.tui.getScreenLines(), 'Prune', (r) => r === 31)
    app.tui.renderNow()
    expect(app.isPruneConfirmOpen()).toBe(true)
    sendSgrClick(term, 5, 0) // click top strip outside confirm bar
    app.tui.renderNow()
    expect(app.isPruneConfirmOpen()).toBe(false)
    expect(pruned).toEqual([])

    // Reopen Prune via rail and click y Yes -> confirms prune
    clickNeedleOnScreen(term, app.tui.getScreenLines(), 'Prune', (r) => r === 31)
    app.tui.renderNow()
    clickNeedleOnScreen(term, app.tui.getScreenLines(), 'Yes', (r) => r === 31)
    app.tui.renderNow()
    expect(app.isPruneConfirmOpen()).toBe(false)
    expect(pruned).toEqual(['a1.2'])

    // 6. Bottom rail click Config -> opens SettingsOverlay -> click Max concurrent + preset 8 + Apply -> click OUTSIDE overlay dismisses it!
    clickNeedleOnScreen(term, app.tui.getScreenLines(), 'Config', (r) => r === 31)
    app.tui.renderNow()
    expect(app.isSettingsOverlayOpen()).toBe(true)
    clickNeedleOnScreen(term, app.tui.getScreenLines(), 'Max concurrent')
    app.tui.renderNow()
    clickNeedleOnScreen(term, app.tui.getScreenLines(), '[8]')
    app.tui.renderNow()
    clickNeedleOnScreen(term, app.tui.getScreenLines(), '[Enter] Apply')
    app.tui.renderNow()
    expect(guardrailUpdates).toEqual([{ maxConcurrent: 8 }])

    // Clicking outside SettingsOverlay on top-left corner (0, 0) dismisses overlay cleanly
    sendSgrClick(term, 0, 0)
    app.tui.renderNow()
    expect(app.isSettingsOverlayOpen()).toBe(false)

    // 7. Native drag-to-select clipboard copy works without being hijacked by mouse handlers
    term.sendInput('\u001b[<0;5;5M')
    term.sendInput('\u001b[<32;15;5M')
    term.sendInput('\u001b[<0;15;5m')
    app.tui.renderNow()
    expect(app.tui.hasActiveSelection()).toBe(true)

    // 8. Click Launcher on bottom rail -> ReturnToLauncherConfirmBar -> click outside cancels
    clickNeedleOnScreen(term, app.tui.getScreenLines(), 'Launcher', (r) => r === 31)
    app.tui.renderNow()
    expect(app.isReturnConfirmOpen()).toBe(true)
    sendSgrClick(term, 5, 0)
    app.tui.renderNow()
    expect(app.isReturnConfirmOpen()).toBe(false)
    expect(returnedToLauncher).toBe(0)

    // 9. Completed run with [5] Result tab: click Result footer [f] Follow up, [1-4] Browse, [q] Exit
    app.updateState(
      createRunningState({
        status: 'completed',
        canReturnToLauncher: true,
        completion: {
          outcome: 'completed',
          winnerAgentId: 'a0',
          winnerSummary: 'All benchmarks passed.',
          reportPath: '/tmp/sprawl/SPRAWL_REPORT.md',
          resumeCommand: 'sprawl resume run-1',
        },
      }),
    )
    app.selectPane('result')
    app.tui.renderNow()
    clickNeedleOnScreen(term, app.tui.getScreenLines(), 'Ask a0 a follow-up')
    app.tui.renderNow()
    expect(app.getFocusMode()).toBe('composer')

    clickNeedleOnScreen(term, app.tui.getScreenLines(), '[1-4]')
    app.tui.renderNow()
    expect(app.getActiveTab()).toBe('channel')

    // Click Quit on bottom rail
    clickNeedleOnScreen(term, app.tui.getScreenLines(), 'Quit', (r) => r === 31)
    expect(quitCount).toBe(1)
    expect(steered).toEqual([])
    app.stop(false)
  })

  it('handles rapid SGR double-clicks in SettingsOverlayComponent and SteerDockComponent without TuiAltScreen word-selection swallowing the second click', () => {
    const term = new VirtualTerminal({ columns: 140, rows: 32 })
    const savedScopes: string[] = []
    const app = new ExposureRecordTui({
      state: createRunningState({
        settings: {
          workspaceMode: 'worktree',
          sandbox: false,
          activePoolNames: ['agy', 'pi'],
          defaultSaveScope: 'project',
        },
      }),
      terminal: term,
      themeOptions: {
        color: 'truecolor',
        mode: 'dark',
        appearance: 'dark',
        disableTerminalColorQuery: true,
      },
      actions: {
        onSaveDefaults: (scope) => {
          savedScopes.push(scope)
          return '.sprawl/config.json'
        },
      },
    })
    app.start()

    // 1. SettingsOverlayComponent rapid double-clicks on Theme, Defaults scope, and InlineValueEditor [Tab/↑↓] Preset
    term.sendInput('\t')
    term.sendInput('c')
    app.tui.renderNow()
    expect(app.isSettingsOverlayOpen()).toBe(true)
    expect(app.getThemePreference()).toBe('dark')

    // Rapid double-click on Theme cycles dark -> light -> auto without triggering word selection
    clickNeedle(term, app.tui.getScreenLines(), 'Theme')
    app.tui.renderNow()
    expect(app.getThemePreference()).toBe('light')
    clickNeedle(term, app.tui.getScreenLines(), 'Theme')
    app.tui.renderNow()
    expect(app.getThemePreference()).toBe('auto')
    expect(app.tui.hasActiveSelection()).toBe(false)

    // Rapid double-click on Defaults scope toggles project -> user -> project
    clickNeedle(term, app.tui.getScreenLines(), 'Defaults scope')
    app.tui.renderNow()
    expect(app.tui.getScreenLines().map(stripTerminalSequences).join('\n')).toContain(
      'user (~/.sprawl)',
    )
    clickNeedle(term, app.tui.getScreenLines(), 'Defaults scope')
    app.tui.renderNow()
    expect(app.tui.getScreenLines().map(stripTerminalSequences).join('\n')).toContain(
      'project (.sprawl)',
    )
    expect(app.tui.hasActiveSelection()).toBe(false)

    // Open Max concurrent InlineValueEditorSubmenu (initial=6, presets=['2','4','6','8','12']) and rapid double-click [Tab/↑↓] Preset -> 8 -> 12
    clickNeedle(term, app.tui.getScreenLines(), 'Max concurrent')
    app.tui.renderNow()
    clickNeedle(term, app.tui.getScreenLines(), '[Tab/↑↓] Preset')
    app.tui.renderNow()
    expect(app.tui.getScreenLines().map(stripTerminalSequences).join('\n')).toContain('▸ 8')
    clickNeedle(term, app.tui.getScreenLines(), '[Tab/↑↓] Preset')
    app.tui.renderNow()
    expect(app.tui.getScreenLines().map(stripTerminalSequences).join('\n')).toContain('▸ 12')
    expect(app.tui.hasActiveSelection()).toBe(false)

    // Close submenu and overlay cleanly
    clickNeedle(term, app.tui.getScreenLines(), '[Esc] Back')
    app.tui.renderNow()
    clickNeedle(term, app.tui.getScreenLines(), '[Esc] Close')
    app.tui.renderNow()
    expect(app.isSettingsOverlayOpen()).toBe(false)

    // 2. ComposerDockComponent rapid double-clicks on To: a0 ▾ pill cycles a0 -> a1 -> a1.1 without word selection
    clickNeedle(term, app.tui.getScreenLines(), 'To: a0 ▾')
    app.tui.renderNow()
    expect(app.getComposerTarget()).toBe('a1')
    clickNeedle(term, app.tui.getScreenLines(), 'To: a1 ▾')
    app.tui.renderNow()
    expect(app.getComposerTarget()).toBe('a1.1')
    expect(app.tui.hasActiveSelection()).toBe(false)

    expect(savedScopes).toEqual([])
    app.stop(false)
  })

  it('delivers Composer-first conversational UX: default focus, Alt+1..5 in both modes, Esc/Esc x2 interrupt & stopAll, Lineage click isolation, @aN targeting, and inline Deliverable card click-through', () => {
    let now = Date.parse('2027-01-01T11:00:00.000Z')
    const sent: Array<{ targetAgentId: string | null; message: string }> = []
    let interrupts = 0
    let stopAlls = 0

    const state = createRunningState({
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead orchestrator',
          harness: 'pi',
          status: 'running',
          ageLabel: '10s',
          liveActivity: {
            phase: 'thinking',
            phaseStartedAtMs: now - 10_000,
            runningSinceMs: now - 10_000,
          },
        },
        {
          id: 'a1',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Cache latency probe',
          harness: 'claude',
          status: 'running',
          ageLabel: '5s',
        },
        {
          id: 'a2',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Lock-free ring queue',
          harness: 'codex',
          status: 'running',
          ageLabel: '4s',
        },
      ],
      channelMessages: [
        {
          id: 10,
          channelKind: 'scoped',
          agentId: 'a0',
          senderLabel: 'a0 (pi)',
          harness: 'pi',
          chatKind: 'deliverable',
          highlighted: true,
          body: 'Delivered verified queue fix.',
          createdAt: '2027-01-01T11:00:00.000Z',
          clockTime: '11:00',
          deliverable: {
            proposalId: 'prop-41',
            checkpointNumber: 1,
            summary: 'Delivered verified queue fix.',
            promotionTarget: 'branch sprawl/eng-41',
            reportPath: '/tmp/SPRAWL_REPORT.md',
          },
        },
      ],
      completion: {
        outcome: 'completed',
        winnerAgentId: 'a0',
        winnerSummary: 'Delivered verified queue fix.',
        reportPath: '/tmp/SPRAWL_REPORT.md',
        resumeCommand: 'sprawl resume 8f3a',
      },
    })

    const term = new VirtualTerminal({ columns: 140, rows: 32 })
    const app = new ExposureRecordTui({
      state,
      terminal: term,
      themeOptions: { color: 'truecolor', disableTerminalColorQuery: true },
      nowMs: () => now,
      actions: {
        onSendMessage: (payload) => {
          sent.push({ targetAgentId: payload.targetAgentId, message: payload.message })
        },
        onInterruptLead: () => {
          interrupts += 1
        },
        onStopAllActive: () => {
          stopAlls += 1
        },
      },
    })
    app.start()

    // 1. Lands in Composer-first mode on [1] Chat addressed to a0
    expect(app.getFocusMode()).toBe('composer')
    expect(app.getActiveTab()).toBe('channel')
    expect(app.getComposerTarget()).toBe('a0')

    // 2. Clicking a1 in Lineage selects a1 for Stream inspection WITHOUT hijacking composer target away from a0
    const a1Row = app.tui
      .getScreenLines()
      .findIndex((line) => stripTerminalSequences(line).includes('a1 Cache latency'))
    expect(a1Row).toBeGreaterThan(1)
    sendSgrClick(term, 6, a1Row)
    app.tui.renderNow()
    expect(app.getSelectedAgentId()).toBe('a1')
    expect(app.getComposerTarget()).toBe('a0')

    // 3. Alt+4 switches to Stream while keeping Composer focus; Alt+1 returns to Chat
    term.sendInput('\x1b4')
    expect(app.getActiveTab()).toBe('stream')
    expect(app.getFocusMode()).toBe('composer')
    term.sendInput('\x1b1')
    expect(app.getActiveTab()).toBe('channel')
    expect(app.getFocusMode()).toBe('composer')

    // 4. Clicking [5] Open in Result on inline Deliverable card opens Result tab
    app.tui.renderNow()
    const openResultRow = app.tui
      .getScreenLines()
      .findIndex((line) => stripTerminalSequences(line).includes('[5] Open in Result'))
    expect(openResultRow).toBeGreaterThan(1)
    const openResultCol = stripTerminalSequences(
      app.tui.getScreenLines()[openResultRow] ?? '',
    ).indexOf('[5] Open in Result')
    sendSgrClick(term, openResultCol + 2, openResultRow)
    app.tui.renderNow()
    expect(app.getActiveTab()).toBe('result')

    // Return to Chat via Alt+1
    term.sendInput('\x1b1')
    expect(app.getActiveTab()).toBe('channel')

    // 5. Typing @a2 <msg> + Enter targets a2 cleanly while keeping focus in Composer
    for (const ch of '@a2 benchmark 64 threads') {
      term.sendInput(ch)
    }
    term.sendInput('\r')
    expect(sent).toEqual([{ targetAgentId: 'a2', message: 'benchmark 64 threads' }])
    expect(app.getFocusMode()).toBe('composer')

    // 6. Esc interrupts running a0 (staying in Composer), second Esc within 1s calls stopAllActive
    term.sendInput('\x1b')
    expect(interrupts).toBe(1)
    expect(app.getFocusMode()).toBe('composer')

    now += 350
    term.sendInput('\x1b')
    expect(stopAlls).toBe(1)
    expect(app.getFocusMode()).toBe('composer')

    // 7. When a0 is idle and no active children remain, Esc blurs composer into Nav mode; 'i' returns to Composer
    app.updateState({
      ...state,
      agents: state.agents.map((a) => ({ ...a, status: 'sleeping' as const })),
    })
    now += 2_000
    term.sendInput('\x1b')
    expect(app.getFocusMode()).toBe('nav')
    term.sendInput('i')
    expect(app.getFocusMode()).toBe('composer')

    app.stop(false)
  })

  it('clears Esc double-tap window on non-Esc composer input or focus changes so Esc -> type -> Esc blurs to Nav instead of calling stopAllActive', () => {
    let now = 50_000
    let interrupts = 0
    let stopAlls = 0
    const busyWithChild = createRunningState({
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead',
          harness: 'pi',
          status: 'running',
          ageLabel: '10s',
        },
        {
          id: 'a1',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Active child',
          harness: 'claude',
          status: 'running',
          ageLabel: '5s',
        },
      ],
    })
    const idleLeadWithChild: ExposureState = {
      ...busyWithChild,
      leadWaitingReason: 'interrupted',
      agents: busyWithChild.agents.map((a) =>
        a.id === 'a0' ? { ...a, status: 'sleeping' as const } : a,
      ),
    }

    const term = new VirtualTerminal({ columns: 120, rows: 28 })
    const app = new ExposureRecordTui({
      state: busyWithChild,
      terminal: term,
      themeOptions: { color: 'none' },
      reducedMotion: true,
      nowMs: () => now,
      actions: {
        onInterruptLead: () => {
          interrupts += 1
          app.updateState(idleLeadWithChild)
        },
        onStopAllActive: () => {
          stopAlls += 1
        },
      },
    })
    app.start()

    // 1. Esc interrupts a0 -> user types a redirect char within 1s -> Esc within 1s blurs to Nav (NOT stopAllActive)
    term.sendInput('\x1b')
    expect(interrupts).toBe(1)
    expect(app.getFocusMode()).toBe('composer')

    now += 150
    term.sendInput('r')
    expect(app.getComposerText()).toBe('r')

    now += 150
    term.sendInput('\x1b')
    expect(stopAlls).toBe(0)
    expect(app.getFocusMode()).toBe('nav')

    // 2. Focus switch via Tab clears Esc window too
    app.updateState(busyWithChild)
    term.sendInput('i')
    expect(app.getFocusMode()).toBe('composer')
    now += 2_000
    term.sendInput('\x1b')
    expect(interrupts).toBe(2)

    now += 100
    term.sendInput('\t')
    expect(app.getFocusMode()).toBe('nav')
    now += 100
    term.sendInput('\x1b')
    expect(stopAlls).toBe(0)

    // 3. Kitty Esc key-release between two Esc presses does NOT break intentional Esc x2
    app.updateState(busyWithChild)
    term.sendInput('i')
    now += 2_000
    term.sendInput('\x1b')
    expect(interrupts).toBe(3)
    now += 50
    term.sendInput('\x1b[27;1:3u')
    now += 100
    term.sendInput('\x1b')
    expect(stopAlls).toBe(1)

    app.stop(false)
  })

  it('emits zero leaked darkroom jargon across all tabs, stall banner, failed agent banner, and settings overlay at 60/90/140 cols in Dark, Light, and NO_COLOR', () => {
    const leakedTerms = [
      'EXPOSURE RECORD',
      'LOAD HATCH',
      'FILTER ·',
      'GLYPHS:',
      'CONFLICT ╳╳',
      'LINEAGE',
      'SLOTS',
      'NODES',
      'TRACK:',
      'DRIVER ERROR',
    ]
    const base = createRunningState()
    const state = createRunningState({
      agents: base.agents.map((agent) =>
        agent.id === 'a3'
          ? { ...agent, status: 'failed' as const, errorReason: 'SIGKILL (exit 137)' }
          : agent,
      ),
      urgency: {
        kind: 'critical_stall',
        agentId: 'a1.2',
        summary: 'No breakthroughs for 15m; watchdog ready to expand.',
      },
      deadEnds: [
        {
          id: 31,
          channelKind: 'dead_ends',
          agentId: 'a1.3',
          senderLabel: 'a1.3',
          harness: 'claude',
          isConflict: true,
          title: 'Static slab pool regressed latency',
          body: 'Refuted by benchmark profiling.',
          createdAt: '2026-12-30T10:02:00.000Z',
        },
      ],
      completion: {
        outcome: 'completed',
        winnerAgentId: 'a0',
        winnerHarness: 'agy',
        winnerHypothesis: 'Optimize KV gather path',
        winnerProposalId: 'prop-1',
        winnerSummary: 'Delivered verified speedup.',
        resumeCommand: 'sprawl resume 8f3a',
      },
    })

    for (const themeOptions of [
      { color: 'truecolor' as const, appearance: 'dark' as const },
      { color: 'truecolor' as const, appearance: 'light' as const },
      { color: 'none' as const, appearance: 'dark' as const },
    ]) {
      for (const width of [60, 90, 140]) {
        const term = new VirtualTerminal({ columns: width, rows: 30 })
        const app = new ExposureRecordTui({
          state,
          terminal: term,
          themeOptions,
          initialTab: 'channel',
        })
        app.start()
        app.selectAgent('a3')

        const tabs: readonly ('channel' | 'findings' | 'dead-ends' | 'stream' | 'result')[] = [
          'channel',
          'findings',
          'dead-ends',
          'stream',
          'result',
        ]
        for (const tab of tabs) {
          app.selectPane(tab)
          const plain = app
            .renderFrame(width, 30)
            .map((line) => stripTerminalSequences(line))
            .join('\n')
          for (const termText of leakedTerms) {
            expect(plain.toUpperCase()).not.toContain(termText)
          }
          if (tab === 'findings') {
            expect(plain).toContain('dead end')
          }
          if (tab === 'dead-ends') {
            expect(plain).toContain('DEAD END')
          }
          if (tab === 'result') {
            expect(plain).toContain('GOAL:')
            expect(plain).toContain('DELIVERABLE')
          }
          if (tab === 'stream') {
            expect(plain).toContain('HARNESS ERROR')
          }
        }

        // Open Settings overlay and verify zero leaked jargon there as well
        term.sendInput('\t')
        term.sendInput('c')
        const settingsPlain = app.tui
          .getScreenLines()
          .map((line) => stripTerminalSequences(line))
          .join('\n')
        for (const termText of leakedTerms) {
          expect(settingsPlain.toUpperCase()).not.toContain(termText)
        }

        app.stop(false)
      }
    }
  })

  it('renders live token & spend telemetry across Top Strip, wide Agent Tree, and Result View in VirtualTerminal for 60/90/140 cols across dark/light/NO_COLOR', () => {
    const telemetryAgents = [
      {
        id: 'a0',
        parentId: null,
        depth: 0,
        hypothesis: 'Coordinate latency investigation',
        harness: 'claude' as const,
        status: 'sleeping' as const,
        ageLabel: '12m',
        tokensIn: 80_000,
        tokensOut: 40_000,
        totalTokens: 120_000,
        costUsd: 0.92,
      },
      {
        id: 'a1',
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Profile lock contention',
        harness: 'agy' as const,
        status: 'running' as const,
        ageLabel: '6m',
        tokensIn: 40_000,
        tokensOut: 22_000,
        totalTokens: 62_000,
        costUsd: 0.5,
      },
    ]

    const baseRunning = createRunningState({
      usage: {
        tokensIn: 120_000,
        tokensOut: 62_000,
        totalTokens: 182_000,
        costUsd: 1.42,
      },
      agents: telemetryAgents,
    })

    const completedMetered = createRunningState({
      status: 'completed',
      totalNodes: 2,
      elapsedLabel: '12m 34s',
      usage: {
        tokensIn: 120_000,
        tokensOut: 62_000,
        totalTokens: 182_000,
        costUsd: 1.42,
      },
      agents: telemetryAgents,
      completion: {
        outcome: 'completed',
        winnerAgentId: 'a1',
        winnerHarness: 'agy',
        winnerHypothesis: 'Profile lock contention',
        winnerSummary: 'Reduced lock contention by 41% across all workers.',
        resumeCommand: 'sprawl resume 8f3a',
      },
    })

    const completedSubscription = createRunningState({
      status: 'completed',
      totalNodes: 2,
      elapsedLabel: '12m 34s',
      usage: {
        tokensIn: 120_000,
        tokensOut: 62_000,
        totalTokens: 182_000,
        costUsd: 0,
      },
      agents: telemetryAgents.map((agent) => ({ ...agent, costUsd: 0 })),
      completion: {
        outcome: 'completed',
        winnerAgentId: 'a1',
        winnerHarness: 'agy',
        winnerHypothesis: 'Profile lock contention',
        winnerSummary: 'Reduced lock contention by 41% across all workers.',
        resumeCommand: 'sprawl resume 8f3a',
      },
    })

    for (const mode of [
      { color: 'truecolor' as const, appearance: 'dark' as const },
      { color: 'truecolor' as const, appearance: 'light' as const },
      { color: 'none' as const, appearance: 'dark' as const },
    ]) {
      for (const vp of [
        { w: 60, h: 24 },
        { w: 90, h: 28 },
        { w: 140, h: 32 },
      ]) {
        // 1. Live running view: Top Strip + wide Agent Tree
        const term = new VirtualTerminal({ columns: vp.w, rows: vp.h })
        const app = new ExposureRecordTui({
          state: baseRunning,
          terminal: term,
          themeOptions: { ...mode, disableTerminalColorQuery: true },
        })
        const frame = app.renderFrame(vp.w, vp.h)
        for (const line of frame) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(vp.w)
          if (mode.color === 'none') {
            expect(line).not.toContain('\u001b[38;')
            expect(line).not.toContain('\u001b[48;')
          }
        }
        const headerRows = vp.w >= 80 ? 3 : 1
        const topPlain = frame.slice(0, headerRows).map(stripTerminalSequences).join('\n')
        const fullPlain = frame.map(stripTerminalSequences).join('\n')
        if (vp.w >= 90) {
          expect(topPlain).toContain('182k tok · $1.42')
        } else {
          expect(topPlain).not.toContain('182k tok')
        }
        if (vp.w === 140) {
          expect(fullPlain).toContain('120k · sleep')
          expect(fullPlain).toContain('62k · run')
        }
        app.stop(false)

        // 2. Completed Result View: metered cost (> 0) and subscription zero-cost (=== 0)
        for (const variant of [
          { label: 'metered', state: completedMetered, expectCost: true },
          { label: 'subscription', state: completedSubscription, expectCost: false },
        ] as const) {
          const resultTerm = new VirtualTerminal({ columns: vp.w, rows: vp.h })
          const resultApp = new ExposureRecordTui({
            state: variant.state,
            terminal: resultTerm,
            themeOptions: { ...mode, disableTerminalColorQuery: true },
            initialTab: 'result',
          })
          resultApp.start()
          resultApp.selectPane('result')
          resultApp.tui.renderNow()
          const resultLines = resultApp.tui.getScreenLines()
          expect(resultLines).toHaveLength(vp.h)
          for (const line of resultLines) {
            expect(visibleWidth(line)).toBeLessThanOrEqual(vp.w)
            if (mode.color === 'none') {
              expect(line).not.toContain('\u001b[38;')
              expect(line).not.toContain('\u001b[48;')
            }
          }
          const resultTopPlain = resultLines
            .slice(0, headerRows)
            .map(stripTerminalSequences)
            .join('\n')
          const resultPaneText = resultLines
            .slice(headerRows)
            .map((line) => {
              const plain = stripTerminalSequences(line)
              if (vp.w >= 90) {
                const dividerIdx = plain.indexOf('│')
                return dividerIdx >= 0 ? plain.slice(dividerIdx + 1) : plain
              }
              return plain
            })
            .join(' ')
            .replace(/\s+/g, ' ')

          if (vp.w >= 90) {
            expect(resultTopPlain).toContain(variant.expectCost ? '182k tok · $1.42' : '182k tok')
            if (!variant.expectCost) {
              expect(resultTopPlain).not.toContain('$')
            }
          }
          expect(resultPaneText).toContain('RESULT · COMPLETE')
          expect(resultPaneText).toContain(
            variant.expectCost
              ? 'USAGE · 182k tok (120k in / 62k out) · $1.42 · 2 agents · 12m 34s'
              : 'USAGE · 182k tok (120k in / 62k out) · 2 agents · 12m 34s',
          )
          if (!variant.expectCost) {
            expect(resultPaneText).not.toContain('$')
          }
          resultApp.stop(false)
        }
      }
    }
  })

  it('opens read-only Diff Peek overlay via d and [d] Diff clicks across Result and Agent Tree, supports keyboard/wheel scroll, click-outside/Esc/d/q dismiss, resize 60/90/140, and Dark/Light/NO_COLOR', async () => {
    const requested: Array<{ agentId: string; isDeliverable?: boolean }> = []
    const longPatch = [
      'diff --git a/src/cache.ts b/src/cache.ts',
      '--- a/src/cache.ts',
      '+++ b/src/cache.ts',
      '@@ -1,2 +1,45 @@',
      '-export const old = 1',
      ...Array.from(
        { length: 45 },
        (_, idx) => `+export const line${String(idx)} = ${String(idx)}`,
      ),
    ].join('\n')

    const terminal = new VirtualTerminal({ columns: 120, rows: 28 })
    const state = createRunningState({
      status: 'completed',
      canInspectDiff: true,
      completion: {
        outcome: 'completed',
        winnerAgentId: 'a1.1',
        winnerHarness: 'codex',
        winnerProfile: 'codex-fast',
        winnerSummary: 'Implemented cache coalescing.',
        diffStats: {
          filesChanged: 1,
          insertions: 45,
          deletions: 1,
          files: ['src/cache.ts'],
        },
        resumeCommand: 'sprawl resume run-test',
      },
    })

    const app = new ExposureRecordTui({
      state,
      terminal,
      themeOptions: { color: 'truecolor', appearance: 'dark' },
      writeOutput: () => {},
      actions: {
        onInspectDiff: (req) => {
          requested.push(req)
          return {
            agentId: req.agentId,
            agentLabel: `${req.agentId} (codex)`,
            ...(req.isDeliverable === true ? { isDeliverable: true } : {}),
            workspaceMode: 'worktree',
            kind: 'patch',
            summary: { filesChanged: 1, insertions: 45, deletions: 1 },
            files: [{ path: 'src/cache.ts', status: 'modified', insertions: 45, deletions: 1 }],
            patch: longPatch,
          }
        },
      },
    })
    app.start()

    // Lands on [5] Result in composer mode; switch to Nav mode via Tab and press d -> peeks Deliverable (a1.1)
    terminal.sendInput('\t')
    expect(app.getFocusMode()).toBe('nav')
    terminal.sendInput('d')
    app.tui.renderNow()
    expect(app.isDiffOverlayOpen()).toBe(true)
    expect(requested.at(-1)).toEqual({ agentId: 'a1.1', isDeliverable: true })

    const screen = app.tui.getScreenLines().map(stripTerminalSequences).join('\n')
    expect(screen).toContain('DIFF')
    expect(screen).toContain('Deliverable')
    expect(screen).toContain('src/cache.ts')
    expect(screen).toContain('+export const line0 = 0')

    // Scroll with j, PgDn, and SGR wheel inside overlay
    const overlay = app.getDiffOverlayComponent()
    expect(overlay).toBeDefined()
    terminal.sendInput('j')
    app.tui.renderNow()
    expect(overlay?.getScrollOffset()).toBe(1)

    // SGR wheel down (button 65) centered inside overlay
    terminal.sendInput('\u001b[<65;60;14M')
    app.tui.renderNow()
    expect(overlay?.getScrollOffset()).toBeGreaterThan(1)

    // Resize 120 -> 60 -> 90 -> 140 while overlay stays open
    for (const width of [60, 90, 140]) {
      terminal.resize(width, 26)
      app.tui.renderNow()
      const resized = app.tui.getScreenLines()
      for (const line of resized) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
    }

    // Switch theme dark -> light while overlay is open
    app.setThemePreference('light')
    app.tui.renderNow()
    expect(app.getThemeAppearance()).toBe('light')
    expect(app.isDiffOverlayOpen()).toBe(true)

    // Dismiss via clicking outside the overlay (top-left corner row 0, col 0)
    sendSgrClick(terminal, 0, 0)
    app.tui.renderNow()
    expect(app.isDiffOverlayOpen()).toBe(false)

    // Click subtle [d] Diff chip on [5] Result footer -> re-opens Deliverable diff
    const baseLines = app.tui.getScreenLines()
    clickNeedle(terminal, baseLines, '[d] Diff')
    app.tui.renderNow()
    expect(app.isDiffOverlayOpen()).toBe(true)
    expect(requested.at(-1)).toEqual({ agentId: 'a1.1', isDeliverable: true })

    // Dismiss via d toggle
    terminal.sendInput('d')
    app.tui.renderNow()
    expect(app.isDiffOverlayOpen()).toBe(false)

    // Move selection in Agent Tree (j) while on Result, then press d -> peeks selected Branch instead of Deliverable
    app.selectAgent('a1')
    terminal.sendInput('d')
    app.tui.renderNow()
    expect(app.isDiffOverlayOpen()).toBe(true)
    expect(requested.at(-1)).toEqual({ agentId: 'a1' })

    // Dismiss via q
    terminal.sendInput('q')
    app.tui.renderNow()
    expect(app.isDiffOverlayOpen()).toBe(false)

    // Async diff peek shows loading immediately, then hydrates; stale closed request is ignored
    let resolveAsync: ((value: import('./diff-overlay').DiffPeekData) => void) | undefined
    const asyncTerm = new VirtualTerminal({ columns: 90, rows: 24 })
    const asyncApp = new ExposureRecordTui({
      state: createRunningState({ readOnly: true, canInspectDiff: true }),
      terminal: asyncTerm,
      themeOptions: { color: 'none' },
      writeOutput: () => {},
      actions: {
        onInspectDiff: () =>
          new Promise((resolve) => {
            resolveAsync = resolve
          }),
      },
    })
    asyncApp.start()
    asyncTerm.sendInput('d')
    asyncApp.tui.renderNow()
    expect(asyncApp.isDiffOverlayOpen()).toBe(true)
    expect(asyncApp.tui.getScreenLines().join('\n')).toContain('Inspecting read-only workspace')

    resolveAsync?.({
      agentId: 'a0',
      agentLabel: 'a0 (claude)',
      workspaceMode: 'sandbox',
      kind: 'empty',
      files: [],
    })
    await Promise.resolve()
    asyncApp.tui.renderNow()
    const resolvedLines = asyncApp.tui.getScreenLines()
    const resolvedPlain = resolvedLines.map(stripTerminalSequences).join('\n')
    expect(resolvedPlain).toContain('NO WORKSPACE CHANGES')
    for (const line of resolvedLines) {
      expect(hasColorOrStyleSgr(line)).toBe(false)
    }

    // Dismiss via Esc in read-only mode does NOT exit the app—only closes the diff overlay
    asyncTerm.sendInput('\u001b')
    asyncApp.tui.renderNow()
    expect(asyncApp.isDiffOverlayOpen()).toBe(false)

    app.stop(false)
    asyncApp.stop(false)
  })

  it('shows NEEDS INPUT indicators, rings a single bell, renders clickable Question Card options in [1] Chat, keeps navigation unblocked, and clears badge once answered', () => {
    const submitted: Array<{
      targetAgentId: string | null
      message: string
      questionSelection?: { questionId: string; optionIndex: number; label: string }
    }> = []
    const baseState = createRunningState({
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead orchestrator',
          harness: 'pi',
          status: 'sleeping',
          ageLabel: '12s',
        },
      ],
      channelMessages: [],
      urgency: null,
    })

    const pendingQuestion = {
      id: 'q-tui-1',
      agentId: 'a0',
      question: 'Which storage backend should we target?',
      context: 'SQLite is zero-config; PostgreSQL supports clustering.',
      options: [
        { label: 'SQLite WAL', description: 'Local single-file store' },
        { label: 'PostgreSQL', description: 'Shared remote database' },
      ],
      status: 'pending' as const,
      createdAt: '2027-01-02T03:00:00.000Z',
    }

    const questionState: ExposureState = {
      ...baseState,
      agents: [{ ...baseState.agents[0]!, needsInput: true }],
      leadWaitingReason: 'user_question',
      pendingQuestion,
      channelMessages: [
        {
          id: -2000001,
          channelKind: 'scoped',
          agentId: 'a0',
          senderLabel: 'a0 (pi)',
          harness: 'pi',
          badge: 'QUESTION',
          statusTag: 'NEEDS INPUT',
          highlighted: true,
          body: pendingQuestion.question,
          createdAt: pendingQuestion.createdAt,
          chatKind: 'user_question',
          userQuestion: pendingQuestion,
        },
      ],
    }

    const terminal = new VirtualTerminal({ columns: 140, rows: 32 })
    const app = new ExposureRecordTui({
      state: baseState,
      terminal,
      themeOptions: { color: 'none' },
      actions: {
        onSendMessage: (payload) => {
          submitted.push({
            targetAgentId: payload.targetAgentId,
            message: payload.message,
            ...(payload.questionSelection !== undefined
              ? { questionSelection: payload.questionSelection }
              : {}),
          })
        },
      },
    })

    app.start()
    terminal.clearWrites()

    // Transition into pending question -> emits single terminal bell \x07
    app.updateState(questionState)
    app.tui.renderNow()
    const bellCountFirst = terminal.writes.filter((chunk) => chunk === '\x07').length
    expect(bellCountFirst).toBe(1)

    // Subsequent state update for the same question does NOT ring bell again
    app.updateState({ ...questionState, elapsedLabel: '01m 05s' })
    const bellCountSecond = terminal.writes.filter((chunk) => chunk === '\x07').length
    expect(bellCountSecond).toBe(1)

    const screenLines = app.tui.getScreenLines()
    for (const line of screenLines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(140)
    }
    const plain = screenLines.map(stripTerminalSequences).join('\n')
    expect(plain).toContain('[NEEDS INPUT]')
    expect(plain).toContain('Which storage backend should we target?')
    expect(plain).toContain('[1] SQLite WAL')
    expect(plain).toContain('[2] PostgreSQL')
    expect(plain).toContain("Reply to Lead's question...")

    // Navigation stays completely unblocked (Tab -> Nav -> [2] #findings -> [1] Chat)
    terminal.sendInput('\t')
    expect(app.getFocusMode()).toBe('nav')
    terminal.sendInput('2')
    expect(app.getActiveTab()).toBe('findings')
    terminal.sendInput('1')
    expect(app.getActiveTab()).toBe('channel')
    app.tui.renderNow()

    // Click option [1] SQLite WAL directly in [1] Chat -> submits answer with explicit questionSelection metadata
    clickNeedle(terminal, app.tui.getScreenLines(), '[1] SQLite WAL')
    expect(submitted).toEqual([
      {
        targetAgentId: 'a0',
        message: 'SQLite WAL',
        questionSelection: {
          questionId: 'q-tui-1',
          optionIndex: 1,
          label: 'SQLite WAL',
        },
      },
    ])

    // Numeric option labels ([1] 2, [2] 4) also preserve explicit optionIndex=1 without re-parsing "2" as #2
    const numericQuestion = {
      id: 'q-tui-num',
      agentId: 'a0',
      question: 'Choose worker count?',
      options: [{ label: '2' }, { label: '4' }],
      status: 'pending' as const,
      createdAt: '2027-01-02T03:00:30.000Z',
    }
    app.updateState({
      ...questionState,
      pendingQuestion: numericQuestion,
      channelMessages: [
        {
          ...questionState.channelMessages[0]!,
          id: -2000002,
          body: numericQuestion.question,
          userQuestion: numericQuestion,
        },
      ],
    })
    app.tui.renderNow()
    clickNeedle(terminal, app.tui.getScreenLines(), '[1] 2')
    expect(submitted[1]).toEqual({
      targetAgentId: 'a0',
      message: '2',
      questionSelection: {
        questionId: 'q-tui-num',
        optionIndex: 1,
        label: '2',
      },
    })

    // On a terminal run, clicking a lingering pending option pill is ignored
    app.updateState({
      ...questionState,
      status: 'completed',
      pendingQuestion: numericQuestion,
      channelMessages: [
        {
          ...questionState.channelMessages[0]!,
          id: -2000002,
          body: numericQuestion.question,
          userQuestion: numericQuestion,
        },
      ],
    })
    app.tui.renderNow()
    clickNeedle(terminal, app.tui.getScreenLines(), '[1] 2')
    expect(submitted).toHaveLength(2)

    // Once answered, NEEDS INPUT disappears and card displays ANSWERED
    const answeredState: ExposureState = {
      ...baseState,
      leadWaitingReason: null,
      pendingQuestion: null,
      channelMessages: [
        {
          ...questionState.channelMessages[0]!,
          highlighted: false,
          statusTag: 'ANSWERED',
          userQuestion: {
            ...pendingQuestion,
            status: 'answered',
            answer: 'SQLite WAL',
            answeredAt: '2027-01-02T03:01:00.000Z',
          },
        },
      ],
    }
    app.updateState(answeredState)
    app.tui.renderNow()
    const answeredPlain = app.tui.getScreenLines().map(stripTerminalSequences).join('\n')
    expect(answeredPlain).not.toContain('NEEDS INPUT')
    expect(answeredPlain).toContain('ANSWERED')
    expect(answeredPlain).toContain('ANSWER: SQLite WAL')

    app.stop(false)

    // Bell ordering regression: updateState() before start() must not suppress the bell on start(),
    // and starting directly with an already-pending question (e.g. sprawl resume) rings once (never in readOnly/terminal).
    const preStartTerm = new VirtualTerminal({ columns: 100, rows: 28 })
    const preStartApp = new ExposureRecordTui({
      state: baseState,
      terminal: preStartTerm,
      themeOptions: { color: 'none' },
    })
    preStartApp.updateState(questionState)
    expect(preStartTerm.writes.filter((chunk) => chunk === '\x07')).toHaveLength(0)
    preStartApp.start()
    expect(preStartTerm.writes.filter((chunk) => chunk === '\x07')).toHaveLength(1)
    preStartApp.updateState({ ...questionState, elapsedLabel: '01m 10s' })
    expect(preStartTerm.writes.filter((chunk) => chunk === '\x07')).toHaveLength(1)
    preStartApp.stop(false)

    const resumedTerm = new VirtualTerminal({ columns: 100, rows: 28 })
    const resumedApp = new ExposureRecordTui({
      state: questionState,
      terminal: resumedTerm,
      themeOptions: { color: 'none' },
    })
    resumedApp.start()
    expect(resumedTerm.writes.filter((chunk) => chunk === '\x07')).toHaveLength(1)
    resumedApp.stop(false)

    const readOnlyTerm = new VirtualTerminal({ columns: 100, rows: 28 })
    const readOnlyApp = new ExposureRecordTui({
      state: { ...questionState, readOnly: true },
      terminal: readOnlyTerm,
      themeOptions: { color: 'none' },
    })
    readOnlyApp.start()
    expect(readOnlyTerm.writes.filter((chunk) => chunk === '\x07')).toHaveLength(0)
    readOnlyApp.stop(false)
  })

  it('auto-switches once to [5] Result on initial and follow-up deliverables in wide & narrow layouts while preserving Composer draft/focus, open overlays, and manual tab switches', () => {
    const whiteboardCalls: Array<{ kind: 'dead_end' | 'finding'; body: string }> = []
    for (const width of [140, 60]) {
      const term = new VirtualTerminal({ columns: width, rows: 28 })
      const baseState = createRunningState({
        completion: null,
        channelMessages: [
          {
            id: -10,
            channelKind: 'scoped',
            agentId: 'a2',
            senderLabel: 'system',
            chatKind: 'milestone',
            body: 'a2 logged #dead-ends · lock contention on queue head',
            storyBeat: {
              kind: 'dead_end_logged',
              glyph: '×',
              text: 'a2 logged #dead-ends · lock contention on queue head',
              target: { kind: 'tab', tab: 'dead-ends', agentId: 'a2' },
            },
            createdAt: '2027-01-01T11:01:00.000Z',
            clockTime: '11:01',
          },
        ],
      })
      const app = new ExposureRecordTui({
        state: baseState,
        terminal: term,
        themeOptions: { color: 'none' },
        initialTab: 'channel',
        initialNarrowPane: 'channel',
        actions: {
          onPostWhiteboardNote: (kind, body) => {
            whiteboardCalls.push({ kind, body })
          },
        },
      })
      app.start()

      // Keep an active Composer draft and focus
      app.setComposerText('Follow up idea while waiting')
      expect(app.getFocusMode()).toBe('composer')
      expect(app.getActiveTab()).toBe('channel')
      expect(app.getNarrowPane()).toBe('channel')

      // Initial deliverable arrives -> auto-switches ONCE to [5] Result in both wide & narrow
      const withFirstDeliverable: ExposureState = {
        ...baseState,
        completion: {
          outcome: 'completed',
          winnerAgentId: 'a0',
          winnerProposalId: 'prop-auto-1',
          winnerSummary: 'Initial verified fix.',
          promotionTarget: 'branch sprawl/run-auto',
          resumeCommand: 'sprawl resume run-auto',
        },
      }
      app.updateState(withFirstDeliverable)
      expect(app.getActiveTab()).toBe('result')
      expect(app.getNarrowPane()).toBe('result')
      expect(app.getFocusMode()).toBe('composer')
      expect(app.getComposerText()).toBe('Follow up idea while waiting')

      // Manual switch back to [1] Chat must NOT be overridden by subsequent ticks or late channelMessages deliverable cards for the same winnerProposalId
      app.selectPane('channel')
      expect(app.getActiveTab()).toBe('channel')
      app.updateState({
        ...withFirstDeliverable,
        elapsedLabel: '03m 00s',
        channelMessages: [
          ...withFirstDeliverable.channelMessages,
          {
            id: 77,
            channelKind: 'scoped',
            agentId: 'a0',
            senderLabel: 'a0',
            body: 'Initial verified fix.',
            deliverable: {
              proposalId: 'prop-auto-1',
              checkpointNumber: 1,
              summary: 'Initial verified fix.',
            },
            createdAt: '2027-01-01T11:02:00.000Z',
            clockTime: '11:02',
          },
        ],
      })
      expect(app.getActiveTab()).toBe('channel')
      expect(app.getNarrowPane()).toBe('channel')

      // Open Settings overlay; updated follow-up deliverable switches underlying tab without clobbering overlay
      app.openSettingsOverlay()
      expect(app.isSettingsOverlayOpen()).toBe(true)
      const withFollowUpDeliverable: ExposureState = {
        ...withFirstDeliverable,
        completion: {
          outcome: 'completed',
          winnerAgentId: 'a0',
          winnerProposalId: 'prop-auto-2',
          winnerSummary: 'Refined follow-up deliverable.',
          promotionTarget: 'branch sprawl/run-auto',
          resumeCommand: 'sprawl resume run-auto',
        },
      }
      app.updateState(withFollowUpDeliverable)
      expect(app.isSettingsOverlayOpen()).toBe(true)
      expect(app.getActiveTab()).toBe('result')
      expect(app.getNarrowPane()).toBe('result')
      app.closeSettingsOverlay()

      // Click tab-targeted story beat in [1] Chat -> jumps to [3] #dead-ends and selects a2
      app.selectPane('channel')
      app.tui.renderNow()
      clickNeedle(term, app.tui.getScreenLines(), 'lock contention')
      expect(app.getActiveTab()).toBe('dead-ends')
      expect(app.getSelectedAgentId()).toBe('a2')

      // Click agent-targeted story beat ({ kind: 'agent', agentId: 'a1' }) -> selects a1 AND visibly navigates to [4] Stream (including on narrow 60-col viewports)
      app.updateState({
        ...withFollowUpDeliverable,
        channelMessages: [
          ...withFollowUpDeliverable.channelMessages,
          {
            id: -11,
            channelKind: 'scoped',
            agentId: 'a1',
            senderLabel: 'system',
            chatKind: 'milestone',
            body: 'Elite archived · a1 [simd-scan] · 99.1',
            storyBeat: {
              kind: 'elite_or_composed',
              glyph: '✦',
              text: 'Elite archived · a1 [simd-scan] · 99.1',
              target: { kind: 'agent', agentId: 'a1' },
            },
            createdAt: '2027-01-01T11:03:00.000Z',
            clockTime: '11:03',
          },
        ],
      })
      app.selectPane('channel')
      app.tui.renderNow()
      clickNeedle(term, app.tui.getScreenLines(), 'Elite archived')
      expect(app.getSelectedAgentId()).toBe('a1')
      expect(app.getActiveTab()).toBe('stream')
      expect(app.getNarrowPane()).toBe('stream')

      // Submit /dead-end from Composer -> routes to onPostWhiteboardNote
      app.focusComposer()
      app.setComposerText('/dead-end Avoid spin wait')
      term.sendInput('\r')
      expect(whiteboardCalls[whiteboardCalls.length - 1]).toEqual({
        kind: 'dead_end',
        body: 'Avoid spin wait',
      })

      app.stop(false)
    }
  })

  it('supports conversational tree co-pilot controls: p prune-with-reason, v Challenge, f Favor, budget feedback, and gating across 60/90/140 cols & NO_COLOR', () => {
    for (const [width, color] of [
      [140, 'truecolor'],
      [90, 'none'],
      [60, 'none'],
    ] as const) {
      const pruned: Array<{ id: string; count: number; reason?: string }> = []
      const challenged: string[] = []
      const favored: string[] = []

      const baseState = createRunningState({
        totalNodes: 3,
        maxAgents: 8,
        agents: [
          {
            id: 'a0',
            parentId: null,
            depth: 0,
            hypothesis: 'Lead coordinator',
            harness: 'pi',
            status: 'sleeping',
            ageLabel: '4m',
          },
          {
            id: 'a1',
            parentId: 'a0',
            depth: 1,
            hypothesis: 'Custom TCP framing',
            harness: 'claude',
            status: 'running',
            ageLabel: '3m',
          },
          {
            id: 'a2',
            parentId: 'a0',
            depth: 1,
            hypothesis: 'Versioned REST shadow router',
            harness: 'codex',
            status: 'running',
            isLeading: true,
            ageLabel: '2m',
          },
        ],
      })

      const term = new VirtualTerminal({ columns: width, rows: 30 })
      const app = new ExposureRecordTui({
        state: baseState,
        terminal: term,
        themeOptions: { color },
        actions: {
          onPrune: (id, count, reason) => {
            pruned.push({ id, count, ...(reason !== undefined ? { reason } : {}) })
          },
          onChallenge: (id) => {
            challenged.push(id)
          },
          onFavor: (id) => {
            favored.push(id)
          },
        },
      })
      app.start()

      // Switch to Nav mode; a2 is initially selected (isLeading)
      term.sendInput('\t')
      expect(app.getFocusMode()).toBe('nav')
      expect(app.getSelectedAgentId()).toBe('a2')

      // 1. Challenge (v) and Favor (f) fire on eligible non-Lead branch a2
      term.sendInput('v')
      term.sendInput('f')
      expect(challenged).toEqual(['a2'])
      expect(favored).toEqual(['a2'])

      // 2. Select a0 (Lead) -> v and f are ignored cleanly
      app.selectAgent('a0')
      term.sendInput('v')
      term.sendInput('f')
      expect(challenged).toEqual(['a2'])
      expect(favored).toEqual(['a2'])

      // 3. Select a1 -> p + inline reason -> Enter forwards reason
      app.selectAgent('a1')
      term.sendInput('p')
      expect(app.isPruneConfirmOpen()).toBe(true)
      for (const ch of 'conflicts with v2 API') {
        term.sendInput(ch)
      }
      term.sendInput('\r')
      expect(app.isPruneConfirmOpen()).toBe(false)
      expect(pruned).toEqual([{ id: 'a1', count: 0, reason: 'conflicts with v2 API' }])

      // 4. Instant 1-key confirm on empty reason (p -> y) on a2
      app.selectAgent('a2')
      term.sendInput('p')
      expect(app.isPruneConfirmOpen()).toBe(true)
      term.sendInput('y')
      expect(pruned).toEqual([
        { id: 'a1', count: 0, reason: 'conflicts with v2 API' },
        { id: 'a2', count: 0 },
      ])

      // 5. Budget exhausted: v shows inline status feedback with (8/8) visible at 60 cols; Esc and closing Config clear it
      app.updateState({
        ...baseState,
        totalNodes: 8,
        maxAgents: 8,
      })
      app.selectAgent('a2')
      term.sendInput('v')
      expect(challenged).toEqual(['a2'])
      expect(app.getRailStatusNotice()).toContain('Budget full (8/8)')
      app.tui.renderNow()
      const screenWithNotice = app.tui.getScreenLines()
      for (const line of screenWithNotice) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
      expect(stripTerminalSequences(screenWithNotice.at(-1) ?? '')).toContain('Budget full (8/8)')

      // Esc in Nav mode dismisses the notice and restores the bottom rail
      term.sendInput('\u001b')
      expect(app.getRailStatusNotice()).toBeUndefined()

      // Re-trigger notice, open Config ('c'), then close Config ('Esc') without raising max_agents -> notice clears
      term.sendInput('v')
      expect(app.getRailStatusNotice()).toContain('(8/8)')
      term.sendInput('c')
      expect(app.isSettingsOverlayOpen()).toBe(true)
      term.sendInput('\u001b')
      expect(app.isSettingsOverlayOpen()).toBe(false)
      expect(app.getRailStatusNotice()).toBeUndefined()

      // Re-trigger notice -> f Favor still works and clears notice
      term.sendInput('v')
      expect(app.getRailStatusNotice()).toContain('(8/8)')
      term.sendInput('f')
      expect(favored).toEqual(['a2', 'a2'])
      expect(app.getRailStatusNotice()).toBeUndefined()

      // 6. When [4] Stream is active, v toggles Stream Compact/Verbose and bottom rail dims [v] Challenge (no FILTRATION, click ignored)
      app.updateState(baseState)
      app.selectAgent('a2')
      term.sendInput('4')
      expect(app.getActiveTab()).toBe('stream')
      app.tui.renderNow()
      const streamRailRow = app.tui.getScreenLines().length - 1
      const streamRailLine = app.tui.getScreenLines()[streamRailRow] ?? ''
      const streamRailPlain = stripTerminalSequences(streamRailLine)
      if (color === 'none') {
        expect(streamRailPlain).toContain('(v)')
        expect(streamRailPlain).not.toContain('[v]')
      } else {
        expect(streamRailLine).not.toContain(app.theme.hotkey('v', true))
        expect(streamRailLine).toContain(app.theme.hotkey('v', false))
      }
      const streamVCol = streamRailPlain.indexOf(color === 'none' ? '(v)' : ' v ')
      expect(streamVCol).toBeGreaterThanOrEqual(0)
      sendSgrClick(term, streamVCol + 1, streamRailRow)
      expect(challenged).toEqual(['a2'])
      expect(app.isStreamVerbose()).toBe(false)
      term.sendInput('v')
      expect(app.isStreamVerbose()).toBe(true)
      expect(challenged).toEqual(['a2'])

      // Switching back to [1] Chat restores FILTRATION-lit [v] Challenge and mouse click parity
      term.sendInput('1')
      app.tui.renderNow()
      const railRow = app.tui.getScreenLines().length - 1
      const railPlain = stripTerminalSequences(app.tui.getScreenLines()[railRow] ?? '')
      const vNeedle = color === 'none' ? '[v]' : 'Challenge'
      const fNeedle = color === 'none' ? '[f]' : 'Favor'
      const vCol = railPlain.indexOf(vNeedle)
      const fCol = railPlain.indexOf(fNeedle)
      expect(vCol).toBeGreaterThanOrEqual(0)
      expect(fCol).toBeGreaterThanOrEqual(0)
      sendSgrClick(term, vCol + 1, railRow)
      sendSgrClick(term, fCol + 1, railRow)
      expect(challenged).toEqual(['a2', 'a2'])
      expect(favored).toEqual(['a2', 'a2', 'a2'])

      app.stop(false)
    }
  })

  it('clears stale budget-exhausted railStatusNotice when run completes or selected branch becomes pruned/failed', () => {
    const fullBudgetState = createRunningState({
      totalNodes: 8,
      maxAgents: 8,
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead coordinator',
          harness: 'pi',
          status: 'sleeping',
          ageLabel: '4m',
        },
        {
          id: 'a2',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Versioned REST shadow router',
          harness: 'codex',
          status: 'running',
          isLeading: true,
          ageLabel: '2m',
        },
      ],
    })

    // 1. Terminal run transition at maxAgents clears notice and restores [f] Follow up a0 / [q] Quit
    const term1 = new VirtualTerminal({ columns: 140, rows: 30 })
    const app1 = new ExposureRecordTui({
      state: fullBudgetState,
      terminal: term1,
      themeOptions: { color: 'truecolor' },
    })
    app1.start()
    app1.focusNav()
    app1.selectAgent('a2')
    term1.sendInput('v')
    expect(app1.getRailStatusNotice()).toContain('Budget full (8/8)')

    app1.updateState({
      ...fullBudgetState,
      status: 'completed',
      completion: {
        outcome: 'completed',
        winnerAgentId: 'a2',
        winnerSummary: 'All checks passed.',
        resumeCommand: 'sprawl resume run-test',
      },
    })
    expect(app1.getRailStatusNotice()).toBeUndefined()
    app1.tui.renderNow()
    const completedRailPlain = stripTerminalSequences(app1.tui.getScreenLines().at(-1) ?? '')
    expect(completedRailPlain).not.toContain('Budget full')
    expect(completedRailPlain).toContain('Follow up a0')
    expect(completedRailPlain).toContain('Quit')
    app1.stop(false)

    // 2. Selected branch transitioning to pruned or failed at maxAgents clears notice immediately
    for (const nextStatus of ['pruned', 'failed'] as const) {
      const term2 = new VirtualTerminal({ columns: 140, rows: 30 })
      const app2 = new ExposureRecordTui({
        state: fullBudgetState,
        terminal: term2,
        themeOptions: { color: 'truecolor' },
      })
      app2.start()
      app2.focusNav()
      app2.selectAgent('a2')
      term2.sendInput('v')
      expect(app2.getRailStatusNotice()).toContain('Budget full (8/8)')

      app2.updateState({
        ...fullBudgetState,
        agents: fullBudgetState.agents.map((agent) =>
          agent.id === 'a2' ? { ...agent, status: nextStatus } : agent,
        ),
      })
      expect(app2.getRailStatusNotice()).toBeUndefined()
      app2.tui.renderNow()
      const railPlain = stripTerminalSequences(app2.tui.getScreenLines().at(-1) ?? '')
      expect(railPlain).not.toContain('Budget full')
      expect(railPlain).toContain('Pause')
      app2.stop(false)
    }
  })

  it('triggers one-key U reload only when staged and outside composer, modals, confirm prompts, or readOnly mode, and enforces Filtration-Only Accent Rule', () => {
    let reloadCount = 0
    const term = new VirtualTerminal({ columns: 120, rows: 30 })
    const stagedState = createRunningState({
      updateNotice: { kind: 'staged', version: '0.34.0' },
    })
    const app = new ExposureRecordTui({
      state: stagedState,
      terminal: term,
      themeOptions: { color: 'truecolor' },
      actions: {
        onReloadUpdate: () => {
          reloadCount += 1
        },
      },
    })
    const { r, g, b } = colorToRgb(app.theme.colors.FILTRATION)
    const filtrationRgb = `${String(r)};${String(g)};${String(b)}`
    app.start()

    // 1. Composer focus: FILTRATION stripped on top bar and 'U' types into composer instead of reloading
    expect(app.getFocusMode()).toBe('composer')
    expect(app.renderFrame(120, 30)[0] ?? '').not.toContain(filtrationRgb)
    term.sendInput('U')
    expect(reloadCount).toBe(0)
    expect(app.getComposerText()).toContain('U')

    // 2. Nav focus without modals -> FILTRATION lights up on U; Settings overlay strips it and blocks U
    term.sendInput('\t')
    expect(app.getFocusMode()).toBe('nav')
    expect(app.renderFrame(120, 30)[0] ?? '').toContain(filtrationRgb)
    app.openSettingsOverlay()
    expect(app.isSettingsOverlayOpen()).toBe(true)
    expect(app.renderFrame(120, 30)[0] ?? '').not.toContain(filtrationRgb)
    term.sendInput('U')
    expect(reloadCount).toBe(0)
    app.closeSettingsOverlay()
    expect(app.renderFrame(120, 30)[0] ?? '').toContain(filtrationRgb)

    // 3. Nav focus while Prune confirm bar is open: FILTRATION stripped and 'U' does NOT reload
    app.openPruneConfirm()
    expect(app.isPruneConfirmOpen()).toBe(true)
    expect(app.renderFrame(120, 30)[0] ?? '').not.toContain(filtrationRgb)
    term.sendInput('U')
    expect(reloadCount).toBe(0)
    term.sendInput('\u001b') // cancel prune confirm
    expect(app.isPruneConfirmOpen()).toBe(false)
    expect(app.renderFrame(120, 30)[0] ?? '').toContain(filtrationRgb)

    // 4. Nav focus in readOnly inspect mode: FILTRATION stripped and 'U' is ignored
    app.updateState({ ...stagedState, readOnly: true })
    expect(app.renderFrame(120, 30)[0] ?? '').not.toContain(filtrationRgb)
    term.sendInput('U')
    expect(reloadCount).toBe(0)

    // 5. Nav focus with 'available' (not staged) notice: 'U' is ignored
    app.updateState({
      ...stagedState,
      updateNotice: { kind: 'available', version: '0.35.0' },
    })
    term.sendInput('U')
    expect(reloadCount).toBe(0)

    // 6. Nav focus with 'staged' notice and no modals/confirms: 'U' reloads!
    app.updateState(stagedState)
    expect(app.renderFrame(120, 30)[0] ?? '').toContain(filtrationRgb)
    term.sendInput('U')
    expect(reloadCount).toBe(1)
    app.stop(false)
  })

  it('auto-hides finished children in live runs, toggles via h and mouse click across 60/90/140 + NO_COLOR, protects selection, and reveals on [1] Chat beat jump', () => {
    const inspectedDiffs: string[] = []

    for (const color of ['truecolor', 'none'] as const) {
      const term = new VirtualTerminal({ columns: 140, rows: 30 })
      const app = new ExposureRecordTui({
        state: makeMultiCohortFinishedTreeState(),
        terminal: term,
        themeOptions: { color, appearance: 'dark' },
        actions: {
          onInspectDiff: (req) => {
            inspectedDiffs.push(req.agentId)
            return {
              agentId: req.agentId,
              agentLabel: req.agentId,
              workspaceMode: 'worktree',
              kind: 'empty',
              files: [],
              notice: 'clean',
            }
          },
        },
      })
      app.start()

      // 1. Live run defaults to hiding finished non-Lead children (a3, a4, a5) while keeping terminal ancestor a1 visible
      expect(app.isShowingFinishedAgents()).toBe(false)
      for (const cols of [140, 90, 60] as const) {
        if (cols === 60) {
          app.selectPane('tree')
        } else {
          app.selectPane('channel')
        }
        const frame = app.renderFrame(cols, 28)
        for (const line of frame) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(cols)
          if (color === 'none') {
            expect(hasColorOrStyleSgr(line)).toBe(false)
          }
        }
        const plain = frame.map(stripTerminalSequences).join('\n')
        expect(plain).toContain('a0')
        expect(plain).toContain('a1')
        expect(plain).toContain('a1.1')
        expect(plain).toContain('a2')
        expect(plain).toContain('▸ 3 finished · h show')
        expect(plain).not.toContain('Completed explorer branch')
        expect(plain).not.toContain('Pruned dead end branch')
        expect(plain).not.toContain('Cancelled branch')
      }

      // 2. Typing 'h' while Composer has focus inserts text and does NOT toggle finished branches
      app.selectPane('channel')
      app.focusComposer()
      term.sendInput('h')
      expect(app.getComposerText()).toBe('h')
      expect(app.isShowingFinishedAgents()).toBe(false)
      app.setComposerText('')

      // 3. Switch to Nav mode: 'h' is blocked while overlays or confirm bars are open
      app.focusNav()
      app.openSettingsOverlay()
      term.sendInput('h')
      expect(app.isShowingFinishedAgents()).toBe(false)
      app.closeSettingsOverlay()

      app.openDiffPeek({ agentId: 'a2' })
      term.sendInput('h')
      expect(app.isShowingFinishedAgents()).toBe(false)
      app.closeDiffPeek()

      app.selectAgent('a2')
      app.openPruneConfirm()
      term.sendInput('h')
      expect(app.isShowingFinishedAgents()).toBe(false)
      term.sendInput('\u001b')
      expect(app.isPruneConfirmOpen()).toBe(false)

      app.openReturnToLauncherConfirm()
      term.sendInput('h')
      expect(app.isShowingFinishedAgents()).toBe(false)
      term.sendInput('\u001b')
      expect(app.isReturnConfirmOpen()).toBe(false)

      // 4. Pressing 'h' in Nav mode toggles expanded <-> collapsed cleanly
      term.clearWrites()
      term.sendInput('h')
      expect(app.isShowingFinishedAgents()).toBe(true)
      app.tui.renderNow()
      expect(term.getCombinedOutput()).not.toContain('\u001b[2J')
      let screen = app.tui.getScreenLines()
      let screenPlain = screen.map(stripTerminalSequences).join('\n')
      expect(screenPlain).toContain('▾ 3 finished · h hide')
      expect(screenPlain).toContain('a3')
      expect(screenPlain).toContain('a4')
      expect(screenPlain).toContain('a5')

      // Selecting finished a3 and collapsing via click on summary row moves selection safely off hidden a3
      app.selectAgent('a3')
      expect(app.getSelectedAgentId()).toBe('a3')
      app.tui.renderNow()
      screen = app.tui.getScreenLines()
      clickNeedle(term, screen, '▾ 3 finished · h hide')
      expect(app.isShowingFinishedAgents()).toBe(false)
      expect(app.getSelectedAgentId()).toBe('a2')

      // Clicking collapsed summary row expands again, then 'h' collapses again
      app.tui.renderNow()
      clickNeedle(term, app.tui.getScreenLines(), '▸ 3 finished · h show')
      expect(app.isShowingFinishedAgents()).toBe(true)
      term.sendInput('h')
      expect(app.isShowingFinishedAgents()).toBe(false)

      // 5. Clicking a [1] Chat beat referencing hidden finished branch a3 reveals finished branches, selects a3, opens [4] Stream, and allows d Diff Peek
      app.selectPane('channel')
      app.tui.renderNow()
      clickNeedle(term, app.tui.getScreenLines(), 'a3 finished verified benchmark patch')
      expect(app.isShowingFinishedAgents()).toBe(true)
      expect(app.getSelectedAgentId()).toBe('a3')
      expect(app.getActiveTab()).toBe('stream')
      term.sendInput('d')
      expect(app.isDiffOverlayOpen()).toBe(true)
      expect(inspectedDiffs.at(-1)).toBe('a3')
      app.closeDiffPeek()

      // Collapse again and verify transitioning selected live child a2 -> completed moves selection to a0 when no live sibling remains
      term.sendInput('h')
      expect(app.isShowingFinishedAgents()).toBe(false)
      app.selectAgent('a2')
      expect(app.getSelectedAgentId()).toBe('a2')
      const afterA2Finished = makeMultiCohortFinishedTreeState({
        agents: makeMultiCohortFinishedTreeState().agents.map((agent) =>
          agent.id === 'a2' ? { ...agent, status: 'completed' } : agent,
        ),
      })
      app.updateState(afterA2Finished)
      expect(app.getSelectedAgentId()).toBe('a0')

      app.stop(false)
    }

    // 6. Terminal & read-only runs default to showing all finished branches (still toggleable via 'h')
    const termCompleted = new VirtualTerminal({ columns: 140, rows: 30 })
    const completedApp = new ExposureRecordTui({
      state: makeMultiCohortFinishedTreeState({ status: 'completed', readOnly: true }),
      terminal: termCompleted,
      themeOptions: { color: 'none' },
    })
    completedApp.start()
    expect(completedApp.isShowingFinishedAgents()).toBe(true)
    expect(completedApp.renderFrame(140, 28).map(stripTerminalSequences).join('\n')).toContain(
      '▾ 3 finished · h hide',
    )
    termCompleted.sendInput('h')
    expect(completedApp.isShowingFinishedAgents()).toBe(false)
    expect(completedApp.renderFrame(140, 28).map(stripTerminalSequences).join('\n')).toContain(
      '▸ 3 finished · h show',
    )
    completedApp.stop(false)

    // 7. Live run without manual override auto-reveals on terminal transition and re-hides on follow-up running transition
    const termTransition = new VirtualTerminal({ columns: 140, rows: 30 })
    const transitionApp = new ExposureRecordTui({
      state: makeMultiCohortFinishedTreeState({ status: 'running' }),
      terminal: termTransition,
      themeOptions: { color: 'none' },
    })
    transitionApp.start()
    expect(transitionApp.isShowingFinishedAgents()).toBe(false)
    transitionApp.updateState(makeMultiCohortFinishedTreeState({ status: 'completed' }))
    expect(transitionApp.isShowingFinishedAgents()).toBe(true)
    transitionApp.updateState(makeMultiCohortFinishedTreeState({ status: 'running' }))
    expect(transitionApp.isShowingFinishedAgents()).toBe(false)
    transitionApp.stop(false)
  })
})

function makeMultiCohortFinishedTreeState(overrides: Partial<ExposureState> = {}): ExposureState {
  return {
    runId: 'eng65-live',
    mode: 'repo',
    status: 'running',
    branchFactor: 3,
    activeSlots: 2,
    maxConcurrent: 4,
    totalNodes: 7,
    liveNodes: 3,
    maxAgents: 12,
    currentDepth: 2,
    maxDepth: 3,
    elapsedLabel: '08m 14s',
    canReturnToLauncher: true,
    canInspectDiff: true,
    agents: [
      {
        id: 'a0',
        parentId: null,
        depth: 0,
        hypothesis: 'Lead coordinator',
        harness: 'claude',
        status: 'sleeping',
        ageLabel: '8m',
      },
      {
        id: 'a1',
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Finished ancestor with live child',
        harness: 'pi',
        status: 'completed',
        ageLabel: '6m',
      },
      {
        id: 'a1.1',
        parentId: 'a1',
        depth: 2,
        hypothesis: 'Active grandchild worker',
        harness: 'agy',
        status: 'running',
        ageLabel: '2m',
      },
      {
        id: 'a2',
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Live sibling explorer',
        harness: 'codex',
        status: 'running',
        ageLabel: '3m',
      },
      {
        id: 'a3',
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Completed explorer branch',
        harness: 'pi',
        status: 'completed',
        ageLabel: '5m',
      },
      {
        id: 'a4',
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Pruned dead end branch',
        harness: 'claude',
        status: 'pruned',
        ageLabel: '4m',
      },
      {
        id: 'a5',
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Cancelled branch',
        harness: 'agy',
        status: 'cancelled',
        ageLabel: '4m',
      },
    ],
    channelMessages: [
      {
        id: 1,
        channelKind: 'global',
        agentId: 'a0',
        senderLabel: 'a0',
        chatKind: 'milestone',
        body: 'a3 completed benchmark verification',
        createdAt: '2027-01-02T09:00:00.000Z',
        storyBeat: {
          kind: 'elite_or_composed',
          glyph: '◆',
          text: 'a3 finished verified benchmark patch',
          target: { kind: 'agent', agentId: 'a3' },
        },
      },
    ],
    findings: [],
    deadEnds: [],
    streamEntries: [
      {
        id: 'st-a3',
        agentId: 'a3',
        timestamp: '2027-01-02T09:00:00.000Z',
        kind: 'output',
        text: 'Verified benchmark output from a3',
      },
    ],
    ...overrides,
  }
}

function clickNeedle(term: VirtualTerminal, lines: readonly string[], needle: string): void {
  for (let r = 0; r < lines.length; r += 1) {
    const plain = stripTerminalSequences(lines[r] ?? '')
    const idx = plain.indexOf(needle)
    if (idx >= 0) {
      sendSgrClick(term, idx + 1, r)
      return
    }
  }
  throw new Error(`Could not find "${needle}" on screen`)
}

function sendSgrClick(term: VirtualTerminal, x: number, y: number): void {
  const col = String(x + 1)
  const row = String(y + 1)
  term.sendInput(`\u001b[<0;${col};${row}M`)
  term.sendInput(`\u001b[<0;${col};${row}m`)
}

function assertFullRowBackgroundCoverage(line: string, expectedWidth: number): void {
  let bgActive = false
  let coveredCols = 0
  let i = 0
  while (i < line.length) {
    if (line.charCodeAt(i) === 0x1b) {
      const next = line.charCodeAt(i + 1)
      if (next === 0x5b) {
        let end = i + 2
        while (end < line.length) {
          const code = line.charCodeAt(end)
          if (code >= 0x40 && code <= 0x7e) {
            break
          }
          end += 1
        }
        if (end < line.length && line[end] === 'm') {
          const rawParams = line.slice(i + 2, end)
          const params =
            rawParams.length === 0
              ? [0]
              : rawParams.split(';').map((p) => (p === '' ? 0 : Number(p)))
          for (let p = 0; p < params.length; p += 1) {
            const val = params[p] ?? 0
            if (val === 0 || val === 49) {
              bgActive = false
            } else if ((val >= 40 && val <= 47) || (val >= 100 && val <= 107)) {
              bgActive = true
            } else if (val === 48) {
              bgActive = true
              const mode = params[p + 1]
              p += mode === 2 ? 4 : mode === 5 ? 2 : 0
            } else if (val === 38) {
              const mode = params[p + 1]
              p += mode === 2 ? 4 : mode === 5 ? 2 : 0
            }
          }
        }
        i = end + 1
        continue
      }
      if (next === 0x5d || next === 0x5f) {
        let end = i + 2
        while (end < line.length) {
          if (line.charCodeAt(end) === 0x07) {
            end += 1
            break
          }
          if (line.charCodeAt(end) === 0x1b && line.charCodeAt(end + 1) === 0x5c) {
            end += 2
            break
          }
          end += 1
        }
        i = end
        continue
      }
    }
    const cp = line.codePointAt(i)
    const ch = cp !== undefined ? String.fromCodePoint(cp) : (line[i] ?? '')
    const w = visibleWidth(ch)
    if (w > 0) {
      expect(bgActive).toBe(true)
      coveredCols += w
    }
    i += ch.length
  }
  expect(coveredCols).toBe(expectedWidth)
}
