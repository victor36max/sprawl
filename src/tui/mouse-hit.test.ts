import { pathToFileURL } from 'node:url'
import {
  getOsc8LinkAtColumn,
  Input,
  stripTerminalSequences,
  type TuiMouseEvent,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import {
  alignLeftRightWithHits,
  buildSegmentLine,
  findHitAt,
  findHitAtColumn,
  findPlainTextSpan,
  formatOsc8FileLink,
  isLeftClick,
  isWheelEvent,
  joinHitSegments,
  mouseHandled,
  paintLineWithHits,
  positionInputCursorOnClick,
  sanitizeMouseResult,
  toFileUrl,
} from './mouse-hit'
import { createExposureTheme } from './theme'

function makeMouseEvent(overrides: Partial<TuiMouseEvent> = {}): TuiMouseEvent {
  return {
    type: 'click',
    button: 'left',
    x: 0,
    y: 0,
    screenX: 0,
    screenY: 0,
    width: 90,
    height: 24,
    shift: false,
    alt: false,
    ctrl: false,
    ...overrides,
  }
}

describe('mouse-hit utilities', () => {
  it('classifies left-click and wheel events strictly and strips capture from results', () => {
    expect(isLeftClick(makeMouseEvent({ type: 'click', button: 'left' }))).toBe(true)
    expect(isLeftClick(makeMouseEvent({ type: 'press', button: 'left' }))).toBe(false)
    expect(isLeftClick(makeMouseEvent({ type: 'drag', button: 'left' }))).toBe(false)
    expect(isLeftClick(makeMouseEvent({ type: 'release', button: 'left' }))).toBe(false)
    expect(isLeftClick(makeMouseEvent({ type: 'click', button: 'right' }))).toBe(false)

    expect(isWheelEvent(makeMouseEvent({ type: 'wheel', button: 'none', wheelDelta: -1 }))).toBe(
      true,
    )
    expect(isWheelEvent(makeMouseEvent({ type: 'wheel', button: 'none', wheelDelta: 0 }))).toBe(
      false,
    )
    expect(isWheelEvent(makeMouseEvent({ type: 'click', button: 'left' }))).toBe(false)

    expect(mouseHandled()).toEqual({ handled: true, render: true })
    expect(mouseHandled(false)).toEqual({ handled: true, render: false })

    expect(sanitizeMouseResult(undefined)).toBeUndefined()
    expect(sanitizeMouseResult({ handled: true, capture: true, focus: true })).toEqual({
      handled: true,
    })
    expect(
      sanitizeMouseResult({ handled: true, capture: true, focus: true }, { keepFocus: true }),
    ).toEqual({
      handled: true,
      focus: true,
    })
    expect(sanitizeMouseResult({ capture: true })).toBeUndefined()
  })

  it('computes exact hit spans for aligned rows, disabled items, and truncation', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const sep = theme.style(' · ', 'Z6')
    const left = joinHitSegments<'steer' | 'prune' | 'expand'>(
      [
        { text: `${theme.hotkey('s', true)} ${theme.style('Steer', 'Z9')}`, hitId: 'steer' },
        {
          text: `${theme.hotkey('p', false)} ${theme.style('Prune', 'Z7')}`,
          hitId: 'prune',
          enabled: false,
        },
        { text: `${theme.hotkey('x', true)} ${theme.style('Expand', 'Z9')}`, hitId: 'expand' },
      ],
      sep,
      ' ',
    )
    const right = [
      {
        text: `${theme.style('q', 'Z10', undefined, { bold: true })} ${theme.style('Pause', 'Z8')}`,
        hitId: 'quit' as const,
      },
      { text: ' ' },
    ]

    const { line, hits } = alignLeftRightWithHits<'steer' | 'prune' | 'expand' | 'quit'>({
      theme,
      left,
      right,
      width: 60,
      bgToken: 'Z2',
      row: 0,
    })

    const plain = stripTerminalSequences(line)
    expect(visibleWidth(line)).toBe(60)
    expect(findHitAt(hits, plain.indexOf('s Steer') + 2, 0)).toBe('steer')
    // Disabled 'prune' must not have a hit span
    expect(findHitAt(hits, plain.indexOf('p Prune') + 2, 0)).toBeUndefined()
    expect(findHitAt(hits, plain.indexOf('x Expand') + 2, 0)).toBe('expand')
    expect(findHitAtColumn(hits, plain.indexOf('q Pause') + 2)).toBe('quit')
    expect(findHitAt(hits, 0, 1)).toBeUndefined()

    // Right-only overflow clamps cleanly
    const tight = alignLeftRightWithHits({
      theme,
      left,
      right,
      width: 6,
      bgToken: 'Z2',
    })
    expect(visibleWidth(tight.line)).toBe(6)
    expect(findHitAtColumn(tight.hits, 1)).toBe('quit')

    // Left-only row (no right segments)
    const leftOnly = alignLeftRightWithHits({
      theme,
      left,
      right: [],
      width: 40,
      bgToken: 'Z2',
    })
    expect(findHitAtColumn(leftOnly.hits, 2)).toBe('steer')
  })

  it('builds segment lines, paints lines with clamped hits, and locates plain-text spans', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const built = buildSegmentLine(
      [
        { text: '  ' },
        { text: '[Enter] Apply', hitId: 'apply' as const },
        { text: ' · ' },
        { text: '[Esc] Back', hitId: 'back' as const },
      ],
      4,
      0,
    )
    expect(built.width).toBe(28)
    expect(findHitAt(built.hits, 3, 4)).toBe('apply')
    expect(findHitAt(built.hits, 20, 4)).toBe('back')

    const painted = paintLineWithHits({
      theme,
      segments: [
        { text: ' ' },
        { text: 'alpha', hitId: 'a' as const },
        { text: ' ' },
        { text: 'beta', hitId: 'b' as const },
      ],
      width: 8,
      bgToken: 'Z4',
      row: 2,
    })
    expect(visibleWidth(painted.line)).toBe(8)
    expect(findHitAt(painted.hits, 2, 2)).toBe('a')
    expect(findHitAt(painted.hits, 7, 2)).toBe('b')
    expect(findHitAt(painted.hits, 8, 2)).toBeUndefined()

    const styled = theme.paintLine(
      `  ${theme.style('▒ a1 working · 4s · [4] Stream to watch live', 'Z8')}`,
      80,
      'Z3',
    )
    const span = findPlainTextSpan(styled, '[4] Stream to watch live', 'stream', 3)
    expect(span).toBeDefined()
    expect(span?.row).toBe(3)
    expect(findPlainTextSpan(styled, 'missing', 'stream', 3)).toBeUndefined()
    expect(findPlainTextSpan(styled, '', 'stream', 3)).toBeUndefined()
  })

  it('formats ST-terminated OSC-8 file:// hyperlinks via pi-tui hyperlink with length guard and keeps plain text under NO_COLOR', () => {
    const filePath = '/tmp/my repo/SPRAWL_REPORT.md'
    const expectedUrl = pathToFileURL(filePath).href
    expect(toFileUrl(filePath)).toBe(expectedUrl)
    expect(toFileUrl('file:///already/url.md')).toBe('file:///already/url.md')

    const linked = formatOsc8FileLink(filePath, filePath, true)
    expect(linked).toBe(`\u001b]8;;${expectedUrl}\u001b\\${filePath}\u001b]8;;\u001b\\`)
    expect(linked).not.toContain('\u0007')
    expect(getOsc8LinkAtColumn(linked, 2)).toBe(expectedUrl)
    expect(stripTerminalSequences(linked)).toBe(filePath)

    // URLs exceeding pi-tui MAX_HYPERLINK_URL_LENGTH (8192) fall back to plain label
    const overlongUrl = `file:///${'a'.repeat(8200)}/SPRAWL_REPORT.md`
    expect(formatOsc8FileLink(overlongUrl, 'SPRAWL_REPORT.md', true)).toBe('SPRAWL_REPORT.md')

    const plain = formatOsc8FileLink(filePath, filePath, false)
    expect(plain).toBe(filePath)
    expect(plain).not.toContain('\u001b]8')
  })

  it('positions pi-tui Input cursor on left-click without handling press events', () => {
    const input = new Input({ prompt: '▸ ' })
    input.setValue('hello world')
    input.render(40)

    expect(positionInputCursorOnClick(input, makeMouseEvent({ type: 'press', x: 6 }))).toBe(false)
    expect(
      positionInputCursorOnClick(input, makeMouseEvent({ type: 'click', button: 'left', x: 7 }), 2),
    ).toBe(true)
  })
})
