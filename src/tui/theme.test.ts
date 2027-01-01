import {
  colorToRgb,
  CURSOR_MARKER,
  renderFakeCursor,
  stripTerminalSequences,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import {
  ansiSequenceLength,
  createExposureTheme,
  EXPOSURE_DARK_RAW_TOKENS,
  EXPOSURE_LIGHT_RAW_TOKENS,
  EXPOSURE_RAW_TOKENS,
  getExposureRawTokens,
  HATCH_GLYPHS,
  isExposureSelectedListRow,
  padLinesToMinRows,
  resolveExposureAppearance,
  resolveExposureColorMode,
  ZONE_SWATCH_TOKENS,
  type ZoneToken,
} from './theme'
import { computeRelativeLuminance } from './theme-detect'

function contrastRatio(
  fg: { readonly r: number; readonly g: number; readonly b: number },
  bg: { readonly r: number; readonly g: number; readonly b: number },
): number {
  const l1 = computeRelativeLuminance(fg)
  const l2 = computeRelativeLuminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

describe('Exposure Record theme', () => {
  it('resolves NO_COLOR and TERM=dumb to color mode none', () => {
    expect(resolveExposureColorMode({ env: { NO_COLOR: '1' } })).toBe('none')
    expect(resolveExposureColorMode({ env: { TERM: 'dumb' } })).toBe('none')
    expect(resolveExposureColorMode({ color: '256color', env: { NO_COLOR: '1' } })).toBe('256color')
    expect(resolveExposureColorMode({ color: 'truecolor' })).toBe('truecolor')
  })

  it('pre-caches all 11 zone steps Z0-Z10 and FILTRATION OKLCH token as RGB', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    expect(Object.keys(theme.colors)).toEqual(Object.keys(EXPOSURE_RAW_TOKENS))
    for (const token of ZONE_SWATCH_TOKENS) {
      expect(theme.colors[token].kind).toBe('rgb')
    }
    const filtrationRgb = colorToRgb(theme.colors.FILTRATION)
    expect(filtrationRgb.r).toBeGreaterThan(200)
    expect(filtrationRgb.g).toBeLessThan(90)
    expect(filtrationRgb.b).toBeGreaterThan(120)
  })

  it('emits truecolor and 256-color ANSI codes when color is enabled', () => {
    const truecolor = createExposureTheme({ color: 'truecolor' })
    const styled24 = truecolor.style('ALERT', 'FILTRATION', undefined, { bold: true })
    expect(styled24).toContain('\u001b[38;2;')
    expect(stripTerminalSequences(styled24)).toBe('ALERT')

    const color256 = createExposureTheme({ color: '256color' })
    const styled8 = color256.style('ALERT', 'FILTRATION', 'GATE_BG')
    expect(styled8).toContain('\u001b[38;5;')
    expect(styled8).toContain('\u001b[48;5;')
    expect(stripTerminalSequences(styled8)).toBe('ALERT')
  })

  it('strips all ANSI escape sequences in NO_COLOR mode while keeping non-color glyphs', () => {
    const theme = createExposureTheme({ color: 'none' })
    expect(theme.isNoColor).toBe(true)

    const samples = [
      theme.style('SPRAWL', 'Z10', 'Z2', { bold: true }),
      theme.zoneSwatch(),
      theme.slotGauge(4, 6),
      theme.filtrationPill('FILTER · STEER'),
      theme.hotkey('s', true),
      theme.hotkey('x', false),
      theme.hatch('queued'),
      theme.hatch('sleeping'),
      theme.hatch('running'),
      theme.hatch('leading', true),
      theme.hatch('conflict'),
      theme.alignLeftRight('LEFT', 'RIGHT', 30, 'Z2'),
    ]

    for (const sample of samples) {
      expect(sample).not.toContain('\u001b[')
    }
    expect(theme.slotGauge(4, 6)).toBe('▓▓▓▓░░')
    expect(theme.filtrationPill('FILTER · GATE')).toBe('[FILTER · GATE]')
    expect(theme.hotkey('s', true)).toBe('[s]')
    expect(theme.hotkey('x', false)).toBe('(x)')
    expect(HATCH_GLYPHS).toEqual({
      queued: '··',
      sleeping: '░░',
      running: '▒▒',
      leading: '▓▓',
      conflict: '╳╳',
    })

    // paintLine in NO_COLOR strips SGR/OSC sequences while preserving APC cursor markers
    const withMarkers = `\u001b[38;2;224;60;145m▸ \u001b[0m${CURSOR_MARKER}${renderFakeCursor('a')}bc\u001b]8;;https://example.com\u0007`
    const painted = theme.paintLine(withMarkers, 12, 'Z4')
    expect(painted).not.toContain('\u001b[')
    expect(painted).not.toContain('\u001b]')
    expect(painted).toContain(CURSOR_MARKER)
    expect(painted).toContain(renderFakeCursor('a'))
    expect(visibleWidth(painted)).toBeLessThanOrEqual(12)
  })

  it('keeps painted and aligned lines strictly within width', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    for (const width of [20, 60, 90, 140]) {
      const aligned = theme.alignLeftRight(
        `${theme.filtrationPill('FILTER · GATE')} Very long hypothesis title that should truncate gracefully without overflowing`,
        '[a] Accept · [s] Steer · [e] Expand',
        width,
        'GATE_BG',
      )
      expect(visibleWidth(aligned)).toBeLessThanOrEqual(width)
    }
  })

  it('provides a complete MarkdownTheme for pi-tui Markdown', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const mdTheme = theme.markdownTheme('Z4')
    expect(stripTerminalSequences(mdTheme.heading('Title'))).toBe('Title')
    expect(stripTerminalSequences(mdTheme.code('const x = 1'))).toBe('const x = 1')
    expect(stripTerminalSequences(mdTheme.bold('strong'))).toBe('strong')
    expect(stripTerminalSequences(mdTheme.strikethrough('old'))).toBe('old')
    expect(stripTerminalSequences(mdTheme.link('docs'))).toBe('docs')
    expect(stripTerminalSequences(mdTheme.linkUrl('https://example.com'))).toBe(
      'https://example.com',
    )
    expect(stripTerminalSequences(mdTheme.quote('note'))).toBe('note')
    expect(stripTerminalSequences(mdTheme.quoteBorder('│'))).toBe('│')
    expect(stripTerminalSequences(mdTheme.codeBlock('fn()'))).toBe('fn()')
    expect(stripTerminalSequences(mdTheme.codeBlockBorder('```'))).toBe('```')
    expect(stripTerminalSequences(mdTheme.hr('---'))).toBe('---')
    expect(stripTerminalSequences(mdTheme.listBullet('- '))).toBe('- ')
    expect(stripTerminalSequences(mdTheme.italic('em'))).toBe('em')
    expect(stripTerminalSequences(mdTheme.underline('u'))).toBe('u')
  })

  it('defines calibrated light archival-paper palette with zero hue drift and WCAG contrast guarantees', () => {
    expect(EXPOSURE_RAW_TOKENS).toBe(EXPOSURE_DARK_RAW_TOKENS)
    expect(getExposureRawTokens('dark')).toBe(EXPOSURE_DARK_RAW_TOKENS)
    expect(getExposureRawTokens('light')).toBe(EXPOSURE_LIGHT_RAW_TOKENS)

    const light = createExposureTheme({ color: 'truecolor', appearance: 'light' })
    expect(light.appearance).toBe('light')

    // All 11 neutral steps Z0..Z10 have zero hue drift (r === g === b) and monotonically decrease in luminance
    const neutralTokens: readonly ZoneToken[] = [
      'Z0',
      'Z1',
      'Z2',
      'Z3',
      'Z4',
      'Z5',
      'Z6',
      'Z7',
      'Z8',
      'Z9',
      'Z10',
    ]
    let prevLum = Number.POSITIVE_INFINITY
    for (const token of neutralTokens) {
      const rgb = colorToRgb(light.colors[token])
      expect(rgb.r).toBe(rgb.g)
      expect(rgb.g).toBe(rgb.b)
      const lum = computeRelativeLuminance(rgb)
      expect(lum).toBeLessThan(prevLum)
      prevLum = lum
    }

    const lightFilt = colorToRgb(light.colors.FILTRATION)
    const lightZ0 = colorToRgb(light.colors.Z0)
    const lightZ2 = colorToRgb(light.colors.Z2)
    const lightZ3 = colorToRgb(light.colors.Z3)
    const lightZ4 = colorToRgb(light.colors.Z4)
    const lightZ5 = colorToRgb(light.colors.Z5)
    const lightZ8 = colorToRgb(light.colors.Z8)
    const lightZ9 = colorToRgb(light.colors.Z9)
    const lightZ10 = colorToRgb(light.colors.Z10)
    const lightGateBg = colorToRgb(light.colors.GATE_BG)
    const lightSheetBg = colorToRgb(light.colors.FILTRATION_SHEET_BG)

    // Dichroic filtration clears >= 4.5:1 across all paper surfaces & >= 7:1 inverted FILTER · GATE pill
    for (const bg of [lightZ0, lightZ2, lightZ3, lightZ4, lightZ5, lightGateBg, lightSheetBg]) {
      expect(contrastRatio(lightFilt, bg)).toBeGreaterThanOrEqual(4.5)
    }
    expect(contrastRatio(lightZ0, lightFilt)).toBeGreaterThanOrEqual(7)
    // Primary/body ink clears AAA (>= 7:1) and tracked legend clears AA (>= 4.5:1)
    expect(contrastRatio(lightZ10, lightZ4)).toBeGreaterThanOrEqual(7)
    expect(contrastRatio(lightZ9, lightZ4)).toBeGreaterThanOrEqual(7)
    expect(contrastRatio(lightZ8, lightZ5)).toBeGreaterThanOrEqual(4.5)

    // 256-color and NO_COLOR work cleanly in light appearance
    const light256 = createExposureTheme({ color: '256color', appearance: 'light' })
    const styled256 = light256.style('FILTER', 'FILTRATION', 'GATE_BG')
    expect(styled256).toContain('\u001b[38;5;')
    expect(styled256).toContain('\u001b[48;5;')
    expect(stripTerminalSequences(styled256)).toBe('FILTER')

    const lightNoColor = createExposureTheme({ color: 'none', appearance: 'light' })
    expect(lightNoColor.appearance).toBe('light')
    expect(lightNoColor.filtrationPill('FILTER · GATE')).toBe('[FILTER · GATE]')
    expect(lightNoColor.style('Body', 'Z9', 'Z3')).toBe('Body')
  })

  it('resolves appearance from options/mode/COLORFGBG and supports live setAppearance switching', () => {
    expect(resolveExposureAppearance({})).toBe('dark')
    expect(resolveExposureAppearance({ appearance: 'light' })).toBe('light')
    expect(resolveExposureAppearance({ mode: 'light' })).toBe('light')
    expect(resolveExposureAppearance({ mode: 'dark', env: { COLORFGBG: '0;15' } })).toBe('dark')
    expect(resolveExposureAppearance({ mode: 'auto', env: { COLORFGBG: '0;15' } })).toBe('light')
    expect(resolveExposureAppearance({ mode: 'auto', env: { COLORFGBG: '15;0' } })).toBe('dark')

    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const darkZ3Bg = theme.paintLine('hello', 10, 'Z3')
    const darkFiltRgb = colorToRgb(theme.colors.FILTRATION)
    expect(theme.setAppearance('dark')).toBe(false)
    expect(theme.setAppearance('light')).toBe(true)
    expect(theme.appearance).toBe('light')

    const lightZ3Bg = theme.paintLine('hello', 10, 'Z3')
    const lightFiltRgb = colorToRgb(theme.colors.FILTRATION)
    expect(lightZ3Bg).not.toBe(darkZ3Bg)
    expect(lightFiltRgb).not.toEqual(darkFiltRgb)
    expect(stripTerminalSequences(lightZ3Bg).trim()).toBe('hello')
  })

  it('enforces explicit default foreground ink on paintLine and restores fg/bg across SGR resets in dark, light, and NO_COLOR', () => {
    for (const appearance of ['dark', 'light'] as const) {
      const theme = createExposureTheme({ color: 'truecolor', appearance })
      const z10 = colorToRgb(theme.colors.Z10)
      const z4 = colorToRgb(theme.colors.Z4)
      const fgSeq = `\u001b[38;2;${String(z10.r)};${String(z10.g)};${String(z10.b)}m`
      const bgSeq = `\u001b[48;2;${String(z4.r)};${String(z4.g)};${String(z4.b)}m`

      const painted = theme.paintLine(
        `${theme.style('prefix', 'Z8')} plain\u001b[0m after`,
        24,
        'Z4',
        'Z10',
      )
      expect(painted).toContain(fgSeq)
      expect(painted).toContain(bgSeq)
      expect(painted).toContain(`\u001b[39m${fgSeq}`)
      expect(painted).toContain(`\u001b[0m${fgSeq}${bgSeq}`)
      expect(visibleWidth(painted)).toBeLessThanOrEqual(24)
      expect(stripTerminalSequences(painted).trim()).toBe('prefix plain after')
    }

    const noColor = createExposureTheme({ color: 'none', appearance: 'light' })
    const plainLine = noColor.paintLine('plain input text', 20, 'Z4', 'Z10')
    expect(plainLine).not.toContain('\u001b[')
    expect(plainLine.trim()).toBe('plain input text')
  })

  it('pads lines to minRows with calibrated zone backgrounds and detects selected list rows in color and NO_COLOR', () => {
    const light = createExposureTheme({ color: 'truecolor', appearance: 'light' })
    const noColor = createExposureTheme({ color: 'none', appearance: 'dark' })

    const lines = [light.paintLine('row 1', 12, 'Z3')]
    padLinesToMinRows(lines, 4, 12, light, 'Z3')
    expect(lines).toHaveLength(4)
    for (const line of lines) {
      expect(visibleWidth(line)).toBe(12)
      expect(line).toContain('\u001b[48;2;')
    }

    expect(isExposureSelectedListRow(`${light.style('▎ ', 'FILTRATION')}item`, light)).toBe(true)
    expect(isExposureSelectedListRow('  item', light)).toBe(false)
    expect(isExposureSelectedListRow('> item', light)).toBe(false)
    expect(isExposureSelectedListRow('> item', noColor)).toBe(true)
    expect(isExposureSelectedListRow('  item', noColor)).toBe(false)
  })

  it('exposes fgAnsi for color and NO_COLOR themes and exports ansiSequenceLength for CSI/OSC/APC escapes', () => {
    const dark = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const noColor = createExposureTheme({ color: 'none' })

    const filtFg = dark.fgAnsi('FILTRATION')
    expect(filtFg.startsWith('\u001b[38;2;')).toBe(true)
    expect(filtFg.endsWith('m')).toBe(true)
    expect(dark.style('x', 'FILTRATION').startsWith(filtFg)).toBe(true)
    expect(noColor.fgAnsi('FILTRATION')).toBe('')

    expect(ansiSequenceLength('plain', 0)).toBe(0)
    expect(ansiSequenceLength('\u001b[38;2;1;2;3mtext', 0)).toBe('\u001b[38;2;1;2;3m'.length)
    expect(ansiSequenceLength('\u001b]8;;https://example.com\u0007link', 0)).toBe(
      '\u001b]8;;https://example.com\u0007'.length,
    )
    expect(ansiSequenceLength('\u001b_pi:c\u001b\\tail', 0)).toBe('\u001b_pi:c\u001b\\'.length)
  })
})
