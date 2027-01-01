import { findMentionMatchesInText } from '@/store/mentions'
import type { ExposureTheme, ZoneToken } from './theme'

function ansiSequenceLength(str: string, pos: number): number {
  if (pos >= str.length || str.charCodeAt(pos) !== 0x1b) {
    return 0
  }
  const next = str.charCodeAt(pos + 1)
  if (next === 0x5b) {
    for (let j = pos + 2; j < str.length; j += 1) {
      const c = str.charCodeAt(j)
      if (c >= 0x40 && c <= 0x7e) {
        return j + 1 - pos
      }
    }
    return 0
  }
  if (next === 0x5d || next === 0x5f) {
    for (let j = pos + 2; j < str.length; j += 1) {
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

function updateActiveForeground(currentFg: string, ansiSeq: string): string {
  if (!ansiSeq.startsWith('\u001b[') || !ansiSeq.endsWith('m')) {
    return currentFg
  }
  const body = ansiSeq.slice(2, -1)
  if (body.length === 0 || body === '0') {
    return ''
  }
  const params = body.split(';')
  let fg = currentFg
  for (let i = 0; i < params.length; i += 1) {
    const code = Number(params[i])
    if (code === 0 || code === 39) {
      fg = ''
    } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
      fg = `\u001b[${String(code)}m`
    } else if (code === 38) {
      const mode = Number(params[i + 1])
      if (mode === 5 && params[i + 2] !== undefined) {
        fg = `\u001b[38;5;${params[i + 2]}m`
        i += 2
      } else if (
        mode === 2 &&
        params[i + 2] !== undefined &&
        params[i + 3] !== undefined &&
        params[i + 4] !== undefined
      ) {
        fg = `\u001b[38;2;${params[i + 2]};${params[i + 3]};${params[i + 4]}m`
        i += 4
      }
    }
  }
  return fg
}

export interface HighlightMentionsOptions {
  readonly bgToken?: ZoneToken
  readonly restoreFgToken?: ZoneToken
  readonly knownAgentIds?: ReadonlySet<string>
  readonly readOnly?: boolean
}

/**
 * Highlights `@agentId`, `@all`, `@parent`, and `@lead` mentions inside an ANSI-styled line
 * without altering visible column width or corrupting surrounding SGR/OSC sequences.
 * Returns `line` unchanged when `theme.isNoColor` is true or no `@` is present.
 */
export function highlightMentionsInAnsiLine(
  line: string,
  theme: ExposureTheme,
  options: HighlightMentionsOptions = {},
): string {
  if (theme.isNoColor || !line.includes('@')) {
    return line
  }

  const accentToken: ZoneToken = options.readOnly === true ? 'Z10' : 'FILTRATION'
  const fallbackRestoreFg =
    options.restoreFgToken !== undefined
      ? (theme.style('x', options.restoreFgToken).split('x')[0] ?? '')
      : ''

  let out = ''
  let activeFg = ''
  let lastPlainChar: string | undefined
  let i = 0

  while (i < line.length) {
    const seqLen = ansiSequenceLength(line, i)
    if (seqLen > 0) {
      const seq = line.slice(i, i + seqLen)
      activeFg = updateActiveForeground(activeFg, seq)
      out += seq
      i += seqLen
      continue
    }

    let j = i
    while (j < line.length && ansiSequenceLength(line, j) === 0) {
      j += 1
    }

    const segment = line.slice(i, j)
    const matches = findMentionMatchesInText(segment, options.knownAgentIds, lastPlainChar)

    if (matches.length === 0) {
      out += segment
    } else {
      let cursor = 0
      const restoreFg = activeFg.length > 0 ? activeFg : fallbackRestoreFg
      for (const match of matches) {
        if (match.start > cursor) {
          out += segment.slice(cursor, match.start)
        }
        out += theme.style(match.raw, accentToken, options.bgToken, { bold: true })
        if (restoreFg.length > 0) {
          out += restoreFg
        }
        cursor = match.end
      }
      if (cursor < segment.length) {
        out += segment.slice(cursor)
      }
    }

    if (segment.length > 0) {
      lastPlainChar = segment[segment.length - 1]
    }
    i = j
  }

  return out
}

/**
 * Formats a compact header suffix (e.g. ` → @a2.1` or ` → @a1, @a2.1`) for messages
 * with explicit `to` / `@mention` targets.
 */
export function formatMentionsHeaderSuffix(
  mentions: readonly string[] | undefined,
  theme: ExposureTheme,
  readOnly = false,
): string {
  if (mentions === undefined || mentions.length === 0) {
    return ''
  }
  const preview = mentions.slice(0, 3).map((token) => (token.startsWith('@') ? token : `@${token}`))
  const extra = mentions.length > 3 ? ` +${String(mentions.length - 3)}` : ''
  const targetText = `${preview.join(', ')}${extra}`
  const accentToken: ZoneToken = readOnly ? 'Z10' : 'FILTRATION'
  return ` ${theme.style('→', 'Z6')} ${theme.style(targetText, accentToken, undefined, { bold: true })}`
}
