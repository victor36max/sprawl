import { describe, expect, it } from 'vitest'
import {
  cherryPickBranchInputSchema,
  completeBranchInputSchema,
  forgetFactInputSchema,
  inspectBranchInputSchema,
  listElitesInputSchema,
  listMemoryInputSchema,
  LOGICAL_CHANNEL_NAMES,
  MCP_TOOL_NAMES,
  McpToolError,
  normalizeMcpToolError,
  postMessageInputSchema,
  proposeSolutionInputSchema,
  pruneBranchInputSchema,
  readMessagesInputSchema,
  recordEliteInputSchema,
  rememberFactInputSchema,
  spawnChildrenInputSchema,
} from '@/mcp/types'

describe('mcp types and input schemas', () => {
  it('defines the canonical MCP tool names and logical channel names', () => {
    expect(MCP_TOOL_NAMES).toEqual([
      'post_message',
      'read_messages',
      'spawn_children',
      'prune_branch',
      'complete_branch',
      'propose_solution',
      'inspect_branch',
      'cherry_pick_branch',
      'remember_fact',
      'forget_fact',
      'record_elite',
      'list_elites',
      'ask_user',
    ])
    expect(LOGICAL_CHANNEL_NAMES).toEqual(['scoped', 'children', 'findings', 'dead-ends', 'global'])
  })

  it('validates tool input schemas and rejects empty or invalid inputs', () => {
    expect(
      postMessageInputSchema.safeParse({
        channel: 'findings',
        body: 'Discovered lock-free queue optimization',
        metadata: { speedup: 2.4 },
      }).success,
    ).toBe(true)
    expect(postMessageInputSchema.safeParse({ channel: 'findings', body: '   ' }).success).toBe(
      false,
    )
    expect(postMessageInputSchema.safeParse({ channel: 'invalid', body: 'hi' }).success).toBe(false)

    expect(readMessagesInputSchema.safeParse({}).success).toBe(true)
    expect(
      readMessagesInputSchema.safeParse({ channel: 'scoped', unread_only: false, limit: 10 })
        .success,
    ).toBe(true)
    expect(readMessagesInputSchema.safeParse({ limit: 0 }).success).toBe(false)

    expect(
      spawnChildrenInputSchema.safeParse({
        children: [
          {
            hypothesis: 'Use radix sort',
            angle: 'Cache locality',
            profile: 'agy-high',
            seed_elite_ids: ['elite-11111111', 'elite-22222222'],
          },
        ],
      }).success,
    ).toBe(true)
    expect(
      spawnChildrenInputSchema.safeParse({
        children: [{ hypothesis: 'Bad seed', angle: 'Angle', seed_elite_ids: ['   '] }],
      }).success,
    ).toBe(false)

    expect(
      recordEliteInputSchema.safeParse({
        agent_id: 'a1',
        niche: 'lock-free-ring',
        summary: 'SPSC ring buffer',
        evidence: '420k ops/s; all tests pass',
        score: 420_000,
        parent_elite_ids: ['elite-aaaaaaaa'],
      }).success,
    ).toBe(true)
    expect(
      recordEliteInputSchema.safeParse({
        agent_id: 'a1',
        niche: '   ',
        summary: 'Summary',
        evidence: 'Evidence',
      }).success,
    ).toBe(false)
    expect(listElitesInputSchema.safeParse({}).success).toBe(true)
    expect(listElitesInputSchema.safeParse({ niche: 'simd-vectorized', limit: 5 }).success).toBe(
      true,
    )
    expect(listElitesInputSchema.safeParse({ limit: 0 }).success).toBe(false)

    expect(
      pruneBranchInputSchema.safeParse({ child_agent_id: 'a1-c1', reason: 'OOM on fixture' })
        .success,
    ).toBe(true)
    expect(pruneBranchInputSchema.safeParse({ child_agent_id: '', reason: 'x' }).success).toBe(
      false,
    )

    expect(completeBranchInputSchema.safeParse({}).success).toBe(true)
    expect(
      completeBranchInputSchema.safeParse({
        child_agent_id: 'a1',
        summary: 'Verified findings posted to #findings',
        artifacts: ['src/fix.ts', 'bench.json'],
        publish: true,
      }).success,
    ).toBe(true)
    expect(completeBranchInputSchema.safeParse({ child_agent_id: '   ' }).success).toBe(false)
    expect(completeBranchInputSchema.safeParse({ summary: '' }).success).toBe(false)
    expect(completeBranchInputSchema.safeParse({ artifacts: ['   '] }).success).toBe(false)

    expect(
      proposeSolutionInputSchema.safeParse({
        summary: 'Implemented SIMD parser',
        artifacts: ['report.md'],
      }).success,
    ).toBe(true)
    expect(proposeSolutionInputSchema.safeParse({ summary: '  ' }).success).toBe(false)

    expect(
      inspectBranchInputSchema.safeParse({
        agent_id: 'a1',
        paths: ['src/app.ts'],
        stat_only: false,
        max_bytes: 8_192,
      }).success,
    ).toBe(true)
    expect(inspectBranchInputSchema.safeParse({ agent_id: '   ' }).success).toBe(false)
    expect(inspectBranchInputSchema.safeParse({ agent_id: 'a1', max_bytes: 0 }).success).toBe(false)

    expect(
      cherryPickBranchInputSchema.safeParse({
        source_agent_id: 'a1',
        paths: ['src/app.ts'],
        dry_run: true,
        overwrite: false,
      }).success,
    ).toBe(true)
    expect(cherryPickBranchInputSchema.safeParse({ source_agent_id: '' }).success).toBe(false)

    expect(
      rememberFactInputSchema.safeParse({
        kind: 'invariant',
        summary: 'WAL mode is always enabled',
        evidence: 'src/store/database.ts',
        paths: ['src/store/database.ts'],
      }).success,
    ).toBe(true)
    expect(
      rememberFactInputSchema.safeParse({
        kind: 'invariant',
        summary: 'Invalid invariant with root_cause',
        root_cause: 'Should be rejected',
      }).success,
    ).toBe(false)
    expect(
      rememberFactInputSchema.safeParse({
        kind: 'dead_end',
        summary: 'WeakMap with string keys',
        root_cause: 'WeakMap rejects primitives',
        reopen_if: 'Keys become objects',
        paths: ['src/cache.ts'],
      }).success,
    ).toBe(true)
    expect(forgetFactInputSchema.safeParse({ id: 'inv-12345678' }).success).toBe(true)
    expect(forgetFactInputSchema.safeParse({ id: '   ' }).success).toBe(false)
    expect(listMemoryInputSchema.safeParse({ include_expired: true }).success).toBe(true)
  })

  it('serializes McpToolError cleanly with optional details', () => {
    const simple = new McpToolError('NOT_FOUND', 'Missing run')
    expect(simple.name).toBe('McpToolError')
    expect(simple.code).toBe('NOT_FOUND')
    expect(simple.toJSON()).toEqual({ code: 'NOT_FOUND', message: 'Missing run' })

    const cause = new Error('boom')
    const detailed = new McpToolError(
      'MAX_AGENTS_EXCEEDED',
      'Budget reached',
      { remainingBudget: 1 },
      { cause },
    )
    expect(detailed.cause).toBe(cause)
    expect(detailed.toJSON()).toEqual({
      code: 'MAX_AGENTS_EXCEEDED',
      message: 'Budget reached',
      details: { remainingBudget: 1 },
    })

    expect(normalizeMcpToolError(detailed)).toBe(detailed)
    const wrapped = normalizeMcpToolError(cause)
    expect(wrapped).toBeInstanceOf(McpToolError)
    expect(wrapped.code).toBe('INTERNAL_ERROR')
    expect(wrapped.message).toBe('boom')
    expect(wrapped.cause).toBe(cause)

    const stringified = normalizeMcpToolError('raw-error')
    expect(stringified.code).toBe('INTERNAL_ERROR')
    expect(stringified.message).toBe('raw-error')
  })
})
