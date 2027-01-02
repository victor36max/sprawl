import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  defaultChildId,
  defaultChildWorkspacePath,
  findChannelWakeCandidates,
  formatPruneSummary,
  formatSenderLabel,
  normalizeFindingsCheckpointMetadata,
  normalizeStoreError,
  parseOrThrow,
  resolveChallengedAgentForFalsifier,
  resolveProposalSourceAgent,
  resolveRunDirectoryPath,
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
        path.join('/tmp/root', '.sprawl', 'runs', 'run-helper', 'worktrees', 'a1'),
      )
      expect(defaultChildWorkspacePath(store, { ...run, workspaceMode: 'sandbox' }, 'a1')).toBe(
        path.join('/tmp/root', '.sprawl', 'runs', 'run-helper', 'sandboxes', 'a1'),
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

  it('rejects findings_checkpoint supersedesUpToMessageId above latest existing #findings message ID and normalizes valid pointers', () => {
    const store = SprawlStore.open(':memory:')
    try {
      const { run, channels } = store.createRun({
        id: 'run-cp-bounds',
        prompt: 'Checkpoint validation',
        mode: 'non-repo',
        rootPath: '/tmp/root',
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })
      const a0 = store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Lead',
        angle: 'Coord',
        profileName: 'agy',
        harness: 'agy',
        status: 'running',
        workspacePath: '/tmp/root',
        scopedChannelId: channels.rootScoped.id,
      })
      const a1 = store.createAgent({
        id: 'a1',
        runId: run.id,
        parentId: a0.id,
        depth: 1,
        hypothesis: 'Worker',
        angle: 'Work',
        profileName: 'pi',
        harness: 'pi',
        status: 'sleeping',
        workspacePath: '/tmp/root',
        scopedChannelId: channels.rootScoped.id,
      })

      expect(resolveRunDirectoryPath(store, run)).toBe(
        path.join('/tmp/root', '.sprawl', 'runs', 'run-cp-bounds'),
      )

      // Empty #findings rejects explicit supersedesUpToMessageId as well as omitted
      expect(() =>
        normalizeFindingsCheckpointMetadata({
          store,
          runId: run.id,
          agent: a0,
          targetChannel: channels.findings,
          metadata: { kind: 'findings_checkpoint', supersedesUpToMessageId: 1 },
        }),
      ).toThrowError(McpToolError)

      const f1 = store.postChannelMessage({
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: a1.id,
        senderLabel: 'a1 (pi)',
        body: 'Finding 1',
      })
      const f2 = store.postChannelMessage({
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: a1.id,
        senderLabel: 'a1 (pi)',
        body: 'Finding 2',
      })

      // Future/above-latest supersedesUpToMessageId is rejected with INVALID_INPUT
      try {
        normalizeFindingsCheckpointMetadata({
          store,
          runId: run.id,
          agent: a0,
          targetChannel: channels.findings,
          metadata: { kind: 'findings_checkpoint', supersedesUpToMessageId: f2.id + 1 },
        })
        expect.unreachable('Expected INVALID_INPUT for supersedesUpToMessageId > latestExistingId')
      } catch (err) {
        expect(err).toBeInstanceOf(McpToolError)
        expect(err).toMatchObject({ code: 'INVALID_INPUT' })
      }

      // Valid explicit snake_case pointer within bounds normalizes to camelCase + nonWake: true
      const normalized = normalizeFindingsCheckpointMetadata({
        store,
        runId: run.id,
        agent: a0,
        targetChannel: channels.findings,
        metadata: { kind: 'findings_checkpoint', supersedes_up_to_message_id: f1.id },
      })
      expect(normalized).toEqual({
        kind: 'findings_checkpoint',
        supersedesUpToMessageId: f1.id,
        nonWake: true,
      })

      // findChannelWakeCandidates returns sleeping wake targets and skips nonWake messages
      const wakeIds = findChannelWakeCandidates({
        store,
        runId: run.id,
        sender: a0,
        channel: channels.rootScoped,
        message: store.postChannelMessage({
          runId: run.id,
          channelId: channels.rootScoped.id,
          senderAgentId: a0.id,
          senderLabel: 'a0 (agy)',
          body: 'Ping a1',
        }),
        knownAgentIds: new Set(['a0', 'a1']),
        leadAgentId: 'a0',
      })
      expect(wakeIds).toEqual(['a1'])
    } finally {
      store.close()
    }
  })

  it('resolves challenged agents for falsifiers and rejects challenge_agent_id on non-falsifiers', () => {
    const store = SprawlStore.open(':memory:')
    try {
      const { run, channels } = store.createRun({
        id: 'run-challenge-helper',
        prompt: 'Challenge target resolution',
        mode: 'non-repo',
        rootPath: '/tmp/root',
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })
      const a0 = store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Lead',
        angle: 'Coord',
        profileName: 'agy',
        harness: 'agy',
        status: 'running',
        workspacePath: '/tmp/root',
        scopedChannelId: channels.rootScoped.id,
      })
      const a1 = store.createAgent({
        id: 'a1',
        runId: run.id,
        parentId: a0.id,
        depth: 1,
        hypothesis: 'Explorer',
        angle: 'Patch',
        profileName: 'codex',
        harness: 'codex',
        status: 'running',
        workspacePath: '/tmp/root',
        scopedChannelId: channels.rootScoped.id,
      })

      // Non-falsifier without challenge_agent_id returns null
      expect(
        resolveChallengedAgentForFalsifier({
          store,
          runId: run.id,
          parent: a0,
          child: { hypothesis: 'Explore', angle: 'Alt', kind: 'explorer' },
        }),
      ).toBeNull()

      // Non-falsifier WITH challenge_agent_id throws INVALID_INPUT
      expect(() =>
        resolveChallengedAgentForFalsifier({
          store,
          runId: run.id,
          parent: a0,
          child: {
            hypothesis: 'Explore',
            angle: 'Alt',
            kind: 'explorer',
            challenge_agent_id: a1.id,
          },
        }),
      ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }))

      // Falsifier with explicit valid challenge_agent_id resolves target harness
      expect(
        resolveChallengedAgentForFalsifier({
          store,
          runId: run.id,
          parent: a0,
          child: {
            hypothesis: 'Challenge a1',
            angle: 'Repro',
            kind: 'falsifier',
            challenge_agent_id: a1.id,
          },
        }),
      ).toEqual({ agentId: 'a1', harness: 'codex' })

      // Falsifier without challenge_agent_id defaults to Lead a0
      expect(
        resolveChallengedAgentForFalsifier({
          store,
          runId: run.id,
          parent: a1,
          child: {
            hypothesis: 'Challenge default lead',
            angle: 'Repro',
            kind: 'falsifier',
          },
        }),
      ).toEqual({ agentId: 'a0', harness: 'agy' })

      // Falsifier with missing challenge_agent_id throws NOT_FOUND
      expect(() =>
        resolveChallengedAgentForFalsifier({
          store,
          runId: run.id,
          parent: a0,
          child: {
            hypothesis: 'Challenge missing',
            angle: 'Repro',
            kind: 'falsifier',
            challenge_agent_id: 'a999',
          },
        }),
      ).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
    } finally {
      store.close()
    }
  })

  it('validates resolveProposalSourceAgent for Lead permissions, allowed statuses (completed/sleeping/running), foreign runs, and disk presence', () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'sprawl-source-helper-'))
    const store = SprawlStore.open(':memory:')
    try {
      const { run, channels } = store.createRun({
        id: 'run-src-1',
        prompt: 'Validate source_agent_id',
        mode: 'non-repo',
        rootPath: tempRoot,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 10,
        maxConcurrent: 2,
      })
      const { run: otherRun, channels: otherChannels } = store.createRun({
        id: 'run-src-2',
        prompt: 'Foreign run',
        mode: 'non-repo',
        rootPath: tempRoot,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 4,
        maxConcurrent: 2,
      })

      const a0 = store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Lead',
        angle: 'Coord',
        profileName: 'agy',
        harness: 'agy',
        status: 'running',
        workspacePath: tempRoot,
        scopedChannelId: channels.rootScoped.id,
      })
      const foreignAgent = store.createAgent({
        id: 'f1',
        runId: otherRun.id,
        depth: 0,
        hypothesis: 'Foreign',
        angle: 'Foreign',
        profileName: 'pi',
        harness: 'pi',
        status: 'completed',
        workspacePath: tempRoot,
        scopedChannelId: otherChannels.rootScoped.id,
      })

      const makeChild = (id: string, status: AgentRecord['status'], workspacePath = tempRoot) =>
        store.createAgent({
          id,
          runId: run.id,
          parentId: a0.id,
          depth: 1,
          hypothesis: `Child ${id}`,
          angle: id,
          profileName: 'codex',
          harness: 'codex',
          status,
          workspacePath,
          scopedChannelId: channels.rootScoped.id,
        })

      const completedChild = makeChild('a-completed', 'completed')
      const sleepingChild = makeChild('a-sleeping', 'sleeping')
      const runningChild = makeChild('a-running', 'running')
      const prunedChild = makeChild('a-pruned', 'pruned')
      const failedChild = makeChild('a-failed', 'failed')
      const cancelledChild = makeChild('a-cancelled', 'cancelled')
      const queuedChild = makeChild('a-queued', 'queued')
      const missingDiskChild = makeChild(
        'a-missing-disk',
        'completed',
        path.join(tempRoot, 'does-not-exist'),
      )

      // Omitted or self -> null
      expect(
        resolveProposalSourceAgent({ store, run, caller: a0, sourceAgentId: undefined }),
      ).toBeNull()
      expect(
        resolveProposalSourceAgent({ store, run, caller: a0, sourceAgentId: a0.id }),
      ).toBeNull()

      // Non-lead caller rejected with ROLE_PERMISSION_DENIED
      expect(() =>
        resolveProposalSourceAgent({
          store,
          run,
          caller: runningChild,
          sourceAgentId: completedChild.id,
        }),
      ).toThrow(expect.objectContaining({ code: 'ROLE_PERMISSION_DENIED' }))

      // Missing agent -> NOT_FOUND
      expect(() =>
        resolveProposalSourceAgent({ store, run, caller: a0, sourceAgentId: 'a999' }),
      ).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))

      // Foreign run -> INVALID_INPUT
      expect(() =>
        resolveProposalSourceAgent({ store, run, caller: a0, sourceAgentId: foreignAgent.id }),
      ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }))

      // Allowed statuses succeed when workspace exists on disk
      expect(
        resolveProposalSourceAgent({ store, run, caller: a0, sourceAgentId: completedChild.id })
          ?.id,
      ).toBe('a-completed')
      expect(
        resolveProposalSourceAgent({ store, run, caller: a0, sourceAgentId: sleepingChild.id })?.id,
      ).toBe('a-sleeping')
      expect(
        resolveProposalSourceAgent({ store, run, caller: a0, sourceAgentId: runningChild.id })?.id,
      ).toBe('a-running')

      // Disallowed statuses (pruned, failed, cancelled, queued) rejected with INVALID_INPUT
      for (const disallowed of [prunedChild, failedChild, cancelledChild, queuedChild]) {
        expect(() =>
          resolveProposalSourceAgent({ store, run, caller: a0, sourceAgentId: disallowed.id }),
        ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }))
      }

      // Missing workspace on disk -> NOT_FOUND
      expect(() =>
        resolveProposalSourceAgent({
          store,
          run,
          caller: a0,
          sourceAgentId: missingDiskChild.id,
        }),
      ).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
    } finally {
      store.close()
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})
