import {
  colorToRgb,
  CURSOR_MARKER,
  Key,
  renderFakeCursor,
  stripTerminalSequences,
  TuiAltScreen,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import {
  ComposerDockComponent,
  isLeadAgentBusy,
  isTargetAgentBusy,
  listActiveChildAgents,
  MAX_COMPOSER_INPUT_ROWS,
  parseComposerInput,
  resolveComposerDeliveryCue,
} from './composer-dock'
import { createExposureTheme, type ExposureAppearance, type ExposureColorMode } from './theme'
import type { ComposerSubmitPayload, ExposureState } from './types'
import { VirtualTerminal } from './virtual-terminal'

function makeComposerState(overrides: Partial<ExposureState> = {}): ExposureState {
  return {
    runId: 'run-chat-1',
    mode: 'repo',
    status: 'running',
    branchFactor: 3,
    activeSlots: 2,
    maxConcurrent: 6,
    totalNodes: 3,
    maxAgents: 20,
    currentDepth: 1,
    maxDepth: 3,
    elapsedLabel: '01m 12s',
    agents: [
      {
        id: 'a0',
        parentId: null,
        depth: 0,
        hypothesis: 'Lead orchestrator',
        harness: 'pi',
        status: 'sleeping',
        ageLabel: '12s',
      },
      {
        id: 'a1',
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Benchmark cache layer',
        harness: 'claude',
        status: 'running',
        ageLabel: '8s',
      },
      {
        id: 'a2',
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Profile lock contention',
        harness: 'codex',
        status: 'queued',
        ageLabel: '4s',
      },
      {
        id: 'a3',
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Completed helper',
        harness: 'agy',
        status: 'completed',
        ageLabel: '2s',
      },
    ],
    channelMessages: [],
    findings: [],
    deadEnds: [],
    streamEntries: [],
    ...overrides,
  }
}

function createDockHarness(
  options: {
    readonly state?: ExposureState
    readonly color?: ExposureColorMode
    readonly appearance?: ExposureAppearance
    readonly width?: number
    readonly nowMs?: () => number
  } = {},
) {
  const terminal = new VirtualTerminal({ columns: options.width ?? 120, rows: 30 })
  const tui = new TuiAltScreen(terminal, false, undefined, { mouse: true })
  const theme = createExposureTheme({
    color: options.color ?? 'truecolor',
    appearance: options.appearance ?? 'dark',
  })
  const submits: ComposerSubmitPayload[] = []
  let escapes = 0
  let toggleFocuses = 0
  let focusRequests = 0
  let interruptCalls = 0
  let stopAllCalls = 0
  const targetChanges: string[] = []
  const heightChanges: number[] = []

  const dock = new ComposerDockComponent(tui, options.state ?? makeComposerState(), theme, {
    onSubmit: (payload) => submits.push(payload),
    onEscape: () => {
      escapes += 1
    },
    onToggleFocus: () => {
      toggleFocuses += 1
    },
    onFocusRequested: () => {
      focusRequests += 1
    },
    onInterruptLead: () => {
      interruptCalls += 1
    },
    onStopAllActive: () => {
      stopAllCalls += 1
    },
    onTargetChanged: (target) => targetChanges.push(target),
    onHeightChanged: (height) => heightChanges.push(height),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  })
  dock.focused = true

  return {
    tui,
    theme,
    dock,
    submits,
    getEscapes: () => escapes,
    getToggleFocuses: () => toggleFocuses,
    getFocusRequests: () => focusRequests,
    getInterruptCalls: () => interruptCalls,
    getStopAllCalls: () => stopAllCalls,
    targetChanges,
    heightChanges,
  }
}

describe('ComposerDockComponent', () => {
  it('parses default target, @aN inline prefix, @global prefix, and unknown agent mentions cleanly', () => {
    const ids = ['a0', 'a1', 'a2', 'a1.1']

    expect(parseComposerInput('Explain the diff', ids, 'a0')).toEqual({
      targetAgentId: 'a0',
      displayTarget: 'a0',
      message: 'Explain the diff',
      hasInlineMention: false,
      isTargetValid: true,
    })

    expect(parseComposerInput('@a2 focus on mutex ordering', ids, 'a0')).toEqual({
      targetAgentId: 'a2',
      displayTarget: 'a2',
      message: 'focus on mutex ordering',
      hasInlineMention: true,
      mentionToken: '@a2',
      isTargetValid: true,
    })

    expect(parseComposerInput('@global pause benchmarking', ids, 'a0')).toEqual({
      targetAgentId: null,
      displayTarget: '#global',
      message: 'pause benchmarking',
      hasInlineMention: true,
      mentionToken: '@global',
      isTargetValid: true,
    })

    expect(parseComposerInput('@a99 missing agent', ids, 'a0')).toEqual({
      targetAgentId: 'a99',
      displayTarget: 'a99',
      message: 'missing agent',
      hasInlineMention: true,
      mentionToken: '@a99',
      isTargetValid: false,
    })
  })

  it('detects active child agents and lead busy states accurately', () => {
    const state = makeComposerState()
    expect(listActiveChildAgents(state).map((a) => a.id)).toEqual(['a1', 'a2'])
    expect(isLeadAgentBusy(state)).toBe(false)

    const busyLeadState = makeComposerState({
      agents: state.agents.map((a) => (a.id === 'a0' ? { ...a, status: 'running' } : a)),
    })
    expect(isLeadAgentBusy(busyLeadState)).toBe(true)

    const readOnlyState = makeComposerState({ readOnly: true })
    expect(listActiveChildAgents(readOnlyState)).toEqual([])
    expect(isLeadAgentBusy(readOnlyState)).toBe(false)
  })

  it('supports Enter submit, Shift+Enter/Ctrl+J multi-line newlines bounded to 1-4 rows, Tab, and Esc', () => {
    const h = createDockHarness()

    for (const ch of 'Line one') {
      h.dock.handleInput(ch)
    }
    // Ctrl+J inserts newline (and pi-tui maps Shift+Enter & Ctrl+J to tui.input.newLine)
    h.dock.handleInput('\n')
    for (const ch of 'Line two') {
      h.dock.handleInput(ch)
    }
    h.dock.handleInput('\x1b[13;2u') // Kitty Shift+Enter
    for (const ch of 'Line three') {
      h.dock.handleInput(ch)
    }
    h.dock.handleInput('\n')
    for (const ch of 'Line four') {
      h.dock.handleInput(ch)
    }
    h.dock.handleInput('\n')
    for (const ch of 'Line five') {
      h.dock.handleInput(ch)
    }

    const lines = h.dock.render(100)
    // Header (1) + bounded input rows (<= 4) + bottom hairline (1) = 6 rows max
    expect(lines.length).toBe(MAX_COMPOSER_INPUT_ROWS + 2)
    expect(h.dock.getLastRenderedHeight()).toBe(6)
    const plain = lines.map(stripTerminalSequences).join('\n')
    expect(plain).toContain('Line five')

    // Enter submits full multi-line draft
    h.dock.handleInput('\r')
    expect(h.submits).toHaveLength(1)
    expect(h.submits[0]?.targetAgentId).toBe('a0')
    expect(h.submits[0]?.message).toContain('Line one\nLine two')
    expect(h.submits[0]?.message).toContain('Line five')
    expect(h.dock.getText()).toBe('')

    // Tab and Esc delegate cleanly
    h.dock.handleInput('\t')
    h.dock.handleInput('\x1b')
    expect(h.getToggleFocuses()).toBe(1)
    expect(h.getEscapes()).toBe(1)
  })

  it('cycles To: a0 ▾ through active children via click, supports @a2 inline highlight, and handles busy Stop / Stop all clicks', () => {
    const busyState = makeComposerState({
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead',
          harness: 'pi',
          status: 'running',
          ageLabel: '10s',
          liveActivity: { phase: 'thinking', phaseStartedAtMs: 1000, runningSinceMs: 1000 },
        },
        {
          id: 'a1',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Child 1',
          harness: 'claude',
          status: 'running',
          ageLabel: '5s',
        },
        {
          id: 'a2',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Child 2',
          harness: 'codex',
          status: 'running',
          ageLabel: '4s',
        },
      ],
    })
    const h = createDockHarness({ state: busyState, nowMs: () => 15_000 })
    h.dock.setCadenceFrame(1)

    const lines = h.dock.render(120)
    const headerPlain = stripTerminalSequences(lines[0] ?? '')
    expect(headerPlain).toContain('To: a0 ▾')
    expect(headerPlain).toContain('▒▓')
    expect(headerPlain).toContain('[Enter] Steer live')
    expect(headerPlain).toContain('[Esc] Interrupt')
    expect(headerPlain).toContain('[Esc×2] Stop All (2)')

    // Click To: a0 ▾ -> cycles to a1 -> a2 -> a0
    const pillCol = headerPlain.indexOf('To: a0 ▾')
    expect(pillCol).toBeGreaterThanOrEqual(0)
    h.dock.handleMouse({
      type: 'click',
      button: 'left',
      x: pillCol + 2,
      y: 0,
      screenX: pillCol + 2,
      screenY: 0,
      width: 120,
      height: 3,
      shift: false,
      alt: false,
      ctrl: false,
    })
    expect(h.dock.getRecipientTarget()).toBe('a1')

    // Click [Esc] Interrupt
    const stopCol = headerPlain.indexOf('[Esc] Interrupt')
    h.dock.handleMouse({
      type: 'click',
      button: 'left',
      x: stopCol + 2,
      y: 0,
      screenX: stopCol + 2,
      screenY: 0,
      width: 120,
      height: 3,
      shift: false,
      alt: false,
      ctrl: false,
    })
    expect(h.getInterruptCalls()).toBe(1)

    // Click [Esc×2] Stop All (2)
    const stopAllCol = headerPlain.indexOf('[Esc×2] Stop All (2)')
    h.dock.handleMouse({
      type: 'click',
      button: 'left',
      x: stopAllCol + 3,
      y: 0,
      screenX: stopAllCol + 3,
      screenY: 0,
      width: 120,
      height: 3,
      shift: false,
      alt: false,
      ctrl: false,
    })
    expect(h.getStopAllCalls()).toBe(1)

    // Inline @a2 prefix overrides target and submits cleanly to a2
    h.dock.setText('@a2 inspect race condition')
    const mentionLines = h.dock.render(120)
    expect(stripTerminalSequences(mentionLines[0] ?? '')).toContain('To: a2 ▾')
    expect(mentionLines[1]).toContain('@a2')
    h.dock.submitCurrentDraft()
    expect(h.submits[0]).toEqual({
      targetAgentId: 'a2',
      message: 'inspect race condition',
      rawInput: '@a2 inspect race condition',
    })
  })

  it('hides cleanly in read-only mode and renders within width across 60/90/140 cols in Dark, Light, 256, and NO_COLOR', () => {
    const ro = createDockHarness({ state: makeComposerState({ readOnly: true }) })
    expect(ro.dock.isVisible()).toBe(false)
    expect(ro.dock.render(100)).toEqual([])
    expect(ro.dock.getLastRenderedHeight()).toBe(0)

    const matrix: readonly { color: ExposureColorMode; appearance: ExposureAppearance }[] = [
      { color: 'truecolor', appearance: 'dark' },
      { color: 'truecolor', appearance: 'light' },
      { color: '256color', appearance: 'dark' },
      { color: 'none', appearance: 'dark' },
    ]
    for (const cfg of matrix) {
      const h = createDockHarness({
        state: makeComposerState(),
        color: cfg.color,
        appearance: cfg.appearance,
      })
      for (const width of [60, 90, 140]) {
        const lines = h.dock.render(width)
        expect(lines.length).toBe(3)
        expect(lines[1]).toContain(CURSOR_MARKER)
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const plain = lines.map(stripTerminalSequences).join('\n')
        expect(plain).toContain('To: a0 ▾')
        expect(plain).toContain('Message a0…')
      }
    }
    expect(Key.shift('enter')).toBe('shift+enter')
  })

  it('uses pi-tui renderFakeCursor instead of raw \\x1b[7m, preserves APC fake cursor in NO_COLOR, and tracks multi-line cursor window', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const h = createDockHarness({ state: makeComposerState(), color })
      const emptyLines = h.dock.render(100)
      const inputRow = emptyLines[1] ?? ''
      expect(inputRow).toContain(`${CURSOR_MARKER}${renderFakeCursor(' ')}`)
      expect(inputRow).not.toContain('\x1b[7m')
    }

    // Hardware cursor mode suppresses fake cursor through TuiAltScreen while software cursor resolves it
    const hwTerm = new VirtualTerminal({ columns: 90, rows: 10 })
    const hwTui = new TuiAltScreen(hwTerm, true, undefined, { mouse: false })
    const hwDock = new ComposerDockComponent(
      hwTui,
      makeComposerState(),
      createExposureTheme({ color: 'none' }),
      {
        onSubmit: () => {},
        onEscape: () => {},
        onToggleFocus: () => {},
        onFocusRequested: () => {},
        onInterruptLead: () => {},
        onStopAllActive: () => {},
      },
    )
    hwTui.addChild(hwDock)
    hwTui.setFocus(hwDock)
    hwTui.start()
    hwTui.renderNow()
    expect(hwTui.getScreenLines()[1] ?? '').not.toContain('\x1b[7m')
    hwTui.stop({ preserveScreen: false })

    // Multi-line draft (> 4 rows): moving cursor back to top scrolls window to line 1 cleanly
    const multi = createDockHarness({ state: makeComposerState(), color: 'truecolor' })
    multi.dock.setText('line-1\nline-2\nline-3\nline-4\nline-5\nline-6')
    const bottomSlice = multi.dock.render(90).map(stripTerminalSequences).join('\n')
    expect(bottomSlice).toContain('line-6')
    for (let i = 0; i < 6; i += 1) {
      multi.dock.handleInput('\x1b[A')
    }
    const topSlice = multi.dock.render(90).map(stripTerminalSequences).join('\n')
    expect(topSlice).toContain('line-1')
  })

  it('restricts valid @aN targeting to a0 and active children, preserving invalid terminal @aN drafts', () => {
    const state = makeComposerState({
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead',
          harness: 'pi',
          status: 'sleeping',
          ageLabel: '10s',
        },
        {
          id: 'a1',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Active child',
          harness: 'claude',
          status: 'running',
          ageLabel: '5s',
        },
        {
          id: 'a2',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Finished child',
          harness: 'codex',
          status: 'completed',
          ageLabel: '2m',
        },
      ],
    })
    const h = createDockHarness({ state, color: 'truecolor' })

    // isTargetAgentBusy checks the addressed agent instead of only a0
    expect(isTargetAgentBusy(state, 'a0')).toBe(false)
    expect(isTargetAgentBusy(state, 'a1')).toBe(true)
    expect(isTargetAgentBusy(state, 'a2')).toBe(false)
    expect(isTargetAgentBusy(state, null)).toBe(false)

    const filtrationFg = h.theme.style('X', 'FILTRATION').split('X')[0] ?? ''

    // Completed child @a2 is invalid: not FILTRATION-highlighted, warns in header, and submit preserves draft
    h.dock.setText('@a2 retry benchmark')
    const invalidLines = h.dock.render(120)
    expect(stripTerminalSequences(invalidLines[0] ?? '')).toContain('@a2 is not active')
    const invalidAfterPrompt = (invalidLines[1] ?? '').split('▸')[1] ?? ''
    expect(invalidAfterPrompt).not.toContain(filtrationFg)
    expect(h.dock.submitCurrentDraft()).toBe(false)
    expect(h.submits).toHaveLength(0)
    expect(h.dock.getText()).toBe('@a2 retry benchmark')

    // Active child @a1 is valid: highlighted in FILTRATION and submits cleanly
    h.dock.setText('@a1 check lock order')
    const validLines = h.dock.render(120)
    const validAfterPrompt = (validLines[1] ?? '').split('▸')[1] ?? ''
    expect(validAfterPrompt).toContain(filtrationFg)
    expect(h.dock.submitCurrentDraft()).toBe(true)
    expect(h.submits).toEqual([
      {
        targetAgentId: 'a1',
        message: 'check lock order',
        rawInput: '@a1 check lock order',
      },
    ])
  })

  it('keeps clickable delivery cue alongside Interrupt and Stop All (N) when lead and children are busy at wide and medium widths', () => {
    const busyState = makeComposerState({
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead',
          harness: 'pi',
          supportsLiveSteer: true,
          status: 'running',
          ageLabel: '10s',
        },
        {
          id: 'a1',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Child 1',
          harness: 'claude',
          supportsLiveSteer: true,
          status: 'running',
          ageLabel: '5s',
        },
        {
          id: 'a2',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Child 2',
          harness: 'codex',
          supportsLiveSteer: false,
          status: 'running',
          ageLabel: '4s',
        },
      ],
    })
    for (const width of [140, 90]) {
      const h = createDockHarness({ state: busyState })
      h.dock.setText('redirect while busy')
      const headerLine = stripTerminalSequences(h.dock.render(width)[0] ?? '')
      expect(headerLine).toContain('[Esc] Interrupt')
      expect(headerLine).toContain(width >= 110 ? '[Esc×2] Stop All (2)' : '[×2] All(2)')
      const sendNeedle = width >= 110 ? '[Enter] Steer live' : '[↵] Steer live'
      expect(headerLine).toContain(sendNeedle)

      const sendCol = headerLine.indexOf(sendNeedle)
      expect(h.dock.getHeaderActionAtColumn(sendCol + 2)).toBe('send')
      h.dock.handleMouse({
        type: 'click',
        button: 'left',
        x: sendCol + 2,
        y: 0,
        screenX: sendCol + 2,
        screenY: 0,
        width,
        height: 3,
        shift: false,
        alt: false,
        ctrl: false,
      })
      expect(h.submits).toEqual([
        {
          targetAgentId: 'a0',
          message: 'redirect while busy',
          rawInput: 'redirect while busy',
        },
      ])
    }
  })

  it('keeps clickable delivery cue at narrow (60-col) width when lead or children are busy', () => {
    const leadOnlyBusy = makeComposerState({
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead',
          harness: 'pi',
          supportsLiveSteer: true,
          status: 'running',
          ageLabel: '10s',
          liveActivity: { phase: 'thinking', phaseStartedAtMs: 1_000, runningSinceMs: 1_000 },
        },
      ],
    })
    const childrenOnlyBusy = makeComposerState({
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead',
          harness: 'pi',
          supportsLiveSteer: true,
          status: 'sleeping',
          ageLabel: '10s',
        },
        {
          id: 'a1',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Child 1',
          harness: 'claude',
          supportsLiveSteer: true,
          status: 'running',
          ageLabel: '5s',
        },
      ],
    })

    for (const { state, stopNeedle, sendNeedle, draft } of [
      {
        state: leadOnlyBusy,
        stopNeedle: '[Esc] Interrupt',
        sendNeedle: '[↵] Steer live',
        draft: 'steer lead narrow',
      },
      {
        state: childrenOnlyBusy,
        stopNeedle: '[×2] All(1)',
        sendNeedle: '[↵] Send',
        draft: 'send with child narrow',
      },
    ]) {
      const h = createDockHarness({ state, width: 60, nowMs: () => 15_000 })
      h.dock.setText(draft)
      const lines = h.dock.render(60)
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(60)
      }
      const headerPlain = stripTerminalSequences(lines[0] ?? '')
      expect(headerPlain).toContain(stopNeedle)
      expect(headerPlain).toContain(sendNeedle)

      const sendCol = headerPlain.indexOf(sendNeedle)
      expect(h.dock.getHeaderActionAtColumn(sendCol + 2)).toBe('send')
      h.dock.handleMouse({
        type: 'click',
        button: 'left',
        x: sendCol + 2,
        y: 0,
        screenX: sendCol + 2,
        screenY: 0,
        width: 60,
        height: 3,
        shift: false,
        alt: false,
        ctrl: false,
      })
      expect(h.submits).toEqual([
        {
          targetAgentId: 'a0',
          message: draft,
          rawInput: draft,
        },
      ])
    }
  })

  it('switches truthfully between Steer live and Queue next · [Esc] Interrupt across 60/90/140 cols and Dark/Light/NO_COLOR', () => {
    const mixedBusyState = makeComposerState({
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead on Codex (queued-only)',
          harness: 'codex',
          supportsLiveSteer: false,
          status: 'running',
          ageLabel: '12s',
          liveActivity: { phase: 'thinking', phaseStartedAtMs: 1_000, runningSinceMs: 1_000 },
        },
        {
          id: 'a1',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Child on Claude (live steer)',
          harness: 'claude',
          supportsLiveSteer: true,
          status: 'running',
          ageLabel: '6s',
        },
        {
          id: 'a2',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Child on Agy (queued-only)',
          harness: 'agy',
          supportsLiveSteer: false,
          status: 'running',
          ageLabel: '5s',
        },
        {
          id: 'a3',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Sleeping child',
          harness: 'pi',
          supportsLiveSteer: true,
          status: 'sleeping',
          ageLabel: '2s',
        },
      ],
    })

    expect(
      resolveComposerDeliveryCue(mixedBusyState, { targetAgentId: 'a0', isTargetValid: true }),
    ).toBe('queue_next')
    expect(
      resolveComposerDeliveryCue(mixedBusyState, { targetAgentId: 'a1', isTargetValid: true }),
    ).toBe('steer_live')
    expect(
      resolveComposerDeliveryCue(mixedBusyState, { targetAgentId: 'a2', isTargetValid: true }),
    ).toBe('queue_next')
    expect(
      resolveComposerDeliveryCue(mixedBusyState, { targetAgentId: 'a3', isTargetValid: true }),
    ).toBe('send')
    expect(
      resolveComposerDeliveryCue(mixedBusyState, { targetAgentId: null, isTargetValid: true }),
    ).toBe('send')

    const appearances: readonly { color: ExposureColorMode; appearance: ExposureAppearance }[] = [
      { color: 'truecolor', appearance: 'dark' },
      { color: 'truecolor', appearance: 'light' },
      { color: 'none', appearance: 'dark' },
    ]

    for (const cfg of appearances) {
      for (const width of [60, 90, 140]) {
        const h = createDockHarness({
          state: mixedBusyState,
          color: cfg.color,
          appearance: cfg.appearance,
          width,
          nowMs: () => 15_000,
        })

        // Default target a0 (codex, supportsLiveSteer: false) -> Queue next · [Esc] Interrupt
        const queuedLines = h.dock.render(width)
        for (const line of queuedLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const queuedHeader = stripTerminalSequences(queuedLines[0] ?? '')
        expect(queuedHeader).toContain('Queue next · [Esc] Interrupt')

        // Inline @a1 (claude, supportsLiveSteer: true) -> switches to Steer live
        h.dock.setText('@a1 tighten bounds')
        const steeredLines = h.dock.render(width)
        for (const line of steeredLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const steeredHeader = stripTerminalSequences(steeredLines[0] ?? '')
        expect(steeredHeader).toContain('Steer live · [Esc] Interrupt')

        // Inline @a2 (agy, supportsLiveSteer: false) -> switches back to Queue next · [Esc] Interrupt
        h.dock.setText('@a2 check edge case')
        const agyHeader = stripTerminalSequences(h.dock.render(width)[0] ?? '')
        expect(agyHeader).toContain('Queue next · [Esc] Interrupt')

        // Inline @a3 (sleeping pi) -> reverts to Send
        h.dock.setText('@a3 wake up')
        const idleHeader = stripTerminalSequences(h.dock.render(width)[0] ?? '')
        expect(idleHeader).toContain('Send · [Esc] Interrupt')

        // Cycling recipient pill (a0 -> a1) switches cue without inline mention
        h.dock.setText('')
        h.dock.cycleRecipientTarget()
        expect(h.dock.getRecipientTarget()).toBe('a1')
        const cycledHeader = stripTerminalSequences(h.dock.render(width)[0] ?? '')
        expect(cycledHeader).toContain('Steer live · [Esc] Interrupt')
      }
    }
  })

  it('keeps [Enter] Steer live neutral when draft is empty and applies FILTRATION only when actionable', () => {
    const busyClaudeState = makeComposerState({
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead on Claude',
          harness: 'claude',
          supportsLiveSteer: true,
          status: 'running',
          ageLabel: '8s',
          liveActivity: { phase: 'thinking', phaseStartedAtMs: 1_000, runningSinceMs: 1_000 },
        },
      ],
    })

    for (const appearance of ['dark', 'light'] as const) {
      const theme = createExposureTheme({ color: 'truecolor', appearance })
      const h = createDockHarness({
        state: busyClaudeState,
        color: 'truecolor',
        appearance,
        width: 140,
        nowMs: () => 15_000,
      })

      // Empty draft (hasDraft === false): [Enter] Steer live must use neutral Z9, never FILTRATION.
      const emptyHeaderRaw = h.dock.render(140)[0] ?? ''
      expect(emptyHeaderRaw).toContain(theme.style('[Enter] Steer live', 'Z9'))
      expect(emptyHeaderRaw).not.toContain(theme.style('[Enter] Steer live', 'FILTRATION'))
      expect(emptyHeaderRaw).not.toContain(
        theme.style('[Enter] Steer live', 'FILTRATION', undefined, { bold: true }),
      )

      // Non-empty draft (hasDraft === true): [Enter] Steer live becomes actionable in bold FILTRATION.
      h.dock.setText('focus on mutex ordering')
      const draftHeaderRaw = h.dock.render(140)[0] ?? ''
      expect(draftHeaderRaw).toContain(
        theme.style('[Enter] Steer live', 'FILTRATION', undefined, { bold: true }),
      )
    }
  })

  it('shows NEEDS INPUT and reply placeholder only on non-terminal runs and suppresses both on terminal runs', () => {
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const filtRgb = colorToRgb(theme.colors.FILTRATION)
    const filtrationBgCode = `48;2;${String(filtRgb.r)};${String(filtRgb.g)};${String(filtRgb.b)}`
    const pendingQuestion = {
      id: 'q-dock-1',
      agentId: 'a0',
      question: 'Choose backend?',
      status: 'pending' as const,
      createdAt: '2027-01-02T03:00:00.000Z',
    }

    const activeDock = createDockHarness({
      state: makeComposerState({
        status: 'running',
        leadWaitingReason: 'user_question',
        pendingQuestion,
      }),
      color: 'truecolor',
      width: 90,
    })
    const activeLines = activeDock.dock.render(90)
    const activePlain = activeLines.map(stripTerminalSequences).join('\n')
    expect(activePlain).toContain('NEEDS INPUT')
    expect(activePlain).toContain("Reply to Lead's question...")
    expect(activeLines[0] ?? '').toContain(filtrationBgCode)

    for (const terminalStatus of ['completed', 'failed', 'cancelled'] as const) {
      const terminalDock = createDockHarness({
        state: makeComposerState({
          status: terminalStatus,
          leadWaitingReason: 'user_question',
          pendingQuestion,
        }),
        color: 'truecolor',
        width: 90,
      })
      const lines = terminalDock.dock.render(90)
      const plain = lines.map(stripTerminalSequences).join('\n')
      expect(plain).not.toContain('NEEDS INPUT')
      expect(plain).not.toContain("Reply to Lead's question...")
      expect(lines[0] ?? '').not.toContain(filtrationBgCode)
    }
  })

  it('shows Reply to Lead placeholder only when targeting a0 and shows Message a1… when targeting an active child', () => {
    const state = makeComposerState({
      status: 'running',
      leadWaitingReason: 'user_question',
      pendingQuestion: {
        id: 'q-dock-child',
        agentId: 'a0',
        question: 'Choose backend?',
        status: 'pending',
        createdAt: '2027-01-02T03:00:00.000Z',
      },
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead',
          harness: 'pi',
          status: 'sleeping',
          ageLabel: '10s',
        },
        {
          id: 'a1',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Active child worker',
          harness: 'claude',
          status: 'running',
          ageLabel: '5s',
        },
      ],
    })
    const h = createDockHarness({ state, color: 'none', width: 90 })

    // Default target a0 -> shows Reply to Lead's question...
    const leadPlain = h.dock.render(90).map(stripTerminalSequences).join('\n')
    expect(leadPlain).toContain('To: a0 ▾')
    expect(leadPlain).toContain("Reply to Lead's question...")

    // Cycle target to active child a1 -> shows Message a1… instead of Reply to Lead's question...
    h.dock.cycleRecipientTarget()
    expect(h.dock.getRecipientTarget()).toBe('a1')
    const childPlain = h.dock.render(90).map(stripTerminalSequences).join('\n')
    expect(childPlain).toContain('To: a1 ▾')
    expect(childPlain).toContain('Message a1…')
    expect(childPlain).not.toContain("Reply to Lead's question...")

    // Cycle back to a0 -> restores Reply to Lead's question...
    h.dock.cycleRecipientTarget()
    expect(h.dock.getRecipientTarget()).toBe('a0')
    const backToLeadPlain = h.dock.render(90).map(stripTerminalSequences).join('\n')
    expect(backToLeadPlain).toContain("Reply to Lead's question...")
  })

  it('recognizes /dead-end and /finding whiteboard commands, renders clear pre-send delivery cues across 60/90/140 cols & NO_COLOR, preserves incomplete prefixes, and emits command payloads', () => {
    const ids = ['a0', 'a1']
    const deadEndParsed = parseComposerInput('/dead-end Avoid recursive locking', ids, 'a0')
    expect(deadEndParsed).toEqual({
      targetAgentId: null,
      displayTarget: '#dead-ends',
      message: 'Avoid recursive locking',
      hasInlineMention: false,
      command: 'dead_end',
      commandToken: '/dead-end',
      isTargetValid: true,
    })

    const findingParsed = parseComposerInput('/finding Cache hit rate reached 99.4%', ids, 'a0')
    expect(findingParsed).toEqual({
      targetAgentId: null,
      displayTarget: '#findings',
      message: 'Cache hit rate reached 99.4%',
      hasInlineMention: false,
      command: 'finding',
      commandToken: '/finding',
      isTargetValid: true,
    })

    const state = makeComposerState()
    expect(resolveComposerDeliveryCue(state, deadEndParsed)).toBe('post_dead_end')
    expect(resolveComposerDeliveryCue(state, findingParsed)).toBe('post_finding')

    for (const color of ['truecolor', 'none'] as const) {
      const h = createDockHarness({ state, color, width: 140 })

      // Incomplete `/dead-end` is preserved instead of discarded on Enter
      h.dock.setText('/dead-end')
      h.dock.handleInput('\r')
      expect(h.submits).toHaveLength(0)
      expect(h.dock.getText()).toBe('/dead-end')

      // Full `/dead-end` shows hard constraint cue across 60/90/140 cols
      h.dock.setText('/dead-end Global mutex deadlocks on nested callbacks')
      for (const width of [60, 90, 140]) {
        const lines = h.dock.render(width)
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[38;')
          }
        }
        const headerPlain = stripTerminalSequences(lines[0] ?? '')
        expect(headerPlain).toContain('#dead-ends')
        if (width >= 110) {
          expect(headerPlain).toContain('POST TO #dead-ends · HARD CONSTRAINT')
        } else {
          expect(headerPlain).toContain('HARD CONSTRAINT')
        }
      }

      h.dock.handleInput('\r')
      expect(h.submits).toHaveLength(1)
      expect(h.submits[0]).toEqual({
        targetAgentId: null,
        message: 'Global mutex deadlocks on nested callbacks',
        rawInput: '/dead-end Global mutex deadlocks on nested callbacks',
        command: 'dead_end',
      })

      // Full `/finding` shows broadcast cue across 60/90/140 cols
      h.dock.setText('/finding Sorted index eliminates merge step')
      for (const width of [60, 90, 140]) {
        const lines = h.dock.render(width)
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const headerPlain = stripTerminalSequences(lines[0] ?? '')
        expect(headerPlain).toContain('#findings')
        if (width >= 110) {
          expect(headerPlain).toContain('POST TO #findings · BROADCAST')
        } else {
          expect(headerPlain).toContain('BROADCAST')
        }
      }

      h.dock.handleInput('\r')
      expect(h.submits).toHaveLength(2)
      expect(h.submits[1]).toEqual({
        targetAgentId: null,
        message: 'Sorted index eliminates merge step',
        rawInput: '/finding Sorted index eliminates merge step',
        command: 'finding',
      })
    }
  })

  it('enforces the Filtration-Only Accent Rule on disabled whiteboard target pills and passive cues across dark/light themes', () => {
    const state = makeComposerState()

    for (const appearance of ['dark', 'light'] as const) {
      const theme = createExposureTheme({ color: 'truecolor', appearance })
      const h = createDockHarness({ state, color: 'truecolor', appearance, width: 140 })

      // Even if recipient was previously cycled to a child agent, typing /dead-end disables the pill
      // and must render it in neutral Z10 on Z5 (never FILTRATION).
      h.dock.cycleRecipientTarget()
      expect(h.dock.getRecipientTarget()).toBe('a1')

      const pillOpen = (label: string, fg: 'Z10' | 'FILTRATION'): string => {
        const styled = theme.style(label, fg, 'Z5', { bold: true })
        return styled.slice(0, styled.indexOf(label) + label.length)
      }

      // Empty `/dead-end` body: pill, passive cue, and Enter action must all avoid FILTRATION
      h.dock.setText('/dead-end')
      const emptyDeadEndHeader = h.dock.render(140)[0] ?? ''
      expect(emptyDeadEndHeader).toContain(pillOpen(' To: #dead-ends ', 'Z10'))
      expect(emptyDeadEndHeader).not.toContain(pillOpen(' To: #dead-ends ', 'FILTRATION'))
      expect(emptyDeadEndHeader).toContain(
        theme.style('POST TO #dead-ends · HARD CONSTRAINT', 'Z8'),
      )
      expect(emptyDeadEndHeader).not.toContain(
        theme.style('POST TO #dead-ends · HARD CONSTRAINT', 'FILTRATION', undefined, {
          bold: true,
        }),
      )
      expect(emptyDeadEndHeader).toContain(theme.style('[Enter] Post dead end', 'Z8'))

      // Non-empty `/dead-end`: passive cue stays neutral Z9, pill stays Z10/Z5, ONLY active [Enter] uses FILTRATION
      h.dock.setText('/dead-end Avoid recursive locking')
      const readyDeadEndHeader = h.dock.render(140)[0] ?? ''
      expect(readyDeadEndHeader).toContain(pillOpen(' To: #dead-ends ', 'Z10'))
      expect(readyDeadEndHeader).not.toContain(pillOpen(' To: #dead-ends ', 'FILTRATION'))
      expect(readyDeadEndHeader).toContain(
        theme.style('POST TO #dead-ends · HARD CONSTRAINT', 'Z9'),
      )
      expect(readyDeadEndHeader).not.toContain(
        theme.style('POST TO #dead-ends · HARD CONSTRAINT', 'FILTRATION', undefined, {
          bold: true,
        }),
      )
      expect(readyDeadEndHeader).toContain(
        theme.style('[Enter] Post dead end', 'FILTRATION', undefined, { bold: true }),
      )

      // Unfocused with non-empty `/finding`: passive cue dims to Z8, pill stays Z10/Z5, never FILTRATION
      h.dock.setText('/finding Sorted input skips merge')
      h.dock.focused = false
      const unfocusedFindingHeader = h.dock.render(140)[0] ?? ''
      expect(unfocusedFindingHeader).toContain(pillOpen(' To: #findings ', 'Z10'))
      expect(unfocusedFindingHeader).not.toContain(pillOpen(' To: #findings ', 'FILTRATION'))
      expect(unfocusedFindingHeader).toContain(theme.style('POST TO #findings · BROADCAST', 'Z8'))
      expect(unfocusedFindingHeader).not.toContain(
        theme.style('POST TO #findings · BROADCAST', 'FILTRATION', undefined, { bold: true }),
      )
    }
  })

  it('shows FILTRATION NEEDS INPUT badge only when interactive and pending question exists, never in readOnly mode', () => {
    const pendingQuestion = {
      id: 'q-dock-1',
      agentId: 'a0',
      question: 'Use PostgreSQL or SQLite?',
      status: 'pending' as const,
      createdAt: '2027-01-02T04:00:00.000Z',
    }
    const interactiveState = makeComposerState({ pendingQuestion })
    const h = createDockHarness({ state: interactiveState, color: 'truecolor', width: 120 })
    const header = h.dock.render(120)[0] ?? ''
    const pill = h.theme.filtrationPill('NEEDS INPUT')
    const pillPrefix = pill.slice(0, pill.indexOf(' NEEDS INPUT ') + ' NEEDS INPUT '.length)
    expect(header).toContain(pillPrefix)

    const readOnlyDock = createDockHarness({
      state: makeComposerState({ pendingQuestion, readOnly: true }),
      color: 'truecolor',
      width: 120,
    })
    expect(readOnlyDock.dock.isVisible()).toBe(false)
    expect(readOnlyDock.dock.render(120)).toEqual([])
  })
})
