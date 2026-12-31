import { describe, expect, it } from 'vitest'
import { validateSpawnDiversity } from '@/mcp/diversity'
import {
  buildFallbackDiverseChildren,
  buildRootCohortSpecs,
  buildSynthesizerPrompt,
  buildWorkerInitialPrompt,
  buildWorkerSystemPrompt,
  detectRootHypothesisDomain,
  formatChildDeliverableForLeadPrompt,
  formatCriticRejectedNotice,
  formatFollowUpTurnPrompt,
  formatLeadFramingNudgePrompt,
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
    expect(sys).toContain('"scoped"` (`#root` / `#cohort-*`)')
    expect(sys).toContain('division of work')
    expect(sys).toContain('Reserve for verified breakthroughs')
    expect(sys).toContain('Reserve for disproved approaches')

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
    expect(synthPrompt).toContain('Generate 3 (between 1 and 3) genuinely distinct')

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

  it('generates domain-appropriate non-code research root hypotheses for open-ended research prompts while passing Diversity Contract', () => {
    const researchPrompt =
      'Research global semiconductor supply-chain policy shifts and forecast 2027 competitive market scenarios'

    expect(detectRootHypothesisDomain(researchPrompt, { mode: 'non-repo', verifyCmd: null })).toBe(
      'research',
    )
    // Even inside a git repo without --verify, an open-ended research/forecast prompt uses research lenses
    expect(detectRootHypothesisDomain(researchPrompt, { mode: 'repo', verifyCmd: null })).toBe(
      'research',
    )
    // Explicit --verify command always selects engineering lenses
    expect(
      detectRootHypothesisDomain(researchPrompt, { mode: 'repo', verifyCmd: 'bun run bench' }),
    ).toBe('engineering')
    // Engineering prompt in repo mode selects engineering lenses
    expect(
      detectRootHypothesisDomain('Refactor the SQLite query planner to reduce p99 latency', {
        mode: 'repo',
        verifyCmd: null,
      }),
    ).toBe('engineering')

    const pool = [
      { name: 'agy-high', harness: 'agy' as const },
      { name: 'pi-default', harness: 'pi' as const },
    ]
    const researchSpecs = buildRootCohortSpecs(researchPrompt, 6, pool, undefined, {
      mode: 'non-repo',
      verifyCmd: null,
    })

    expect(researchSpecs).toHaveLength(6)
    expect(new Set(researchSpecs.map((s) => s.hypothesis)).size).toBe(6)
    expect(new Set(researchSpecs.map((s) => s.angle)).size).toBe(6)

    // Ensure no mismatched software-refactoring boilerplate leaks into research root hypotheses
    const combinedText = researchSpecs.map((s) => `${s.hypothesis} ${s.angle}`).join(' ')
    expect(combinedText.toLowerCase()).not.toContain('refactoring')
    expect(combinedText.toLowerCase()).not.toContain('minimal diff')
    expect(combinedText.toLowerCase()).not.toContain('debugging')
    expect(combinedText.toLowerCase()).toContain('empirical')
    expect(combinedText.toLowerCase()).toContain('systems dynamics')
    expect(combinedText.toLowerCase()).toContain('contrarian')

    // All generated depth-0 research hypotheses satisfy the Diversity Contract against each other
    const diversityCheck = validateSpawnDiversity({
      run: { branchFactor: 6, maxDepth: 3, maxAgents: 20 },
      parent: {
        id: 'root',
        depth: -1,
        hypothesis: 'Root research problem statement',
        angle: 'Top-level framing',
      },
      totalAgentsInRun: 0,
      children: researchSpecs.map((s) => ({ hypothesis: s.hypothesis, angle: s.angle })),
    })
    expect(diversityCheck.ok).toBe(true)

    // Fallback subproblem children for research runs also avoid software-engineering/systems jargon
    const researchRun: RunRecord = {
      ...SAMPLE_RUN,
      prompt: researchPrompt,
      mode: 'non-repo',
      branchFactor: 6,
      verifyCmd: null,
      verifyMode: null,
      verifyDirection: null,
      targetScore: null,
    }
    const researchFallback = buildFallbackDiverseChildren({
      run: researchRun,
      parent: {
        ...SAMPLE_AGENT,
        hypothesis: researchSpecs[0]!.hypothesis,
        angle: researchSpecs[0]!.angle,
      },
      totalAgentsInRun: 6,
      existingChildren: [],
    })
    expect(researchFallback).toHaveLength(6)
    expect(
      validateSpawnDiversity({
        run: researchRun,
        parent: {
          ...SAMPLE_AGENT,
          hypothesis: researchSpecs[0]!.hypothesis,
          angle: researchSpecs[0]!.angle,
        },
        totalAgentsInRun: 6,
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

  it('builds Frame & Fan-Out prompts for a0, nudge reminders, and budget-clamped fallback children', () => {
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
    expect(sysPrompt).toContain('Frame & Fan-Out Root Coordinator')
    expect(sysPrompt).toContain('1 to 3')
    expect(sysPrompt).toContain('prune_branch')
    expect(sysPrompt).toContain('yields to `sleeping` once your turn completes')
    expect(sysPrompt).not.toContain('transitions you immediately to `sleeping`')
    // Objective verifier runs (verifyCmd !== null) must not claim open-ended Final Synthesis Ownership
    expect(sysPrompt).not.toContain('Final Synthesis Ownership')
    expect(sysPrompt).not.toContain('Synthesis Readiness')

    const initPrompt = buildWorkerInitialPrompt({
      run: SAMPLE_RUN,
      agent: leadAgent,
      parent: null,
      findings: [],
      deadEnds: [],
      resumed: false,
    })
    expect(initPrompt).toContain('Frame & Fan-Out')
    expect(initPrompt).toContain('1 to 3')

    const childSysPrompt = buildWorkerSystemPrompt({
      run: SAMPLE_RUN,
      agent: { ...SAMPLE_AGENT, id: 'a1', parentId: 'a0', depth: 1 },
      parent: leadAgent,
      sharedDir: '/tmp/shared',
    })
    expect(childSysPrompt).toContain('spawned by root framing coordinator `a0`')
    expect(childSysPrompt).toContain('between 1 and 3 children')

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
      totalAgentsInRun: 3,
      existingChildren: [],
    })
    expect(clampedFallback).toHaveLength(2)

    // Open-ended leadFraming prompts: children deliver findings to #findings; a0 owns final synthesis
    const openEndedLeadRun: RunRecord = {
      ...SAMPLE_RUN,
      verifyCmd: null,
      verifyMode: null,
      verifyDirection: null,
      targetScore: null,
      config: { leadFraming: true },
    }
    const openEndedLeadSys = buildWorkerSystemPrompt({
      run: openEndedLeadRun,
      agent: leadAgent,
      parent: null,
      sharedDir: '/tmp/shared',
    })
    expect(openEndedLeadSys).toContain('Final Synthesis Ownership')
    expect(openEndedLeadSys).toContain('Synthesis Readiness')
    expect(openEndedLeadSys).toContain('complete_branch')

    const specialistChild: AgentRecord = {
      ...SAMPLE_AGENT,
      id: 'a1',
      parentId: 'a0',
      depth: 1,
    }
    const specialistSys = buildWorkerSystemPrompt({
      run: openEndedLeadRun,
      agent: specialistChild,
      parent: leadAgent,
      sharedDir: '/tmp/shared',
    })
    expect(specialistSys).toContain("Reserved for root lead `a0`'s final synthesis")
    expect(specialistSys).toContain('routed to `#findings` as a branch deliverable')
    expect(specialistSys).toContain('complete_branch')

    const specialistInit = buildWorkerInitialPrompt({
      run: openEndedLeadRun,
      agent: specialistChild,
      parent: leadAgent,
      findings: [],
      deadEnds: [],
      resumed: false,
    })
    expect(specialistInit).toContain('complete_branch')
    expect(specialistInit).toContain('Root lead `a0` owns final synthesis')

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

  it('instructs a0 to post direct Q&A answers to #root and submit via propose_solution, and formats proposal/Critic channel notices', () => {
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
    expect(proposalNotice).toContain('Adversarial Critic review')
    expect(proposalNotice).toContain('Explained root cause of prior run failure.')
    expect(proposalNotice).toContain('Artifacts: notes.md')

    const rejectedNotice = formatCriticRejectedNotice(
      {
        id: 'prop-123',
        runId: SAMPLE_RUN.id,
        agentId: 'a0',
        summary: 'Draft',
        artifacts: [],
        verifierExitCode: null,
        verifierScore: null,
        verifierOutput: null,
        criticAgentId: 'critic-1',
        criticVerdict: 'rejected',
        criticFeedback: 'Missing concrete evidence',
        humanDecision: null,
        createdAt: SAMPLE_RUN.createdAt,
        updatedAt: SAMPLE_RUN.updatedAt,
      },
      {
        outcome: 'rejected',
        verdict: 'rejected',
        proposal: {
          id: 'prop-123',
          runId: SAMPLE_RUN.id,
          agentId: 'a0',
          summary: 'Draft',
          artifacts: [],
          verifierExitCode: null,
          verifierScore: null,
          verifierOutput: null,
          criticAgentId: 'critic-1',
          criticVerdict: 'rejected',
          criticFeedback: 'Missing concrete evidence',
          humanDecision: null,
          createdAt: SAMPLE_RUN.createdAt,
          updatedAt: SAMPLE_RUN.updatedAt,
        },
        criticAgent: { ...SAMPLE_AGENT, id: 'critic-1', role: 'critic' },
        selectedProfile: { name: 'pi-default', harness: 'pi' },
        diversified: true,
        selectionReason: 'different_harness',
        parsedVerdict: {
          verdict: 'rejected',
          critique: 'Explanation omitted the watchdog stall event.',
          issues: ['Issue 1', 'Issue 2', 'Issue 3', 'Issue 4'],
          strengths: [],
          confidence: 0.85,
        },
        feedback: 'Explanation omitted the watchdog stall event.',
        rawResponse: '{}',
        advanceToHumanGate: false,
        wakeProposer: true,
        proposerFeedback: 'fix it',
        error: null,
        durationMs: 120,
      },
    )
    expect(rejectedNotice).toContain('pi-default/pi')
    expect(rejectedNotice).toContain('prop-123')
    expect(rejectedNotice).toContain('Explanation omitted the watchdog stall event.')
    expect(rejectedNotice).toContain('- Issue 1')
    expect(rejectedNotice).toContain('- Issue 3')
    expect(rejectedNotice).toContain('+1 more sent to `a0`')
  })
})
