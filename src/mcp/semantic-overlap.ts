/**
 * Lightweight, deterministic paraphrase / semantic overlap and key-target extractor
 * for the Diversity Contract. Uses normalized stemming, curated synonym canonicalization,
 * and file-path / code-identifier extraction with zero external LLM calls.
 */

const SEMANTIC_STOPWORDS: ReadonlySet<string> = new Set([
  'a',
  'about',
  'across',
  'after',
  'all',
  'allow',
  'also',
  'an',
  'and',
  'angle',
  'any',
  'approach',
  'are',
  'around',
  'as',
  'at',
  'avoid',
  'based',
  'be',
  'before',
  'between',
  'branch',
  'but',
  'by',
  'can',
  'candidate',
  'could',
  'do',
  'does',
  'each',
  'enable',
  'ensure',
  'exploration',
  'explore',
  'for',
  'from',
  'get',
  'handle',
  'has',
  'have',
  'how',
  'hypothesis',
  'if',
  'in',
  'instead',
  'into',
  'investigate',
  'is',
  'it',
  'its',
  'less',
  'make',
  'may',
  'method',
  'more',
  'must',
  'new',
  'no',
  'not',
  'of',
  'on',
  'only',
  'onto',
  'option',
  'or',
  'our',
  'out',
  'over',
  'prevent',
  'same',
  'set',
  'should',
  'so',
  'solution',
  'some',
  'strategy',
  'support',
  'technique',
  'than',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'this',
  'those',
  'through',
  'to',
  'track',
  'try',
  'under',
  'up',
  'use',
  'using',
  'variant',
  'via',
  'way',
  'we',
  'when',
  'where',
  'which',
  'while',
  'will',
  'with',
  'within',
  'without',
  'would',
])

const SYNONYM_CANONICAL_MAP: Readonly<Record<string, string>> = {
  // Fix / remediation
  fix: 'fix',
  resolv: 'fix',
  repair: 'fix',
  patch: 'fix',
  remediat: 'fix',
  mitigat: 'fix',
  correct: 'fix',
  // Removal / deletion
  remov: 'remove',
  delet: 'remove',
  eliminat: 'remove',
  drop: 'remove',
  strip: 'remove',
  clear: 'remove',
  clean: 'remove',
  cleanup: 'remove',
  // Eviction / expiration / invalidation
  evict: 'evict',
  expir: 'evict',
  prun: 'evict',
  purg: 'evict',
  invalidat: 'evict',
  flush: 'evict',
  sweep: 'evict',
  reclaim: 'evict',
  // Stale / old
  stal: 'stale',
  old: 'stale',
  obsolet: 'stale',
  outdat: 'stale',
  unused: 'stale',
  orphan: 'stale',
  idle: 'stale',
  // Memory / resource leaks
  memory: 'memory',
  ram: 'memory',
  heap: 'memory',
  leak: 'leak',
  bloat: 'leak',
  exhaust: 'leak',
  oom: 'leak',
  unbounded: 'leak',
  // Cache / memoization
  cach: 'cache',
  memoiz: 'cache',
  memo: 'cache',
  // Entries / items
  entry: 'entry',
  item: 'entry',
  record: 'entry',
  element: 'entry',
  object: 'entry',
  // Speed / latency / reduction
  reduc: 'reduce',
  lower: 'reduce',
  decreas: 'reduce',
  minimiz: 'reduce',
  cut: 'reduce',
  shrink: 'reduce',
  trim: 'reduce',
  increas: 'improve',
  rais: 'improve',
  boost: 'improve',
  maximiz: 'improve',
  improv: 'improve',
  enhanc: 'improve',
  optimiz: 'improve',
  optimis: 'improve',
  accelerat: 'speed',
  speed: 'speed',
  fast: 'speed',
  quick: 'speed',
  latency: 'latency',
  delay: 'latency',
  slow: 'latency',
  lag: 'latency',
  overhead: 'latency',
  // Replacement / migration
  replac: 'replace',
  swap: 'replace',
  switch: 'replace',
  substitut: 'replace',
  migrat: 'replace',
  // Concurrency / synchronization / async
  lock: 'lock',
  mutex: 'lock',
  semaphor: 'lock',
  synchroniz: 'lock',
  synchronis: 'lock',
  async: 'async',
  asynchron: 'async',
  nonblock: 'async',
  concurr: 'async',
  parallel: 'async',
  // Retries / backoff
  retry: 'retry',
  backoff: 'retry',
  reconnect: 'retry',
  // Throttling / rate limiting
  throttl: 'throttle',
  ratelimit: 'throttle',
  debounc: 'throttle',
  // Batching / buffering
  batch: 'batch',
  bulk: 'batch',
  coalesc: 'batch',
  buffer: 'batch',
  // Streaming / incremental
  stream: 'stream',
  chunk: 'stream',
  incremental: 'stream',
  // Compression / compaction
  compress: 'compress',
  compact: 'compress',
  deflat: 'compress',
  // Deduplication
  dedup: 'dedup',
  deduplicat: 'dedup',
  // Validation / verification
  validat: 'validate',
  verify: 'validate',
  check: 'validate',
  assert: 'validate',
  guard: 'validate',
  // Parsing / serialization
  pars: 'parse',
  deserializ: 'parse',
  deserialis: 'parse',
  decod: 'parse',
  unmarshal: 'parse',
  serializ: 'serialize',
  serialis: 'serialize',
  encod: 'serialize',
  marshal: 'serialize',
  // Failures / hangs / crashes
  crash: 'crash',
  panic: 'crash',
  abort: 'crash',
  exception: 'crash',
  throw: 'crash',
  timeout: 'hang',
  hang: 'hang',
  deadlock: 'hang',
  stall: 'hang',
  freez: 'hang',
  bug: 'bug',
  defect: 'bug',
  fault: 'bug',
  issue: 'bug',
  error: 'bug',
  failur: 'bug',
  // Refactoring / restructuring
  refactor: 'refactor',
  restructur: 'refactor',
  rewrit: 'refactor',
  reorganiz: 'refactor',
  reorganis: 'refactor',
  // Indexing / sharding / merging
  index: 'index',
  lookup: 'index',
  hash: 'index',
  split: 'shard',
  partition: 'shard',
  shard: 'shard',
  merg: 'merge',
  combin: 'merge',
  consolidat: 'merge',
  unify: 'merge',
  // Queueing
  queu: 'queue',
  fifo: 'queue',
  backlog: 'queue',
  // Allocation
  allocat: 'alloc',
  malloc: 'alloc',
}

const FILE_EXTENSION_PATTERN =
  'ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|rb|php|c|cc|cpp|h|hpp|cs|sql|json|yaml|yml|toml|md|sh|bash|zsh|css|scss|html|xml|proto|graphql'

const FILE_PATH_REGEX = new RegExp(
  `(?:^|[\\s(\`'"\\[{,])((?:\\.{0,2}\\/)?(?:[A-Za-z0-9_.-]+\\/)*[A-Za-z0-9_.-]+\\.(?:${FILE_EXTENSION_PATTERN}))(?=$|[\\s)\`'"\\]},:;!?])`,
  'gi',
)

const BACKTICK_IDENTIFIER_REGEX = /`([A-Za-z_][A-Za-z0-9_./:-]{2,})`/g
const CAMEL_OR_PASCAL_IDENTIFIER_REGEX =
  /\b([a-z][a-z0-9]*[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*)\b/g
const SNAKE_IDENTIFIER_REGEX = /\b([A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+)\b/g

function splitIdentifierWords(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
}

export function stemSemanticToken(rawToken: string): string {
  let token = rawToken.toLowerCase()
  if (token.length <= 3) {
    return token
  }

  if (token.length > 6 && token.endsWith('ations')) {
    token = token.slice(0, -4)
  } else if (token.length > 5 && token.endsWith('ation')) {
    token = token.slice(0, -3)
  } else if (token.length > 5 && token.endsWith('ition')) {
    token = token.slice(0, -3)
  } else if (token.length > 5 && token.endsWith('tions')) {
    token = token.slice(0, -4)
  } else if (token.length > 5 && token.endsWith('tion')) {
    token = token.slice(0, -3)
  } else if (token.length > 5 && token.endsWith('ments')) {
    token = token.slice(0, -5)
  } else if (token.length > 5 && token.endsWith('ment')) {
    token = token.slice(0, -4)
  } else if (token.length > 5 && token.endsWith('ness')) {
    token = token.slice(0, -4)
  } else if (token.length > 4 && token.endsWith('ies')) {
    token = `${token.slice(0, -3)}y`
  } else if (token.length > 4 && token.endsWith('ied')) {
    token = `${token.slice(0, -3)}y`
  } else if (token.length > 4 && token.endsWith('ing')) {
    token = token.slice(0, -3)
  } else if (token.length > 4 && token.endsWith('ed')) {
    token = token.slice(0, -2)
  } else if (token.length > 5 && (token.endsWith('ers') || token.endsWith('ors'))) {
    token = token.slice(0, -3)
  } else if (token.length > 5 && (token.endsWith('er') || token.endsWith('or'))) {
    token = token.slice(0, -2)
  } else if (token.length > 4 && token.endsWith('ly')) {
    token = token.slice(0, -2)
  } else if (
    token.length > 4 &&
    (token.endsWith('shes') ||
      token.endsWith('tches') ||
      token.endsWith('sses') ||
      token.endsWith('xes') ||
      token.endsWith('zes'))
  ) {
    token = token.slice(0, -2)
  } else if (
    token.length > 3 &&
    token.endsWith('s') &&
    !token.endsWith('ss') &&
    !token.endsWith('us') &&
    !token.endsWith('is')
  ) {
    token = token.slice(0, -1)
  }

  // Collapse double trailing consonant after -ing/-ed (e.g. "caching" -> "cach", "running" -> "run", "mapping" -> "map")
  if (token.length > 3) {
    const last = token[token.length - 1]
    const prev = token[token.length - 2]
    if (last !== undefined && last === prev && !'slz'.includes(last)) {
      token = token.slice(0, -1)
    }
  }

  // Strip trailing silent 'e' on stems > 3 chars so "cache"/"caching" -> "cach", "evict"/"evicting", "expire"/"expiring" -> "expir"
  if (token.length > 3 && token.endsWith('e') && !token.endsWith('ee')) {
    token = token.slice(0, -1)
  }

  return token
}

export function canonicalizeSemanticToken(rawToken: string): string {
  const lower = rawToken.toLowerCase()
  const direct = SYNONYM_CANONICAL_MAP[lower]
  if (direct !== undefined) {
    return direct
  }
  const stemmed = stemSemanticToken(lower)
  return SYNONYM_CANONICAL_MAP[stemmed] ?? stemmed
}

/**
 * Extracts normalized file paths and concrete code identifiers (backticked, camelCase,
 * PascalCase, snake_case) from text for targeted duplicate-mechanism detection.
 */
export function extractKeyTargets(text: string): ReadonlySet<string> {
  const targets = new Set<string>()

  FILE_PATH_REGEX.lastIndex = 0
  for (const match of text.matchAll(FILE_PATH_REGEX)) {
    const raw = match[1]?.replace(/^\.\//, '').toLowerCase()
    if (raw && raw.length >= 3) {
      targets.add(raw)
    }
  }

  BACKTICK_IDENTIFIER_REGEX.lastIndex = 0
  for (const match of text.matchAll(BACKTICK_IDENTIFIER_REGEX)) {
    const raw = match[1]?.trim().replace(/^\.\//, '').toLowerCase()
    if (raw && raw.length >= 3 && !SEMANTIC_STOPWORDS.has(raw)) {
      targets.add(raw)
    }
  }

  CAMEL_OR_PASCAL_IDENTIFIER_REGEX.lastIndex = 0
  for (const match of text.matchAll(CAMEL_OR_PASCAL_IDENTIFIER_REGEX)) {
    const raw = match[1]
    if (raw && raw.length >= 5) {
      targets.add(raw.toLowerCase())
    }
  }

  SNAKE_IDENTIFIER_REGEX.lastIndex = 0
  for (const match of text.matchAll(SNAKE_IDENTIFIER_REGEX)) {
    const raw = match[1]
    if (raw && raw.length >= 4) {
      targets.add(raw.toLowerCase())
    }
  }

  return targets
}

function stripFilePathsFromText(text: string): string {
  FILE_PATH_REGEX.lastIndex = 0
  return text.replace(FILE_PATH_REGEX, ' ')
}

function stripExcludedTargetsFromText(text: string, excludeTargets: ReadonlySet<string>): string {
  if (excludeTargets.size === 0) {
    return text
  }
  let result = text

  BACKTICK_IDENTIFIER_REGEX.lastIndex = 0
  result = result.replace(BACKTICK_IDENTIFIER_REGEX, (full, captured: string) => {
    const normalized = captured.trim().replace(/^\.\//, '').toLowerCase()
    return excludeTargets.has(normalized) ? ' ' : full
  })

  FILE_PATH_REGEX.lastIndex = 0
  result = result.replace(FILE_PATH_REGEX, (full, captured: string) => {
    const normalized = captured.replace(/^\.\//, '').toLowerCase()
    return excludeTargets.has(normalized) ? ' ' : full
  })

  CAMEL_OR_PASCAL_IDENTIFIER_REGEX.lastIndex = 0
  result = result.replace(CAMEL_OR_PASCAL_IDENTIFIER_REGEX, (full, captured: string) =>
    excludeTargets.has(captured.toLowerCase()) ? ' ' : full,
  )

  SNAKE_IDENTIFIER_REGEX.lastIndex = 0
  result = result.replace(SNAKE_IDENTIFIER_REGEX, (full, captured: string) =>
    excludeTargets.has(captured.toLowerCase()) ? ' ' : full,
  )

  return result
}

/**
 * Tokenizes free-form text into canonicalized semantic tokens (stem + synonym normalized,
 * camelCase/snake_case split, filler stopwords filtered).
 */
export function tokenizeForSemanticSimilarity(
  text: string,
  options: {
    readonly excludeFilePaths?: boolean
    readonly excludeTargets?: ReadonlySet<string>
  } = {},
): ReadonlySet<string> {
  let source =
    options.excludeTargets !== undefined && options.excludeTargets.size > 0
      ? stripExcludedTargetsFromText(text, options.excludeTargets)
      : text
  if (options.excludeFilePaths === true) {
    source = stripFilePathsFromText(source)
  }
  const expanded = splitIdentifierWords(source)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

  if (expanded.length === 0) {
    return new Set()
  }

  const rawTokens = expanded.split(' ').filter((token) => token.length > 0)
  const canonical: string[] = []
  for (const token of rawTokens) {
    if (SEMANTIC_STOPWORDS.has(token)) {
      continue
    }
    const mapped = canonicalizeSemanticToken(token)
    if (mapped.length > 0 && !SEMANTIC_STOPWORDS.has(mapped)) {
      canonical.push(mapped)
    }
  }

  return new Set(canonical)
}

function setIntersection(a: ReadonlySet<string>, b: ReadonlySet<string>): string[] {
  const shared: string[] = []
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a]
  for (const item of smaller) {
    if (larger.has(item)) {
      shared.push(item)
    }
  }
  shared.sort()
  return shared
}

function semanticJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) {
    return 0
  }
  const shared = setIntersection(a, b).length
  const union = a.size + b.size - shared
  return union === 0 ? 0 : shared / union
}

export interface SemanticOverlapThresholds {
  readonly semanticHypothesisJaccardMax: number
  readonly semanticCombinedJaccardMax: number
  readonly sharedTargetSemanticRejectMin: number
  readonly semanticWarningMin: number
}

export const DEFAULT_SEMANTIC_OVERLAP_THRESHOLDS: SemanticOverlapThresholds = {
  semanticHypothesisJaccardMax: 0.7,
  semanticCombinedJaccardMax: 0.65,
  sharedTargetSemanticRejectMin: 0.35,
  semanticWarningMin: 0.45,
}

export interface SemanticPairAssessment {
  readonly level: 'reject' | 'warn'
  readonly matchKind: 'semantic' | 'shared_target_semantic'
  readonly field: 'hypothesis' | 'combined'
  readonly similarity: number
  readonly threshold: number
  readonly sharedTargets: readonly string[]
}

/**
 * Evaluates semantic / paraphrase overlap between two `(hypothesis, angle)` specs using
 * normalized stem/synonym tokens and shared key file/identifier targets.
 *
 * Designed to avoid brittle false positives:
 * - Two genuinely distinct mechanisms touching the same file yield near-zero mechanism
 *   similarity (file path literals are stripped when measuring mechanism similarity) and
 *   are never rejected.
 * - Paraphrased duplicates targeting the same files/identifiers or using synonymous
 *   phrasing for the same mechanism are rejected cleanly or surfaced as warnings.
 */
export function assessSemanticPairOverlap(
  a: { readonly hypothesis: string; readonly angle: string },
  b: { readonly hypothesis: string; readonly angle: string },
  thresholds: SemanticOverlapThresholds = DEFAULT_SEMANTIC_OVERLAP_THRESHOLDS,
): SemanticPairAssessment | null {
  const combinedTextA = `${a.hypothesis} ${a.angle}`
  const combinedTextB = `${b.hypothesis} ${b.angle}`

  const targetsA = extractKeyTargets(combinedTextA)
  const targetsB = extractKeyTargets(combinedTextB)
  const sharedTargets = setIntersection(targetsA, targetsB)
  const sharedTargetSet = new Set(sharedTargets)

  // Exclude shared file paths and shared multi-word identifiers (camelCase/PascalCase/snake_case)
  // so repeating a target symbol like `validateSpawnDiversity` or `reconcile_store_events`
  // does not inflate semantic similarity for genuinely distinct mechanisms.
  const hypTokensA = tokenizeForSemanticSimilarity(a.hypothesis, {
    excludeTargets: sharedTargetSet,
  })
  const hypTokensB = tokenizeForSemanticSimilarity(b.hypothesis, {
    excludeTargets: sharedTargetSet,
  })
  const hypSim = semanticJaccard(hypTokensA, hypTokensB)

  const combinedTokensA = tokenizeForSemanticSimilarity(combinedTextA, {
    excludeTargets: sharedTargetSet,
  })
  const combinedTokensB = tokenizeForSemanticSimilarity(combinedTextB, {
    excludeTargets: sharedTargetSet,
  })
  const combinedSim = semanticJaccard(combinedTokensA, combinedTokensB)

  // Strip literal file paths and shared identifier targets when assessing shared-target
  // mechanism overlap so two genuinely different approaches touching the same file or symbol
  // (e.g. SIMD vs streaming on src/parser.ts, or caching vs sharding on validateSpawnDiversity)
  // are never penalized merely for repeating the target name.
  const mechTokensA = tokenizeForSemanticSimilarity(combinedTextA, {
    excludeFilePaths: true,
    excludeTargets: sharedTargetSet,
  })
  const mechTokensB = tokenizeForSemanticSimilarity(combinedTextB, {
    excludeFilePaths: true,
    excludeTargets: sharedTargetSet,
  })
  const mechSim = semanticJaccard(mechTokensA, mechTokensB)

  // Require at least 2 semantic tokens on each side before rejecting purely on semantic stems
  const hasEnoughHypSignal = hypTokensA.size >= 2 && hypTokensB.size >= 2
  const hasEnoughCombinedSignal = combinedTokensA.size >= 3 && combinedTokensB.size >= 3
  const hasEnoughMechSignal = mechTokensA.size >= 2 && mechTokensB.size >= 2

  if (hasEnoughHypSignal && hypSim >= thresholds.semanticHypothesisJaccardMax) {
    return {
      level: 'reject',
      matchKind: sharedTargets.length > 0 ? 'shared_target_semantic' : 'semantic',
      field: 'hypothesis',
      similarity: hypSim,
      threshold: thresholds.semanticHypothesisJaccardMax,
      sharedTargets,
    }
  }

  if (hasEnoughCombinedSignal && combinedSim >= thresholds.semanticCombinedJaccardMax) {
    return {
      level: 'reject',
      matchKind: sharedTargets.length > 0 ? 'shared_target_semantic' : 'semantic',
      field: 'combined',
      similarity: combinedSim,
      threshold: thresholds.semanticCombinedJaccardMax,
      sharedTargets,
    }
  }

  if (
    sharedTargets.length > 0 &&
    hasEnoughMechSignal &&
    mechSim >= thresholds.sharedTargetSemanticRejectMin
  ) {
    return {
      level: 'reject',
      matchKind: 'shared_target_semantic',
      field: 'combined',
      similarity: mechSim,
      threshold: thresholds.sharedTargetSemanticRejectMin,
      sharedTargets,
    }
  }

  if (hasEnoughHypSignal && hypSim >= thresholds.semanticWarningMin) {
    return {
      level: 'warn',
      matchKind: sharedTargets.length > 0 ? 'shared_target_semantic' : 'semantic',
      field: 'hypothesis',
      similarity: hypSim,
      threshold: thresholds.semanticWarningMin,
      sharedTargets,
    }
  }

  if (hasEnoughCombinedSignal && combinedSim >= thresholds.semanticWarningMin) {
    return {
      level: 'warn',
      matchKind: sharedTargets.length > 0 ? 'shared_target_semantic' : 'semantic',
      field: 'combined',
      similarity: combinedSim,
      threshold: thresholds.semanticWarningMin,
      sharedTargets,
    }
  }

  if (sharedTargets.length > 0 && hasEnoughMechSignal && mechSim >= 0.2) {
    return {
      level: 'warn',
      matchKind: 'shared_target_semantic',
      field: 'combined',
      similarity: mechSim,
      threshold: 0.2,
      sharedTargets,
    }
  }

  return null
}
