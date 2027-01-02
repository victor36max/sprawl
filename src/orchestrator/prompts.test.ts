import { describe, expect, it } from 'vitest'
import { validateSpawnDiversity } from '@/mcp/diversity'
import {
  buildFallbackDiverseChildren,
  buildSynthesizerPrompt,
  buildWorkerInitialPrompt,
  buildWorkerSystemPrompt,
  detectRootHypothesisDomain,
  formatChildDeliverableForLeadPrompt,
  formatFollowUpTurnPrompt,
  formatLeadCohortSettledGuidance,
  formatLeadFramingNudgePrompt,
  formatLeadSoloGrindNudge,
  formatLeadSynthesisDeferredPrompt,
  formatParentChildCompletionAlert,
  formatParentStallAlert,
  formatProposalSubmittedNotice,
  formatUnreadMessagesDigest,
  isLeadCoordinatorAgent,
  LEAD_COORDINATOR_AGENT_ID,
  LEAD_COORDINATOR_ANGLE,
  LEAD_COORDINATOR_HYPOTHESIS,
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
  verifyCmd: null,
  verifyMode: null,
  verifyDirection: null,
  targetScore: null,
  winnerProposalId: null,
  config: {},
  createdAt: '2026-12-30T00:00:00.000Z',
  updatedAt: '2026-12-30T00:00:00.000Z',
}

const SAMPLE_AGENT: AgentRecord = {
  id: 'a1',
  runId: 'run-1',
  parentId: 'a0',
  depth: 1,
  role: 'worker',
  specialization: null,
  turnBudget: null,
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
  it('formats specialist worker system, initial, digest, stall, and completion prompts', () => {
    const sys = buildWorkerSystemPrompt({
      run: SAMPLE_RUN,
      agent: SAMPLE_AGENT,
      parent: null,
      sharedDir: '/tmp/shared',
    })
    expect(sys).toContain('isolated git worktree')
    expect(sys).toContain('spawn_children')
    expect(sys).toContain('"scoped"` (`#root` / `#cohort-*`)')
    expect(sys).toContain('division of work')
    expect(sys).toContain('Deliver verified breakthroughs')
    expect(sys).toContain('post_message({ channel, body, to? })')
    expect(sys).toContain('@agentId')
    expect(sys).toContain('unrelated sleeping siblings/cousins stay asleep')
    expect(sys).toContain('Record disproved approaches')
    expect(sys).toContain('root lead `a0`')

    const leadSys = buildWorkerSystemPrompt({
      run: SAMPLE_RUN,
      agent: { ...SAMPLE_AGENT, id: 'a0', parentId: null, depth: 0 },
      parent: null,
      sharedDir: '/tmp/shared',
    })
    expect(leadSys).toContain(
      'post_message({ channel, body, to?, verdict?, repro_command?, evidence? })',
    )
    expect(leadSys).toContain('capability')
    expect(leadSys).toContain('challenge_agent_id')
    expect(leadSys).toContain('repro_command')
    expect(leadSys).toContain('@agentId')
    expect(leadSys).toContain('`#findings`')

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
      agent: { ...sharedAgent, id: 'a1.1', parentId: 'a1', depth: 2 },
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
      directPrompts: ['Focus on p99 tail latency'],
    })
    expect(digest).toContain('Focus on p99 tail latency')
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
    expect(synthPrompt).toContain('Generate 3 (between 1 and 3) genuinely distinct')

    const fallback = buildFallbackDiverseChildren({
      run: SAMPLE_RUN,
      parent: SAMPLE_AGENT,
      activeAgentsInRun: 3,
      existingChildren: [],
    })
    expect(fallback).toHaveLength(3)
    const validation = validateSpawnDiversity({
      run: SAMPLE_RUN,
      parent: SAMPLE_AGENT,
      activeAgentsInRun: 3,
      existingChildren: [],
      children: fallback,
    })
    expect(validation.ok).toBe(true)
  })

  it('detects research vs engineering domain and builds domain-appropriate fallback children passing Diversity Contract', () => {
    const researchPrompt =
      'Research global semiconductor supply-chain policy shifts and forecast 2027 competitive market scenarios'

    expect(detectRootHypothesisDomain(researchPrompt, { mode: 'non-repo' })).toBe('research')
    expect(detectRootHypothesisDomain(researchPrompt, { mode: 'repo' })).toBe('research')
    expect(
      detectRootHypothesisDomain('Refactor the SQLite query planner to reduce p99 latency', {
        mode: 'repo',
      }),
    ).toBe('engineering')
    expect(
      detectRootHypothesisDomain(
        'Debug race condition in TypeScript compiler parser and fix unit test failure',
        { mode: 'non-repo' },
      ),
    ).toBe('engineering')

    const researchRun: RunRecord = {
      ...SAMPLE_RUN,
      prompt: researchPrompt,
      mode: 'non-repo',
      branchFactor: 6,
    }
    const leadAgent: AgentRecord = {
      ...SAMPLE_AGENT,
      id: LEAD_COORDINATOR_AGENT_ID,
      parentId: null,
      depth: 0,
      hypothesis: LEAD_COORDINATOR_HYPOTHESIS,
      angle: LEAD_COORDINATOR_ANGLE,
    }
    const researchFallback = buildFallbackDiverseChildren({
      run: researchRun,
      parent: leadAgent,
      activeAgentsInRun: 1,
      existingChildren: [],
    })
    expect(researchFallback).toHaveLength(6)
    expect(
      validateSpawnDiversity({
        run: researchRun,
        parent: leadAgent,
        activeAgentsInRun: 1,
        existingChildren: [],
        children: researchFallback,
      }).ok,
    ).toBe(true)
    const researchFallbackText = researchFallback
      .map((c) => `${c.hypothesis} ${c.angle}`)
      .join(' ')
      .toLowerCase()
    for (const forbiddenJargon of [
      'memory layout',
      'lock-free',
      'cache-coherent',
      'zero-copy',
      'serialization',
      'fuzz',
      'algebraic invariant',
      'telemetry tracing',
      'pipeline staging',
      'schema boundary',
    ]) {
      expect(researchFallbackText).not.toContain(forbiddenJargon)
    }
  })

  it('builds lead-first prompts for a0 (both fan-out and solo), specialist child prompts, nudge reminders, and budget-clamped fallback children', () => {
    const leadAgent: AgentRecord = {
      ...SAMPLE_AGENT,
      id: LEAD_COORDINATOR_AGENT_ID,
      parentId: null,
      depth: 0,
      hypothesis: LEAD_COORDINATOR_HYPOTHESIS,
      angle: LEAD_COORDINATOR_ANGLE,
    }
    expect(isLeadCoordinatorAgent(leadAgent)).toBe(true)
    expect(isLeadCoordinatorAgent(SAMPLE_AGENT)).toBe(false)

    const sysPrompt = buildWorkerSystemPrompt({
      run: SAMPLE_RUN,
      agent: leadAgent,
      parent: null,
      sharedDir: '/tmp/shared',
    })
    expect(sysPrompt).toContain('Role: Root Lead Orchestrator, Verifier & Final Judge')
    expect(sysPrompt).toContain('You Own ALL Verification & Judging')
    expect(sysPrompt).toContain('1 to 3')
    expect(sysPrompt).toContain('prune_branch')
    expect(sysPrompt).toContain('complete_branch')
    expect(sysPrompt).toContain('Synthesis Readiness')
    expect(sysPrompt).toContain('yields to `sleeping` once your turn completes')
    expect(sysPrompt).not.toContain('transitions you immediately to `sleeping`')

    const initPrompt = buildWorkerInitialPrompt({
      run: SAMPLE_RUN,
      agent: leadAgent,
      parent: null,
      findings: [],
      deadEnds: [],
      resumed: false,
    })
    expect(initPrompt).toContain('1 to 3')
    expect(initPrompt).toContain('You own ALL verification and judging')

    // Solo lead execution when maxDepth === 0 or maxAgents === 1
    const soloRun: RunRecord = { ...SAMPLE_RUN, maxDepth: 0, maxAgents: 1 }
    const soloSys = buildWorkerSystemPrompt({
      run: soloRun,
      agent: leadAgent,
      parent: null,
      sharedDir: '/tmp/shared',
    })
    expect(soloSys).toContain('Direct Lead Execution')
    expect(soloSys).not.toContain('Phase 1 (Quick Frame & Fan-Out)')

    const soloInit = buildWorkerInitialPrompt({
      run: soloRun,
      agent: leadAgent,
      parent: null,
      findings: [],
      deadEnds: [],
      resumed: false,
    })
    expect(soloInit).toContain('solve the problem directly')

    const specialistChild: AgentRecord = {
      ...SAMPLE_AGENT,
      id: 'a1',
      parentId: 'a0',
      depth: 1,
    }
    const specialistSys = buildWorkerSystemPrompt({
      run: SAMPLE_RUN,
      agent: specialistChild,
      parent: leadAgent,
      sharedDir: '/tmp/shared',
    })
    expect(specialistSys).toContain('spawned by root lead orchestrator `a0`')
    expect(specialistSys).toContain('between 1 and 3 children')
    expect(specialistSys).toContain("Reserved for root lead `a0`'s final answer")
    expect(specialistSys).toContain('routed to `#findings` as a branch deliverable')
    expect(specialistSys).toContain('complete_branch')

    const specialistInit = buildWorkerInitialPrompt({
      run: SAMPLE_RUN,
      agent: specialistChild,
      parent: leadAgent,
      findings: [],
      deadEnds: [],
      resumed: false,
    })
    expect(specialistInit).toContain('complete_branch')
    expect(specialistInit).toContain('Root lead `a0` owns final verification, judging')

    const nudge = formatLeadFramingNudgePrompt({
      maxBranch: 4,
      remainingBudget: 2,
      turnsUsed: 1,
      budget: 2,
    })
    expect(nudge).toContain('1 of 2 framing turns')
    expect(nudge).toContain('1..2')

    const clampedFallback = buildFallbackDiverseChildren({
      run: { ...SAMPLE_RUN, branchFactor: 4, maxAgents: 5 },
      parent: leadAgent,
      activeAgentsInRun: 3,
      existingChildren: [],
    })
    expect(clampedFallback).toHaveLength(2)

    const deliverableWithActive = formatChildDeliverableForLeadPrompt({
      child: specialistChild,
      proposalId: 'p-child-1',
      summary: 'Verified sub-slice findings',
      artifacts: ['slice.md'],
      trackStatuses: [
        { agentId: 'a1', status: 'sleeping', reported: true, hypothesis: 'Slice 1' },
        { agentId: 'a2', status: 'running', reported: false, hypothesis: 'Slice 2' },
      ],
      activeUnreportedIds: ['a2'],
    })
    expect(deliverableWithActive).toContain('routed to `#findings`')
    expect(deliverableWithActive).toContain('Still-active unreported child track(s): `a2`')

    const deliverableAllDone = formatChildDeliverableForLeadPrompt({
      child: specialistChild,
      proposalId: 'p-child-2',
      summary: 'Final slice',
      trackStatuses: [
        { agentId: 'a1', status: 'completed', reported: true, hypothesis: 'Slice 1' },
        { agentId: 'a2', status: 'completed', reported: true, hypothesis: 'Slice 2' },
      ],
      activeUnreportedIds: [],
    })
    expect(deliverableAllDone).toContain('All child tracks have reported or settled')

    const deferredNotice = formatLeadSynthesisDeferredPrompt({
      proposalId: 'p-lead-early',
      activeUnreportedChildren: [{ id: 'a2', status: 'running', hypothesis: 'Slice 2' }],
    })
    expect(deferredNotice).toContain('deferred')
    expect(deferredNotice).toContain('`a2` (running)')
  })

  it('instructs a0 to post direct Q&A answers to #root and submit via propose_solution, and formats proposal finalized notices', () => {
    const followUpPrompt = formatFollowUpTurnPrompt({
      run: SAMPLE_RUN,
      message: 'why fail?',
      maxBranch: 3,
      remainingBudget: 4,
      previousStatus: 'failed',
      previousWinnerSummary: null,
      findings: [],
      deadEnds: [],
      isFreshSynthesisLead: false,
    })
    expect(followUpPrompt).toContain('why fail?')
    expect(followUpPrompt).toContain('Previous status: `failed`')
    expect(followUpPrompt).toContain('post_message')
    expect(followUpPrompt).toContain('#root')
    expect(followUpPrompt).toContain('propose_solution')
    expect(followUpPrompt).toContain('without re-solving unrelated parts')

    const proposalNotice = formatProposalSubmittedNotice({
      id: 'prop-123',
      runId: SAMPLE_RUN.id,
      agentId: 'a0',
      sourceAgentId: null,
      summary: 'Explained root cause of prior run failure.',
      artifacts: ['notes.md'],
      verifierExitCode: null,
      verifierScore: null,
      verifierOutput: null,
      criticAgentId: null,
      criticVerdict: null,
      criticFeedback: null,
      humanDecision: null,
      createdAt: SAMPLE_RUN.createdAt,
      updatedAt: SAMPLE_RUN.updatedAt,
    })
    expect(proposalNotice).toContain('prop-123')
    expect(proposalNotice).toContain('Finalized solution proposal')
    expect(proposalNotice).toContain('Explained root cause of prior run failure.')
    expect(proposalNotice).toContain('Artifacts: notes.md')
  })

  it('renders #dead-ends as constructive anti-pheromone rules in initial, follow-up, and synthesizer prompts and avoids them in fallback children', () => {
    const structuredDeadEnd: MessageRecord = {
      id: 42,
      runId: SAMPLE_RUN.id,
      channelId: 'ch-dead-ends',
      senderAgentId: 'a0',
      senderLabel: 'a0 (agy)',
      body: '[Pruned Branch] a1',
      metadata: {
        type: 'branch_pruned',
        deadEnd: {
          hypothesis: 'Static slab pool allocator',
          angle: 'Fixed 4KB contiguous slab ring',
          rootCause: 'Head-of-line blocking above 64 concurrent requests',
          evidence: 'bench/slab.test.ts p99=84ms',
          reopenIf: 'Dynamic spillover queue is added',
          targetAgentId: 'a1',
          source: 'prune_branch',
        },
      },
      createdAt: SAMPLE_RUN.createdAt,
    }

    const legacyDeadEnd: MessageRecord = {
      id: 43,
      runId: SAMPLE_RUN.id,
      channelId: 'ch-dead-ends',
      senderAgentId: 'a2',
      senderLabel: 'a2 (pi)',
      body: 'Regex JSON parser failed on nested quotes',
      metadata: null,
      createdAt: SAMPLE_RUN.createdAt,
    }

    const workerInit = buildWorkerInitialPrompt({
      run: SAMPLE_RUN,
      agent: SAMPLE_AGENT,
      parent: null,
      findings: [],
      deadEnds: [structuredDeadEnd, legacyDeadEnd],
      resumed: false,
    })

    expect(workerInit).toContain(
      '- [#42 · a0 (agy)] Avoid Static slab pool allocator — Root cause: Head-of-line blocking above 64 concurrent requests — Evidence: bench/slab.test.ts p99=84ms — Reopen ONLY if: Dynamic spillover queue is added',
    )
    expect(workerInit).toContain(
      '- [#43 · a2 (pi)] Avoid Regex JSON parser failed on nested quotes — Root cause: Regex JSON parser failed on nested quotes — Evidence: none cited — Reopen ONLY if:',
    )

    const followUp = formatFollowUpTurnPrompt({
      run: SAMPLE_RUN,
      message: 'Try a new memory strategy',
      maxBranch: 2,
      remainingBudget: 4,
      findings: [],
      deadEnds: [structuredDeadEnd],
      isFreshSynthesisLead: false,
    })
    expect(followUp).toContain(
      'Avoid Static slab pool allocator — Root cause: Head-of-line blocking above 64 concurrent requests — Evidence: bench/slab.test.ts p99=84ms — Reopen ONLY if: Dynamic spillover queue is added',
    )

    const synth = buildSynthesizerPrompt({
      run: SAMPLE_RUN,
      parent: SAMPLE_AGENT,
      existingChildren: [],
      findings: [],
      deadEnds: [structuredDeadEnd],
      targetCount: 2,
    })
    expect(synth).toContain('Avoid Static slab pool allocator')
    expect(synth).toContain('Reopen ONLY if: Dynamic spillover queue is added')

    const priorDeadEnds = [
      {
        id: '42',
        messageId: 42,
        hypothesis:
          'Isolate core failure mechanism through minimal reproducible harness [mercury branch 1]',
        angle: 'Empirical fault localization and controlled ablation experiments',
        reopenIf: 'New reproducer appears',
        source: 'prune_branch' as const,
      },
    ]
    const fallback = buildFallbackDiverseChildren({
      run: SAMPLE_RUN,
      parent: SAMPLE_AGENT,
      activeAgentsInRun: 3,
      existingChildren: [],
      priorDeadEnds,
      targetCount: 2,
    })
    expect(
      validateSpawnDiversity({
        run: SAMPLE_RUN,
        parent: SAMPLE_AGENT,
        activeAgentsInRun: 3,
        existingChildren: [],
        priorDeadEnds,
        children: fallback,
      }).ok,
    ).toBe(true)
  })

  it('teaches root lead a0 to verify real child diffs/files via inspect_branch and compose complementary edits via cherry_pick_branch', () => {
    const leadAgent: AgentRecord = {
      ...SAMPLE_AGENT,
      id: LEAD_COORDINATOR_AGENT_ID,
      parentId: null,
      depth: 0,
      hypothesis: LEAD_COORDINATOR_HYPOTHESIS,
      angle: LEAD_COORDINATOR_ANGLE,
    }
    const leadSystem = buildWorkerSystemPrompt({
      run: SAMPLE_RUN,
      agent: leadAgent,
      parent: null,
      sharedDir: '/tmp/repo/.sprawl/runs/run-1/shared',
    })
    expect(leadSystem).toContain('inspect_branch')
    expect(leadSystem).toContain('cherry_pick_branch')

    const deliverablePrompt = formatChildDeliverableForLeadPrompt({
      child: SAMPLE_AGENT,
      proposalId: 'prop-1',
      summary: 'Implemented core fix',
      trackStatuses: [
        {
          agentId: SAMPLE_AGENT.id,
          status: 'completed',
          reported: true,
          hypothesis: SAMPLE_AGENT.hypothesis,
        },
      ],
      activeUnreportedIds: [],
    })
    expect(deliverablePrompt).toContain('inspect_branch')
    expect(deliverablePrompt).toContain('cherry_pick_branch')
  })

  it('guides a0 that falsifier is strictly discretionary and adds grounded falsifier & synthesizer role prompt fragments', () => {
    const leadAgent: AgentRecord = {
      ...SAMPLE_AGENT,
      id: LEAD_COORDINATOR_AGENT_ID,
      parentId: null,
      depth: 0,
      hypothesis: LEAD_COORDINATOR_HYPOTHESIS,
      angle: LEAD_COORDINATOR_ANGLE,
    }
    const leadSys = buildWorkerSystemPrompt({
      run: SAMPLE_RUN,
      agent: leadAgent,
      parent: null,
      sharedDir: '/tmp/repo/.sprawl/runs/run-1/shared',
    })
    expect(leadSys).toContain('strictly discretionary')
    expect(leadSys).toContain('never required or forced')
    expect(leadSys).toContain('max_turns')
    expect(leadSys).toContain('falsifier')
    expect(leadSys).toContain('synthesizer')

    const leadInit = buildWorkerInitialPrompt({
      run: SAMPLE_RUN,
      agent: leadAgent,
      parent: null,
      findings: [],
      deadEnds: [],
      resumed: false,
    })
    expect(leadInit).toContain('strictly discretionary')
    expect(leadInit).toContain('never required on simple tasks')

    const followUp = formatFollowUpTurnPrompt({
      run: SAMPLE_RUN,
      message: 'Quick question: what does flag X do?',
      maxBranch: 3,
      remainingBudget: 5,
      isFreshSynthesisLead: false,
    })
    expect(followUp).toContain('never spawn one for simple Q&A or quick follow-ups')

    const falsifierAgent: AgentRecord = {
      ...SAMPLE_AGENT,
      id: 'a2',
      specialization: 'falsifier',
      turnBudget: 3,
    }
    const falsifierSys = buildWorkerSystemPrompt({
      run: SAMPLE_RUN,
      agent: falsifierAgent,
      parent: leadAgent,
      sharedDir: '/tmp/repo/.sprawl/runs/run-1/shared',
    })
    expect(falsifierSys).toContain('role: `falsifier`')
    expect(falsifierSys).toContain('Disabled for `falsifier` agents')
    expect(falsifierSys).toContain('3 turn(s)')
    expect(falsifierSys).toContain('[Falsification Verdict: FALSIFIED]')

    const falsifierInit = buildWorkerInitialPrompt({
      run: SAMPLE_RUN,
      agent: falsifierAgent,
      parent: leadAgent,
      findings: [],
      deadEnds: [],
      resumed: false,
    })
    expect(falsifierInit).toContain('## Role Contract: Grounded Falsifier')
    expect(falsifierInit).toContain('No Ungrounded Prose Approval')
    expect(falsifierInit).toContain('failing repro test')
    expect(falsifierInit).toContain('primary-source counterevidence')
    expect(falsifierInit).toContain('[Falsification Verdict: FALSIFIED]')
    expect(falsifierInit).toContain('[Falsification Verdict: SURVIVED]')
    expect(falsifierInit).toContain('Turn Budget:** 3 turn(s)')
    expect(falsifierInit).not.toContain('spawn children only if your slice splits cleanly')

    const sharedFalsifierRun: RunRecord = { ...SAMPLE_RUN, workspaceMode: 'shared' }
    const sharedFalsifierSys = buildWorkerSystemPrompt({
      run: sharedFalsifierRun,
      agent: { ...falsifierAgent, workspacePath: '/tmp/repo' },
      parent: leadAgent,
      sharedDir: '/tmp/repo/.sprawl/runs/run-1/shared',
      agentSharedDir: '/tmp/repo/.sprawl/runs/run-1/shared/a2',
    })
    expect(sharedFalsifierSys).toContain('$SPRAWL_AGENT_SHARED_DIR')
    expect(sharedFalsifierSys).not.toContain('isolated workspace')

    const sharedFalsifierInit = buildWorkerInitialPrompt({
      run: sharedFalsifierRun,
      agent: { ...falsifierAgent, workspacePath: '/tmp/repo' },
      parent: leadAgent,
      findings: [],
      deadEnds: [],
      resumed: false,
    })
    expect(sharedFalsifierInit).toContain('$SPRAWL_AGENT_SHARED_DIR')
    expect(sharedFalsifierInit).not.toContain('isolated worktree/sandbox')
    expect(sharedFalsifierInit).not.toContain('isolated workspace')

    const synthesizerAgent: AgentRecord = {
      ...SAMPLE_AGENT,
      id: 'a3',
      specialization: 'synthesizer',
      turnBudget: 4,
    }
    const synthInit = buildWorkerInitialPrompt({
      run: SAMPLE_RUN,
      agent: synthesizerAgent,
      parent: leadAgent,
      findings: [],
      deadEnds: [],
      resumed: false,
    })
    expect(synthInit).toContain('## Role Contract: Synthesizer')
    expect(synthInit).toContain(
      'integrating verified `#findings`, complementary diffs, and artifacts cleanly',
    )
    expect(synthInit).toContain('Turn Budget:** 4 turn(s)')

    const falsifierDeliverable = formatChildDeliverableForLeadPrompt({
      child: falsifierAgent,
      proposalId: 'prop-f1',
      summary: 'Repro test failed at src/auth.ts:88',
      falsificationVerdict: 'FALSIFIED',
      trackStatuses: [],
      activeUnreportedIds: [],
    })
    expect(falsifierDeliverable).toContain('[Falsification Verdict: FALSIFIED]')
    expect(falsifierDeliverable).toContain('Falsifier child branch `a2`')
  })

  it('injects [latest findings_checkpoint + delta] into worker/lead/follow-up/synthesizer prompts and falls back to last-8 when no checkpoint exists', () => {
    const run = SAMPLE_RUN
    const a0: AgentRecord = { ...SAMPLE_AGENT, id: 'a0', parentId: null, depth: 0 }
    const a2: AgentRecord = { ...SAMPLE_AGENT, id: 'a2', parentId: 'a0', depth: 1 }

    const makeFinding = (
      id: number,
      body: string,
      metadata: Readonly<Record<string, unknown>> | null = null,
      senderLabel = 'a1 (pi)',
    ): MessageRecord => ({
      id,
      runId: run.id,
      channelId: 'ch-findings',
      senderAgentId: senderLabel.startsWith('a0') ? 'a0' : 'a1',
      senderLabel,
      body,
      metadata,
      createdAt: '2027-01-01T00:00:00.000Z',
    })

    // 1. Without a checkpoint, falls back to last-8 rows (dropping #1..#5 of 13 entries)
    const thirteenFindings = Array.from({ length: 13 }, (_, idx) =>
      makeFinding(idx + 1, `Finding entry ${String(idx + 1)}`),
    )
    const fallbackWorkerPrompt = buildWorkerInitialPrompt({
      run,
      agent: a2,
      parent: a0,
      findings: thirteenFindings,
      deadEnds: [],
      resumed: false,
    })
    expect(fallbackWorkerPrompt).toContain('## Recent `#findings`')
    expect(fallbackWorkerPrompt).not.toContain('Finding entry 1\n')
    expect(fallbackWorkerPrompt).toContain('Finding entry 6')
    expect(fallbackWorkerPrompt).toContain('Finding entry 13')
    // Non-lead workers never receive the lead compaction hint
    expect(fallbackWorkerPrompt).not.toContain('findings_checkpoint')

    // Lead a0 receives subtle compaction hint when > 12 uncompacted entries exist
    const leadResumedPrompt = buildWorkerInitialPrompt({
      run,
      agent: a0,
      parent: null,
      findings: thirteenFindings,
      deadEnds: [],
      resumed: true,
    })
    expect(leadResumedPrompt).toContain('Compaction hint:')
    expect(leadResumedPrompt).toContain('supersedesUpToMessageId: 13')

    // 2. Once a0 posts a findings_checkpoint covering up to #13 plus 10 subsequent delta findings,
    // newly spawned workers receive the checkpoint AND all 10 delta findings (not truncated to 8!)
    const withCheckpoint: MessageRecord[] = [
      ...thirteenFindings,
      makeFinding(
        14,
        'FOUNDATIONAL BREAKTHROUGH FROM #1: lock inversion in queue dispatch.',
        { kind: 'findings_checkpoint', supersedesUpToMessageId: 13, nonWake: true },
        'a0 (agy)',
      ),
      ...Array.from({ length: 10 }, (_, idx) =>
        makeFinding(15 + idx, `Delta finding ${String(15 + idx)}`),
      ),
    ]

    const checkpointWorkerPrompt = buildWorkerInitialPrompt({
      run,
      agent: a2,
      parent: a0,
      findings: withCheckpoint,
      deadEnds: [],
      resumed: false,
    })
    expect(checkpointWorkerPrompt).toContain('## `#findings` Checkpoint (through #13)')
    expect(checkpointWorkerPrompt).toContain('FOUNDATIONAL BREAKTHROUGH FROM #1')
    expect(checkpointWorkerPrompt).toContain('## New `#findings` Since Checkpoint')
    expect(checkpointWorkerPrompt).toContain('Delta finding 15')
    expect(checkpointWorkerPrompt).toContain('Delta finding 24')
    expect(checkpointWorkerPrompt).not.toContain('Finding entry 1\n')
    expect(checkpointWorkerPrompt).not.toContain('Finding entry 13')

    // Follow-up prompt and synthesizer prompt also honor [checkpoint + delta]
    const followUpPrompt = formatFollowUpTurnPrompt({
      run,
      message: 'Refine fix',
      maxBranch: 3,
      remainingBudget: 5,
      findings: withCheckpoint,
      deadEnds: [],
      isFreshSynthesisLead: false,
    })
    expect(followUpPrompt).toContain('FOUNDATIONAL BREAKTHROUGH FROM #1')
    expect(followUpPrompt).toContain('Delta finding 15')
    // Only 10 uncompacted delta entries (< 12), so no compaction hint nag
    expect(followUpPrompt).not.toContain('Compaction hint:')

    const synthPrompt = buildSynthesizerPrompt({
      run,
      parent: a0,
      existingChildren: [],
      findings: withCheckpoint,
      deadEnds: [],
    })
    expect(synthPrompt).toContain('FOUNDATIONAL BREAKTHROUGH FROM #1')
    expect(synthPrompt).toContain('Delta finding 15')
    expect(synthPrompt).toContain('Delta finding 24')
  })

  it('documents remember_fact/forget_fact for a0 and injects bounded Project Memory into a0 and worker initial prompts only when active entries exist', () => {
    const a0: AgentRecord = {
      ...SAMPLE_AGENT,
      id: LEAD_COORDINATOR_AGENT_ID,
      parentId: null,
      depth: 0,
      hypothesis: LEAD_COORDINATOR_HYPOTHESIS,
      angle: LEAD_COORDINATOR_ANGLE,
    }
    const a1: AgentRecord = {
      ...SAMPLE_AGENT,
      id: 'a1',
      parentId: a0.id,
      depth: 1,
    }

    const a0System = buildWorkerSystemPrompt({
      run: SAMPLE_RUN,
      agent: a0,
      parent: null,
      sharedDir: '/tmp/repo/.sprawl/runs/run-1/shared',
    })
    expect(a0System).toContain('remember_fact')
    expect(a0System).toContain('forget_fact')
    expect(a0System).toContain('.sprawl/memory.md')

    // No Project Memory section when null or empty
    const leadWithoutMemory = buildWorkerInitialPrompt({
      run: SAMPLE_RUN,
      agent: a0,
      parent: null,
      findings: [],
      deadEnds: [],
      projectMemory: { activeInvariants: [], activeDeadEnds: [] },
      resumed: false,
    })
    expect(leadWithoutMemory).not.toContain('## Project Memory')

    const activeMemory = {
      activeInvariants: [
        {
          kind: 'invariant' as const,
          id: 'inv-11111111',
          summary: 'All SQLite connections must use node:sqlite with WAL enabled',
          evidence: 'src/store/database.ts',
          paths: ['src/store/database.ts'],
          runId: 'run-prev',
          createdAt: '2027-01-01T00:00:00.000Z',
          updatedAt: '2027-01-01T00:00:00.000Z',
        },
      ],
      activeDeadEnds: [
        {
          kind: 'dead_end' as const,
          id: 'de-22222222',
          hypothesis: 'Cache primitive strings inside WeakMap',
          rootCause: 'WeakMap requires object keys',
          reopenIf: 'Keys change to wrapper objects',
          paths: ['src/cache.ts'],
          status: 'active' as const,
          runId: 'run-prev',
          createdAt: '2027-01-01T00:00:00.000Z',
          updatedAt: '2027-01-01T00:00:00.000Z',
        },
      ],
    }

    const leadWithMemory = buildWorkerInitialPrompt({
      run: SAMPLE_RUN,
      agent: a0,
      parent: null,
      findings: [],
      deadEnds: [],
      projectMemory: activeMemory,
      resumed: false,
    })
    expect(leadWithMemory).toContain('## Project Memory (`.sprawl/memory.md`)')
    expect(leadWithMemory).toContain('All SQLite connections must use node:sqlite with WAL enabled')
    expect(leadWithMemory).toContain('Cache primitive strings inside WeakMap')
    expect(leadWithMemory).toContain('WeakMap requires object keys')

    const workerWithMemory = buildWorkerInitialPrompt({
      run: SAMPLE_RUN,
      agent: a1,
      parent: a0,
      findings: [],
      deadEnds: [],
      projectMemory: activeMemory,
      resumed: false,
    })
    expect(workerWithMemory).toContain('## Project Memory (`.sprawl/memory.md`)')
    expect(workerWithMemory).toContain(
      'All SQLite connections must use node:sqlite with WAL enabled',
    )
    expect(workerWithMemory).toContain('Cache primitive strings inside WeakMap')
  })

  it('teaches Lead optional Elite Archive usage and injects Seeded Elites into child initial prompts only when present', () => {
    const a0: AgentRecord = {
      ...SAMPLE_AGENT,
      id: LEAD_COORDINATOR_AGENT_ID,
      parentId: null,
      depth: 0,
      hypothesis: LEAD_COORDINATOR_HYPOTHESIS,
      angle: LEAD_COORDINATOR_ANGLE,
    }
    const a3: AgentRecord = {
      ...SAMPLE_AGENT,
      id: 'a3',
      parentId: a0.id,
      depth: 1,
      specialization: 'synthesizer',
      hypothesis: 'Cross over lock-free ring and SIMD drain',
      angle: 'Hybrid synthesis',
    }

    const a0System = buildWorkerSystemPrompt({
      run: SAMPLE_RUN,
      agent: a0,
      parent: null,
      sharedDir: '/tmp/repo/.sprawl/runs/run-1/shared',
    })
    expect(a0System).toContain('record_elite')
    expect(a0System).toContain('list_elites')
    expect(a0System).toContain('seed_elite_ids')
    expect(a0System).toContain('Strictly optional')

    const childSystem = buildWorkerSystemPrompt({
      run: SAMPLE_RUN,
      agent: a3,
      parent: a0,
      sharedDir: '/tmp/repo/.sprawl/runs/run-1/shared',
    })
    expect(childSystem).toContain('list_elites')
    expect(childSystem).toContain('seed_elite_ids')

    const withoutSeeds = buildWorkerInitialPrompt({
      run: SAMPLE_RUN,
      agent: a3,
      parent: a0,
      findings: [],
      deadEnds: [],
      resumed: false,
    })
    expect(withoutSeeds).not.toContain('## Seeded Elites')

    const withSeeds = buildWorkerInitialPrompt({
      run: SAMPLE_RUN,
      agent: a3,
      parent: a0,
      findings: [],
      deadEnds: [],
      seededElites: [
        {
          id: 'elite-11111111',
          runId: SAMPLE_RUN.id,
          agentId: 'a1',
          niche: 'lock-free-ring',
          harness: 'claude',
          profileName: 'claude-opus',
          summary: 'Cache-padded SPSC ring cursor layout',
          evidence: '420k ops/s; vitest 18/18 pass',
          score: 420_000,
          snapshotRef: 'refs/sprawl/run-1/a1',
          parentEliteIds: [],
          createdAt: '2027-01-01T10:00:00.000Z',
          updatedAt: '2027-01-01T10:00:00.000Z',
        },
        {
          id: 'elite-22222222',
          runId: SAMPLE_RUN.id,
          agentId: 'a2',
          niche: 'simd-vectorized',
          harness: 'codex',
          profileName: 'codex-high',
          summary: 'Unrolled SIMD lane batch drain',
          evidence: '390k ops/s; zero allocs',
          score: 390_000,
          snapshotRef: 'refs/sprawl/run-1/a2',
          parentEliteIds: ['elite-00000000'],
          createdAt: '2027-01-01T10:01:00.000Z',
          updatedAt: '2027-01-01T10:01:00.000Z',
        },
      ],
      resumed: false,
    })

    expect(withSeeds).toContain('## Seeded Elites (Crossover & Mutation Context)')
    expect(withSeeds).toContain('`elite-11111111`')
    expect(withSeeds).toContain('niche `lock-free-ring`')
    expect(withSeeds).toContain('Branch `a1`')
    expect(withSeeds).toContain('Cache-padded SPSC ring cursor layout')
    expect(withSeeds).toContain('`elite-22222222`')
    expect(withSeeds).toContain('niche `simd-vectorized`')
    expect(withSeeds).toContain('Branch `a2`')
    expect(withSeeds).toContain('lineage: `elite-00000000`')
    expect(withSeeds).toContain('inspect_branch')
    expect(withSeeds).toContain('cherry_pick_branch')
  })

  it('instructs Lead a0 to co-frame out loud at launch and post non-blocking between-cohort check-ins with zero mandatory approval gate (ADR 0001)', () => {
    const leadAgent: AgentRecord = {
      ...SAMPLE_AGENT,
      id: LEAD_COORDINATOR_AGENT_ID,
      parentId: null,
      depth: 0,
    }
    const systemPrompt = buildWorkerSystemPrompt({
      run: SAMPLE_RUN,
      agent: leadAgent,
      parent: null,
      sharedDir: '/tmp/shared',
    })
    const initialPrompt = buildWorkerInitialPrompt({
      run: SAMPLE_RUN,
      agent: leadAgent,
      parent: null,
      findings: [],
      deadEnds: [],
      resumed: false,
    })

    for (const promptText of [systemPrompt, initialPrompt]) {
      expect(promptText).toContain('Co-frame out loud')
      expect(promptText).toContain('3–4 line plain-English summary')
      expect(promptText).toContain('zero mandatory plan-approval gate')
      expect(promptText).toContain('ask_user')
      expect(promptText).toContain('2-sentence')
      expect(promptText).toContain('Cohort 1 to Cohort 2')
      expect(promptText).toContain('/dead-end')
      expect(promptText).toContain('/finding')
    }
    expect(systemPrompt).toContain('propose_solution({ summary, artifacts?, source_agent_id? })')
  })

  it('reframes Lead a0 as thin Coordinator/Integrator, pushes multi-phase cohorts, and adapts edit delegation by workspaceMode (ENG-60)', () => {
    const leadAgent: AgentRecord = {
      ...SAMPLE_AGENT,
      id: LEAD_COORDINATOR_AGENT_ID,
      parentId: null,
      depth: 0,
      hypothesis: LEAD_COORDINATOR_HYPOTHESIS,
      angle: LEAD_COORDINATOR_ANGLE,
    }

    // Worktree & Sandbox modes: Coordinator/Integrator reframing + never forbid child edits
    for (const workspaceMode of ['worktree', 'sandbox'] as const) {
      const modeRun: RunRecord = {
        ...SAMPLE_RUN,
        mode: workspaceMode === 'sandbox' ? 'non-repo' : 'repo',
        workspaceMode,
      }
      const sys = buildWorkerSystemPrompt({
        run: modeRun,
        agent: leadAgent,
        parent: null,
        sharedDir: '/tmp/shared',
      })
      const init = buildWorkerInitialPrompt({
        run: modeRun,
        agent: leadAgent,
        parent: null,
        findings: [],
        deadEnds: [],
        resumed: false,
      })

      for (const text of [sys, init]) {
        expect(text).toContain('Coordinator, Verifier & Integrator')
        expect(text).toContain('NOT Solo Implementer')
        expect(text).toContain('competing prototypes')
        expect(text).toContain('benchmarks')
        expect(text).toContain('test suites')
        expect(text).toContain('propose_solution({ summary, source_agent_id })')
        expect(text.toLowerCase()).toContain('never')
        expect(text).toContain('forbid children from editing files')
        expect(text).toContain('Cohort 2')
      }
    }

    // Shared mode: partition non-overlapping file ownership instead of monopolizing edits in a0
    const sharedRun: RunRecord = { ...SAMPLE_RUN, workspaceMode: 'shared' }
    const sharedSys = buildWorkerSystemPrompt({
      run: sharedRun,
      agent: leadAgent,
      parent: null,
      sharedDir: '/tmp/shared',
    })
    const sharedInit = buildWorkerInitialPrompt({
      run: sharedRun,
      agent: leadAgent,
      parent: null,
      findings: [],
      deadEnds: [],
      resumed: false,
    })
    for (const text of [sharedSys, sharedInit]) {
      expect(text).toContain('non-overlapping file')
      expect(text).toContain('instead of monopolizing all edits')
      expect(text).not.toContain('forbid children from editing files')
    }

    // formatChildDeliverableForLeadPrompt: Next Cohort vs Verify & Deliver when budget >= 2
    const withBudget = formatChildDeliverableForLeadPrompt({
      child: SAMPLE_AGENT,
      proposalId: 'prop-c1',
      summary: 'Completed root-cause diagnosis memo',
      trackStatuses: [
        { agentId: 'a1', status: 'completed', reported: true, hypothesis: 'Diagnose' },
      ],
      activeUnreportedIds: [],
      remainingAgentBudget: 8,
      maxDepth: 3,
    })
    expect(withBudget).toContain('8 agent budget remaining')
    expect(withBudget).toContain('Next Cohort (Build / Compete / Falsify / Synthesize)')
    expect(withBudget).toContain('Cohort 2 parallel builders/prototypes')
    expect(withBudget).toContain('Verify & Deliver')
    expect(withBudget).toContain('propose_solution({ summary, source_agent_id })')

    // formatChildDeliverableForLeadPrompt: skips Cohort 2 push when remainingAgentBudget < 2
    const lowBudget = formatChildDeliverableForLeadPrompt({
      child: SAMPLE_AGENT,
      proposalId: 'prop-c2',
      summary: 'Completed final diff',
      trackStatuses: [{ agentId: 'a1', status: 'completed', reported: true, hypothesis: 'Build' }],
      activeUnreportedIds: [],
      remainingAgentBudget: 1,
      maxDepth: 3,
    })
    expect(lowBudget).not.toContain('Next Cohort (Build / Compete / Falsify / Synthesize)')
    expect(lowBudget).toContain('propose_solution({ summary, source_agent_id })')
  })

  it('gives explorer and synthesizer children builder-first end-to-end execution and depth-2 recursion prompts in worktree/sandbox while keeping falsifier focused (ENG-60)', () => {
    const leadAgent: AgentRecord = {
      ...SAMPLE_AGENT,
      id: LEAD_COORDINATOR_AGENT_ID,
      parentId: null,
      depth: 0,
    }

    for (const workspaceMode of ['worktree', 'sandbox'] as const) {
      const modeRun: RunRecord = {
        ...SAMPLE_RUN,
        mode: workspaceMode === 'sandbox' ? 'non-repo' : 'repo',
        workspaceMode,
        maxDepth: 3,
      }
      for (const specialization of [null, 'synthesizer'] as const) {
        const child: AgentRecord = {
          ...SAMPLE_AGENT,
          id: specialization === 'synthesizer' ? 'a2' : 'a1',
          depth: 1,
          specialization,
        }
        const sys = buildWorkerSystemPrompt({
          run: modeRun,
          agent: child,
          parent: leadAgent,
          sharedDir: '/tmp/shared',
        })
        const init = buildWorkerInitialPrompt({
          run: modeRun,
          agent: child,
          parent: leadAgent,
          findings: [],
          deadEnds: [],
          resumed: false,
        })

        for (const text of [sys, init]) {
          expect(text).toContain(
            'concrete, tested code diffs, runnable benchmarks, or final artifacts',
          )
          expect(text).toContain('not just prose summaries on `#findings`')
          expect(text).toContain('propose_solution({ summary, source_agent_id })')
          expect(text).toContain('Depth-2+ Recursion')
          expect(text).toContain('spawn_children')
        }
      }
    }

    // Depth-exhausted child (depth === maxDepth) does not get depth-2+ recursion guidance
    const leafChild: AgentRecord = {
      ...SAMPLE_AGENT,
      id: 'a1.1',
      parentId: 'a1',
      depth: 2,
    }
    const leafRun: RunRecord = { ...SAMPLE_RUN, maxDepth: 2 }
    const leafSys = buildWorkerSystemPrompt({
      run: leafRun,
      agent: leafChild,
      parent: SAMPLE_AGENT,
      sharedDir: '/tmp/shared',
    })
    const leafInit = buildWorkerInitialPrompt({
      run: leafRun,
      agent: leafChild,
      parent: SAMPLE_AGENT,
      findings: [],
      deadEnds: [],
      resumed: false,
    })
    expect(leafSys).not.toContain('Depth-3+ Recursion')
    expect(leafInit).not.toContain('Depth-3+ Recursion')
    expect(leafInit).not.toContain('call `spawn_children` if your slice splits cleanly')

    // Falsifier remains strictly adversarial repro/verdict without builder-first or recursion
    const falsifier: AgentRecord = {
      ...SAMPLE_AGENT,
      id: 'a3',
      depth: 1,
      specialization: 'falsifier',
    }
    const falsifierSys = buildWorkerSystemPrompt({
      run: SAMPLE_RUN,
      agent: falsifier,
      parent: leadAgent,
      sharedDir: '/tmp/shared',
    })
    const falsifierInit = buildWorkerInitialPrompt({
      run: SAMPLE_RUN,
      agent: falsifier,
      parent: leadAgent,
      findings: [],
      deadEnds: [],
      resumed: false,
    })
    expect(falsifierSys).not.toContain('Builder-First End-to-End Execution')
    expect(falsifierSys).not.toContain('Depth-2+ Recursion')
    expect(falsifierSys).toContain('INCONCLUSIVE')
    expect(falsifierInit).not.toContain('Builder-First Execution')
    expect(falsifierInit).not.toContain('Depth-2+ Recursion')

    // Advisory solo-grind nudge formatting & unread digest injection
    const nudge = formatLeadSoloGrindNudge({
      maxConcurrent: 6,
      remainingAgentBudget: 12,
      maxDepth: 3,
      consecutiveSoloTurns: 2,
    })
    expect(nudge).toContain('Delegation Check: 0/6 worker slots are active')
    expect(nudge).toContain('12 agent budget left')
    expect(nudge).toContain('depth 3')
    expect(nudge).toContain('spawn_children')
    expect(nudge).toContain('propose_solution({ summary, source_agent_id })')
    expect(nudge).toContain('Advisory only')

    const digestWithNudge = formatUnreadMessagesDigest({
      agent: leadAgent,
      messages: [],
      channelsById: new Map(),
      directPrompts: ['Continue working on the parser'],
      delegationNudge: nudge,
    })
    expect(digestWithNudge).toContain('## Advisory Delegation Check')
    expect(digestWithNudge).toContain('Delegation Check: 0/6 worker slots are active')

    // Shared cohort-settled guidance helper covers both Cohort 2 and low-budget modes
    const cohort2Guidance = formatLeadCohortSettledGuidance({
      header: 'All child tracks settled (6 agent budget remaining).',
      canSpawnNextCohort: true,
    })
    expect(cohort2Guidance).toContain('Next Cohort (Build / Compete / Falsify / Synthesize)')
    expect(cohort2Guidance).toContain('Verify & Deliver')

    const lowBudgetGuidance = formatLeadCohortSettledGuidance({
      header: 'All child tracks settled (1 agent budget remaining).',
      canSpawnNextCohort: false,
    })
    expect(lowBudgetGuidance).not.toContain('Next Cohort (Build / Compete / Falsify / Synthesize)')
    expect(lowBudgetGuidance).toContain('propose_solution({ summary, source_agent_id })')
  })

  it('gates resumed Lead initial prompt on canSpawnChildren (ENG-60)', () => {
    const leadAgent: AgentRecord = {
      ...SAMPLE_AGENT,
      id: LEAD_COORDINATOR_AGENT_ID,
      parentId: null,
      depth: 0,
      hypothesis: LEAD_COORDINATOR_HYPOTHESIS,
      angle: LEAD_COORDINATOR_ANGLE,
    }

    // Resumed with canSpawnChildren === true -> mentions parallel cohorts & source_agent_id
    const resumedCanSpawn = buildWorkerInitialPrompt({
      run: { ...SAMPLE_RUN, maxDepth: 2, maxAgents: 6 },
      agent: leadAgent,
      parent: null,
      findings: [],
      deadEnds: [],
      resumed: true,
    })
    expect(resumedCanSpawn).toContain('spawn parallel builder/synthesizer/falsifier cohorts')
    expect(resumedCanSpawn).toContain('source_agent_id?')

    // Resumed with maxDepth === 0 -> direct solo resume prompt, no cohort spawning instructions
    const resumedZeroDepth = buildWorkerInitialPrompt({
      run: { ...SAMPLE_RUN, maxDepth: 0, maxAgents: 6 },
      agent: leadAgent,
      parent: null,
      findings: [],
      deadEnds: [],
      resumed: true,
    })
    expect(resumedZeroDepth).toContain('This run was resumed.')
    expect(resumedZeroDepth).toContain('solve and verify all claims directly')
    expect(resumedZeroDepth).not.toContain('spawn parallel')
    expect(resumedZeroDepth).not.toContain('prune failing branches')
    expect(resumedZeroDepth).not.toContain('source_agent_id')

    // Resumed with maxAgents === 1 -> direct solo resume prompt, no cohort spawning instructions
    const resumedSoloBudget = buildWorkerInitialPrompt({
      run: { ...SAMPLE_RUN, maxDepth: 2, maxAgents: 1 },
      agent: leadAgent,
      parent: null,
      findings: [],
      deadEnds: [],
      resumed: true,
    })
    expect(resumedSoloBudget).toContain('solve and verify all claims directly')
    expect(resumedSoloBudget).not.toContain('spawn parallel')
    expect(resumedSoloBudget).not.toContain('source_agent_id')
  })
})
