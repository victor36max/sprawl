import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  defaultChildId,
  defaultChildWorkspacePath,
  formatPruneSummary,
  formatSenderLabel,
  normalizeStoreError,
  parseOrThrow,
} from '@/mcp/tool-helpers'
import { McpToolError } from '@/mcp/types'
import {
  SprawlStore,
  StoreError,
  StoreNotFoundError,
  StoreValidationError,
  type AgentRecord,
} from '@/store/index'

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'a0',
    runId: 'run-1',
    parentId: null,
    depth: 0,
    role: 'worker',
    specialization: null,
    turnBudget: null,
    hypothesis: 'H',
    angle: 'A',
    profileName: 'agy',
    harness: 'agy',
    model: null,
    status: 'running',
    workspacePath: '/tmp/ws',
    scopedChannelId: null,
    cliSessionId: null,
    turnCount: 0,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    lastActivityAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('mcp/tool-helpers', () => {
  it('generates bounded child IDs and formats sender labels', () => {
    const parent = makeAgent({ id: 'a0', profileName: 'pi' })
    expect(defaultChildId(parent, 0)).toMatch(/^a0-c1-[a-f0-9]{8}$/)
    const longParent = makeAgent({ id: 'a'.repeat(115) })
    expect(defaultChildId(longParent, 2)).toMatch(/^a-[a-f0-9]{8}-3$/)
    expect(formatSenderLabel(parent)).toBe('a0 (pi)')
  })

  it('resolves default child workspace paths across shared, worktree, and sandbox modes', () => {
    const store = SprawlStore.open(':memory:')
    try {
      const { run } = store.createRun({
        id: 'run-helper',
        prompt: 'test',
        mode: 'non-repo',
        rootPath: '/tmp/root',
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })
      expect(defaultChildWorkspacePath(store, { ...run, workspaceMode: 'shared' }, 'a1')).toBe(
        '/tmp/root',
      )
      expect(defaultChildWorkspacePath(store, { ...run, workspaceMode: 'worktree' }, 'a1')).toBe(
        '/tmp/root/.sprawl/runs/run-helper/worktrees/a1',
      )
      expect(defaultChildWorkspacePath(store, { ...run, workspaceMode: 'sandbox' }, 'a1')).toBe(
        '/tmp/root/.sprawl/runs/run-helper/sandboxes/a1',
      )
    } finally {
      store.close()
    }
  })

  it('parses valid input and normalizes validation and store errors', () => {
    const schema = z.object({ count: z.number().int().positive() })
    expect(parseOrThrow(schema, { count: 2 })).toEqual({ count: 2 })
    expect(() => parseOrThrow(schema, { count: 0 })).toThrow(McpToolError)

    const existing = new McpToolError('ROLE_PERMISSION_DENIED', 'blocked')
    expect(normalizeStoreError(existing)).toBe(existing)
    expect(normalizeStoreError(new StoreNotFoundError('missing')).code).toBe('NOT_FOUND')
    expect(normalizeStoreError(new StoreValidationError('bad')).code).toBe('INVALID_INPUT')
    expect(normalizeStoreError(new StoreError('DB_ERR', 'boom')).code).toBe('INTERNAL_ERROR')
    expect(normalizeStoreError(new Error('other')).code).toBe('INTERNAL_ERROR')
  })

  it('formats prune summaries with optional root cause, evidence, and reopen_if fields', () => {
    const parent = makeAgent({ id: 'a0' })
    const target = makeAgent({ id: 'a1', hypothesis: 'Try X', angle: 'Angle X' })
    const summary = formatPruneSummary(
      parent,
      target,
      [target],
      'Timed out',
      {
        hypothesis: 'Try X',
        rootCause: 'Deadlock in mutex',
        evidence: 'stack.log:12',
        reopenIf: 'Lock ordering changes',
        source: 'prune_branch',
      },
      {
        rootCause: 'Deadlock in mutex',
        evidence: 'stack.log:12',
        reopenIf: 'Lock ordering changes',
      },
    )
    expect(summary).toContain('[Pruned Branch] a1 (pruned by a0)')
    expect(summary).toContain('Root Cause: Deadlock in mutex')
    expect(summary).toContain('Evidence: stack.log:12')
    expect(summary).toContain('Reopen If: Lock ordering changes')
  })
})
