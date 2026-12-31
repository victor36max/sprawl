import {
  parseTerminalColorSchemeReport,
  type RgbColor,
  type TerminalColors,
  type TerminalColorScheme,
  type TUI,
} from '@earendil-works/pi-tui'
import type {
  ExposureAppearance,
  ExposureTheme,
  ExposureThemeMode,
  ExposureThemeOptions,
} from './theme'

/**
 * WCAG 2.1 contrast crossover between pure black and pure white (sqrt(1.05 * 0.05) - 0.05 ≈ 0.1791).
 * Backgrounds at or above this relative luminance pair better with dark ink (light theme).
 */
export const LIGHT_LUMINANCE_THRESHOLD = 0.179

export const DEFAULT_TERMINAL_COLOR_QUERY_TIMEOUT_MS = 150

function srgbChannelToLinear(channel: number): number {
  const clamped = Math.max(0, Math.min(255, channel)) / 255
  return clamped <= 0.04045 ? clamped / 12.92 : ((clamped + 0.055) / 1.055) ** 2.4
}

/**
 * Compute WCAG 2.1 sRGB relative luminance in [0, 1].
 */
export function computeRelativeLuminance(rgb: RgbColor): number {
  return (
    0.2126 * srgbChannelToLinear(rgb.r) +
    0.7152 * srgbChannelToLinear(rgb.g) +
    0.0722 * srgbChannelToLinear(rgb.b)
  )
}

/**
 * Determine terminal appearance from OSC 10/11 colors.
 * Uses reported `background` luminance first; falls back to inverted `foreground` luminance
 * when `background` is absent.
 */
export function detectAppearanceFromTerminalColors(
  colors: TerminalColors,
): ExposureAppearance | undefined {
  if (colors.background !== undefined) {
    return computeRelativeLuminance(colors.background) >= LIGHT_LUMINANCE_THRESHOLD
      ? 'light'
      : 'dark'
  }
  if (colors.foreground !== undefined) {
    return computeRelativeLuminance(colors.foreground) < LIGHT_LUMINANCE_THRESHOLD
      ? 'light'
      : 'dark'
  }
  return undefined
}

/**
 * Parse `COLORFGBG` (e.g. `"0;15"`, `"15;0"`, `"0;default;15"`).
 * Per standard terminal conventions: `bg >= 7 && bg !== 8` indicates a light background.
 */
export function parseColorFgBgAppearance(
  rawValue: string | undefined,
): ExposureAppearance | undefined {
  if (rawValue === undefined) {
    return undefined
  }
  const trimmed = rawValue.trim()
  if (trimmed.length === 0) {
    return undefined
  }
  const parts = trimmed.split(';')
  if (parts.length < 2) {
    return undefined
  }
  const rawBg = parts[parts.length - 1]?.trim()
  if (rawBg === undefined || !/^\d+$/.test(rawBg)) {
    return undefined
  }
  const bg = Number.parseInt(rawBg, 10)
  if (!Number.isSafeInteger(bg)) {
    return undefined
  }
  return bg >= 7 && bg !== 8 ? 'light' : 'dark'
}

/**
 * Parse a DEC mode 2031 live color-scheme report (`CSI ? 997 ; 1|2 n`) via pi-tui.
 */
export function parseTerminalColorSchemeAppearance(data: string): ExposureAppearance | undefined {
  return parseTerminalColorSchemeReport(data)
}

export function resolveInitialThemePreference(
  options: ExposureThemeOptions = {},
): ExposureThemeMode {
  if (options.appearance !== undefined) {
    return options.appearance
  }
  return options.mode ?? 'auto'
}

export function resolveInitialAppearanceForAutoMode(
  options: ExposureThemeOptions = {},
  initialDetected?: ExposureAppearance,
): ExposureAppearance {
  const preference = resolveInitialThemePreference(options)
  if (preference === 'dark' || preference === 'light') {
    return preference
  }
  if (initialDetected !== undefined) {
    return initialDetected
  }
  const env = options.env ?? process.env
  return parseColorFgBgAppearance(env['COLORFGBG']) ?? 'dark'
}

export type TerminalColorQueryHost = Pick<
  TUI,
  'queryTerminalColors' | 'onTerminalColorSchemeChange' | 'setTerminalColorSchemeNotifications'
>

export interface TerminalThemeControllerOptions {
  readonly tui: TerminalColorQueryHost
  readonly theme: ExposureTheme
  readonly themeOptions?: ExposureThemeOptions
  readonly initialDetectedAppearance?: ExposureAppearance
  readonly onAppearanceChange?: (appearance: ExposureAppearance) => void
}

/**
 * Coordinates automatic terminal background detection (OSC 10/11 + late replies + DEC mode 2031
 * live scheme changes + COLORFGBG fallback) and explicit user theme overrides (`auto|dark|light`).
 */
export class TerminalThemeController {
  private readonly tui: TerminalColorQueryHost
  private readonly theme: ExposureTheme
  private readonly envFallback: ExposureAppearance | undefined
  private readonly timeoutMs: number
  private readonly disableQuery: boolean
  private readonly onAppearanceChange: ((appearance: ExposureAppearance) => void) | undefined

  private preference: ExposureThemeMode
  private detectedAppearance: ExposureAppearance | undefined
  private unsubscribeScheme: (() => void) | undefined
  private active = false
  private oscQueryStarted = false

  constructor(options: TerminalThemeControllerOptions) {
    this.tui = options.tui
    this.theme = options.theme
    this.onAppearanceChange = options.onAppearanceChange

    const themeOpts = options.themeOptions ?? {}
    const env = themeOpts.env ?? process.env
    this.envFallback = parseColorFgBgAppearance(env['COLORFGBG'])
    this.timeoutMs = Math.max(
      1,
      Math.floor(themeOpts.terminalColorQueryTimeoutMs ?? DEFAULT_TERMINAL_COLOR_QUERY_TIMEOUT_MS),
    )
    this.disableQuery = themeOpts.disableTerminalColorQuery === true
    this.preference = resolveInitialThemePreference(themeOpts)
    this.detectedAppearance = options.initialDetectedAppearance

    const initial = this.computeEffectiveAppearance()
    this.theme.setAppearance(initial)
  }

  getPreference(): ExposureThemeMode {
    return this.preference
  }

  getAppearance(): ExposureAppearance {
    return this.theme.appearance
  }

  getDetectedAppearance(): ExposureAppearance | undefined {
    return this.detectedAppearance
  }

  start(): void {
    if (this.active) {
      return
    }
    this.active = true
    if (this.theme.isNoColor || this.disableQuery) {
      return
    }

    this.unsubscribeScheme = this.tui.onTerminalColorSchemeChange((scheme: TerminalColorScheme) => {
      if (!this.active) {
        return
      }
      this.handleDetectedAppearance(scheme)
    })
    this.tui.setTerminalColorSchemeNotifications(true)

    if (this.preference === 'auto') {
      this.startOscQuery()
    }
  }

  stop(): void {
    this.active = false
    this.oscQueryStarted = false
    this.unsubscribeScheme?.()
    this.unsubscribeScheme = undefined
  }

  setPreference(next: ExposureThemeMode): ExposureAppearance {
    this.preference = next
    const target = this.computeEffectiveAppearance()
    this.applyAppearance(target)
    if (
      next === 'auto' &&
      this.active &&
      !this.oscQueryStarted &&
      !this.theme.isNoColor &&
      !this.disableQuery
    ) {
      this.startOscQuery()
    }
    return this.theme.appearance
  }

  private computeEffectiveAppearance(): ExposureAppearance {
    if (this.preference === 'dark' || this.preference === 'light') {
      return this.preference
    }
    return this.detectedAppearance ?? this.envFallback ?? 'dark'
  }

  private startOscQuery(): void {
    this.oscQueryStarted = true
    void this.tui
      .queryTerminalColors({
        timeoutMs: this.timeoutMs,
        onLateReply: (colors) => {
          this.handleOscColors(colors)
        },
      })
      .then((colors) => {
        this.handleOscColors(colors)
      })
      .catch(() => {
        // Ignore terminal query errors; COLORFGBG / dark fallback stays active.
      })
  }

  private handleOscColors(colors: TerminalColors): void {
    if (!this.active) {
      return
    }
    const detected = detectAppearanceFromTerminalColors(colors)
    if (detected !== undefined) {
      this.handleDetectedAppearance(detected)
    }
  }

  private handleDetectedAppearance(detected: ExposureAppearance): void {
    this.detectedAppearance = detected
    if (this.preference === 'auto') {
      this.applyAppearance(detected)
    }
  }

  private applyAppearance(next: ExposureAppearance): void {
    if (this.theme.setAppearance(next)) {
      this.onAppearanceChange?.(next)
    }
  }
}
