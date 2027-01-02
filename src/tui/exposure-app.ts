import {
  isKeyRelease,
  Key,
  matchesKey,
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
import type { ExposureCadenceScheduler } from './exposure-cadence'
import type { DiffPeekOverlayComponent } from './diff-overlay'
import {
  buildExposureLayoutRoot,
  computeInitialExposureNavigation,
  createExposureAltScreen,
  createExposureCadenceScheduler,
  createExposureViewportCalculators,
  dispatchComposerSubmission,
  invokeAsyncAction as invokeCallback,
  NavigationFocusTarget,
  renderLayoutFrameSnapshot,
  resolveChallengeActionDecision,
  resolveCycledPane,
  resolveDeliveredResultKey,
  resolveEscapeAction,
  resolveFavorActionDecision,
  resolveNavigationUpdateForState,
  resolveNextAgentIdByDelta,
  resolvePendingQuestionBellTransition,
  resolveStoryBeatNavigation,
  routeExposureBottomRailAction,
  routeExposureGlobalKey,
  routeExposureNavKey,
  routeExposureResultFooterAction,
  syncExposureViewComponents,
} from './exposure-layout'
import { ExposureOverlayController } from './exposure-overlays'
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
  buildVisibleTreeRows,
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
  isChallengeBudgetExhausted,
  isTerminalRunStatus,
  MEDIUM_BREAKPOINT,
  type NarrowPane,
  resolveShowFinishedAgents,
  resolveVisibleSelectedAgentId,
  type StoryBeatTarget,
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
  private showFinishedOverride: boolean | undefined
  private railStatusNotice: string | undefined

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
  private readonly overlays: ExposureOverlayController
  private readonly cadenceScheduler: ExposureCadenceScheduler
  private readonly nowMs: () => number

  private selectionMovedOnResult = false
  private lastAutoSwitchedResultKey: string | undefined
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
    this.lastAutoSwitchedResultKey = resolveDeliveredResultKey(options.state)

    this.tui = createExposureAltScreen(this.terminal, this.theme, options.logDirectory)

    const selectedAgent = this.getSelectedAgent()
    const unread = this.getUnreadCounts()

    const getTotalRows = (): number => this.overrideViewportHeight ?? this.terminal.rows
    const reloadEnabled = this.focusMode === 'nav' && this.state.readOnly !== true
    this.topStrip = new TopZoneStripComponent(this.state, this.theme, getTotalRows, reloadEnabled)
    this.urgencyBand = new UrgencyBandComponent(this.state, this.theme, (action, agentId) =>
      this.handleUrgencyAction(action, agentId),
    )
    const { getWorkspaceRows, getBodyRows, getTreeMinRows } = createExposureViewportCalculators({
      getTotalRows,
      getTotalCols: () => this.overrideViewportWidth ?? this.terminal.columns,
      getComposerRows: () => (this.composerDock ? this.composerDock.getLastRenderedHeight() : 0),
      isUrgencyActive: () => this.urgencyBand.isActive(),
    })
    this.divider = new VerticalDividerComponent(this.theme, getWorkspaceRows)

    const guardDismiss = (fn: () => void): void => {
      if (!this.dismissModalOrConfirm()) fn()
    }
    this.treePane = new LineageTreePane(
      this.state,
      this.selectedAgentId,
      this.theme,
      {
        onSelectAgent: (agentId) => guardDismiss(() => this.selectAgent(agentId)),
        onToggleFinished: () => guardDismiss(() => this.toggleShowFinishedAgents()),
        getMinRows: getTreeMinRows,
      },
      this.isShowingFinishedAgents(),
    )

    const inspectorCallbacks = {
      onSelectPane: (pane: NarrowPane) => guardDismiss(() => this.selectPane(pane)),
      onToggleStreamVerbose: () => guardDismiss(() => this.toggleStreamVerbose()),
      onResultAction: (action: ResultFooterAction) => this.handleResultFooterAction(action),
      onSelectQuestionOption: (questionId: string, optionIndex: number, label: string) => {
        if (
          !this.dismissModalOrConfirm() &&
          this.state.readOnly !== true &&
          !isTerminalRunStatus(this.state.status)
        ) {
          this.handleComposerSubmit({
            targetAgentId: LEAD_AGENT_ID,
            message: label,
            rawInput: label,
            questionSelection: { questionId, optionIndex, label },
          })
        }
      },
      onStoryBeatClick: (target: StoryBeatTarget) => this.handleStoryBeatClick(target),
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
    const clickableNarrowTreeTabBar = createClickableTabBar(this.narrowTreeTabBar, (pane) =>
      guardDismiss(() => this.selectPane(pane)),
    )

    this.composerDock = new ComposerDockComponent(this.tui, this.state, this.theme, {
      onSubmit: (payload) => this.handleComposerSubmit(payload),
      onEscape: () => this.handleEscapeKey('composer'),
      onNonEscapeInput: () => {
        this.lastEscPressMs = null
      },
      onToggleFocus: () => this.toggleFocusMode(),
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
      onConfirm: (agentId: string, descendantCount: number, reason?: string) => {
        this.restoreActiveFocus()
        invokeCallback(this.actions.onPrune?.(agentId, descendantCount, reason))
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
      undefined,
      this.isStreamPaneVisible(),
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

    this.overlays = new ExposureOverlayController({
      tui: this.tui,
      terminal: this.terminal,
      theme: this.theme,
      actions: this.actions,
      getState: () => this.state,
      isStarted: () => this.started,
      getThemePreference: () => this.getThemePreference(),
      setThemePreference: (mode) => this.setThemePreference(mode),
      getSelectedAgentId: () => this.selectedAgentId,
      isResultPaneActive: () => this.isResultPaneActive(),
      isSelectionMovedOnResult: () => this.selectionMovedOnResult,
      closeOtherTransientPrompts: (keep) => this.closeTransientPrompts(keep),
      restoreActiveFocus: () => this.restoreActiveFocus(),
      onSettingsClosed: () => {
        if (this.railStatusNotice !== undefined) {
          this.railStatusNotice = undefined
          this.syncBottomRail()
        }
      },
      onOverlayVisibilityChange: () => this.syncTopStrip(),
    })

    this.cadenceScheduler = createExposureCadenceScheduler({
      getState: () => this.state,
      isActiveRun: () => this.started && !this.stopped,
      isStarted: () => this.started,
      treePane: this.treePane,
      composerDock: this.composerDock,
      splitInspector: this.splitInspector,
      narrowInspector: this.narrowInspector,
      requestRender: () => this.tui.requestRender(),
      ...(options.cadenceIntervalMs !== undefined ? { intervalMs: options.cadenceIntervalMs } : {}),
      ...(options.reducedMotion !== undefined ? { reducedMotion: options.reducedMotion } : {}),
      ...(options.themeOptions?.env !== undefined ? { env: options.themeOptions.env } : {}),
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

  private requestRenderIfStarted(): void {
    if (this.started) this.tui.requestRender()
  }

  private handleThemeAppearanceChanged(): void {
    this.tui.invalidate()
    this.requestRenderIfStarted()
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

  isShowingFinishedAgents(): boolean {
    return resolveShowFinishedAgents(this.state, this.showFinishedOverride)
  }

  toggleShowFinishedAgents(): boolean {
    if (this.treePane.getCollapsibleFinishedCount() === 0) return this.isShowingFinishedAgents()
    this.tui.resetTextSelection()
    this.showFinishedOverride = !this.isShowingFinishedAgents()
    const treeView = buildVisibleTreeRows(this.state.agents, {
      hideFinished: !this.showFinishedOverride,
    })
    this.selectedAgentId = resolveVisibleSelectedAgentId(this.state, this.selectedAgentId, treeView)
    this.syncComponents()
    this.requestRenderIfStarted()
    return this.showFinishedOverride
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
    this.requestRenderIfStarted()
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

  getRailStatusNotice(): string | undefined {
    return this.railStatusNotice
  }

  getComposerDock(): ComposerDockComponent {
    return this.composerDock
  }

  getComposerTarget(): string {
    return this.composerDock.getRecipientTarget()
  }

  setComposerTarget(agentId: string): void {
    this.composerDock.setRecipientTarget(agentId)
    this.requestRenderIfStarted()
  }

  getComposerText(): string {
    return this.composerDock.getText()
  }

  setComposerText(text: string): void {
    this.lastEscPressMs = null
    this.composerDock.setText(text)
    this.requestRenderIfStarted()
  }

  focusComposer(): void {
    if (!this.composerDock.isVisible()) return
    this.lastEscPressMs = null
    this.railStatusNotice = undefined
    this.closeTransientPrompts()
    this.focusMode = 'composer'
    this.tui.setFocus(this.composerDock)
    this.syncBottomRail()
    this.requestRenderIfStarted()
  }

  focusNav(): void {
    this.lastEscPressMs = null
    this.railStatusNotice = undefined
    this.focusMode = 'nav'
    this.tui.setFocus(this.navTarget)
    this.syncBottomRail()
    this.requestRenderIfStarted()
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
    return this.overlays.isSettingsOpen()
  }

  isDiffOverlayOpen(): boolean {
    return this.overlays.isDiffOpen()
  }

  getDiffOverlayComponent(): DiffPeekOverlayComponent | undefined {
    return this.overlays.getDiffComponent()
  }

  getActiveInspectorScrollView() {
    return this.terminal.columns < MEDIUM_BREAKPOINT
      ? this.narrowInspector.getActiveScrollView()
      : this.splitInspector.getActiveScrollView()
  }

  scrollInspectorToStart(): void {
    this.splitInspector.getActiveScrollView().scrollToStart()
    this.narrowInspector.getActiveScrollView().scrollToStart()
    this.requestRenderIfStarted()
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
        isModalBlocking: this.hasBlockingModal(),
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
    this.maybeRingPendingQuestionBell(this.state)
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

  private requestReloadUpdate(): void {
    if (!this.isReloadHotkeyEnabled() || this.state.updateNotice?.kind !== 'staged') {
      return
    }
    this.stop(false)
    invokeCallback(this.actions.onReloadUpdate?.())
  }

  private maybeRingPendingQuestionBell(state: ExposureState): void {
    const res = resolvePendingQuestionBellTransition({
      state,
      started: this.started,
      stopped: this.stopped,
      lastBellQuestionId: this.lastBellQuestionId,
    })
    this.lastBellQuestionId = res.nextBellQuestionId
    if (res.shouldRingBell) {
      this.terminal.write('\x07')
    }
  }

  updateState(nextState: ExposureState): void {
    this.maybeRingPendingQuestionBell(nextState)
    this.state = nextState

    const navUpdate = resolveNavigationUpdateForState({
      nextState,
      selectedAgentId: this.selectedAgentId,
      activeTab: this.activeTab,
      narrowPane: this.narrowPane,
      lastAutoSwitchedResultKey: this.lastAutoSwitchedResultKey,
      showFinished: this.isShowingFinishedAgents(),
    })
    this.selectedAgentId = navUpdate.selectedAgentId
    this.activeTab = navUpdate.activeTab
    this.narrowPane = navUpdate.narrowPane
    this.lastAutoSwitchedResultKey = navUpdate.lastAutoSwitchedResultKey
    if (navUpdate.autoSwitchedToResult) {
      this.selectionMovedOnResult = false
      this.splitInspector.resultScroll.scrollToStart()
      this.narrowInspector.resultScroll.scrollToStart()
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
    if (
      pendingPrune !== undefined &&
      !canPruneAgent(
        nextState,
        nextState.agents.find((agent) => agent.id === pendingPrune.agentId),
      )
    ) {
      this.pruneConfirmBar.close()
      this.restoreActiveFocus()
    }
    if (
      this.returnConfirmBar.isOpen() &&
      (!canReturnToLauncher(nextState) || isTerminalRunStatus(nextState.status))
    ) {
      this.returnConfirmBar.close()
      this.restoreActiveFocus()
    }
    this.overlays.syncState(nextState)

    this.reconcileCadence()
    if (
      this.railStatusNotice !== undefined &&
      !isChallengeBudgetExhausted(nextState, this.getSelectedAgent())
    ) {
      this.railStatusNotice = undefined
    }
    this.syncComponents()
    if (this.started) this.tui.requestRender()
  }

  selectAgent(agentId: string): void {
    if (!this.state.agents.some((agent) => agent.id === agentId)) return
    this.lastEscPressMs = null
    this.railStatusNotice = undefined
    this.tui.resetTextSelection()
    if (this.isResultPaneActive()) this.selectionMovedOnResult = true
    if (this.treePane.list.isAgentHidden(agentId)) this.showFinishedOverride = true
    this.selectedAgentId = agentId
    this.syncComponents()
    this.treePane.scrollToAgent(agentId)
    this.requestRenderIfStarted()
  }

  selectPane(pane: NarrowPane): void {
    if (pane === 'result' && !hasResultTab(this.state)) return
    this.lastEscPressMs = null
    this.railStatusNotice = undefined
    this.tui.resetTextSelection()
    if (pane === 'tree') {
      this.narrowPane = 'tree'
    } else {
      this.activeTab = pane
      this.narrowPane = pane
      if (pane === 'result') this.selectionMovedOnResult = false
      this.markTabSeen(pane)
    }
    this.syncComponents()
    this.requestRenderIfStarted()
  }

  private isResultPaneActive(): boolean {
    return this.terminal.columns < MEDIUM_BREAKPOINT
      ? this.narrowPane === 'result'
      : this.activeTab === 'result'
  }

  private closeTransientPrompts(keep?: 'prune' | 'return' | 'settings' | 'diff'): void {
    if (keep !== 'settings') this.closeSettingsOverlay()
    if (keep !== 'diff') this.closeDiffPeek()
    if (keep !== 'prune') this.pruneConfirmBar.close()
    if (keep !== 'return') this.returnConfirmBar.close()
  }

  openSteer(scope: 'global' | 'agent' = 'global'): void {
    if (!this.composerDock.isVisible()) return
    this.composerDock.setRecipientTarget(
      scope === 'agent' && this.selectedAgentId ? this.selectedAgentId : LEAD_AGENT_ID,
    )
    this.focusComposer()
  }

  openFollowUp(): void {
    if (!this.composerDock.isVisible()) return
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
    this.syncTopStrip()
    this.requestRenderIfStarted()
  }

  openReturnToLauncherConfirm(): void {
    if (!canReturnToLauncher(this.state) || isTerminalRunStatus(this.state.status)) {
      return
    }
    this.closeTransientPrompts('return')
    this.returnConfirmBar.openConfirm()
    this.tui.setFocus(this.returnConfirmBar)
    this.syncTopStrip()
    this.requestRenderIfStarted()
  }

  openSettingsOverlay(): void {
    this.overlays.openSettings()
  }

  closeSettingsOverlay(): void {
    this.overlays.closeSettings()
  }

  openDiffPeek(options?: {
    readonly agentId?: string
    readonly preferDeliverable?: boolean
  }): void {
    this.overlays.openDiffPeek(options)
  }

  closeDiffPeek(): void {
    this.overlays.closeDiffPeek()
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
    this.syncBottomRail()
    this.invalidateViewportBodies()
    try {
      return renderLayoutFrameSnapshot(this.layoutRoot, safeWidth, safeHeight)
    } finally {
      this.overrideViewportWidth = undefined
      this.overrideViewportHeight = undefined
      this.syncBottomRail()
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

  private challengeSelectedAgent(): void {
    const decision = resolveChallengeActionDecision(this.state, this.getSelectedAgent())
    if (decision.kind === 'challenge') {
      this.railStatusNotice = undefined
      this.syncBottomRail()
      invokeCallback(this.actions.onChallenge?.(decision.agentId))
      if (this.started) this.tui.requestRender()
    } else if (decision.kind === 'budget_exhausted') {
      this.railStatusNotice = decision.notice
      this.syncBottomRail()
      if (this.started) this.tui.requestRender()
    }
  }

  private favorSelectedAgent(): void {
    const decision = resolveFavorActionDecision(this.state, this.getSelectedAgent())
    if (decision.kind === 'favor') {
      this.railStatusNotice = undefined
      this.syncBottomRail()
      invokeCallback(this.actions.onFavor?.(decision.agentId))
      if (this.started) this.tui.requestRender()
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
    if (this.dismissModalOrConfirm()) return
    if (agentId.length > 0) this.selectAgent(agentId)
    if (action === 'steer') {
      this.openSteer(agentId.length > 0 ? 'agent' : 'global')
    } else if (action === 'expand') {
      this.expandAgent(this.state.agents.find((a) => a.id === agentId) ?? this.getSelectedAgent())
    }
  }

  private toggleFocusMode(): void {
    if (this.focusMode === 'composer') this.focusNav()
    else this.focusComposer()
  }

  private handleBottomRailAction(action: BottomRailAction): void {
    if (this.dismissModalOrConfirm()) {
      return
    }
    this.tui.resetTextSelection()
    routeExposureBottomRailAction(action, {
      onCycleTab: () => this.cycleActivePane(1),
      onToggleFocus: () => this.toggleFocusMode(),
      onFocusComposer: () => this.focusComposer(),
      onSteer: () => this.openSteer('global'),
      onDiff: () => this.openDiffPeek(),
      onPrune: () => this.openPruneConfirm(),
      onChallenge: () => this.challengeSelectedAgent(),
      onFavor: () => this.favorSelectedAgent(),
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
    routeExposureResultFooterAction(action, {
      onFollowUp: () => this.openFollowUp(),
      onDiff: () => this.openDiffPeek({ preferDeliverable: true }),
      onLauncher: () => this.triggerReturnOrConfirm(),
      onBrowse: () =>
        this.selectPane(this.terminal.columns < MEDIUM_BREAKPOINT ? 'tree' : 'channel'),
      onQuit: () => this.shutdown('user_quit'),
    })
  }

  private restoreActiveFocus(): void {
    if (this.focusMode === 'composer' && this.composerDock.isVisible()) {
      this.tui.setFocus(this.composerDock)
    } else {
      this.focusMode = 'nav'
      this.tui.setFocus(this.navTarget)
    }
    this.syncTopStrip()
  }

  private handleStoryBeatClick(target: StoryBeatTarget): void {
    if (this.dismissModalOrConfirm()) {
      return
    }
    const nav = resolveStoryBeatNavigation(this.state, target)
    if (nav.agentId !== undefined) {
      this.selectAgent(nav.agentId)
    }
    if (nav.tab !== undefined) {
      this.selectPane(nav.tab)
    }
  }

  private handleComposerSubmit(payload: ComposerSubmitPayload): void {
    this.lastEscPressMs = null
    dispatchComposerSubmission(this.state, this.actions, payload)
    this.tui.requestRender()
  }

  private handleEscapeKey(source: 'composer' | 'nav'): void {
    if (source === 'nav' && this.railStatusNotice !== undefined) {
      this.railStatusNotice = undefined
      this.syncBottomRail()
      if (this.started) this.tui.requestRender()
      return
    }
    const decision = resolveEscapeAction({
      readOnly: this.state.readOnly === true,
      source,
      nowMs: this.nowMs(),
      lastEscPressMs: this.lastEscPressMs,
      doubleTapWindowMs: ESC_DOUBLE_TAP_WINDOW_MS,
      leadBusy: isLeadAgentBusy(this.state),
      hasActiveChildren: listActiveChildAgents(this.state).length > 0,
    })
    if (decision.action === 'quit') {
      this.lastEscPressMs = decision.nextLastEscPressMs
      this.shutdown('user_quit')
    } else if (decision.action === 'stop_all' || decision.action === 'interrupt_lead') {
      this.focusComposer()
      this.lastEscPressMs = decision.nextLastEscPressMs
      invokeCallback(
        decision.action === 'stop_all'
          ? this.actions.onStopAllActive?.()
          : this.actions.onInterruptLead?.(),
      )
      this.tui.requestRender()
    } else if (decision.action === 'focus_nav') {
      this.focusNav()
      this.lastEscPressMs = decision.nextLastEscPressMs
    } else {
      this.lastEscPressMs = decision.nextLastEscPressMs
    }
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

  private isStreamPaneVisible(): boolean {
    const cols = this.overrideViewportWidth ?? this.terminal.columns
    return cols < MEDIUM_BREAKPOINT ? this.narrowPane === 'stream' : this.activeTab === 'stream'
  }

  private hasBlockingModal(): boolean {
    return (
      this.isSettingsOverlayOpen() ||
      this.isDiffOverlayOpen() ||
      this.pruneConfirmBar.isOpen() ||
      this.returnConfirmBar.isOpen()
    )
  }

  private isReloadHotkeyEnabled(): boolean {
    return this.focusMode === 'nav' && this.state.readOnly !== true && !this.hasBlockingModal()
  }

  private syncTopStrip(): void {
    this.topStrip.setState(this.state, this.isReloadHotkeyEnabled())
  }

  private syncBottomRail(): void {
    this.syncTopStrip()
    this.bottomRail.setState(
      this.state,
      this.getSelectedAgent(),
      this.focusMode,
      this.railStatusNotice,
      this.isStreamPaneVisible(),
    )
  }

  private syncComponents(): void {
    syncExposureViewComponents({
      state: this.state,
      selectedAgent: this.getSelectedAgent(),
      selectedAgentId: this.selectedAgentId,
      unread: this.getUnreadCounts(),
      activeTab: this.activeTab,
      narrowPane: this.narrowPane,
      focusMode: this.focusMode,
      reloadEnabled: this.isReloadHotkeyEnabled(),
      railStatusNotice: this.railStatusNotice,
      isStreamVisible: this.isStreamPaneVisible(),
      showFinished: this.isShowingFinishedAgents(),
      streamVerbose: this.streamVerbose,
      cadenceFrame: this.cadenceScheduler.getFrame(),
      topStrip: this.topStrip,
      urgencyBand: this.urgencyBand,
      divider: this.divider,
      treePane: this.treePane,
      composerDock: this.composerDock,
      splitInspector: this.splitInspector,
      narrowInspector: this.narrowInspector,
      narrowTreeTabBar: this.narrowTreeTabBar,
      bottomRail: this.bottomRail,
    })
  }

  private moveSelection(delta: number): void {
    const nextId = resolveNextAgentIdByDelta(
      this.treePane.list.getRows(),
      this.selectedAgentId,
      delta,
    )
    if (nextId !== undefined) {
      this.selectAgent(nextId)
    }
  }

  private cycleActivePane(direction: 1 | -1): void {
    const next = resolveCycledPane({
      state: this.state,
      isNarrow: this.terminal.columns < MEDIUM_BREAKPOINT,
      currentNarrowPane: this.narrowPane,
      currentActiveTab: this.activeTab,
      direction,
    })
    if (next) {
      this.selectPane(next)
    }
  }

  private handleNavigationInput(data: string): void {
    if (!isKeyRelease(data) && !matchesKey(data, Key.escape)) {
      this.lastEscPressMs = null
    }
    routeExposureNavKey(data, {
      state: this.state,
      isComposerVisible: this.composerDock.isVisible(),
      isStreamVisible: this.isStreamPaneVisible(),
      onMoveSelection: (delta) => this.moveSelection(delta),
      onFocusComposer: () => this.focusComposer(),
      onCyclePane: (dir) => this.cycleActivePane(dir),
      onEscape: () => this.handleEscapeKey('nav'),
      onSelectPane: (pane) => this.selectPane(pane),
      onPrune: () => this.openPruneConfirm(),
      onChallenge: () => this.challengeSelectedAgent(),
      onFavor: () => this.favorSelectedAgent(),
      onExpand: () => this.expandAgent(this.getSelectedAgent()),
      onInspectDiff: () => this.openDiffPeek(),
      onConfig: () => this.openSettingsOverlay(),
      onToggleFinished: () => this.toggleShowFinishedAgents(),
      onToggleStreamVerbose: () => this.toggleStreamVerbose(),
      onReturnToLauncher: () => this.triggerReturnOrConfirm(),
      onReloadUpdate: () => this.requestReloadUpdate(),
      onQuit: () => this.shutdown('user_quit'),
    })
  }
}
