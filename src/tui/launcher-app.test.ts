import { colorToRgb, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { DEFAULT_RUN_CONFIG } from '@/config/index'
import { SPRAWL_MARK } from './brand'
import { ExposureLauncherTui } from './launcher-app'
import { createLauncherDraft, type LauncherAction, type RecentRunItem } from './launcher-types'
import { createExposureTheme } from './theme'
import { VirtualTerminal } from './virtual-terminal'

function openPoolEditMode(term: VirtualTerminal): void {
  // Tab to settings -> move down 6 times to Harness pool (index 6) -> Enter -> 'e' (triggers discovery)
  term.sendInput('\t')
  for (let i = 0; i < 6; i += 1) {
    term.sendInput('\u001b[B')
  }
  term.sendInput('\r')
  term.sendInput('e')
}

function sendSgrClick(term: VirtualTerminal, x: number, y: number): void {
  const col = String(x + 1)
  const row = String(y + 1)
  term.sendInput(`\u001b[<0;${col};${row}M`)
  term.sendInput(`\u001b[<0;${col};${row}m`)
}

function screenRow(launcher: ExposureLauncherTui, needle: string): number {
  const row = launcher.tui
    .getScreenLines()
    .findIndex((line) => stripTerminalSequences(line).includes(needle))
  expect(row, `Expected "${needle}" on screen`).toBeGreaterThanOrEqual(0)
  return row
}

function hasColorOrStyleSgr(line: string): boolean {
  const esc = String.fromCharCode(27)
  const parts = line.split(`${esc}[`)
  for (let i = 1; i < parts.length; i += 1) {
    const seq = parts[i] ?? ''
    // Allow TuiAltScreen's segment reset (0m) and pi-tui Editor's reverse-video cursor (7m/27m).
    if (!seq.startsWith('0m') && !seq.startsWith('7m') && !seq.startsWith('27m')) {
      return true
    }
  }
  return false
}

function makeDraft() {
  return createLauncherDraft({
    merged: {
      branchFactor: DEFAULT_RUN_CONFIG.branchFactor,
      maxDepth: DEFAULT_RUN_CONFIG.maxDepth,
      maxAgents: DEFAULT_RUN_CONFIG.maxAgents,
      maxConcurrent: DEFAULT_RUN_CONFIG.maxConcurrent,
      workspaceMode: 'auto',
      theme: 'auto',
      sandbox: false,
      headless: false,
      profiles: {
        agy: { name: 'agy', harness: 'agy' },
        pi: { name: 'pi', harness: 'pi' },
      },
    },
    detectedHarnesses: ['agy', 'pi'],
    availableProfiles: {
      agy: { name: 'agy', harness: 'agy' },
      pi: { name: 'pi', harness: 'pi' },
    },
    activePoolNames: ['agy', 'pi'],
    sources: {},
    defaultScope: 'project',
  })
}

const RECENT_RUNS: readonly RecentRunItem[] = [
  {
    id: 'run-20261230-alpha',
    status: 'paused_human',
    mode: 'repo',
    workspaceMode: 'worktree',
    prompt: 'Speed up JSON parser hot path',
    totalAgents: 5,
    maxAgents: 20,
    maxDepthReached: 1,
    maxDepth: 3,
    updatedAt: '2026-12-30T15:00:00.000Z',
    ageLabel: '3m',
    reportPath: null,
  },
]

describe('ExposureLauncherTui', () => {
  it('renders cleanly on VirtualTerminal across 60, 90, 140 cols and NO_COLOR without full-screen clear wipes', () => {
    for (const color of ['truecolor', 'none'] as const) {
      for (const width of [60, 90, 140]) {
        const terminal = new VirtualTerminal({ columns: width, rows: 34 })
        const launcher = new ExposureLauncherTui({
          draft: makeDraft(),
          recentRuns: RECENT_RUNS,
          workspaceLabel: 'sprawl',
          workspaceMode: 'repo',
          terminal,
          themeOptions: { color },
          onSaveDefaults: () => '/tmp/.sprawl/config.json',
        })

        const newRunFrame = launcher.renderFrame(width, 34)
        expect(newRunFrame).toHaveLength(34)
        const plainNewRun = stripTerminalSequences(newRunFrame.join('\n'))
        expect(plainNewRun).toContain('SPRAWL')
        expect(plainNewRun).toContain('[1] New Run')
        expect(plainNewRun).toContain('[2] Recent Runs (1)')

        for (const line of newRunFrame) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(hasColorOrStyleSgr(line)).toBe(false)
          }
        }

        launcher.selectTab('recent-runs')
        const recentFrame = launcher.renderFrame(width, 34)
        const plainRecent = stripTerminalSequences(recentFrame.join('\n'))
        expect(plainRecent).toContain('run-20261230-alpha')
        expect(plainRecent).toContain('░░')
        for (const line of recentFrame) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
      }
    }
  })

  it('preserves the launcher title, tab hitboxes and focus when the masthead changes height', () => {
    const terminal = new VirtualTerminal({ columns: 80, rows: 24 })
    const launcher = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: RECENT_RUNS,
      workspaceLabel: '長い名前'.repeat(15),
      workspaceMode: 'non-repo',
      terminal,
      themeOptions: { color: 'none' },
      onSaveDefaults: () => {},
    })
    launcher.start()
    try {
      for (const [width, height, headerRows] of [
        [80, 24, 3],
        [80, 23, 1],
        [79, 24, 1],
        [80, 24, 3],
      ] as const) {
        terminal.resize(width, height)
        launcher.tui.renderNow()
        const frame = launcher.tui.getScreenLines()
        const header = frame.slice(0, headerRows).map(stripTerminalSequences).join('\n')
        expect(header).toContain('SPRAWL')
        expect(header).toContain('LAUNCHER')
        expect(header).toContain('NON-REPO')
        expect(header).toContain('CLIs')
        expect(screenRow(launcher, '[2] Recent Runs')).toBe(headerRows)
        expect(launcher.configuratorScrollView.viewportHeight).toBe(height - headerRows - 3)
        sendSgrClick(terminal, 18, headerRows)
        launcher.tui.renderNow()
        expect(launcher.getActiveTab()).toBe('recent-runs')
        expect(launcher.resumePickerScrollView.viewportHeight).toBe(height - headerRows - 3)
        terminal.sendInput('\u001b1')
        launcher.tui.renderNow()
        expect(launcher.getActiveTab()).toBe('new-run')
        expect(launcher.configurator.getFocusZone()).toBe('prompt')
      }
    } finally {
      launcher.stop()
    }
  })

  it('launches a run via VirtualTerminal input without emitting \\x1b[2J wipes and stops cleanly', async () => {
    const terminal = new VirtualTerminal({ columns: 140, rows: 34 })
    const launcher = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: RECENT_RUNS,
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal,
      themeOptions: { color: 'truecolor' },
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
    })

    const runPromise = launcher.run()
    expect(terminal.isStarted).toBe(true)
    terminal.clearWrites()

    // Typing digits '1' and '2' inside prompt editor must insert text, NOT switch launcher tabs
    for (const ch of 'Fix bug 12') {
      terminal.sendInput(ch)
    }
    launcher.tui.renderNow()
    expect(launcher.getActiveTab()).toBe('new-run')
    expect(launcher.configurator.getDraft().prompt).toBe('Fix bug 12')
    expect(terminal.getCombinedOutput()).not.toContain('\u001b[2J')

    // Ctrl+R launches the run
    terminal.sendInput('\u0012')
    const action: LauncherAction = await runPromise
    expect(action.kind).toBe('launch')
    if (action.kind === 'launch') {
      expect(action.prompt).toBe('Fix bug 12')
      expect(action.overrides.pool).toEqual(['agy', 'pi'])
    }
    expect(terminal.isStarted).toBe(false)
    expect(terminal.getCombinedOutput()).not.toContain('\u001b[2J')
  })

  it('switches to Recent Runs via Alt+2 and resolves resume/inspect/quit actions', async () => {
    // 1. Resume action via Enter on paused run
    const term1 = new VirtualTerminal({ columns: 90, rows: 30 })
    const l1 = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: RECENT_RUNS,
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal: term1,
      themeOptions: { color: 'none' },
      onSaveDefaults: () => {},
    })
    const p1 = l1.run()
    term1.sendInput('\u001b2') // Alt+2 -> Recent Runs
    expect(l1.getActiveTab()).toBe('recent-runs')
    term1.sendInput('\r') // Enter -> Resume
    expect(await p1).toEqual({ kind: 'resume', runId: 'run-20261230-alpha' })

    // 2. Inspect action via 'i'
    const term2 = new VirtualTerminal({ columns: 90, rows: 30 })
    const l2 = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: RECENT_RUNS,
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      initialTab: 'recent-runs',
      terminal: term2,
      themeOptions: { color: 'none' },
      onSaveDefaults: () => {},
    })
    const p2 = l2.run()
    term2.sendInput('i')
    expect(await p2).toEqual({ kind: 'inspect', runId: 'run-20261230-alpha' })

    // 3. Ctrl+C quits cleanly
    const term3 = new VirtualTerminal({ columns: 60, rows: 24 })
    const l3 = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: [],
      workspaceLabel: 'sprawl',
      workspaceMode: 'non-repo',
      terminal: term3,
      themeOptions: { color: 'none' },
      onSaveDefaults: () => {},
    })
    const p3 = l3.run()
    term3.sendInput('\u0003')
    expect(await p3).toEqual({ kind: 'quit' })
  })

  it('scrolls narrow/medium Configurator via ScrollView on Tab/PageDown and strips FILTRATION from disabled rail hotkeys', async () => {
    // 1. Narrow 60x24 terminal: prompt starts visible; Tab to settings scrolls RUN CONFIGURATION into view
    const term = new VirtualTerminal({ columns: 60, rows: 24 })
    const launcher = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: [],
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal: term,
      themeOptions: { color: 'truecolor' },
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
    })

    const { r, g, b } = colorToRgb(launcher.theme.colors.FILTRATION)
    const filtrationRgb = `${String(r)};${String(g)};${String(b)}`

    const runPromise = launcher.run()
    const initialLines = launcher.tui.getScreenLines()
    const initialRail = initialLines[initialLines.length - 1] ?? ''
    // Empty prompt -> Launch hotkey (^R Run) in bottom rail must NOT be styled with FILTRATION
    expect(initialRail).toContain('Run')
    expect(initialRail.split('·')[0]).not.toContain(filtrationRgb)

    // Switch to settings via Tab -> ScrollView scrolls down so SettingsList items are visible in 24-row viewport
    term.sendInput('\t')
    launcher.tui.renderNow()
    expect(launcher.configurator.getFocusZone()).toBe('settings')
    expect(launcher.configuratorScrollView.scrollTop).toBeGreaterThan(0)
    const scrolledPlain = stripTerminalSequences(launcher.tui.getScreenLines().join('\n'))
    expect(scrolledPlain).toContain('RUN CONFIGURATION')
    expect(scrolledPlain).toContain('Max Branch (-n)')
    expect(scrolledPlain).toContain('Max depth')
    expect(scrolledPlain).toContain('Workspace mode')

    // Tab back to prompt scrolls back to top
    term.sendInput('\t')
    launcher.tui.renderNow()
    expect(launcher.configurator.getFocusZone()).toBe('prompt')
    expect(launcher.configuratorScrollView.scrollTop).toBe(0)

    // Switch to empty Recent Runs tab -> disabled Enter (Resume) and i (Inspect) must NOT have FILTRATION
    term.sendInput('\u001b2')
    launcher.tui.renderNow()
    const emptyRecentLines = launcher.tui.getScreenLines()
    const emptyRecentRail = emptyRecentLines[emptyRecentLines.length - 1] ?? ''
    expect(emptyRecentRail).not.toContain(filtrationRgb)

    // Return to New Run, type prompt -> Launch hotkey gains FILTRATION and launch handoff exits alt-screen without dumping static frame
    term.sendInput('\u001b1')
    for (const ch of 'Solve task') {
      term.sendInput(ch)
    }
    launcher.tui.renderNow()
    const readyLines = launcher.tui.getScreenLines()
    const readyRail = readyLines[readyLines.length - 1] ?? ''
    expect(readyRail.split('·')[0]).toContain(filtrationRgb)

    term.clearWrites()
    term.sendInput('\u0012') // Ctrl+R Launch
    const action = await runPromise
    expect(action.kind).toBe('launch')
    // TuiAltScreen.stop({ preserveScreen: true }) exits alt-screen cleanly without dumping the
    // static launcher frame into main terminal scrollback on handoff to the live dashboard.
    const exitOutput = stripTerminalSequences(term.getCombinedOutput())
    expect(exitOutput).not.toContain('PROBLEM PROMPT')
  })

  it('ignores Kitty Ctrl+C key-release events while still quitting on Ctrl+C key-press', async () => {
    const term = new VirtualTerminal({ columns: 90, rows: 30 })
    const resolved: LauncherAction[] = []
    const launcher = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: RECENT_RUNS,
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      initialTab: 'recent-runs',
      terminal: term,
      themeOptions: { color: 'none' },
      onSaveDefaults: () => {},
      onAction: (action) => {
        resolved.push(action)
      },
    })

    const runPromise = launcher.run()
    // Kitty keyboard protocol flag 2 key-release for Ctrl+C (e.g., lifting keys after exiting Inspect)
    term.sendInput('\u001b[99;5:3u')
    expect(resolved).toEqual([])
    expect(term.isStarted).toBe(true)

    // Subsequent real Kitty Ctrl+C key-press quits cleanly
    term.sendInput('\u001b[99;5u')
    expect(await runPromise).toEqual({ kind: 'quit' })
    expect(resolved).toEqual([{ kind: 'quit' }])
    expect(term.isStarted).toBe(false)
  })

  it('updates bottom rail truthfully when toggling focus zone, shows coherent empty-runs rail, and draws continuous tab underline', () => {
    const term = new VirtualTerminal({ columns: 140, rows: 34 })
    const launcher = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: [],
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal: term,
      themeOptions: { color: 'truecolor' },
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
    })

    launcher.start()
    const promptLines = launcher.tui.getScreenLines()
    // The tab underline starts flush with ─ at col 0 (no blank notch).
    const tabRow = screenRow(launcher, '[1] New Run')
    expect(stripTerminalSequences(promptLines[tabRow + 1] ?? '').startsWith('─')).toBe(true)
    const promptRail = stripTerminalSequences(promptLines[promptLines.length - 1] ?? '')
    expect(promptRail).toContain('Enter/^R Launch Run')
    expect(promptRail).toContain('Tab Config')

    // Tab to settings -> bottom rail truthfully switches to ^R Launch Run and Tab Prompt
    term.sendInput('\t')
    launcher.tui.renderNow()
    const settingsRail = stripTerminalSequences(
      launcher.tui.getScreenLines()[promptLines.length - 1] ?? '',
    )
    expect(settingsRail).not.toContain('Enter/^R')
    expect(settingsRail).toContain('^R Launch Run')
    expect(settingsRail).toContain('Tab Prompt')

    // Empty Recent Runs tab shows coherent Enter/1 New Run Configurator (never dimmed Enter Resume)
    term.sendInput('\u001b2')
    launcher.tui.renderNow()
    const emptyRecentRail = stripTerminalSequences(
      launcher.tui.getScreenLines()[promptLines.length - 1] ?? '',
    )
    expect(emptyRecentRail).toContain('Enter/1 New Run')
    expect(emptyRecentRail).not.toContain('Resume')

    launcher.stop()
  })

  it('keeps keyboard focus anchored on inputRouter across SGR mouse clicks on settings, tabs, prompt, and recent runs', async () => {
    // 1. Click settings pane -> Alt+2, Alt+1, PageDown/PageUp, and clicking tab [2] -> Enter resumes instead of launching
    const term1 = new VirtualTerminal({ columns: 140, rows: 34 })
    const launcher1 = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: RECENT_RUNS,
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal: term1,
      themeOptions: { color: 'truecolor' },
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
    })
    const run1 = launcher1.run()
    launcher1.configurator.setPromptText('Ready prompt text')
    launcher1.tui.renderNow()

    const branchRow = screenRow(launcher1, 'Max Branch')
    sendSgrClick(term1, 70, branchRow)
    launcher1.tui.renderNow()
    expect(launcher1.configurator.getFocusZone()).toBe('settings')
    // Clicking the prompt column should dismiss the Branch factor submenu.
    expect(launcher1.configurator.hasActiveSubmenu()).toBe(true)
    sendSgrClick(term1, 10, branchRow)
    launcher1.tui.renderNow()
    expect(launcher1.configurator.getFocusZone()).toBe('prompt')
    expect(launcher1.configurator.hasActiveSubmenu()).toBe(false)

    // Tab still switches back to settings (no ghost-submenu trap)
    term1.sendInput('\t')
    launcher1.tui.renderNow()
    expect(launcher1.configurator.getFocusZone()).toBe('settings')

    // Click the settings header without opening a submenu.
    sendSgrClick(term1, 70, screenRow(launcher1, 'RUN CONFIGURATION'))
    launcher1.tui.renderNow()
    expect(launcher1.configurator.getFocusZone()).toBe('settings')

    // Alt+2 and Alt+1 still work after clicking settings!
    term1.sendInput('\u001b2')
    launcher1.tui.renderNow()
    expect(launcher1.getActiveTab()).toBe('recent-runs')
    term1.sendInput('\u001b1')
    launcher1.tui.renderNow()
    expect(launcher1.getActiveTab()).toBe('new-run')

    // Enter after clicking Recent Runs must resume the selected run.
    sendSgrClick(term1, 70, screenRow(launcher1, 'RUN CONFIGURATION'))
    launcher1.tui.renderNow()
    sendSgrClick(term1, 18, screenRow(launcher1, '[2] Recent Runs'))
    launcher1.tui.renderNow()
    expect(launcher1.getActiveTab()).toBe('recent-runs')
    term1.sendInput('\r')
    expect(await run1).toEqual({ kind: 'resume', runId: 'run-20261230-alpha' })

    // 2. Click settings pane -> 'q' still quits cleanly; click Recent Runs row press -> '1' and 'q' still work
    const term2 = new VirtualTerminal({ columns: 140, rows: 34 })
    const launcher2 = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: RECENT_RUNS,
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal: term2,
      themeOptions: { color: 'none' },
      onSaveDefaults: () => {},
    })
    const run2 = launcher2.run()
    sendSgrClick(term2, 70, screenRow(launcher2, 'RUN CONFIGURATION'))
    launcher2.tui.renderNow()
    term2.sendInput('2') // switch to recent runs via '2'
    launcher2.tui.renderNow()
    expect(launcher2.getActiveTab()).toBe('recent-runs')
    // Press on the first run without releasing. Keyboard focus stays on the router.
    const firstRun = screenRow(launcher2, 'run-20261230-alpha')
    term2.sendInput(`\u001b[<0;10;${String(firstRun + 1)}M`)
    launcher2.tui.renderNow()
    term2.sendInput('q')
    expect(await run2).toEqual({ kind: 'quit' })
  })

  it('strips FILTRATION from bottom rail ^R and switches Tab to Esc Back while a configurator submenu is open (with no stale ^S hint)', () => {
    const term = new VirtualTerminal({ columns: 140, rows: 34 })
    const launcher = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: RECENT_RUNS,
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal: term,
      themeOptions: { color: 'truecolor' },
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
    })
    const { r, g, b } = colorToRgb(launcher.theme.colors.FILTRATION)
    const filtrationRgb = `${String(r)};${String(g)};${String(b)}`

    launcher.start()
    launcher.configurator.setPromptText('Optimize cache eviction')
    term.sendInput('\t') // focus settings
    launcher.tui.renderNow()

    const railBefore = launcher.tui.getScreenLines()[33] ?? ''
    expect(railBefore).toContain(filtrationRgb)
    expect(stripTerminalSequences(railBefore)).toContain('Tab Prompt')
    expect(stripTerminalSequences(railBefore)).not.toContain('^S')

    // Open inline submenu (Branch factor, index 0) -> bottom rail strips FILTRATION and shows Esc Back
    term.sendInput('\r')
    launcher.tui.renderNow()
    expect(launcher.configurator.hasActiveSubmenu()).toBe(true)
    const railInlineOpen = launcher.tui.getScreenLines()[33] ?? ''
    expect(railInlineOpen).not.toContain(filtrationRgb)
    const railInlinePlain = stripTerminalSequences(railInlineOpen)
    expect(railInlinePlain).toContain('^R Launch Run')
    expect(railInlinePlain).not.toContain('^S Save Defaults')
    expect(railInlinePlain).toContain('Esc Back')
    expect(railInlinePlain).not.toContain('Tab Prompt')

    // Close inline submenu -> FILTRATION and Tab Prompt return
    term.sendInput('\u001b')
    launcher.tui.renderNow()
    expect(launcher.configurator.hasActiveSubmenu()).toBe(false)
    const railAfterInline = launcher.tui.getScreenLines()[33] ?? ''
    expect(railAfterInline).toContain(filtrationRgb)
    expect(stripTerminalSequences(railAfterInline)).toContain('Tab Prompt')

    // Open Harness pool submenu (down x6 -> Enter) -> bottom rail strips FILTRATION again
    for (let i = 0; i < 6; i += 1) {
      term.sendInput('\u001b[B')
    }
    term.sendInput('\r')
    launcher.tui.renderNow()
    expect(launcher.configurator.hasActiveSubmenu()).toBe(true)
    const railPoolOpen = launcher.tui.getScreenLines()[33] ?? ''
    expect(railPoolOpen).not.toContain(filtrationRgb)
    expect(stripTerminalSequences(railPoolOpen)).toContain('Esc Back')

    // Close Harness pool submenu -> FILTRATION returns
    term.sendInput('\u001b')
    launcher.tui.renderNow()
    expect(launcher.configurator.hasActiveSubmenu()).toBe(false)
    expect(launcher.tui.getScreenLines()[33] ?? '').toContain(filtrationRgb)

    launcher.stop()
  })

  it('fits Launcher bottom rail at 80 cols (Medium lower bound) in NO_COLOR and truecolor without clipping Alt+2 Recent Runs', () => {
    for (const color of ['none', 'truecolor'] as const) {
      const term = new VirtualTerminal({ columns: 80, rows: 30 })
      const launcher = new ExposureLauncherTui({
        draft: makeDraft(),
        recentRuns: RECENT_RUNS,
        workspaceLabel: 'sprawl',
        workspaceMode: 'repo',
        terminal: term,
        themeOptions: { color },
        onSaveDefaults: () => '/tmp/.sprawl/config.json',
      })
      launcher.configurator.setPromptText('Benchmark SQLite WAL throughput')

      const frame80 = launcher.renderFrame(80, 30)
      const rail80 = frame80[frame80.length - 1] ?? ''
      const plain80 = stripTerminalSequences(rail80)
      expect(visibleWidth(rail80)).toBeLessThanOrEqual(80)
      expect(plain80).toContain('Enter/^R')
      expect(plain80).toContain('Launch Run')
      expect(plain80).not.toContain('^S')
      expect(plain80).toContain('Tab Config')
      expect(plain80).toContain('Alt+2 Recent Runs')
      expect(plain80).toContain('^C Quit')
      expect(plain80).not.toContain('…')
      if (color === 'none') {
        expect(hasColorOrStyleSgr(rail80)).toBe(false)
      }

      // At 90 cols, full Medium labels fit cleanly without clipping
      const frame90 = launcher.renderFrame(90, 30)
      const rail90 = frame90[frame90.length - 1] ?? ''
      const plain90 = stripTerminalSequences(rail90)
      expect(visibleWidth(rail90)).toBeLessThanOrEqual(90)
      expect(plain90).toContain('Launch Run')
      expect(plain90).not.toContain('Save Defaults')
      expect(plain90).toContain('Alt+2 Recent Runs')
      expect(plain90).toContain('^C Quit')
      expect(plain90).not.toContain('…')
    }
  })

  it('completes Launcher with follow-up action when pressing [f] on a completed run in Recent Runs without q/1/2 intercepting typed text', async () => {
    const runsWithCompleted: readonly RecentRunItem[] = [
      ...RECENT_RUNS,
      {
        id: 'run-20261230-done',
        status: 'completed',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
        prompt: 'Synthesize multi-region failover playbook',
        totalAgents: 6,
        maxAgents: 20,
        maxDepthReached: 1,
        maxDepth: 3,
        updatedAt: '2026-12-30T14:00:00.000Z',
        ageLabel: '1h',
        reportPath: '/tmp/SPRAWL_REPORT.md',
      },
    ]
    const term = new VirtualTerminal({ columns: 120, rows: 32 })
    const launcher = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: runsWithCompleted,
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      initialTab: 'recent-runs',
      terminal: term,
      themeOptions: { color: 'none' },
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
    })

    const runPromise = launcher.run()
    // Move from paused_human (index 0) down to completed (index 1)
    term.sendInput('j')
    for (const width of [60, 90, 140]) {
      const frame = launcher.renderFrame(width, 32)
      for (const line of frame) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
      expect(stripTerminalSequences(frame[frame.length - 1] ?? '')).toContain('[f] Follow up')
    }
    term.sendInput('f')
    expect(launcher.resumePicker.isFollowUpInputOpen()).toBe(true)
    // Typing 'q', '1', '2' must enter the follow-up prompt rather than quitting or switching tabs
    for (const ch of 'q12 deeper audit') {
      term.sendInput(ch)
    }
    term.sendInput('\r')

    const action = await runPromise
    expect(action).toEqual({
      kind: 'follow-up',
      runId: 'run-20261230-done',
      prompt: 'q12 deeper audit',
    })
  })

  it('scrolls resumePickerScrollView to end on short 24-row terminals when pressing [f] so FOLLOW UP → a0 input is visible', async () => {
    const manyRuns: RecentRunItem[] = Array.from({ length: 10 }, (_, idx) => ({
      id: `run-20261230-r${String(idx + 1).padStart(2, '0')}`,
      status: 'completed',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      prompt: `Completed run ${String(idx + 1)} investigating distributed consensus and failover`,
      totalAgents: 5,
      maxAgents: 20,
      maxDepthReached: 1,
      maxDepth: 3,
      updatedAt: '2026-12-30T14:00:00.000Z',
      ageLabel: `${String(idx + 1)}h`,
      reportPath: '/tmp/SPRAWL_REPORT.md',
    }))

    for (const width of [60, 90]) {
      const term = new VirtualTerminal({ columns: width, rows: 24 })
      const launcher = new ExposureLauncherTui({
        draft: makeDraft(),
        recentRuns: manyRuns,
        workspaceLabel: 'sprawl',
        workspaceMode: 'repo',
        initialTab: 'recent-runs',
        terminal: term,
        themeOptions: { color: 'truecolor' },
        onSaveDefaults: () => '/tmp/.sprawl/config.json',
      })

      const runPromise = launcher.run()
      expect(launcher.resumePickerScrollView.scrollTop).toBe(0)

      term.sendInput('f')
      launcher.tui.renderNow()

      expect(launcher.resumePicker.isFollowUpInputOpen()).toBe(true)
      expect(launcher.resumePickerScrollView.scrollTop).toBeGreaterThan(0)
      const visibleLines = launcher.tui.getScreenLines()
      const plainScreen = stripTerminalSequences(visibleLines.join('\n'))
      expect(plainScreen).toContain('FOLLOW UP → a0')
      expect(plainScreen).toContain('▸')
      expect(plainScreen).not.toContain('Follow up with a0')
      for (const line of visibleLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }

      for (const ch of 'narrow check') {
        term.sendInput(ch)
      }
      term.sendInput('\r')
      expect(await runPromise).toEqual({
        kind: 'follow-up',
        runId: 'run-20261230-r01',
        prompt: 'narrow check',
      })
    }
  })

  it('aborts in-flight model discovery on ExposureLauncherTui.stop(), Ctrl+C, and submenu dismissal', async () => {
    // 1. Ctrl+C aborts in-flight discovery cleanly
    let ctrlCSignal: AbortSignal | undefined
    const term1 = new VirtualTerminal({ columns: 140, rows: 34 })
    const launcher1 = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: [],
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal: term1,
      themeOptions: { color: 'none' },
      discoverModels: (_harness, opts) => {
        ctrlCSignal = opts?.signal
        return new Promise(() => {})
      },
      onSaveDefaults: () => {},
    })
    const p1 = launcher1.run()
    openPoolEditMode(term1)
    expect(ctrlCSignal).toBeDefined()
    expect(ctrlCSignal?.aborted).toBe(false)

    term1.sendInput('\u0003') // Ctrl+C
    expect(await p1).toEqual({ kind: 'quit' })
    expect(ctrlCSignal?.aborted).toBe(true)

    // 2. Direct ExposureLauncherTui.stop() aborts in-flight discovery cleanly
    let stopSignal: AbortSignal | undefined
    const term2 = new VirtualTerminal({ columns: 140, rows: 34 })
    const launcher2 = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: [],
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal: term2,
      themeOptions: { color: 'none' },
      discoverModels: (_harness, opts) => {
        stopSignal = opts?.signal
        return new Promise(() => {})
      },
      onSaveDefaults: () => {},
    })
    launcher2.start()
    openPoolEditMode(term2)
    expect(stopSignal).toBeDefined()
    expect(stopSignal?.aborted).toBe(false)

    launcher2.stop()
    expect(stopSignal?.aborted).toBe(true)

    // 3. Dismissing submenu via focus zone switch (clicking prompt) aborts discovery while keeping launcher open
    let dismissSignal: AbortSignal | undefined
    const term3 = new VirtualTerminal({ columns: 140, rows: 34 })
    const launcher3 = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: [],
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal: term3,
      themeOptions: { color: 'none' },
      discoverModels: (_harness, opts) => {
        dismissSignal = opts?.signal
        return new Promise(() => {})
      },
      onSaveDefaults: () => {},
    })
    launcher3.start()
    openPoolEditMode(term3)
    expect(dismissSignal).toBeDefined()
    expect(dismissSignal?.aborted).toBe(false)

    launcher3.configurator.setFocusZone('prompt')
    expect(dismissSignal?.aborted).toBe(true)
    expect(launcher3.configurator.hasActiveSubmenu()).toBe(false)
    launcher3.stop()
  })

  it('auto-detects light terminal via COLORFGBG and OSC 11 and toggles Theme live in Configurator across both tabs', async () => {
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

    // 1. COLORFGBG="0;15" immediately renders light palette across 60/90/140 cols & NO_COLOR
    for (const color of ['truecolor', 'none'] as const) {
      for (const width of [60, 90, 140]) {
        const term = new VirtualTerminal({ columns: width, rows: 32 })
        const launcher = new ExposureLauncherTui({
          draft: makeDraft(),
          recentRuns: RECENT_RUNS,
          workspaceLabel: 'sprawl',
          workspaceMode: 'repo',
          terminal: term,
          themeOptions: {
            color,
            mode: 'auto',
            env: { COLORFGBG: '0;15' },
            disableTerminalColorQuery: true,
          },
          onSaveDefaults: () => '/tmp/.sprawl/config.json',
        })
        expect(launcher.getThemeAppearance()).toBe('light')
        const frame = launcher.renderFrame(width, 32)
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

    // 2. Live OSC 11 reply and Configurator Theme toggle update both New Run and Recent Runs tabs cleanly
    const savedConfigs: Array<{ theme?: string }> = []
    const term = new VirtualTerminal({ columns: 140, rows: 34 })
    const persistedThemes: string[] = []
    const launcher = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: RECENT_RUNS,
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal: term,
      themeOptions: {
        color: 'truecolor',
        mode: 'auto',
        env: {},
        terminalColorQueryTimeoutMs: 50,
      },
      onSaveDefaults: (configFile) => {
        savedConfigs.push(configFile.theme !== undefined ? { theme: configFile.theme } : {})
        return '/tmp/.sprawl/config.json'
      },
      onPersistTheme: (nextTheme) => {
        persistedThemes.push(nextTheme)
        return '/home/user/.sprawl/config.json'
      },
    })

    launcher.start()
    expect(launcher.getThemeAppearance()).toBe('dark')
    expect(launcher.tui.getScreenLines()[0]).toContain(darkZ2Rgb)

    // OSC 11 light background reply switches launcher to light immediately
    term.clearWrites()
    term.sendInput('\u001b]11;rgb:fafa/fafa/fafa\u0007')
    term.sendInput('\u001b[?1;2c')
    await Promise.resolve()
    launcher.tui.renderNow()
    expect(launcher.getThemeAppearance()).toBe('light')
    expect(launcher.tui.getScreenLines()[0]).toContain(lightZ2Rgb)
    expect(term.getCombinedOutput()).not.toContain('\u001b[2J')

    // Switch to Settings zone (Tab), move to Theme (index 10: down x10), cycle auto -> dark -> light
    term.sendInput('\t')
    for (let i = 0; i < 10; i += 1) {
      term.sendInput('\u001b[B')
    }
    term.sendInput(' ') // auto -> dark
    launcher.tui.renderNow()
    expect(launcher.getThemePreference()).toBe('dark')
    expect(launcher.getThemeAppearance()).toBe('dark')
    expect(launcher.tui.getScreenLines()[0]).toContain(darkZ2Rgb)

    term.sendInput(' ') // dark -> light
    launcher.tui.renderNow()
    expect(launcher.getThemePreference()).toBe('light')
    expect(launcher.getThemeAppearance()).toBe('light')
    expect(launcher.tui.getScreenLines()[0]).toContain(lightZ2Rgb)

    // Theme changes auto-persist globally via onPersistTheme without writing to project run config
    expect(persistedThemes).toEqual(['dark', 'light'])
    expect(savedConfigs).toEqual([])

    // Switching to Recent Runs tab also renders in light appearance (rebuilding SelectList hatch ANSI)
    term.sendInput('\u001b2')
    launcher.tui.renderNow()
    expect(launcher.tui.getScreenLines()[0]).toContain(lightZ2Rgb)

    launcher.stop()
  })

  it('fills full viewport background without unstyled voids and preserves Alt+1/2 switch hint across 60/90/140 in dark, light, 256-color, and NO_COLOR', () => {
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
        for (const tab of ['new-run', 'recent-runs'] as const) {
          const launcher = new ExposureLauncherTui({
            draft: { ...makeDraft(), prompt: 'Audit full launcher matrix' },
            recentRuns: RECENT_RUNS,
            workspaceLabel: 'sprawl',
            workspaceMode: 'repo',
            initialTab: tab,
            terminal: new VirtualTerminal({ columns: vp.w, rows: vp.h }),
            themeOptions: { ...mode, disableTerminalColorQuery: true },
            onSaveDefaults: () => '/tmp/.sprawl/config.json',
          })

          const frame = launcher.renderFrame(vp.w, vp.h)
          expect(frame).toHaveLength(vp.h)
          const tabRow = vp.w >= 80 ? 3 : 1
          const header = frame.slice(0, tabRow).map(stripTerminalSequences)
          if (vp.w >= 80) {
            SPRAWL_MARK.compact.forEach((stroke, index) => {
              expect(header[index]?.startsWith(` ${stroke}`)).toBe(true)
            })
          }
          expect(header.join('\n')).toContain('SPRAWL')
          expect(stripTerminalSequences(frame[tabRow] ?? '')).toContain('Alt+1/2')

          for (const line of frame) {
            expect(visibleWidth(line)).toBeLessThanOrEqual(vp.w)
            if (mode.color === 'none') {
              expect(line).not.toContain('\u001b[38;')
              expect(line).not.toContain('\u001b[48;')
            } else {
              // Every viewport row carries explicit Exposure Record background fill (zero unstyled voids)
              expect(line).toContain('\u001b[48;')
            }
          }
          launcher.stop()
        }
      }
    }
  })

  it('recomputes full-height background fills on live vertical resize across New Run, Recent Runs, and empty Recent Runs without unstyled voids', () => {
    // 1. Wide Light New Run (140x30 -> 140x40) and Recent Runs (140x40 -> 140x46)
    const wideTerm = new VirtualTerminal({ columns: 140, rows: 30 })
    const wideLauncher = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: RECENT_RUNS,
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal: wideTerm,
      themeOptions: { color: 'truecolor', appearance: 'light', disableTerminalColorQuery: true },
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
    })
    wideLauncher.start()
    wideTerm.resize(140, 40)
    wideLauncher.tui.renderNow()
    const newRunRows = wideLauncher.tui.getScreenLines()
    expect(newRunRows).toHaveLength(40)
    for (const row of newRunRows) {
      assertRowCovered(row, 140)
    }

    wideLauncher.selectTab('recent-runs')
    wideLauncher.tui.renderNow()
    wideTerm.resize(140, 46)
    wideLauncher.tui.renderNow()
    const recentRows = wideLauncher.tui.getScreenLines()
    expect(recentRows).toHaveLength(46)
    for (const row of recentRows) {
      assertRowCovered(row, 140)
    }
    wideLauncher.stop()

    // 2. Narrow Light Empty Recent Runs (60x24 -> 60x32)
    const narrowTerm = new VirtualTerminal({ columns: 60, rows: 24 })
    const narrowLauncher = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: [],
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      initialTab: 'recent-runs',
      terminal: narrowTerm,
      themeOptions: { color: 'truecolor', appearance: 'light', disableTerminalColorQuery: true },
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
    })
    narrowLauncher.start()
    narrowTerm.resize(60, 32)
    narrowLauncher.tui.renderNow()
    const emptyRecentRows = narrowLauncher.tui.getScreenLines()
    expect(emptyRecentRows).toHaveLength(32)
    for (const row of emptyRecentRows) {
      assertRowCovered(row, 60)
    }
    narrowLauncher.stop()
  })

  it('handles SGR left-clicks on every Launcher Bottom Action Rail control across 60/90/140 cols and respects disabled Launch', async () => {
    const clickTextOnRow = (
      term: VirtualTerminal,
      lines: readonly string[],
      rowIndex: number,
      needle: string,
    ): void => {
      const plain = stripTerminalSequences(lines[rowIndex] ?? '')
      const col = plain.indexOf(needle)
      expect(
        col,
        `Expected "${needle}" on row ${String(rowIndex)}: "${plain}"`,
      ).toBeGreaterThanOrEqual(0)
      sendSgrClick(term, col + 1, rowIndex)
    }

    // 1. New Run tab across 60/90/140: disabled Launch no-op, Tab Config/Prompt, Esc Back submenu, Alt+2 Recent Runs, ^C Quit
    for (const width of [60, 90, 140]) {
      const term = new VirtualTerminal({ columns: width, rows: 30 })
      const launcher = new ExposureLauncherTui({
        draft: makeDraft(),
        recentRuns: RECENT_RUNS,
        workspaceLabel: 'sprawl',
        workspaceMode: 'repo',
        terminal: term,
        themeOptions: { color: 'truecolor', disableTerminalColorQuery: true },
        onSaveDefaults: () => '/tmp/.sprawl/config.json',
      })
      const runPromise = launcher.run()
      launcher.tui.renderNow()

      // Disabled Launch (empty prompt) is a clean no-op
      const railRow = 29
      clickTextOnRow(term, launcher.tui.getScreenLines(), railRow, width < 80 ? 'Run' : 'Launch')
      launcher.tui.renderNow()
      expect(launcher.getActiveTab()).toBe('new-run')

      // Click Tab Config toggles focus zone to settings, then Tab Prompt toggles back
      clickTextOnRow(term, launcher.tui.getScreenLines(), railRow, 'Tab Config')
      launcher.tui.renderNow()
      expect(launcher.configurator.getFocusZone()).toBe('settings')

      // Open submenu via Enter -> rail shows Esc Back -> click Esc Back dismisses submenu
      term.sendInput('\r')
      launcher.tui.renderNow()
      expect(launcher.configurator.hasActiveSubmenu()).toBe(true)
      clickTextOnRow(term, launcher.tui.getScreenLines(), railRow, 'Esc Back')
      launcher.tui.renderNow()
      expect(launcher.configurator.hasActiveSubmenu()).toBe(false)

      // Click Tab Prompt switches back to prompt
      clickTextOnRow(term, launcher.tui.getScreenLines(), railRow, 'Tab Prompt')
      launcher.tui.renderNow()
      expect(launcher.configurator.getFocusZone()).toBe('prompt')

      // Click Alt+2 Recent Runs on medium/wide -> switches to recent-runs tab
      if (width >= 80) {
        clickTextOnRow(term, launcher.tui.getScreenLines(), railRow, 'Recent Runs')
        launcher.tui.renderNow()
        expect(launcher.getActiveTab()).toBe('recent-runs')

        // Click 1 New Run -> switches back to new-run
        clickTextOnRow(term, launcher.tui.getScreenLines(), railRow, 'New Run')
        launcher.tui.renderNow()
        expect(launcher.getActiveTab()).toBe('new-run')
      }

      // Click ^C Quit -> exits cleanly
      clickTextOnRow(term, launcher.tui.getScreenLines(), railRow, 'Quit')
      expect(await runPromise).toEqual({ kind: 'quit' })
    }

    // 2. Enabled Launch Run click on bottom rail launches the run
    const launchTerm = new VirtualTerminal({ columns: 140, rows: 30 })
    const launchApp = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: RECENT_RUNS,
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal: launchTerm,
      themeOptions: { color: 'truecolor', disableTerminalColorQuery: true },
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
    })
    const launchPromise = launchApp.run()
    launchApp.configurator.setPromptText('Investigate lock contention')
    launchApp.tui.renderNow()
    clickTextOnRow(launchTerm, launchApp.tui.getScreenLines(), 29, 'Launch Run')
    const launchRes = await launchPromise
    expect(launchRes.kind).toBe('launch')

    // 3. Recent Runs rail: Enter Resume, f Follow up a0 + Esc Cancel, and Enter/i Inspect
    const resumeTerm = new VirtualTerminal({ columns: 140, rows: 30 })
    const resumeApp = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: RECENT_RUNS,
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      initialTab: 'recent-runs',
      terminal: resumeTerm,
      themeOptions: { color: 'truecolor', disableTerminalColorQuery: true },
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
    })
    const resumePromise = resumeApp.run()
    resumeApp.tui.renderNow()
    clickTextOnRow(resumeTerm, resumeApp.tui.getScreenLines(), 29, 'Resume')
    expect(await resumePromise).toEqual({ kind: 'resume', runId: 'run-20261230-alpha' })

    const followRuns: readonly RecentRunItem[] = [
      ...RECENT_RUNS,
      {
        id: 'run-20261229-beta',
        status: 'completed',
        mode: 'repo',
        workspaceMode: 'worktree',
        prompt: 'Verify distributed locking',
        totalAgents: 4,
        maxAgents: 20,
        maxDepthReached: 1,
        maxDepth: 3,
        updatedAt: '2026-12-29T15:00:00.000Z',
        ageLabel: '1d',
        reportPath: '/tmp/SPRAWL_REPORT.md',
      },
    ]
    const followTerm = new VirtualTerminal({ columns: 140, rows: 30 })
    const followApp = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: followRuns,
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      initialTab: 'recent-runs',
      terminal: followTerm,
      themeOptions: { color: 'truecolor', disableTerminalColorQuery: true },
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
    })
    const followPromise = followApp.run()
    followApp.tui.renderNow()
    // Select the completed run and verify Follow up, Cancel and Inspect.
    sendSgrClick(followTerm, 12, screenRow(followApp, 'run-20261229-beta'))
    followApp.tui.renderNow()
    expect(followApp.resumePicker.getSelectedRun()?.id).toBe('run-20261229-beta')
    clickTextOnRow(followTerm, followApp.tui.getScreenLines(), 29, 'Follow up a0')
    followApp.tui.renderNow()
    expect(followApp.resumePicker.isFollowUpInputOpen()).toBe(true)
    clickTextOnRow(followTerm, followApp.tui.getScreenLines(), 29, 'Cancel')
    followApp.tui.renderNow()
    expect(followApp.resumePicker.isFollowUpInputOpen()).toBe(false)
    clickTextOnRow(followTerm, followApp.tui.getScreenLines(), 29, 'Inspect')
    expect(await followPromise).toEqual({ kind: 'inspect', runId: 'run-20261229-beta' })
  })

  it('toggles [Tab] Switch pane from both focus zones via real SGR press+release and preserves native drag-to-select in Configurator', () => {
    const term = new VirtualTerminal({ columns: 140, rows: 34 })
    const app = new ExposureLauncherTui({
      draft: { ...makeDraft(), prompt: 'Investigate deadlock in worker pool' },
      recentRuns: RECENT_RUNS,
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal: term,
      themeOptions: { color: 'truecolor', disableTerminalColorQuery: true },
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
    })
    app.start()
    app.tui.renderNow()

    expect(app.configurator.getFocusZone()).toBe('prompt')
    const lines = app.tui.getScreenLines()
    const switchRow = lines.findIndex((line) =>
      stripTerminalSequences(line).includes('[Tab] Switch pane'),
    )
    expect(switchRow).toBeGreaterThanOrEqual(0)
    const switchCol = stripTerminalSequences(lines[switchRow] ?? '').indexOf('[Tab] Switch pane')
    expect(switchCol).toBeGreaterThan(0)

    // Press+release on [Tab] Switch pane while focused in prompt toggles cleanly to settings
    sendSgrClick(term, switchCol + 2, switchRow)
    app.tui.renderNow()
    expect(app.configurator.getFocusZone()).toBe('settings')

    // Rapid second press+release on [Tab] Switch pane toggles cleanly back to prompt
    sendSgrClick(term, switchCol + 2, switchRow)
    app.tui.renderNow()
    expect(app.configurator.getFocusZone()).toBe('prompt')

    // Native drag-to-select inside the prompt column selects and copies text via OSC 52 without focus interception
    const promptRow = lines.findIndex((line) =>
      stripTerminalSequences(line).includes('Investigate deadlock'),
    )
    expect(promptRow).toBeGreaterThan(0)
    const promptCol = stripTerminalSequences(lines[promptRow] ?? '').indexOf('Investigate')
    term.clearWrites()
    term.sendInput(`\u001b[<0;${String(promptCol + 1)};${String(promptRow + 1)}M`)
    term.sendInput(`\u001b[<32;${String(promptCol + 11)};${String(promptRow + 1)}M`)
    term.sendInput(`\u001b[<0;${String(promptCol + 11)};${String(promptRow + 1)}m`)
    expect(app.tui.hasActiveSelection()).toBe(true)
    expect(extractOsc52Clipboard(term.getCombinedOutput())).toBe('Investigate')

    // Native drag-to-select inside the settings column also selects and copies text cleanly
    const settingsRow = lines.findIndex((line) =>
      stripTerminalSequences(line).includes('Max Branch (-n)'),
    )
    expect(settingsRow).toBeGreaterThan(0)
    const settingsCol = stripTerminalSequences(lines[settingsRow] ?? '').indexOf('Max Branch')
    term.clearWrites()
    term.sendInput(`\u001b[<0;${String(settingsCol + 1)};${String(settingsRow + 1)}M`)
    term.sendInput(`\u001b[<32;${String(settingsCol + 10)};${String(settingsRow + 1)}M`)
    term.sendInput(`\u001b[<0;${String(settingsCol + 10)};${String(settingsRow + 1)}m`)
    expect(app.tui.hasActiveSelection()).toBe(true)
    expect(extractOsc52Clipboard(term.getCombinedOutput())).toBe('Max Branch')
    expect(app.configurator.hasActiveSubmenu()).toBe(false)

    app.stop()
  })

  it('routes wheel events over Recent Runs Details panel to resumePickerScrollView instead of SelectList', () => {
    const longPromptRun: RecentRunItem = {
      id: 'run-20261230-long',
      status: 'completed',
      mode: 'repo',
      workspaceMode: 'worktree',
      prompt:
        'Long diagnostic prompt '.repeat(25) +
        'with enough wrapped lines to overflow the short details viewport cleanly',
      totalAgents: 5,
      maxAgents: 20,
      maxDepthReached: 1,
      maxDepth: 3,
      updatedAt: '2026-12-30T15:00:00.000Z',
      ageLabel: '3m',
      reportPath: '/tmp/SPRAWL_REPORT.md',
    }
    const term = new VirtualTerminal({ columns: 60, rows: 14 })
    const app = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: [longPromptRun, ...RECENT_RUNS],
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      initialTab: 'recent-runs',
      terminal: term,
      themeOptions: { color: 'truecolor', disableTerminalColorQuery: true },
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
    })
    app.start()
    app.tui.renderNow()

    expect(app.resumePicker.getSelectedRun()?.id).toBe('run-20261230-long')
    expect(app.resumePickerScrollView.scrollTop).toBe(0)

    // Details panel sits below the 2-row run list (screen row 9 is well inside Details)
    term.sendInput('\u001b[<65;15;10M')
    app.tui.renderNow()
    expect(app.resumePickerScrollView.scrollTop).toBeGreaterThan(0)
    expect(app.resumePicker.getSelectedRun()?.id).toBe('run-20261230-long')

    app.stop()
  })

  it('routes wheel events over the save-scope footer in stacked 60/90 configurator layouts to configuratorScrollView while keeping SettingsList rows scrollable', () => {
    for (const width of [60, 90]) {
      const term = new VirtualTerminal({ columns: width, rows: 18 })
      const app = new ExposureLauncherTui({
        draft: makeDraft(),
        recentRuns: RECENT_RUNS,
        workspaceLabel: 'sprawl',
        workspaceMode: 'repo',
        terminal: term,
        themeOptions: { color: 'truecolor', disableTerminalColorQuery: true },
        onSaveDefaults: () => '/tmp/.sprawl/config.json',
      })
      app.start()
      app.tui.renderNow()

      // Scroll to bottom so the save-scope footer row is visible in the viewport
      app.configuratorScrollView.scrollToEnd()
      app.tui.renderNow()
      const startScrollTop = app.configuratorScrollView.scrollTop
      expect(startScrollTop).toBeGreaterThan(0)

      const lines = app.tui.getScreenLines()
      const footerRow = lines.findIndex((line) =>
        stripTerminalSequences(line).includes('Theme → ~/.sprawl'),
      )
      expect(footerRow).toBeGreaterThan(2)

      // Wheel-UP over the save-scope footer bubbles to configuratorScrollView instead of SettingsList
      term.sendInput(`\u001b[<64;10;${String(footerRow + 1)}M`)
      app.tui.renderNow()
      expect(app.configuratorScrollView.scrollTop).toBeLessThan(startScrollTop)

      // Wheel-DOWN over the save-scope divider row (one row above footer) scrolls configuratorScrollView back down
      const afterUpScrollTop = app.configuratorScrollView.scrollTop
      const updatedLines = app.tui.getScreenLines()
      const updatedFooterRow = updatedLines.findIndex((line) =>
        stripTerminalSequences(line).includes('Theme → ~/.sprawl'),
      )
      if (updatedFooterRow > 3) {
        term.sendInput(`\u001b[<65;10;${String(updatedFooterRow)}M`)
        app.tui.renderNow()
        expect(app.configuratorScrollView.scrollTop).toBeGreaterThan(afterUpScrollTop)
      }

      // Wheel over an actual SettingsList row (Defaults scope) still stays in SettingsList without scrolling configuratorScrollView
      const listLines = app.tui.getScreenLines()
      const scopeRow = listLines.findIndex((line) =>
        stripTerminalSequences(line).includes('Defaults scope'),
      )
      expect(scopeRow).toBeGreaterThan(2)
      const beforeListWheel = app.configuratorScrollView.scrollTop
      term.sendInput(`\u001b[<64;10;${String(scopeRow + 1)}M`)
      app.tui.renderNow()
      expect(app.configuratorScrollView.scrollTop).toBe(beforeListWheel)

      app.stop()
    }
  })

  it('handles rapid SGR double-clicks inside HarnessPoolSubmenu without TuiAltScreen word-selection swallowing the second click', () => {
    const term = new VirtualTerminal({ columns: 140, rows: 34 })
    const app = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: RECENT_RUNS,
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal: term,
      themeOptions: { color: 'truecolor', disableTerminalColorQuery: true },
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
    })
    app.start()
    app.tui.renderNow()

    const findNeedle = (needle: string): { row: number; col: number } => {
      const lines = app.tui.getScreenLines()
      for (let r = 0; r < lines.length; r += 1) {
        const idx = stripTerminalSequences(lines[r] ?? '').indexOf(needle)
        if (idx >= 0) {
          return { row: r, col: idx }
        }
      }
      throw new Error(`Could not find "${needle}" on screen`)
    }

    // Open Harness pool submenu via click
    const poolPos = findNeedle('Harness pool')
    sendSgrClick(term, poolPos.col + 1, poolPos.row)
    app.tui.renderNow()
    expect(app.configurator.hasActiveSubmenu()).toBe(true)

    // Click pi row once to focus/toggle, then rapidly double-click the same cell to toggle back and forth
    const piPos = findNeedle('[✓] pi')
    sendSgrClick(term, piPos.col + 1, piPos.row)
    app.tui.renderNow()
    const afterFirstPlain = app.tui.getScreenLines()[piPos.row] ?? ''
    expect(stripTerminalSequences(afterFirstPlain)).toContain('[ ] pi')

    sendSgrClick(term, piPos.col + 1, piPos.row)
    app.tui.renderNow()
    const afterSecondPlain = app.tui.getScreenLines()[piPos.row] ?? ''
    expect(stripTerminalSequences(afterSecondPlain)).toContain('[✓] pi')
    expect(app.tui.hasActiveSelection()).toBe(false)

    app.stop()
  })

  it('renders plain-English LAUNCHER copy with zero leaked darkroom terms across 60/90/140 cols in Dark, Light, and NO_COLOR', () => {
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
    ]
    for (const themeOptions of [
      {
        color: 'truecolor' as const,
        appearance: 'dark' as const,
        disableTerminalColorQuery: true,
      },
      {
        color: 'truecolor' as const,
        appearance: 'light' as const,
        disableTerminalColorQuery: true,
      },
      {
        color: 'none' as const,
        appearance: 'dark' as const,
        disableTerminalColorQuery: true,
      },
    ]) {
      for (const width of [60, 90, 140]) {
        const term = new VirtualTerminal({ columns: width, rows: 30 })
        const app = new ExposureLauncherTui({
          draft: makeDraft(),
          recentRuns: RECENT_RUNS,
          workspaceLabel: 'sprawl',
          workspaceMode: 'repo',
          terminal: term,
          themeOptions,
          onSaveDefaults: () => '/tmp/.sprawl/config.json',
        })
        for (const tab of ['new-run', 'recent-runs'] as const) {
          app.selectTab(tab)
          const plain = app
            .renderFrame(width, 30)
            .map((line) => stripTerminalSequences(line))
            .join('\n')
          expect(plain).toContain('LAUNCHER')
          for (const termText of leakedTerms) {
            expect(plain.toUpperCase()).not.toContain(termText)
          }
        }
        app.stop()
      }
    }
  })

  it('renders top-bar update badge across 3-row and 1-row mastheads and triggers one-key U reload only when staged and outside text inputs/submenus', () => {
    for (const color of ['truecolor', 'none'] as const) {
      for (const height of [30, 23]) {
        for (const width of [60, 90, 140]) {
          const term = new VirtualTerminal({ columns: width, rows: height })
          const app = new ExposureLauncherTui({
            draft: makeDraft(),
            recentRuns: [],
            workspaceLabel: 'sprawl',
            workspaceMode: 'repo',
            terminal: term,
            themeOptions: { color },
            updateNotice: { kind: 'staged', version: '0.34.0' },
            onSaveDefaults: () => {},
          })
          // Initial focus is prompt text input -> U reload disabled (no FILTRATION accent, (U) in NO_COLOR)
          const topLineInPrompt = app.renderFrame(width, height)[0] ?? ''
          expect(visibleWidth(topLineInPrompt)).toBeLessThanOrEqual(width)
          const plainInPrompt = stripTerminalSequences(topLineInPrompt)
          expect(plainInPrompt).toContain('0.34.0')
          expect(plainInPrompt).toContain(color === 'none' ? '(U)' : 'U')
          if (color === 'truecolor') {
            const { r, g, b } = colorToRgb(app.theme.colors.FILTRATION)
            expect(topLineInPrompt).not.toContain(`${String(r)};${String(g)};${String(b)}`)
          }
          if (width === 140 || (width === 90 && height >= 24)) {
            expect(plainInPrompt).toContain('↑ v0.34.0 ready')
            expect(plainInPrompt).toContain('reload')
          }

          // Switching to recent-runs (outside text entry) enables U reload -> FILTRATION accent / [U]
          app.selectTab('recent-runs')
          const topLineNav = app.renderFrame(width, height)[0] ?? ''
          expect(visibleWidth(topLineNav)).toBeLessThanOrEqual(width)
          const plainNav = stripTerminalSequences(topLineNav)
          expect(plainNav).toContain(color === 'none' ? '[U]' : 'U')
          if (color === 'truecolor') {
            const { r, g, b } = colorToRgb(app.theme.colors.FILTRATION)
            expect(topLineNav).toContain(`${String(r)};${String(g)};${String(b)}`)
          }
          app.stop()
        }
      }
    }

    // 1. Inside prompt text input: typing 'U' inserts text rather than reloading
    const actions: LauncherAction[] = []
    const term1 = new VirtualTerminal({ columns: 120, rows: 30 })
    const app1 = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: [],
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal: term1,
      themeOptions: { color: 'truecolor' },
      updateNotice: { kind: 'staged', version: '0.34.0' },
      onSaveDefaults: () => {},
      onAction: (action) => actions.push(action),
    })
    const { r, g, b } = colorToRgb(app1.theme.colors.FILTRATION)
    const filtrationRgb = `${String(r)};${String(g)};${String(b)}`
    app1.start()
    expect(app1.renderFrame(120, 30)[0] ?? '').not.toContain(filtrationRgb)
    term1.sendInput('U')
    expect(actions).toEqual([])
    expect(app1.configurator.getDraft().prompt).toContain('U')

    // 2. Tab to settings (not in text input) -> FILTRATION lights up and pressing 'U' reloads!
    term1.sendInput('\t')
    expect(app1.renderFrame(120, 30)[0] ?? '').toContain(filtrationRgb)
    term1.sendInput('U')
    expect(actions).toEqual([{ kind: 'reload' }])
    app1.stop()

    // 3. When updateNotice is 'available' (not staged) or null -> 'U' does nothing
    const actions2: LauncherAction[] = []
    const term2 = new VirtualTerminal({ columns: 120, rows: 30 })
    const app2 = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: [],
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal: term2,
      updateNotice: { kind: 'available', version: '0.35.0' },
      onSaveDefaults: () => {},
      onAction: (action) => actions2.push(action),
    })
    app2.start()
    term2.sendInput('\t')
    term2.sendInput('U')
    expect(actions2).toEqual([])
    app2.stop()

    // 4. Inside a configurator submenu -> FILTRATION is stripped and 'U' is ignored
    const actions3: LauncherAction[] = []
    const term3 = new VirtualTerminal({ columns: 120, rows: 30 })
    const app3 = new ExposureLauncherTui({
      draft: makeDraft(),
      recentRuns: [],
      workspaceLabel: 'sprawl',
      workspaceMode: 'repo',
      terminal: term3,
      themeOptions: { color: 'truecolor' },
      updateNotice: { kind: 'staged', version: '0.34.0' },
      onSaveDefaults: () => {},
      onAction: (action) => actions3.push(action),
    })
    app3.start()
    term3.sendInput('\t')
    expect(app3.renderFrame(120, 30)[0] ?? '').toContain(filtrationRgb)
    term3.sendInput('\r') // open submenu
    expect(app3.configurator.hasActiveSubmenu()).toBe(true)
    expect(app3.renderFrame(120, 30)[0] ?? '').not.toContain(filtrationRgb)
    term3.sendInput('U')
    expect(actions3).toEqual([])
    app3.stop()
  })
})

function extractOsc52Clipboard(raw: string): string | undefined {
  const prefix = `${String.fromCharCode(0x1b)}]52;c;`
  const start = raw.indexOf(prefix)
  if (start < 0) {
    return undefined
  }
  const payloadStart = start + prefix.length
  const belEnd = raw.indexOf(String.fromCharCode(0x07), payloadStart)
  const stEnd = raw.indexOf(`${String.fromCharCode(0x1b)}\\`, payloadStart)
  const end = belEnd >= 0 && stEnd >= 0 ? Math.min(belEnd, stEnd) : belEnd >= 0 ? belEnd : stEnd
  if (end < 0) {
    return undefined
  }
  return Buffer.from(raw.slice(payloadStart, end), 'base64').toString('utf8')
}

function assertRowCovered(line: string, expectedWidth: number): void {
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
