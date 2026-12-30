import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  formatPromotionTarget,
  formatScoreDelta,
  HeadlessOrchestratorBridge,
  mapCliFormatToHeadlessFormat,
  resolveRunVerifyMode,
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
    verifyCmd: 'bun run bench',
    verifyMode: 'numeric',
    verifyDirection: 'max',
    targetScore: 95,
    winnerProposalId: null,
    config: {},
    createdAt: '2026-12-30T10:00:00.000Z',
    updatedAt: '2026-12-30T10:00:00.000Z',
    ...overrides,
  }
}

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'a1',
    runId: 'run-1',
    parentId: null,
    depth: 0,
    role: 'worker',
    hypothesis: 'Use ring buffer',
    angle: 'memory layout',
    profileName: 'agy-high',
    harness: 'agy',
    model: 'gemini',
    status: 'running',
    cliSessionId: null,
    workspacePath: '/tmp/repo/.sprawl/runs/run-1/worktrees/a1',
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
    agentId: 'a1',
    summary: 'Ring buffer hit 96.2',
    artifacts: [],
    verifierExitCode: 0,
    verifierScore: 96.2,
    verifierOutput: '96.2',
    criticAgentId: null,
    criticVerdict: null,
    criticFeedback: null,
    humanDecision: null,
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
      mode: 'numeric',
    })
    emit({
      type: 'score_improved',
      runId: 'run-1',
      timestamp: '2026-12-30T10:00:03.100Z',
      proposal,
      score: 96.2,
      previousBestScore: 80,
      direction: 'max',
      targetScoreReached: true,
    })

    const finalResult: OrchestratorRunResult = {
      run: makeRun({ status: 'completed', winnerProposalId: 'prop-1' }),
      outcome: 'solved',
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
      stopReason: 'Target score reached',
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
      'score_improved',
      'run_completed',
    ])
    expect(parsed[4]?.['deltaLabel']).toBe('+20.3%')
    expect(parsed[5]?.['promotionTarget']).toBe('branch sprawl/run-1')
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

  it('formats helper outputs and emits critic evaluations + fatal errors', () => {
    expect(formatScoreDelta(12, null, 'max')).toBe('12')
    expect(formatScoreDelta(5, 0, 'max')).toBe('+5.00')
    expect(resolveRunVerifyMode({ verifyCmd: null, verifyMode: null })).toBe('open-ended')
    expect(resolveRunVerifyMode({ verifyCmd: 'test', verifyMode: 'pass-fail' })).toBe('pass-fail')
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
        id: 'prop-critic',
        criticVerdict: 'rejected',
        criticFeedback: 'Missing edge case',
        verifierExitCode: null,
        verifierScore: null,
      }),
      mode: 'critic',
    })
    const fatalCode = bridge.emitFatalError('run-2', new Error('boom'), '2026-12-30T10:01:05.000Z')
    expect(fatalCode).toBe(1)
    const events = chunks.map((line) => z.record(z.string(), z.unknown()).parse(JSON.parse(line)))
    expect(events[0]?.['verdict']).toBe('rejected')
    expect(events[0]?.['feedback']).toBe('Missing edge case')
    expect(events[1]?.['event']).toBe('run_failed')
    expect(events[1]?.['message']).toBe('boom')
  })
})
