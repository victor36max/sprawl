import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { DEFAULT_RUN_CONFIG } from '@/config/index'
import { ExposureLauncherTui } from './launcher-app'
import { createLauncherDraft, type LauncherAction, type RecentRunItem } from './launcher-types'
import { VirtualTerminal } from './virtual-terminal'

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
      verifyMode: 'pass-fail',
      direction: 'max',
      workspaceMode: 'auto',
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
    bestScore: 42.5,
    verifyDirection: 'max',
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
})
