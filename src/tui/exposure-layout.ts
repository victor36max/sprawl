import {
  type Component,
  decodePrintableKey,
  HStack,
  isKeyRelease,
  Key,
  type KeyId,
  matchesKey,
  type MouseRegion,
  VStack,
} from '@earendil-works/pi-tui'
import type { ComposerDockComponent } from './composer-dock'
import type { InspectorPane } from './inspector'
import type { LineageTreePane } from './lineage-tree'
import { DismissableVStack } from './mouse-hit'
import type {
  BottomActionRailComponent,
  PruneConfirmBarComponent,
  ReturnToLauncherConfirmBarComponent,
} from './prompts'
import type {
  TopZoneStripComponent,
  UrgencyBandComponent,
  VerticalDividerComponent,
} from './top-strip'
import {
  type ExposureState,
  hasResultTab,
  MEDIUM_BREAKPOINT,
  type NarrowPane,
  WIDE_BREAKPOINT,
} from './types'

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
      { component: topStrip, basis: 1, minSize: 1, maxSize: 1 },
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
  readonly onExpand: () => void
  readonly onConfig: () => void
  readonly onToggleStreamVerbose: () => void
  readonly onReturnToLauncher: () => void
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
    case 'f':
    case 's':
      if (handlers.isComposerVisible) {
        handlers.onFocusComposer()
      }
      return
    case 'p':
      handlers.onPrune()
      return
    case 'x':
      handlers.onExpand()
      return
    case 'c':
      handlers.onConfig()
      return
    case 'v':
      if (handlers.isStreamVisible) {
        handlers.onToggleStreamVerbose()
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
