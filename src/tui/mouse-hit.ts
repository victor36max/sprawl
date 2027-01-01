import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  type Input,
  type StackEntry,
  stripTerminalSequences,
  truncateToWidth,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
  VStack,
} from '@earendil-works/pi-tui'
import type { ExposureTheme, ZoneToken } from './theme'

export interface HitSpan<T = string> {
  readonly id: T
  readonly row: number
  readonly start: number
  readonly end: number
}

export interface HitSegment<T = string> {
  readonly text: string
  readonly hitId?: T
  readonly enabled?: boolean
}

export function isLeftClick(event: TuiMouseEvent): boolean {
  return event.type === 'click' && event.button === 'left'
}

export function isWheelEvent(event: TuiMouseEvent): boolean {
  return event.type === 'wheel' && event.wheelDelta !== undefined && event.wheelDelta !== 0
}

export function mouseHandled(render = true): TuiMouseEventResult {
  return { handled: true, render }
}

/**
 * Strips `capture` (never allowed so native drag-to-select clipboard copy stays intact)
 * and optionally strips `focus` when keyboard focus must remain on a parent router.
 */
export function sanitizeMouseResult(
  res: TuiMouseEventResult | undefined,
  options: { readonly keepFocus?: boolean } = {},
): TuiMouseEventResult | undefined {
  if (!res) {
    return undefined
  }
  const { capture: _capture, focus, ...rest } = res
  if (options.keepFocus === true && focus === true) {
    return { ...rest, handled: true, focus: true }
  }
  if (focus === true) {
    return { ...rest, handled: true }
  }
  return rest.handled !== undefined || rest.render !== undefined ? rest : undefined
}

export function findHitAt<T>(spans: readonly HitSpan<T>[], x: number, y: number): T | undefined {
  for (const span of spans) {
    if (span.row === y && x >= span.start && x < span.end) {
      return span.id
    }
  }
  return undefined
}

export function findHitAtColumn<T>(
  spans: readonly HitSpan<T>[],
  column: number,
  row = 0,
): T | undefined {
  return findHitAt(spans, column, row)
}

export function buildSegmentLine<T>(
  segments: readonly HitSegment<T>[],
  row = 0,
  startCol = 0,
): { readonly text: string; readonly width: number; readonly hits: HitSpan<T>[] } {
  const parts: string[] = []
  const hits: HitSpan<T>[] = []
  let cursor = startCol
  for (const segment of segments) {
    parts.push(segment.text)
    const segWidth = visibleWidth(segment.text)
    if (segment.hitId !== undefined && segment.enabled !== false && segWidth > 0) {
      hits.push({
        id: segment.hitId,
        row,
        start: cursor,
        end: cursor + segWidth,
      })
    }
    cursor += segWidth
  }
  return { text: parts.join(''), width: cursor - startCol, hits }
}

export function joinHitSegments<T>(
  items: readonly HitSegment<T>[],
  separator: string,
  prefix = '',
  suffix = '',
): HitSegment<T>[] {
  const result: HitSegment<T>[] = []
  if (prefix.length > 0) {
    result.push({ text: prefix })
  }
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    if (!item) {
      continue
    }
    if (i > 0 && separator.length > 0) {
      result.push({ text: separator })
    }
    result.push(item)
  }
  if (suffix.length > 0) {
    result.push({ text: suffix })
  }
  return result
}

export function paintLineWithHits<T>(params: {
  readonly theme: ExposureTheme
  readonly segments: readonly HitSegment<T>[]
  readonly width: number
  readonly bgToken?: ZoneToken
  readonly fgToken?: ZoneToken
  readonly row?: number
}): { readonly line: string; readonly hits: HitSpan<T>[] } {
  const safeWidth = Math.max(1, Math.floor(params.width))
  const row = params.row ?? 0
  const built = buildSegmentLine(params.segments, row, 0)
  const hits: HitSpan<T>[] = []
  for (const span of built.hits) {
    if (span.start >= safeWidth) {
      continue
    }
    const end = Math.min(safeWidth, span.end)
    if (end > span.start) {
      hits.push({ ...span, end })
    }
  }
  const line = params.theme.paintLine(built.text, safeWidth, params.bgToken, params.fgToken)
  return { line, hits }
}

export function alignLeftRightWithHits<T>(params: {
  readonly theme: ExposureTheme
  readonly left: readonly HitSegment<T>[]
  readonly right: readonly HitSegment<T>[]
  readonly width: number
  readonly bgToken?: ZoneToken
  readonly row?: number
}): { readonly line: string; readonly hits: HitSpan<T>[] } {
  const safeWidth = Math.max(1, Math.floor(params.width))
  const row = params.row ?? 0
  const leftBuilt = buildSegmentLine(params.left, row, 0)
  const rightBuilt = buildSegmentLine(params.right, row, 0)
  const line = params.theme.alignLeftRight(
    leftBuilt.text,
    rightBuilt.text,
    safeWidth,
    params.bgToken,
  )

  const hits: HitSpan<T>[] = []
  const rightWidth = rightBuilt.width

  if (rightWidth === 0) {
    for (const span of leftBuilt.hits) {
      if (span.start < safeWidth) {
        hits.push({ ...span, end: Math.min(safeWidth, span.end) })
      }
    }
    return { line, hits }
  }

  if (rightWidth >= safeWidth) {
    for (const span of rightBuilt.hits) {
      if (span.start < safeWidth) {
        hits.push({ ...span, end: Math.min(safeWidth, span.end) })
      }
    }
    return { line, hits }
  }

  const maxLeftWidth = Math.max(0, safeWidth - rightWidth - 1)
  if (maxLeftWidth === 0) {
    for (const span of rightBuilt.hits) {
      if (span.start < safeWidth) {
        hits.push({ ...span, end: Math.min(safeWidth, span.end) })
      }
    }
    return { line, hits }
  }

  const fittedLeft = truncateToWidth(leftBuilt.text, maxLeftWidth, '…', false)
  const fittedLeftWidth = visibleWidth(fittedLeft)
  for (const span of leftBuilt.hits) {
    if (span.start < fittedLeftWidth) {
      const end = Math.min(fittedLeftWidth, span.end)
      if (end > span.start) {
        hits.push({ ...span, end })
      }
    }
  }

  const gap = Math.max(1, safeWidth - fittedLeftWidth - rightWidth)
  const rightStart = fittedLeftWidth + gap
  for (const span of rightBuilt.hits) {
    const start = rightStart + span.start
    if (start < safeWidth) {
      const end = Math.min(safeWidth, rightStart + span.end)
      if (end > start) {
        hits.push({ id: span.id, row, start, end })
      }
    }
  }

  return { line, hits }
}

export function findPlainTextSpan<T>(
  line: string,
  needle: string,
  id: T,
  row: number,
  fromCharIndex = 0,
): HitSpan<T> | undefined {
  if (needle.length === 0) {
    return undefined
  }
  const plain = stripTerminalSequences(line)
  const idx = plain.indexOf(needle, fromCharIndex)
  if (idx === -1) {
    return undefined
  }
  const start = visibleWidth(plain.slice(0, idx))
  const width = visibleWidth(needle)
  if (width <= 0) {
    return undefined
  }
  return { id, row, start, end: start + width }
}

export function toFileUrl(filePath: string): string {
  const trimmed = filePath.trim()
  if (trimmed.startsWith('file://')) {
    return trimmed
  }
  return pathToFileURL(resolve(trimmed)).href
}

export function formatOsc8FileLink(filePath: string, label: string, enabled: boolean): string {
  if (!enabled || filePath.trim().length === 0 || label.length === 0) {
    return label
  }
  const url = toFileUrl(filePath)
  return `\u001b]8;;${url}\u0007${label}\u001b]8;;\u0007`
}

/**
 * Positions cursor inside a pi-tui Input on a synthesized left-click without capturing
 * mouse press/drag/release gestures.
 */
export function positionInputCursorOnClick(
  input: Input,
  event: TuiMouseEvent,
  offsetX = 2,
): boolean {
  if (!isLeftClick(event)) {
    return false
  }
  const innerWidth = Math.max(1, event.width - offsetX)
  input.handleMouse({
    ...event,
    type: 'press',
    x: Math.max(0, event.x - offsetX),
    y: 0,
    width: innerWidth,
    height: 1,
  })
  return true
}

/**
 * VStack subclass that intercepts left-clicks bubbling to the root layout so clicking
 * outside an open modal overlay or inline confirmation bar dismisses it cleanly.
 */
export class DismissableVStack extends VStack {
  private readonly onOutsideLeftClick: () => boolean

  constructor(entries: StackEntry[], onOutsideLeftClick: () => boolean) {
    super(entries)
    this.onOutsideLeftClick = onOutsideLeftClick
  }

  override handleMouse(event: TuiMouseEvent): ReturnType<VStack['handleMouse']> {
    if (!isLeftClick(event) || !this.onOutsideLeftClick()) {
      return undefined
    }
    return {
      handled: true,
      render: true,
      target: {
        component: this,
        originX: event.screenX - event.x,
        originY: event.screenY - event.y,
        width: event.width,
        height: event.height,
      },
    }
  }
}
