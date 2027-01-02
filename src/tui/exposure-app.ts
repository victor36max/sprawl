import {
  isKeyRelease,
  Key,
  matchesKey,
  type OverlayHandle,
  ProcessTerminal,
  type Terminal,
  type TuiAltScreen,
  type VStack,
} from '@earendil-works/pi-tui'
import {
  ComposerDockComponent,
  ESC_DOUBLE_TAP_WINDOW_MS,
  isLeadAgentBusy,
  LEAD_AGENT_ID,
  listActiveChildAgents,
} from './composer-dock'
import {
  EXPOSURE_CADENCE_INTERVAL_MS,
  ExposureCadenceScheduler,
  hasRunningWorkers,
  isReducedMotionRequested,
} from './exposure-cadence'
import type { DiffPeekOverlayComponent } from './diff-overlay'
import {
  BASE_INSPECTOR_TAB_ORDER,
  BASE_NARROW_PANE_ORDER,
  buildExposureLayoutRoot,
  computeInitialExposureNavigation,
  createExposureAltScreen,
  createExposureSettingsOverlay,
  invokeAsyncAction as invokeCallback,
  launchDiffPeekOverlay,
  NavigationFocusTarget,
  renderLayoutFrameSnapshot,
  resolveDiffPeekRequest,
  resolveInitialAgentSelection,
  routeExposureBottomRailAction,
  routeExposureGlobalKey,
  routeExposureNavKey,
} from './exposure-layout'
import type { SettingsOverlayComponent } from './settings-overlay'
import {
  createClickableTabBar,
  InspectorPane,
  InspectorTabBarComponent,
  type InspectorUnreadCounts,
} from './inspector'
import { LineageTreePane } from './lineage-tree'
import {
  BottomActionRailComponent,
  type BottomRailAction,
  PruneConfirmBarComponent,
  ReturnToLauncherConfirmBarComponent,
} from './prompts'
import type { ResultFooterAction } from './result-view'
import {
  createExposureTheme,
  type ExposureAppearance,
  type ExposureTheme,
  type ExposureThemeMode,
  type ExposureThemeOptions,
} from './theme'
import { resolveInitialAppearanceForAutoMode, TerminalThemeController } from './theme-detect'
import {
  TopZoneStripComponent,
  type UrgencyBandAction,
  UrgencyBandComponent,
  VerticalDividerComponent,
} from './top-strip'
import {
  type AgentNodeView,
  canExpandAgent,
  canPruneAgent,
  canReturnToLauncher,
  type ComposerSubmitPayload,
  type ExposureActions,
  type ExposureState,
  type FocusMode,
  formatCompletionBanner,
  hasResultTab,
  type InspectorTab,
  isTerminalRunStatus,
  MEDIUM_BREAKPOINT,
  type NarrowPane,
  type SteerTarget,
} from './types'

export interface ExposureRecordTuiOptions {
  readonly state: ExposureState
  readonly actions?: ExposureActions
  readonly terminal?: Terminal
  readonly themeOptions?: ExposureThemeOptions
  readonly initialDetectedAppearance?: ExposureAppearance
  readonly initialTab?: InspectorTab
  readonly initialNarrowPane?: NarrowPane
  readonly logDirectory?: string
  readonly writeOutput?: (text: string) => void
  readonly deferShutdownSummary?: boolean
  readonly reducedMotion?: boolean
  readonly cadenceIntervalMs?: number
  readonly nowMs?: () => number
}

export class ExposureRecordTui {
  readonly terminal: Terminal
  readonly tui: TuiAltScreen
  readonly theme: ExposureTheme

  private state: ExposureState
  private readonly actions: ExposureActions
  private readonly writeOutput: (text: string) => void
  private readonly deferShutdownSummary: boolean

  private selectedAgentId: string | undefined
  private activeTab: InspectorTab
  private narrowPane: NarrowPane
  private focusMode: FocusMode
  private lastEscPressMs: number | null = null
  private streamVerbose = false

  private seenCounts = {
    channel: 0,
    findings: 0,
    deadEnds: 0,
    stream: 0,
  }

  private readonly topStrip: TopZoneStripComponent
  private readonly urgencyBand: UrgencyBandComponent
  private readonly divider: VerticalDividerComponent
  private readonly treePane: LineageTreePane
  private readonly splitInspector: InspectorPane
  private readonly narrowInspector: InspectorPane
  private readonly narrowTreeTabBar: InspectorTabBarComponent
  private readonly composerDock: ComposerDockComponent
  private readonly pruneConfirmBar: PruneConfirmBarComponent
  private readonly returnConfirmBar: ReturnToLauncherConfirmBarComponent
  private readonly bottomRail: BottomActionRailComponent
  private readonly navTarget: NavigationFocusTarget
  private readonly layoutRoot: VStack
  private readonly themeController: TerminalThemeController
  private readonly cadenceScheduler: ExposureCadenceScheduler
  private readonly nowMs: () => number

  private settingsOverlayHandle: OverlayHandle | undefined
  private settingsOverlayComponent: SettingsOverlayComponent | undefined
  private diffOverlayHandle: OverlayHandle | undefined
  private diffOverlayComponent: DiffPeekOverlayComponent | undefined
  private diffPeekRequestSeq = 0
  private selectionMovedOnResult = false
  private overrideViewportWidth: number | undefined
  private overrideViewportHeight: number | undefined
  private removeInputListener: (() => void) | undefined
  private started = false
  private stopped = false
  private summaryPrinted = false
  private lastBellQuestionId: string | null = null

  constructor(options: ExposureRecordTuiOptions) {
    this.state = options.state
    this.actions = options.actions ?? {}
    this.terminal = options.terminal ?? new ProcessTerminal()
    const initialAppearance = resolveInitialAppearanceForAutoMode(
      options.themeOptions,
      options.initialDetectedAppearance,
    )
    this.theme = createExposureTheme({
      ...options.themeOptions,
      appearance: initialAppearance,
    })
    this.writeOutput = options.writeOutput ?? ((text: string) => this.terminal.write(text))
    this.deferShutdownSummary = options.deferShutdownSummary ?? false
    this.nowMs = options.nowMs ?? (() => Date.now())

    const initialNav = computeInitialExposureNavigation({
      state: options.state,
      ...(options.initialTab !== undefined ? { initialTab: options.initialTab } : {}),
      ...(options.initialNarrowPane !== undefined
        ? { initialNarrowPane: options.initialNarrowPane }
        : {}),
    })
    const { resultAvailable } = initialNav
    this.activeTab = initialNav.activeTab
    this.narrowPane = initialNav.narrowPane
    this.focusMode = initialNav.focusMode
    this.selectedAgentId = initialNav.selectedAgentId
    this.seenCounts = initialNav.seenCounts

    this.tui = createExposureAltScreen(this.terminal, this.theme, options.logDirectory)

    const selectedAgent = this.getSelectedAgent()
    const unread = this.getUnreadCounts()

    this.topStrip = new TopZoneStripComponent(this.state, this.theme)
    this.urgencyBand = new UrgencyBandComponent(this.state, this.theme, (action, agentId) => {
      this.handleUrgencyAction(action, agentId)
    })
    const getWorkspaceRows = (): number => {
      const totalRows = this.overrideViewportHeight ?? this.terminal.rows
      const composerRows = this.composerDock ? this.composerDock.getLastRenderedHeight() : 0
      const chromeRows = 2 + (this.urgencyBand.isActive() ? 1 : 0) + composerRows
      return Math.max(5, totalRows - chromeRows)
    }
    const getBodyRows = (): number => Math.max(1, getWorkspaceRows() - 2)
    const getTreeMinRows = (): number => {
      const cols = this.overrideViewportWidth ?? this.terminal.columns
      return Math.max(1, getWorkspaceRows() - (cols < MEDIUM_BREAKPOINT ? 4 : 2))
    }
    this.divider = new VerticalDividerComponent(this.theme, getWorkspaceRows)

    this.treePane = new LineageTreePane(this.state, this.selectedAgentId, this.theme, {
      onSelectAgent: (agentId) => {
        if (!this.dismissModalOrConfirm()) {
          this.selectAgent(agentId)
        }
      },
      getMinRows: getTreeMinRows,
    })

    const inspectorCallbacks = {
      onSelectPane: (pane: NarrowPane) => {
        if (!this.dismissModalOrConfirm()) {
          this.selectPane(pane)
        }
      },
      onToggleStreamVerbose: () => {
        if (!this.dismissModalOrConfirm()) {
          this.toggleStreamVerbose()
        }
      },
      onResultAction: (action: ResultFooterAction) => {
        this.handleResultFooterAction(action)
      },
      onSelectQuestionOption: (_questionId: string, _optionIndex: number, label: string) => {
        if (!this.dismissModalOrConfirm() && this.state.readOnly !== true) {
          this.handleComposerSubmit({
            targetAgentId: LEAD_AGENT_ID,
            message: label,
            rawInput: label,
          })
        }
      },
      getMinBodyRows: getBodyRows,
      nowMs: this.nowMs,
    }
    this.splitInspector = new InspectorPane(
      this.state,
      selectedAgent,
      this.activeTab,
      unread,
      this.theme,
      inspectorCallbacks,
      'wide',
    )
    this.narrowInspector = new InspectorPane(
      this.state,
      selectedAgent,
      this.activeTab,
      unread,
      this.theme,
      inspectorCallbacks,
      'narrow',
    )

    this.narrowTreeTabBar = new InspectorTabBarComponent(
      'tree',
      unread,
      this.theme,
      'narrow',
      resultAvailable,
    )
    const clickableNarrowTreeTabBar = createClickableTabBar(this.narrowTreeTabBar, (pane) => {
      if (!this.dismissModalOrConfirm()) {
        this.selectPane(pane)
      }
    })

    this.composerDock = new ComposerDockComponent(this.tui, this.state, this.theme, {
      onSubmit: (payload) => this.handleComposerSubmit(payload),
      onEscape: () => this.handleEscapeKey('composer'),
      onNonEscapeInput: () => {
        this.lastEscPressMs = null
      },
      onToggleFocus: () => {
        if (this.focusMode === 'composer') {
          this.focusNav()
        } else {
          this.focusComposer()
        }
      },
      onFocusRequested: () => {
        this.dismissModalOrConfirm()
        this.focusComposer()
      },
      onInterruptLead: () => {
        this.focusComposer()
        this.lastEscPressMs = this.nowMs()
        invokeCallback(this.actions.onInterruptLead?.())
        this.tui.requestRender()
      },
      onStopAllActive: () => {
        this.focusComposer()
        invokeCallback(this.actions.onStopAllActive?.())
        this.tui.requestRender()
      },
      onTargetChanged: () => {
        this.lastEscPressMs = null
        this.tui.requestRender()
      },
      onHeightChanged: () => {
        this.invalidateViewportBodies()
        if (this.started) {
          this.tui.requestRender()
        }
      },
      onResetTextSelection: () => this.tui.resetTextSelection(),
      nowMs: this.nowMs,
    })

    this.pruneConfirmBar = new PruneConfirmBarComponent(this.theme, {
      onConfirm: (agentId: string, descendantCount: number) => {
        this.restoreActiveFocus()
        invokeCallback(this.actions.onPrune?.(agentId, descendantCount))
        this.tui.requestRender()
      },
      onCancel: () => {
        this.restoreActiveFocus()
        this.tui.requestRender()
      },
    })

    this.returnConfirmBar = new ReturnToLauncherConfirmBarComponent(this.theme, {
      onConfirm: () => {
        this.restoreActiveFocus()
        this.requestReturnToLauncher()
      },
      onCancel: () => {
        this.restoreActiveFocus()
        this.tui.requestRender()
      },
    })

    this.bottomRail = new BottomActionRailComponent(
      this.state,
      selectedAgent,
      this.theme,
      (a) => this.handleBottomRailAction(a),
      this.focusMode,
    )
    this.navTarget = new NavigationFocusTarget((data) => this.handleNavigationInput(data))

    this.layoutRoot = buildExposureLayoutRoot({
      topStrip: this.topStrip,
      urgencyBand: this.urgencyBand,
      divider: this.divider,
      treePane: this.treePane,
      splitInspector: this.splitInspector,
      narrowInspector: this.narrowInspector,
      clickableNarrowTreeTabBar,
      composerDock: this.composerDock,
      pruneConfirmBar: this.pruneConfirmBar,
      returnConfirmBar: this.returnConfirmBar,
      bottomRail: this.bottomRail,
      getNarrowPane: () => this.narrowPane,
      onOutsideLeftClick: () => this.dismissModalOrConfirm(),
    })

    this.tui.addChild(this.navTarget)
    this.tui.setLayoutRoot(this.layoutRoot)
    this.tui.setFocus(this.focusMode === 'composer' ? this.composerDock : this.navTarget)

    this.themeController = new TerminalThemeController({
      tui: this.tui,
      theme: this.theme,
      ...(options.themeOptions !== undefined ? { themeOptions: options.themeOptions } : {}),
      ...(options.initialDetectedAppearance !== undefined
        ? { initialDetectedAppearance: options.initialDetectedAppearance }
        : {}),
      onAppearanceChange: () => {
        this.handleThemeAppearanceChanged()
      },
    })

    const reducedMotion =
      options.reducedMotion ?? isReducedMotionRequested(options.themeOptions?.env)
    this.cadenceScheduler = new ExposureCadenceScheduler({
      intervalMs: options.cadenceIntervalMs ?? EXPOSURE_CADENCE_INTERVAL_MS,
      reducedMotion,
      shouldRun: () => this.started && !this.stopped && hasRunningWorkers(this.state),
      onTick: (frame) => {
        const treeChanged = this.treePane.setCadenceFrame(frame)
        const composerChanged =
          this.composerDock.setCadenceFrame(frame) || this.composerDock.refreshLiveClock()
        const splitChanged = this.splitInspector.refreshLiveActivity()
        const narrowChanged = this.narrowInspector.refreshLiveActivity()
        if (this.started && (treeChanged || composerChanged || splitChanged || narrowChanged)) {
          this.tui.requestRender()
        }
      },
      onStop: () => {
        const treeChanged = this.treePane.setCadenceFrame(undefined)
        const composerChanged = this.composerDock.setCadenceFrame(undefined)
        if (this.started && (treeChanged || composerChanged)) {
          this.tui.requestRender()
        }
      },
    })
  }

  getState(): ExposureState {
    return this.state
  }

  getThemePreference(): ExposureThemeMode {
    return this.themeController.getPreference()
  }

  getThemeAppearance(): ExposureAppearance {
    return this.themeController.getAppearance()
  }

  getDetectedThemeAppearance(): ExposureAppearance | undefined {
    return this.themeController.getDetectedAppearance()
  }

  setThemePreference(mode: ExposureThemeMode): ExposureAppearance {
    return this.themeController.setPreference(mode)
  }

  private handleThemeAppearanceChanged(): void {
    this.tui.invalidate()
    if (this.started) {
      this.tui.requestRender()
    }
  }

  getSelectedAgentId(): string | undefined {
    return this.selectedAgentId
  }

  getSelectedAgent(): AgentNodeView | undefined {
    if (!this.selectedAgentId) {
      return undefined
    }
    return this.state.agents.find((agent) => agent.id === this.selectedAgentId)
  }

  getActiveTab(): InspectorTab {
    return this.activeTab
  }

  getNarrowPane(): NarrowPane {
    return this.narrowPane
  }

  isStreamVerbose(): boolean {
    return this.streamVerbose
  }

  isCadenceTimerActive(): boolean {
    return this.cadenceScheduler.isActive()
  }

  getCadenceFrame(): number | undefined {
    return this.cadenceScheduler.getFrame()
  }

  isReducedMotion(): boolean {
    return this.cadenceScheduler.isReducedMotion()
  }

  toggleStreamVerbose(): boolean {
    this.tui.resetTextSelection()
    this.streamVerbose = !this.streamVerbose
    this.splitInspector.setStreamVerbose(this.streamVerbose)
    this.narrowInspector.setStreamVerbose(this.streamVerbose)
    if (this.started) {
      this.tui.requestRender()
    }
    return this.streamVerbose
  }

  getUnreadCounts(): InspectorUnreadCounts {
    if (this.state.readOnly === true) {
      return { channel: 0, findings: 0, deadEnds: 0, stream: 0 }
    }
    return {
      channel: Math.max(0, this.state.channelMessages.length - this.seenCounts.channel),
      findings: Math.max(0, this.state.findings.length - this.seenCounts.findings),
      deadEnds: Math.max(0, this.state.deadEnds.length - this.seenCounts.deadEnds),
      stream: Math.max(0, this.state.streamEntries.length - this.seenCounts.stream),
    }
  }

  getFocusMode(): FocusMode {
    return this.focusMode
  }

  getComposerDock(): ComposerDockComponent {
    return this.composerDock
  }

  getComposerTarget(): string {
    return this.composerDock.getRecipientTarget()
  }

  setComposerTarget(agentId: string): void {
    this.composerDock.setRecipientTarget(agentId)
    if (this.started) {
      this.tui.requestRender()
    }
  }

  getComposerText(): string {
    return this.composerDock.getText()
  }

  setComposerText(text: string): void {
    this.lastEscPressMs = null
    this.composerDock.setText(text)
    if (this.started) {
      this.tui.requestRender()
    }
  }

  focusComposer(): void {
    if (!this.composerDock.isVisible()) {
      return
    }
    this.lastEscPressMs = null
    this.closeTransientPrompts()
    this.focusMode = 'composer'
    this.tui.setFocus(this.composerDock)
    this.bottomRail.setState(this.state, this.getSelectedAgent(), this.focusMode)
    if (this.started) {
      this.tui.requestRender()
    }
  }

  focusNav(): void {
    this.lastEscPressMs = null
    this.focusMode = 'nav'
    this.tui.setFocus(this.navTarget)
    this.bottomRail.setState(this.state, this.getSelectedAgent(), this.focusMode)
    if (this.started) {
      this.tui.requestRender()
    }
  }

  isSteerOpen(): boolean {
    return this.composerDock.isVisible() && this.focusMode === 'composer'
  }

  isFollowUpOpen(): boolean {
    return (
      this.composerDock.isVisible() &&
      this.focusMode === 'composer' &&
      isTerminalRunStatus(this.state.status)
    )
  }

  isPruneConfirmOpen(): boolean {
    return this.pruneConfirmBar.isOpen()
  }

  isReturnConfirmOpen(): boolean {
    return this.returnConfirmBar.isOpen()
  }

  isSettingsOverlayOpen(): boolean {
    return this.settingsOverlayHandle !== undefined && this.tui.hasOverlay()
  }

  isDiffOverlayOpen(): boolean {
    return this.diffOverlayHandle !== undefined && this.tui.hasOverlay()
  }

  getDiffOverlayComponent(): DiffPeekOverlayComponent | undefined {
    return this.diffOverlayComponent
  }

  getActiveInspectorScrollView() {
    return this.terminal.columns < MEDIUM_BREAKPOINT
      ? this.narrowInspector.getActiveScrollView()
      : this.splitInspector.getActiveScrollView()
  }

  scrollInspectorToStart(): void {
    this.splitInspector.getActiveScrollView().scrollToStart()
    this.narrowInspector.getActiveScrollView().scrollToStart()
    if (this.started) {
      this.tui.requestRender()
    }
  }

  start(): void {
    if (this.started) {
      return
    }
    this.started = true
    this.stopped = false
    this.summaryPrinted = false
    this.removeInputListener = this.tui.addInputListener((data) =>
      routeExposureGlobalKey(data, {
        state: this.state,
        isModalBlocking:
          this.isSettingsOverlayOpen() ||
          this.isDiffOverlayOpen() ||
          this.pruneConfirmBar.isOpen() ||
          this.returnConfirmBar.isOpen(),
        onSigint: () => this.shutdown('sigint'),
        onSelectPane: (pane) => this.selectPane(pane),
      }),
    )
    this.terminal.setTitle(`sprawl · ${this.state.runId}`)
    this.tui.start()
    this.themeController.start()
    this.reconcileCadence()
    this.restoreActiveFocus()
    this.tui.renderNow()
  }

  stop(printSummary = true): string {
    const summary = formatCompletionBanner(this.state)
    if (!this.stopped) {
      this.stopped = true
      this.cadenceScheduler.stop()
      this.themeController.stop()
      this.closeSettingsOverlay()
      this.closeDiffPeek()
      this.pruneConfirmBar.close()
      this.returnConfirmBar.close()
      this.removeInputListener?.()
      this.removeInputListener = undefined
      if (this.started) {
        this.tui.stop({ preserveScreen: true })
        this.started = false
      }
    }
    if (printSummary && !this.summaryPrinted) {
      this.summaryPrinted = true
      this.writeOutput(`${summary}\n`)
    }
    return summary
  }

  private shutdown(reason: 'user_quit' | 'sigint'): void {
    this.stop(!this.deferShutdownSummary)
    invokeCallback(this.actions.onPauseOrQuit?.(reason))
  }

  private requestReturnToLauncher(): void {
    this.stop(false)
    invokeCallback(this.actions.onReturnToLauncher?.())
  }

  updateState(nextState: ExposureState): void {
    const nextPendingQuestionId = nextState.pendingQuestion?.id ?? null
    if (
      this.started &&
      !this.stopped &&
      nextState.readOnly !== true &&
      nextPendingQuestionId !== null &&
      nextPendingQuestionId !== this.lastBellQuestionId
    ) {
      this.terminal.write('\x07')
    }
    this.lastBellQuestionId = nextPendingQuestionId
    this.state = nextState

    if (
      !this.selectedAgentId ||
      !nextState.agents.some((agent) => agent.id === this.selectedAgentId)
    ) {
      this.selectedAgentId = resolveInitialAgentSelection(nextState)
    }

    if (!hasResultTab(nextState)) {
      if (this.activeTab === 'result') {
        this.activeTab = 'channel'
      }
      if (this.narrowPane === 'result') {
        this.narrowPane = 'channel'
      }
    }

    const isNarrowTreeVisible =
      this.terminal.columns < MEDIUM_BREAKPOINT && this.narrowPane === 'tree'
    if (!isNarrowTreeVisible) {
      this.markTabSeen(this.activeTab)
    }

    if (nextState.readOnly === true && this.focusMode === 'composer') {
      this.focusMode = 'nav'
      this.tui.setFocus(this.navTarget)
    }
    const pendingPrune = this.pruneConfirmBar.getPending()
    if (pendingPrune !== undefined) {
      const pruneTarget = nextState.agents.find((agent) => agent.id === pendingPrune.agentId)
      if (!canPruneAgent(nextState, pruneTarget)) {
        this.pruneConfirmBar.close()
        this.restoreActiveFocus()
      }
    }
    if (
      this.returnConfirmBar.isOpen() &&
      (!canReturnToLauncher(nextState) || isTerminalRunStatus(nextState.status))
    ) {
      this.returnConfirmBar.close()
      this.restoreActiveFocus()
    }
    if (this.settingsOverlayComponent) {
      if (nextState.readOnly === true) {
        this.closeSettingsOverlay()
      } else {
        this.settingsOverlayComponent.setState(nextState)
      }
    }

    this.reconcileCadence()
    this.syncComponents()
    if (this.started) {
      this.tui.requestRender()
    }
  }

  selectAgent(agentId: string): void {
    if (!this.state.agents.some((agent) => agent.id === agentId)) {
      return
    }
    this.lastEscPressMs = null
    this.tui.resetTextSelection()
    if (this.isResultPaneActive()) {
      this.selectionMovedOnResult = true
    }
    this.selectedAgentId = agentId
    this.treePane.scrollToAgent(agentId)
    this.syncComponents()
    if (this.started) {
      this.tui.requestRender()
    }
  }

  selectPane(pane: NarrowPane): void {
    if (pane === 'result' && !hasResultTab(this.state)) {
      return
    }
    this.lastEscPressMs = null
    this.tui.resetTextSelection()
    if (pane === 'tree') {
      this.narrowPane = 'tree'
    } else {
      this.activeTab = pane
      this.narrowPane = pane
      if (pane === 'result') {
        this.selectionMovedOnResult = false
      }
      this.markTabSeen(pane)
    }
    this.syncComponents()
    if (this.started) {
      this.tui.requestRender()
    }
  }

  private isResultPaneActive(): boolean {
    return this.terminal.columns < MEDIUM_BREAKPOINT
      ? this.narrowPane === 'result'
      : this.activeTab === 'result'
  }

  private closeTransientPrompts(keep?: 'prune' | 'return' | 'settings' | 'diff'): void {
    if (keep !== 'settings') {
      this.closeSettingsOverlay()
    }
    if (keep !== 'diff') {
      this.closeDiffPeek()
    }
    if (keep !== 'prune') {
      this.pruneConfirmBar.close()
    }
    if (keep !== 'return') {
      this.returnConfirmBar.close()
    }
  }

  openSteer(scope: 'global' | 'agent' = 'global'): void {
    if (!this.composerDock.isVisible()) {
      return
    }
    if (scope === 'agent' && this.selectedAgentId) {
      this.composerDock.setRecipientTarget(this.selectedAgentId)
    } else {
      this.composerDock.setRecipientTarget(LEAD_AGENT_ID)
    }
    this.focusComposer()
  }

  openFollowUp(): void {
    if (!this.composerDock.isVisible()) {
      return
    }
    this.composerDock.setRecipientTarget(LEAD_AGENT_ID)
    this.focusComposer()
  }

  openPruneConfirm(): void {
    const selected = this.getSelectedAgent()
    if (!selected || !canPruneAgent(this.state, selected)) {
      return
    }
    const row = this.treePane.list.getRows().find((item) => item.agent.id === selected.id)
    const descendants = row?.descendantCount ?? 0
    this.closeTransientPrompts('prune')
    this.pruneConfirmBar.openFor(selected.id, descendants)
    this.tui.setFocus(this.pruneConfirmBar)
    if (this.started) {
      this.tui.requestRender()
    }
  }

  openReturnToLauncherConfirm(): void {
    if (!canReturnToLauncher(this.state) || isTerminalRunStatus(this.state.status)) {
      return
    }
    this.closeTransientPrompts('return')
    this.returnConfirmBar.openConfirm()
    this.tui.setFocus(this.returnConfirmBar)
    if (this.started) {
      this.tui.requestRender()
    }
  }

  openSettingsOverlay(): void {
    if (this.state.readOnly === true) {
      return
    }
    if (this.settingsOverlayHandle) {
      this.settingsOverlayHandle.focus()
      return
    }
    this.closeTransientPrompts('settings')

    this.settingsOverlayComponent = createExposureSettingsOverlay({
      state: this.state,
      theme: this.theme,
      initialTheme: this.getThemePreference(),
      actions: this.actions,
      onThemeChange: (mode) => this.setThemePreference(mode),
      onGuardrailsChanged: () => this.tui.requestRender(),
      onResetTextSelection: () => this.tui.resetTextSelection(),
      onClose: () => {
        this.closeSettingsOverlay()
        this.tui.requestRender()
      },
      getMaxHeight: () => Math.max(1, Math.floor((this.terminal.rows * 80) / 100)),
    })

    this.settingsOverlayHandle = this.tui.showOverlay(this.settingsOverlayComponent, {
      width: '74%',
      minWidth: 50,
      maxHeight: '80%',
      anchor: 'center',
    })
    if (this.started) {
      this.tui.requestRender()
    }
  }

  closeSettingsOverlay(): void {
    if (!this.settingsOverlayHandle) {
      return
    }
    this.settingsOverlayHandle.hide()
    this.settingsOverlayHandle = undefined
    this.settingsOverlayComponent = undefined
    this.restoreActiveFocus()
  }

  openDiffPeek(options?: {
    readonly agentId?: string
    readonly preferDeliverable?: boolean
  }): void {
    const request = resolveDiffPeekRequest({
      state: this.state,
      selectedAgentId: this.selectedAgentId,
      isResultActive: this.isResultPaneActive(),
      selectionMovedOnResult: this.selectionMovedOnResult,
      ...(options?.preferDeliverable !== undefined
        ? { preferDeliverable: options.preferDeliverable }
        : {}),
      ...(options?.agentId !== undefined ? { explicitAgentId: options.agentId } : {}),
    })
    if (request === undefined) {
      return
    }

    this.closeTransientPrompts()
    const requestSeq = ++this.diffPeekRequestSeq
    const { component, handle } = launchDiffPeekOverlay({
      tui: this.tui,
      state: this.state,
      theme: this.theme,
      actions: this.actions,
      request,
      isStarted: () => this.started,
      getMaxHeight: () => Math.max(8, Math.floor((this.terminal.rows * 86) / 100)),
      isCurrentRequest: (target) =>
        requestSeq === this.diffPeekRequestSeq && this.diffOverlayComponent === target,
      onClose: () => {
        this.closeDiffPeek()
        this.tui.requestRender()
      },
    })
    this.diffOverlayComponent = component
    this.diffOverlayHandle = handle
    if (this.started) {
      this.tui.requestRender()
    }
  }

  closeDiffPeek(): void {
    this.diffPeekRequestSeq += 1
    if (!this.diffOverlayHandle) {
      return
    }
    this.diffOverlayHandle.hide()
    this.diffOverlayHandle = undefined
    this.diffOverlayComponent = undefined
    this.restoreActiveFocus()
  }

  render(width: number): readonly string[] {
    return this.layoutRoot.render(Math.max(1, Math.floor(width)))
  }

  private invalidateViewportBodies(): void {
    this.divider.invalidate()
    this.treePane.list.invalidate()
    this.splitInspector.invalidateBodies()
    this.narrowInspector.invalidateBodies()
  }

  renderFrame(width: number, height = 30): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const safeHeight = Math.max(1, Math.floor(height))
    if (this.started && this.terminal.columns === safeWidth && this.terminal.rows === safeHeight) {
      this.tui.renderNow()
      return this.tui.getScreenLines()
    }
    this.overrideViewportWidth = safeWidth
    this.overrideViewportHeight = safeHeight
    this.invalidateViewportBodies()
    try {
      return renderLayoutFrameSnapshot(this.layoutRoot, safeWidth, safeHeight)
    } finally {
      this.overrideViewportWidth = undefined
      this.overrideViewportHeight = undefined
      this.invalidateViewportBodies()
    }
  }

  private dismissModalOrConfirm(): boolean {
    if (this.isDiffOverlayOpen()) {
      this.closeDiffPeek()
    } else if (this.isSettingsOverlayOpen()) {
      this.closeSettingsOverlay()
    } else if (this.pruneConfirmBar.isOpen()) {
      this.pruneConfirmBar.close()
      this.restoreActiveFocus()
    } else if (this.returnConfirmBar.isOpen()) {
      this.returnConfirmBar.close()
      this.restoreActiveFocus()
    } else {
      return false
    }
    this.tui.resetTextSelection()
    this.tui.requestRender()
    return true
  }

  private expandAgent(agent: AgentNodeView | undefined): void {
    if (agent && canExpandAgent(this.state, agent)) {
      invokeCallback(this.actions.onExpand?.(agent.id))
    }
  }

  private triggerReturnOrConfirm(): void {
    if (!canReturnToLauncher(this.state)) {
      return
    }
    const hasActiveWork =
      isLeadAgentBusy(this.state) || listActiveChildAgents(this.state).length > 0
    if (isTerminalRunStatus(this.state.status) || (hasResultTab(this.state) && !hasActiveWork)) {
      this.requestReturnToLauncher()
    } else {
      this.openReturnToLauncherConfirm()
    }
  }

  private handleUrgencyAction(action: UrgencyBandAction, agentId: string): void {
    if (this.dismissModalOrConfirm()) {
      return
    }
    if (agentId.length > 0) {
      this.selectAgent(agentId)
    }
    if (action === 'steer') {
      this.openSteer(agentId.length > 0 ? 'agent' : 'global')
    } else if (action === 'expand') {
      this.expandAgent(
        this.state.agents.find((agent) => agent.id === agentId) ?? this.getSelectedAgent(),
      )
    }
  }

  private handleBottomRailAction(action: BottomRailAction): void {
    if (this.dismissModalOrConfirm()) {
      return
    }
    this.tui.resetTextSelection()
    routeExposureBottomRailAction(action, {
      onCycleTab: () => this.cycleActivePane(1),
      onToggleFocus: () => (this.focusMode === 'composer' ? this.focusNav() : this.focusComposer()),
      onFocusComposer: () => this.focusComposer(),
      onSteer: () => this.openSteer('global'),
      onDiff: () => this.openDiffPeek(),
      onPrune: () => this.openPruneConfirm(),
      onExpand: () => this.expandAgent(this.getSelectedAgent()),
      onConfig: () => this.openSettingsOverlay(),
      onLauncher: () => this.triggerReturnOrConfirm(),
      onFollowUp: () => this.openFollowUp(),
      onQuit: () => this.shutdown('user_quit'),
    })
  }

  private handleResultFooterAction(action: ResultFooterAction): void {
    if (this.dismissModalOrConfirm()) {
      return
    }
    if (action === 'follow-up') {
      this.openFollowUp()
    } else if (action === 'diff') {
      this.openDiffPeek({ preferDeliverable: true })
    } else if (action === 'launcher') {
      this.triggerReturnOrConfirm()
    } else if (action === 'browse') {
      this.selectPane(this.terminal.columns < MEDIUM_BREAKPOINT ? 'tree' : 'channel')
    } else {
      this.shutdown('user_quit')
    }
  }

  private restoreActiveFocus(): void {
    if (this.focusMode === 'composer' && this.composerDock.isVisible()) {
      this.tui.setFocus(this.composerDock)
    } else {
      this.focusMode = 'nav'
      this.tui.setFocus(this.navTarget)
    }
  }

  private handleComposerSubmit(payload: ComposerSubmitPayload): void {
    this.lastEscPressMs = null
    if (this.actions.onSendMessage) {
      invokeCallback(this.actions.onSendMessage(payload))
    } else if (isTerminalRunStatus(this.state.status) && this.actions.onFollowUp) {
      invokeCallback(this.actions.onFollowUp(payload.rawInput))
    } else if (this.actions.onSteer) {
      const target: SteerTarget =
        payload.targetAgentId === null
          ? { scope: 'global' }
          : { scope: 'agent', agentId: payload.targetAgentId }
      invokeCallback(this.actions.onSteer(target, payload.message))
    }
    this.tui.requestRender()
  }

  private handleEscapeKey(source: 'composer' | 'nav'): void {
    if (this.state.readOnly === true) {
      this.shutdown('user_quit')
      return
    }
    const now = this.nowMs()
    const hasActiveChildren = listActiveChildAgents(this.state).length > 0
    const isDoubleTap =
      this.lastEscPressMs !== null && now - this.lastEscPressMs <= ESC_DOUBLE_TAP_WINDOW_MS

    if (isDoubleTap && hasActiveChildren) {
      this.focusComposer()
      invokeCallback(this.actions.onStopAllActive?.())
      this.tui.requestRender()
      return
    }

    if (isLeadAgentBusy(this.state)) {
      this.focusComposer()
      this.lastEscPressMs = now
      invokeCallback(this.actions.onInterruptLead?.())
      this.tui.requestRender()
      return
    }

    if (source === 'composer') {
      this.focusNav()
    }
    this.lastEscPressMs = hasActiveChildren ? now : null
  }

  private markTabSeen(tab: InspectorTab): void {
    if (tab === 'channel') this.seenCounts.channel = this.state.channelMessages.length
    else if (tab === 'findings') this.seenCounts.findings = this.state.findings.length
    else if (tab === 'dead-ends') this.seenCounts.deadEnds = this.state.deadEnds.length
    else if (tab === 'stream') this.seenCounts.stream = this.state.streamEntries.length
  }

  private reconcileCadence(): void {
    this.cadenceScheduler.reconcile()
    this.treePane.setCadenceFrame(this.cadenceScheduler.getFrame())
    this.composerDock.setCadenceFrame(this.cadenceScheduler.getFrame())
  }

  private syncComponents(): void {
    const selectedAgent = this.getSelectedAgent()
    const unread = this.getUnreadCounts()
    const showResultTab = hasResultTab(this.state)
    this.topStrip.setState(this.state)
    this.urgencyBand.setState(this.state)
    this.divider.invalidate()
    this.treePane.setState(this.state, this.selectedAgentId)
    this.treePane.setCadenceFrame(this.cadenceScheduler.getFrame())
    this.composerDock.setState(this.state)
    this.composerDock.setCadenceFrame(this.cadenceScheduler.getFrame())
    this.splitInspector.setStreamVerbose(this.streamVerbose)
    this.narrowInspector.setStreamVerbose(this.streamVerbose)
    this.splitInspector.update(this.state, selectedAgent, this.activeTab, unread)
    this.narrowInspector.update(this.state, selectedAgent, this.activeTab, unread)
    this.narrowTreeTabBar.update(this.narrowPane, unread, showResultTab)
    this.bottomRail.setState(this.state, selectedAgent, this.focusMode)
  }

  private moveSelection(delta: number): void {
    const rows = this.treePane.list.getRows()
    if (rows.length === 0) {
      return
    }
    const currentIndex = rows.findIndex((row) => row.agent.id === this.selectedAgentId)
    const start = currentIndex === -1 ? 0 : currentIndex
    const nextIndex = Math.max(0, Math.min(rows.length - 1, start + delta))
    const nextRow = rows[nextIndex]
    if (nextRow) {
      this.selectAgent(nextRow.agent.id)
    }
  }

  private cycleActivePane(direction: 1 | -1): void {
    const isNarrow = this.terminal.columns < MEDIUM_BREAKPOINT
    const base = isNarrow ? BASE_NARROW_PANE_ORDER : BASE_INSPECTOR_TAB_ORDER
    const order: readonly NarrowPane[] = hasResultTab(this.state) ? [...base, 'result'] : base
    const current = Math.max(0, order.indexOf(isNarrow ? this.narrowPane : this.activeTab))
    const next = order[(current + direction + order.length) % order.length]
    if (next) {
      this.selectPane(next)
    }
  }

  private handleNavigationInput(data: string): void {
    if (!isKeyRelease(data) && !matchesKey(data, Key.escape)) {
      this.lastEscPressMs = null
    }
    const isStreamVisible =
      this.terminal.columns < MEDIUM_BREAKPOINT
        ? this.narrowPane === 'stream'
        : this.activeTab === 'stream'
    routeExposureNavKey(data, {
      state: this.state,
      isComposerVisible: this.composerDock.isVisible(),
      isStreamVisible,
      onMoveSelection: (delta) => this.moveSelection(delta),
      onFocusComposer: () => this.focusComposer(),
      onCyclePane: (dir) => this.cycleActivePane(dir),
      onEscape: () => this.handleEscapeKey('nav'),
      onSelectPane: (pane) => this.selectPane(pane),
      onPrune: () => this.openPruneConfirm(),
      onExpand: () => this.expandAgent(this.getSelectedAgent()),
      onInspectDiff: () => this.openDiffPeek(),
      onConfig: () => this.openSettingsOverlay(),
      onToggleStreamVerbose: () => {
        this.toggleStreamVerbose()
      },
      onReturnToLauncher: () => this.triggerReturnOrConfirm(),
      onQuit: () => this.shutdown('user_quit'),
    })
  }
}
