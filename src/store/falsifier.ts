export type FalsificationVerdict = 'FALSIFIED' | 'SURVIVED'

const EXPLICIT_VERDICT_TAG_REGEX = /\[Falsification\s+Verdict:\s*(FALSIFIED|SURVIVED)\]/i
const LABELED_VERDICT_LINE_REGEX =
  /(?:^|\n)[ \t]*(?:(?:[-*+]|#{1,6})[ \t]+)?(?:\*\*|__|\*|_)?(?:falsification[ \t]+)?verdict(?:\*\*|__|\*|_)?[ \t]*[:\-–—][ \t]*(?:\*\*|__|\*|_)?[ \t]*(?:\*\*|__|\*|_|`)?(FALSIFIED|SURVIVED)\b/i
const LEADING_VERDICT_REGEX =
  /^\s*(?:\*\*|__|\*|_|`)?(FALSIFIED|SURVIVED)(?:\*\*|__|\*|_|`)?(?:$|[ \t]*[:\-–—.]|[ \t]*\n)/i

const EXPLICIT_VERDICT_PATTERNS: readonly RegExp[] = [
  EXPLICIT_VERDICT_TAG_REGEX,
  LABELED_VERDICT_LINE_REGEX,
  LEADING_VERDICT_REGEX,
]

const COUNTEREVIDENCE_TERM =
  '(?:counterexamples?|failing\\s+(?:tests?|repros?|checks?)|test\\s+failures?|repro(?:duction)?s?|failures?|regressions?|bugs?)'
const FALSIFY_VERB = '(?:falsif(?:y|ied)|refut(?:e|ed)|disprov(?:e|ed|en)|reproduc(?:e|ed))'
const CHECK_UNIT =
  '(?:tests?|checks?|repros?|assertions?|probes?|cases?|edge\\s+cases?|specs?|suites?|runs?)'

const NEGATED_SURVIVED_REGEX =
  /\b(?:(?:did|does|has|have|could|can|will|would)\s+not|cannot|didn't|doesn't|hasn't|haven't|couldn't|can't|won't|wouldn't|failed\s+to|never|not)\s+surviv(?:e|ed)\b/gi

const NEGATED_COUNTEREVIDENCE_LIST_REGEX = new RegExp(
  `\\b(?:no|zero|0|without(?:\\s+(?:a|an|any))?|neither|(?:(?:could|can|did|does|has|have)\\s+not|cannot|couldn't|can't|didn't|doesn't|hasn't|haven't)\\s+(?:find|produce|trigger|reproduce)|(?:unable|failed)\\s+to\\s+(?:find|produce|trigger|reproduce)|found\\s+(?:no|zero|0))\\s+(?:(?:a|an|any|the)\\s+)?${COUNTEREVIDENCE_TERM}(?:\\s*(?:,|\\/|\\bor\\b|\\bnor\\b|\\band\\b)\\s*(?:(?:no|any|a|an|the)\\s+)?${COUNTEREVIDENCE_TERM})*\\b`,
  'gi',
)

const NEGATED_ZERO_FAILED_REGEX = new RegExp(
  `\\b(?:0|zero|no)\\s+(?:${CHECK_UNIT}\\s+)?failed\\b`,
  'gi',
)

const NEGATED_FALSIFY_VERB_REGEX = new RegExp(
  `\\b(?:(?:could|can|did|does|has|have|was|were|is|are|will|would)\\s+not|cannot|couldn't|can't|didn't|doesn't|hasn't|haven't|wasn't|weren't|isn't|aren't|won't|wouldn't|unable\\s+to|failed\\s+to|never|not)\\s+(?:be\\s+)?${FALSIFY_VERB}(?:\\s*(?:,|\\/|\\bor\\b|\\bnor\\b|\\band\\b)\\s*(?:not\\s+)?(?:be\\s+)?${FALSIFY_VERB})*\\b`,
  'gi',
)

const NOT_REPRODUCIBLE_REGEX = /\bnot\s+reproducible\b/gi

const FALSIFIED_WORD_REGEX = /\bFALSIFIED\b/i
const SURVIVED_WORD_REGEX = /\bSURVIVED\b/i
const COUNTEREVIDENCE_FALLBACK_REGEX = new RegExp(
  `\\b(?:counterexample|refuted|disproved|disproven|failing\\s+(?:test|repro|check)|repro(?:duced)?\\s+(?:bug|failure|crash|regression)|(?:[\\w.-]*(?:test|repro|spec)\\.[a-z0-9]+|(?:test|repro|check|assertion|probe|suite)s?)\\s+failed|[1-9]\\d*\\s+(?:${CHECK_UNIT}\\s+)?(?:failed|failures?)|(?:failed|failures?)\\s*:\\s*[1-9]\\d*|not\\s+all\\s+(?:[1-9]\\d*\\s+)?${CHECK_UNIT}\\s+passed|(?:[\\w.-]*(?:test|repro|spec)\\.[a-z0-9]+|${CHECK_UNIT}|build|verification)\\s+(?:(?:did|does|has|have|could|can|will|would)\\s+not|didn't|doesn't|hasn't|haven't|couldn't|can't|won't|wouldn't|failed\\s+to|never)\\s+pass(?:ed)?|(?:(?:did|does|has|have|could|can|will|would)\\s+not|didn't|doesn't|hasn't|haven't|couldn't|can't|won't|wouldn't|failed\\s+to|never)\\s+pass(?:ed)?\\s+(?:all\\s+)?(?:(?:the|any)\\s+)?(?:[1-9]\\d*\\s+)?(?:${CHECK_UNIT}|build|verification))\\b`,
  'i',
)

const PASS_RATIO_REGEX = new RegExp(
  `\\b(?:(\\d+)\\s*(?:\\/|\\bof\\b)\\s*([1-9]\\d*)\\s+(?:${CHECK_UNIT}\\s+)?passed|passed\\s+(\\d+)\\s*(?:\\/|\\bof\\b)\\s*([1-9]\\d*)\\s+${CHECK_UNIT})\\b`,
  'gi',
)

const VERIFIED_PASS_SIGNAL_REGEX = new RegExp(
  `\\b(?:all\\s+(?:[1-9]\\d*\\s+)?${CHECK_UNIT}\\s+passed|(?<!\\b(?:0|zero|no|not|never|none\\s+of\\s+the)\\s+)(?:tests?|checks?|probes?|suite|build|verification)\\s+passed|[1-9]\\d*\\s+${CHECK_UNIT}\\s+passed|passed\\s+(?:all\\s+)?(?:[1-9]\\d*\\s+)?${CHECK_UNIT})\\b`,
  'i',
)

const EXECUTED_CHECK_CUE_REGEX =
  /\b(?:(?:ran|executed|tested|probed|fuzzed|verified|after\s+running)\b[\s\S]{0,80}\b(?:tests?|checks?|repros?|scripts?|suites?|probes?|fuzz|cases?|edge\s+cases?|benchmarks?|assertions?)|across\s+[1-9]\d*\s+(?:runs?|tests?|checks?|probes?|cases?|edge\s+cases?|iterations?|benchmarks?))\b/i

function hasPartialPassRatio(text: string): boolean {
  PASS_RATIO_REGEX.lastIndex = 0
  for (const match of text.matchAll(PASS_RATIO_REGEX)) {
    const passed = Number(match[1] ?? match[3])
    const total = Number(match[2] ?? match[4])
    if (Number.isFinite(passed) && Number.isFinite(total) && passed < total) {
      return true
    }
  }
  return false
}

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
  for (const pattern of EXPLICIT_VERDICT_PATTERNS) {
    const match = pattern.exec(summary)
    if (match?.[1]) {
      return match[1].toUpperCase() === 'FALSIFIED' ? 'FALSIFIED' : 'SURVIVED'
    }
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

  if (FALSIFIED_WORD_REGEX.test(sanitized)) {
    return 'FALSIFIED'
  }
  if (hasNegatedSurvived) {
    return 'FALSIFIED'
  }
  if (COUNTEREVIDENCE_FALLBACK_REGEX.test(sanitized) || hasPartialPassRatio(sanitized)) {
    return 'FALSIFIED'
  }
  if (SURVIVED_WORD_REGEX.test(sanitized)) {
    return 'SURVIVED'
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
