export type FalsificationVerdict = 'FALSIFIED' | 'SURVIVED'

const EXPLICIT_VERDICT_TAG_REGEX = /\[Falsification\s+Verdict:\s*(FALSIFIED|SURVIVED)\]/i
const LABELED_VERDICT_LINE_REGEX =
  /(?:^|\n)\s*(?:[-*]\s*)?(?:\*\*|__)?(?:falsification\s+)?verdict(?:\*\*|__)?\s*[:\-–—]\s*(?:\*\*|__)?(FALSIFIED|SURVIVED)\b/i
const LEADING_VERDICT_REGEX = /^\s*(?:\*\*|__)?(FALSIFIED|SURVIVED)\b/i

const COUNTEREVIDENCE_TERM =
  '(?:counterexamples?|failing\\s+(?:tests?|repros?|checks?)|test\\s+failures?|repro(?:duction)?s?|failures?|regressions?|bugs?)'
const FALSIFY_VERB = '(?:falsif(?:y|ied)|refut(?:e|ed)|disprov(?:e|ed|en)|reproduc(?:e|ed))'

const NEGATED_SURVIVED_REGEX =
  /\b(?:(?:did|does|has|have|could|can|will|would)\s+not|cannot|didn't|doesn't|hasn't|haven't|couldn't|can't|won't|wouldn't|failed\s+to|never|not)\s+surviv(?:e|ed)\b/gi

const NEGATED_COUNTEREVIDENCE_LIST_REGEX = new RegExp(
  `\\b(?:no|zero|0|without(?:\\s+(?:a|an|any))?|neither|(?:(?:could|can|did|does|has|have)\\s+not|cannot|couldn't|can't|didn't|doesn't|hasn't|haven't)\\s+(?:find|produce|trigger|reproduce)|(?:unable|failed)\\s+to\\s+(?:find|produce|trigger|reproduce)|found\\s+(?:no|zero|0))\\s+(?:(?:a|an|any|the)\\s+)?${COUNTEREVIDENCE_TERM}(?:\\s*(?:,|\\/|\\bor\\b|\\bnor\\b|\\band\\b)\\s*(?:(?:no|any|a|an|the)\\s+)?${COUNTEREVIDENCE_TERM})*\\b`,
  'gi',
)

const NEGATED_ZERO_FAILED_REGEX =
  /\b(?:0|zero|no)\s+(?:tests?|checks?|repros?|assertions?|probes?|cases?|suites?)\s+failed\b/gi

const NEGATED_FALSIFY_VERB_REGEX = new RegExp(
  `\\b(?:(?:could|can|did|does|has|have|was|were|is|are|will|would)\\s+not|cannot|couldn't|can't|didn't|doesn't|hasn't|haven't|wasn't|weren't|isn't|aren't|won't|wouldn't|unable\\s+to|failed\\s+to|never|not)\\s+(?:be\\s+)?${FALSIFY_VERB}(?:\\s*(?:,|\\/|\\bor\\b|\\bnor\\b|\\band\\b)\\s*(?:not\\s+)?(?:be\\s+)?${FALSIFY_VERB})*\\b`,
  'gi',
)

const NOT_REPRODUCIBLE_REGEX = /\bnot\s+reproducible\b/gi

const FALSIFIED_WORD_REGEX = /\bFALSIFIED\b/i
const SURVIVED_WORD_REGEX = /\bSURVIVED\b/i
const COUNTEREVIDENCE_FALLBACK_REGEX =
  /\b(?:counterexample|refuted|disproved|disproven|failing\s+(?:test|repro|check)|repro(?:duced)?\s+(?:bug|failure|crash|regression)|(?:[\w.-]*(?:test|repro|spec)\.[a-z0-9]+|(?:test|repro|check|assertion|probe|suite)s?)\s+failed)\b/i

const VERIFIED_PASS_SIGNAL_REGEX =
  /\b(?:all\s+(?:\d+\s+)?(?:tests?|checks?|probes?|cases?|edge\s+cases?|assertions?|specs?|suites?|runs?)\s+passed|(?:tests?|checks?|probes?|suite|build|verification)\s+passed|\d+\s+(?:tests?|checks?|probes?|cases?|edge\s+cases?|assertions?|runs?)\s+passed|passed\s+(?:all\s+)?(?:\d+\s+)?(?:tests?|checks?|probes?|cases?|edge\s+cases?|assertions?|runs?)|(?:0|zero|no)\s+(?:failures?|failing\s+(?:tests?|checks?|repros?)|test\s+failures?|regressions?)|(?:0|zero|no)\s+(?:tests?|checks?|repros?|assertions?|probes?|cases?|suites?)\s+failed)\b/i

const EXECUTED_CHECK_CUE_REGEX =
  /\b(?:ran|executed|tested|probed|fuzzed|verified|after\s+running)\b[\s\S]{0,80}\b(?:tests?|checks?|repros?|scripts?|suites?|probes?|fuzz|cases?|edge\s+cases?|benchmarks?|assertions?)\b/i

export function formatFalsificationVerdictTag(verdict: FalsificationVerdict): string {
  return `[Falsification Verdict: ${verdict}]`
}

/**
 * Extracts a normalized `FALSIFIED | SURVIVED` classification from a `falsifier`
 * deliverable summary or `#findings` message.
 *
 * Returns `undefined` when the text is inconclusive or ungrounded (e.g., timed out before
 * running checks or prose-only commentary with no explicit verdict or executed-check signal)
 * so incomplete/ungrounded reports are never silently converted into `SURVIVED`.
 */
export function extractFalsificationVerdict(summary: string): FalsificationVerdict | undefined {
  const tagMatch = EXPLICIT_VERDICT_TAG_REGEX.exec(summary)
  if (tagMatch?.[1]) {
    return tagMatch[1].toUpperCase() === 'FALSIFIED' ? 'FALSIFIED' : 'SURVIVED'
  }
  const lineMatch = LABELED_VERDICT_LINE_REGEX.exec(summary)
  if (lineMatch?.[1]) {
    return lineMatch[1].toUpperCase() === 'FALSIFIED' ? 'FALSIFIED' : 'SURVIVED'
  }
  const leadingMatch = LEADING_VERDICT_REGEX.exec(summary)
  if (leadingMatch?.[1]) {
    return leadingMatch[1].toUpperCase() === 'FALSIFIED' ? 'FALSIFIED' : 'SURVIVED'
  }

  let hasNegatedSurvived = false
  let hasNegatedFalsification = false
  const sanitized = summary
    .replace(NEGATED_SURVIVED_REGEX, () => {
      hasNegatedSurvived = true
      return ' '
    })
    .replace(NEGATED_COUNTEREVIDENCE_LIST_REGEX, () => {
      hasNegatedFalsification = true
      return ' '
    })
    .replace(NEGATED_ZERO_FAILED_REGEX, () => {
      hasNegatedFalsification = true
      return ' '
    })
    .replace(NEGATED_FALSIFY_VERB_REGEX, () => {
      hasNegatedFalsification = true
      return ' '
    })
    .replace(NOT_REPRODUCIBLE_REGEX, () => {
      hasNegatedFalsification = true
      return ' '
    })

  const falsifiedMatch = FALSIFIED_WORD_REGEX.exec(sanitized)
  const survivedMatch = SURVIVED_WORD_REGEX.exec(sanitized)
  if (falsifiedMatch !== null && survivedMatch === null) {
    return 'FALSIFIED'
  }
  if (survivedMatch !== null && falsifiedMatch === null) {
    return 'SURVIVED'
  }
  if (falsifiedMatch !== null && survivedMatch !== null) {
    return falsifiedMatch.index <= survivedMatch.index ? 'FALSIFIED' : 'SURVIVED'
  }
  if (hasNegatedSurvived) {
    return 'FALSIFIED'
  }
  if (COUNTEREVIDENCE_FALLBACK_REGEX.test(sanitized)) {
    return 'FALSIFIED'
  }
  if (VERIFIED_PASS_SIGNAL_REGEX.test(summary)) {
    return 'SURVIVED'
  }
  if (hasNegatedFalsification && EXECUTED_CHECK_CUE_REGEX.test(summary)) {
    return 'SURVIVED'
  }
  return undefined
}

export interface NormalizedFalsifierFinding {
  readonly body: string
  readonly metadata: Record<string, unknown>
  readonly verdict: FalsificationVerdict | undefined
}

/**
 * Normalizes a `#findings` message posted by a `falsifier` agent:
 * - Always attaches `specialization: 'falsifier'` metadata.
 * - When a grounded `FALSIFIED | SURVIVED` verdict is present, ensures the body carries
 *   a canonical `[Falsification Verdict: FALSIFIED | SURVIVED]` label and attaches
 *   `falsificationVerdict` metadata.
 * - When the message is inconclusive/ungrounded (`verdict === undefined`), leaves the body
 *   unmodified and omits `falsificationVerdict` rather than fabricating `SURVIVED`.
 */
export function normalizeFalsifierFindingsMessage(params: {
  readonly body: string
  readonly metadata: Record<string, unknown> | null
}): NormalizedFalsifierFinding {
  const verdict = extractFalsificationVerdict(params.body)
  const metadata: Record<string, unknown> = {
    ...params.metadata,
    specialization: 'falsifier',
    ...(verdict !== undefined ? { falsificationVerdict: verdict } : {}),
  }

  if (verdict === undefined) {
    return { body: params.body, metadata, verdict }
  }

  const tag = formatFalsificationVerdictTag(verdict)
  if (EXPLICIT_VERDICT_TAG_REGEX.test(params.body)) {
    const normalizedBody = params.body.replace(EXPLICIT_VERDICT_TAG_REGEX, tag)
    return { body: normalizedBody, metadata, verdict }
  }

  const separator = params.body.includes('\n') ? '\n' : ' '
  return {
    body: `${tag}${separator}${params.body}`,
    metadata,
    verdict,
  }
}
