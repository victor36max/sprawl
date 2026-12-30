import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import type { RecentRunItem } from './launcher-types'
import { ResumePickerPane } from './resume-picker'
import { createExposureTheme } from './theme'

const SAMPLE_RUNS: readonly RecentRunItem[] = [
  {
    id: 'run-20261230-paused',
    status: 'paused_human',
    mode: 'repo',
    workspaceMode: 'worktree',
    prompt: 'Refactor query planner join ordering for lower p99 latency',
    totalAgents: 6,
    maxAgents: 20,
    maxDepthReached: 2,
    maxDepth: 3,
    bestScore: 94.2,
    verifyDirection: 'max',
    updatedAt: '2026-12-30T14:55:00.000Z',
    ageLabel: '5m',
    reportPath: null,
  },
  {
    id: 'run-20261230-done',
    status: 'completed',
    mode: 'non-repo',
    workspaceMode: 'sandbox',
    prompt: 'Synthesize multi-region failover playbook with verification steps',
    totalAgents: 9,
    maxAgents: 20,
    maxDepthReached: 2,
    maxDepth: 3,
    bestScore: null,
    verifyDirection: null,
    updatedAt: '2026-12-30T12:00:00.000Z',
    ageLabel: '3h',
    reportPath: '/tmp/.sprawl/runs/run-20261230-done/result/SPRAWL_REPORT.md',
  },
  {
    id: 'run-20261230-failed',
    status: 'failed',
    mode: 'repo',
    workspaceMode: 'shared',
    prompt: 'Eliminate memory leak in websocket decoder',
    totalAgents: 3,
    maxAgents: 12,
    maxDepthReached: 1,
    maxDepth: 2,
    bestScore: null,
    verifyDirection: null,
    updatedAt: '2026-12-30T10:00:00.000Z',
    ageLabel: '5h',
    reportPath: null,
  },
]

describe('ResumePickerPane', () => {
  it('renders instructional empty state cleanly at 60, 90, 140 cols and NO_COLOR and triggers new run', () => {
    let startedNew = 0
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const picker = new ResumePickerPane([], theme, {
        onResume: () => {},
        onInspect: () => {},
        onStartNewRun: () => {
          startedNew += 1
        },
      })

      for (const width of [60, 90, 140]) {
        const lines = picker.render(width)
        const plain = stripTerminalSequences(lines.join('\n'))
        const normalized = plain.replace(/\s+/g, ' ')
        expect(normalized).toContain(
          'No prior sprawl runs discovered in .sprawl/runs/ or ~/.sprawl/runs/.',
        )
        expect(normalized).toContain(
          'Press [1] or [Enter] to configure and launch your first swarm run.',
        )
        expect(plain).toContain('New Run Configurator')
        expect(plain).not.toContain('…')
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      picker.handleInput('\r')
      picker.handleInput('n') // legacy VT 'n'
      picker.handleInput('\u001b[110u') // Kitty keyboard protocol 'n'
      picker.handleInput('x') // unrelated key ignored
    }
    expect(startedNew).toBe(6)
  })

  it('renders status hatches (░░/▓▓/╳╳), scores, depth, age, and dispatches Resume vs Inspect', () => {
    const resumed: string[] = []
    const inspected: string[] = []

    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const picker = new ResumePickerPane(SAMPLE_RUNS, theme, {
        onResume: (run) => resumed.push(run.id),
        onInspect: (run) => inspected.push(run.id),
        onStartNewRun: () => {},
      })

      for (const width of [60, 90, 140]) {
        const lines = picker.render(width)
        const plain = stripTerminalSequences(lines.join('\n'))
        expect(plain).toContain('░░')
        expect(plain).toContain('▓▓')
        expect(plain).toContain('╳╳')
        expect(plain).toContain('run-20261230-paused')
        expect(plain).toContain('94.2')
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      // First item is paused_human -> Enter resumes, 'i' inspects
      picker.handleInput('\r')
      picker.handleInput('i')

      // Move down to completed run -> Enter opens read-only Inspect and no Force Resume is offered
      picker.handleInput('j')
      expect(picker.getSelectedRun()?.id).toBe('run-20261230-done')
      const completedPlain = stripTerminalSequences(picker.render(90).join('\n'))
      expect(completedPlain).not.toContain('Force Resume')
      picker.handleInput('r') // must be ignored on terminal run
      picker.handleInput('\r')

      // Move down to failed run -> terminal status also defaults to read-only Inspect (never crashes recovery)
      picker.handleInput('j')
      expect(picker.getSelectedRun()?.id).toBe('run-20261230-failed')
      const failedPlain = stripTerminalSequences(picker.render(90).join('\n'))
      expect(failedPlain).not.toContain('Force Resume')
      picker.handleInput('r')
      picker.handleInput('\r')
    }

    expect(resumed).toEqual(['run-20261230-paused', 'run-20261230-paused'])
    expect(inspected).toEqual([
      'run-20261230-paused',
      'run-20261230-done',
      'run-20261230-failed',
      'run-20261230-paused',
      'run-20261230-done',
      'run-20261230-failed',
    ])
  })
})
