import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { SPRAWL_MARK } from './brand'
import { createExposureTheme } from './theme'

describe('Sprawl mark', () => {
  it('preserves the same two rails and half-turn symmetry in both sizes', () => {
    const blocks = SPRAWL_MARK.large.flatMap((line) => [
      line.replaceAll(/[ ▄]/gu, '.').replaceAll(/[▀█]/gu, '#'),
      line.replaceAll(/[ ▀]/gu, '.').replaceAll(/[▄█]/gu, '#'),
    ])
    // Each pair holds the left and right dot masks on a Braille scanline.
    const masks = [
      [1, 8],
      [2, 16],
      [4, 32],
      [64, 128],
    ]
    const dots = SPRAWL_MARK.compact.flatMap((line) =>
      masks.map((pair) =>
        Array.from(line)
          .flatMap((cell) => pair.map((mask) => (cell.charCodeAt(0) & mask ? '#' : '.')))
          .join(''),
      ),
    )
    expect(dots).toEqual(blocks)
    const top = [
      '....##########',
      '...##.........',
      '..##..######..',
      '.##..##.......',
      '##..########..',
      '##.........##.',
    ]
    const bottom = top.toReversed().map((row) => Array.from(row).toReversed().join(''))
    expect(blocks).toEqual([...top, ...bottom])
  })

  it.each(['truecolor', '256color', 'none'] as const)(
    'fits fixed terminal cells in %s',
    (color) => {
      const theme = createExposureTheme({ color })
      for (const [rows, width, height] of [
        [SPRAWL_MARK.compact, 7, 3],
        [SPRAWL_MARK.large, 14, 6],
      ] as const) {
        expect(rows).toHaveLength(height)
        for (const row of rows) {
          const styled = theme.style(row, 'Z10')
          expect(visibleWidth(styled)).toBe(width)
          expect(stripTerminalSequences(styled)).toBe(row)
          if (color === 'none') expect(styled).toBe(row)
        }
      }
    },
  )
})
