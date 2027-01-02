import {
  type Component,
  decodePrintableKey,
  type Focusable,
  isKeyRelease,
  Key,
  matchesKey,
  MouseRegion,
  ProcessTerminal,
  ScrollView,
  type Terminal,
  truncateToWidth,
  TuiAltScreen,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  VStack,
  visibleWidth,
} from '@earendil-works/pi-tui'
import type { ConfigFile, ConfigScope, ThemeMode } from '@/config/index'
import type { DiscoverModelsFn } from './harness-pool-submenu'
import { type ConfiguratorFocusZone, RunConfiguratorPane } from './launcher-configurator'
import {
  isFollowUpEligibleRunStatus,
  isResumableRunStatus,
  type LauncherAction,
  type LauncherDraftConfig,
  type LauncherTab,
  type RecentRunItem,
} from './launcher-types'
import {
  alignLeftRightWithHits,
  findHitAt,
  type HitSegment,
  type HitSpan,
  isLeftClick,
  joinHitSegments,
  mouseHandled,
} from './mouse-hit'
import { ResumePickerPane } from './resume-picker'
import {
  createExposureTheme,
  type ExposureAppearance,
  type ExposureTheme,
  type ExposureThemeMode,
  type ExposureThemeOptions,
} from './theme'
import { resolveInitialAppearanceForAutoMode, TerminalThemeController } from './theme-detect'
import {
  formatTopBarUpdateBadge,
  mastheadRows,
  renderMasthead,
  selectMastheadTopRight,
} from './top-strip'
import {
  areUpdateNoticesEqual,
  resolveViewportBreakpoint,
  type RunMode,
  type UpdateNoticeView,
} from './types'
import { VirtualTerminal } from './virtual-terminal'

export interface ExposureLauncherOptions {
  readonly draft: LauncherDraftConfig
  readonly recentRuns: readonly RecentRunItem[]
  readonly workspaceLabel: string
  readonly workspaceMode: RunMode
  readonly initialTab?: LauncherTab
  readonly terminal?: Terminal
  readonly themeOptions?: ExposureThemeOptions
  readonly initialDetectedAppearance?: ExposureAppearance
  readonly logDirectory?: string
  readonly onSaveDefaults: (
    configFile: ConfigFile,
    scope: ConfigScope,
  ) => string | void | Promise<string | void>
  readonly onPersistTheme?: (theme: ThemeMode) => string | void | Promise<string | void>
  readonly discoverModels?: DiscoverModelsFn
  readonly updateNotice?: UpdateNoticeView | null
  readonly onAction?: (action: LauncherAction) => void
}

interface LauncherBottomRailState {
  readonly activeTab: LauncherTab
  readonly focusZone: ConfiguratorFocusZone
  readonly hasActiveSubmenu: boolean
  readonly canLaunch: boolean
  readonly canResume: boolean
  readonly canFollowUp: boolean
  readonly followUpInputOpen: boolean
  readonly canInspect: boolean
}

class LauncherTopStripComponent implements Component {
  private readonly theme: ExposureTheme
  private readonly workspaceLabel: string
  private readonly workspaceMode: RunMode
  private readonly detectedCount: number
  private readonly getViewportRows: () => number
  private updateNotice: UpdateNoticeView | null
  private reloadEnabled: boolean
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    theme: ExposureTheme,
    workspaceLabel: string,
    workspaceMode: RunMode,
    detectedCount: number,
    getViewportRows: () => number,
    updateNotice: UpdateNoticeView | null = null,
    reloadEnabled = false,
  ) {
    this.getViewportRows = getViewportRows
    this.theme = theme
    this.workspaceLabel = workspaceLabel
    this.workspaceMode = workspaceMode
    this.detectedCount = detectedCount
    this.updateNotice = updateNotice
    this.reloadEnabled = reloadEnabled
  }

  setUpdateNotice(notice: UpdateNoticeView | null): void {
    if (areUpdateNoticesEqual(this.updateNotice, notice)) {
      return
    }
    this.updateNotice = notice
    this.invalidate()
  }

  setReloadEnabled(enabled: boolean): void {
    if (this.reloadEnabled === enabled) {
      return
    }
    this.reloadEnabled = enabled
    this.invalidate()
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const rows = mastheadRows(safeWidth, this.getViewportRows())
    if (this.cachedLines?.length === rows && this.cachedWidth === safeWidth) {
      return this.cachedLines
    }
    const { theme } = this
    const breakpoint = resolveViewportBreakpoint(safeWidth)
    const modeLabel = this.workspaceMode === 'repo' ? 'REPO' : 'NON-REPO'
    const fullBadge = formatTopBarUpdateBadge(this.updateNotice, theme, 'full', this.reloadEnabled)
    const compactBadge = formatTopBarUpdateBadge(
      this.updateNotice,
      theme,
      'compact',
      this.reloadEnabled,
    )

    const title = theme.style('LAUNCHER', breakpoint === 'narrow' ? 'Z8' : 'Z10', undefined, {
      bold: breakpoint === 'wide',
    })
    const topRight = rows === 3 ? selectMastheadTopRight(safeWidth, fullBadge, compactBadge) : ''
    let right: string
    if (rows === 3) {
      if (breakpoint === 'medium') {
        right = `${theme.style(modeLabel, 'Z8')}  ${theme.style(`CLIs ${String(this.detectedCount)}`, 'Z10', undefined, { bold: true })}  ${theme.style(this.workspaceLabel, 'Z9')} `
      } else {
        right = `${theme.style('MODE', 'Z8')} ${theme.style(modeLabel, 'Z10', undefined, { bold: true })}   ${theme.style('HARNESSES', 'Z8')} ${theme.style(String(this.detectedCount), 'Z10', undefined, { bold: true })}   ${theme.style(this.workspaceLabel, 'Z9')} `
      }
    } else if (breakpoint === 'narrow') {
      const badgePrefix = compactBadge.length > 0 ? `${compactBadge} ` : ''
      right = `${badgePrefix}${theme.style(modeLabel, 'Z9')} ${theme.style(`CLIs:${String(this.detectedCount)}`, 'Z10', undefined, { bold: true })} `
    } else if (breakpoint === 'medium') {
      const buildMediumRight = (badge: string): string => {
        const badgePrefix = badge.length > 0 ? `${badge}  ` : ''
        return `${badgePrefix}${theme.style(modeLabel, 'Z8')}  ${theme.style(`CLIs ${String(this.detectedCount)}`, 'Z10', undefined, { bold: true })}  ${theme.style(this.workspaceLabel, 'Z9')} `
      }
      const budget = safeWidth - visibleWidth(` SPRAWL · ${title} `)
      const fullRight = buildMediumRight(fullBadge)
      right =
        fullBadge.length > 0 && visibleWidth(fullRight) > budget
          ? buildMediumRight(compactBadge)
          : fullRight
      right = truncateToWidth(right, budget, '…')
    } else {
      const buildWideRight = (badge: string): string => {
        const badgePrefix = badge.length > 0 ? `${badge}   ` : ''
        return `${badgePrefix}${theme.style('MODE', 'Z8')} ${theme.style(modeLabel, 'Z10', undefined, { bold: true })}   ${theme.style('HARNESSES', 'Z8')} ${theme.style(String(this.detectedCount), 'Z10', undefined, { bold: true })}   ${theme.style(this.workspaceLabel, 'Z9')} `
      }
      const budget = safeWidth - visibleWidth(` SPRAWL · ${title} `)
      const fullRight = buildWideRight(fullBadge)
      right =
        fullBadge.length > 0 && visibleWidth(fullRight) > budget
          ? buildWideRight(compactBadge)
          : fullRight
      right = truncateToWidth(right, budget, '…')
    }

    this.cachedWidth = safeWidth
    this.cachedLines = renderMasthead(theme, safeWidth, rows, title, right, '', topRight)
    return this.cachedLines
  }
}

class LauncherTabBarComponent implements Component {
  private activeTab: LauncherTab
  private recentCount: number
  private readonly theme: ExposureTheme
  private tabRanges: Array<{
    readonly tab: LauncherTab
    readonly start: number
    readonly end: number
  }> = []
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(activeTab: LauncherTab, recentCount: number, theme: ExposureTheme) {
    this.activeTab = activeTab
    this.recentCount = recentCount
    this.theme = theme
  }

  update(activeTab: LauncherTab, recentCount: number): void {
    if (this.activeTab === activeTab && this.recentCount === recentCount) {
      return
    }
    this.activeTab = activeTab
    this.recentCount = recentCount
    this.invalidate()
  }

  tabAtColumn(col: number): LauncherTab | undefined {
    for (const range of this.tabRanges) {
      if (col >= range.start && col < range.end) {
        return range.tab
      }
    }
    return undefined
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    if (this.cachedLines !== undefined && this.cachedWidth === safeWidth) {
      return this.cachedLines
    }
    const { theme } = this
    const tabs: Array<{ readonly tab: LauncherTab; readonly label: string }> = [
      { tab: 'new-run', label: '[1] New Run' },
      { tab: 'recent-runs', label: `[2] Recent Runs (${String(this.recentCount)})` },
    ]

    const labelParts: string[] = [' ']
    const underlineParts: string[] = [theme.style('─', 'Z5')]
    this.tabRanges = []
    let cursor = 1

    for (const entry of tabs) {
      const active = entry.tab === this.activeTab
      const cellWidth = visibleWidth(entry.label)
      this.tabRanges.push({ tab: entry.tab, start: cursor, end: cursor + cellWidth })
      labelParts.push(
        active
          ? theme.style(entry.label, 'Z10', undefined, { bold: true })
          : theme.style(entry.label, 'Z8'),
      )
      underlineParts.push(
        active
          ? theme.style('━'.repeat(cellWidth), 'FILTRATION', undefined, { bold: true })
          : theme.style('─'.repeat(cellWidth), 'Z5'),
      )
      labelParts.push('   ')
      underlineParts.push(theme.style('───', 'Z5'))
      cursor += cellWidth + 3
    }

    const switchHint =
      safeWidth >= 70
        ? theme.style('[Alt+1/2] Switch View ', 'Z8')
        : safeWidth >= 46
          ? theme.style('Alt+1/2 ', 'Z8')
          : ''
    const row1 = theme.alignLeftRight(labelParts.join(''), switchHint, safeWidth, 'Z1')
    const remainingRule = Math.max(0, safeWidth - cursor)
    const row2 = theme.paintLine(
      `${underlineParts.join('')}${theme.style('─'.repeat(remainingRule), 'Z5')}`,
      safeWidth,
      'Z1',
    )

    this.cachedWidth = safeWidth
    this.cachedLines = [row1, row2]
    return this.cachedLines
  }
}

type LauncherBottomRailAction =
  | 'launch'
  | 'toggle-focus'
  | 'submenu-back'
  | 'recent-runs'
  | 'send-follow-up'
  | 'cancel-follow-up'
  | 'resume'
  | 'follow-up'
  | 'inspect'
  | 'new-run'
  | 'quit'

class LauncherBottomRailComponent implements Component {
  private railState: LauncherBottomRailState
  private readonly theme: ExposureTheme
  private readonly onAction: ((action: LauncherBottomRailAction) => void) | undefined
  private hitSpans: readonly HitSpan<LauncherBottomRailAction>[] = []
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    initialState: LauncherBottomRailState,
    theme: ExposureTheme,
    onAction?: (action: LauncherBottomRailAction) => void,
  ) {
    this.railState = initialState
    this.theme = theme
    this.onAction = onAction
  }

  update(nextState: LauncherBottomRailState): void {
    if (
      this.railState.activeTab === nextState.activeTab &&
      this.railState.focusZone === nextState.focusZone &&
      this.railState.hasActiveSubmenu === nextState.hasActiveSubmenu &&
      this.railState.canLaunch === nextState.canLaunch &&
      this.railState.canResume === nextState.canResume &&
      this.railState.canFollowUp === nextState.canFollowUp &&
      this.railState.followUpInputOpen === nextState.followUpInputOpen &&
      this.railState.canInspect === nextState.canInspect
    ) {
      return
    }
    this.railState = nextState
    this.invalidate()
  }

  getActionAtColumn(col: number): LauncherBottomRailAction | undefined {
    return findHitAt(this.hitSpans, col, 0)
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!isLeftClick(event) || event.y !== 0) {
      return undefined
    }
    const action = this.getActionAtColumn(event.x)
    if (!action) {
      return undefined
    }
    this.onAction?.(action)
    return mouseHandled()
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    if (this.cachedLines !== undefined && this.cachedWidth === safeWidth) {
      return this.cachedLines
    }
    const { theme, railState } = this
    const breakpoint = resolveViewportBreakpoint(safeWidth)
    const sep = theme.style(' · ', 'Z6')

    const actionSeg = (
      key: string,
      label: string,
      enabled: boolean,
      hitId: LauncherBottomRailAction,
      primary = false,
    ): HitSegment<LauncherBottomRailAction> => ({
      text: `${theme.hotkey(key, enabled)} ${theme.style(label, enabled ? (primary ? 'Z10' : 'Z9') : 'Z7', undefined, { bold: enabled && primary })}`,
      hitId,
      enabled,
    })

    const neutralSeg = (
      key: string,
      label: string,
      hitId?: LauncherBottomRailAction,
    ): HitSegment<LauncherBottomRailAction> => ({
      text: `${theme.style(key, 'Z10', undefined, { bold: true })} ${theme.style(label, 'Z8')}`,
      ...(hitId !== undefined ? { hitId } : {}),
    })

    const rightSegs: readonly HitSegment<LauncherBottomRailAction>[] = [
      neutralSeg('^C', 'Quit', 'quit'),
      { text: ' ' },
    ]
    const rightWidth = rightSegs.reduce((sum, seg) => sum + visibleWidth(seg.text), 0)

    let leftSegs: HitSegment<LauncherBottomRailAction>[]
    if (railState.activeTab === 'new-run') {
      const launchKey = railState.focusZone === 'prompt' ? 'Enter/^R' : '^R'
      const navSeg = railState.hasActiveSubmenu
        ? neutralSeg('Esc', 'Back', 'submenu-back')
        : neutralSeg('Tab', railState.focusZone === 'prompt' ? 'Config' : 'Prompt', 'toggle-focus')
      if (breakpoint === 'narrow') {
        leftSegs = joinHitSegments(
          [actionSeg('^R', 'Run', railState.canLaunch, 'launch', true), navSeg],
          sep,
          ' ',
        )
      } else {
        const recentRunsSeg = neutralSeg('Alt+2', 'Recent Runs', 'recent-runs')
        const fullLeftSegs = joinHitSegments(
          [
            actionSeg(launchKey, 'Launch Run', railState.canLaunch, 'launch', true),
            navSeg,
            recentRunsSeg,
          ],
          sep,
          ' ',
        )
        const fullWidth = fullLeftSegs.reduce((sum, seg) => sum + visibleWidth(seg.text), 0)
        leftSegs =
          fullWidth + rightWidth + 1 <= safeWidth
            ? fullLeftSegs
            : joinHitSegments(
                [
                  actionSeg(launchKey, 'Launch', railState.canLaunch, 'launch', true),
                  navSeg,
                  recentRunsSeg,
                ],
                sep,
                ' ',
              )
      }
    } else if (railState.followUpInputOpen) {
      leftSegs = joinHitSegments(
        [
          actionSeg('Enter', 'Send Follow-Up', true, 'send-follow-up', true),
          neutralSeg('Esc', 'Cancel', 'cancel-follow-up'),
        ],
        sep,
        ' ',
      )
    } else if (railState.canResume) {
      leftSegs = joinHitSegments(
        breakpoint === 'narrow'
          ? [
              actionSeg('Enter', 'Resume', true, 'resume', true),
              actionSeg('i', 'Inspect', railState.canInspect, 'inspect'),
              neutralSeg('1', 'New', 'new-run'),
            ]
          : [
              neutralSeg('j/k', 'Select'),
              actionSeg('Enter', 'Resume', true, 'resume', true),
              actionSeg('i', 'Inspect', railState.canInspect, 'inspect'),
              neutralSeg('1', 'New Run', 'new-run'),
            ],
        sep,
        ' ',
      )
    } else if (railState.canFollowUp) {
      leftSegs = joinHitSegments(
        breakpoint === 'narrow'
          ? [
              actionSeg('f', 'Follow up', true, 'follow-up', true),
              actionSeg('i', 'Inspect', railState.canInspect, 'inspect'),
              neutralSeg('1', 'New', 'new-run'),
            ]
          : [
              neutralSeg('j/k', 'Select'),
              actionSeg('f', 'Follow up a0', true, 'follow-up', true),
              actionSeg('Enter/i', 'Inspect', railState.canInspect, 'inspect'),
              neutralSeg('1', 'New Run', 'new-run'),
            ],
        sep,
        ' ',
      )
    } else if (railState.canInspect) {
      leftSegs = joinHitSegments(
        breakpoint === 'narrow'
          ? [
              actionSeg('Enter/i', 'Inspect', true, 'inspect', true),
              neutralSeg('1', 'New', 'new-run'),
            ]
          : [
              neutralSeg('j/k', 'Select'),
              actionSeg('Enter/i', 'Inspect', true, 'inspect', true),
              neutralSeg('1', 'New Run', 'new-run'),
            ],
        sep,
        ' ',
      )
    } else {
      leftSegs = joinHitSegments(
        [
          neutralSeg(
            'Enter/1',
            breakpoint === 'narrow' ? 'New Run' : 'New Run Configurator',
            'new-run',
          ),
        ],
        sep,
        ' ',
      )
    }

    const { line, hits } = alignLeftRightWithHits({
      theme,
      left: leftSegs,
      right: rightSegs,
      width: safeWidth,
      bgToken: 'Z2',
      row: 0,
    })
    this.hitSpans = hits
    this.cachedWidth = safeWidth
    this.cachedLines = [line]
    return this.cachedLines
  }
}

class LauncherInputRouter implements Component, Focusable {
  readonly capturesViewportInput = true
  private isFocused = false
  private readonly onFocusChange: (focused: boolean) => void
  private readonly onKey: (data: string) => void

  constructor(onFocusChange: (focused: boolean) => void, onKey: (data: string) => void) {
    this.onFocusChange = onFocusChange
    this.onKey = onKey
  }

  get focused(): boolean {
    return this.isFocused
  }

  set focused(value: boolean) {
    if (this.isFocused === value) {
      return
    }
    this.isFocused = value
    this.onFocusChange(value)
  }

  handleInput(data: string): void {
    this.onKey(data)
  }

  invalidate(): void {}

  render(_width: number): readonly string[] {
    return []
  }
}

export class ExposureLauncherTui {
  readonly terminal: Terminal
  readonly tui: TuiAltScreen
  readonly theme: ExposureTheme
  readonly configurator: RunConfiguratorPane
  readonly configuratorScrollView: ScrollView
  readonly resumePicker: ResumePickerPane
  readonly resumePickerScrollView: ScrollView

  private activeTab: LauncherTab
  private updateNotice: UpdateNoticeView | null
  private readonly recentCount: number
  private readonly topStrip: LauncherTopStripComponent
  private readonly tabBar: LauncherTabBarComponent
  private readonly bottomRail: LauncherBottomRailComponent
  private readonly inputRouter: LauncherInputRouter
  private readonly layoutRoot: VStack
  private readonly themeController: TerminalThemeController
  private readonly onAction: ((action: LauncherAction) => void) | undefined
  private readonly discoveryAbortController = new AbortController()

  private removeInputListener: (() => void) | undefined
  private overrideViewportWidth: number | undefined
  private overrideViewportHeight: number | undefined
  private started = false
  private pendingRevealFollowUp = false
  private resolvedAction: LauncherAction | undefined
  private pendingResolve: ((action: LauncherAction) => void) | undefined

  constructor(options: ExposureLauncherOptions) {
    this.terminal = options.terminal ?? new ProcessTerminal()
    const effectiveThemeOptions: ExposureThemeOptions =
      options.themeOptions?.appearance !== undefined || options.themeOptions?.mode !== undefined
        ? options.themeOptions
        : {
            ...options.themeOptions,
            mode: options.draft.theme,
          }
    const initialAppearance = resolveInitialAppearanceForAutoMode(
      effectiveThemeOptions,
      options.initialDetectedAppearance,
    )
    this.theme = createExposureTheme({
      ...effectiveThemeOptions,
      appearance: initialAppearance,
    })
    this.activeTab = options.initialTab ?? 'new-run'
    this.updateNotice = options.updateNotice ?? null
    this.recentCount = options.recentRuns.length
    this.onAction = options.onAction

    this.tui = new TuiAltScreen(this.terminal, false, options.logDirectory, {
      mouse: true,
    })

    const getViewportRows = (): number => this.overrideViewportHeight ?? this.terminal.rows
    const getMinRows = (): number => {
      const width = this.overrideViewportWidth ?? this.terminal.columns
      const rows = getViewportRows()
      // The tab bar takes two rows and the bottom rail takes one.
      return Math.max(5, rows - mastheadRows(width, rows) - 3)
    }
    this.topStrip = new LauncherTopStripComponent(
      this.theme,
      options.workspaceLabel,
      options.workspaceMode,
      options.draft.detectedHarnesses.length,
      getViewportRows,
      this.updateNotice,
    )
    this.tabBar = new LauncherTabBarComponent(this.activeTab, options.recentRuns.length, this.theme)
    const clickableTabBar = new MouseRegion(this.tabBar, (event) => {
      if (event.button !== 'left' || event.type !== 'click') {
        return undefined
      }
      const tab = this.tabBar.tabAtColumn(event.x)
      if (tab) {
        this.tui.resetTextSelection()
        this.selectTab(tab)
        return { handled: true, render: true }
      }
      return undefined
    })

    this.configurator = new RunConfiguratorPane(this.tui, options.draft, this.theme, {
      onLaunch: (payload) => {
        this.complete({ kind: 'launch', ...payload })
      },
      onSaveDefaults: (configFile, scope) => options.onSaveDefaults(configFile, scope),
      onThemeChange: (mode) => {
        this.setThemePreference(mode)
      },
      ...(options.onPersistTheme !== undefined ? { onPersistTheme: options.onPersistTheme } : {}),
      signal: this.discoveryAbortController.signal,
      ...(options.discoverModels !== undefined ? { discoverModels: options.discoverModels } : {}),
      onFocusZoneChanged: (zone) => {
        this.syncTopStrip()
        this.syncConfiguratorScroll(zone)
      },
      getMinRows,
      onStateChanged: () => {
        this.syncBottomRail()
        if (this.started) {
          this.tui.requestRender()
        }
      },
    })

    this.configuratorScrollView = new ScrollView(this.configurator, {
      follow: 'none',
      primary: true,
      overscroll: 'contain',
      scrollbar: 'auto',
      scrollbarTrackStyle: (text: string) => this.theme.style(text, 'Z5'),
      scrollbarThumbStyle: (text: string) => this.theme.style(text, 'Z8'),
    })

    this.resumePicker = new ResumePickerPane(options.recentRuns, this.theme, {
      onResume: (run) => {
        this.complete({ kind: 'resume', runId: run.id })
      },
      onFollowUp: (run, prompt) => {
        this.complete({ kind: 'follow-up', runId: run.id, prompt })
      },
      onInspect: (run) => {
        this.complete({ kind: 'inspect', runId: run.id })
      },
      onStartNewRun: () => {
        this.selectTab('new-run')
      },
      onSelectionChange: () => {
        this.tui.resetTextSelection()
        this.syncBottomRail()
        if (this.started) {
          this.tui.requestRender()
        }
      },
      onFollowUpModeChanged: (open) => {
        this.resumePicker.focused = this.inputRouter.focused && this.activeTab === 'recent-runs'
        this.syncBottomRail()
        if (open) {
          this.pendingRevealFollowUp = true
          if (this.started) {
            this.revealResumePickerFollowUp()
            this.tui.requestRender()
          }
        } else {
          this.pendingRevealFollowUp = false
          if (this.started) {
            this.tui.requestRender()
          }
        }
      },
      getMinRows,
    })

    this.resumePickerScrollView = new ScrollView(this.resumePicker, {
      follow: 'none',
      primary: false,
      overscroll: 'contain',
      scrollbar: 'auto',
      scrollbarTrackStyle: (text: string) => this.theme.style(text, 'Z5'),
      scrollbarThumbStyle: (text: string) => this.theme.style(text, 'Z8'),
    })

    this.bottomRail = new LauncherBottomRailComponent(
      this.computeBottomRailState(),
      this.theme,
      (action) => {
        this.handleBottomRailAction(action)
      },
    )
    this.syncTopStrip()
    this.inputRouter = new LauncherInputRouter(
      (focused) => {
        this.configurator.focused = focused && this.activeTab === 'new-run'
        this.resumePicker.focused = focused && this.activeTab === 'recent-runs'
      },
      (data) => {
        this.handleInput(data)
      },
    )

    const bodyStack = new VStack([
      {
        component: this.configuratorScrollView,
        basis: 0,
        grow: 1,
        minSize: 5,
        visible: () => this.activeTab === 'new-run',
      },
      {
        component: this.resumePickerScrollView,
        basis: 0,
        grow: 1,
        minSize: 5,
        visible: () => this.activeTab === 'recent-runs',
      },
    ])

    this.layoutRoot = new VStack([
      { component: this.topStrip, basis: 'auto', shrink: 0 },
      { component: clickableTabBar, basis: 2, minSize: 2, maxSize: 2 },
      { component: bodyStack, basis: 0, grow: 1, minSize: 5 },
      { component: this.bottomRail, basis: 1, minSize: 1, maxSize: 1 },
    ])

    this.tui.addChild(this.inputRouter)
    this.tui.setLayoutRoot(this.layoutRoot)
    this.tui.setFocus(this.inputRouter)

    this.themeController = new TerminalThemeController({
      tui: this.tui,
      theme: this.theme,
      themeOptions: effectiveThemeOptions,
      ...(options.initialDetectedAppearance !== undefined
        ? { initialDetectedAppearance: options.initialDetectedAppearance }
        : {}),
      onAppearanceChange: () => {
        this.handleThemeAppearanceChanged()
      },
    })
  }

  private computeBottomRailState(): LauncherBottomRailState {
    const selectedRun = this.resumePicker.getSelectedRun()
    return {
      activeTab: this.activeTab,
      focusZone: this.configurator.getFocusZone(),
      hasActiveSubmenu: this.configurator.hasActiveSubmenu(),
      canLaunch: this.configurator.canLaunch(),
      canResume: selectedRun !== undefined && isResumableRunStatus(selectedRun.status),
      canFollowUp: selectedRun !== undefined && isFollowUpEligibleRunStatus(selectedRun.status),
      followUpInputOpen: this.resumePicker.isFollowUpInputOpen(),
      canInspect: selectedRun !== undefined,
    }
  }

  private isReloadHotkeyEnabled(): boolean {
    const inTextEntry =
      (this.activeTab === 'new-run' && this.configurator.isTextInputActive()) ||
      (this.activeTab === 'recent-runs' && this.resumePicker.isFollowUpInputOpen())
    const inModalOrSubmenu = this.activeTab === 'new-run' && this.configurator.hasActiveSubmenu()
    return !inTextEntry && !inModalOrSubmenu
  }

  private syncTopStrip(): void {
    this.topStrip.setReloadEnabled(this.isReloadHotkeyEnabled())
  }

  private syncBottomRail(): void {
    this.syncTopStrip()
    this.bottomRail.update(this.computeBottomRailState())
  }

  private syncConfiguratorScroll(zone: ConfiguratorFocusZone): void {
    if (zone === 'prompt') {
      this.configuratorScrollView.scrollToStart()
      return
    }
    const startRow = this.configurator.getStackedSettingsStartRow()
    if (startRow > 0) {
      this.configuratorScrollView.scrollTo(startRow)
    }
  }

  private revealResumePickerFollowUp(): void {
    const viewportHeight = this.resumePickerScrollView.viewportHeight
    if (viewportHeight > 0) {
      const contentWidth = this.resumePickerScrollView.getContentWidth(this.terminal.columns)
      const contentHeight = this.resumePicker.render(contentWidth).length
      this.resumePickerScrollView.updateLayout(contentHeight, viewportHeight, () => {
        if (this.started) {
          this.tui.requestRender()
        }
      })
    }
    this.resumePickerScrollView.scrollToEnd()
    this.pendingRevealFollowUp = false
  }

  getActiveTab(): LauncherTab {
    return this.activeTab
  }

  getUpdateNotice(): UpdateNoticeView | null {
    return this.updateNotice
  }

  setUpdateNotice(notice: UpdateNoticeView | null): void {
    this.updateNotice = notice
    this.topStrip.setUpdateNotice(notice)
    if (this.started) {
      this.tui.requestRender()
    }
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
    this.configurator.invalidate()
    this.resumePicker.invalidate()
    if (this.started) {
      this.tui.requestRender()
    }
  }

  selectTab(tab: LauncherTab): void {
    if (this.activeTab === tab) {
      return
    }
    this.activeTab = tab
    if (tab !== 'recent-runs') {
      this.resumePicker.closeFollowUpPrompt()
    }
    this.tabBar.update(tab, this.recentCount)
    this.syncBottomRail()
    if (this.started) {
      this.tui.setFocus(this.inputRouter)
    }
    this.configurator.focused = this.inputRouter.focused && tab === 'new-run'
    this.resumePicker.focused = this.inputRouter.focused && tab === 'recent-runs'
    if (this.started) {
      this.tui.requestRender()
    }
  }

  start(): void {
    if (this.started) {
      return
    }
    this.started = true
    this.removeInputListener = this.tui.addInputListener((data) => {
      if (!isKeyRelease(data) && matchesKey(data, Key.ctrl('c'))) {
        this.complete({ kind: 'quit' })
        return { consume: true }
      }
      return undefined
    })
    this.terminal.setTitle('sprawl · launcher')
    this.tui.start()
    this.themeController.start()
    this.tui.setFocus(this.inputRouter)
    this.configurator.focused = this.activeTab === 'new-run'
    this.resumePicker.focused = this.activeTab === 'recent-runs'
    this.tui.renderNow()
    if (this.pendingRevealFollowUp) {
      this.revealResumePickerFollowUp()
      this.tui.renderNow()
    }
  }

  stop(): void {
    this.discoveryAbortController.abort()
    this.configurator.dispose()
    this.themeController.stop()
    if (!this.started) {
      return
    }
    this.started = false
    this.removeInputListener?.()
    this.removeInputListener = undefined
    // Per @earendil-works/pi-tui TuiAltScreen.afterTerminalStop, preserveScreen: true leaves the
    // main screen clean (exits alt-screen without dumping the static launcher document into
    // scrollback — designed for handing off to another TUI or exiting cleanly).
    this.tui.stop({ preserveScreen: true })
  }

  run(): Promise<LauncherAction> {
    if (this.resolvedAction !== undefined) {
      return Promise.resolve(this.resolvedAction)
    }
    return new Promise<LauncherAction>((resolve) => {
      this.pendingResolve = resolve
      this.start()
    })
  }

  renderFrame(width: number, height = 34): readonly string[] {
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
    this.configurator.invalidate()
    this.resumePicker.invalidate()
    try {
      tempTui.setLayoutRoot(this.layoutRoot)
      tempTui.start()
      tempTui.renderNow()
      if (this.pendingRevealFollowUp) {
        this.pendingRevealFollowUp = false
        this.resumePickerScrollView.scrollToEnd()
        tempTui.renderNow()
      }
      const lines = tempTui.getScreenLines()
      tempTui.stop({ preserveScreen: true })
      return lines
    } finally {
      this.overrideViewportWidth = undefined
      this.overrideViewportHeight = undefined
      this.configurator.invalidate()
      this.resumePicker.invalidate()
    }
  }

  private handleBottomRailAction(action: LauncherBottomRailAction): void {
    this.tui.resetTextSelection()
    switch (action) {
      case 'launch':
        if (this.activeTab === 'new-run' && this.configurator.canLaunch()) {
          this.configurator.attemptLaunch()
        }
        return
      case 'toggle-focus':
        if (this.activeTab === 'new-run' && !this.configurator.hasActiveSubmenu()) {
          this.configurator.setFocusZone(
            this.configurator.getFocusZone() === 'prompt' ? 'settings' : 'prompt',
          )
        }
        return
      case 'submenu-back':
        if (this.activeTab === 'new-run' && this.configurator.hasActiveSubmenu()) {
          this.configurator.handleInput('\u001b')
          this.syncBottomRail()
        }
        return
      case 'recent-runs':
        this.selectTab('recent-runs')
        return
      case 'send-follow-up':
        if (this.activeTab === 'recent-runs' && this.resumePicker.isFollowUpInputOpen()) {
          this.resumePicker.handleInput('\r')
        }
        return
      case 'cancel-follow-up':
        if (this.activeTab === 'recent-runs' && this.resumePicker.isFollowUpInputOpen()) {
          this.resumePicker.closeFollowUpPrompt()
        }
        return
      case 'resume': {
        const selected = this.resumePicker.getSelectedRun()
        if (selected && isResumableRunStatus(selected.status)) {
          this.complete({ kind: 'resume', runId: selected.id })
        }
        return
      }
      case 'follow-up':
        if (this.activeTab === 'recent-runs') {
          this.resumePicker.openFollowUpPrompt()
        }
        return
      case 'inspect': {
        const selected = this.resumePicker.getSelectedRun()
        if (selected) {
          this.complete({ kind: 'inspect', runId: selected.id })
        }
        return
      }
      case 'new-run':
        this.selectTab('new-run')
        return
      case 'quit':
        this.complete({ kind: 'quit' })
        return
    }
  }

  private complete(action: LauncherAction): void {
    if (this.resolvedAction !== undefined) {
      return
    }
    this.resolvedAction = action
    this.stop()
    this.onAction?.(action)
    this.pendingResolve?.(action)
    this.pendingResolve = undefined
  }

  private handleInput(data: string): void {
    if (matchesKey(data, Key.alt('1'))) {
      this.selectTab('new-run')
      return
    }
    if (matchesKey(data, Key.alt('2'))) {
      this.selectTab('recent-runs')
      return
    }

    if (this.activeTab === 'new-run' && !this.configurator.hasActiveSubmenu()) {
      if (matchesKey(data, Key.pageDown)) {
        const step = Math.max(1, this.configuratorScrollView.viewportHeight - 2)
        this.configuratorScrollView.scrollBy(step)
        if (this.started) {
          this.tui.requestRender()
        }
        return
      }
      if (matchesKey(data, Key.pageUp)) {
        const step = Math.max(1, this.configuratorScrollView.viewportHeight - 2)
        this.configuratorScrollView.scrollBy(-step)
        if (this.started) {
          this.tui.requestRender()
        }
        return
      }
    }

    if (this.isReloadHotkeyEnabled() && !isKeyRelease(data)) {
      const printable = decodePrintableKey(data) ?? data
      if (
        this.updateNotice?.kind === 'staged' &&
        (matchesKey(data, Key.shift('u')) || printable === 'U')
      ) {
        this.complete({ kind: 'reload' })
        return
      }
      if (printable === '1') {
        this.selectTab('new-run')
        return
      }
      if (printable === '2') {
        this.selectTab('recent-runs')
        return
      }
      if (printable === 'q') {
        this.complete({ kind: 'quit' })
        return
      }
    }

    if (this.activeTab === 'new-run') {
      this.configurator.handleInput(data)
    } else {
      this.resumePicker.handleInput(data)
    }
    this.syncTopStrip()

    if (this.started) {
      this.tui.requestRender()
    }
  }
}
