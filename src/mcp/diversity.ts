import { isBuiltinHarnessName } from '@/config/pool'
import {
  McpToolError,
  type HarnessPoolProfile,
  type McpToolErrorCode,
  type SpawnChildSpec,
} from '@/mcp/types'
import { normalizeDeadEndId, type PriorDeadEnd } from '@/store/dead-ends'
import type { AgentRecord, RunRecord } from '@/store/types'

const STOPWORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'in',
  'into',
  'is',
  'it',
  'its',
  'of',
  'on',
  'or',
  'that',
  'the',
  'their',
  'this',
  'to',
  'use',
  'using',
  'via',
  'we',
  'with',
])

export interface DiversityThresholds {
  /** Reject two proposed children when their combined (hypothesis + angle) Jaccard overlap >= threshold. */
  readonly combinedJaccardMax: number
  /** Reject two proposed children when their hypothesis Jaccard overlap >= threshold. */
  readonly hypothesisJaccardMax: number
  /** Reject two proposed children when their angle Jaccard overlap >= threshold. */
  readonly angleJaccardMax: number
  /** Reject a child when its own hypothesis and angle are identical or near-duplicates (Jaccard overlap >= threshold). */
  readonly selfHypothesisAngleJaccardMax: number
  /** Reject a child that is near-identical to its parent when combined Jaccard overlap >= threshold. */
  readonly parentCloneJaccardMax: number
  /** Reject a child whose hypothesis duplicates a prior #dead-ends entry or pruned branch (Jaccard >= threshold). */
  readonly deadEndHypothesisJaccardMax: number
  /** Reject a child whose combined (hypothesis + angle) duplicates a prior #dead-ends entry or pruned branch (Jaccard >= threshold). */
  readonly deadEndCombinedJaccardMax: number
}

export const DEFAULT_DIVERSITY_THRESHOLDS: DiversityThresholds = {
  combinedJaccardMax: 0.65,
  hypothesisJaccardMax: 0.7,
  angleJaccardMax: 0.75,
  selfHypothesisAngleJaccardMax: 0.75,
  parentCloneJaccardMax: 0.85,
  deadEndHypothesisJaccardMax: 0.65,
  deadEndCombinedJaccardMax: 0.6,
}

export interface DiversityOverlapViolation {
  readonly kind:
    | 'sibling_overlap'
    | 'existing_child_overlap'
    | 'parent_clone'
    | 'self_hypothesis_angle_overlap'
    | 'dead_end_overlap'
  readonly childIndex: number
  readonly otherIndex?: number
  readonly otherAgentId?: string
  readonly deadEndId?: string
  readonly deadEndMessageId?: number
  readonly reopenIf?: string
  readonly rootCause?: string
  readonly overrideError?: 'missing_reason' | 'id_mismatch'
  readonly field: 'combined' | 'hypothesis' | 'angle' | 'hypothesis_vs_angle'
  readonly similarity: number
  readonly threshold: number
}

export interface ApprovedDeadEndOverride {
  readonly childIndex: number
  readonly deadEndId: string
  readonly deadEndMessageId?: number
  readonly targetAgentId?: string
  readonly reopenIf: string
  readonly overrideReason: string
}

export interface DiversityValidationInput {
  readonly run: Pick<RunRecord, 'branchFactor' | 'maxDepth' | 'maxAgents'>
  readonly parent: Pick<AgentRecord, 'id' | 'depth' | 'hypothesis' | 'angle'>
  readonly totalAgentsInRun: number
  readonly existingChildren?: readonly (Pick<AgentRecord, 'id' | 'hypothesis' | 'angle'> &
    Partial<Pick<AgentRecord, 'status'>>)[]
  readonly priorDeadEnds?: readonly PriorDeadEnd[]
  readonly children: readonly SpawnChildSpec[]
  readonly thresholds?: Partial<DiversityThresholds>
}

export type DiversityValidationResult =
  | {
      readonly ok: true
      readonly remainingBudgetAfterSpawn: number
      readonly approvedDeadEndOverrides?: readonly ApprovedDeadEndOverride[]
    }
  | {
      readonly ok: false
      readonly code: McpToolErrorCode
      readonly message: string
      readonly maxBranch: number
      readonly remainingBudget: number
      readonly violations?: readonly DiversityOverlapViolation[]
    }

/**
 * Normalizes free-form text into a set of meaningful lowercase alphanumeric tokens
 * suitable for Jaccard similarity comparison.
 */
export function normalizeTextForSimilarity(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function stemSimpleToken(token: string): string {
  if (token.length > 4 && token.endsWith('ies')) {
    return `${token.slice(0, -3)}y`
  }
  if (token.length > 4 && token.endsWith('ing')) {
    return token.slice(0, -3)
  }
  if (
    token.length > 4 &&
    (token.endsWith('shes') ||
      token.endsWith('tches') ||
      token.endsWith('sses') ||
      token.endsWith('xes') ||
      token.endsWith('zes'))
  ) {
    return token.slice(0, -2)
  }
  if (
    token.length > 3 &&
    token.endsWith('s') &&
    !token.endsWith('ss') &&
    !token.endsWith('us') &&
    !token.endsWith('is')
  ) {
    return token.slice(0, -1)
  }
  return token
}

export function tokenizeForDiversity(text: string): ReadonlySet<string> {
  const normalized = normalizeTextForSimilarity(text)
  if (normalized.length === 0) {
    return new Set()
  }

  const rawTokens = normalized.split(' ').filter((token) => token.length > 0)
  const filtered = rawTokens
    .filter((token) => !STOPWORDS.has(token))
    .map((token) => stemSimpleToken(token))
    .filter((token) => token.length > 0)

  if (filtered.length > 0) {
    return new Set(filtered)
  }

  return new Set(rawTokens)
}

export function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) {
    return 1
  }
  if (a.size === 0 || b.size === 0) {
    return 0
  }

  let intersection = 0
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a]
  for (const token of smaller) {
    if (larger.has(token)) {
      intersection += 1
    }
  }

  const union = a.size + b.size - intersection
  return union === 0 ? 0 : intersection / union
}

function checkPairOverlap(
  a: { readonly hypothesis: string; readonly angle: string },
  b: { readonly hypothesis: string; readonly angle: string },
  thresholds: DiversityThresholds,
): {
  readonly field: 'combined' | 'hypothesis' | 'angle'
  readonly similarity: number
  readonly threshold: number
} | null {
  const normHypA = normalizeTextForSimilarity(a.hypothesis)
  const normHypB = normalizeTextForSimilarity(b.hypothesis)
  if (normHypA.length > 0 && normHypA === normHypB) {
    return { field: 'hypothesis', similarity: 1, threshold: thresholds.hypothesisJaccardMax }
  }

  const normAngleA = normalizeTextForSimilarity(a.angle)
  const normAngleB = normalizeTextForSimilarity(b.angle)
  if (normAngleA.length > 0 && normAngleA === normAngleB) {
    return { field: 'angle', similarity: 1, threshold: thresholds.angleJaccardMax }
  }

  const hypSim = jaccardSimilarity(
    tokenizeForDiversity(a.hypothesis),
    tokenizeForDiversity(b.hypothesis),
  )
  if (hypSim >= thresholds.hypothesisJaccardMax) {
    return { field: 'hypothesis', similarity: hypSim, threshold: thresholds.hypothesisJaccardMax }
  }

  const angleSim = jaccardSimilarity(tokenizeForDiversity(a.angle), tokenizeForDiversity(b.angle))
  if (angleSim >= thresholds.angleJaccardMax) {
    return { field: 'angle', similarity: angleSim, threshold: thresholds.angleJaccardMax }
  }

  const combinedSim = jaccardSimilarity(
    tokenizeForDiversity(`${a.hypothesis} ${a.angle}`),
    tokenizeForDiversity(`${b.hypothesis} ${b.angle}`),
  )
  if (combinedSim >= thresholds.combinedJaccardMax) {
    return { field: 'combined', similarity: combinedSim, threshold: thresholds.combinedJaccardMax }
  }

  return null
}

function checkDeadEndOverlap(
  child: { readonly hypothesis: string; readonly angle: string },
  deadEnd: PriorDeadEnd,
  thresholds: DiversityThresholds,
): {
  readonly field: 'combined' | 'hypothesis'
  readonly similarity: number
  readonly threshold: number
} | null {
  const normChildHyp = normalizeTextForSimilarity(child.hypothesis)
  const normDeadEndHyp = normalizeTextForSimilarity(deadEnd.hypothesis)
  if (normChildHyp.length > 0 && normDeadEndHyp.length > 0 && normChildHyp === normDeadEndHyp) {
    return {
      field: 'hypothesis',
      similarity: 1,
      threshold: thresholds.deadEndHypothesisJaccardMax,
    }
  }

  const hypSim = jaccardSimilarity(
    tokenizeForDiversity(child.hypothesis),
    tokenizeForDiversity(deadEnd.hypothesis),
  )
  if (hypSim >= thresholds.deadEndHypothesisJaccardMax) {
    return {
      field: 'hypothesis',
      similarity: hypSim,
      threshold: thresholds.deadEndHypothesisJaccardMax,
    }
  }

  const deadEndCombinedText =
    deadEnd.angle !== undefined && deadEnd.angle.trim().length > 0
      ? `${deadEnd.hypothesis} ${deadEnd.angle}`
      : deadEnd.hypothesis
  const combinedSim = jaccardSimilarity(
    tokenizeForDiversity(`${child.hypothesis} ${child.angle}`),
    tokenizeForDiversity(deadEndCombinedText),
  )
  if (combinedSim >= thresholds.deadEndCombinedJaccardMax) {
    return {
      field: 'combined',
      similarity: combinedSim,
      threshold: thresholds.deadEndCombinedJaccardMax,
    }
  }

  return null
}

interface DeadEndOverlapMatch {
  readonly deadEnd: PriorDeadEnd
  readonly overlap: {
    readonly field: 'combined' | 'hypothesis'
    readonly similarity: number
    readonly threshold: number
  }
  readonly orderIndex: number
}

function deadEndMatchesOverrideId(deadEnd: PriorDeadEnd, normalizedOverrideId: string): boolean {
  if (normalizedOverrideId === normalizeDeadEndId(deadEnd.id)) {
    return true
  }
  if (deadEnd.messageId !== undefined && normalizedOverrideId === String(deadEnd.messageId)) {
    return true
  }
  return false
}

function selectAuthoritativeDeadEndOverlap(
  first: DeadEndOverlapMatch,
  overlaps: readonly DeadEndOverlapMatch[],
): DeadEndOverlapMatch {
  let authoritative = first
  for (let i = 1; i < overlaps.length; i += 1) {
    const candidate = overlaps[i]
    if (!candidate) {
      continue
    }
    const authMsgId = authoritative.deadEnd.messageId
    const candMsgId = candidate.deadEnd.messageId

    if (candMsgId !== undefined && authMsgId === undefined) {
      authoritative = candidate
    } else if (candMsgId !== undefined && authMsgId !== undefined) {
      if (
        candMsgId > authMsgId ||
        (candMsgId === authMsgId &&
          (candidate.overlap.similarity > authoritative.overlap.similarity ||
            (candidate.overlap.similarity === authoritative.overlap.similarity &&
              candidate.orderIndex > authoritative.orderIndex)))
      ) {
        authoritative = candidate
      }
    } else if (candMsgId === undefined && authMsgId === undefined) {
      if (candidate.orderIndex > authoritative.orderIndex) {
        authoritative = candidate
      }
    }
  }
  return authoritative
}

/**
 * Validates the Diversity Contract and tree guardrails for `spawn_children`.
 */
export function validateSpawnDiversity(input: DiversityValidationInput): DiversityValidationResult {
  const { run, parent, totalAgentsInRun, children } = input
  const existingChildren = input.existingChildren ?? []
  const priorDeadEnds = input.priorDeadEnds ?? []
  const thresholds: DiversityThresholds = {
    ...DEFAULT_DIVERSITY_THRESHOLDS,
    ...input.thresholds,
  }
  const maxBranch = run.branchFactor
  const remainingBudget = Math.max(0, run.maxAgents - totalAgentsInRun)
  const effectiveMax = Math.min(maxBranch, remainingBudget)

  if (children.length < 1 || children.length > maxBranch) {
    const budgetHint =
      effectiveMax >= 1
        ? `Choose between 1 and ${String(effectiveMax)} genuinely distinct child hypotheses and angles.`
        : `No agent budget remains (remainingBudget: 0). Continue working directly, call propose_solution, or report #findings/#dead-ends.`
    const boundSummary =
      children.length < 1
        ? `spawn_children requires at least 1 child (allowed: 1..${String(maxBranch)}, maxBranch: ${String(maxBranch)}, remainingBudget: ${String(remainingBudget)}), received 0.`
        : `spawn_children allows at most ${String(maxBranch)} children (allowed: 1..${String(maxBranch)}, maxBranch: ${String(maxBranch)}, remainingBudget: ${String(remainingBudget)}), received ${String(children.length)}.`
    return {
      ok: false,
      code: 'BRANCH_FACTOR_MISMATCH',
      maxBranch,
      remainingBudget,
      message: `${boundSummary} ${budgetHint}`,
    }
  }

  if (parent.depth + 1 > run.maxDepth) {
    return {
      ok: false,
      code: 'MAX_DEPTH_EXCEEDED',
      maxBranch,
      remainingBudget,
      message: `Cannot spawn children at depth ${String(parent.depth + 1)}: exceeds run max_depth (${String(run.maxDepth)}). Synthesize current findings to propose_solution or post a summary to #dead-ends instead.`,
    }
  }

  if (totalAgentsInRun + children.length > run.maxAgents) {
    const budgetAction =
      effectiveMax >= 1
        ? `Spawn between 1 and ${String(effectiveMax)} children within budget, continue working directly, call propose_solution, or report #findings/#dead-ends.`
        : `Continue working directly, call propose_solution, or report #findings/#dead-ends.`
    return {
      ok: false,
      code: 'MAX_AGENTS_EXCEEDED',
      maxBranch,
      remainingBudget,
      message: `Cannot spawn ${String(children.length)} children: total agents would reach ${String(totalAgentsInRun + children.length)}, exceeding max_agents (${String(run.maxAgents)}) (maxBranch: ${String(maxBranch)}, remainingBudget: ${String(remainingBudget)}). ${budgetAction}`,
    }
  }

  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]
    if (!child) {
      continue
    }
    const hypothesis = child.hypothesis.trim()
    const angle = child.angle.trim()
    if (hypothesis.length === 0 || normalizeTextForSimilarity(hypothesis).length === 0) {
      return {
        ok: false,
        code: 'DIVERSITY_VIOLATION',
        maxBranch,
        remainingBudget,
        message: `Child #${String(i + 1)} has an empty or non-descriptive hypothesis. Every spawned child must declare a concrete, non-empty hypothesis and distinct angle.`,
      }
    }
    if (angle.length === 0 || normalizeTextForSimilarity(angle).length === 0) {
      return {
        ok: false,
        code: 'DIVERSITY_VIOLATION',
        maxBranch,
        remainingBudget,
        message: `Child #${String(i + 1)} has an empty or non-descriptive angle. Every spawned child must declare both a non-empty hypothesis and a distinct angle.`,
      }
    }
  }

  const violations: DiversityOverlapViolation[] = []
  const approvedDeadEndOverrides: ApprovedDeadEndOverride[] = []

  for (let i = 0; i < children.length; i += 1) {
    const childA = children[i]
    if (!childA) {
      continue
    }

    const normSelfHyp = normalizeTextForSimilarity(childA.hypothesis)
    const normSelfAngle = normalizeTextForSimilarity(childA.angle)
    const selfSim =
      normSelfHyp === normSelfAngle
        ? 1
        : jaccardSimilarity(
            tokenizeForDiversity(childA.hypothesis),
            tokenizeForDiversity(childA.angle),
          )
    if (selfSim >= thresholds.selfHypothesisAngleJaccardMax) {
      violations.push({
        kind: 'self_hypothesis_angle_overlap',
        childIndex: i,
        field: 'hypothesis_vs_angle',
        similarity: Number(selfSim.toFixed(3)),
        threshold: thresholds.selfHypothesisAngleJaccardMax,
      })
    }

    const normalizedOverrideId =
      childA.override_dead_end_id !== undefined
        ? normalizeDeadEndId(childA.override_dead_end_id)
        : undefined
    const trimmedOverrideReason = childA.override_reason?.trim() ?? ''
    const skippedExistingAgentIds = new Set<string>()
    const overlappingDeadEnds: DeadEndOverlapMatch[] = []

    for (let idx = 0; idx < priorDeadEnds.length; idx += 1) {
      const deadEnd = priorDeadEnds[idx]
      if (!deadEnd) {
        continue
      }
      const overlap = checkDeadEndOverlap(childA, deadEnd, thresholds)
      if (overlap === null) {
        continue
      }
      overlappingDeadEnds.push({ deadEnd, overlap, orderIndex: idx })
      if (deadEnd.targetAgentId !== undefined) {
        skippedExistingAgentIds.add(deadEnd.targetAgentId)
      }
      for (const prunedId of deadEnd.prunedAgentIds ?? []) {
        skippedExistingAgentIds.add(prunedId)
      }
    }

    const firstDeadEndOverlap = overlappingDeadEnds[0]
    if (firstDeadEndOverlap !== undefined) {
      const authoritative = selectAuthoritativeDeadEndOverlap(
        firstDeadEndOverlap,
        overlappingDeadEnds,
      )
      const { deadEnd, overlap } = authoritative
      const matchesOverrideId =
        normalizedOverrideId !== undefined &&
        normalizedOverrideId.length > 0 &&
        deadEndMatchesOverrideId(deadEnd, normalizedOverrideId)

      if (matchesOverrideId && trimmedOverrideReason.length > 0) {
        approvedDeadEndOverrides.push({
          childIndex: i,
          deadEndId: deadEnd.id,
          ...(deadEnd.messageId !== undefined ? { deadEndMessageId: deadEnd.messageId } : {}),
          ...(deadEnd.targetAgentId !== undefined ? { targetAgentId: deadEnd.targetAgentId } : {}),
          reopenIf: deadEnd.reopenIf,
          overrideReason: trimmedOverrideReason,
        })
      } else {
        const overrideError: 'missing_reason' | 'id_mismatch' | undefined = matchesOverrideId
          ? 'missing_reason'
          : normalizedOverrideId !== undefined
            ? 'id_mismatch'
            : undefined

        violations.push({
          kind: 'dead_end_overlap',
          childIndex: i,
          ...(deadEnd.targetAgentId !== undefined ? { otherAgentId: deadEnd.targetAgentId } : {}),
          deadEndId: deadEnd.id,
          ...(deadEnd.messageId !== undefined ? { deadEndMessageId: deadEnd.messageId } : {}),
          reopenIf: deadEnd.reopenIf,
          ...(deadEnd.rootCause !== undefined ? { rootCause: deadEnd.rootCause } : {}),
          ...(overrideError !== undefined ? { overrideError } : {}),
          field: overlap.field,
          similarity: Number(overlap.similarity.toFixed(3)),
          threshold: overlap.threshold,
        })
      }
    }

    for (let j = i + 1; j < children.length; j += 1) {
      const childB = children[j]
      if (!childB) {
        continue
      }
      const overlap = checkPairOverlap(childA, childB, thresholds)
      if (overlap !== null) {
        violations.push({
          kind: 'sibling_overlap',
          childIndex: i,
          otherIndex: j,
          field: overlap.field,
          similarity: Number(overlap.similarity.toFixed(3)),
          threshold: overlap.threshold,
        })
      }
    }

    for (const existing of existingChildren) {
      if (
        skippedExistingAgentIds.has(existing.id) &&
        (existing.status === undefined || existing.status === 'pruned')
      ) {
        continue
      }
      const overlap = checkPairOverlap(childA, existing, thresholds)
      if (overlap !== null) {
        violations.push({
          kind: 'existing_child_overlap',
          childIndex: i,
          otherAgentId: existing.id,
          field: overlap.field,
          similarity: Number(overlap.similarity.toFixed(3)),
          threshold: overlap.threshold,
        })
      }
    }

    const parentCombinedSim = jaccardSimilarity(
      tokenizeForDiversity(`${childA.hypothesis} ${childA.angle}`),
      tokenizeForDiversity(`${parent.hypothesis} ${parent.angle}`),
    )
    if (parentCombinedSim >= thresholds.parentCloneJaccardMax) {
      violations.push({
        kind: 'parent_clone',
        childIndex: i,
        otherAgentId: parent.id,
        field: 'combined',
        similarity: Number(parentCombinedSim.toFixed(3)),
        threshold: thresholds.parentCloneJaccardMax,
      })
    }
  }

  if (violations.length > 0) {
    const first = violations[0]
    let detailSummary = 'Proposed children overlap too closely.'
    if (first) {
      if (first.kind === 'dead_end_overlap') {
        const deadEndRef =
          first.deadEndMessageId !== undefined
            ? `#${String(first.deadEndMessageId)}`
            : `"${first.deadEndId ?? 'unknown'}"`
        const idHint =
          first.deadEndMessageId !== undefined
            ? String(first.deadEndMessageId)
            : JSON.stringify(first.deadEndId ?? '')
        const reopenClause =
          first.reopenIf !== undefined && first.reopenIf.length > 0
            ? ` Reopen ONLY if: ${first.reopenIf}.`
            : ''
        const overrideHint =
          first.overrideError === 'missing_reason'
            ? ` Overriding dead-end ${deadEndRef} requires a non-empty override_reason explaining why reopen_if now holds.`
            : first.overrideError === 'id_mismatch'
              ? ` Supplied override_dead_end_id did not match dead-end ${deadEndRef}; pass override_dead_end_id: ${idHint} with a non-empty override_reason explaining why reopen_if now holds.`
              : ` To reopen it intentionally, pass override_dead_end_id: ${idHint} and a non-empty override_reason explaining why reopen_if now holds.`
        detailSummary = `Child #${String(first.childIndex + 1)} duplicates prior #dead-ends entry ${deadEndRef} on ${first.field} (Jaccard similarity ${String(first.similarity)} >= ${String(first.threshold)}).${reopenClause}${overrideHint}`
      } else if (first.kind === 'sibling_overlap' && first.otherIndex !== undefined) {
        detailSummary = `Children #${String(first.childIndex + 1)} and #${String(first.otherIndex + 1)} are near-duplicates on ${first.field} (Jaccard similarity ${String(first.similarity)} >= ${String(first.threshold)}).`
      } else if (first.kind === 'existing_child_overlap' && first.otherAgentId !== undefined) {
        detailSummary = `Child #${String(first.childIndex + 1)} duplicates existing child "${first.otherAgentId}" on ${first.field} (Jaccard similarity ${String(first.similarity)} >= ${String(first.threshold)}).`
      } else if (first.kind === 'parent_clone') {
        detailSummary = `Child #${String(first.childIndex + 1)} duplicates parent "${parent.id}" (Jaccard similarity ${String(first.similarity)} >= ${String(first.threshold)}).`
      } else if (first.kind === 'self_hypothesis_angle_overlap') {
        detailSummary = `Child #${String(first.childIndex + 1)} has identical or near-duplicate hypothesis and angle (Jaccard similarity ${String(first.similarity)} >= ${String(first.threshold)}).`
      }
    }

    return {
      ok: false,
      code: 'DIVERSITY_VIOLATION',
      maxBranch,
      remainingBudget,
      violations,
      message: `Diversity Contract rejected spawn_children: ${detailSummary} Revise the children so each branch investigates a genuinely distinct hypothesis and technical angle.`,
    }
  }

  return {
    ok: true,
    remainingBudgetAfterSpawn: run.maxAgents - (totalAgentsInRun + children.length),
    ...(approvedDeadEndOverrides.length > 0 ? { approvedDeadEndOverrides } : {}),
  }
}

export function assertSpawnDiversityWithOverrides(input: DiversityValidationInput): {
  readonly remainingBudgetAfterSpawn: number
  readonly approvedDeadEndOverrides: readonly ApprovedDeadEndOverride[]
} {
  const result = validateSpawnDiversity(input)
  if (!result.ok) {
    throw new McpToolError(result.code, result.message, {
      maxBranch: result.maxBranch,
      remainingBudget: result.remainingBudget,
      ...(result.violations ? { violations: result.violations } : {}),
    })
  }
  return {
    remainingBudgetAfterSpawn: result.remainingBudgetAfterSpawn,
    approvedDeadEndOverrides: result.approvedDeadEndOverrides ?? [],
  }
}

export function assertSpawnDiversity(input: DiversityValidationInput): number {
  return assertSpawnDiversityWithOverrides(input).remainingBudgetAfterSpawn
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePoolProfileEntry(value: unknown, fallbackName?: string): HarnessPoolProfile | null {
  if (!isPlainRecord(value)) {
    return null
  }
  const rawName =
    typeof value['name'] === 'string' && value['name'].trim().length > 0
      ? value['name'].trim()
      : fallbackName?.trim()
  const rawHarness = value['harness']
  if (!rawName || typeof rawHarness !== 'string' || rawHarness.trim().length === 0) {
    return null
  }
  const model = typeof value['model'] === 'string' ? value['model'] : null
  return { name: rawName, harness: rawHarness.trim(), model }
}

function collectProfileMap(rawProfiles: unknown, target: Map<string, HarnessPoolProfile>): void {
  if (!isPlainRecord(rawProfiles)) {
    return
  }
  for (const [name, value] of Object.entries(rawProfiles)) {
    const parsed = parsePoolProfileEntry(value, name)
    if (parsed) {
      target.set(name, parsed)
    }
  }
}

function resolvePoolByNames(
  rawNames: unknown,
  profileMap: ReadonlyMap<string, HarnessPoolProfile>,
): HarnessPoolProfile[] | null {
  if (!Array.isArray(rawNames)) {
    return null
  }
  const ordered: HarnessPoolProfile[] = []
  for (const entry of rawNames) {
    if (typeof entry !== 'string') {
      continue
    }
    const trimmed = entry.trim()
    const found = profileMap.get(trimmed)
    if (found) {
      ordered.push(found)
    } else if (isBuiltinHarnessName(trimmed)) {
      ordered.push({ name: trimmed, harness: trimmed, model: null })
    }
  }
  return ordered.length > 0 ? ordered : null
}

/**
 * Extracts a harness pool from `run.config` when explicit pool profiles are not supplied.
 * Supports `ResolvedRunConfig` (`config.pool.profiles`), `MergedRunConfig` (`cliPool`,
 * `configDefaultPool`), and legacy raw config objects (`defaultPool` + `profiles`).
 */
export function extractPoolFromRunConfig(
  config: Readonly<Record<string, unknown>>,
): HarnessPoolProfile[] {
  const rawPool = config['pool']
  if (isPlainRecord(rawPool) && Array.isArray(rawPool['profiles'])) {
    const resolved: HarnessPoolProfile[] = []
    for (const entry of rawPool['profiles']) {
      const parsed = parsePoolProfileEntry(entry)
      if (parsed) {
        resolved.push(parsed)
      }
    }
    if (resolved.length > 0) {
      return resolved
    }
  }

  const profileMap = new Map<string, HarnessPoolProfile>()
  if (isPlainRecord(rawPool)) {
    collectProfileMap(rawPool['allProfiles'], profileMap)
  }
  collectProfileMap(config['profiles'], profileMap)

  for (const key of ['cliPool', 'configDefaultPool', 'defaultPool'] as const) {
    const ordered = resolvePoolByNames(config[key], profileMap)
    if (ordered !== null) {
      return ordered
    }
  }

  return [...profileMap.values()]
}

/**
 * Assigns harness profiles for spawned children:
 * - Honors valid explicit `profile` overrides against the configured pool.
 * - Round-robins / diversifies across healthy profiles in the pool (deprioritizing any
 *   profiles in `unhealthyProfileNames` whenever healthy alternatives exist).
 * - Falls back to the parent's profile when no pool is configured.
 */
export function assignProfilesForChildren(
  children: readonly SpawnChildSpec[],
  pool: readonly HarnessPoolProfile[],
  parent: Pick<AgentRecord, 'profileName' | 'harness' | 'model'>,
  startOffset = 0,
  unhealthyProfileNames?: ReadonlySet<string>,
): HarnessPoolProfile[] {
  const fallbackProfile: HarnessPoolProfile = {
    name: parent.profileName,
    harness: parent.harness,
    model: parent.model,
  }

  if (pool.length === 0) {
    return children.map((child) => {
      if (child.profile !== undefined && child.profile !== parent.profileName) {
        throw new McpToolError(
          'INVALID_PROFILE',
          `Unknown profile "${child.profile}". No alternate harness pool is configured; available profile: "${parent.profileName}".`,
          { requestedProfile: child.profile, availableProfiles: [parent.profileName] },
        )
      }
      return fallbackProfile
    })
  }

  const byName = new Map<string, HarnessPoolProfile>()
  for (const profile of pool) {
    byName.set(profile.name, profile)
  }

  // Prefer healthy profiles for automatic assignment whenever at least one healthy profile exists.
  const healthyPool =
    unhealthyProfileNames !== undefined && unhealthyProfileNames.size > 0
      ? pool.filter((profile) => !unhealthyProfileNames.has(profile.name))
      : pool
  const autoPool = healthyPool.length > 0 ? healthyPool : pool

  // Rotate pool order so we naturally diversify starting after the parent's profile when possible.
  const parentPoolIndex = autoPool.findIndex((profile) => profile.name === parent.profileName)
  const baseRotation =
    parentPoolIndex >= 0
      ? (parentPoolIndex + 1 + startOffset) % autoPool.length
      : startOffset % autoPool.length

  const rotatedPool: HarnessPoolProfile[] = []
  const seenProfileNames = new Set<string>()
  for (let i = 0; i < autoPool.length; i += 1) {
    const candidate = autoPool[(baseRotation + i) % autoPool.length]
    if (candidate && !seenProfileNames.has(candidate.name)) {
      seenProfileNames.add(candidate.name)
      rotatedPool.push(candidate)
    }
  }

  const usageCounts = new Map<string, number>()
  for (const profile of rotatedPool) {
    usageCounts.set(profile.name, 0)
  }

  // First pass: validate and assign explicit overrides, pre-counting their usage so auto-assigned siblings still diversify.
  const assigned: Array<HarnessPoolProfile | undefined> = Array.from(
    { length: children.length },
    () => undefined,
  )
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]
    if (!child || child.profile === undefined) {
      continue
    }
    const explicit = byName.get(child.profile)
    if (!explicit) {
      throw new McpToolError(
        'INVALID_PROFILE',
        `Unknown profile "${child.profile}". Available profiles in pool: ${pool.map((p) => p.name).join(', ')}.`,
        {
          requestedProfile: child.profile,
          availableProfiles: pool.map((p) => p.name),
        },
      )
    }
    assigned[i] = explicit
    usageCounts.set(explicit.name, (usageCounts.get(explicit.name) ?? 0) + 1)
  }

  // Second pass: assign each remaining child the least-used profile in rotated pool order.
  for (let i = 0; i < children.length; i += 1) {
    if (assigned[i] !== undefined) {
      continue
    }
    let chosen: HarnessPoolProfile = rotatedPool[0] ?? fallbackProfile
    let minCount = Number.POSITIVE_INFINITY
    for (const candidate of rotatedPool) {
      const count = usageCounts.get(candidate.name) ?? 0
      if (count < minCount) {
        minCount = count
        chosen = candidate
      }
    }
    assigned[i] = chosen
    usageCounts.set(chosen.name, (usageCounts.get(chosen.name) ?? 0) + 1)
  }

  return assigned.map((profile) => profile ?? fallbackProfile)
}
