import {
  type Component,
  decodePrintableKey,
  HStack,
  isKeyRelease,
  Key,
  matchesKey,
  type OverlayHandle,
  ProcessTerminal,
  type Terminal,
  TuiAltScreen,
  VStack,
} from '@earendil-works/pi-tui'
import {
  EXPOSURE_CADENCE_INTERVAL_MS,
  ExposureCadenceScheduler,
  hasRunningWorkers,
  isReducedMotionRequested,
} from './exposure-cadence'
import { SettingsOverlayComponent } from './settings-overlay'
import {
  createClickableTabBar,
  InspectorPane,
  InspectorTabBarComponent,
  type InspectorUnreadCounts,
} from './inspector'
import { LineageTreePane } from './lineage-tree'
import { DismissableVStack } from './mouse-hit'
import {
  BottomActionRailComponent,
  type BottomRailAction,
  PruneConfirmBarComponent,
  ReturnToLauncherConfirmBarComponent,
  SteerDockComponent,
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
  buildTreeRows,
  canExpandAgent,
  canFollowUpRun,
  canPruneAgent,
  canReturnToLauncher,
  canSteerRun,
  type ExposureActions,
  type ExposureState,
  formatCompletionBanner,
  hasResultTab,
  type InspectorTab,
  isTerminalRunStatus,
  MEDIUM_BREAKPOINT,
  type NarrowPane,
  type SteerTarget,
  WIDE_BREAKPOINT,
} from './types'
import { VirtualTerminal } from './virtual-terminal'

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

const BASE_NARROW_PANE_ORDER: readonly NarrowPane[] = [
  'tree',
  'channel',
  'findings',
  'dead-ends',
  'stream',
]

const BASE_INSPECTOR_TAB_ORDER: readonly InspectorTab[] = [
  'channel',
  'findings',
  'dead-ends',
  'stream',
]

function invokeCallback(result: void | Promise<void> | undefined): void {
  if (result && typeof result.catch === 'function') {
    void result.catch(() => {
      // Action errors are handled by the caller/orchestrator.
    })
  }
}

class NavigationFocusTarget implements Component {
  private readonly onKey: (data: string) => void

  constructor(onKey: (data: string) => void) {
    this.onKey = onKey
  }

  handleInput(data: string): void {
    this.onKey(data)
  }

  invalidate(): void {}

  render(_width: number): readonly string[] {
    return []
  }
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
  private readonly steerDock: SteerDockComponent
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
  private overrideViewportWidth: number | undefined
  private overrideViewportHeight: number | undefined
  private removeInputListener: (() => void) | undefined
  private started = false
  private stopped = false
  private summaryPrinted = false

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

    const resultAvailable = hasResultTab(options.state)
    this.activeTab = options.initialTab ?? (resultAvailable ? 'result' : 'findings')
    this.narrowPane = options.initialNarrowPane ?? (resultAvailable ? 'result' : 'tree')
    this.selectedAgentId = this.resolveInitialSelection(options.state)

    const seedAllSeen = options.state.readOnly === true || isTerminalRunStatus(options.state.status)
    this.seenCounts = {
      channel:
        seedAllSeen || this.activeTab === 'channel' ? options.state.channelMessages.length : 0,
      findings: seedAllSeen || this.activeTab === 'findings' ? options.state.findings.length : 0,
      deadEnds: seedAllSeen || this.activeTab === 'dead-ends' ? options.state.deadEnds.length : 0,
      stream: seedAllSeen || this.activeTab === 'stream' ? options.state.streamEntries.length : 0,
    }

    this.tui = new TuiAltScreen(this.terminal, false, options.logDirectory, {
      mouse: true,
      scrollToEndIndicator: () =>
        this.theme.isNoColor
          ? '[↓ Jump to live end]'
          : this.theme.style(' ↓ Jump to live end ', 'Z0', 'FILTRATION', { bold: true }),
      searchMatchStyle: (text: string) => this.theme.style(text, 'Z10', 'Z5'),
      searchCurrentMatchStyle: (text: string) =>
        this.theme.style(text, 'Z0', 'FILTRATION', { bold: true }),
      searchNavigationButtonStyle: (text: string, hovered: boolean) =>
        hovered
          ? this.theme.style(text, 'Z0', 'FILTRATION', { bold: true })
          : this.theme.style(text, 'Z10', 'Z4'),
    })

    const selectedAgent = this.getSelectedAgent()
    const unread = this.getUnreadCounts()

    this.topStrip = new TopZoneStripComponent(this.state, this.theme)
    this.urgencyBand = new UrgencyBandComponent(this.state, this.theme, (action, agentId) => {
      this.handleUrgencyAction(action, agentId)
    })
    const getWorkspaceRows = (): number => {
      const totalRows = this.overrideViewportHeight ?? this.terminal.rows
      const chromeRows =
        2 + (this.urgencyBand.isActive() ? 1 : 0) + (this.steerDock.isOpen() ? 3 : 0)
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

    this.steerDock = new SteerDockComponent(this.theme, {
      onSubmit: (target: SteerTarget, message: string) => {
        this.divider.invalidate()
        this.restoreNavFocus()
        invokeCallback(this.actions.onSteer?.(target, message))
        this.tui.requestRender()
      },
      onFollowUpSubmit: (message: string) => {
        this.divider.invalidate()
        this.restoreNavFocus()
        invokeCallback(this.actions.onFollowUp?.(message))
        this.tui.requestRender()
      },
      onCancel: () => {
        this.divider.invalidate()
        this.restoreNavFocus()
        this.tui.requestRender()
      },
      onTargetChanged: () => this.tui.requestRender(),
      onResetTextSelection: () => this.tui.resetTextSelection(),
    })

    this.pruneConfirmBar = new PruneConfirmBarComponent(this.theme, {
      onConfirm: (agentId: string, descendantCount: number) => {
        this.restoreNavFocus()
        invokeCallback(this.actions.onPrune?.(agentId, descendantCount))
        this.tui.requestRender()
      },
      onCancel: () => {
        this.restoreNavFocus()
        this.tui.requestRender()
      },
    })

    this.returnConfirmBar = new ReturnToLauncherConfirmBarComponent(this.theme, {
      onConfirm: () => {
        this.restoreNavFocus()
        this.requestReturnToLauncher()
      },
      onCancel: () => {
        this.restoreNavFocus()
        this.tui.requestRender()
      },
    })

    this.bottomRail = new BottomActionRailComponent(this.state, selectedAgent, this.theme, (a) =>
      this.handleBottomRailAction(a),
    )
    this.navTarget = new NavigationFocusTarget((data) => this.handleNavigationInput(data))

    // Wide split targets ~36% left pane (38–56 cols) across >=110 cols.
    // Bases (38 + 1 + 68 = 107) start at ~35.8%, and grow weights (29 / 71) account for
    // pi-tui allocateStackSizes' sequential remainder distribution so left stays ~36% until maxSize: 56.
    const wideWorkspace = new HStack([
      {
        component: this.treePane.container,
        basis: 38,
        grow: 29,
        minSize: 38,
        maxSize: 56,
      },
      { component: this.divider, basis: 1, minSize: 1, maxSize: 1 },
      { component: this.splitInspector.container, basis: 68, grow: 71, minSize: 1 },
    ])

    const mediumWorkspace = new HStack([
      { component: this.treePane.container, basis: 34, minSize: 34, maxSize: 34 },
      { component: this.divider, basis: 1, minSize: 1, maxSize: 1 },
      {
        component: this.splitInspector.mediumContainer ?? this.splitInspector.container,
        basis: 0,
        grow: 1,
        minSize: 1,
      },
    ])

    const narrowTreeView = new VStack([
      { component: clickableNarrowTreeTabBar, basis: 2, minSize: 2, maxSize: 2 },
      { component: this.treePane.container, basis: 0, grow: 1, minSize: 1 },
    ])

    const narrowWorkspace = new VStack([
      {
        component: narrowTreeView,
        basis: 0,
        grow: 1,
        minSize: 1,
        visible: () => this.narrowPane === 'tree',
      },
      {
        component: this.narrowInspector.container,
        basis: 0,
        grow: 1,
        minSize: 1,
        visible: () => this.narrowPane !== 'tree',
      },
    ])

    const adaptiveWorkspace = new VStack([
      {
        component: wideWorkspace,
        basis: 0,
        grow: 1,
        minSize: 1,
        visible: (vp) => vp.width >= WIDE_BREAKPOINT,
      },
      {
        component: mediumWorkspace,
        basis: 0,
        grow: 1,
        minSize: 1,
        visible: (vp) => vp.width >= MEDIUM_BREAKPOINT && vp.width < WIDE_BREAKPOINT,
      },
      {
        component: narrowWorkspace,
        basis: 0,
        grow: 1,
        minSize: 1,
        visible: (vp) => vp.width < MEDIUM_BREAKPOINT,
      },
    ])

    this.layoutRoot = new DismissableVStack(
      [
        { component: this.topStrip, basis: 1, minSize: 1, maxSize: 1 },
        {
          component: this.urgencyBand,
          basis: 'auto',
          minSize: 0,
          visible: () => this.urgencyBand.isActive(),
        },
        { component: adaptiveWorkspace, basis: 0, grow: 1, minSize: 5 },
        {
          component: this.steerDock,
          basis: 'auto',
          minSize: 0,
          visible: () => this.steerDock.isOpen(),
        },
        {
          component: this.pruneConfirmBar,
          basis: 1,
          minSize: 1,
          maxSize: 1,
          visible: () => this.pruneConfirmBar.isOpen(),
        },
        {
          component: this.returnConfirmBar,
          basis: 1,
          minSize: 1,
          maxSize: 1,
          visible: () => this.returnConfirmBar.isOpen(),
        },
        {
          component: this.bottomRail,
          basis: 1,
          minSize: 1,
          maxSize: 1,
          visible: () => !this.pruneConfirmBar.isOpen() && !this.returnConfirmBar.isOpen(),
        },
      ],
      () => this.dismissModalOrConfirm(),
    )

    this.tui.addChild(this.navTarget)
    this.tui.setLayoutRoot(this.layoutRoot)
    this.tui.setFocus(this.navTarget)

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
        const splitChanged = this.splitInspector.refreshLiveActivity()
        const narrowChanged = this.narrowInspector.refreshLiveActivity()
        if (this.started && (treeChanged || splitChanged || narrowChanged)) {
          this.tui.requestRender()
        }
      },
      onStop: () => {
        const changed = this.treePane.setCadenceFrame(undefined)
        if (this.started && changed) {
          this.tui.requestRender()
        }
      },
    })
  }

  private resolveInitialSelection(state: ExposureState): string | undefined {
    const leading = state.agents.find((agent) => agent.isLeading)
    if (leading) {
      return leading.id
    }
    return buildTreeRows(state.agents)[0]?.agent.id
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

  isSteerOpen(): boolean {
    return this.steerDock.isOpen() && this.steerDock.getMode() === 'steer'
  }

  isFollowUpOpen(): boolean {
    return this.steerDock.isOpen() && this.steerDock.getMode() === 'follow-up'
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
    this.removeInputListener = this.tui.addInputListener((data) => {
      if (!isKeyRelease(data) && matchesKey(data, Key.ctrl('c'))) {
        this.shutdown('sigint')
        return { consume: true }
      }
      return undefined
    })
    this.terminal.setTitle(`sprawl · ${this.state.runId}`)
    this.tui.start()
    this.themeController.start()
    this.reconcileCadence()
    this.tui.setFocus(this.navTarget)
    this.tui.renderNow()
  }

  stop(printSummary = true): string {
    const summary = formatCompletionBanner(this.state)
    if (!this.stopped) {
      this.stopped = true
      this.cadenceScheduler.stop()
      this.themeController.stop()
      this.closeSettingsOverlay()
      this.closeSteerDock()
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

  private closeSteerDock(): void {
    if (!this.steerDock.isOpen()) {
      return
    }
    this.steerDock.close()
    this.divider.invalidate()
  }

  updateState(nextState: ExposureState): void {
    this.state = nextState

    if (
      !this.selectedAgentId ||
      !nextState.agents.some((agent) => agent.id === this.selectedAgentId)
    ) {
      this.selectedAgentId = this.resolveInitialSelection(nextState)
    }

    if (!hasResultTab(nextState)) {
      if (this.activeTab === 'result') {
        this.activeTab = 'findings'
      }
      if (this.narrowPane === 'result') {
        this.narrowPane = 'findings'
      }
    }

    const isNarrowTreeVisible =
      this.terminal.columns < MEDIUM_BREAKPOINT && this.narrowPane === 'tree'
    if (!isNarrowTreeVisible) {
      this.markTabSeen(this.activeTab)
    }

    const staleSteerDock =
      this.steerDock.isOpen() &&
      ((this.steerDock.getMode() === 'steer' && !canSteerRun(nextState)) ||
        (this.steerDock.getMode() === 'follow-up' && !canFollowUpRun(nextState)))
    if (staleSteerDock) {
      this.closeSteerDock()
      this.restoreNavFocus()
    }
    const pendingPrune = this.pruneConfirmBar.getPending()
    if (pendingPrune !== undefined) {
      const pruneTarget = nextState.agents.find((agent) => agent.id === pendingPrune.agentId)
      if (!canPruneAgent(nextState, pruneTarget)) {
        this.pruneConfirmBar.close()
        this.restoreNavFocus()
      }
    }
    if (
      this.returnConfirmBar.isOpen() &&
      (!canReturnToLauncher(nextState) || isTerminalRunStatus(nextState.status))
    ) {
      this.returnConfirmBar.close()
      this.restoreNavFocus()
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
    this.tui.resetTextSelection()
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
    this.tui.resetTextSelection()
    if (pane === 'tree') {
      this.narrowPane = 'tree'
    } else {
      this.activeTab = pane
      this.narrowPane = pane
      this.markTabSeen(pane)
    }
    this.syncComponents()
    if (this.started) {
      this.tui.requestRender()
    }
  }

  private closeTransientPrompts(keep?: 'steer' | 'prune' | 'return' | 'settings'): void {
    if (keep !== 'steer') {
      this.closeSteerDock()
    }
    if (keep !== 'settings') {
      this.closeSettingsOverlay()
    }
    if (keep !== 'prune') {
      this.pruneConfirmBar.close()
    }
    if (keep !== 'return') {
      this.returnConfirmBar.close()
    }
  }

  openSteer(scope: 'global' | 'agent' = 'global'): void {
    if (!canSteerRun(this.state)) {
      return
    }
    this.closeTransientPrompts('steer')
    this.steerDock.openFor(this.selectedAgentId, scope)
    this.divider.invalidate()
    this.tui.setFocus(this.steerDock)
    if (this.started) {
      this.tui.requestRender()
    }
  }

  openFollowUp(): void {
    if (!canFollowUpRun(this.state)) {
      return
    }
    this.closeTransientPrompts('steer')
    this.steerDock.openFollowUp()
    this.divider.invalidate()
    this.tui.setFocus(this.steerDock)
    if (this.started) {
      this.tui.requestRender()
    }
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

    this.settingsOverlayComponent = new SettingsOverlayComponent(
      this.state,
      this.theme,
      {
        initialTheme: this.getThemePreference(),
        onThemeChange: (mode) => this.setThemePreference(mode),
        ...(this.actions.onPersistTheme !== undefined
          ? { onPersistTheme: (mode) => this.actions.onPersistTheme?.(mode) }
          : {}),
        ...(this.actions.onUpdateGuardrails !== undefined
          ? {
              onUpdateGuardrails: (patch) => {
                invokeCallback(this.actions.onUpdateGuardrails?.(patch))
                this.tui.requestRender()
              },
            }
          : {}),
        ...(this.actions.onSaveDefaults !== undefined
          ? {
              onSaveDefaults: (scope, guardrails) =>
                this.actions.onSaveDefaults?.(scope, guardrails),
            }
          : {}),
        onResetTextSelection: () => this.tui.resetTextSelection(),
        onClose: () => {
          this.closeSettingsOverlay()
          this.tui.requestRender()
        },
      },
      () => Math.max(1, Math.floor((this.terminal.rows * 80) / 100)),
    )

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
    this.restoreNavFocus()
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
    const tempTerminal = new VirtualTerminal({ columns: safeWidth, rows: safeHeight })
    const tempTui = new TuiAltScreen(tempTerminal, false, undefined, { mouse: false })
    this.overrideViewportWidth = safeWidth
    this.overrideViewportHeight = safeHeight
    this.invalidateViewportBodies()
    try {
      tempTui.setLayoutRoot(this.layoutRoot)
      tempTui.start()
      tempTui.renderNow()
      const lines = tempTui.getScreenLines()
      tempTui.stop({ preserveScreen: true })
      return lines
    } finally {
      this.overrideViewportWidth = undefined
      this.overrideViewportHeight = undefined
      this.invalidateViewportBodies()
    }
  }

  private dismissModalOrConfirm(): boolean {
    if (this.isSettingsOverlayOpen()) {
      this.closeSettingsOverlay()
    } else if (this.pruneConfirmBar.isOpen()) {
      this.pruneConfirmBar.close()
      this.restoreNavFocus()
    } else if (this.returnConfirmBar.isOpen()) {
      this.returnConfirmBar.close()
      this.restoreNavFocus()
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
    if (isTerminalRunStatus(this.state.status)) {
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
    const dispatch: Record<BottomRailAction, () => void> = {
      'cycle-tab': () => this.cycleActivePane(1),
      steer: () => this.openSteer('global'),
      prune: () => this.openPruneConfirm(),
      expand: () => this.expandAgent(this.getSelectedAgent()),
      config: () => this.openSettingsOverlay(),
      launcher: () => this.triggerReturnOrConfirm(),
      'follow-up': () => this.openFollowUp(),
      quit: () => this.shutdown('user_quit'),
    }
    dispatch[action]()
  }

  private handleResultFooterAction(action: ResultFooterAction): void {
    if (this.dismissModalOrConfirm()) {
      return
    }
    if (action === 'follow-up') {
      this.openFollowUp()
    } else if (action === 'launcher') {
      this.triggerReturnOrConfirm()
    } else if (action === 'browse') {
      this.selectPane(this.terminal.columns < MEDIUM_BREAKPOINT ? 'tree' : 'channel')
    } else {
      this.shutdown('user_quit')
    }
  }

  private restoreNavFocus(): void {
    this.tui.setFocus(this.navTarget)
  }

  private markTabSeen(tab: InspectorTab): void {
    const counts: Partial<Record<InspectorTab, () => void>> = {
      channel: () => {
        this.seenCounts.channel = this.state.channelMessages.length
      },
      findings: () => {
        this.seenCounts.findings = this.state.findings.length
      },
      'dead-ends': () => {
        this.seenCounts.deadEnds = this.state.deadEnds.length
      },
      stream: () => {
        this.seenCounts.stream = this.state.streamEntries.length
      },
    }
    counts[tab]?.()
  }

  private reconcileCadence(): void {
    this.cadenceScheduler.reconcile()
    this.treePane.setCadenceFrame(this.cadenceScheduler.getFrame())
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
    this.splitInspector.setStreamVerbose(this.streamVerbose)
    this.narrowInspector.setStreamVerbose(this.streamVerbose)
    this.splitInspector.update(this.state, selectedAgent, this.activeTab, unread)
    this.narrowInspector.update(this.state, selectedAgent, this.activeTab, unread)
    this.narrowTreeTabBar.update(this.narrowPane, unread, showResultTab)
    this.bottomRail.setState(this.state, selectedAgent)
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
    if (matchesKey(data, Key.down) || matchesKey(data, 'j')) {
      this.moveSelection(1)
      return
    }
    if (matchesKey(data, Key.up) || matchesKey(data, 'k')) {
      this.moveSelection(-1)
      return
    }
    if (matchesKey(data, Key.tab)) {
      this.cycleActivePane(1)
      return
    }
    if (matchesKey(data, Key.shift('tab'))) {
      this.cycleActivePane(-1)
      return
    }

    const paneHotkeys: Readonly<Record<string, NarrowPane>> = {
      '0': 'tree',
      '1': 'channel',
      '2': 'findings',
      '3': 'dead-ends',
      '4': 'stream',
    }
    const printable = decodePrintableKey(data) ?? data
    const mappedPane = paneHotkeys[printable]
    if (mappedPane !== undefined) {
      this.selectPane(mappedPane)
      return
    }
    switch (printable) {
      case '5':
      case 'r':
        if (hasResultTab(this.state)) {
          this.selectPane('result')
        }
        return
      case 'f':
        if (canFollowUpRun(this.state)) {
          this.openFollowUp()
        }
        return
      case 's':
        if (canFollowUpRun(this.state)) {
          this.openFollowUp()
        } else {
          this.openSteer('global')
        }
        return
      case 'p':
        this.openPruneConfirm()
        return
      case 'x':
        this.expandAgent(this.getSelectedAgent())
        return
      case 'c':
        this.openSettingsOverlay()
        return
      case 'v': {
        const isStreamVisible =
          this.terminal.columns < MEDIUM_BREAKPOINT
            ? this.narrowPane === 'stream'
            : this.activeTab === 'stream'
        if (isStreamVisible) {
          this.toggleStreamVerbose()
        }
        return
      }
      case 'n':
        this.triggerReturnOrConfirm()
        return
      case 'q':
        this.shutdown('user_quit')
        return
    }
    if (this.state.readOnly === true && matchesKey(data, Key.escape)) {
      this.shutdown('user_quit')
    }
  }
}
