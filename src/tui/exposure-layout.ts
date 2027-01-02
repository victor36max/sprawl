import {
  type Component,
  decodePrintableKey,
  HStack,
  isKeyRelease,
  Key,
  type KeyId,
  matchesKey,
  type MouseRegion,
  type OverlayHandle,
  type Terminal,
  TuiAltScreen,
  VStack,
} from '@earendil-works/pi-tui'
import {
  buildFallbackDiffPeekData,
  type DiffPeekData,
  DiffPeekOverlayComponent,
  type DiffPeekRequest,
  resolveDiffPeekWorkspaceMode,
} from './diff-overlay'
import {
  EXPOSURE_CADENCE_INTERVAL_MS,
  ExposureCadenceScheduler,
  hasRunningWorkers,
  isReducedMotionRequested,
} from './exposure-cadence'
import type { ComposerDockComponent } from './composer-dock'
import { SettingsOverlayComponent } from './settings-overlay'
import type { ExposureTheme, ExposureThemeMode } from './theme'
import type { InspectorPane, InspectorTabBarComponent, InspectorUnreadCounts } from './inspector'
import type { LineageTreePane } from './lineage-tree'
import { DismissableVStack } from './mouse-hit'
import type {
  BottomActionRailComponent,
  BottomRailAction,
  PruneConfirmBarComponent,
  ReturnToLauncherConfirmBarComponent,
} from './prompts'
import type { ResultFooterAction } from './result-view'
import {
  mastheadRows,
  type TopZoneStripComponent,
  type UrgencyBandComponent,
  type VerticalDividerComponent,
} from './top-strip'
import {
  type AgentNodeView,
  buildVisibleTreeRows,
  canChallengeAgent,
  canFavorAgent,
  canFollowUpRun,
  type ChannelMessageView,
  type ComposerSubmitPayload,
  type ExposureActions,
  type ExposureState,
  type FocusMode,
  getLiveNodeCount,
  hasActivePendingQuestion,
  hasResultTab,
  type InspectorTab,
  isChallengeBudgetExhausted,
  isTerminalRunStatus,
  MEDIUM_BREAKPOINT,
  type NarrowPane,
  resolveVisibleSelectedAgentId,
  shouldDefaultShowFinishedTree,
  type SteerTarget,
  type StoryBeatTarget,
  WIDE_BREAKPOINT,
} from './types'

import { VirtualTerminal } from './virtual-terminal'

export const BASE_NARROW_PANE_ORDER: readonly NarrowPane[] = [
  'tree',
  'channel',
  'findings',
  'dead-ends',
  'stream',
]

export const BASE_INSPECTOR_TAB_ORDER: readonly NarrowPane[] = [
  'channel',
  'findings',
  'dead-ends',
  'stream',
]

export class NavigationFocusTarget implements Component {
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

export function buildExposureLayoutRoot(params: {
  readonly topStrip: TopZoneStripComponent
  readonly urgencyBand: UrgencyBandComponent
  readonly divider: VerticalDividerComponent
  readonly treePane: LineageTreePane
  readonly splitInspector: InspectorPane
  readonly narrowInspector: InspectorPane
  readonly clickableNarrowTreeTabBar: MouseRegion
  readonly composerDock: ComposerDockComponent
  readonly pruneConfirmBar: PruneConfirmBarComponent
  readonly returnConfirmBar: ReturnToLauncherConfirmBarComponent
  readonly bottomRail: BottomActionRailComponent
  readonly getNarrowPane: () => NarrowPane
  readonly onOutsideLeftClick: () => boolean
}): VStack {
  const {
    topStrip,
    urgencyBand,
    divider,
    treePane,
    splitInspector,
    narrowInspector,
    clickableNarrowTreeTabBar,
    composerDock,
    pruneConfirmBar,
    returnConfirmBar,
    bottomRail,
    getNarrowPane,
    onOutsideLeftClick,
  } = params

  // Wide split targets ~36% left pane (38–56 cols) across >=110 cols.
  const wideWorkspace = new HStack([
    {
      component: treePane.container,
      basis: 38,
      grow: 29,
      minSize: 38,
      maxSize: 56,
    },
    { component: divider, basis: 1, minSize: 1, maxSize: 1 },
    { component: splitInspector.container, basis: 68, grow: 71, minSize: 1 },
  ])

  const mediumWorkspace = new HStack([
    { component: treePane.container, basis: 34, minSize: 34, maxSize: 34 },
    { component: divider, basis: 1, minSize: 1, maxSize: 1 },
    {
      component: splitInspector.mediumContainer ?? splitInspector.container,
      basis: 0,
      grow: 1,
      minSize: 1,
    },
  ])

  const narrowTreeView = new VStack([
    { component: clickableNarrowTreeTabBar, basis: 2, minSize: 2, maxSize: 2 },
    { component: treePane.container, basis: 0, grow: 1, minSize: 1 },
  ])

  const narrowWorkspace = new VStack([
    {
      component: narrowTreeView,
      basis: 0,
      grow: 1,
      minSize: 1,
      visible: () => getNarrowPane() === 'tree',
    },
    {
      component: narrowInspector.container,
      basis: 0,
      grow: 1,
      minSize: 1,
      visible: () => getNarrowPane() !== 'tree',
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

  return new DismissableVStack(
    [
      { component: topStrip, basis: 'auto', shrink: 0 },
      {
        component: urgencyBand,
        basis: 'auto',
        minSize: 0,
        visible: () => urgencyBand.isActive(),
      },
      { component: adaptiveWorkspace, basis: 0, grow: 1, minSize: 5 },
      {
        component: composerDock,
        basis: 'auto',
        minSize: 0,
        visible: () => composerDock.isVisible(),
      },
      {
        component: pruneConfirmBar,
        basis: 1,
        minSize: 1,
        maxSize: 1,
        visible: () => pruneConfirmBar.isOpen(),
      },
      {
        component: returnConfirmBar,
        basis: 1,
        minSize: 1,
        maxSize: 1,
        visible: () => returnConfirmBar.isOpen(),
      },
      {
        component: bottomRail,
        basis: 1,
        minSize: 1,
        maxSize: 1,
        visible: () => !pruneConfirmBar.isOpen() && !returnConfirmBar.isOpen(),
      },
    ],
    onOutsideLeftClick,
  )
}

export interface GlobalKeyRouteHandlers {
  readonly state: ExposureState
  readonly isModalBlocking: boolean
  readonly onSigint: () => void
  readonly onSelectPane: (pane: NarrowPane) => void
}

const ALT_PANE_KEYS: readonly (readonly [KeyId, NarrowPane])[] = [
  [Key.alt('0'), 'tree'],
  [Key.alt('1'), 'channel'],
  [Key.alt('2'), 'findings'],
  [Key.alt('3'), 'dead-ends'],
  [Key.alt('4'), 'stream'],
  [Key.alt('5'), 'result'],
]

export function routeExposureGlobalKey(
  data: string,
  handlers: GlobalKeyRouteHandlers,
): { readonly consume: true } | undefined {
  if (isKeyRelease(data)) {
    return undefined
  }
  if (matchesKey(data, Key.ctrl('c'))) {
    handlers.onSigint()
    return { consume: true }
  }
  if (handlers.isModalBlocking) {
    return undefined
  }
  for (const [keyId, pane] of ALT_PANE_KEYS) {
    if (matchesKey(data, keyId)) {
      if (pane !== 'result' || hasResultTab(handlers.state)) {
        handlers.onSelectPane(pane)
      }
      return { consume: true }
    }
  }
  return undefined
}

export interface NavKeyRouteHandlers {
  readonly state: ExposureState
  readonly isComposerVisible: boolean
  readonly isStreamVisible: boolean
  readonly onMoveSelection: (delta: number) => void
  readonly onFocusComposer: () => void
  readonly onCyclePane: (direction: 1 | -1) => void
  readonly onEscape: () => void
  readonly onSelectPane: (pane: NarrowPane) => void
  readonly onPrune: () => void
  readonly onChallenge?: () => void
  readonly onFavor?: () => void
  readonly onExpand: () => void
  readonly onInspectDiff: () => void
  readonly onConfig: () => void
  readonly onToggleFinished?: () => void
  readonly onToggleStreamVerbose: () => void
  readonly onReturnToLauncher: () => void
  readonly onReloadUpdate?: () => void
  readonly onQuit: () => void
}

export function routeExposureNavKey(data: string, handlers: NavKeyRouteHandlers): void {
  if (matchesKey(data, Key.down) || matchesKey(data, 'j')) {
    handlers.onMoveSelection(1)
    return
  }
  if (matchesKey(data, Key.up) || matchesKey(data, 'k')) {
    handlers.onMoveSelection(-1)
    return
  }
  if (matchesKey(data, Key.tab)) {
    if (handlers.isComposerVisible) {
      handlers.onFocusComposer()
    } else {
      handlers.onCyclePane(1)
    }
    return
  }
  if (matchesKey(data, Key.shift('tab'))) {
    handlers.onCyclePane(-1)
    return
  }
  if (matchesKey(data, Key.enter)) {
    if (handlers.isComposerVisible) {
      handlers.onFocusComposer()
    }
    return
  }
  if (matchesKey(data, Key.escape)) {
    handlers.onEscape()
    return
  }

  if (
    !isKeyRelease(data) &&
    handlers.state.readOnly !== true &&
    handlers.state.updateNotice?.kind === 'staged' &&
    (matchesKey(data, Key.shift('u')) || decodePrintableKey(data) === 'U')
  ) {
    handlers.onReloadUpdate?.()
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
    handlers.onSelectPane(mappedPane)
    return
  }

  switch (printable) {
    case '5':
    case 'r':
      if (hasResultTab(handlers.state)) {
        handlers.onSelectPane('result')
      }
      return
    case 'i':
    case 's':
      if (handlers.isComposerVisible) {
        handlers.onFocusComposer()
      }
      return
    case 'f':
      if (canFollowUpRun(handlers.state)) {
        if (handlers.isComposerVisible) {
          handlers.onFocusComposer()
        }
      } else {
        handlers.onFavor?.()
      }
      return
    case 'p':
      handlers.onPrune()
      return
    case 'x':
      handlers.onExpand()
      return
    case 'd':
      handlers.onInspectDiff()
      return
    case 'c':
      handlers.onConfig()
      return
    case 'h':
      handlers.onToggleFinished?.()
      return
    case 'v':
      if (handlers.isStreamVisible) {
        handlers.onToggleStreamVerbose()
      } else {
        handlers.onChallenge?.()
      }
      return
    case 'n':
      handlers.onReturnToLauncher()
      return
    case 'q':
      handlers.onQuit()
      return
  }
}

export function resolveDiffPeekRequest(params: {
  readonly state: ExposureState
  readonly selectedAgentId: string | undefined
  readonly isResultActive: boolean
  readonly selectionMovedOnResult: boolean
  readonly preferDeliverable?: boolean
  readonly explicitAgentId?: string
}): DiffPeekRequest | undefined {
  const {
    state,
    selectedAgentId,
    isResultActive,
    selectionMovedOnResult,
    preferDeliverable = false,
    explicitAgentId,
  } = params
  const winnerAgentId = state.completion?.promotedFrom ?? state.completion?.winnerAgentId

  if (explicitAgentId !== undefined) {
    return {
      agentId: explicitAgentId,
      ...(winnerAgentId !== undefined && explicitAgentId === winnerAgentId && isResultActive
        ? { isDeliverable: true }
        : {}),
    }
  }

  if (preferDeliverable || (isResultActive && !selectionMovedOnResult)) {
    if (winnerAgentId !== undefined) {
      return { agentId: winnerAgentId, isDeliverable: true }
    }
  }

  if (selectedAgentId !== undefined) {
    return {
      agentId: selectedAgentId,
      ...(winnerAgentId !== undefined && selectedAgentId === winnerAgentId && isResultActive
        ? { isDeliverable: true }
        : {}),
    }
  }

  if (winnerAgentId !== undefined) {
    return { agentId: winnerAgentId, isDeliverable: true }
  }

  const fallbackAgent = state.agents[0]
  return fallbackAgent !== undefined ? { agentId: fallbackAgent.id } : undefined
}

export function createExposureSettingsOverlay(params: {
  readonly state: ExposureState
  readonly theme: ExposureTheme
  readonly initialTheme: ExposureThemeMode
  readonly actions: ExposureActions
  readonly onThemeChange: (mode: ExposureThemeMode) => void
  readonly onGuardrailsChanged: () => void
  readonly onResetTextSelection: () => void
  readonly onClose: () => void
  readonly getMaxHeight: () => number
}): SettingsOverlayComponent {
  const { actions } = params
  return new SettingsOverlayComponent(
    params.state,
    params.theme,
    {
      initialTheme: params.initialTheme,
      onThemeChange: params.onThemeChange,
      ...(actions.onPersistTheme !== undefined
        ? { onPersistTheme: (mode) => actions.onPersistTheme?.(mode) }
        : {}),
      ...(actions.onUpdateGuardrails !== undefined
        ? {
            onUpdateGuardrails: (patch) => {
              const res = actions.onUpdateGuardrails?.(patch)
              if (res && typeof res.catch === 'function') {
                void res.catch(() => {})
              }
              params.onGuardrailsChanged()
            },
          }
        : {}),
      ...(actions.onSaveDefaults !== undefined
        ? {
            onSaveDefaults: (scope, guardrails) => actions.onSaveDefaults?.(scope, guardrails),
          }
        : {}),
      onResetTextSelection: params.onResetTextSelection,
      onClose: params.onClose,
    },
    params.getMaxHeight,
  )
}

export function launchDiffPeekOverlay(params: {
  readonly tui: TuiAltScreen
  readonly state: ExposureState
  readonly theme: ExposureTheme
  readonly actions: ExposureActions
  readonly request: DiffPeekRequest
  readonly isStarted: () => boolean
  readonly getMaxHeight: () => number
  readonly isCurrentRequest: (component: DiffPeekOverlayComponent) => boolean
  readonly onClose: () => void
}): {
  readonly component: DiffPeekOverlayComponent
  readonly handle: OverlayHandle
} {
  const { state, request, actions } = params
  const agent = state.agents.find((item) => item.id === request.agentId)
  const targetLabel = agent
    ? `${agent.id} (${agent.profileName ?? agent.harness})`
    : request.agentId

  let initial: DiffPeekData | { readonly targetLabel: string; readonly isDeliverable?: boolean } = {
    targetLabel,
    ...(request.isDeliverable === true ? { isDeliverable: true } : {}),
  }
  let pending: Promise<DiffPeekData> | undefined

  if (actions.onInspectDiff === undefined) {
    initial = buildFallbackDiffPeekData(state, request)
  } else {
    try {
      const result = actions.onInspectDiff(request)
      if (result !== null && typeof result === 'object' && 'then' in result) {
        pending = result
      } else {
        initial = result
      }
    } catch (error) {
      initial = {
        agentId: request.agentId,
        agentLabel: targetLabel,
        ...(request.isDeliverable === true ? { isDeliverable: true } : {}),
        workspaceMode: resolveDiffPeekWorkspaceMode(state),
        kind: 'unavailable',
        files: [],
        notice: error instanceof Error ? error.message : String(error),
      }
    }
  }

  const component = new DiffPeekOverlayComponent(
    initial,
    params.theme,
    {
      onResetTextSelection: () => params.tui.resetTextSelection(),
      onClose: params.onClose,
    },
    params.getMaxHeight,
  )

  const handle = params.tui.showOverlay(component, {
    width: '86%',
    minWidth: 50,
    maxHeight: '86%',
    anchor: 'center',
  })

  if (pending !== undefined) {
    void pending.then(
      (data) => {
        if (!params.isCurrentRequest(component)) {
          return
        }
        component.setData(data)
        if (params.isStarted()) {
          params.tui.requestRender()
        }
      },
      (error: unknown) => {
        if (!params.isCurrentRequest(component)) {
          return
        }
        component.setError(error instanceof Error ? error.message : String(error))
        if (params.isStarted()) {
          params.tui.requestRender()
        }
      },
    )
  }

  return { component, handle }
}

export function renderLayoutFrameSnapshot(
  layoutRoot: VStack,
  width: number,
  height: number,
): readonly string[] {
  const tempTerminal = new VirtualTerminal({ columns: width, rows: height })
  const tempTui = new TuiAltScreen(tempTerminal, false, undefined, { mouse: false })
  tempTui.setLayoutRoot(layoutRoot)
  tempTui.start()
  tempTui.renderNow()
  const lines = tempTui.getScreenLines()
  tempTui.stop({ preserveScreen: true })
  return lines
}

export function createExposureAltScreen(
  terminal: Terminal,
  theme: ExposureTheme,
  logDirectory?: string,
): TuiAltScreen {
  return new TuiAltScreen(terminal, false, logDirectory, {
    mouse: true,
    scrollToEndIndicator: () =>
      theme.isNoColor
        ? '[↓ Jump to live end]'
        : theme.style(' ↓ Jump to live end ', 'Z0', 'FILTRATION', { bold: true }),
    searchMatchStyle: (text: string) => theme.style(text, 'Z10', 'Z5'),
    searchCurrentMatchStyle: (text: string) =>
      theme.style(text, 'Z0', 'FILTRATION', { bold: true }),
    searchNavigationButtonStyle: (text: string, hovered: boolean) =>
      hovered
        ? theme.style(text, 'Z0', 'FILTRATION', { bold: true })
        : theme.style(text, 'Z10', 'Z4'),
  })
}

export function invokeAsyncAction(result: void | Promise<void> | undefined): void {
  if (result && typeof result.catch === 'function') {
    void result.catch(() => {
      // Action errors are handled by the caller/orchestrator.
    })
  }
}

export interface BottomRailHandlers {
  readonly onCycleTab: () => void
  readonly onToggleFocus: () => void
  readonly onFocusComposer: () => void
  readonly onSteer: () => void
  readonly onDiff: () => void
  readonly onPrune: () => void
  readonly onChallenge: () => void
  readonly onFavor: () => void
  readonly onExpand: () => void
  readonly onConfig: () => void
  readonly onLauncher: () => void
  readonly onFollowUp: () => void
  readonly onQuit: () => void
}

export function routeExposureBottomRailAction(
  action: BottomRailAction,
  handlers: BottomRailHandlers,
): void {
  const dispatch: Record<BottomRailAction, () => void> = {
    'cycle-tab': handlers.onCycleTab,
    'toggle-focus': handlers.onToggleFocus,
    'focus-composer': handlers.onFocusComposer,
    steer: handlers.onSteer,
    diff: handlers.onDiff,
    prune: handlers.onPrune,
    challenge: handlers.onChallenge,
    favor: handlers.onFavor,
    expand: handlers.onExpand,
    config: handlers.onConfig,
    launcher: handlers.onLauncher,
    'follow-up': handlers.onFollowUp,
    quit: handlers.onQuit,
  }
  dispatch[action]()
}

export interface ResultFooterHandlers {
  readonly onFollowUp: () => void
  readonly onDiff: () => void
  readonly onLauncher: () => void
  readonly onBrowse: () => void
  readonly onQuit: () => void
}

export function routeExposureResultFooterAction(
  action: ResultFooterAction,
  handlers: ResultFooterHandlers,
): void {
  const dispatch: Record<ResultFooterAction, () => void> = {
    'follow-up': handlers.onFollowUp,
    diff: handlers.onDiff,
    launcher: handlers.onLauncher,
    browse: handlers.onBrowse,
    quit: handlers.onQuit,
  }
  dispatch[action]()
}

export function resolveStoryBeatNavigation(
  state: ExposureState,
  target: StoryBeatTarget,
): { readonly agentId?: string; readonly tab?: InspectorTab } {
  const matchedAgent =
    target.agentId !== undefined && state.agents.some((agent) => agent.id === target.agentId)
  const candidateTab =
    target.tab ?? (target.kind === 'agent' && matchedAgent ? 'stream' : undefined)
  const tab =
    candidateTab !== undefined && (candidateTab !== 'result' || hasResultTab(state))
      ? candidateTab
      : undefined
  return {
    ...(matchedAgent && target.agentId !== undefined ? { agentId: target.agentId } : {}),
    ...(tab !== undefined ? { tab } : {}),
  }
}

/**
 * Reconciles `[5] Result` tab visibility and one-shot auto-switch semantics on state updates.
 * Suppresses auto-switching away from `[1] Chat` while an active `pending` user question
 * requires input, while recording the result key so answering does not spuriously jump to an
 * already-seen deliverable.
 */
export function reconcileExposureResultTabState(params: {
  readonly nextState: ExposureState
  readonly activeTab: InspectorTab
  readonly narrowPane: NarrowPane
  readonly lastAutoSwitchedResultKey: string | undefined
}): {
  readonly activeTab: InspectorTab
  readonly narrowPane: NarrowPane
  readonly lastAutoSwitchedResultKey: string | undefined
  readonly autoSwitchedToResult: boolean
} {
  const { nextState } = params
  if (!hasResultTab(nextState)) {
    return {
      activeTab: params.activeTab === 'result' ? 'channel' : params.activeTab,
      narrowPane: params.narrowPane === 'result' ? 'channel' : params.narrowPane,
      lastAutoSwitchedResultKey: params.lastAutoSwitchedResultKey,
      autoSwitchedToResult: false,
    }
  }
  const nextResultKey = resolveDeliveredResultKey(nextState)
  if (nextResultKey !== undefined && nextResultKey !== params.lastAutoSwitchedResultKey) {
    if (hasActivePendingQuestion(nextState)) {
      return {
        activeTab: params.activeTab,
        narrowPane: params.narrowPane,
        lastAutoSwitchedResultKey: nextResultKey,
        autoSwitchedToResult: false,
      }
    }
    return {
      activeTab: 'result',
      narrowPane: 'result',
      lastAutoSwitchedResultKey: nextResultKey,
      autoSwitchedToResult: true,
    }
  }
  return {
    activeTab: params.activeTab,
    narrowPane: params.narrowPane,
    lastAutoSwitchedResultKey: params.lastAutoSwitchedResultKey,
    autoSwitchedToResult: false,
  }
}

export function resolvePendingQuestionBellTransition(params: {
  readonly state: ExposureState
  readonly started: boolean
  readonly stopped: boolean
  readonly lastBellQuestionId: string | null
}): { readonly nextBellQuestionId: string | null; readonly shouldRingBell: boolean } {
  const nextId = hasActivePendingQuestion(params.state)
    ? (params.state.pendingQuestion?.id ?? null)
    : null
  if (nextId === null) {
    return { nextBellQuestionId: null, shouldRingBell: false }
  }
  if (!params.started || params.stopped || params.state.readOnly === true) {
    return { nextBellQuestionId: params.lastBellQuestionId, shouldRingBell: false }
  }
  if (nextId !== params.lastBellQuestionId) {
    return { nextBellQuestionId: nextId, shouldRingBell: true }
  }
  return { nextBellQuestionId: params.lastBellQuestionId, shouldRingBell: false }
}

export function resolveNextAgentIdByDelta(
  rows: readonly { readonly agent: { readonly id: string } }[],
  selectedAgentId: string | undefined,
  delta: number,
): string | undefined {
  if (rows.length === 0) {
    return undefined
  }
  const currentIndex = rows.findIndex((row) => row.agent.id === selectedAgentId)
  const start = currentIndex === -1 ? 0 : currentIndex
  const nextIndex = Math.max(0, Math.min(rows.length - 1, start + delta))
  return rows[nextIndex]?.agent.id
}

export function syncExposureViewComponents(params: {
  readonly state: ExposureState
  readonly selectedAgent: AgentNodeView | undefined
  readonly selectedAgentId: string | undefined
  readonly unread: InspectorUnreadCounts
  readonly activeTab: InspectorTab
  readonly narrowPane: NarrowPane
  readonly focusMode: FocusMode
  readonly reloadEnabled?: boolean
  readonly railStatusNotice?: string | undefined
  readonly isStreamVisible?: boolean
  readonly showFinished?: boolean
  readonly streamVerbose: boolean
  readonly cadenceFrame: number | undefined
  readonly topStrip: TopZoneStripComponent
  readonly urgencyBand: UrgencyBandComponent
  readonly divider: VerticalDividerComponent
  readonly treePane: LineageTreePane
  readonly composerDock: ComposerDockComponent
  readonly splitInspector: InspectorPane
  readonly narrowInspector: InspectorPane
  readonly narrowTreeTabBar: InspectorTabBarComponent
  readonly bottomRail: BottomActionRailComponent
}): void {
  const { state, selectedAgent, unread } = params
  const showResultTab = hasResultTab(state)
  params.topStrip.setState(state, params.reloadEnabled)
  params.urgencyBand.setState(state)
  params.divider.invalidate()
  params.treePane.setState(state, params.selectedAgentId, params.showFinished)
  params.treePane.setCadenceFrame(params.cadenceFrame)
  params.composerDock.setState(state)
  params.composerDock.setCadenceFrame(params.cadenceFrame)
  params.splitInspector.setStreamVerbose(params.streamVerbose)
  params.narrowInspector.setStreamVerbose(params.streamVerbose)
  params.splitInspector.update(state, selectedAgent, params.activeTab, unread)
  params.narrowInspector.update(state, selectedAgent, params.activeTab, unread)
  params.narrowTreeTabBar.update(params.narrowPane, unread, showResultTab)
  params.bottomRail.setState(
    state,
    selectedAgent,
    params.focusMode,
    params.railStatusNotice,
    params.isStreamVisible,
  )
}

export function resolveInitialAgentSelection(
  state: ExposureState,
  options: { readonly hideFinished?: boolean } = {},
): string | undefined {
  const rows = buildVisibleTreeRows(state.agents, options).rows
  const leading = rows.find((row) => row.agent.isLeading)
  if (leading) {
    return leading.agent.id
  }
  return rows[0]?.agent.id
}

/**
 * Computes a deterministic revision key for the currently delivered `[5] Result`
 * so `ExposureRecordTui.updateState()` auto-switches to `[5] Result` strictly once
 * per newly delivered initial or follow-up result without overriding manual tab switches.
 */
export function resolveDeliveredResultKey(state: ExposureState): string | undefined {
  if (!hasResultTab(state)) {
    return undefined
  }
  const completion = state.completion
  if (completion === undefined || completion === null) {
    return undefined
  }
  if (completion.outcome !== 'completed' && completion.winnerProposalId === undefined) {
    return undefined
  }
  if (completion.winnerProposalId !== undefined && completion.winnerProposalId.length > 0) {
    return `proposal:${completion.winnerProposalId}`
  }
  let latestDeliverable: ChannelMessageView | undefined
  for (let i = state.channelMessages.length - 1; i >= 0; i -= 1) {
    const msg = state.channelMessages[i]
    if (msg?.deliverable !== undefined) {
      latestDeliverable = msg
      break
    }
  }
  const parts = [
    completion.winnerAgentId ?? '',
    latestDeliverable?.deliverable?.proposalId ?? '',
    latestDeliverable?.deliverable?.checkpointNumber !== undefined
      ? `cp:${String(latestDeliverable.deliverable.checkpointNumber)}`
      : '',
    latestDeliverable?.createdAt ?? '',
    completion.promotionTarget ?? '',
    completion.winnerSummary ?? '',
  ]
  if (parts.every((part) => part.length === 0)) {
    return undefined
  }
  return parts.join('|')
}

export function resolveCycledPane(params: {
  readonly state: ExposureState
  readonly isNarrow: boolean
  readonly currentNarrowPane: NarrowPane
  readonly currentActiveTab: InspectorTab
  readonly direction: 1 | -1
}): NarrowPane | undefined {
  const base = params.isNarrow ? BASE_NARROW_PANE_ORDER : BASE_INSPECTOR_TAB_ORDER
  const order: readonly NarrowPane[] = hasResultTab(params.state) ? [...base, 'result'] : base
  const current = Math.max(
    0,
    order.indexOf(params.isNarrow ? params.currentNarrowPane : params.currentActiveTab),
  )
  return order[(current + params.direction + order.length) % order.length]
}

export function dispatchComposerSubmission(
  state: ExposureState,
  actions: ExposureActions,
  payload: ComposerSubmitPayload,
): void {
  if (payload.command !== undefined && actions.onPostWhiteboardNote) {
    invokeAsyncAction(actions.onPostWhiteboardNote(payload.command, payload.message))
  } else if (actions.onSendMessage) {
    invokeAsyncAction(actions.onSendMessage(payload))
  } else if (isTerminalRunStatus(state.status) && actions.onFollowUp) {
    invokeAsyncAction(actions.onFollowUp(payload.rawInput))
  } else if (actions.onSteer) {
    const target: SteerTarget =
      payload.targetAgentId === null
        ? { scope: 'global' }
        : { scope: 'agent', agentId: payload.targetAgentId }
    invokeAsyncAction(actions.onSteer(target, payload.message))
  }
}

export function resolveEscapeAction(params: {
  readonly readOnly: boolean
  readonly source: 'composer' | 'nav'
  readonly nowMs: number
  readonly lastEscPressMs: number | null
  readonly doubleTapWindowMs: number
  readonly leadBusy: boolean
  readonly hasActiveChildren: boolean
}): {
  readonly action: 'quit' | 'stop_all' | 'interrupt_lead' | 'focus_nav' | 'none'
  readonly nextLastEscPressMs: number | null
} {
  if (params.readOnly) {
    return { action: 'quit', nextLastEscPressMs: null }
  }
  const isDoubleTap =
    params.lastEscPressMs !== null &&
    params.nowMs - params.lastEscPressMs <= params.doubleTapWindowMs
  if (isDoubleTap && params.hasActiveChildren) {
    return { action: 'stop_all', nextLastEscPressMs: params.lastEscPressMs }
  }
  if (params.leadBusy) {
    return { action: 'interrupt_lead', nextLastEscPressMs: params.nowMs }
  }
  return {
    action: params.source === 'composer' ? 'focus_nav' : 'none',
    nextLastEscPressMs: params.hasActiveChildren ? params.nowMs : null,
  }
}

export function resolveChallengeActionDecision(
  state: ExposureState,
  agent: AgentNodeView | undefined,
):
  | { readonly kind: 'challenge'; readonly agentId: string }
  | { readonly kind: 'budget_exhausted'; readonly notice: string }
  | { readonly kind: 'ignore' } {
  if (agent && canChallengeAgent(state, agent)) {
    return { kind: 'challenge', agentId: agent.id }
  }
  if (agent && isChallengeBudgetExhausted(state, agent)) {
    const liveNodes = getLiveNodeCount(state)
    return {
      kind: 'budget_exhausted',
      notice: `Budget full (${String(liveNodes)}/${String(state.maxAgents)}) for ${agent.id} — raise max_agents`,
    }
  }
  return { kind: 'ignore' }
}

export function resolveFavorActionDecision(
  state: ExposureState,
  agent: AgentNodeView | undefined,
): { readonly kind: 'favor'; readonly agentId: string } | { readonly kind: 'ignore' } {
  if (agent && canFavorAgent(state, agent)) {
    return { kind: 'favor', agentId: agent.id }
  }
  return { kind: 'ignore' }
}

export function createExposureViewportCalculators(params: {
  readonly getTotalRows: () => number
  readonly getTotalCols: () => number
  readonly getComposerRows: () => number
  readonly isUrgencyActive: () => boolean
}): {
  readonly getWorkspaceRows: () => number
  readonly getBodyRows: () => number
  readonly getTreeMinRows: () => number
} {
  const getWorkspaceRows = (): number => {
    const rows = params.getTotalRows()
    const headerRows = mastheadRows(params.getTotalCols(), rows)
    const chromeRows =
      headerRows + 1 + (params.isUrgencyActive() ? 1 : 0) + params.getComposerRows()
    return Math.max(5, rows - chromeRows)
  }
  const getBodyRows = (): number => Math.max(1, getWorkspaceRows() - 2)
  const getTreeMinRows = (): number =>
    Math.max(1, getWorkspaceRows() - (params.getTotalCols() < MEDIUM_BREAKPOINT ? 4 : 2))
  return { getWorkspaceRows, getBodyRows, getTreeMinRows }
}

export function resolveNavigationUpdateForState(params: {
  readonly nextState: ExposureState
  readonly selectedAgentId: string | undefined
  readonly activeTab: InspectorTab
  readonly narrowPane: NarrowPane
  readonly lastAutoSwitchedResultKey: string | undefined
  readonly showFinished?: boolean
}): {
  readonly selectedAgentId: string | undefined
  readonly activeTab: InspectorTab
  readonly narrowPane: NarrowPane
  readonly lastAutoSwitchedResultKey: string | undefined
  readonly autoSwitchedToResult: boolean
} {
  const { nextState } = params
  const showFinished = params.showFinished ?? shouldDefaultShowFinishedTree(nextState)
  const treeView = buildVisibleTreeRows(nextState.agents, { hideFinished: !showFinished })
  const selectedAgentId = resolveVisibleSelectedAgentId(nextState, params.selectedAgentId, treeView)
  const tabReconciled = reconcileExposureResultTabState({
    nextState,
    activeTab: params.activeTab,
    narrowPane: params.narrowPane,
    lastAutoSwitchedResultKey: params.lastAutoSwitchedResultKey,
  })
  return {
    selectedAgentId,
    ...tabReconciled,
  }
}

export function createExposureCadenceScheduler(params: {
  readonly getState: () => ExposureState
  readonly isActiveRun: () => boolean
  readonly isStarted: () => boolean
  readonly treePane: LineageTreePane
  readonly composerDock: ComposerDockComponent
  readonly splitInspector: InspectorPane
  readonly narrowInspector: InspectorPane
  readonly requestRender: () => void
  readonly intervalMs?: number
  readonly reducedMotion?: boolean
  readonly env?: Readonly<Record<string, string | undefined>>
}): ExposureCadenceScheduler {
  const reducedMotion = params.reducedMotion ?? isReducedMotionRequested(params.env)
  return new ExposureCadenceScheduler({
    intervalMs: params.intervalMs ?? EXPOSURE_CADENCE_INTERVAL_MS,
    reducedMotion,
    shouldRun: () => params.isActiveRun() && hasRunningWorkers(params.getState()),
    onTick: (frame) => {
      const treeChanged = params.treePane.setCadenceFrame(frame)
      const composerChanged =
        params.composerDock.setCadenceFrame(frame) || params.composerDock.refreshLiveClock()
      const splitChanged = params.splitInspector.refreshLiveActivity()
      const narrowChanged = params.narrowInspector.refreshLiveActivity()
      if (params.isStarted() && (treeChanged || composerChanged || splitChanged || narrowChanged)) {
        params.requestRender()
      }
    },
    onStop: () => {
      const treeChanged = params.treePane.setCadenceFrame(undefined)
      const composerChanged = params.composerDock.setCadenceFrame(undefined)
      if (params.isStarted() && (treeChanged || composerChanged)) {
        params.requestRender()
      }
    },
  })
}

export function computeInitialExposureNavigation(params: {
  readonly state: ExposureState
  readonly initialTab?: InspectorTab
  readonly initialNarrowPane?: NarrowPane
}): {
  readonly resultAvailable: boolean
  readonly activeTab: InspectorTab
  readonly narrowPane: NarrowPane
  readonly focusMode: FocusMode
  readonly selectedAgentId: string | undefined
  readonly seenCounts: { channel: number; findings: number; deadEnds: number; stream: number }
} {
  const { state } = params
  const resultAvailable = hasResultTab(state)
  const isReadOnly = state.readOnly === true
  const landOnResult = resultAvailable && (isReadOnly || isTerminalRunStatus(state.status))
  const activeTab = params.initialTab ?? (landOnResult ? 'result' : 'channel')
  const narrowPane =
    params.initialNarrowPane ?? (landOnResult ? 'result' : isReadOnly ? 'tree' : 'channel')
  const focusMode: FocusMode = isReadOnly ? 'nav' : 'composer'
  const selectedAgentId = resolveInitialAgentSelection(state, {
    hideFinished: !shouldDefaultShowFinishedTree(state),
  })
  const seedAllSeen = isReadOnly || isTerminalRunStatus(state.status)

  return {
    resultAvailable,
    activeTab,
    narrowPane,
    focusMode,
    selectedAgentId,
    seenCounts: {
      channel: seedAllSeen || activeTab === 'channel' ? state.channelMessages.length : 0,
      findings: seedAllSeen || activeTab === 'findings' ? state.findings.length : 0,
      deadEnds: seedAllSeen || activeTab === 'dead-ends' ? state.deadEnds.length : 0,
      stream: seedAllSeen || activeTab === 'stream' ? state.streamEntries.length : 0,
    },
  }
}
