import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { formatMentionsHeaderSuffix, highlightMentionsInAnsiLine } from './mentions'
import { createExposureTheme } from './theme'

describe('tui/mentions', () => {
  it('highlights @agentId and @all mentions while preserving visible width, SGR colors, and NO_COLOR purity', () => {
    const known = new Set(['a0', 'a1', 'a2.1'])

    for (const appearance of ['dark', 'light'] as const) {
      const theme = createExposureTheme({ color: 'truecolor', appearance })
      const baseLine = theme.style('Ping @a2.1 and @all; skip foo@a1.com & @scope/pkg', 'Z9')
      const highlighted = highlightMentionsInAnsiLine(baseLine, theme, {
        bgToken: 'Z4',
        restoreFgToken: 'Z9',
        knownAgentIds: known,
      })

      expect(stripTerminalSequences(highlighted)).toBe(stripTerminalSequences(baseLine))
      expect(visibleWidth(highlighted)).toBe(visibleWidth(baseLine))
      // Highlighted output must inject bold FILTRATION styling for mentions
      expect(highlighted).not.toBe(baseLine)
      expect(highlighted).toContain('\u001b[1m@a2.1\u001b[22m')
      expect(highlighted).toContain('\u001b[1m@all\u001b[22m')
      expect(highlighted).not.toContain('\u001b[1m@a1.com')
      expect(highlighted).not.toContain('\u001b[1m@scope')
    }

    // NO_COLOR mode emits zero ANSI escapes
    const noColorTheme = createExposureTheme({ color: 'none' })
    const plain = 'Ping @a2.1 and @all'
    const noColorOut = highlightMentionsInAnsiLine(plain, noColorTheme, { knownAgentIds: known })
    expect(noColorOut).toBe(plain)
    expect(noColorOut).not.toContain('\u001b[')
  })

  it('formats compact header target suffixes for explicit mentions with truncation past 3 targets', () => {
    const colorTheme = createExposureTheme({ color: 'truecolor' })
    const noColorTheme = createExposureTheme({ color: 'none' })

    expect(formatMentionsHeaderSuffix(undefined, colorTheme)).toBe('')
    expect(formatMentionsHeaderSuffix([], colorTheme)).toBe('')

    const one = formatMentionsHeaderSuffix(['a2.1'], colorTheme)
    expect(stripTerminalSequences(one)).toBe(' → @a2.1')
    expect(one).toContain('\u001b[1m@a2.1\u001b[22m')

    const many = formatMentionsHeaderSuffix(['a1', 'a2', 'a2.1', 'a3'], noColorTheme)
    expect(many).toBe(' → @a1, @a2, @a2.1 +1')
    expect(many).not.toContain('\u001b[')
  })

  it('downgrades inline @mentions and header suffixes from FILTRATION to Z10 when passive is true', () => {
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const filtrationFg = theme.fgAnsi('FILTRATION')
    const z10Fg = theme.fgAnsi('Z10')
    const known = new Set(['a0', 'a1', 'a2.1'])
    const baseLine = theme.style('Ping @a2.1 and @all', 'Z9')

    const liveInline = highlightMentionsInAnsiLine(baseLine, theme, {
      bgToken: 'Z4',
      restoreFgToken: 'Z9',
      knownAgentIds: known,
      passive: false,
    })
    expect(liveInline).toContain(filtrationFg)

    const passiveInline = highlightMentionsInAnsiLine(baseLine, theme, {
      bgToken: 'Z4',
      restoreFgToken: 'Z9',
      knownAgentIds: known,
      passive: true,
    })
    expect(passiveInline).not.toContain(filtrationFg)
    expect(passiveInline).toContain(z10Fg)
    expect(passiveInline).toContain('\u001b[1m@a2.1\u001b[22m')

    const liveSuffix = formatMentionsHeaderSuffix(['a2.1'], theme, false)
    expect(liveSuffix).toContain(filtrationFg)

    const passiveSuffix = formatMentionsHeaderSuffix(['a2.1'], theme, true)
    expect(passiveSuffix).not.toContain(filtrationFg)
    expect(passiveSuffix).toContain(z10Fg)
    expect(stripTerminalSequences(passiveSuffix)).toBe(' → @a2.1')
  })
})
