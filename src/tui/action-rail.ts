import {
  type Component,
  truncateToWidth,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
} from '@earendil-works/pi-tui'
import {
  alignLeftRightWithHits,
  findHitAt,
  type HitSegment,
  type HitSpan,
  isLeftClick,
  joinHitSegments,
  mouseHandled,
} from './mouse-hit'
import type { ExposureTheme } from './theme'
import {
  type AgentNodeView,
  canChallengeAgent,
  canExpandAgent,
  canFavorAgent,
  canFollowUpRun,
  canPruneAgent,
  canReturnToLauncher,
  canShowBranchDiffChip,
  canSteerRun,
  type ExposureState,
  type FocusMode,
  hasResultTab,
  isChallengeBudgetExhausted,
  resolveViewportBreakpoint,
} from './types'

export type BottomRailAction =
  | 'cycle-tab'
  | 'toggle-focus'
  | 'focus-composer'
  | 'steer'
  | 'diff'
  | 'prune'
  | 'challenge'
  | 'favor'
  | 'expand'
  | 'config'
  | 'launcher'
  | 'follow-up'
  | 'quit'

function segmentsWidth(segments: readonly HitSegment<BottomRailAction>[]): number {
  return segments.reduce((sum, seg) => sum + visibleWidth(seg.text), 0)
}

function pickFittingCandidate(
  candidates: readonly (readonly HitSegment<BottomRailAction>[])[],
  rightWidth: number,
  safeWidth: number,
): readonly HitSegment<BottomRailAction>[] {
  return (
    candidates.find((candidate) => segmentsWidth(candidate) + 1 + rightWidth <= safeWidth) ??
    candidates[candidates.length - 1] ??
    []
  )
}

export class BottomActionRailComponent implements Component {
  private state: ExposureState
  private selectedAgent: AgentNodeView | undefined
  private focusMode: FocusMode | undefined
  private statusNotice: string | undefined
  private isStreamVisible: boolean
  private readonly theme: ExposureTheme
  private readonly onAction: ((action: BottomRailAction) => void) | undefined
  private hitSpans: readonly HitSpan<BottomRailAction>[] = []
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    state: ExposureState,
    selectedAgent: AgentNodeView | undefined,
    theme: ExposureTheme,
    onAction?: (action: BottomRailAction) => void,
    focusMode?: FocusMode,
    statusNotice?: string,
    isStreamVisible = false,
  ) {
    this.state = state
    this.selectedAgent = selectedAgent
    this.theme = theme
    this.onAction = onAction
    this.focusMode = focusMode
    this.statusNotice = statusNotice
    this.isStreamVisible = isStreamVisible
  }

  setState(
    state: ExposureState,
    selectedAgent: AgentNodeView | undefined,
    focusMode?: FocusMode,
    statusNotice?: string,
    isStreamVisible?: boolean,
  ): void {
    const nextFocusMode = focusMode ?? this.focusMode
    const nextStreamVisible = isStreamVisible ?? this.isStreamVisible
    if (
      this.state === state &&
      this.selectedAgent === selectedAgent &&
      this.focusMode === nextFocusMode &&
      this.statusNotice === statusNotice &&
      this.isStreamVisible === nextStreamVisible
    ) {
      return
    }
    this.state = state
    this.selectedAgent = selectedAgent
    this.focusMode = nextFocusMode
    this.statusNotice = statusNotice
    this.isStreamVisible = nextStreamVisible
    this.invalidate()
  }

  getActionAtColumn(col: number): BottomRailAction | undefined {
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

    const { theme, state, selectedAgent } = this
    const breakpoint = resolveViewportBreakpoint(safeWidth)
    const sep = theme.style(' · ', 'Z6')

    const tabRange = hasResultTab(state) ? '1-5' : '1-4'
    const narrowPaneRange = hasResultTab(state) ? '0-5' : '0-4'

    const neutralSeg = (
      key: string,
      label: string,
      hitId?: BottomRailAction,
    ): HitSegment<BottomRailAction> => ({
      text: `${theme.style(key, 'Z10', undefined, { bold: true })} ${theme.style(label, 'Z8')}`,
      ...(hitId !== undefined ? { hitId } : {}),
    })

    const commit = (
      leftSegs: readonly HitSegment<BottomRailAction>[],
      rightSegs: readonly HitSegment<BottomRailAction>[],
    ): readonly string[] => {
      const { line, hits } = alignLeftRightWithHits<BottomRailAction>({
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

    const showDiff = canShowBranchDiffChip(state, selectedAgent)
    const diffKeySeg = neutralSeg('d', 'Diff', 'diff')

    if (state.readOnly === true) {
      const rightSegs: readonly HitSegment<BottomRailAction>[] = [
        neutralSeg('q/Esc', breakpoint === 'wide' ? 'Back to Launcher' : 'Back', 'quit'),
        { text: ' ' },
      ]
      let leftSegs: readonly HitSegment<BottomRailAction>[]
      if (breakpoint === 'narrow') {
        const withDiff = joinHitSegments<BottomRailAction>(
          [
            neutralSeg(narrowPaneRange, 'Pane', 'cycle-tab'),
            neutralSeg('j/k', 'Sel'),
            ...(showDiff ? [diffKeySeg] : []),
            { text: theme.style('READ-ONLY', 'Z7') },
          ],
          sep,
          ' ',
        )
        const compactWithDiff = joinHitSegments<BottomRailAction>(
          [
            neutralSeg(narrowPaneRange, 'Pane', 'cycle-tab'),
            neutralSeg('j/k', 'Sel'),
            ...(showDiff ? [diffKeySeg] : []),
          ],
          sep,
          ' ',
        )
        leftSegs =
          segmentsWidth(withDiff) + 1 + segmentsWidth(rightSegs) <= safeWidth
            ? withDiff
            : compactWithDiff
      } else {
        leftSegs = joinHitSegments<BottomRailAction>(
          [
            neutralSeg('j/k', 'Select'),
            neutralSeg(tabRange, 'Tab', 'cycle-tab'),
            ...(showDiff ? [diffKeySeg] : []),
            neutralSeg('^⇧F', 'Search'),
            {
              text: theme.style(breakpoint === 'medium' ? 'READ-ONLY' : 'READ-ONLY INSPECT', 'Z7'),
            },
          ],
          sep,
          ' ',
        )
      }
      return commit(leftSegs, rightSegs)
    }

    if (
      !canFollowUpRun(state) &&
      this.statusNotice !== undefined &&
      this.statusNotice.trim().length > 0
    ) {
      const noticeRight: readonly HitSegment<BottomRailAction>[] = [
        {
          text: `${theme.hotkey('c', true)} ${theme.style(breakpoint === 'narrow' ? 'Cfg' : 'Config', 'Z9')}`,
          hitId: 'config',
          enabled: true,
        },
        { text: ' ' },
      ]
      const leftSegs: readonly HitSegment<BottomRailAction>[] = [
        { text: ` ${theme.style('·', 'Z7')} ${theme.style(this.statusNotice.trim(), 'Z8')}` },
      ]
      return commit(leftSegs, noticeRight)
    }

    if (this.focusMode === 'composer') {
      const showLauncher = canReturnToLauncher(state)
      const tabHintKey = breakpoint === 'narrow' ? `Alt+${narrowPaneRange}` : `Alt+${tabRange}`
      const diffClickSeg: HitSegment<BottomRailAction> = {
        text: theme.style('Diff', 'Z9'),
        hitId: 'diff',
      }
      const configSeg: HitSegment<BottomRailAction> = {
        text: theme.style('Config', 'Z9'),
        hitId: 'config',
      }
      const launcherSeg: HitSegment<BottomRailAction> = {
        text: theme.style('Launcher', 'Z9'),
        hitId: 'launcher',
      }
      const quitRight: readonly HitSegment<BottomRailAction>[] = [
        neutralSeg('^C', 'Quit', 'quit'),
        { text: ' ' },
      ]

      let leftSegs: readonly HitSegment<BottomRailAction>[]
      if (breakpoint === 'narrow') {
        const fullNarrow = joinHitSegments<BottomRailAction>(
          [
            neutralSeg(tabHintKey, 'Tab', 'cycle-tab'),
            neutralSeg('Tab', 'Nav', 'toggle-focus'),
            ...(showDiff ? [diffClickSeg] : []),
            ...(showLauncher ? [launcherSeg] : []),
          ],
          ' ',
          ' ',
        )
        const baseNarrow = joinHitSegments<BottomRailAction>(
          [
            neutralSeg(tabHintKey, 'Tab', 'cycle-tab'),
            neutralSeg('Tab', 'Nav', 'toggle-focus'),
            ...(showLauncher ? [launcherSeg] : []),
          ],
          ' ',
          ' ',
        )
        leftSegs =
          segmentsWidth(fullNarrow) + 1 + segmentsWidth(quitRight) <= safeWidth
            ? fullNarrow
            : baseNarrow
      } else if (breakpoint === 'medium') {
        leftSegs = joinHitSegments<BottomRailAction>(
          [
            neutralSeg(tabHintKey, 'Tab', 'cycle-tab'),
            neutralSeg('Tab', 'Nav', 'toggle-focus'),
            ...(showDiff ? [diffClickSeg] : []),
            configSeg,
            ...(showLauncher ? [launcherSeg] : []),
          ],
          sep,
          ' ',
        )
      } else {
        leftSegs = joinHitSegments<BottomRailAction>(
          [
            neutralSeg(tabHintKey, 'Tab', 'cycle-tab'),
            neutralSeg('Tab', 'Nav mode', 'toggle-focus'),
            neutralSeg('^⇧F', 'Search'),
            ...(showDiff ? [diffClickSeg] : []),
            configSeg,
            ...(showLauncher ? [launcherSeg] : []),
          ],
          sep,
          ' ',
        )
      }
      return commit(leftSegs, quitRight)
    }

    if (canFollowUpRun(state)) {
      const showLauncher = canReturnToLauncher(state)
      const followUpSeg: HitSegment<BottomRailAction> = {
        text: `${theme.hotkey('f', true)} ${theme.style('Follow up a0', 'Z10', undefined, { bold: true })}`,
        hitId: 'follow-up',
      }
      const followUpShortSeg: HitSegment<BottomRailAction> = {
        text: `${theme.hotkey('f', true)} ${theme.style('Follow up', 'Z10', undefined, { bold: true })}`,
        hitId: 'follow-up',
      }
      const launcherSeg: HitSegment<BottomRailAction> = {
        text: `${theme.hotkey('n', true)} ${theme.style('Launcher', 'Z10', undefined, { bold: true })}`,
        hitId: 'launcher',
      }
      const configSeg: HitSegment<BottomRailAction> = {
        text: `${theme.hotkey('c', true)} ${theme.style('Config', 'Z9')}`,
        hitId: 'config',
      }
      const shortQuitRight: readonly HitSegment<BottomRailAction>[] = [
        neutralSeg('q', 'Quit', 'quit'),
        { text: ' ' },
      ]
      const fullQuitRight: readonly HitSegment<BottomRailAction>[] = [
        neutralSeg('q', 'Quit (preserve summary)', 'quit'),
        { text: ' ' },
      ]

      let leftSegs: readonly HitSegment<BottomRailAction>[]
      let rightSegs: readonly HitSegment<BottomRailAction>[]
      if (breakpoint === 'narrow') {
        const navSeg: HitSegment<BottomRailAction> = {
          text: theme.style(narrowPaneRange, 'Z10', undefined, { bold: true }),
          hitId: 'cycle-tab',
        }
        const candidates: HitSegment<BottomRailAction>[][] = []
        if (showLauncher) {
          if (showDiff) {
            candidates.push(
              joinHitSegments([navSeg, followUpShortSeg, diffKeySeg, launcherSeg], ' ', ' '),
            )
          }
          candidates.push(
            joinHitSegments([navSeg, followUpSeg, launcherSeg], ' ', ' '),
            joinHitSegments([navSeg, followUpShortSeg, launcherSeg], ' ', ' '),
          )
        } else {
          if (showDiff) {
            candidates.push(joinHitSegments([navSeg, followUpSeg, diffKeySeg], ' ', ' '))
            candidates.push(joinHitSegments([navSeg, followUpShortSeg, diffKeySeg], ' ', ' '))
          }
          candidates.push(joinHitSegments([navSeg, followUpSeg], ' ', ' '))
        }
        leftSegs = pickFittingCandidate(candidates, segmentsWidth(shortQuitRight), safeWidth)
        rightSegs = shortQuitRight
      } else if (breakpoint === 'medium') {
        const items: HitSegment<BottomRailAction>[] = [
          neutralSeg('j/k', 'Sel'),
          neutralSeg(tabRange, 'Tab', 'cycle-tab'),
          followUpSeg,
          ...(showDiff ? [diffKeySeg] : []),
          ...(showLauncher ? [launcherSeg] : []),
          configSeg,
        ]
        leftSegs = joinHitSegments(items, sep, ' ')
        rightSegs = shortQuitRight
      } else {
        const items: HitSegment<BottomRailAction>[] = [
          neutralSeg('j/k', 'Select'),
          neutralSeg(tabRange, 'Tab', 'cycle-tab'),
          neutralSeg('^⇧F', 'Search'),
          followUpSeg,
          ...(showDiff ? [diffKeySeg] : []),
          ...(showLauncher ? [launcherSeg] : []),
          configSeg,
        ]
        leftSegs = joinHitSegments(items, sep, ' ')
        rightSegs =
          segmentsWidth(leftSegs) + 1 + segmentsWidth(fullQuitRight) <= safeWidth
            ? fullQuitRight
            : shortQuitRight
      }

      return commit(leftSegs, rightSegs)
    }

    const steerEnabled = canSteerRun(state)
    const pruneEnabled = canPruneAgent(state, selectedAgent)
    const challengeEnabled = canChallengeAgent(state, selectedAgent) && !this.isStreamVisible
    const challengeBudgetExhausted =
      !this.isStreamVisible && isChallengeBudgetExhausted(state, selectedAgent)
    const challengeClickable = challengeEnabled || challengeBudgetExhausted
    const favorEnabled = canFavorAgent(state, selectedAgent)
    const expandEnabled = canExpandAgent(state, selectedAgent)
    const configEnabled = true
    const showLauncher = canReturnToLauncher(state)

    const verbSeg = (
      key: string,
      label: string,
      enabled: boolean,
      hitId: BottomRailAction,
      clickable = enabled,
    ): HitSegment<BottomRailAction> => ({
      text: `${theme.hotkey(key, enabled)} ${theme.style(label, enabled ? 'Z9' : 'Z7')}`,
      hitId,
      enabled: clickable,
    })
    const tightVerbSeg = (
      key: string,
      label: string,
      enabled: boolean,
      hitId: BottomRailAction,
      clickable = enabled,
    ): HitSegment<BottomRailAction> => ({
      text: `${theme.hotkey(key, enabled)}${theme.style(label, enabled ? 'Z9' : 'Z7')}`,
      hitId,
      enabled: clickable,
    })
    const keyOnlySeg = (
      key: string,
      enabled: boolean,
      hitId: BottomRailAction,
      clickable = enabled,
    ): HitSegment<BottomRailAction> => ({
      text: theme.hotkey(key, enabled),
      hitId,
      enabled: clickable,
    })

    const primaryVerb =
      this.focusMode === 'nav'
        ? verbSeg('i', 'Type', true, 'focus-composer')
        : verbSeg('s', 'Steer', steerEnabled, 'steer')
    const tightPrimaryVerb =
      this.focusMode === 'nav'
        ? tightVerbSeg('i', 'Type', true, 'focus-composer')
        : tightVerbSeg('s', 'Steer', steerEnabled, 'steer')

    const makeVerbList = (
      challengeLabel: string,
      favorLabel: string,
      launcherLabel?: string,
    ): HitSegment<BottomRailAction>[] => {
      const list: HitSegment<BottomRailAction>[] = [
        primaryVerb,
        ...(showDiff ? [diffKeySeg] : []),
        verbSeg('p', 'Prune', pruneEnabled, 'prune'),
        verbSeg('v', challengeLabel, challengeEnabled, 'challenge', challengeClickable),
        verbSeg('f', favorLabel, favorEnabled, 'favor'),
        verbSeg('x', 'Expand', expandEnabled, 'expand'),
        verbSeg('c', 'Config', configEnabled, 'config'),
      ]
      if (showLauncher && launcherLabel !== undefined) {
        list.push(verbSeg('n', launcherLabel, true, 'launcher'))
      }
      return list
    }

    const fullVerbs = makeVerbList('Challenge', 'Favor', 'Launcher')
    const shortChallengeVerbs = makeVerbList('Chal', 'Favor', 'Launcher')
    const compactMediumVerbs = makeVerbList('Chal', 'Fav', 'Launcher')
    const shortLauncherVerbs = makeVerbList('Chal', 'Fav', 'New')
    const keyOnlyNudgeMediumVerbs: HitSegment<BottomRailAction>[] = [
      primaryVerb,
      ...(showDiff ? [diffKeySeg] : []),
      verbSeg('p', 'Prune', pruneEnabled, 'prune'),
      keyOnlySeg('v', challengeEnabled, 'challenge', challengeClickable),
      keyOnlySeg('f', favorEnabled, 'favor'),
      verbSeg('x', 'Expand', expandEnabled, 'expand'),
      verbSeg('c', 'Config', configEnabled, 'config'),
      ...(showLauncher ? [verbSeg('n', 'New', true, 'launcher')] : []),
    ]
    const tightMediumVerbs: HitSegment<BottomRailAction>[] = [
      tightPrimaryVerb,
      ...(showDiff ? [diffKeySeg] : []),
      tightVerbSeg('p', 'Prune', pruneEnabled, 'prune'),
      keyOnlySeg('v', challengeEnabled, 'challenge', challengeClickable),
      keyOnlySeg('f', favorEnabled, 'favor'),
      tightVerbSeg('x', 'Expand', expandEnabled, 'expand'),
      tightVerbSeg('c', 'Config', configEnabled, 'config'),
      ...(showLauncher ? [tightVerbSeg('n', 'New', true, 'launcher')] : []),
    ]

    const shortRunId = truncateToWidth(state.runId, 14, '…', false)
    const shortPauseRight: readonly HitSegment<BottomRailAction>[] = [
      neutralSeg('q', 'Pause', 'quit'),
      { text: ' ' },
    ]
    const idPauseRight: readonly HitSegment<BottomRailAction>[] = [
      neutralSeg('q', `Pause (${shortRunId})`, 'quit'),
      { text: ' ' },
    ]
    const resumePauseRight: readonly HitSegment<BottomRailAction>[] = [
      neutralSeg('q', `Pause (sprawl resume ${shortRunId})`, 'quit'),
      { text: ' ' },
    ]

    let leftSegs: readonly HitSegment<BottomRailAction>[]
    let rightSegs: readonly HitSegment<BottomRailAction>[]
    const shortPauseWidth = segmentsWidth(shortPauseRight)

    if (breakpoint === 'narrow') {
      const navSeg: HitSegment<BottomRailAction> = {
        text: theme.style(narrowPaneRange, 'Z10', undefined, { bold: true }),
        hitId: 'cycle-tab',
      }
      const narrowSpacedVerbs = (
        chalSeg: HitSegment<BottomRailAction>,
        favSeg: HitSegment<BottomRailAction>,
        includeDiff: boolean,
        launcherSeg?: HitSegment<BottomRailAction>,
      ): HitSegment<BottomRailAction>[] => [
        navSeg,
        primaryVerb,
        ...(includeDiff ? [diffKeySeg] : []),
        verbSeg('p', 'Prune', pruneEnabled, 'prune'),
        chalSeg,
        favSeg,
        verbSeg('x', 'Exp', expandEnabled, 'expand'),
        verbSeg('c', 'Cfg', configEnabled, 'config'),
        ...(launcherSeg ? [launcherSeg] : []),
      ]
      const narrowTightVerbs = (
        chalSeg: HitSegment<BottomRailAction>,
        favSeg: HitSegment<BottomRailAction>,
        includeNav: boolean,
        includeDiff: boolean,
        launcherSeg?: HitSegment<BottomRailAction>,
      ): HitSegment<BottomRailAction>[] => [
        ...(includeNav ? [navSeg] : []),
        tightPrimaryVerb,
        ...(includeDiff ? [diffKeySeg] : []),
        tightVerbSeg('p', 'Prune', pruneEnabled, 'prune'),
        chalSeg,
        favSeg,
        tightVerbSeg('x', 'Exp', expandEnabled, 'expand'),
        tightVerbSeg('c', 'Cfg', configEnabled, 'config'),
        ...(launcherSeg ? [launcherSeg] : []),
      ]

      const chalFull = verbSeg('v', 'Chal', challengeEnabled, 'challenge', challengeClickable)
      const favFull = verbSeg('f', 'Fav', favorEnabled, 'favor')
      const chalKey = keyOnlySeg('v', challengeEnabled, 'challenge', challengeClickable)
      const favKey = keyOnlySeg('f', favorEnabled, 'favor')

      const candidates: HitSegment<BottomRailAction>[][] = []
      if (showLauncher) {
        const launcherFull = verbSeg('n', 'Launcher', true, 'launcher')
        const launcherShort = verbSeg('n', 'New', true, 'launcher')
        const launcherTight = tightVerbSeg('n', 'New', true, 'launcher')
        const launcherKey = keyOnlySeg('n', true, 'launcher')
        if (showDiff) {
          candidates.push(
            joinHitSegments(narrowSpacedVerbs(chalFull, favFull, true, launcherFull), ' ', ' '),
            joinHitSegments(narrowSpacedVerbs(chalKey, favKey, true, launcherFull), ' ', ' '),
            joinHitSegments(narrowSpacedVerbs(chalKey, favKey, true, launcherShort), ' ', ' '),
            joinHitSegments(narrowTightVerbs(chalKey, favKey, true, true, launcherKey), ' ', ' '),
            joinHitSegments(narrowTightVerbs(chalKey, favKey, false, true, launcherKey), ' ', ' '),
          )
        }
        candidates.push(
          joinHitSegments(narrowSpacedVerbs(chalFull, favFull, false, launcherFull), ' ', ' '),
          joinHitSegments(narrowSpacedVerbs(chalKey, favKey, false, launcherFull), ' ', ' '),
          joinHitSegments(narrowSpacedVerbs(chalKey, favKey, false, launcherShort), ' ', ' '),
          joinHitSegments(narrowTightVerbs(chalKey, favKey, true, false, launcherTight), ' ', ' '),
          joinHitSegments(narrowTightVerbs(chalKey, favKey, false, false, launcherKey), ' ', ' '),
        )
      } else {
        if (showDiff) {
          candidates.push(
            joinHitSegments(narrowSpacedVerbs(chalFull, favFull, true), ' ', ' '),
            joinHitSegments(narrowSpacedVerbs(chalKey, favKey, true), ' ', ' '),
            joinHitSegments(narrowTightVerbs(chalKey, favKey, true, true), ' ', ' '),
            joinHitSegments(narrowTightVerbs(chalKey, favKey, false, true), ' ', ' '),
          )
        }
        candidates.push(
          joinHitSegments(narrowSpacedVerbs(chalFull, favFull, false), ' ', ' '),
          joinHitSegments(narrowSpacedVerbs(chalKey, favKey, false), ' ', ' '),
          joinHitSegments(narrowTightVerbs(chalKey, favKey, true, false), ' ', ' '),
        )
      }
      leftSegs = pickFittingCandidate(candidates, shortPauseWidth, safeWidth)
      rightSegs = shortPauseRight
    } else if (breakpoint === 'medium') {
      const compactNav: HitSegment<BottomRailAction>[] = [
        { text: ' ' },
        { text: theme.style('j/k', 'Z10', undefined, { bold: true }) },
        { text: theme.style('·', 'Z6') },
        { text: theme.style(tabRange, 'Z10', undefined, { bold: true }), hitId: 'cycle-tab' },
      ]
      const fullMedium = joinHitSegments(
        [neutralSeg('j/k', 'Sel'), neutralSeg(tabRange, 'Tab', 'cycle-tab'), ...fullVerbs],
        sep,
        ' ',
      )
      const shortChalMedium = joinHitSegments(
        [
          neutralSeg('j/k', 'Sel'),
          neutralSeg(tabRange, 'Tab', 'cycle-tab'),
          ...shortChallengeVerbs,
        ],
        sep,
        ' ',
      )
      if (segmentsWidth(fullMedium) + 1 + segmentsWidth(idPauseRight) <= safeWidth) {
        leftSegs = fullMedium
        rightSegs = idPauseRight
      } else if (segmentsWidth(fullMedium) + 1 + shortPauseWidth <= safeWidth) {
        leftSegs = fullMedium
        rightSegs = shortPauseRight
      } else if (segmentsWidth(shortChalMedium) + 1 + shortPauseWidth <= safeWidth) {
        leftSegs = shortChalMedium
        rightSegs = shortPauseRight
      } else {
        const candidates: HitSegment<BottomRailAction>[][] = [
          [...compactNav, { text: ' ' }, ...joinHitSegments(shortChallengeVerbs, ' ')],
          [...compactNav, { text: ' ' }, ...joinHitSegments(compactMediumVerbs, ' ')],
          [...compactNav, { text: ' ' }, ...joinHitSegments(shortLauncherVerbs, ' ')],
          [...compactNav, { text: ' ' }, ...joinHitSegments(keyOnlyNudgeMediumVerbs, ' ')],
          [...compactNav, { text: ' ' }, ...joinHitSegments(tightMediumVerbs, ' ')],
          joinHitSegments(tightMediumVerbs, ' ', ' '),
        ]
        leftSegs = pickFittingCandidate(candidates, shortPauseWidth, safeWidth)
        rightSegs = shortPauseRight
      }
    } else {
      const compactNav: HitSegment<BottomRailAction>[] = [
        { text: ' ' },
        { text: theme.style('j/k', 'Z10', undefined, { bold: true }) },
        { text: theme.style('·', 'Z6') },
        { text: theme.style(tabRange, 'Z10', undefined, { bold: true }), hitId: 'cycle-tab' },
      ]
      const fullWide = joinHitSegments(
        [
          neutralSeg('j/k', 'Select'),
          neutralSeg(tabRange, 'Tab', 'cycle-tab'),
          neutralSeg('^⇧F', 'Search'),
          ...fullVerbs,
        ],
        sep,
        ' ',
      )
      const mediumNavWide = joinHitSegments(
        [neutralSeg('j/k', 'Sel'), neutralSeg(tabRange, 'Tab', 'cycle-tab'), ...fullVerbs],
        sep,
        ' ',
      )
      const shortChalWide = joinHitSegments(
        [
          neutralSeg('j/k', 'Sel'),
          neutralSeg(tabRange, 'Tab', 'cycle-tab'),
          ...shortChallengeVerbs,
        ],
        sep,
        ' ',
      )
      const compactWide: HitSegment<BottomRailAction>[] = [
        ...compactNav,
        { text: ' ' },
        ...joinHitSegments(shortChallengeVerbs, ' '),
      ]
      if (segmentsWidth(fullWide) + 1 + segmentsWidth(resumePauseRight) <= safeWidth) {
        leftSegs = fullWide
        rightSegs = resumePauseRight
      } else if (segmentsWidth(fullWide) + 1 + segmentsWidth(idPauseRight) <= safeWidth) {
        leftSegs = fullWide
        rightSegs = idPauseRight
      } else if (segmentsWidth(fullWide) + 1 + shortPauseWidth <= safeWidth) {
        leftSegs = fullWide
        rightSegs = shortPauseRight
      } else if (segmentsWidth(mediumNavWide) + 1 + shortPauseWidth <= safeWidth) {
        leftSegs = mediumNavWide
        rightSegs = shortPauseRight
      } else if (segmentsWidth(shortChalWide) + 1 + shortPauseWidth <= safeWidth) {
        leftSegs = shortChalWide
        rightSegs = shortPauseRight
      } else {
        leftSegs = compactWide
        rightSegs = shortPauseRight
      }
    }

    return commit(leftSegs, rightSegs)
  }
}
