import type { OverlayHandle, Terminal, TuiAltScreen } from '@earendil-works/pi-tui'
import type { DiffPeekOverlayComponent } from './diff-overlay'
import {
  createExposureSettingsOverlay,
  launchDiffPeekOverlay,
  resolveDiffPeekRequest,
} from './exposure-layout'
import type { SettingsOverlayComponent } from './settings-overlay'
import type { ExposureTheme, ExposureThemeMode } from './theme'
import type { ExposureActions, ExposureState } from './types'

export interface ExposureOverlayHost {
  readonly tui: TuiAltScreen
  readonly terminal: Terminal
  readonly theme: ExposureTheme
  readonly actions: ExposureActions
  readonly getState: () => ExposureState
  readonly isStarted: () => boolean
  readonly getThemePreference: () => ExposureThemeMode
  readonly setThemePreference: (mode: ExposureThemeMode) => void
  readonly getSelectedAgentId: () => string | undefined
  readonly isResultPaneActive: () => boolean
  readonly isSelectionMovedOnResult: () => boolean
  readonly closeOtherTransientPrompts: (keep?: 'settings' | 'diff') => void
  readonly restoreActiveFocus: () => void
  readonly onSettingsClosed?: () => void
  readonly onOverlayVisibilityChange?: () => void
}

/**
 * Manages the Settings and Diff Peek overlays for `ExposureRecordTui`, including
 * stale async diff-peek request cancellation and focus restoration on close.
 */
export class ExposureOverlayController {
  private readonly host: ExposureOverlayHost
  private settingsHandle: OverlayHandle | undefined
  private settingsComponent: SettingsOverlayComponent | undefined
  private diffHandle: OverlayHandle | undefined
  private diffComponent: DiffPeekOverlayComponent | undefined
  private diffPeekRequestSeq = 0

  constructor(host: ExposureOverlayHost) {
    this.host = host
  }

  isSettingsOpen(): boolean {
    return this.settingsHandle !== undefined && this.host.tui.hasOverlay()
  }

  isDiffOpen(): boolean {
    return this.diffHandle !== undefined && this.host.tui.hasOverlay()
  }

  getDiffComponent(): DiffPeekOverlayComponent | undefined {
    return this.diffComponent
  }

  openSettings(): void {
    const state = this.host.getState()
    if (state.readOnly === true) {
      return
    }
    if (this.settingsHandle) {
      this.settingsHandle.focus()
      return
    }
    this.host.closeOtherTransientPrompts('settings')

    this.settingsComponent = createExposureSettingsOverlay({
      state,
      theme: this.host.theme,
      initialTheme: this.host.getThemePreference(),
      actions: this.host.actions,
      onThemeChange: (mode) => this.host.setThemePreference(mode),
      onGuardrailsChanged: () => this.host.tui.requestRender(),
      onResetTextSelection: () => this.host.tui.resetTextSelection(),
      onClose: () => {
        this.closeSettings()
        this.host.tui.requestRender()
      },
      getMaxHeight: () => Math.max(1, Math.floor((this.host.terminal.rows * 80) / 100)),
    })

    this.settingsHandle = this.host.tui.showOverlay(this.settingsComponent, {
      width: '74%',
      minWidth: 50,
      maxHeight: '80%',
      anchor: 'center',
    })
    this.host.onOverlayVisibilityChange?.()
    if (this.host.isStarted()) {
      this.host.tui.requestRender()
    }
  }

  closeSettings(): void {
    if (!this.settingsHandle) {
      return
    }
    this.settingsHandle.hide()
    this.settingsHandle = undefined
    this.settingsComponent = undefined
    this.host.onSettingsClosed?.()
    this.host.restoreActiveFocus()
    this.host.onOverlayVisibilityChange?.()
  }

  openDiffPeek(options?: {
    readonly agentId?: string
    readonly preferDeliverable?: boolean
  }): void {
    const state = this.host.getState()
    const request = resolveDiffPeekRequest({
      state,
      selectedAgentId: this.host.getSelectedAgentId(),
      isResultActive: this.host.isResultPaneActive(),
      selectionMovedOnResult: this.host.isSelectionMovedOnResult(),
      ...(options?.preferDeliverable !== undefined
        ? { preferDeliverable: options.preferDeliverable }
        : {}),
      ...(options?.agentId !== undefined ? { explicitAgentId: options.agentId } : {}),
    })
    if (request === undefined) {
      return
    }

    this.host.closeOtherTransientPrompts()
    const requestSeq = ++this.diffPeekRequestSeq
    const { component, handle } = launchDiffPeekOverlay({
      tui: this.host.tui,
      state,
      theme: this.host.theme,
      actions: this.host.actions,
      request,
      isStarted: this.host.isStarted,
      getMaxHeight: () => Math.max(8, Math.floor((this.host.terminal.rows * 86) / 100)),
      isCurrentRequest: (target) =>
        requestSeq === this.diffPeekRequestSeq && this.diffComponent === target,
      onClose: () => {
        this.closeDiffPeek()
        this.host.tui.requestRender()
      },
    })
    this.diffComponent = component
    this.diffHandle = handle
    this.host.onOverlayVisibilityChange?.()
    if (this.host.isStarted()) {
      this.host.tui.requestRender()
    }
  }

  closeDiffPeek(): void {
    this.diffPeekRequestSeq += 1
    if (!this.diffHandle) {
      return
    }
    this.diffHandle.hide()
    this.diffHandle = undefined
    this.diffComponent = undefined
    this.host.restoreActiveFocus()
    this.host.onOverlayVisibilityChange?.()
  }

  syncState(nextState: ExposureState): void {
    if (!this.settingsComponent) {
      return
    }
    if (nextState.readOnly === true) {
      this.closeSettings()
    } else {
      this.settingsComponent.setState(nextState)
    }
  }
}
