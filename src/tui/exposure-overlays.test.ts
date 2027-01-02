import { describe, expect, it } from 'vitest'
import { createExposureAltScreen } from './exposure-layout'
import { ExposureOverlayController } from './exposure-overlays'
import { createExposureTheme } from './theme'
import type { ExposureState } from './types'
import { VirtualTerminal } from './virtual-terminal'

function makeOverlayState(overrides: Partial<ExposureState> = {}): ExposureState {
  return {
    runId: 'run-overlay-test',
    mode: 'repo',
    status: 'running',
    branchFactor: 2,
    activeSlots: 1,
    maxConcurrent: 4,
    totalNodes: 1,
    maxAgents: 10,
    currentDepth: 0,
    maxDepth: 2,
    elapsedLabel: '00m 10s',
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
    ],
    channelMessages: [],
    findings: [],
    deadEnds: [],
    streamEntries: [],
    ...overrides,
  }
}

describe('ExposureOverlayController', () => {
  it('opens and closes Settings and Diff Peek overlays, blocks Settings in read-only mode, and restores focus', () => {
    const terminal = new VirtualTerminal({ columns: 100, rows: 30 })
    const theme = createExposureTheme({ color: 'none' })
    const tui = createExposureAltScreen(terminal, theme)
    tui.start()

    let state = makeOverlayState()
    let restoredFocusCount = 0
    const controller = new ExposureOverlayController({
      tui,
      terminal,
      theme,
      actions: {},
      getState: () => state,
      isStarted: () => true,
      getThemePreference: () => 'auto',
      setThemePreference: () => {},
      getSelectedAgentId: () => 'a0',
      isResultPaneActive: () => false,
      isSelectionMovedOnResult: () => false,
      closeOtherTransientPrompts: () => {},
      restoreActiveFocus: () => {
        restoredFocusCount += 1
      },
    })

    expect(controller.isSettingsOpen()).toBe(false)
    controller.openSettings()
    expect(controller.isSettingsOpen()).toBe(true)

    // Transitioning to read-only closes Settings automatically
    state = makeOverlayState({ readOnly: true })
    controller.syncState(state)
    expect(controller.isSettingsOpen()).toBe(false)
    expect(restoredFocusCount).toBe(1)

    // Opening Settings in read-only mode is ignored
    controller.openSettings()
    expect(controller.isSettingsOpen()).toBe(false)

    // Diff peek opens and closes cleanly
    controller.openDiffPeek({ agentId: 'a0' })
    expect(controller.isDiffOpen()).toBe(true)
    expect(controller.getDiffComponent()).toBeDefined()
    controller.closeDiffPeek()
    expect(controller.isDiffOpen()).toBe(false)
    expect(controller.getDiffComponent()).toBeUndefined()
    expect(restoredFocusCount).toBe(2)

    tui.stop({ preserveScreen: true })
  })
})
