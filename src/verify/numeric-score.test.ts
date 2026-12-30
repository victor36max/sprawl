import { describe, expect, it } from 'vitest'
import type { ProposalRecord } from '@/store/index'
import {
  buildNumericLeaderboard,
  extractLastNonEmptyLine,
  isBetterScore,
  meetsTargetScore,
  parseNumericVerifierOutput,
} from '@/verify/numeric-score'

function makeProposal(overrides: Partial<ProposalRecord>): ProposalRecord {
  return {
    id: overrides.id ?? 'p1',
    runId: overrides.runId ?? 'run-1',
    agentId: overrides.agentId ?? 'a1',
    summary: overrides.summary ?? 'candidate',
    artifacts: overrides.artifacts ?? [],
    verifierExitCode: overrides.verifierExitCode ?? 0,
    verifierScore: overrides.verifierScore ?? null,
    verifierOutput: overrides.verifierOutput ?? null,
    criticAgentId: overrides.criticAgentId ?? null,
    criticVerdict: overrides.criticVerdict ?? null,
    criticFeedback: overrides.criticFeedback ?? null,
    humanDecision: overrides.humanDecision ?? null,
    createdAt: overrides.createdAt ?? '2026-12-30T10:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-12-30T10:00:00.000Z',
  }
}

describe('numeric score parsing & leaderboard', () => {
  it('extracts the last non-empty line across LF and CRLF output', () => {
    expect(extractLastNonEmptyLine('log 1\r\nlog 2\r\n  42.3  \r\n\r\n')).toBe('42.3')
    expect(extractLastNonEmptyLine('   \n\t\n')).toBeNull()
  })

  it('parses plain numbers and JSON score objects with optional metrics', () => {
    expect(parseNumericVerifierOutput('warmup...\n42.3\n')).toEqual({
      ok: true,
      value: { score: 42.3, metrics: null, rawLine: '42.3' },
    })

    expect(parseNumericVerifierOutput('-1.25e-2\n')).toEqual({
      ok: true,
      value: { score: -0.0125, metrics: null, rawLine: '-1.25e-2' },
    })

    expect(
      parseNumericVerifierOutput(
        'benchmark running\n{"score": 98.7, "metrics": {"p99Ms": 12.4, "allocs": 3}}\n\n',
      ),
    ).toEqual({
      ok: true,
      value: {
        score: 98.7,
        metrics: { p99Ms: 12.4, allocs: 3 },
        rawLine: '{"score": 98.7, "metrics": {"p99Ms": 12.4, "allocs": 3}}',
      },
    })

    expect(parseNumericVerifierOutput('{"score": 0}')).toEqual({
      ok: true,
      value: { score: 0, metrics: null, rawLine: '{"score": 0}' },
    })
  })

  it('rejects empty, non-numeric, infinite, and malformed JSON verifier output', () => {
    expect(parseNumericVerifierOutput('')).toMatchObject({ ok: false, rawLine: null })
    expect(parseNumericVerifierOutput('score: 42.3')).toMatchObject({
      ok: false,
      rawLine: 'score: 42.3',
    })
    expect(parseNumericVerifierOutput('NaN')).toMatchObject({ ok: false })
    expect(parseNumericVerifierOutput('Infinity')).toMatchObject({ ok: false })
    expect(parseNumericVerifierOutput('{"score": "42"}')).toMatchObject({ ok: false })
    expect(parseNumericVerifierOutput('{"metrics": {"a": 1}}')).toMatchObject({ ok: false })
    expect(parseNumericVerifierOutput('{"score": 10, "metrics": [1, 2]}')).toMatchObject({
      ok: false,
    })
    expect(parseNumericVerifierOutput('{not-valid-json')).toMatchObject({ ok: false })
    expect(parseNumericVerifierOutput('1e309')).toMatchObject({ ok: false })
  })

  it('compares scores and target thresholds accurately for max and min directions', () => {
    expect(isBetterScore(10, 9, 'max')).toBe(true)
    expect(isBetterScore(10, 10, 'max')).toBe(false)
    expect(isBetterScore(8, 9, 'min')).toBe(true)
    expect(isBetterScore(8, 8, 'min')).toBe(false)
    expect(isBetterScore(Number.NaN, 10, 'max')).toBe(false)

    expect(meetsTargetScore(100, 100, 'max')).toBe(true)
    expect(meetsTargetScore(101, 100, 'max')).toBe(true)
    expect(meetsTargetScore(99.9, 100, 'max')).toBe(false)

    expect(meetsTargetScore(50, 50, 'min')).toBe(true)
    expect(meetsTargetScore(49.5, 50, 'min')).toBe(true)
    expect(meetsTargetScore(50.1, 50, 'min')).toBe(false)
    expect(meetsTargetScore(Number.POSITIVE_INFINITY, 50, 'max')).toBe(false)
  })

  it('builds deterministic max and min leaderboards excluding failed or unscored proposals', () => {
    const proposals = [
      makeProposal({
        id: 'p-failed',
        agentId: 'a0',
        verifierExitCode: 1,
        verifierScore: 999,
      }),
      makeProposal({
        id: 'p-unscored',
        agentId: 'a1',
        verifierExitCode: 0,
        verifierScore: null,
      }),
      makeProposal({
        id: 'p-b',
        agentId: 'a2',
        verifierScore: 50,
        createdAt: '2026-12-30T10:02:00.000Z',
      }),
      makeProposal({
        id: 'p-a',
        agentId: 'a3',
        verifierScore: 50,
        createdAt: '2026-12-30T10:01:00.000Z',
      }),
      makeProposal({
        id: 'p-high',
        agentId: 'a4',
        verifierScore: 75,
        createdAt: '2026-12-30T10:03:00.000Z',
      }),
    ]

    const maxBoard = buildNumericLeaderboard(proposals, 'max', 'p-high')
    expect(maxBoard.map((e) => [e.rank, e.proposalId, e.score, e.isWinner])).toEqual([
      [1, 'p-high', 75, true],
      [2, 'p-a', 50, false],
      [3, 'p-b', 50, false],
    ])

    const minBoard = buildNumericLeaderboard(proposals, 'min')
    expect(minBoard.map((e) => [e.rank, e.proposalId, e.score, e.isWinner])).toEqual([
      [1, 'p-a', 50, true],
      [2, 'p-b', 50, false],
      [3, 'p-high', 75, false],
    ])
  })
})
