import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import type { HitSpan } from './mouse-hit'
import type { ExposureTheme } from './theme'
import type {
  ChannelMessageView,
  ComposerWhiteboardCommand,
  StoryBeatKind,
  StoryBeatTarget,
  StoryBeatView,
} from './types'

export type HumanTreeNudgeAction = 'prune' | 'verify' | 'focus' | 'challenge' | 'favor'

export interface HumanTreeNudgePayload {
  readonly action: HumanTreeNudgeAction
  readonly agentId: string
  readonly detail?: string
  readonly loggedToDeadEnds?: boolean
}

export type StoryBeatHit = {
  readonly kind: 'story_beat'
  readonly target: StoryBeatTarget
}

export const STORY_BEAT_GLYPHS: Readonly<Record<StoryBeatKind, string>> = Object.freeze({
  cohort_spawned: '↳',
  dead_end_logged: '×',
  falsifier_event: '◈',
  human_whiteboard: '◆',
  human_tree_nudge: '›',
  elite_or_composed: '✦',
  phase_or_deliverable: '▸',
})

const MAX_EXCERPT_CHARS = 96

export function collapseStoryBeatText(raw: string, maxChars = MAX_EXCERPT_CHARS): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) {
    return collapsed
  }
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

/**
 * Formats a user-authored `/dead-end` or `/finding` whiteboard note as a quiet
 * clickable story-rail beat for `[1] Chat`.
 */
export function formatHumanWhiteboardBeat(
  command: ComposerWhiteboardCommand,
  body: string,
): StoryBeatView {
  const excerpt = collapseStoryBeatText(body)
  if (command === 'dead_end') {
    const text = excerpt.length > 0 ? `you logged #dead-ends · ${excerpt}` : 'you logged #dead-ends'
    return {
      kind: 'human_whiteboard',
      glyph: STORY_BEAT_GLYPHS.dead_end_logged,
      text,
      coalesceKey: `human_whiteboard:dead_end:${excerpt.toLowerCase()}`,
      target: { kind: 'tab', tab: 'dead-ends' },
    }
  }
  const text = excerpt.length > 0 ? `you posted #findings · ${excerpt}` : 'you posted #findings'
  return {
    kind: 'human_whiteboard',
    glyph: STORY_BEAT_GLYPHS.human_whiteboard,
    text,
    coalesceKey: `human_whiteboard:finding:${excerpt.toLowerCase()}`,
    target: { kind: 'tab', tab: 'findings' },
  }
}

/**
 * Formats a human tree nudge (`p` prune, `v` challenge/verify, `f` favor/focus) as a quiet
 * clickable story-rail beat for `[1] Chat`.
 */
export function formatHumanTreeNudgeBeat(payload: HumanTreeNudgePayload): StoryBeatView {
  const detail = payload.detail ? collapseStoryBeatText(payload.detail, 64) : ''
  if (payload.action === 'prune') {
    const logged = payload.loggedToDeadEnds !== false
    const text =
      detail.length > 0
        ? logged
          ? `You pruned ${payload.agentId} — "${detail}" (logged to #dead-ends)`
          : `You pruned ${payload.agentId} — "${detail}"`
        : `You pruned ${payload.agentId}`
    return {
      kind: 'human_tree_nudge',
      glyph: STORY_BEAT_GLYPHS.human_tree_nudge,
      text,
      coalesceKey: `human_tree_nudge:prune:${payload.agentId}:${detail.toLowerCase()}`,
      target: { kind: 'tab', tab: 'dead-ends', agentId: payload.agentId },
    }
  }
  if (payload.action === 'challenge' || payload.action === 'verify') {
    const suffix = detail.length > 0 ? ` · ${detail}` : ''
    return {
      kind: 'human_tree_nudge',
      glyph: STORY_BEAT_GLYPHS.human_tree_nudge,
      text: `You challenged ${payload.agentId} → asking a0 for a rival-model Falsifier${suffix}`,
      coalesceKey: `human_tree_nudge:challenge:${payload.agentId}:${detail.toLowerCase()}`,
      target: { kind: 'agent', agentId: payload.agentId },
    }
  }
  const suffix = detail.length > 0 ? ` · ${detail}` : ''
  return {
    kind: 'human_tree_nudge',
    glyph: STORY_BEAT_GLYPHS.human_tree_nudge,
    text: `You favored ${payload.agentId} → asking a0 to build on or archive this direction${suffix}`,
    coalesceKey: `human_tree_nudge:favor:${payload.agentId}:${detail.toLowerCase()}`,
    target: { kind: 'agent', agentId: payload.agentId },
  }
}

/**
 * Builds a complete `ChannelMessageView` story-rail entry for a human tree nudge (`p`/`v`/`f`).
 */
export function buildHumanTreeNudgeChatMessage(params: {
  readonly id: number
  readonly payload: HumanTreeNudgePayload
  readonly createdAt: string
  readonly clockTime?: string
  readonly ageLabel?: string
}): ChannelMessageView {
  const beat = formatHumanTreeNudgeBeat(params.payload)
  return {
    id: params.id,
    channelKind: 'scoped',
    agentId: params.payload.agentId,
    senderLabel: 'you',
    chatKind: 'milestone',
    body: beat.text,
    storyBeat: beat,
    createdAt: params.createdAt,
    ...(params.clockTime !== undefined ? { clockTime: params.clockTime } : {}),
    ...(params.ageLabel !== undefined ? { ageLabel: params.ageLabel } : {}),
  }
}

function resolveCoalesceKey(message: ChannelMessageView): string | null {
  if (message.chatKind !== 'milestone') {
    return null
  }
  if (message.storyBeat !== undefined) {
    return (
      message.storyBeat.coalesceKey ??
      `${message.storyBeat.kind}:${message.storyBeat.text.replace(/\s+/g, ' ').trim().toLowerCase()}`
    )
  }
  const normalizedBody = message.body.replace(/\s+/g, ' ').trim().toLowerCase()
  return normalizedBody.length > 0 ? `milestone:${normalizedBody}` : null
}

/**
 * Coalesces consecutive identical milestone/story-beat micro-events in `[1] Chat`
 * into a single entry with an accumulated `repeatCount` (while preserving non-consecutive
 * events and leaving dialogue sheets completely untouched).
 */
export function coalesceStoryBeatMessages(
  messages: readonly ChannelMessageView[],
): ChannelMessageView[] {
  const result: ChannelMessageView[] = []
  let prevKey: string | null = null

  for (const message of messages) {
    const key = resolveCoalesceKey(message)
    const prev = result[result.length - 1]
    if (key !== null && prevKey !== null && key === prevKey && prev !== undefined) {
      const prevCount = prev.storyBeat?.repeatCount ?? 1
      const nextCount = message.storyBeat?.repeatCount ?? 1
      const mergedCount = prevCount + nextCount
      const baseBeat: StoryBeatView = message.storyBeat ??
        prev.storyBeat ?? {
          kind: 'phase_or_deliverable',
          glyph: '──',
          text: message.body.replace(/\s+/g, ' ').trim(),
          coalesceKey: key,
        }
      result[result.length - 1] = {
        ...prev,
        createdAt: message.createdAt,
        ...(message.clockTime !== undefined ? { clockTime: message.clockTime } : {}),
        ...(message.ageLabel !== undefined ? { ageLabel: message.ageLabel } : {}),
        storyBeat: {
          ...baseBeat,
          repeatCount: mergedCount,
        },
      }
      continue
    }

    result.push(message)
    prevKey = key
  }

  return result
}

function formatClockFromIso(iso: string): string | undefined {
  const match = /T(\d{2}:\d{2})/.exec(iso)
  return match?.[1]
}

/**
 * Renders a single borderless, quiet 1-line story beat (`Z7`/`Z8` on `Z3` ground)
 * strictly subordinate to `Z4` dialogue sheets, truncated cleanly to `width` across
 * 60/90/140 cols, 100% legible under `NO_COLOR`, and returning a clickable `HitSpan`
 * when the beat references a branch or inspector tab.
 */
export function renderStoryBeatLine<THit>(params: {
  readonly message: ChannelMessageView
  readonly width: number
  readonly theme: ExposureTheme
  readonly row: number
  readonly wrapHit: (target: StoryBeatTarget) => THit
}): { readonly line: string; readonly hit?: HitSpan<THit> } {
  const { message, width, theme, row, wrapHit } = params
  const safeWidth = Math.max(1, Math.floor(width))
  const indent = safeWidth >= 5 ? '  ' : ''
  const clock = message.clockTime ?? formatClockFromIso(message.createdAt)
  const beat = message.storyBeat

  const glyph = beat?.glyph ?? '──'
  const rawText = (beat?.text ?? message.body).replace(/\s+/g, ' ').trim()
  const repeatCount = beat?.repeatCount ?? 1
  const repeatSuffix = repeatCount > 1 ? ` (×${String(repeatCount)})` : ''
  const timeSuffix = clock && safeWidth >= 32 ? ` · ${clock}` : ''

  const glyphWidth = visibleWidth(glyph)
  const fixedOverhead =
    indent.length + glyphWidth + 1 + visibleWidth(repeatSuffix) + visibleWidth(timeSuffix)
  const maxBodyWidth = Math.max(6, safeWidth - fixedOverhead)
  const fittedBody = truncateToWidth(rawText, maxBodyWidth, '…', false)

  const styledGlyph = beat !== undefined ? theme.style(glyph, 'Z7') : theme.style(glyph, 'Z6')
  const styledBody = theme.style(fittedBody, 'Z8')
  const styledRepeat = repeatSuffix.length > 0 ? theme.style(repeatSuffix, 'Z7') : ''
  const styledTime = timeSuffix.length > 0 ? theme.style(timeSuffix, 'Z8') : ''

  const assembled = `${indent}${styledGlyph} ${styledBody}${styledRepeat}${styledTime}`
  const line = theme.paintLine(assembled, safeWidth, 'Z3')

  if (beat?.target === undefined) {
    return { line }
  }

  const contentEnd = Math.min(safeWidth, visibleWidth(assembled))
  const start = Math.min(indent.length, Math.max(0, contentEnd - 1))
  if (contentEnd <= start) {
    return { line }
  }

  return {
    line,
    hit: {
      id: wrapHit(beat.target),
      row,
      start,
      end: contentEnd,
    },
  }
}
