import { describe, expect, it } from 'vitest'
import { validateSpawnDiversity } from '@/mcp/diversity'
import {
  buildFallbackDiverseChildren,
  buildRootCohortSpecs,
  buildSynthesizerPrompt,
  buildWorkerInitialPrompt,
  buildWorkerSystemPrompt,
  formatParentChildCompletionAlert,
  formatParentStallAlert,
  formatUnreadMessagesDigest,
  parseSynthesizerChildren,
} from '@/orchestrator/prompts'
import type { AgentRecord, ChannelRecord, MessageRecord, RunRecord } from '@/store/types'

const SAMPLE_RUN: RunRecord = {
  id: 'run-1',
  prompt: 'Optimize the query planner to cut p99 latency in half',
  mode: 'repo',
  workspaceMode: 'worktree',
  rootPath: '/tmp/repo',
  baseCommit: 'abc1234',
  status: 'running',
  branchFactor: 3,
  maxDepth: 3,
  maxAgents: 20,
  maxConcurrent: 6,
  verifyCmd: 'bun run bench',
  verifyMode: 'numeric',
  verifyDirection: 'min',
  targetScore: 10,
  winnerProposalId: null,
  config: {},
  createdAt: '2026-12-30T00:00:00.000Z',
  updatedAt: '2026-12-30T00:00:00.000Z',
}

const SAMPLE_AGENT: AgentRecord = {
  id: 'a1',
  runId: 'run-1',
  parentId: null,
  depth: 0,
  role: 'worker',
  hypothesis: 'Direct root-cause diagnosis',
  angle: 'First-principles profiling',
  profileName: 'agy-high',
  harness: 'agy',
  model: 'gemini-pro',
  status: 'running',
  cliSessionId: null,
  workspacePath: '/tmp/repo/.sprawl/runs/run-1/worktrees/a1',
  scopedChannelId: 'ch-root',
  turnCount: 0,
  tokensIn: 0,
  tokensOut: 0,
  costUsd: 0,
  lastActivityAt: '2026-12-30T00:00:00.000Z',
  createdAt: '2026-12-30T00:00:00.000Z',
  updatedAt: '2026-12-30T00:00:00.000Z',
}

describe('orchestrator/prompts', () => {
  it('builds N diverse root cohort specs distributed across pool', () => {
    const specs = buildRootCohortSpecs(SAMPLE_RUN.prompt, 3, [
      { name: 'agy-high', harness: 'agy' },
      { name: 'pi-default', harness: 'pi' },
    ])
    expect(specs).toHaveLength(3)
    expect(specs[0]?.profile).toBe('agy-high')
    expect(specs[1]?.profile).toBe('pi-default')
    expect(specs[2]?.profile).toBe('agy-high')
    expect(new Set(specs.map((s) => s.hypothesis)).size).toBe(3)
  })

  it('formats worker system, initial, digest, stall, and completion prompts', () => {
    const sys = buildWorkerSystemPrompt({
      run: SAMPLE_RUN,
      agent: SAMPLE_AGENT,
      parent: null,
      sharedDir: '/tmp/shared',
    })
    expect(sys).toContain('isolated git worktree')
    expect(sys).toContain('numeric verifier')
    expect(sys).toContain('spawn_children')

    const sharedRun: RunRecord = {
      ...SAMPLE_RUN,
      workspaceMode: 'shared',
    }
    const sharedAgent: AgentRecord = {
      ...SAMPLE_AGENT,
      workspacePath: '/tmp/repo',
    }
    const sharedSys = buildWorkerSystemPrompt({
      run: sharedRun,
      agent: sharedAgent,
      parent: null,
      sharedDir: '/tmp/repo/.sprawl/runs/run-1/shared',
      agentSharedDir: '/tmp/repo/.sprawl/runs/run-1/shared/a1',
    })
    expect(sharedSys).toContain('SHARED WORKING DIRECTORY NOTICE')
    expect(sharedSys).toContain('coordinate any file edits over your scoped channel'.slice(1))
    expect(sharedSys).toContain('avoid destructive git commands')
    expect(sharedSys).toContain('$SPRAWL_AGENT_SHARED_DIR')
    expect(sharedSys).toContain('/tmp/repo/.sprawl/runs/run-1/shared/a1')

    const sharedChildInit = buildWorkerInitialPrompt({
      run: sharedRun,
      agent: { ...sharedAgent, id: 'a1.1', parentId: 'a1', depth: 1 },
      parent: sharedAgent,
      findings: [],
      deadEnds: [],
      resumed: false,
    })
    expect(sharedChildInit).toContain('share the same working directory')
    expect(sharedChildInit).toContain('$SPRAWL_AGENT_SHARED_DIR')
    expect(sharedChildInit).not.toContain('snapshot of your parent branch')

    const msg: MessageRecord = {
      id: 1,
      runId: 'run-1',
      channelId: 'ch-findings',
      senderAgentId: 'a2',
      senderLabel: 'a2 (pi)',
      body: 'Index scan eliminates sort overhead',
      metadata: null,
      createdAt: '2026-12-30T00:01:00.000Z',
    }
    const initPrompt = buildWorkerInitialPrompt({
      run: SAMPLE_RUN,
      agent: SAMPLE_AGENT,
      parent: null,
      findings: [msg],
      deadEnds: [],
      resumed: true,
    })
    expect(initPrompt).toContain('Resumed Task')
    expect(initPrompt).toContain('Index scan eliminates sort overhead')

    const chMap = new Map<string, ChannelRecord>([
      [
        'ch-findings',
        {
          id: 'ch-findings',
          runId: 'run-1',
          kind: 'findings',
          name: '#findings',
          ownerAgentId: null,
          createdAt: '2026-12-30T00:00:00.000Z',
        },
      ],
    ])
    const digest = formatUnreadMessagesDigest({
      agent: SAMPLE_AGENT,
      messages: [msg],
      channelsById: chMap,
      directPrompts: ['Verifier exited 1'],
    })
    expect(digest).toContain('Verifier exited 1')
    expect(digest).toContain('[#findings] a2 (pi)')

    expect(
      formatParentStallAlert({
        child: SAMPLE_AGENT,
        reason: 'turn_budget_exceeded',
        detail: '8 turns without progress',
      }),
    ).toContain('turn_budget_exceeded')

    expect(
      formatParentChildCompletionAlert({
        child: SAMPLE_AGENT,
        status: 'failed',
        detail: 'exit 1',
      }),
    ).toContain('transitioned to `failed`')
  })

  it('parses synthesizer JSON outputs and builds diversity-validated fallback children', () => {
    const fenced = [
      'Here are your diverse branches:',
      '```json',
      '[{"hypothesis":"Use radix index","angle":"Memory layout"},{"hypothesis":"Batch IO","angle":"Concurrency"}]',
      '```',
    ].join('\n')
    const parsed = parseSynthesizerChildren(fenced)
    expect(parsed).toHaveLength(2)
    expect(parsed?.[0]?.hypothesis).toBe('Use radix index')

    const wrappedObj = parseSynthesizerChildren(
      JSON.stringify({ children: [{ hypothesis: 'H1', angle: 'A1', profile: 'pi' }] }),
    )
    expect(wrappedObj?.[0]?.profile).toBe('pi')

    expect(parseSynthesizerChildren('not json at all')).toBeNull()

    const synthPrompt = buildSynthesizerPrompt({
      run: SAMPLE_RUN,
      parent: SAMPLE_AGENT,
      existingChildren: [],
      findings: [],
      deadEnds: [],
    })
    expect(synthPrompt).toContain('Generate exactly 3 genuinely distinct')

    const fallback = buildFallbackDiverseChildren({
      run: SAMPLE_RUN,
      parent: SAMPLE_AGENT,
      totalAgentsInRun: 3,
      existingChildren: [],
    })
    expect(fallback).toHaveLength(3)
    const validation = validateSpawnDiversity({
      run: SAMPLE_RUN,
      parent: SAMPLE_AGENT,
      totalAgentsInRun: 3,
      existingChildren: [],
      children: fallback,
    })
    expect(validation.ok).toBe(true)
  })
})
