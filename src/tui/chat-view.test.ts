import { colorToRgb, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { ChatHeaderStripComponent, ChatTimelineView, resolveChatEntryKind } from './chat-view'
import { createExposureTheme, type ExposureAppearance, type ExposureColorMode } from './theme'
import type { ExposureState } from './types'

function makeChatState(overrides: Partial<ExposureState> = {}): ExposureState {
  return {
    runId: 'run-chat-view',
    mode: 'repo',
    status: 'running',
    branchFactor: 2,
    activeSlots: 1,
    maxConcurrent: 4,
    totalNodes: 3,
    maxAgents: 12,
    currentDepth: 1,
    maxDepth: 3,
    elapsedLabel: '02m 15s',
    agents: [
      {
        id: 'a0',
        parentId: null,
        depth: 0,
        hypothesis: 'Root lead',
        harness: 'pi',
        status: 'running',
        ageLabel: '15s',
        liveActivity: { phase: 'thinking', phaseStartedAtMs: 5_000, runningSinceMs: 5_000 },
      },
      {
        id: 'a1',
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Child 1',
        harness: 'claude',
        status: 'running',
        ageLabel: '10s',
      },
      {
        id: 'a2',
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Child 2',
        harness: 'codex',
        status: 'completed',
        ageLabel: '3s',
      },
    ],
    channelMessages: [
      {
        id: 1,
        channelKind: 'scoped',
        agentId: null,
        senderLabel: 'human',
        chatKind: 'human',
        targetAgentId: 'a0',
        deliveryStatus: 'steered',
        body: 'Focus on eliminating tail latency spikes.',
        createdAt: '2027-01-01T11:03:00.000Z',
        clockTime: '11:03',
      },
      {
        id: 2,
        channelKind: 'scoped',
        agentId: null,
        senderLabel: 'human',
        chatKind: 'human',
        targetAgentId: 'a2',
        deliveryStatus: 'queued',
        body: 'Double check the ring buffer wraparound.',
        createdAt: '2027-01-01T11:03:30.000Z',
        clockTime: '11:03',
      },
      {
        id: -1000001,
        channelKind: 'scoped',
        agentId: 'a0',
        senderLabel: 'system',
        chatKind: 'milestone',
        body: 'a0 spawned a1, a2',
        createdAt: '2027-01-01T11:04:00.000Z',
        clockTime: '11:04',
      },
      {
        id: -1000002,
        channelKind: 'scoped',
        agentId: 'a2',
        senderLabel: 'system',
        chatKind: 'milestone',
        body: 'a2 completed · findings posted',
        createdAt: '2027-01-01T11:05:00.000Z',
        clockTime: '11:05',
      },
      {
        id: 3,
        channelKind: 'scoped',
        agentId: 'a0',
        senderLabel: 'a0 (pi-fast)',
        harness: 'pi',
        chatKind: 'lead_reply',
        body: 'Here is what **a2** confirmed:\n\n- Ring buffer wraparound is safe\n- Next I will benchmark the patched queue.',
        createdAt: '2027-01-01T11:06:00.000Z',
        clockTime: '11:06',
      },
      {
        id: 4,
        channelKind: 'scoped',
        agentId: 'a0',
        senderLabel: 'a0 (pi-fast)',
        harness: 'pi',
        chatKind: 'deliverable',
        highlighted: true,
        body: 'Patched ring buffer queue and reduced p99 latency by 41%.',
        createdAt: '2027-01-01T11:07:00.000Z',
        clockTime: '11:07',
        deliverable: {
          proposalId: 'prop-1',
          checkpointNumber: 1,
          summary: 'Patched **ring buffer** queue and reduced p99 latency by 41%.',
          promotionTarget: 'branch sprawl/run-chat-view',
          diffStats: { filesChanged: 3, insertions: 84, deletions: 19 },
          reportPath: '/tmp/sprawl/SPRAWL_REPORT.md',
          artifacts: ['bench.json'],
        },
      },
      {
        id: 5,
        channelKind: 'scoped',
        agentId: null,
        senderLabel: 'system',
        chatKind: 'milestone',
        body: 'a0 interrupted by user',
        createdAt: '2027-01-01T11:08:00.000Z',
        clockTime: '11:08',
      },
      {
        id: 6,
        channelKind: 'scoped',
        agentId: null,
        senderLabel: 'system',
        chatKind: 'deliverable_failed',
        isConflict: true,
        body: 'Patch conflict on src/queue.ts',
        createdAt: '2027-01-01T11:09:00.000Z',
        clockTime: '11:09',
      },
    ],
    findings: [],
    deadEnds: [],
    streamEntries: [],
    completion: {
      outcome: 'completed',
      winnerAgentId: 'a0',
      winnerSummary: 'Patched ring buffer queue',
      reportPath: '/tmp/sprawl/SPRAWL_REPORT.md',
      resumeCommand: 'sprawl resume run-chat-view',
    },
    ...overrides,
  }
}

describe('ChatTimelineView & ChatHeaderStripComponent', () => {
  it('resolves chat entry kinds cleanly for explicit and fallback messages', () => {
    expect(
      resolveChatEntryKind({
        id: 1,
        channelKind: 'scoped',
        senderLabel: 'human',
        body: 'hi',
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    ).toBe('human')
    expect(
      resolveChatEntryKind({
        id: 2,
        channelKind: 'scoped',
        agentId: 'a0',
        senderLabel: 'a0',
        body: 'hello',
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    ).toBe('lead_reply')
    expect(
      resolveChatEntryKind({
        id: 3,
        channelKind: 'scoped',
        agentId: 'a1',
        senderLabel: 'a1',
        body: 'note',
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    ).toBe('message')
  })

  it('renders human turns, a0 Markdown replies, compact milestones, Deliverable cards with OSC-8 links, and clickable shortcuts', () => {
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const state = makeChatState()
    let streamClicks = 0
    let resultClicks = 0

    const view = new ChatTimelineView(state, state.agents[0], theme, {
      nowMs: () => 25_000,
      onJumpToStream: () => {
        streamClicks += 1
      },
      onOpenResult: () => {
        resultClicks += 1
      },
    })

    const lines = view.render(100)
    const raw = lines.join('\n')
    const plain = lines.map(stripTerminalSequences).join('\n')

    expect(plain).toContain('YOU → a0')
    expect(plain).toContain('STEERED')
    expect(plain).toContain('YOU → @a2')
    expect(plain).toContain('QUEUED')
    expect(plain).toContain('── a0 spawned a1, a2 · 11:04')
    expect(plain).toContain('── a2 completed · findings posted · 11:05')
    expect(plain).toContain('a0 [pi]')
    expect(plain).toContain('Ring buffer wraparound is safe')
    expect(plain).toContain('DELIVERABLE')
    expect(plain).toContain('branch sprawl/run-chat-view')
    expect(plain).toContain('3 files, +84/-19')
    expect(plain).toContain('SPRAWL_REPORT.md')
    expect(plain).toContain('[5] Open in Result')
    expect(plain).toContain('── a0 interrupted by user · 11:08')
    expect(plain).toContain('╳╳ DELIVERABLE FAILED')
    expect(plain).toContain('[4] Stream to watch live')
    // OSC-8 hyperlink present in color mode
    expect(raw).toContain('\x1b]8;;file://')

    // Click [5] Open in Result
    const resultRow = lines.findIndex((line) =>
      stripTerminalSequences(line).includes('[5] Open in Result'),
    )
    expect(resultRow).toBeGreaterThan(-1)
    const resultCol = stripTerminalSequences(lines[resultRow] ?? '').indexOf('[5] Open in Result')
    view.handleMouse({
      type: 'click',
      button: 'left',
      x: resultCol + 2,
      y: resultRow,
      screenX: resultCol + 2,
      screenY: resultRow,
      width: 100,
      height: lines.length,
      shift: false,
      alt: false,
      ctrl: false,
    })
    expect(resultClicks).toBe(1)

    // Click [4] Stream to watch live
    const streamRow = lines.findIndex((line) =>
      stripTerminalSequences(line).includes('[4] Stream to watch live'),
    )
    expect(streamRow).toBeGreaterThan(-1)
    const streamCol = stripTerminalSequences(lines[streamRow] ?? '').indexOf(
      '[4] Stream to watch live',
    )
    view.handleMouse({
      type: 'click',
      button: 'left',
      x: streamCol + 2,
      y: streamRow,
      screenX: streamCol + 2,
      screenY: streamRow,
      width: 100,
      height: lines.length,
      shift: false,
      alt: false,
      ctrl: false,
    })
    expect(streamClicks).toBe(1)
  })

  it('handles header strip clicks and renders cleanly across 60/90/140 cols in Dark, Light, 256, and NO_COLOR', () => {
    const state = makeChatState()
    const navTargets: string[] = []
    const header = new ChatHeaderStripComponent(
      state,
      createExposureTheme({ color: 'truecolor' }),
      (target) => navTargets.push(target),
    )
    const headerLine = stripTerminalSequences(header.render(100)[0] ?? '')
    expect(headerLine).toContain('CHAT · a0 [pi]')
    expect(headerLine).toContain('[5] Result')
    expect(headerLine).toContain('[4] Stream')

    const resCol = headerLine.indexOf('[5] Result')
    header.handleMouse({
      type: 'click',
      button: 'left',
      x: resCol + 1,
      y: 0,
      screenX: resCol + 1,
      screenY: 0,
      width: 100,
      height: 1,
      shift: false,
      alt: false,
      ctrl: false,
    })
    expect(navTargets).toEqual(['result'])

    const matrix: readonly { color: ExposureColorMode; appearance: ExposureAppearance }[] = [
      { color: 'truecolor', appearance: 'dark' },
      { color: 'truecolor', appearance: 'light' },
      { color: '256color', appearance: 'dark' },
      { color: 'none', appearance: 'dark' },
    ]
    for (const cfg of matrix) {
      const theme = createExposureTheme({ color: cfg.color, appearance: cfg.appearance })
      const view = new ChatTimelineView(state, state.agents[0], theme, { nowMs: () => 25_000 })
      for (const width of [60, 90, 140]) {
        const rendered = view.render(width)
        for (const line of rendered) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        if (cfg.color === 'none') {
          expect(rendered.join('\n')).not.toContain('\x1b]8;;')
        }
      }
    }
  })

  it('renders empty state cleanly for both interactive and read-only inspect modes', () => {
    const theme = createExposureTheme({ color: 'none' })
    const interactiveEmpty = new ChatTimelineView(
      makeChatState({ channelMessages: [], agents: [] }),
      undefined,
      theme,
    )
    expect(interactiveEmpty.render(90).join('\n')).toContain('Conversation with a0')
    expect(interactiveEmpty.render(90).join('\n')).toContain('Type below to talk directly')

    const readOnlyEmpty = new ChatTimelineView(
      makeChatState({ channelMessages: [], agents: [], readOnly: true }),
      undefined,
      theme,
    )
    expect(readOnlyEmpty.render(90).join('\n')).toContain('No conversation turns were recorded')
  })

  it('strips FILTRATION and GATE_BG from deliverable_failed sheets in read-only inspect mode', () => {
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const failedOnlyState = makeChatState({
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead',
          harness: 'pi',
          status: 'completed',
          ageLabel: '1m',
        },
      ],
      channelMessages: [
        {
          id: 9,
          channelKind: 'scoped',
          agentId: 'a0',
          senderLabel: 'a0',
          chatKind: 'deliverable_failed',
          body: 'git patch apply conflict on src/ring.ts',
          createdAt: '2027-01-01T11:09:00.000Z',
          clockTime: '11:09',
        },
      ],
    })

    const filtrationFgSample = theme.style('X', 'FILTRATION').split('X')[0] ?? ''
    const gateBgSample = theme.style('X', undefined, 'GATE_BG').split('X')[0] ?? ''

    const liveOutput = new ChatTimelineView(failedOnlyState, failedOnlyState.agents[0], theme)
      .render(90)
      .join('\n')
    expect(liveOutput).toContain(filtrationFgSample)
    expect(liveOutput).toContain(gateBgSample)

    const readOnlyOutput = new ChatTimelineView(
      { ...failedOnlyState, readOnly: true },
      failedOnlyState.agents[0],
      theme,
    )
      .render(90)
      .join('\n')
    expect(stripTerminalSequences(readOnlyOutput)).toContain('╳╳ DELIVERABLE FAILED')
    expect(readOnlyOutput).not.toContain(filtrationFgSample)
    expect(readOnlyOutput).not.toContain(gateBgSample)
  })

  it('strips FILTRATION accents from human turns and highlighted generic sheets in read-only mode and styles milestone timestamps in Z8', () => {
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const mixedState = makeChatState({
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead',
          harness: 'pi',
          status: 'completed',
          ageLabel: '1m',
        },
      ],
      channelMessages: [
        {
          id: 11,
          channelKind: 'scoped',
          agentId: null,
          senderLabel: 'human',
          chatKind: 'human',
          targetAgentId: 'a2',
          deliveryStatus: 'steered',
          body: 'Focus on wraparound edge cases.',
          createdAt: '2027-01-01T11:10:00.000Z',
          clockTime: '11:10',
        },
        {
          id: 12,
          channelKind: 'global',
          agentId: null,
          senderLabel: 'human',
          chatKind: 'human',
          targetAgentId: null,
          body: 'Pause all benchmarks.',
          createdAt: '2027-01-01T11:11:00.000Z',
          clockTime: '11:11',
        },
        {
          id: 13,
          channelKind: 'scoped',
          agentId: 'a1',
          senderLabel: 'a1',
          harness: 'claude',
          chatKind: 'message',
          highlighted: true,
          statusTag: 'LEADING',
          body: 'Highlighted generic note.',
          createdAt: '2027-01-01T11:12:00.000Z',
          clockTime: '11:12',
        },
        {
          id: 14,
          channelKind: 'scoped',
          agentId: 'a0',
          senderLabel: 'system',
          chatKind: 'milestone',
          body: 'a0 spawned a1, a2',
          createdAt: '2027-01-01T11:13:00.000Z',
          clockTime: '11:13',
        },
      ],
    })

    const filtrationFg = theme.style('X', 'FILTRATION').split('X')[0] ?? ''
    const filtrationBg = theme.style('X', undefined, 'FILTRATION').split('X')[0] ?? ''
    const filtrationSheetBg = theme.style('X', undefined, 'FILTRATION_SHEET_BG').split('X')[0] ?? ''
    const z7Fg = theme.style('X', 'Z7').split('X')[0] ?? ''
    const z8Fg = theme.style('X', 'Z8').split('X')[0] ?? ''

    const liveLines = new ChatTimelineView(mixedState, mixedState.agents[0], theme).render(90)
    const liveOutput = liveLines.join('\n')
    expect(liveOutput).toContain(filtrationFg)
    expect(liveOutput).toContain(filtrationBg)
    expect(liveOutput).toContain(filtrationSheetBg)

    // Milestone divider timestamp uses Z8 (not Z7)
    const milestoneLine = liveLines.find((line) =>
      stripTerminalSequences(line).includes('a0 spawned a1, a2 · 11:13'),
    )
    expect(milestoneLine).toBeDefined()
    expect(milestoneLine).toContain(`${z8Fg} · 11:13`)
    expect(milestoneLine).not.toContain(z7Fg)

    // Read-only inspect strips all FILTRATION tokens from human turns and highlighted generic sheets
    const readOnlyOutput = new ChatTimelineView(
      { ...mixedState, readOnly: true },
      mixedState.agents[0],
      theme,
    )
      .render(90)
      .join('\n')
    const readOnlyPlain = stripTerminalSequences(readOnlyOutput)
    expect(readOnlyPlain).toContain('YOU → @a2')
    expect(readOnlyPlain).toContain('STEERED')
    expect(readOnlyPlain).toContain('YOU → #global')
    expect(readOnlyPlain).toContain('Highlighted generic note.')
    expect(readOnlyOutput).not.toContain(filtrationFg)
    expect(readOnlyOutput).not.toContain(filtrationBg)
    expect(readOnlyOutput).not.toContain(filtrationSheetBg)
  })

  it('highlights inline @agentId mentions and explicit target header suffixes cleanly in Chat across 60/90/140 cols and NO_COLOR', () => {
    const state = makeChatState({
      channelMessages: [
        {
          id: 50,
          channelKind: 'scoped',
          agentId: 'a1',
          senderLabel: 'a1 (claude)',
          harness: 'claude',
          badge: '#ROOT',
          mentions: ['a2'],
          body: 'Hey @a2 please cross-check wraparound bounds.',
          createdAt: '2027-01-01T11:15:00.000Z',
          clockTime: '11:15',
        },
      ],
    })

    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const view = new ChatTimelineView(state, state.agents[0], theme, { nowMs: () => 25_000 })
      for (const width of [60, 90, 140]) {
        const lines = view.render(width)
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
        const raw = lines.join('\n')
        const plain = lines.map(stripTerminalSequences).join('\n')
        expect(plain).toContain('→ @a2')
        expect(plain).toContain('@a2')
        if (color === 'truecolor') {
          expect(raw).toContain('\u001b[1m@a2\u001b[22m')
        }
      }
    }
  })

  it('downgrades Chat @mentions and → @target suffixes from FILTRATION to Z10 on terminal run statuses', () => {
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const filtrationFg = theme.fgAnsi('FILTRATION')
    const z10Fg = theme.fgAnsi('Z10')

    const baseMessages = [
      {
        id: 60,
        channelKind: 'scoped' as const,
        agentId: null,
        senderLabel: 'human',
        chatKind: 'human' as const,
        targetAgentId: 'a2',
        body: 'Ask @a2 to verify bounds.',
        createdAt: '2027-01-01T11:16:00.000Z',
        clockTime: '11:16',
      },
      {
        id: 61,
        channelKind: 'scoped' as const,
        agentId: 'a0',
        senderLabel: 'a0 (pi)',
        harness: 'pi',
        chatKind: 'lead_reply' as const,
        mentions: ['a2'],
        body: 'Confirmed with @a2 that bounds hold.',
        createdAt: '2027-01-01T11:17:00.000Z',
        clockTime: '11:17',
      },
      {
        id: 62,
        channelKind: 'scoped' as const,
        agentId: 'a1',
        senderLabel: 'a1 (claude)',
        harness: 'claude',
        badge: '#ROOT',
        mentions: ['a2'],
        body: 'Handing off to @a2 now.',
        createdAt: '2027-01-01T11:18:00.000Z',
        clockTime: '11:18',
      },
    ]

    const liveOutput = new ChatTimelineView(
      makeChatState({ status: 'running', channelMessages: baseMessages }),
      undefined,
      theme,
    )
      .render(90)
      .join('\n')
    expect(liveOutput).toContain(filtrationFg)

    for (const terminalStatus of ['completed', 'failed', 'cancelled'] as const) {
      const terminalOutput = new ChatTimelineView(
        makeChatState({ status: terminalStatus, readOnly: false, channelMessages: baseMessages }),
        undefined,
        theme,
      )
        .render(90)
        .join('\n')
      expect(terminalOutput).not.toContain(filtrationFg)
      expect(terminalOutput).toContain(z10Fg)
      const plain = stripTerminalSequences(terminalOutput)
      expect(plain).toContain('→ @a2')
      expect(plain).toContain('@a2')
    }
  })

  it('strips FILTRATION, active reply hints, and option clicks from pending Question Cards and header on terminal runs', () => {
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const filtRgb = colorToRgb(theme.colors.FILTRATION)
    const filtrationRgb = `${String(filtRgb.r)};${String(filtRgb.g)};${String(filtRgb.b)}`
    const sheetRgb = colorToRgb(theme.colors.FILTRATION_SHEET_BG)
    const filtrationSheetRgb = `${String(sheetRgb.r)};${String(sheetRgb.g)};${String(sheetRgb.b)}`

    const pendingQuestion = {
      id: 'q-term-1',
      agentId: 'a0',
      question: 'Choose retry count?',
      options: [{ label: '2' }, { label: '4' }],
      status: 'pending' as const,
      createdAt: '2027-01-01T11:20:00.000Z',
    }
    const questionMessages = [
      {
        id: -2_000_001,
        channelKind: 'scoped' as const,
        agentId: 'a0',
        senderLabel: 'a0 (pi)',
        harness: 'pi',
        badge: 'QUESTION',
        statusTag: 'NEEDS INPUT',
        highlighted: true,
        body: pendingQuestion.question,
        createdAt: pendingQuestion.createdAt,
        chatKind: 'user_question' as const,
        userQuestion: pendingQuestion,
      },
    ]

    for (const terminalStatus of ['completed', 'failed', 'cancelled'] as const) {
      const terminalState = makeChatState({
        status: terminalStatus,
        readOnly: false,
        leadWaitingReason: 'user_question',
        pendingQuestion,
        channelMessages: questionMessages,
      })

      const header = new ChatHeaderStripComponent(terminalState, theme)
      const headerPlain = stripTerminalSequences(header.render(90)[0] ?? '')
      expect(headerPlain).not.toContain('needs input')

      const clicked: Array<{ questionId: string; optionIndex: number; label: string }> = []
      const view = new ChatTimelineView(terminalState, undefined, theme, {
        onSelectQuestionOption: (questionId, optionIndex, label) => {
          clicked.push({ questionId, optionIndex, label })
        },
      })
      const lines = view.render(90)
      const raw = lines.join('\n')
      const plain = lines.map(stripTerminalSequences).join('\n')
      expect(raw).not.toContain(filtrationRgb)
      expect(raw).not.toContain(filtrationSheetRgb)
      expect(plain).not.toContain('Click an option or type')

      for (let row = 0; row < lines.length; row += 1) {
        const linePlain = stripTerminalSequences(lines[row] ?? '')
        const idx = linePlain.indexOf('[1] 2')
        if (idx >= 0) {
          view.handleMouse({
            type: 'click',
            button: 'left',
            x: idx + 1,
            y: row,
            screenX: idx + 1,
            screenY: row,
            width: 90,
            height: lines.length,
            shift: false,
            alt: false,
            ctrl: false,
          })
        }
      }
      expect(clicked).toEqual([])
    }
  })

  it('renders coalesced 1-line clickable story beats across 60/90/140 cols & NO_COLOR and fires onStoryBeatClick', () => {
    const clicked: unknown[] = []
    const storyMessages = [
      {
        id: -1,
        channelKind: 'scoped' as const,
        agentId: 'a0',
        senderLabel: 'system',
        chatKind: 'milestone' as const,
        body: 'a0 fanned out a1 [claude], a2 [codex]',
        storyBeat: {
          kind: 'cohort_spawned' as const,
          glyph: '↳',
          text: 'a0 fanned out a1 [claude], a2 [codex]',
          target: { kind: 'agent' as const, agentId: 'a1' },
        },
        createdAt: '2027-01-01T11:20:00.000Z',
        clockTime: '11:20',
      },
      {
        id: -2,
        channelKind: 'scoped' as const,
        agentId: 'a2',
        senderLabel: 'system',
        chatKind: 'milestone' as const,
        body: 'a2 logged #dead-ends · hash collision on shard 3',
        storyBeat: {
          kind: 'dead_end_logged' as const,
          glyph: '×',
          text: 'a2 logged #dead-ends · hash collision on shard 3',
          coalesceKey: 'dead_end:a2:shard3',
          target: { kind: 'tab' as const, tab: 'dead-ends' as const, agentId: 'a2' },
        },
        createdAt: '2027-01-01T11:21:00.000Z',
        clockTime: '11:21',
      },
      {
        id: -3,
        channelKind: 'scoped' as const,
        agentId: 'a2',
        senderLabel: 'system',
        chatKind: 'milestone' as const,
        body: 'a2 logged #dead-ends · hash collision on shard 3',
        storyBeat: {
          kind: 'dead_end_logged' as const,
          glyph: '×',
          text: 'a2 logged #dead-ends · hash collision on shard 3',
          coalesceKey: 'dead_end:a2:shard3',
          target: { kind: 'tab' as const, tab: 'dead-ends' as const, agentId: 'a2' },
        },
        createdAt: '2027-01-01T11:22:00.000Z',
        clockTime: '11:22',
      },
    ]

    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const view = new ChatTimelineView(
        makeChatState({ channelMessages: storyMessages }),
        undefined,
        theme,
        {
          onStoryBeatClick: (target) => clicked.push(target),
        },
      )

      for (const width of [60, 90, 140]) {
        const lines = view.render(width)
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[38;')
          }
        }
        const plain = lines.map(stripTerminalSequences).join('\n')
        expect(plain).toContain('↳ a0 fanned out a1 [claude], a2 [codex]')
        expect(plain).toContain('(×2)')
        expect(plain).toContain('11:22')
      }

      const lines100 = view.render(100)
      const deadEndRow = lines100.findIndex((line) =>
        stripTerminalSequences(line).includes('hash collision'),
      )
      expect(deadEndRow).toBeGreaterThan(-1)
      view.handleMouse({
        type: 'click',
        button: 'left',
        x: 6,
        y: deadEndRow,
        screenX: 6,
        screenY: deadEndRow,
        width: 100,
        height: lines100.length,
        shift: false,
        alt: false,
        ctrl: false,
      })
    }

    expect(clicked).toEqual([
      { kind: 'tab', tab: 'dead-ends', agentId: 'a2' },
      { kind: 'tab', tab: 'dead-ends', agentId: 'a2' },
    ])
  })

  it('renders Deliverable card PROMOTED FROM: provenance cleanly across 60/90/140 cols and NO_COLOR', () => {
    const promotedState = makeChatState({
      channelMessages: [
        {
          id: 90,
          channelKind: 'scoped',
          agentId: 'a0',
          senderLabel: 'a0 (pi-fast)',
          harness: 'pi',
          chatKind: 'deliverable',
          highlighted: true,
          body: 'Promoted verified Synthesizer branch directly.',
          createdAt: '2027-01-01T11:30:00.000Z',
          clockTime: '11:30',
          deliverable: {
            proposalId: 'prop-promoted-a2',
            checkpointNumber: 1,
            summary: 'Promoted verified Synthesizer branch directly.',
            promotedFrom: 'a2',
            promotionTarget: 'branch sprawl/run-chat-view',
            diffStats: { filesChanged: 2, insertions: 40, deletions: 6 },
            reportPath: '/tmp/sprawl/SPRAWL_REPORT.md',
          },
        },
      ],
    })

    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const view = new ChatTimelineView(promotedState, promotedState.agents[0], theme, {
        nowMs: () => 25_000,
      })
      for (const width of [60, 90, 140]) {
        const lines = view.render(width)
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
            expect(line).not.toContain('\x1b]8;;')
          }
        }
        const plain = lines.map(stripTerminalSequences).join('\n')
        expect(plain).toContain('PROMOTED FROM: a2')
        expect(plain).toContain('PROMOTED: branch sprawl/run-chat-view')
      }
    }
  })
})
