import { describe, expect, it } from 'vitest'
import { isRecord } from '@/adapters/driver'
import {
  extractToolOutputLines,
  formatByteSize,
  formatToolCallSummary,
  MAX_STORED_TOOL_ARG_STRING_CHARS,
  MAX_STORED_TOOL_OUTPUT_CHARS,
  normalizeToolCallStreamPayload,
  normalizeToolResultStreamPayload,
  sanitizeToolArgsForStream,
  summarizeToolCallTarget,
  summarizeToolOutput,
} from '@/adapters/tool-summary'

describe('adapters/tool-summary', () => {
  it('formats byte sizes cleanly across B, KB, and MB ranges', () => {
    expect(formatByteSize(0)).toBe('0 B')
    expect(formatByteSize(512)).toBe('512 B')
    expect(formatByteSize(2_458)).toBe('2.4 KB')
    expect(formatByteSize(2 * 1_024 * 1_024)).toBe('2.0 MB')
  })

  it('extracts concise human-readable targets across agy, pi, claude, codex, opencode, and MCP tools', () => {
    // agy file read with line range
    expect(
      summarizeToolCallTarget('read_file', {
        Path: '/repo/src/tui/stream-view.ts',
        StartLine: 10,
        EndLine: 50,
      }),
    ).toBe('/repo/src/tui/stream-view.ts:L10-L50')

    // claude Read / Edit / Bash / Grep / MCP
    expect(summarizeToolCallTarget('Read', { file_path: 'src/app.ts', offset: 1, limit: 40 })).toBe(
      'src/app.ts:L1+40',
    )
    expect(summarizeToolCallTarget('Edit', { file_path: 'src/app.ts', old_string: 'a' })).toBe(
      'src/app.ts',
    )
    expect(summarizeToolCallTarget('Bash', { command: 'bun run test\n  --watch=false' })).toBe(
      'bun run test --watch=false',
    )
    expect(summarizeToolCallTarget('Grep', { pattern: 'StreamEntryView', path: 'src/tui' })).toBe(
      '"StreamEntryView" in src/tui',
    )
    expect(
      summarizeToolCallTarget('mcp__sprawl__post_message', {
        channel: '#findings',
        body: 'Eliminated L2 bank conflicts',
      }),
    ).toBe('#findings: Eliminated L2 bank conflicts')

    // codex command_execution / file_change / mcp_tool_call
    expect(summarizeToolCallTarget('command_execution', { command: ['git', 'status', '-s'] })).toBe(
      'git status -s',
    )
    expect(
      summarizeToolCallTarget('file_change', [
        { path: 'src/a.ts', kind: 'update' },
        { path: 'src/b.ts', kind: 'add' },
        { path: 'src/c.ts', kind: 'delete' },
      ]),
    ).toBe('src/a.ts (+2 more)')
    expect(
      summarizeToolCallTarget('sprawl/spawn_children', {
        children: [
          { hypothesis: 'H1', angle: 'Warp alignment' },
          { hypothesis: 'H2', angle: 'FP8 quant' },
        ],
      }),
    ).toBe('2 children: Warp alignment, FP8 quant')

    // opencode edit / pi bash / sprawl tools
    expect(summarizeToolCallTarget('edit', { filePath: 'src/index.ts' })).toBe('src/index.ts')
    expect(summarizeToolCallTarget('run_command', { CommandLine: 'ls -la src/' })).toBe(
      'ls -la src/',
    )
    expect(
      summarizeToolCallTarget('propose_solution', { summary: 'Final synthesized architecture' }),
    ).toBe('Final synthesized architecture')
    expect(
      summarizeToolCallTarget('prune_branch', { agent_id: 'a1.3', reason: 'Regressed p99' }),
    ).toBe('a1.3 — Regressed p99')
    expect(summarizeToolCallTarget('read_messages', { channel: '#global' })).toBe('#global')

    // Generic fallback & primitives
    expect(summarizeToolCallTarget('custom_tool', { foo: 'bar', count: 3 })).toBe('foo=bar count=3')
    expect(summarizeToolCallTarget('custom_tool', 'plain string arg')).toBe('plain string arg')
    expect(summarizeToolCallTarget('custom_tool', null)).toBeUndefined()
  })

  it('formats full tool call summaries with graceful fallbacks', () => {
    expect(formatToolCallSummary('read_file', { path: 'src/a.ts' })).toBe('read_file src/a.ts')
    expect(formatToolCallSummary('get_status', {})).toBe('get_status')
    expect(formatToolCallSummary(undefined, undefined, 'custom_fallback')).toBe('custom_fallback')
    expect(formatToolCallSummary(undefined, undefined)).toBe('tool_call')
  })

  it('bounds huge toolArgs payloads so multi-KB file bodies are not retained in memory', () => {
    const hugeContent = 'x'.repeat(10_000)
    const sanitized = sanitizeToolArgsForStream({
      path: 'src/huge.ts',
      content: hugeContent,
      nested: { deep: { deeper: 'value' } },
    })

    expect(isRecord(sanitized)).toBe(true)
    if (!isRecord(sanitized)) {
      return
    }
    expect(sanitized['path']).toBe('src/huge.ts')
    expect(typeof sanitized['content']).toBe('string')
    if (typeof sanitized['content'] === 'string') {
      expect(sanitized['content'].length).toBeLessThanOrEqual(MAX_STORED_TOOL_ARG_STRING_CHARS)
    }
    expect(sanitized['nested']).toEqual({ deep: '{…}' })
  })

  it('summarizes multi-KB toolOutput with exact original line/byte stats and bounded storage', () => {
    const lines = Array.from({ length: 120 }, (_, i) => `line ${String(i + 1)}: ${'a'.repeat(60)}`)
    const raw = `${lines.join('\n')}\n`
    const summary = summarizeToolOutput(raw, false)

    expect(summary.lineCount).toBe(120)
    expect(summary.byteLength).toBe(Buffer.byteLength(raw, 'utf8'))
    expect(summary.statsLabel).toContain('120 lines')
    expect(summary.statsLabel).toContain('KB')
    expect(summary.isJsonBlob).toBe(false)
    expect(summary.boundedOutput).toBeDefined()
    expect(summary.boundedOutput!.length).toBeLessThan(MAX_STORED_TOOL_OUTPUT_CHARS + 64)
  })

  it('detects JSON blobs (including >4 KB truncated payloads), avoids double-truncation, and sanitizes error tool outputs', () => {
    const jsonOut = JSON.stringify({ items: Array.from({ length: 20 }, (_, i) => ({ id: i })) })
    const jsonSummary = summarizeToolOutput(jsonOut, false)
    expect(jsonSummary.isJsonBlob).toBe(true)
    expect(extractToolOutputLines(jsonOut, 3, { allowJsonBlob: false }).lines).toEqual([])
    expect(extractToolOutputLines(jsonOut, 3, { allowJsonBlob: true }).lines).toHaveLength(1)

    const largeJsonOut = JSON.stringify({
      items: Array.from({ length: 250 }, (_, i) => ({
        id: i,
        payload: `entry-${String(i)}-abcdefghij`,
      })),
    })
    expect(largeJsonOut.length).toBeGreaterThan(MAX_STORED_TOOL_OUTPUT_CHARS)
    const firstPass = normalizeToolResultStreamPayload({
      toolCallId: 'tc-large-json',
      toolName: 'query_json',
      toolOutput: largeJsonOut,
      isError: false,
    })
    expect(firstPass.toolOutputIsJson).toBe(true)
    expect(firstPass.toolSummary).toContain('KB')
    expect(firstPass.toolOutput).toContain(`${firstPass.toolSummary} total)`)

    // Second pass (e.g. tui-bridge receiving agent-runner output) must preserve original trailer & JSON flag
    const secondPass = normalizeToolResultStreamPayload(firstPass)
    expect(secondPass).toEqual(firstPass)

    const normalizedCall = normalizeToolCallStreamPayload({
      toolCallId: 'tc-1',
      toolName: 'read_file',
      toolArgs: { path: 'src/a.ts' },
    })
    expect(normalizedCall).toMatchObject({
      toolCallId: 'tc-1',
      toolName: 'read_file',
      toolSummary: 'src/a.ts',
      text: 'read_file src/a.ts',
    })

    const htmlErr =
      '<!DOCTYPE html><html><head><title>502 Bad Gateway</title><style>body{display:none}</style></head><body><h1>502 Bad Gateway</h1></body></html>'
    const errSummary = summarizeToolOutput(htmlErr, true)
    expect(errSummary.statsLabel).toContain('ERROR')
    expect(errSummary.summary).toContain('502 Bad Gateway')
    expect(errSummary.summary).not.toContain('<style>')

    const emptyErr = summarizeToolOutput(undefined, true)
    expect(emptyErr.summary).toBe('Tool failed with no output')
  })

  it('extracts nested object-array targets (spawn_children and file_change) before bounding toolArgs in normalizeToolCallStreamPayload', () => {
    const spawnPayload = normalizeToolCallStreamPayload({
      toolCallId: 'tc-spawn',
      toolName: 'sprawl/spawn_children',
      toolArgs: {
        children: [
          { hypothesis: 'H1', angle: 'Warp alignment' },
          { hypothesis: 'H2', angle: 'FP8 quant' },
        ],
      },
    })
    expect(spawnPayload.toolSummary).toBe('2 children: Warp alignment, FP8 quant')
    expect(spawnPayload.text).toBe('sprawl/spawn_children 2 children: Warp alignment, FP8 quant')
    // Stored toolArgs remains depth-bounded for stream memory safety
    expect(spawnPayload.toolArgs).toEqual({ children: ['{…}', '{…}'] })
    // Second pass (e.g. tui-bridge re-normalizing) preserves the extracted summary cleanly
    expect(normalizeToolCallStreamPayload(spawnPayload)).toEqual(spawnPayload)

    const fileChangePayload = normalizeToolCallStreamPayload({
      toolCallId: 'tc-fc',
      toolName: 'file_change',
      toolArgs: {
        changes: [
          { path: 'src/adapters/tool-summary.ts', kind: 'update' },
          { path: 'src/tui/stream-view.ts', kind: 'update' },
        ],
      },
    })
    expect(fileChangePayload.toolSummary).toBe('src/adapters/tool-summary.ts (+1 more)')
    expect(fileChangePayload.text).toBe('file_change src/adapters/tool-summary.ts (+1 more)')
    expect(fileChangePayload.toolArgs).toEqual({ changes: ['{…}', '{…}'] })
    expect(normalizeToolCallStreamPayload(fileChangePayload)).toEqual(fileChangePayload)
  })

  it('normalizes empty successful tool outputs without mismatched body text', () => {
    const emptySummary = summarizeToolOutput('', false)
    expect(emptySummary).toEqual({
      summary: 'empty',
      statsLabel: 'empty',
      lineCount: 0,
      byteLength: 0,
      isJsonBlob: false,
    })

    const fromEmptyString = normalizeToolResultStreamPayload({
      toolCallId: 'tc-empty-1',
      toolName: 'write_file',
      toolOutput: '',
      isError: false,
    })
    expect(fromEmptyString).toEqual({
      toolCallId: 'tc-empty-1',
      toolName: 'write_file',
      text: 'empty',
      toolSummary: 'empty',
      toolOutputIsJson: false,
      isError: false,
    })
    expect(fromEmptyString.toolOutput).toBeUndefined()
    expect(normalizeToolResultStreamPayload(fromEmptyString)).toEqual(fromEmptyString)

    const fromUndefined = normalizeToolResultStreamPayload({
      toolCallId: 'tc-empty-2',
      toolName: 'edit_file',
      text: '',
      isError: false,
    })
    expect(fromUndefined).toEqual({
      toolCallId: 'tc-empty-2',
      toolName: 'edit_file',
      text: 'empty',
      toolSummary: 'empty',
      toolOutputIsJson: false,
      isError: false,
    })
  })

  it('formats complete_branch and prune_branch (child_agent_id) summaries cleanly', () => {
    const completeSelf = normalizeToolCallStreamPayload({
      toolCallId: 'tc-cb-1',
      toolName: 'complete_branch',
      toolArgs: { summary: 'Posted verified tolerances' },
    })
    expect(completeSelf.text).toBe('complete_branch Posted verified tolerances')

    const completeChild = normalizeToolCallStreamPayload({
      toolCallId: 'tc-cb-2',
      toolName: 'complete_branch',
      toolArgs: { child_agent_id: 'a1', summary: 'Integrated into synthesis' },
    })
    expect(completeChild.text).toBe('complete_branch a1 — Integrated into synthesis')

    const pruneChild = normalizeToolCallStreamPayload({
      toolCallId: 'tc-pb-1',
      toolName: 'prune_branch',
      toolArgs: { child_agent_id: 'a2', reason: 'Dead end' },
    })
    expect(pruneChild.text).toBe('prune_branch a2 — Dead end')

    const inspectBranch = normalizeToolCallStreamPayload({
      toolCallId: 'tc-ib-1',
      toolName: 'inspect_branch',
      toolArgs: { agent_id: 'a1', paths: ['src/fix.ts', 'src/extra.ts'] },
    })
    expect(inspectBranch.text).toBe('inspect_branch a1 (src/fix.ts (+1 more))')

    const cherryPick = normalizeToolCallStreamPayload({
      toolCallId: 'tc-cp-1',
      toolName: 'cherry_pick_branch',
      toolArgs: { source_agent_id: 'a2', paths: ['src/fix.test.ts'], dry_run: true },
    })
    expect(cherryPick.text).toBe('cherry_pick_branch a2 (src/fix.test.ts) [dry-run]')
  })
})
