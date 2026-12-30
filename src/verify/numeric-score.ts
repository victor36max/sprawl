import type { ProposalRecord, VerifyDirection } from '@/store/index'
import type { LeaderboardEntry, NumericScoreParseResult, ParsedNumericScore } from '@/verify/types'

const PLAIN_FINITE_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function extractLastNonEmptyLine(stdout: string): string | null {
  const lines = stdout.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const candidate = lines[i]?.trim()
    if (candidate !== undefined && candidate.length > 0) {
      return candidate
    }
  }
  return null
}

/**
 * Parse a numeric verifier score from the last non-empty line of stdout.
 *
 * Supports:
 * 1. Plain finite number: `42.3`, `-0.05`, `1.2e-4`
 * 2. JSON object: `{"score": 42.3}` or `{"score": 42.3, "metrics": {...}}`
 */
export function parseNumericVerifierOutput(stdout: string): NumericScoreParseResult {
  const lastLine = extractLastNonEmptyLine(stdout)
  if (lastLine === null) {
    return {
      ok: false,
      error:
        'Numeric verifier produced empty stdout; expected a plain number or JSON {"score": <number>} on the last line',
      rawLine: null,
    }
  }

  if (PLAIN_FINITE_NUMBER_RE.test(lastLine)) {
    const parsed = Number(lastLine)
    if (!Number.isFinite(parsed)) {
      return {
        ok: false,
        error: `Numeric verifier score "${lastLine}" is not a finite number`,
        rawLine: lastLine,
      }
    }
    const value: ParsedNumericScore = {
      score: Object.is(parsed, -0) ? 0 : parsed,
      metrics: null,
      rawLine: lastLine,
    }
    return { ok: true, value }
  }

  if (lastLine.startsWith('{')) {
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(lastLine)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        error: `Numeric verifier last stdout line is invalid JSON: ${detail}`,
        rawLine: lastLine,
      }
    }

    if (!isPlainRecord(parsedJson)) {
      return {
        ok: false,
        error:
          'Numeric verifier JSON output must be an object containing a finite numeric "score" field',
        rawLine: lastLine,
      }
    }

    const score = parsedJson['score']
    if (typeof score !== 'number' || !Number.isFinite(score)) {
      return {
        ok: false,
        error: 'Numeric verifier JSON output must contain a finite numeric "score" field',
        rawLine: lastLine,
      }
    }

    const rawMetrics = parsedJson['metrics']
    if (rawMetrics !== undefined && rawMetrics !== null && !isPlainRecord(rawMetrics)) {
      return {
        ok: false,
        error: 'Numeric verifier JSON "metrics" field must be an object when provided',
        rawLine: lastLine,
      }
    }

    const value: ParsedNumericScore = {
      score,
      metrics: rawMetrics === undefined || rawMetrics === null ? null : rawMetrics,
      rawLine: lastLine,
    }
    return { ok: true, value }
  }

  return {
    ok: false,
    error: `Unable to parse numeric verifier score from last stdout line: "${lastLine}" (expected a plain finite number or JSON {"score": <number>, "metrics": {...}})`,
    rawLine: lastLine,
  }
}

export function isBetterScore(
  candidate: number,
  currentBest: number,
  direction: VerifyDirection,
): boolean {
  if (!Number.isFinite(candidate) || !Number.isFinite(currentBest)) {
    return false
  }
  return direction === 'min' ? candidate < currentBest : candidate > currentBest
}

export function meetsTargetScore(
  score: number,
  targetScore: number,
  direction: VerifyDirection,
): boolean {
  if (!Number.isFinite(score) || !Number.isFinite(targetScore)) {
    return false
  }
  return direction === 'min' ? score <= targetScore : score >= targetScore
}

export function buildNumericLeaderboard(
  proposals: readonly ProposalRecord[],
  direction: VerifyDirection,
  winnerProposalId: string | null = null,
): LeaderboardEntry[] {
  const valid = proposals.filter(
    (proposal): proposal is ProposalRecord & { readonly verifierScore: number } =>
      proposal.verifierExitCode === 0 &&
      proposal.verifierScore !== null &&
      Number.isFinite(proposal.verifierScore),
  )

  const sorted = valid.toSorted((a, b) => {
    const scoreDiff =
      direction === 'min' ? a.verifierScore - b.verifierScore : b.verifierScore - a.verifierScore
    if (scoreDiff !== 0) {
      return scoreDiff
    }
    const createdDiff = a.createdAt.localeCompare(b.createdAt)
    if (createdDiff !== 0) {
      return createdDiff
    }
    return a.id.localeCompare(b.id)
  })

  return sorted.map((proposal, index) => ({
    rank: index + 1,
    proposalId: proposal.id,
    agentId: proposal.agentId,
    score: proposal.verifierScore,
    summary: proposal.summary,
    isWinner: winnerProposalId !== null ? proposal.id === winnerProposalId : index === 0,
    createdAt: proposal.createdAt,
  }))
}
