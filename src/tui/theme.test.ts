import {
  colorToRgb,
  CURSOR_MARKER,
  renderFakeCursor,
  stripTerminalSequences,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import {
  createExposureTheme,
  EXPOSURE_RAW_TOKENS,
  HATCH_GLYPHS,
  resolveExposureColorMode,
  ZONE_SWATCH_TOKENS,
} from './theme'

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
    const styled24 = truecolor.style('STOP Δ', 'FILTRATION', undefined, { bold: true })
    expect(styled24).toContain('\u001b[38;2;')
    expect(stripTerminalSequences(styled24)).toBe('STOP Δ')

    const color256 = createExposureTheme({ color: '256color' })
    const styled8 = color256.style('STOP Δ', 'FILTRATION', 'GATE_BG')
    expect(styled8).toContain('\u001b[38;5;')
    expect(styled8).toContain('\u001b[48;5;')
    expect(stripTerminalSequences(styled8)).toBe('STOP Δ')
  })

  it('strips all ANSI escape sequences in NO_COLOR mode while keeping non-color glyphs', () => {
    const theme = createExposureTheme({ color: 'none' })
    expect(theme.isNoColor).toBe(true)

    const samples = [
      theme.style('SPRAWL', 'Z10', 'Z2', { bold: true }),
      theme.zoneSwatch(),
      theme.slotGauge(4, 6),
      theme.filtrationPill('FILTER · GATE'),
      theme.hotkey('s', true),
      theme.hotkey('x', false),
      theme.hatch('queued'),
      theme.hatch('sleeping'),
      theme.hatch('running'),
      theme.hatch('leading', true),
      theme.hatch('conflict'),
      theme.alignLeftRight('LEFT', 'RIGHT', 30, 'Z2'),
      theme.bgFill('Z4')('hello'),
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
})
