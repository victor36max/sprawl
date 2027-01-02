import {
  McpToolError,
  type DiversityOverlapWarning,
  type McpToolErrorCode,
  type SpawnChildSpec,
} from '@/mcp/types'
import {
  assessSemanticPairOverlap,
  DEFAULT_SEMANTIC_OVERLAP_THRESHOLDS,
  type SemanticOverlapThresholds,
} from '@/mcp/semantic-overlap'
import { LEAD_COORDINATOR_AGENT_ID, normalizeDeadEndId, type PriorDeadEnd } from '@/store/index'
import type { AgentRecord, RunRecord } from '@/store/types'

export {
  assignProfilesForChildren,
  assignProfilesWithDetails,
  extractPoolFromRunConfig,
  type AssignedChildProfile,
  type AssignProfilesOptions,
  type ChallengedAgentInfo,
} from '@/mcp/profile-assignment'
export {
  assessSemanticPairOverlap,
  canonicalizeSemanticToken,
  DEFAULT_SEMANTIC_OVERLAP_THRESHOLDS,
  extractKeyTargets,
  stemSemanticToken,
  tokenizeForSemanticSimilarity,
  type SemanticOverlapThresholds,
  type SemanticPairAssessment,
} from '@/mcp/semantic-overlap'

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

export interface DiversityThresholds extends SemanticOverlapThresholds {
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
  ...DEFAULT_SEMANTIC_OVERLAP_THRESHOLDS,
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
  readonly matchKind?: 'lexical' | 'semantic' | 'shared_target_semantic'
  readonly sharedTargets?: readonly string[]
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
  readonly activeAgentsInRun: number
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
      readonly warnings?: readonly DiversityOverlapWarning[]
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

interface PairOverlapOutcome {
  readonly level: 'reject' | 'warn'
  readonly field: 'combined' | 'hypothesis' | 'angle'
  readonly similarity: number
  readonly threshold: number
  readonly matchKind: 'lexical' | 'semantic' | 'shared_target_semantic'
  readonly sharedTargets?: readonly string[]
}

function checkPairOverlap(
  a: { readonly hypothesis: string; readonly angle: string },
  b: { readonly hypothesis: string; readonly angle: string },
  thresholds: DiversityThresholds,
): PairOverlapOutcome | null {
  const normHypA = normalizeTextForSimilarity(a.hypothesis)
  const normHypB = normalizeTextForSimilarity(b.hypothesis)
  if (normHypA.length > 0 && normHypA === normHypB) {
    return {
      level: 'reject',
      field: 'hypothesis',
      similarity: 1,
      threshold: thresholds.hypothesisJaccardMax,
      matchKind: 'lexical',
    }
  }

  const normAngleA = normalizeTextForSimilarity(a.angle)
  const normAngleB = normalizeTextForSimilarity(b.angle)
  if (normAngleA.length > 0 && normAngleA === normAngleB) {
    return {
      level: 'reject',
      field: 'angle',
      similarity: 1,
      threshold: thresholds.angleJaccardMax,
      matchKind: 'lexical',
    }
  }

  const hypSim = jaccardSimilarity(
    tokenizeForDiversity(a.hypothesis),
    tokenizeForDiversity(b.hypothesis),
  )
  if (hypSim >= thresholds.hypothesisJaccardMax) {
    return {
      level: 'reject',
      field: 'hypothesis',
      similarity: hypSim,
      threshold: thresholds.hypothesisJaccardMax,
      matchKind: 'lexical',
    }
  }

  const angleSim = jaccardSimilarity(tokenizeForDiversity(a.angle), tokenizeForDiversity(b.angle))
  if (angleSim >= thresholds.angleJaccardMax) {
    return {
      level: 'reject',
      field: 'angle',
      similarity: angleSim,
      threshold: thresholds.angleJaccardMax,
      matchKind: 'lexical',
    }
  }

  const combinedSim = jaccardSimilarity(
    tokenizeForDiversity(`${a.hypothesis} ${a.angle}`),
    tokenizeForDiversity(`${b.hypothesis} ${b.angle}`),
  )
  if (combinedSim >= thresholds.combinedJaccardMax) {
    return {
      level: 'reject',
      field: 'combined',
      similarity: combinedSim,
      threshold: thresholds.combinedJaccardMax,
      matchKind: 'lexical',
    }
  }

  const semantic = assessSemanticPairOverlap(a, b, thresholds)
  if (semantic !== null) {
    return {
      level: semantic.level,
      field: semantic.field,
      similarity: semantic.similarity,
      threshold: semantic.threshold,
      matchKind: semantic.matchKind,
      ...(semantic.sharedTargets.length > 0 ? { sharedTargets: semantic.sharedTargets } : {}),
    }
  }

  return null
}

function checkDeadEndOverlap(
  child: { readonly hypothesis: string; readonly angle: string },
  deadEnd: PriorDeadEnd,
  thresholds: DiversityThresholds,
): {
  readonly level: 'reject' | 'warn'
  readonly field: 'combined' | 'hypothesis'
  readonly similarity: number
  readonly threshold: number
  readonly matchKind: 'lexical' | 'semantic' | 'shared_target_semantic'
  readonly sharedTargets?: readonly string[]
} | null {
  const normChildHyp = normalizeTextForSimilarity(child.hypothesis)
  const normDeadEndHyp = normalizeTextForSimilarity(deadEnd.hypothesis)
  if (normChildHyp.length > 0 && normDeadEndHyp.length > 0 && normChildHyp === normDeadEndHyp) {
    return {
      level: 'reject',
      field: 'hypothesis',
      similarity: 1,
      threshold: thresholds.deadEndHypothesisJaccardMax,
      matchKind: 'lexical',
    }
  }

  const hypSim = jaccardSimilarity(
    tokenizeForDiversity(child.hypothesis),
    tokenizeForDiversity(deadEnd.hypothesis),
  )
  if (hypSim >= thresholds.deadEndHypothesisJaccardMax) {
    return {
      level: 'reject',
      field: 'hypothesis',
      similarity: hypSim,
      threshold: thresholds.deadEndHypothesisJaccardMax,
      matchKind: 'lexical',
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
      level: 'reject',
      field: 'combined',
      similarity: combinedSim,
      threshold: thresholds.deadEndCombinedJaccardMax,
      matchKind: 'lexical',
    }
  }

  const semantic = assessSemanticPairOverlap(
    child,
    { hypothesis: deadEnd.hypothesis, angle: deadEnd.angle ?? '' },
    thresholds,
  )
  if (semantic !== null) {
    return {
      level: semantic.level,
      field: semantic.field,
      similarity: semantic.similarity,
      threshold: semantic.threshold,
      matchKind: semantic.matchKind,
      ...(semantic.sharedTargets.length > 0 ? { sharedTargets: semantic.sharedTargets } : {}),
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
    readonly matchKind: 'lexical' | 'semantic' | 'shared_target_semantic'
    readonly sharedTargets?: readonly string[]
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

function formatTargetsSuffix(sharedTargets?: readonly string[]): string {
  return sharedTargets !== undefined && sharedTargets.length > 0
    ? `; shared targets: ${sharedTargets.join(', ')}`
    : ''
}

/**
 * Validates the Diversity Contract and tree guardrails for `spawn_children`.
 */
export function validateSpawnDiversity(input: DiversityValidationInput): DiversityValidationResult {
  const { run, parent, activeAgentsInRun, children } = input
  const existingChildren = input.existingChildren ?? []
  const priorDeadEnds = input.priorDeadEnds ?? []
  const thresholds: DiversityThresholds = {
    ...DEFAULT_DIVERSITY_THRESHOLDS,
    ...input.thresholds,
  }
  const maxBranch = run.branchFactor
  const remainingBudget = Math.max(0, run.maxAgents - activeAgentsInRun)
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

  if (activeAgentsInRun + children.length > run.maxAgents) {
    const budgetAction =
      effectiveMax >= 1
        ? `Spawn between 1 and ${String(effectiveMax)} children within budget, continue working directly, call propose_solution, or report #findings/#dead-ends.`
        : `Continue working directly, call propose_solution, or report #findings/#dead-ends.`
    return {
      ok: false,
      code: 'MAX_AGENTS_EXCEEDED',
      maxBranch,
      remainingBudget,
      message: `Cannot spawn ${String(children.length)} children: active agents would reach ${String(activeAgentsInRun + children.length)}, exceeding max_agents (${String(run.maxAgents)}) (maxBranch: ${String(maxBranch)}, remainingBudget: ${String(remainingBudget)}). ${budgetAction}`,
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
  const warnings: DiversityOverlapWarning[] = []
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
      if (overlap.level === 'warn') {
        const rounded = Number(overlap.similarity.toFixed(3))
        warnings.push({
          kind: 'dead_end_overlap',
          childIndex: i,
          deadEndId: deadEnd.id,
          field: overlap.field,
          similarity: rounded,
          ...(overlap.sharedTargets !== undefined ? { sharedTargets: overlap.sharedTargets } : {}),
          message: `Child #${String(i + 1)} has moderate semantic overlap with prior #dead-ends entry "${deadEnd.id}" on ${overlap.field} (semantic similarity ${String(rounded)}${formatTargetsSuffix(overlap.sharedTargets)}).`,
        })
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
          matchKind: overlap.matchKind,
          ...(overlap.sharedTargets !== undefined ? { sharedTargets: overlap.sharedTargets } : {}),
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
        const rounded = Number(overlap.similarity.toFixed(3))
        if (overlap.level === 'warn') {
          warnings.push({
            kind: 'sibling_overlap',
            childIndex: i,
            otherIndex: j,
            field: overlap.field,
            similarity: rounded,
            ...(overlap.sharedTargets !== undefined
              ? { sharedTargets: overlap.sharedTargets }
              : {}),
            message: `Children #${String(i + 1)} and #${String(j + 1)} have moderate semantic overlap on ${overlap.field} (semantic similarity ${String(rounded)}${formatTargetsSuffix(overlap.sharedTargets)}).`,
          })
        } else {
          violations.push({
            kind: 'sibling_overlap',
            childIndex: i,
            otherIndex: j,
            field: overlap.field,
            similarity: rounded,
            threshold: overlap.threshold,
            matchKind: overlap.matchKind,
            ...(overlap.sharedTargets !== undefined
              ? { sharedTargets: overlap.sharedTargets }
              : {}),
          })
        }
      }
    }

    const challengedBranchId =
      childA.kind === 'falsifier' ? childA.challenge_agent_id?.trim() : undefined

    for (const existing of existingChildren) {
      if (
        skippedExistingAgentIds.has(existing.id) &&
        (existing.status === undefined || existing.status === 'pruned')
      ) {
        continue
      }
      // A falsifier explicitly challenging an existing branch is expected to reference that
      // branch's target files, symbols, and claim; do not flag it as duplicating the target.
      if (challengedBranchId !== undefined && existing.id === challengedBranchId) {
        continue
      }
      const overlap = checkPairOverlap(childA, existing, thresholds)
      if (overlap !== null) {
        const rounded = Number(overlap.similarity.toFixed(3))
        if (overlap.level === 'warn') {
          warnings.push({
            kind: 'existing_child_overlap',
            childIndex: i,
            otherAgentId: existing.id,
            field: overlap.field,
            similarity: rounded,
            ...(overlap.sharedTargets !== undefined
              ? { sharedTargets: overlap.sharedTargets }
              : {}),
            message: `Child #${String(i + 1)} has moderate semantic overlap with existing child "${existing.id}" on ${overlap.field} (semantic similarity ${String(rounded)}${formatTargetsSuffix(overlap.sharedTargets)}).`,
          })
        } else {
          violations.push({
            kind: 'existing_child_overlap',
            childIndex: i,
            otherAgentId: existing.id,
            field: overlap.field,
            similarity: rounded,
            threshold: overlap.threshold,
            matchKind: overlap.matchKind,
            ...(overlap.sharedTargets !== undefined
              ? { sharedTargets: overlap.sharedTargets }
              : {}),
          })
        }
      }
    }

    const challengesParent =
      childA.kind === 'falsifier' &&
      (challengedBranchId === parent.id ||
        (challengedBranchId === undefined && parent.id === LEAD_COORDINATOR_AGENT_ID))
    if (!challengesParent) {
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
  }

  if (violations.length > 0) {
    const first = violations[0]
    let detailSummary = 'Proposed children overlap too closely.'
    if (first) {
      const simKindLabel =
        first.matchKind === 'semantic' || first.matchKind === 'shared_target_semantic'
          ? 'semantic similarity'
          : 'Jaccard similarity'
      const targetsNote = formatTargetsSuffix(first.sharedTargets)
      const paraphrasePrefix =
        first.matchKind === 'semantic' || first.matchKind === 'shared_target_semantic'
          ? 'paraphrased '
          : ''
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
        detailSummary = `Child #${String(first.childIndex + 1)} duplicates prior #dead-ends entry ${deadEndRef} on ${first.field} (${simKindLabel} ${String(first.similarity)} >= ${String(first.threshold)}${targetsNote}).${reopenClause}${overrideHint}`
      } else if (first.kind === 'sibling_overlap' && first.otherIndex !== undefined) {
        detailSummary = `Children #${String(first.childIndex + 1)} and #${String(first.otherIndex + 1)} are ${paraphrasePrefix}near-duplicates on ${first.field} (${simKindLabel} ${String(first.similarity)} >= ${String(first.threshold)}${targetsNote}).`
      } else if (first.kind === 'existing_child_overlap' && first.otherAgentId !== undefined) {
        detailSummary = `Child #${String(first.childIndex + 1)} duplicates existing child "${first.otherAgentId}" on ${first.field} (${simKindLabel} ${String(first.similarity)} >= ${String(first.threshold)}${targetsNote}).`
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
    remainingBudgetAfterSpawn: run.maxAgents - (activeAgentsInRun + children.length),
    ...(approvedDeadEndOverrides.length > 0 ? { approvedDeadEndOverrides } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

export function assertSpawnDiversityWithOverrides(input: DiversityValidationInput): {
  readonly remainingBudgetAfterSpawn: number
  readonly approvedDeadEndOverrides: readonly ApprovedDeadEndOverride[]
  readonly warnings: readonly DiversityOverlapWarning[]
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
    warnings: result.warnings ?? [],
  }
}

export function assertSpawnDiversity(input: DiversityValidationInput): number {
  return assertSpawnDiversityWithOverrides(input).remainingBudgetAfterSpawn
}
