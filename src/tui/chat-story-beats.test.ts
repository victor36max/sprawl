import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import {
  buildHumanTreeNudgeChatMessage,
  coalesceStoryBeatMessages,
  formatHumanTreeNudgeBeat,
  formatHumanWhiteboardBeat,
  renderStoryBeatLine,
  STORY_BEAT_GLYPHS,
} from './chat-story-beats'
import { createExposureTheme } from './theme'
import type { ChannelMessageView, StoryBeatTarget } from './types'

function makeDeadEndBeat(id: number, text: string, clockTime: string): ChannelMessageView {
  return {
    id,
    channelKind: 'scoped',
    agentId: 'a1',
    senderLabel: 'system',
    chatKind: 'milestone',
    body: text,
    storyBeat: {
      kind: 'dead_end_logged',
      glyph: STORY_BEAT_GLYPHS.dead_end_logged,
      text,
      target: { kind: 'tab', tab: 'dead-ends' },
    },
    createdAt: `2027-01-02T01:0${String(id)}:00.000Z`,
    clockTime,
  }
}

describe('chat-story-beats', () => {
  it('ensures every story beat glyph is single-cell width', () => {
    for (const glyph of Object.values(STORY_BEAT_GLYPHS)) {
      expect(visibleWidth(glyph)).toBe(1)
    }
  })

  it('formats human whiteboard notes (/dead-end, /finding) and ENG-58 tree nudges (p/v/f) with click targets', () => {
    const deadEnd = formatHumanWhiteboardBeat('dead_end', 'Skip global lock rewrite')
    expect(deadEnd.kind).toBe('human_whiteboard')
    expect(deadEnd.text).toBe('you logged #dead-ends · Skip global lock rewrite')
    expect(deadEnd.target).toEqual({ kind: 'tab', tab: 'dead-ends' })

    const finding = formatHumanWhiteboardBeat('finding', 'Batch size 64 halves p99')
    expect(finding.kind).toBe('human_whiteboard')
    expect(finding.text).toBe('you posted #findings · Batch size 64 halves p99')
    expect(finding.target).toEqual({ kind: 'tab', tab: 'findings' })

    const prune = formatHumanTreeNudgeBeat({ action: 'prune', agentId: 'a2', detail: 'redundant' })
    expect(prune.text).toBe('you pruned a2 · redundant')
    expect(prune.target).toEqual({ kind: 'tab', tab: 'dead-ends', agentId: 'a2' })

    const verify = formatHumanTreeNudgeBeat({ action: 'verify', agentId: 'a1' })
    expect(verify.text).toBe('you requested verify on a1')
    expect(verify.target).toEqual({ kind: 'agent', agentId: 'a1' })

    const focusMsg = buildHumanTreeNudgeChatMessage({
      id: -50,
      payload: { action: 'focus', agentId: 'a3' },
      createdAt: '2027-01-02T01:05:00.000Z',
      clockTime: '01:05',
    })
    expect(focusMsg.chatKind).toBe('milestone')
    expect(focusMsg.storyBeat?.text).toBe('you focused a3')
    expect(focusMsg.storyBeat?.target).toEqual({ kind: 'agent', agentId: 'a3' })
  })

  it('coalesces consecutive identical micro-events while preserving dialogue boundaries', () => {
    const messages: ChannelMessageView[] = [
      makeDeadEndBeat(1, 'a1 logged #dead-ends · timeout on shard 0', '01:01'),
      makeDeadEndBeat(2, 'a1 logged #dead-ends · timeout on shard 0', '01:02'),
      makeDeadEndBeat(3, 'a1 logged #dead-ends · timeout on shard 0', '01:03'),
      {
        id: 4,
        channelKind: 'scoped',
        agentId: 'a0',
        senderLabel: 'a0',
        chatKind: 'lead_reply',
        body: 'Pivoting cohort 2.',
        createdAt: '2027-01-02T01:04:00.000Z',
      },
      makeDeadEndBeat(5, 'a1 logged #dead-ends · timeout on shard 0', '01:05'),
    ]

    const coalesced = coalesceStoryBeatMessages(messages)
    expect(coalesced).toHaveLength(3)
    expect(coalesced[0]?.storyBeat?.repeatCount).toBe(3)
    expect(coalesced[0]?.clockTime).toBe('01:03')
    expect(coalesced[1]?.chatKind).toBe('lead_reply')
    expect(coalesced[2]?.storyBeat?.repeatCount).toBeUndefined()
  })

  it('truncates cleanly to 1 row across 60/90/140 cols, stays legible under NO_COLOR, and emits clickable HitSpan', () => {
    const msg: ChannelMessageView = {
      id: -100,
      channelKind: 'scoped',
      agentId: 'a0',
      senderLabel: 'system',
      chatKind: 'milestone',
      body: 'a0 fanned out a1 [claude], a2 [codex], a3 [pi], a4 [opencode] with long hypothesis context',
      storyBeat: {
        kind: 'cohort_spawned',
        glyph: STORY_BEAT_GLYPHS.cohort_spawned,
        text: 'a0 fanned out a1 [claude], a2 [codex], a3 [pi], a4 [opencode] with long hypothesis context',
        repeatCount: 2,
        target: { kind: 'agent', agentId: 'a1' },
      },
      createdAt: '2027-01-02T01:12:00.000Z',
      clockTime: '01:12',
    }

    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      for (const width of [60, 90, 140]) {
        const rendered = renderStoryBeatLine<StoryBeatTarget>({
          message: msg,
          width,
          theme,
          row: 7,
          wrapHit: (target) => target,
        })
        const plain = stripTerminalSequences(rendered.line)
        expect(visibleWidth(plain)).toBeLessThanOrEqual(width)
        expect(plain).toContain(STORY_BEAT_GLYPHS.cohort_spawned)
        expect(plain).toContain('(×2)')
        expect(plain).toContain('01:12')
        expect(rendered.hit).toBeDefined()
        expect(rendered.hit?.row).toBe(7)
        expect(rendered.hit?.id).toEqual({ kind: 'agent', agentId: 'a1' })
        expect(rendered.hit!.end).toBeLessThanOrEqual(width)
        if (color === 'none') {
          expect(rendered.line).toBe(plain)
        }
      }
    }
  })
})
