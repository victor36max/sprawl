import { TuiAltScreen } from '@earendil-works/pi-tui'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createExposureTheme } from './theme'
import {
  computeRelativeLuminance,
  detectAppearanceFromTerminalColors,
  LIGHT_LUMINANCE_THRESHOLD,
  parseColorFgBgAppearance,
  parseTerminalColorSchemeAppearance,
  resolveInitialAppearanceForAutoMode,
  resolveInitialThemePreference,
  TerminalThemeController,
} from './theme-detect'
import { VirtualTerminal } from './virtual-terminal'

afterEach(() => {
  vi.useRealTimers()
})

describe('theme-detect helpers', () => {
  it('computes WCAG relative luminance accurately across dark and light RGB values', () => {
    expect(computeRelativeLuminance({ r: 0, g: 0, b: 0 })).toBe(0)
    expect(computeRelativeLuminance({ r: 255, g: 255, b: 255 })).toBeCloseTo(1, 5)
    expect(computeRelativeLuminance({ r: 16, g: 17, b: 19 })).toBeLessThan(
      LIGHT_LUMINANCE_THRESHOLD,
    )
    expect(computeRelativeLuminance({ r: 250, g: 250, b: 250 })).toBeGreaterThan(
      LIGHT_LUMINANCE_THRESHOLD,
    )
    // Clamps out-of-range inputs cleanly
    expect(computeRelativeLuminance({ r: -10, g: 300, b: 0 })).toBeGreaterThan(0.5)
  })

  it('detects terminal appearance from OSC 11 background with OSC 10 foreground fallback', () => {
    expect(detectAppearanceFromTerminalColors({ background: { r: 253, g: 246, b: 227 } })).toBe(
      'light',
    )
    expect(detectAppearanceFromTerminalColors({ background: { r: 16, g: 17, b: 19 } })).toBe('dark')
    // Background takes precedence over foreground
    expect(
      detectAppearanceFromTerminalColors({
        background: { r: 255, g: 255, b: 255 },
        foreground: { r: 240, g: 240, b: 240 },
      }),
    ).toBe('light')
    // Missing background falls back to inverted foreground luminance
    expect(detectAppearanceFromTerminalColors({ foreground: { r: 20, g: 20, b: 20 } })).toBe(
      'light',
    )
    expect(detectAppearanceFromTerminalColors({ foreground: { r: 240, g: 242, b: 245 } })).toBe(
      'dark',
    )
    // Undetermined when neither foreground nor background is reported
    expect(detectAppearanceFromTerminalColors({})).toBeUndefined()
  })

  it('parses COLORFGBG using standard bg >= 7 && bg !== 8 light detection rules', () => {
    expect(parseColorFgBgAppearance('0;15')).toBe('light')
    expect(parseColorFgBgAppearance('0;7')).toBe('light')
    expect(parseColorFgBgAppearance('0;default;15')).toBe('light')
    expect(parseColorFgBgAppearance('15;0')).toBe('dark')
    expect(parseColorFgBgAppearance('15;8')).toBe('dark')
    expect(parseColorFgBgAppearance('7;0')).toBe('dark')
    expect(parseColorFgBgAppearance(undefined)).toBeUndefined()
    expect(parseColorFgBgAppearance('')).toBeUndefined()
    expect(parseColorFgBgAppearance('15')).toBeUndefined()
    expect(parseColorFgBgAppearance('0;default')).toBeUndefined()
    expect(parseColorFgBgAppearance('0;abc')).toBeUndefined()
  })

  it('parses DEC mode 2031 live color-scheme reports via pi-tui', () => {
    expect(parseTerminalColorSchemeAppearance('\u001b[?997;2n')).toBe('light')
    expect(parseTerminalColorSchemeAppearance('\u001b[?997;1n')).toBe('dark')
    expect(parseTerminalColorSchemeAppearance('\u001b[A')).toBeUndefined()
  })

  it('resolves initial preference and appearance with explicit > detected > COLORFGBG > dark precedence', () => {
    expect(resolveInitialThemePreference({})).toBe('auto')
    expect(resolveInitialThemePreference({ mode: 'light' })).toBe('light')
    expect(resolveInitialThemePreference({ mode: 'light', appearance: 'dark' })).toBe('dark')

    expect(
      resolveInitialAppearanceForAutoMode({ mode: 'dark', env: { COLORFGBG: '0;15' } }, 'light'),
    ).toBe('dark')
    expect(
      resolveInitialAppearanceForAutoMode({ mode: 'auto', env: { COLORFGBG: '15;0' } }, 'light'),
    ).toBe('light')
    expect(resolveInitialAppearanceForAutoMode({ mode: 'auto', env: { COLORFGBG: '0;15' } })).toBe(
      'light',
    )
    expect(resolveInitialAppearanceForAutoMode({ mode: 'auto', env: {} })).toBe('dark')
  })
})

describe('TerminalThemeController lifecycle', () => {
  it('detects light background from OSC 11 reply and reacts to DEC mode 2031 live scheme updates', async () => {
    const terminal = new VirtualTerminal({ columns: 100, rows: 30 })
    const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false })
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const changes: string[] = []

    const controller = new TerminalThemeController({
      tui,
      theme,
      themeOptions: {
        color: 'truecolor',
        mode: 'auto',
        env: {},
        terminalColorQueryTimeoutMs: 50,
      },
      onAppearanceChange: (next) => {
        changes.push(next)
      },
    })

    tui.start()
    controller.start()

    // Enabling DEC mode 2031 and querying OSC 10/11 wrote control sequences to terminal
    const combined = terminal.getCombinedOutput()
    expect(combined).toContain('\u001b[?2031h')
    expect(combined).toContain('\u001b]11;?\u0007')

    // Simulate terminal replying with bright light background (OSC 11) + DA1 sentinel
    terminal.sendInput('\u001b]11;rgb:fafa/fafa/fafa\u0007')
    terminal.sendInput('\u001b[?1;2c')
    await Promise.resolve()

    expect(controller.getAppearance()).toBe('light')
    expect(theme.appearance).toBe('light')
    expect(controller.getDetectedAppearance()).toBe('light')
    expect(changes).toEqual(['light'])

    // Simulate live macOS/terminal switch back to dark via DEC mode 2031 report
    terminal.sendInput('\u001b[?997;1n')
    expect(controller.getAppearance()).toBe('dark')
    expect(changes).toEqual(['light', 'dark'])

    // Explicit user override pins appearance even if DEC mode 2031 reports a scheme change
    controller.setPreference('light')
    expect(controller.getAppearance()).toBe('light')
    terminal.sendInput('\u001b[?997;1n')
    expect(controller.getAppearance()).toBe('light')
    expect(controller.getDetectedAppearance()).toBe('dark')

    // Switching back to 'auto' immediately adopts the latest detected scheme
    controller.setPreference('auto')
    expect(controller.getAppearance()).toBe('dark')

    controller.stop()
    tui.stop({ preserveScreen: true })
    expect(terminal.getCombinedOutput()).toContain('\u001b[?2031l')
  })

  it('handles OSC 11 timeout with COLORFGBG fallback and updates cleanly on onLateReply', async () => {
    vi.useFakeTimers()
    const terminal = new VirtualTerminal({ columns: 100, rows: 30 })
    const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false })
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const changes: string[] = []

    const controller = new TerminalThemeController({
      tui,
      theme,
      themeOptions: {
        color: 'truecolor',
        mode: 'auto',
        env: { COLORFGBG: '15;0' },
        terminalColorQueryTimeoutMs: 25,
      },
      onAppearanceChange: (next) => {
        changes.push(next)
      },
    })

    expect(controller.getAppearance()).toBe('dark')

    tui.start()
    controller.start()

    // Timeout elapses before OSC reply arrives -> stays on COLORFGBG fallback ('dark')
    await vi.advanceTimersByTimeAsync(40)
    expect(controller.getAppearance()).toBe('dark')
    expect(changes).toEqual([])

    // Slow SSH link delivers late OSC 11 light reply + DA1 -> onLateReply switches to 'light'
    terminal.sendInput('\u001b]11;rgb:ffff/ffff/ffff\u0007')
    terminal.sendInput('\u001b[?1;2c')
    expect(controller.getAppearance()).toBe('light')
    expect(changes).toEqual(['light'])

    // Stop ignores subsequent scheme reports
    controller.stop()
    terminal.sendInput('\u001b[?997;1n')
    expect(controller.getAppearance()).toBe('light')
    tui.stop({ preserveScreen: true })
  })

  it('skips OSC and DEC 2031 queries when NO_COLOR is active and starts OSC query when switching from explicit to auto', async () => {
    const noColorTerm = new VirtualTerminal({ columns: 80, rows: 24 })
    const noColorTui = new TuiAltScreen(noColorTerm, false, undefined, { mouse: false })
    const noColorTheme = createExposureTheme({ color: 'none', appearance: 'dark' })
    const noColorController = new TerminalThemeController({
      tui: noColorTui,
      theme: noColorTheme,
      themeOptions: { color: 'none', mode: 'auto', env: {} },
    })

    noColorTui.start()
    noColorController.start()
    expect(noColorTerm.getCombinedOutput()).not.toContain('\u001b]11;?')
    expect(noColorTerm.getCombinedOutput()).not.toContain('\u001b[?2031h')
    noColorController.stop()
    noColorTui.stop({ preserveScreen: true })

    // Starting in explicit 'dark' does not send OSC query until user switches to 'auto'
    const term = new VirtualTerminal({ columns: 80, rows: 24 })
    const tui = new TuiAltScreen(term, false, undefined, { mouse: false })
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const controller = new TerminalThemeController({
      tui,
      theme,
      themeOptions: { color: 'truecolor', mode: 'dark', env: {}, terminalColorQueryTimeoutMs: 50 },
    })
    tui.start()
    controller.start()
    expect(term.getCombinedOutput()).not.toContain('\u001b]11;?')

    controller.setPreference('auto')
    expect(term.getCombinedOutput()).toContain('\u001b]11;?')
    term.sendInput('\u001b]11;rgb:f5f5/f5f5/f5f5\u0007')
    term.sendInput('\u001b[?1;2c')
    await Promise.resolve()
    expect(controller.getAppearance()).toBe('light')

    controller.stop()
    tui.stop({ preserveScreen: true })
  })
})
