import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  formatPromotionTarget,
  HeadlessOrchestratorBridge,
  mapCliFormatToHeadlessFormat,
} from '@/cli/headless-bridge'
import type {
  OrchestratorEvent,
  OrchestratorEventListener,
  OrchestratorRunResult,
} from '@/orchestrator/index'
import type { AgentRecord, MessageRecord, ProposalRecord, RunRecord } from '@/store/index'

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 'run-1',
    prompt: 'Optimize cache',
    mode: 'repo',
    workspaceMode: 'worktree',
    rootPath: '/tmp/repo',
    baseCommit: 'abc123',
    status: 'running',
    branchFactor: 3,
    maxDepth: 2,
    maxAgents: 12,
    maxConcurrent: 4,
    verifyCmd: null,
    verifyMode: null,
    verifyDirection: null,
    targetScore: null,
    winnerProposalId: null,
    config: {},
    createdAt: '2026-12-30T10:00:00.000Z',
    updatedAt: '2026-12-30T10:00:00.000Z',
    ...overrides,
  }
}

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'a0',
    runId: 'run-1',
    parentId: null,
    depth: 0,
    role: 'worker',
    specialization: null,
    turnBudget: null,
    hypothesis: 'Root lead coordinator',
    angle: 'coordination & verification',
    profileName: 'agy-high',
    harness: 'agy',
    model: 'gemini',
    status: 'running',
    cliSessionId: null,
    workspacePath: '/tmp/repo/.sprawl/runs/run-1/worktrees/a0',
    scopedChannelId: 'ch-root',
    turnCount: 1,
    tokensIn: 100,
    tokensOut: 50,
    costUsd: 0.01,
    lastActivityAt: '2026-12-30T10:00:01.000Z',
    createdAt: '2026-12-30T10:00:00.000Z',
    updatedAt: '2026-12-30T10:00:01.000Z',
    ...overrides,
  }
}

function makeProposal(overrides: Partial<ProposalRecord> = {}): ProposalRecord {
  return {
    id: 'prop-1',
    runId: 'run-1',
    agentId: 'a0',
    sourceAgentId: null,
    summary: 'Ring buffer verified with 40% lower cache misses',
    artifacts: [],
    verifierExitCode: null,
    verifierScore: null,
    verifierOutput: null,
    criticAgentId: null,
    criticVerdict: null,
    criticFeedback: null,
    humanDecision: 'accepted',
    createdAt: '2026-12-30T10:00:02.000Z',
    updatedAt: '2026-12-30T10:00:02.000Z',
    ...overrides,
  }
}

function makeMessage(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    id: 1,
    runId: 'run-1',
    channelId: 'ch-findings',
    senderAgentId: 'a1',
    senderLabel: 'a1',
    body: 'Cache miss dropped 40%',
    metadata: null,
    createdAt: '2026-12-30T10:00:01.500Z',
    ...overrides,
  }
}

describe('HeadlessOrchestratorBridge', () => {
  it('streams mapped NDJSON events and emits run_completed with exit code 0', () => {
    const chunks: string[] = []
    const bridge = new HeadlessOrchestratorBridge({
      format: mapCliFormatToHeadlessFormat('json'),
      stdout: {
        write(chunk: string) {
          chunks.push(chunk)
          return true
        },
      },
    })

    const listeners = new Set<OrchestratorEventListener>()
    const fakeOrchestrator = {
      onEvent(listener: OrchestratorEventListener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      cancel: vi.fn(async () => {}),
      getRunId: () => 'run-1',
    }
    const emit = (event: OrchestratorEvent) => {
      for (const listener of listeners) {
        listener(event)
      }
    }

    bridge.attach(fakeOrchestrator)

    const run = makeRun()
    const agent = makeAgent()
    const proposal = makeProposal()

    emit({
      type: 'run_started',
      runId: 'run-1',
      timestamp: '2026-12-30T10:00:00.000Z',
      run,
      resumed: false,
    })
    emit({
      type: 'agent_spawned',
      runId: 'run-1',
      timestamp: '2026-12-30T10:00:01.000Z',
      agent,
      crossVendor: true,
    })
    emit({
      type: 'message_posted',
      runId: 'run-1',
      timestamp: '2026-12-30T10:00:02.000Z',
      message: makeMessage(),
      channelKind: 'findings',
      channelName: '#findings',
    })
    emit({
      type: 'proposal_evaluated',
      runId: 'run-1',
      timestamp: '2026-12-30T10:00:03.000Z',
      proposal,
      verdict: 'accepted',
    })

    const finalResult: OrchestratorRunResult = {
      run: makeRun({ status: 'completed', winnerProposalId: 'prop-1' }),
      outcome: 'accepted',
      winnerProposal: proposal,
      winnerAgent: agent,
      promotion: {
        mode: 'repo',
        strategy: 'branch',
        baseCommit: 'abc123',
        winningCommit: 'def456',
        branchName: 'sprawl/run-1',
        patchApplied: false,
        patchPath: '/tmp/repo/.sprawl/runs/run-1/result/winner.patch',
        reportPath: '/tmp/repo/.sprawl/runs/run-1/result/SPRAWL_REPORT.md',
        exportedReportPath: null,
        diffStats: {
          baseCommit: 'abc123',
          headCommit: 'def456',
          hasChanges: true,
          filesChanged: 1,
          insertions: 10,
          deletions: 2,
          changedFiles: ['cache.ts'],
        },
      },
      reportPath: '/tmp/repo/.sprawl/runs/run-1/result/SPRAWL_REPORT.md',
      stopReason: 'Lead agent a0 delivered final solution prop-1',
      durationMs: 3200,
    }

    const exitCode = bridge.emitFinalResult(finalResult, '2026-12-30T10:00:03.500Z')
    bridge.detach()

    expect(exitCode).toBe(0)
    const parsed = chunks.map((line) => z.record(z.string(), z.unknown()).parse(JSON.parse(line)))
    expect(parsed.map((item) => item['event'])).toEqual([
      'run_started',
      'agent_spawned',
      'message_posted',
      'proposal_evaluated',
      'run_completed',
    ])
    expect(parsed[1]?.['crossVendor']).toBe(true)
    expect(parsed[3]?.['verdict']).toBe('accepted')
    expect(parsed[4]?.['promotionTarget']).toBe('branch sprawl/run-1')
  })

  it('handles SIGINT cleanly with exit code 130 and cancels the orchestrator', () => {
    const chunks: string[] = []
    const sigintListeners = new Set<() => void>()
    const signalTarget = {
      on(_event: 'SIGINT', listener: () => void) {
        sigintListeners.add(listener)
      },
      off(_event: 'SIGINT', listener: () => void) {
        sigintListeners.delete(listener)
      },
    }

    const bridge = new HeadlessOrchestratorBridge({
      format: 'text',
      stdout: {
        write(chunk: string) {
          chunks.push(chunk)
          return true
        },
      },
      now: () => '2026-12-30T10:00:10.000Z',
    })

    const cancel = vi.fn(async () => {})
    bridge.attach(
      {
        onEvent: () => () => {},
        cancel,
        getRunId: () => 'run-sig',
      },
      signalTarget,
    )

    for (const listener of sigintListeners) {
      listener()
    }

    expect(bridge.wasInterrupted()).toBe(true)
    expect(cancel).toHaveBeenCalledWith('Interrupted by SIGINT')
    expect(chunks.join('')).toContain('RUN_FAILED run=run-sig reason=interrupted')

    const code = bridge.emitFinalResult({
      run: makeRun({ id: 'run-sig', status: 'cancelled' }),
      outcome: 'cancelled',
      winnerProposal: null,
      winnerAgent: null,
      promotion: null,
      reportPath: null,
      stopReason: 'Interrupted by SIGINT',
      durationMs: 1000,
    })
    expect(code).toBe(130)
    expect(chunks).toHaveLength(1)

    bridge.detach()
    expect(sigintListeners.size).toBe(0)
  })

  it('formats helper outputs and emits lead evaluations + fatal errors', () => {
    expect(formatPromotionTarget(null)).toBeUndefined()
    expect(
      formatPromotionTarget({
        mode: 'non-repo',
        outputDir: '/tmp/out',
        reportPath: '/tmp/out/SPRAWL_REPORT.md',
        resultReportPath: '/tmp/run/result/SPRAWL_REPORT.md',
        exportedArtifacts: [],
      }),
    ).toBe('export /tmp/out')
    expect(
      formatPromotionTarget({
        mode: 'shared',
        outputDir: '/tmp/run/result',
        reportPath: '/tmp/run/result/SPRAWL_REPORT.md',
        resultReportPath: '/tmp/run/result/SPRAWL_REPORT.md',
        exportedArtifacts: [],
      }),
    ).toBe('in-place (/tmp/run/result)')

    const chunks: string[] = []
    const bridge = new HeadlessOrchestratorBridge({
      format: 'ndjson',
      stdout: {
        write(chunk: string) {
          chunks.push(chunk)
          return true
        },
      },
    })
    bridge.handleEvent({
      type: 'proposal_evaluated',
      runId: 'run-2',
      timestamp: '2026-12-30T10:01:00.000Z',
      proposal: makeProposal({
        id: 'prop-lead',
        summary: 'Lead verified fix across all unit tests',
      }),
      verdict: 'accepted',
    })
    const fatalCode = bridge.emitFatalError('run-2', new Error('boom'), '2026-12-30T10:01:05.000Z')
    expect(fatalCode).toBe(1)
    const events = chunks.map((line) => z.record(z.string(), z.unknown()).parse(JSON.parse(line)))
    expect(events[0]?.['verdict']).toBe('accepted')
    expect(events[1]?.['event']).toBe('run_failed')
    expect(events[1]?.['message']).toBe('boom')
  })

  it('emits structured user_question_requested NDJSON and text events in headless mode', () => {
    const ndjsonChunks: string[] = []
    const ndjsonBridge = new HeadlessOrchestratorBridge({
      format: 'ndjson',
      stdout: {
        write(chunk: string) {
          ndjsonChunks.push(chunk)
          return true
        },
      },
    })
    const questionEvent = {
      type: 'user_question_requested' as const,
      runId: 'run-q-headless',
      timestamp: '2027-01-02T03:00:00.000Z',
      autoProceeded: true,
      question: {
        id: 'q-headless1',
        runId: 'run-q-headless',
        agentId: 'a0',
        question: 'Prefer strict mode?',
        context: 'Strict mode catches null bugs early.',
        options: [{ label: 'Strict' }, { label: 'Lenient' }],
        status: 'auto_proceeded' as const,
        answer: 'Proceed with Strict mode.',
        createdAt: '2027-01-02T03:00:00.000Z',
        answeredAt: '2027-01-02T03:00:00.000Z',
      },
    }

    ndjsonBridge.handleEvent(questionEvent)
    const parsed = z.record(z.string(), z.unknown()).parse(JSON.parse(ndjsonChunks[0] ?? '{}'))
    expect(parsed).toMatchObject({
      event: 'user_question_requested',
      runId: 'run-q-headless',
      questionId: 'q-headless1',
      agentId: 'a0',
      question: 'Prefer strict mode?',
      options: [{ label: 'Strict' }, { label: 'Lenient' }],
      autoProceeded: true,
      assumption: 'Proceed with Strict mode.',
    })

    const textChunks: string[] = []
    const textBridge = new HeadlessOrchestratorBridge({
      format: 'text',
      stdout: {
        write(chunk: string) {
          textChunks.push(chunk)
          return true
        },
      },
    })
    textBridge.handleEvent(questionEvent)
    expect(textChunks.join('')).toContain('USER_QUESTION_REQUESTED')
    expect(textChunks.join('')).toContain('autoProceeded=true')
  })

  it('includes optional sourceAgentId on proposal_evaluated and run_completed NDJSON events when promoting a child branch', () => {
    const chunks: string[] = []
    const bridge = new HeadlessOrchestratorBridge({
      format: 'ndjson',
      stdout: {
        write(chunk: string) {
          chunks.push(chunk)
          return true
        },
      },
    })

    const proposal = makeProposal({ id: 'prop-src', agentId: 'a0', sourceAgentId: 'a2' })
    const leadAgent = makeAgent({ id: 'a0' })

    bridge.handleEvent({
      type: 'proposal_evaluated',
      runId: 'run-1',
      timestamp: '2026-12-30T10:00:03.000Z',
      proposal,
      verdict: 'accepted',
    })
    bridge.emitFinalResult(
      {
        run: makeRun({ status: 'completed', winnerProposalId: proposal.id }),
        outcome: 'accepted',
        winnerProposal: proposal,
        winnerAgent: leadAgent,
        promotion: null,
        reportPath: '/tmp/repo/.sprawl/runs/run-1/result/SPRAWL_REPORT.md',
        stopReason: 'Lead finalized child branch a2',
        durationMs: 1200,
      },
      '2026-12-30T10:00:04.000Z',
    )

    const parsed = chunks.map((line) => z.record(z.string(), z.unknown()).parse(JSON.parse(line)))
    expect(parsed[0]).toMatchObject({
      event: 'proposal_evaluated',
      proposalId: 'prop-src',
      agentId: 'a0',
      sourceAgentId: 'a2',
      verdict: 'accepted',
    })
    expect(parsed[1]).toMatchObject({
      event: 'run_completed',
      winnerAgentId: 'a0',
      sourceAgentId: 'a2',
      winnerProposalId: 'prop-src',
    })
  })
})
