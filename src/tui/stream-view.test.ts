import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import {
  normalizeToolCallStreamPayload,
  normalizeToolResultStreamPayload,
} from '@/adapters/tool-summary'
import {
  buildStreamBlocks,
  StreamActivityFooterComponent,
  StreamHeaderStripComponent,
  StreamInspectorView,
} from './stream-view'
import { createExposureTheme } from './theme'
import type { AgentNodeView, ExposureState, StreamEntryView } from './types'

function makeAgent(overrides: Partial<AgentNodeView> = {}): AgentNodeView {
  return {
    id: 'a1',
    parentId: null,
    depth: 0,
    hypothesis: 'Optimize stream view',
    harness: 'claude',
    status: 'running',
    ageLabel: '2m',
    ...overrides,
  }
}

function makeState(
  streamEntries: readonly StreamEntryView[],
  overrides: Partial<ExposureState> = {},
): ExposureState {
  const agent = makeAgent()
  return {
    runId: 'run-stream-1',
    mode: 'repo',
    status: 'running',
    branchFactor: 3,
    activeSlots: 1,
    maxConcurrent: 4,
    totalNodes: 1,
    maxAgents: 10,
    currentDepth: 0,
    maxDepth: 2,
    elapsedLabel: '2m 10s',
    agents: [agent],
    channelMessages: [],
    findings: [],
    deadEnds: [],
    streamEntries,
    ...overrides,
  }
}

describe('tui/stream-view', () => {
  it('coalesces consecutive assistant_text deltas into one Markdown block and splits across tool calls and turns', () => {
    const entries: StreamEntryView[] = [
      {
        id: 'e1',
        agentId: 'a1',
        timestamp: '10:00:01',
        kind: 'output',
        eventKind: 'assistant_text',
        turnNumber: 1,
        text: '## Investigation\n\nI will ',
      },
      {
        id: 'e2',
        agentId: 'a1',
        timestamp: '10:00:01',
        kind: 'output',
        eventKind: 'assistant_text',
        turnNumber: 1,
        text: 'inspect `src/index.ts` next.',
      },
      {
        id: 'e3',
        agentId: 'a1',
        timestamp: '10:00:02',
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'tc-1',
        toolName: 'read_file',
        toolArgs: { path: 'src/index.ts' },
        text: 'read_file src/index.ts',
        turnNumber: 1,
      },
      {
        id: 'e4',
        agentId: 'a1',
        timestamp: '10:00:03',
        kind: 'tool',
        eventKind: 'tool_result',
        toolCallId: 'tc-1',
        toolName: 'read_file',
        toolOutput: 'export const version = 1\n',
        toolSummary: '1 line · 25 B',
        isError: false,
        text: '1 line · 25 B',
        turnNumber: 1,
      },
      {
        id: 'e5',
        agentId: 'a1',
        timestamp: '10:00:04',
        kind: 'output',
        eventKind: 'assistant_text',
        turnNumber: 1,
        text: 'Found the entry point.',
      },
      {
        id: 'e6',
        agentId: 'a1',
        timestamp: '10:00:05',
        kind: 'output',
        eventKind: 'assistant_text',
        turnNumber: 2,
        text: 'Starting second turn.',
      },
    ]

    const blocks = buildStreamBlocks(entries)
    expect(blocks).toHaveLength(4)
    expect(blocks[0]).toMatchObject({
      kind: 'assistant_markdown',
      markdown: '## Investigation\n\nI will inspect `src/index.ts` next.',
    })
    expect(blocks[1]).toMatchObject({
      kind: 'tool_card',
      status: 'done',
      toolName: 'read_file',
      target: 'src/index.ts',
      resultSummary: '1 line · 25 B',
    })
    expect(blocks[2]).toMatchObject({
      kind: 'assistant_markdown',
      markdown: 'Found the entry point.',
    })
    expect(blocks[3]).toMatchObject({
      kind: 'assistant_markdown',
      markdown: 'Starting second turn.',
    })
  })

  it('pairs tool_call and tool_result across agy, pi, claude, codex, and opencode shapes including out-of-order parallel calls', () => {
    const entries: StreamEntryView[] = [
      // agy shape: no toolCallId, paired by most recent open call of same toolName
      {
        id: 'agy-call',
        agentId: 'a1',
        timestamp: '10:01:00',
        kind: 'tool',
        eventKind: 'tool_call',
        toolName: 'read_file',
        toolArgs: { Path: 'src/a.ts', StartLine: 1, EndLine: 20 },
        text: 'read_file src/a.ts:L1-L20',
      },
      {
        id: 'agy-res',
        agentId: 'a1',
        timestamp: '10:01:01',
        kind: 'tool',
        eventKind: 'tool_result',
        toolName: 'read_file',
        toolOutput: 'const a = 1\nconst b = 2\n',
        isError: false,
        text: '2 lines · 24 B',
      },
      // pi + claude parallel out-of-order by toolCallId
      {
        id: 'pi-call',
        agentId: 'a1',
        timestamp: '10:01:02',
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'call_pi_1',
        toolName: 'bash',
        toolArgs: { command: 'bun test' },
        text: 'bash bun test',
      },
      {
        id: 'claude-call',
        agentId: 'a1',
        timestamp: '10:01:03',
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'toolu_01xyz',
        toolName: 'Grep',
        toolArgs: { pattern: 'ExposureTheme', path: 'src/tui' },
        text: 'Grep "ExposureTheme" in src/tui',
      },
      {
        id: 'claude-res',
        agentId: 'a1',
        timestamp: '10:01:04',
        kind: 'tool',
        eventKind: 'tool_result',
        toolCallId: 'toolu_01xyz',
        toolName: 'Grep',
        toolOutput: 'src/tui/theme.ts:1:export interface ExposureTheme',
        isError: false,
        text: '1 line · 49 B',
      },
      {
        id: 'pi-res-err',
        agentId: 'a1',
        timestamp: '10:01:05',
        kind: 'tool',
        eventKind: 'tool_result',
        toolCallId: 'call_pi_1',
        toolName: 'bash',
        toolOutput: 'AssertionError: expected 1 to be 2',
        isError: true,
        text: 'AssertionError: expected 1 to be 2',
      },
      // codex command_execution + file_change
      {
        id: 'codex-fc-call',
        agentId: 'a1',
        timestamp: '10:01:06',
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'item_9',
        toolName: 'file_change',
        toolArgs: [
          { path: 'src/x.ts', kind: 'update' },
          { path: 'src/y.ts', kind: 'add' },
        ],
        text: 'file_change src/x.ts (+1 more)',
      },
      {
        id: 'codex-fc-res',
        agentId: 'a1',
        timestamp: '10:01:07',
        kind: 'tool',
        eventKind: 'tool_result',
        toolCallId: 'item_9',
        toolName: 'file_change',
        toolOutput: 'Updated 2 files',
        isError: false,
        text: '1 line · 15 B',
      },
      // opencode running call (no result yet)
      {
        id: 'oc-call',
        agentId: 'a1',
        timestamp: '10:01:08',
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'part_42',
        toolName: 'edit',
        toolArgs: { filePath: 'src/z.ts' },
        text: 'edit src/z.ts',
      },
    ]

    const blocks = buildStreamBlocks(entries)
    expect(blocks).toHaveLength(5)
    expect(blocks[0]).toMatchObject({
      kind: 'tool_card',
      status: 'done',
      toolName: 'read_file',
      target: 'src/a.ts:L1-L20',
    })
    expect(blocks[1]).toMatchObject({
      kind: 'tool_card',
      status: 'error',
      toolName: 'bash',
      target: 'bun test',
      errorText: 'AssertionError: expected 1 to be 2',
    })
    expect(blocks[2]).toMatchObject({
      kind: 'tool_card',
      status: 'done',
      toolName: 'Grep',
      target: '"ExposureTheme" in src/tui',
    })
    expect(blocks[3]).toMatchObject({
      kind: 'tool_card',
      status: 'done',
      toolName: 'file_change',
      target: 'src/x.ts (+1 more)',
    })
    expect(blocks[4]).toMatchObject({
      kind: 'tool_card',
      status: 'running',
      toolName: 'edit',
      target: 'src/z.ts',
    })
  })

  it('renders Markdown prose, paired tool cards, error alert cards, system dividers, and compact vs verbose toggle cleanly across 60/90/140 cols, dark/light themes, and NO_COLOR', () => {
    const bigOutput = Array.from(
      { length: 12 },
      (_, idx) => `output line ${String(idx + 1)}: benchmark delta +${String(idx)}ms`,
    ).join('\n')

    const entries: StreamEntryView[] = [
      {
        id: 't1',
        agentId: 'a1',
        timestamp: '10:00:01',
        kind: 'output',
        eventKind: 'assistant_text',
        text: '### Root Cause\n\n- Found **buffer bloat** in `stream.ts`\n',
      },
      {
        id: 'c1',
        agentId: 'a1',
        timestamp: '10:00:02',
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'id-1',
        toolName: 'run_command',
        toolArgs: { CommandLine: 'bun run test', cwd: '/repo' },
        toolSummary: 'bun run test',
        text: 'run_command bun run test',
      },
      {
        id: 'r1',
        agentId: 'a1',
        timestamp: '10:00:03',
        kind: 'tool',
        eventKind: 'tool_result',
        toolCallId: 'id-1',
        toolName: 'run_command',
        toolOutput: bigOutput,
        toolSummary: '12 lines · 510 B',
        isError: false,
        text: '12 lines · 510 B',
      },
      {
        id: 'c2',
        agentId: 'a1',
        timestamp: '10:00:04',
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'id-2',
        toolName: 'read_file',
        toolArgs: { path: 'src/in-flight.ts' },
        toolSummary: 'src/in-flight.ts',
        text: 'read_file src/in-flight.ts',
      },
      {
        id: 'c3',
        agentId: 'a1',
        timestamp: '10:00:05',
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'id-3',
        toolName: 'edit_file',
        toolArgs: { path: 'src/broken.ts' },
        toolSummary: 'src/broken.ts',
        text: 'edit_file src/broken.ts',
      },
      {
        id: 'r3',
        agentId: 'a1',
        timestamp: '10:00:06',
        kind: 'tool',
        eventKind: 'tool_result',
        toolCallId: 'id-3',
        toolName: 'edit_file',
        toolOutput: 'Target string not found in src/broken.ts',
        toolSummary: 'ERROR · 1 line · 40 B',
        isError: true,
        text: 'Target string not found in src/broken.ts',
      },
      {
        id: 'err1',
        agentId: 'a1',
        timestamp: '10:00:07',
        kind: 'error',
        eventKind: 'error',
        text: 'Rate limit exceeded, retrying in 2s',
      },
      {
        id: 'sys1',
        agentId: 'a1',
        timestamp: '10:00:08',
        kind: 'system',
        eventKind: 'system',
        text: 'Turn 1 completed',
      },
    ]

    const state = makeState(entries)
    const configs = [
      { color: 'truecolor' as const, appearance: 'dark' as const },
      { color: 'truecolor' as const, appearance: 'light' as const },
      { color: 'none' as const, appearance: 'dark' as const },
    ]

    for (const cfg of configs) {
      const theme = createExposureTheme(cfg)
      const view = new StreamInspectorView(state, state.agents[0], theme)

      for (const width of [60, 90, 140]) {
        // Default compact mode
        view.setVerbose(false)
        const compactLines = view.render(width)
        for (const line of compactLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const compactPlain = compactLines.map(stripTerminalSequences).join('\n')
        expect(compactPlain).toContain('Compact')
        expect(compactPlain).toContain('Root Cause')
        expect(compactPlain).toContain('buffer bloat')
        expect(compactPlain).toContain('✓ run_command')
        expect(compactPlain).toContain('bun run test')
        expect(compactPlain).toContain('output line 1')
        expect(compactPlain).toContain('output line 3')
        expect(compactPlain).not.toContain('output line 10')
        expect(compactPlain).toContain('+9 lines')
        expect(compactPlain).toContain('▸ read_file')
        expect(compactPlain).toContain('running…')
        expect(compactPlain).toContain('✕ edit_file')
        expect(compactPlain).toContain('Target string not found')
        expect(compactPlain).toContain('✕ ERROR')
        expect(compactPlain).toContain('Rate limit exceeded')
        expect(compactPlain).toContain('Turn 1 completed')
        if (cfg.color === 'none') {
          expect(compactLines.join('\n')).not.toContain('\x1b[')
        }

        // Toggle to verbose mode
        expect(view.toggleVerbose()).toBe(true)
        const verboseLines = view.render(width)
        for (const line of verboseLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        }
        const verbosePlain = verboseLines.map(stripTerminalSequences).join('\n')
        expect(verbosePlain).toContain('Verbose')
        expect(verbosePlain).toContain('args:')
        expect(verbosePlain).toContain('output line 10')
        expect(verbosePlain).toContain('output line 12')
        if (cfg.color === 'none') {
          expect(verboseLines.join('\n')).not.toContain('\x1b[')
        }
      }

      // Live dark <-> light appearance switch invalidates Markdown cache cleanly
      if (cfg.color === 'truecolor') {
        const beforeSwitch = view.render(90).join('\n')
        theme.setAppearance(cfg.appearance === 'dark' ? 'light' : 'dark')
        view.invalidate()
        const afterSwitch = view.render(90).join('\n')
        expect(afterSwitch).not.toBe(beforeSwitch)
      }
    }
  })

  it('never exceeds width on tiny widths and handles legacy plain StreamEntryView and collapsed JSON blobs', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const state = makeState([
      {
        id: 'legacy-1',
        agentId: 'a1',
        timestamp: '10:02:00',
        kind: 'output',
        text: 'plain legacy output line',
      },
      {
        id: 'legacy-2',
        agentId: 'a1',
        timestamp: '10:02:01',
        kind: 'tool',
        text: 'propose_solution --summary "KV gather"',
      },
      {
        id: 'json-call',
        agentId: 'a1',
        timestamp: '10:02:02',
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'j1',
        toolName: 'get_status',
        text: 'get_status',
      },
      {
        id: 'json-res',
        agentId: 'a1',
        timestamp: '10:02:03',
        kind: 'tool',
        eventKind: 'tool_result',
        toolCallId: 'j1',
        toolName: 'get_status',
        toolOutput: JSON.stringify({ runId: 'r1', agents: ['a0', 'a1'], activeSlots: 2 }),
        isError: false,
        text: '1 line · 60 B',
      },
    ])

    const view = new StreamInspectorView(state, state.agents[0], theme)
    const compactPlain = view.render(90).map(stripTerminalSequences).join('\n')
    expect(compactPlain).toContain('plain legacy output line')
    expect(compactPlain).toContain('✓ propose_solution')
    expect(compactPlain).toContain('JSON output')
    expect(compactPlain).not.toContain('"activeSlots":2')

    for (const tinyWidth of [1, 4, 8, 11]) {
      for (const line of view.render(tinyWidth)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(tinyWidth)
      }
    }
  })

  it('never pairs an orphan tool_result carrying a toolCallId onto an unrelated open tool_call', () => {
    const entries: StreamEntryView[] = [
      // Original call tc-evicted was evicted; tc-live is currently open for the same toolName
      {
        id: 'call-live',
        agentId: 'a1',
        timestamp: '10:03:00',
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'tc-live',
        toolName: 'read_file',
        toolArgs: { path: 'src/live.ts' },
        text: 'read_file src/live.ts',
      },
      {
        id: 'res-orphan',
        agentId: 'a1',
        timestamp: '10:03:01',
        kind: 'tool',
        eventKind: 'tool_result',
        toolCallId: 'tc-evicted',
        toolName: 'read_file',
        toolOutput: 'stale file content',
        toolSummary: '1 line · 18 B',
        isError: false,
        text: '1 line · 18 B',
      },
    ]

    const blocks = buildStreamBlocks(entries)
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toMatchObject({
      kind: 'tool_card',
      status: 'running',
      toolCallId: 'tc-live',
      toolName: 'read_file',
      target: 'src/live.ts',
    })
    expect(blocks[1]).toMatchObject({
      kind: 'tool_card',
      status: 'done',
      toolCallId: 'tc-evicted',
      toolName: 'read_file',
      resultSummary: '1 line · 18 B',
    })
  })

  it('collapses >4 KB truncated JSON tool outputs in compact view without leaking raw JSON lines', () => {
    const hugeJson = JSON.stringify({
      records: Array.from({ length: 220 }, (_, i) => ({
        id: i,
        secretMarker: `raw-json-leak-check-${String(i)}`,
      })),
    })
    const normalized = normalizeToolResultStreamPayload({
      toolCallId: 'tc-big-json',
      toolName: 'fetch_metrics',
      toolOutput: hugeJson,
      isError: false,
    })

    const state = makeState([
      {
        id: 'c-big',
        agentId: 'a1',
        timestamp: '10:04:00',
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'tc-big-json',
        toolName: 'fetch_metrics',
        text: 'fetch_metrics',
      },
      {
        id: 'r-big',
        agentId: 'a1',
        timestamp: '10:04:01',
        kind: 'tool',
        eventKind: 'tool_result',
        ...normalized,
      },
    ])

    const view = new StreamInspectorView(
      state,
      state.agents[0],
      createExposureTheme({ color: 'none' }),
    )
    const compactPlain = view.render(100).map(stripTerminalSequences).join('\n')
    expect(compactPlain).toContain(`JSON output (${normalized.toolSummary}) · [v] expand`)
    expect(compactPlain).not.toContain('raw-json-leak-check-0')

    view.setVerbose(true)
    const verbosePlain = view.render(100).map(stripTerminalSequences).join('\n')
    expect(verbosePlain).toContain(`${normalized.toolSummary} total)`)
  })

  it('strips FILTRATION accent from tool cards, error cards, failed-agent banners, and hints in read-only and terminal runs', () => {
    const failedAgent = makeAgent({
      status: 'failed',
      errorReason: 'Driver exited abnormally (exit 1)',
    })
    const entries: StreamEntryView[] = [
      {
        id: 'run-call',
        agentId: 'a1',
        timestamp: '10:05:00',
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'c1',
        toolName: 'bash',
        toolArgs: { command: 'bun test' },
        text: 'bash bun test',
      },
      {
        id: 'err-call',
        agentId: 'a1',
        timestamp: '10:05:01',
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'c2',
        toolName: 'edit_file',
        toolArgs: { path: 'src/a.ts' },
        text: 'edit_file src/a.ts',
      },
      {
        id: 'err-res',
        agentId: 'a1',
        timestamp: '10:05:02',
        kind: 'tool',
        eventKind: 'tool_result',
        toolCallId: 'c2',
        toolName: 'edit_file',
        toolOutput: 'Target not found',
        toolSummary: 'ERROR · 1 line · 16 B',
        isError: true,
        text: 'Target not found',
      },
      {
        id: 'stream-err',
        agentId: 'a1',
        timestamp: '10:05:03',
        kind: 'error',
        eventKind: 'error',
        text: 'Provider timeout',
      },
    ]

    for (const appearance of ['dark', 'light'] as const) {
      const theme = createExposureTheme({ color: 'truecolor', appearance })
      const filtrationEscape = theme.style('X', 'FILTRATION').split('X')[0] ?? ''
      expect(filtrationEscape.length).toBeGreaterThan(0)

      // Live running stream DOES use FILTRATION on active alerts/in-flight tools
      const liveState = makeState(entries, { agents: [failedAgent], status: 'running' })
      const liveRaw = new StreamInspectorView(liveState, failedAgent, theme).render(90).join('\n')
      expect(liveRaw).toContain(filtrationEscape)

      // Passive read-only inspect and terminal runs MUST NOT emit FILTRATION anywhere
      const passiveStates: ExposureState[] = [
        makeState(entries, { agents: [failedAgent], status: 'running', readOnly: true }),
        makeState(entries, { agents: [failedAgent], status: 'completed' }),
        makeState(entries, { agents: [failedAgent], status: 'failed' }),
        makeState(entries, { agents: [failedAgent], status: 'cancelled' }),
      ]
      for (const passiveState of passiveStates) {
        const raw = new StreamInspectorView(passiveState, failedAgent, theme).render(90).join('\n')
        expect(raw).not.toContain(filtrationEscape)
      }
    }
  })

  it('renders normalized empty successful tool_result as header-only without a spurious "done" body line', () => {
    const callPayload = normalizeToolCallStreamPayload({
      toolCallId: 'tc-write',
      toolName: 'write_file',
      toolArgs: { path: 'src/empty-check.ts', content: 'export const ok = true\n' },
    })
    const emptyResultPayload = normalizeToolResultStreamPayload({
      toolCallId: 'tc-write',
      toolName: 'write_file',
      toolOutput: '',
      isError: false,
    })
    const legacySyntheticResult: StreamEntryView = {
      id: 'res-legacy-empty',
      agentId: 'a1',
      timestamp: '10:06:03',
      kind: 'tool',
      eventKind: 'tool_result',
      toolCallId: 'tc-silent',
      toolName: 'edit_file',
      text: 'done',
      toolSummary: 'empty',
      toolOutputIsJson: false,
      isError: false,
    }

    const entries: StreamEntryView[] = [
      {
        id: 'call-write',
        agentId: 'a1',
        timestamp: '10:06:00',
        kind: 'tool',
        eventKind: 'tool_call',
        ...callPayload,
      },
      {
        id: 'res-write',
        agentId: 'a1',
        timestamp: '10:06:01',
        kind: 'tool',
        eventKind: 'tool_result',
        ...emptyResultPayload,
      },
      {
        id: 'call-silent',
        agentId: 'a1',
        timestamp: '10:06:02',
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'tc-silent',
        toolName: 'edit_file',
        toolArgs: { path: 'src/silent.ts' },
        toolSummary: 'src/silent.ts',
        text: 'edit_file src/silent.ts',
      },
      legacySyntheticResult,
    ]

    const blocks = buildStreamBlocks(entries)
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toMatchObject({
      kind: 'tool_card',
      status: 'done',
      toolName: 'write_file',
      target: 'src/empty-check.ts',
      resultSummary: 'empty',
    })
    expect(blocks[0]?.kind === 'tool_card' ? blocks[0].toolOutput : 'unexpected').toBeUndefined()
    expect(blocks[1]).toMatchObject({
      kind: 'tool_card',
      status: 'done',
      toolName: 'edit_file',
      target: 'src/silent.ts',
      resultSummary: 'empty',
    })
    expect(blocks[1]?.kind === 'tool_card' ? blocks[1].toolOutput : 'unexpected').toBeUndefined()

    const state = makeState(entries)
    const view = new StreamInspectorView(
      state,
      state.agents[0],
      createExposureTheme({ color: 'none' }),
    )
    const compactPlain = view.render(90).map(stripTerminalSequences).join('\n')
    expect(compactPlain).toContain('✓ write_file src/empty-check.ts')
    expect(compactPlain).toContain('✓ edit_file src/silent.ts')
    expect(compactPlain).toContain('empty')
    expect(compactPlain).not.toMatch(/^\s*│\s+done\s*$/m)
  })

  it('preserves spawn_children angles and Codex file_change paths through normalizeToolCallStreamPayload into rendered stream cards', () => {
    const spawnCall = normalizeToolCallStreamPayload({
      toolCallId: 'tc-spawn-render',
      toolName: 'sprawl/spawn_children',
      toolArgs: {
        children: [
          { hypothesis: 'H1', angle: 'Warp alignment' },
          { hypothesis: 'H2', angle: 'FP8 quant' },
        ],
      },
    })
    const fileChangeCall = normalizeToolCallStreamPayload({
      toolCallId: 'tc-fc-render',
      toolName: 'file_change',
      toolArgs: {
        changes: [
          { path: 'src/adapters/tool-summary.ts', kind: 'update' },
          { path: 'src/tui/stream-view.ts', kind: 'update' },
        ],
      },
    })

    const state = makeState([
      {
        id: 'c-spawn',
        agentId: 'a1',
        timestamp: '10:07:00',
        kind: 'tool',
        eventKind: 'tool_call',
        ...spawnCall,
      },
      {
        id: 'c-fc',
        agentId: 'a1',
        timestamp: '10:07:01',
        kind: 'tool',
        eventKind: 'tool_call',
        ...fileChangeCall,
      },
    ])

    const view = new StreamInspectorView(
      state,
      state.agents[0],
      createExposureTheme({ color: 'none' }),
    )
    const plain = view.render(120).map(stripTerminalSequences).join('\n')
    expect(plain).toContain('2 children: Warp alignment, FP8 quant')
    expect(plain).toContain('src/adapters/tool-summary.ts (+1 more)')
    expect(plain).not.toContain('{…} (+1 more)')
  })

  it('renders pinned StreamActivityFooterComponent for Thinking and Running tool phases across 60/90/140 cols, Dark/Light/NO_COLOR, and hides when idle', () => {
    let now = 1_000_000
    const thinkingAgent = makeAgent({
      id: 'a0',
      harness: 'pi',
      status: 'running',
      liveActivity: {
        phase: 'thinking',
        phaseStartedAtMs: now - 14_000,
        runningSinceMs: now - 18_000,
      },
    })
    const toolAgent = makeAgent({
      id: 'a0',
      harness: 'pi',
      status: 'running',
      liveActivity: {
        phase: 'tool',
        toolName: 'bash',
        toolTarget: 'bun run test:coverage -- src/tui/exposure-app.test.ts',
        phaseStartedAtMs: now - 11_000,
        runningSinceMs: now - 30_000,
      },
    })

    for (const opts of [
      { color: 'truecolor' as const, appearance: 'dark' as const },
      { color: 'truecolor' as const, appearance: 'light' as const },
      { color: 'none' as const, appearance: 'dark' as const },
    ]) {
      const theme = createExposureTheme(opts)
      const thinkingState = makeState([], { agents: [thinkingAgent] })
      const footer = new StreamActivityFooterComponent(
        thinkingState,
        thinkingAgent,
        theme,
        () => now,
      )
      expect(footer.isVisible()).toBe(true)

      for (const width of [60, 90, 140]) {
        const lines = footer.render(width)
        expect(lines).toHaveLength(1)
        expect(visibleWidth(lines[0] ?? '')).toBeLessThanOrEqual(width)
        if (opts.color === 'none') {
          expect(lines[0]).not.toContain('\u001b[')
        }
        expect(stripTerminalSequences(lines[0] ?? '')).toContain('▒ Thinking… · 14s')
      }

      // Clock refresh within the same second keeps cache; advancing 1s invalidates and updates
      expect(footer.refreshClock()).toBe(false)
      now += 1_000
      expect(footer.refreshClock()).toBe(true)
      expect(stripTerminalSequences(footer.render(90)[0] ?? '')).toContain('▒ Thinking… · 15s')
      now -= 1_000

      // Tool phase shows concise target and keeps elapsed seconds visible even at 60 cols
      const toolState = makeState([], { agents: [toolAgent] })
      footer.setState(toolState, toolAgent)
      for (const width of [60, 90, 140]) {
        const lines = footer.render(width)
        expect(lines).toHaveLength(1)
        expect(visibleWidth(lines[0] ?? '')).toBeLessThanOrEqual(width)
        const plain = stripTerminalSequences(lines[0] ?? '')
        expect(plain).toContain('▓ Running bash (')
        expect(plain).toContain('· 11s')
      }

      // Hides cleanly when agent settles, run pauses/completes, or in readOnly inspect mode
      const sleepingAgent = makeAgent({ id: 'a0', status: 'sleeping' })
      footer.setState(makeState([], { agents: [sleepingAgent] }), sleepingAgent)
      expect(footer.isVisible()).toBe(false)
      expect(footer.render(90)).toEqual([])

      footer.setState(makeState([], { agents: [thinkingAgent], readOnly: true }), thinkingAgent)
      expect(footer.isVisible()).toBe(false)

      footer.setState(
        makeState([], { agents: [thinkingAgent], status: 'paused_human' }),
        thinkingAgent,
      )
      expect(footer.isVisible()).toBe(false)
    }
  })

  it('handles left-click on StreamHeaderStripComponent toggle pill and StreamInspectorView [v] expand / [v] collapse tool card rows', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const longOutput = Array.from({ length: 14 }, (_, i) => `tool-out-line-${String(i + 1)}`).join(
      '\n',
    )
    const state = makeState([
      {
        id: 'tc-1',
        agentId: 'a1',
        timestamp: '10:00:01',
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'call-1',
        toolName: 'bash',
        text: 'bash run',
      },
      {
        id: 'tr-1',
        agentId: 'a1',
        timestamp: '10:00:02',
        kind: 'tool',
        eventKind: 'tool_result',
        toolCallId: 'call-1',
        toolName: 'bash',
        toolOutput: longOutput,
        text: longOutput,
      },
    ])

    let headerToggles = 0
    const header = new StreamHeaderStripComponent(state, state.agents[0], theme, () => {
      headerToggles += 1
    })
    for (const width of [48, 60, 90, 140]) {
      const headerPlain = stripTerminalSequences(header.render(width)[0] ?? '')
      const label = width >= 54 ? 'Compact' : 'Cmp'
      const col = headerPlain.indexOf(label)
      expect(col).toBeGreaterThan(0)
      expect(header.isToggleAtColumn(col)).toBe(true)
      expect(header.isToggleAtColumn(2)).toBe(false)
      // press/drag ignored
      expect(
        header.handleMouse({
          type: 'press',
          button: 'left',
          x: col,
          y: 0,
          screenX: col,
          screenY: 2,
          width,
          height: 1,
          shift: false,
          alt: false,
          ctrl: false,
        }),
      ).toBeUndefined()
      const res = header.handleMouse({
        type: 'click',
        button: 'left',
        x: col,
        y: 0,
        screenX: col,
        screenY: 2,
        width,
        height: 1,
        shift: false,
        alt: false,
        ctrl: false,
      })
      expect(res?.handled).toBe(true)
      expect(res?.capture).toBeUndefined()
    }
    expect(headerToggles).toBe(4)

    // Clicking [v] expand on truncated tool card toggles to verbose, and clicking [v] collapse collapses back
    const view = new StreamInspectorView(state, state.agents[0], theme, { includeHeader: false })
    const compactLines = view.render(90)
    const expandRow = compactLines.findIndex((line) =>
      stripTerminalSequences(line).includes('[v] expand'),
    )
    expect(expandRow).toBeGreaterThan(0)
    const expandCol = stripTerminalSequences(compactLines[expandRow] ?? '').indexOf('[v] expand')
    const expandRes = view.handleMouse({
      type: 'click',
      button: 'left',
      x: expandCol + 2,
      y: expandRow,
      screenX: expandCol + 2,
      screenY: expandRow,
      width: 90,
      height: 20,
      shift: false,
      alt: false,
      ctrl: false,
    })
    expect(expandRes?.handled).toBe(true)
    expect(expandRes?.capture).toBeUndefined()
    expect(view.isVerbose()).toBe(true)

    const verboseLines = view.render(90)
    const collapseRow = verboseLines.findIndex((line) =>
      stripTerminalSequences(line).includes('[v] collapse'),
    )
    expect(collapseRow).toBeGreaterThan(0)
    const collapseCol = stripTerminalSequences(verboseLines[collapseRow] ?? '').indexOf(
      '[v] collapse',
    )
    expect(
      view.handleMouse({
        type: 'click',
        button: 'left',
        x: collapseCol + 2,
        y: collapseRow,
        screenX: collapseCol + 2,
        screenY: collapseRow,
        width: 90,
        height: 20,
        shift: false,
        alt: false,
        ctrl: false,
      })?.handled,
    ).toBe(true)
    expect(view.isVerbose()).toBe(false)
  })

  it('does not treat literal [v] expand or [v] collapse inside tool output as clickable toggle rows', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const literalLine = 'stdout: press [v] expand or [v] collapse in help text'
    const state = makeState([
      {
        id: 'e-lit-1',
        agentId: 'a1',
        timestamp: '10:00:01',
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'tc-lit-short',
        toolName: 'bash',
        text: 'echo help',
      },
      {
        id: 'e-lit-2',
        agentId: 'a1',
        timestamp: '10:00:02',
        kind: 'tool',
        eventKind: 'tool_result',
        toolCallId: 'tc-lit-short',
        toolName: 'bash',
        toolOutput: literalLine,
        text: literalLine,
      },
      {
        id: 'e-lit-3',
        agentId: 'a1',
        timestamp: '10:00:03',
        kind: 'tool',
        eventKind: 'tool_call',
        toolCallId: 'tc-lit-long',
        toolName: 'bash',
        text: 'cat log',
      },
      {
        id: 'e-lit-4',
        agentId: 'a1',
        timestamp: '10:00:04',
        kind: 'tool',
        eventKind: 'tool_result',
        toolCallId: 'tc-lit-long',
        toolName: 'bash',
        toolOutput: [literalLine, 'line 2', 'line 3', 'line 4', 'line 5', 'line 6', 'line 7'].join(
          '\n',
        ),
        text: 'log output',
      },
    ])

    const view = new StreamInspectorView(state, state.agents[0], theme, { includeHeader: false })
    const lines = view.render(90)

    // Both cards render the literal stdout line; clicking EITHER literal line must NOT toggle verbose
    const literalRows = lines
      .map((line, idx) => ({ idx, plain: stripTerminalSequences(line) }))
      .filter(({ plain }) => plain.includes('stdout: press [v] expand'))
    expect(literalRows).toHaveLength(2)

    for (const row of literalRows) {
      const col = row.plain.indexOf('[v] expand')
      expect(
        view.handleMouse({
          type: 'click',
          button: 'left',
          x: col + 2,
          y: row.idx,
          screenX: col + 2,
          screenY: row.idx,
          width: 90,
          height: 24,
          shift: false,
          alt: false,
          ctrl: false,
        }),
      ).toBeUndefined()
      expect(view.isVerbose()).toBe(false)
    }

    // The real truncation footer row emitted by renderToolCard IS clickable
    const realToggleRow = lines.findIndex(
      (line) =>
        stripTerminalSequences(line).includes('more lines') ||
        stripTerminalSequences(line).includes('lines · [v] expand'),
    )
    expect(realToggleRow).toBeGreaterThan(0)
    const toggleCol = stripTerminalSequences(lines[realToggleRow] ?? '').indexOf('[v] expand')
    expect(
      view.handleMouse({
        type: 'click',
        button: 'left',
        x: toggleCol + 2,
        y: realToggleRow,
        screenX: toggleCol + 2,
        screenY: realToggleRow,
        width: 90,
        height: 24,
        shift: false,
        alt: false,
        ctrl: false,
      })?.handled,
    ).toBe(true)
    expect(view.isVerbose()).toBe(true)
  })
})
