import {
  backgroundAnsi,
  type Color,
  colorToRgb,
  foregroundAnsi,
  getTerminalColorMode,
  type MarkdownTheme,
  parseColor,
  rgbColor,
  styleText,
  styleTextWithAnsi,
  type TerminalColorMode,
  type TextAttributes,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui'
import type { HatchState } from './types'

export type ExposureColorMode = TerminalColorMode | 'none'

export type ZoneToken =
  | 'Z0'
  | 'Z1'
  | 'Z2'
  | 'Z3'
  | 'Z4'
  | 'Z5'
  | 'Z6'
  | 'Z7'
  | 'Z8'
  | 'Z9'
  | 'Z10'
  | 'FILTRATION'
  | 'GATE_BG'
  | 'FILTRATION_SHEET_BG'

export const EXPOSURE_RAW_TOKENS: Readonly<Record<ZoneToken, string>> = Object.freeze({
  Z0: '#101113',
  Z1: '#141619',
  Z2: '#181a1d',
  Z3: '#1b1d21',
  Z4: '#22252b',
  Z5: '#2a2d33',
  Z6: '#4d535d',
  Z7: '#676d76',
  Z8: '#838a94',
  Z9: '#c7ccd4',
  Z10: '#f0f2f5',
  FILTRATION: 'oklch(62% 0.21 350)',
  GATE_BG: '#22161d',
  FILTRATION_SHEET_BG: '#252229',
})

export const ZONE_SWATCH_TOKENS: readonly ZoneToken[] = Object.freeze([
  'Z0',
  'Z2',
  'Z4',
  'Z6',
  'Z8',
  'Z9',
  'Z10',
])

export const HATCH_GLYPHS: Readonly<Record<HatchState, string>> = Object.freeze({
  queued: '··',
  sleeping: '░░',
  running: '▒▒',
  leading: '▓▓',
  conflict: '╳╳',
})

export interface ExposureThemeOptions {
  readonly color?: ExposureColorMode
  readonly env?: Readonly<Record<string, string | undefined>>
}

interface CachedTokenAnsi {
  readonly color: Color
  readonly fg: string | undefined
  readonly bg: string | undefined
}

export function resolveExposureColorMode(options: ExposureThemeOptions = {}): ExposureColorMode {
  if (options.color !== undefined) {
    return options.color
  }
  const env = options.env ?? process.env
  const noColor = env['NO_COLOR']
  if (noColor !== undefined && noColor !== '') {
    return 'none'
  }
  if (env['TERM'] === 'dumb') {
    return 'none'
  }
  return getTerminalColorMode()
}

function cacheRgbColor(raw: string): Color {
  const parsed = parseColor(raw)
  const { r, g, b } = colorToRgb(parsed)
  return rgbColor(r, g, b)
}

function ansiSequenceLength(str: string, pos: number): number {
  if (pos >= str.length || str.charCodeAt(pos) !== 0x1b) {
    return 0
  }
  const next = str.charCodeAt(pos + 1)
  if (next === 0x5b) {
    for (let j = pos + 2; j < str.length; j++) {
      const c = str.charCodeAt(j)
      if (c >= 0x40 && c <= 0x7e) {
        return j + 1 - pos
      }
    }
    return 0
  }
  if (next === 0x5d || next === 0x5f) {
    for (let j = pos + 2; j < str.length; j++) {
      const c = str.charCodeAt(j)
      if (c === 0x07) {
        return j + 1 - pos
      }
      if (c === 0x1b && str.charCodeAt(j + 1) === 0x5c) {
        return j + 2 - pos
      }
    }
    return 0
  }
  return 0
}

function stripNonApcSequences(str: string): string {
  if (!str.includes('\u001b')) {
    return str
  }
  let result = ''
  let i = 0
  while (i < str.length) {
    const length = ansiSequenceLength(str, i)
    if (length > 0) {
      // Preserve APC sequences (ESC _) such as pi-tui CURSOR_MARKER and fake-cursor markers.
      if (str.charCodeAt(i + 1) === 0x5f) {
        result += str.slice(i, i + length)
      }
      i += length
      continue
    }
    result += str[i] ?? ''
    i += 1
  }
  return result
}

export interface ExposureTheme {
  readonly mode: ExposureColorMode
  readonly isNoColor: boolean
  readonly colors: Readonly<Record<ZoneToken, Color>>
  style(text: string, fgToken?: ZoneToken, bgToken?: ZoneToken, attrs?: TextAttributes): string
  bgFill(bgToken: ZoneToken): (text: string) => string
  paintLine(content: string, width: number, bgToken?: ZoneToken): string
  alignLeftRight(left: string, right: string, width: number, bgToken?: ZoneToken): string
  hatch(state: HatchState, accentFiltration?: boolean): string
  zoneSwatch(): string
  slotGauge(activeSlots: number, maxConcurrent: number): string
  filtrationPill(label: string): string
  hotkey(key: string, enabled: boolean): string
  markdownTheme(bgToken?: ZoneToken): MarkdownTheme
}

export function createExposureTheme(options: ExposureThemeOptions = {}): ExposureTheme {
  const mode = resolveExposureColorMode(options)
  const isNoColor = mode === 'none'

  const buildTokenCache = (token: ZoneToken): CachedTokenAnsi => {
    const rgb = cacheRgbColor(EXPOSURE_RAW_TOKENS[token])
    return {
      color: rgb,
      fg: isNoColor ? undefined : foregroundAnsi(rgb, mode),
      bg: isNoColor ? undefined : backgroundAnsi(rgb, mode),
    }
  }

  const cached: Record<ZoneToken, CachedTokenAnsi> = {
    Z0: buildTokenCache('Z0'),
    Z1: buildTokenCache('Z1'),
    Z2: buildTokenCache('Z2'),
    Z3: buildTokenCache('Z3'),
    Z4: buildTokenCache('Z4'),
    Z5: buildTokenCache('Z5'),
    Z6: buildTokenCache('Z6'),
    Z7: buildTokenCache('Z7'),
    Z8: buildTokenCache('Z8'),
    Z9: buildTokenCache('Z9'),
    Z10: buildTokenCache('Z10'),
    FILTRATION: buildTokenCache('FILTRATION'),
    GATE_BG: buildTokenCache('GATE_BG'),
    FILTRATION_SHEET_BG: buildTokenCache('FILTRATION_SHEET_BG'),
  }

  const colors: Record<ZoneToken, Color> = {
    Z0: cached.Z0.color,
    Z1: cached.Z1.color,
    Z2: cached.Z2.color,
    Z3: cached.Z3.color,
    Z4: cached.Z4.color,
    Z5: cached.Z5.color,
    Z6: cached.Z6.color,
    Z7: cached.Z7.color,
    Z8: cached.Z8.color,
    Z9: cached.Z9.color,
    Z10: cached.Z10.color,
    FILTRATION: cached.FILTRATION.color,
    GATE_BG: cached.GATE_BG.color,
    FILTRATION_SHEET_BG: cached.FILTRATION_SHEET_BG.color,
  }

  const style = (
    text: string,
    fgToken?: ZoneToken,
    bgToken?: ZoneToken,
    attrs: TextAttributes = {},
  ): string => {
    if (isNoColor || text.length === 0) {
      return text
    }
    const fgAnsi = fgToken ? cached[fgToken].fg : undefined
    const bgAnsi = bgToken ? cached[bgToken].bg : undefined
    return styleTextWithAnsi(text, fgAnsi, bgAnsi, attrs)
  }

  const bgFill = (bgToken: ZoneToken): ((text: string) => string) => {
    if (isNoColor) {
      return (text: string) => text
    }
    const bgColor = cached[bgToken].color
    return (text: string) => styleText(text, { bg: bgColor }, mode)
  }

  const paintLine = (content: string, width: number, bgToken?: ZoneToken): string => {
    const safeWidth = Math.max(1, Math.floor(width))
    const fitted = truncateToWidth(content, safeWidth, '…', true)
    if (isNoColor) {
      return stripNonApcSequences(fitted)
    }
    if (!bgToken) {
      return fitted
    }
    const bgAnsi = cached[bgToken].bg
    if (!bgAnsi) {
      return fitted
    }
    const restored = fitted.replaceAll('\u001b[49m', `\u001b[49m${bgAnsi}`)
    return `${bgAnsi}${restored}\u001b[49m`
  }

  const alignLeftRight = (
    left: string,
    right: string,
    width: number,
    bgToken?: ZoneToken,
  ): string => {
    const safeWidth = Math.max(1, Math.floor(width))
    const rightWidth = visibleWidth(right)
    if (rightWidth === 0) {
      return paintLine(left, safeWidth, bgToken)
    }
    if (rightWidth >= safeWidth) {
      return paintLine(truncateToWidth(right, safeWidth, '…', false), safeWidth, bgToken)
    }
    const maxLeftWidth = Math.max(0, safeWidth - rightWidth - 1)
    if (maxLeftWidth === 0) {
      return paintLine(truncateToWidth(right, safeWidth, '…', false), safeWidth, bgToken)
    }
    const fittedLeft = truncateToWidth(left, maxLeftWidth, '…', false)
    const gap = Math.max(1, safeWidth - visibleWidth(fittedLeft) - rightWidth)
    return paintLine(`${fittedLeft}${' '.repeat(gap)}${right}`, safeWidth, bgToken)
  }

  const hatch = (state: HatchState, accentFiltration = false): string => {
    const glyph = HATCH_GLYPHS[state]
    if (isNoColor) {
      return glyph
    }
    if (accentFiltration) {
      return style(glyph, 'FILTRATION', undefined, { bold: true })
    }
    switch (state) {
      case 'leading':
        return style(glyph, 'Z10', undefined, { bold: true })
      case 'running':
        return style(glyph, 'Z9')
      case 'sleeping':
        return style(glyph, 'Z6')
      case 'queued':
        return style(glyph, 'Z7')
      case 'conflict':
      default:
        return style(glyph, 'Z7')
    }
  }

  const zoneSwatch = (): string => {
    if (isNoColor) {
      return '·░▒▓█▓▒'
    }
    return ZONE_SWATCH_TOKENS.map((token) => style('▀', token, token)).join('')
  }

  const slotGauge = (activeSlots: number, maxConcurrent: number): string => {
    const total = Math.max(1, Math.min(8, maxConcurrent))
    const filled = Math.max(
      0,
      Math.min(total, Math.round((activeSlots / Math.max(1, maxConcurrent)) * total)),
    )
    const filledCells = '▓'.repeat(filled)
    const openCells = '░'.repeat(total - filled)
    if (isNoColor) {
      return `${filledCells}${openCells}`
    }
    return `${style(filledCells, 'Z10')}${style(openCells, 'Z6')}`
  }

  const filtrationPill = (label: string): string => {
    if (isNoColor) {
      return `[${label}]`
    }
    return style(` ${label} `, 'Z0', 'FILTRATION', { bold: true })
  }

  const hotkey = (key: string, enabled: boolean): string => {
    if (isNoColor) {
      return enabled ? `[${key}]` : `(${key})`
    }
    if (enabled) {
      return style(key, 'FILTRATION', undefined, { bold: true })
    }
    return style(key, 'Z7', undefined, { dim: true })
  }

  const markdownTheme = (bgToken?: ZoneToken): MarkdownTheme => {
    const heading = (text: string): string => style(text, 'Z10', bgToken, { bold: true })
    const link = (text: string): string => style(text, 'Z10', bgToken, { underline: true })
    const linkUrl = (text: string): string => style(text, 'Z8', bgToken)
    const code = (text: string): string => style(text, 'Z10', bgToken)
    const codeBlock = (text: string): string => style(text, 'Z9', bgToken)
    const codeBlockBorder = (text: string): string => style(text, 'Z6', bgToken)
    const quote = (text: string): string => style(text, 'Z8', bgToken, { italic: true })
    const quoteBorder = (text: string): string => style(text, 'Z6', bgToken)
    const hr = (text: string): string => style(text, 'Z5', bgToken)
    const listBullet = (text: string): string => style(text, 'Z8', bgToken)
    const bold = (text: string): string => style(text, 'Z10', bgToken, { bold: true })
    const italic = (text: string): string => style(text, 'Z9', bgToken, { italic: true })
    const strikethrough = (text: string): string =>
      style(text, 'Z7', bgToken, { strikethrough: true })
    const underline = (text: string): string => style(text, 'Z10', bgToken, { underline: true })

    return {
      heading,
      link,
      linkUrl,
      code,
      codeBlock,
      codeBlockBorder,
      quote,
      quoteBorder,
      hr,
      listBullet,
      bold,
      italic,
      strikethrough,
      underline,
    }
  }

  return {
    mode,
    isNoColor,
    colors: Object.freeze(colors),
    style,
    bgFill,
    paintLine,
    alignLeftRight,
    hatch,
    zoneSwatch,
    slotGauge,
    filtrationPill,
    hotkey,
    markdownTheme,
  }
}
