const DEFAULT_ERROR_SUMMARY_MAX_CHARS = 280

const HTML_ERROR_PREFIX_PATTERN =
  /^(?:(?:http(?:\/\d(?:\.\d)?)?\s+)?[45]\d{2}\b[^<\n`]{0,80}|[^<\n`]{0,80}\b(?:error|failed|failure|exception|forbidden|unauthorized|denied|blocked|gateway|timeout|unavailable|upstream|provider|exited)\b[^<\n`]{0,60}:\s*)/i

const HTML_DOCTYPE_WITH_TAG_PATTERN =
  /(?<!`)<!doctype\s+html\b[^>]*>[\s\S]*?<(?:html|head|body|title|meta|style|script|div|h1|h2|p|center|main)\b[^>]*>/i

const HTML_OPEN_TO_SECTION_PATTERN =
  /(?<!`)<html\b[^>]*>\s*(?:<!--[\s\S]*?-->\s*)*<(?:head|body)\b[^>]*>/i

const HTML_PAIRED_ROOT_PATTERN = /(?<!`)<html\b[^>]*>[\s\S]*<\/html>(?!`)/i

const HTML_HEAD_TO_BODY_PATTERN =
  /(?<!`)<head\b[^>]*>[\s\S]*<\/head>\s*(?:<!--[\s\S]*?-->\s*)*<body\b[^>]*>/i

const HTML_PAIRED_SECTION_WITH_CHILD_PATTERN =
  /(?<!`)<(head|body)\b[^>]*>[\s\S]*?<(?:title|meta|style|script|svg|h1|h2|p|div|main|center|pre|span)\b[^>]*>[\s\S]*?<\/\1>(?!`)/i

const HTML_CLOSING_DOC_PAIR_PATTERN =
  /(?:<\/[a-z][a-z0-9]*>\s*<\/(?:head|body|html)>(?!`)|(?<!`)<\/head>\s*<body\b[^>]*>)/i

const HTML_PAIRED_BLOCK_TAG_PATTERN = /<(style|script|svg|title)\b[^>]*>[\s\S]*?<\/\1>/i

const HTML_STRUCTURAL_TAG_NAMES = new Set([
  'html',
  'head',
  'body',
  'title',
  'meta',
  'style',
  'script',
  'svg',
  'h1',
  'h2',
  'p',
  'div',
  'main',
  'center',
  'footer',
  'header',
  'section',
  'article',
  'table',
  'form',
])

const FATAL_PROVIDER_ERROR_PATTERNS: readonly RegExp[] = [
  /\b(?:http\s*)?(?:401|402|403|451)\b/i,
  /\bunauthorized\b/i,
  /\binvalid[\s_-]+api[\s_-]*key\b/i,
  /\bauthentication\s+failed\b/i,
  /\baccess\s+denied\b/i,
  /\bforbidden\b/i,
  /\bunable\s+to\s+load\s+site\b/i,
  /\battention\s+required\b/i,
  /\bcloudflare\b/i,
  /\bray\s*id\b/i,
  /\bunsupported\s+(?:country|region|territory)\b/i,
  /\bnot\s+available\s+in\s+your\s+(?:country|region)\b/i,
  /\bregion\s+(?:block|restricted|not\s+supported)\b/i,
  /\bquota\s+(?:exceeded|exhausted)\b/i,
  /\binsufficient_quota\b/i,
  /\bbilling\s+(?:hard\s+limit|inactive|disabled|required)\b/i,
  /\baccount\s+(?:suspended|disabled|deactivated)\b/i,
  /\bmodel[_\s]+not[_\s]+found\b/i,
  /\bdoes\s+not\s+exist\s+or\s+you\s+do\s+not\s+have\s+access\b/i,
  /\b(?:econnrefused|enotfound|eai_again|err_tls|cert_has_expired|self_signed_cert|unable_to_verify_leaf_signature)\b/i,
]

const HTML_ENTITY_MAP: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

export interface SummarizeErrorOptions {
  readonly maxChars?: number
}

function startsLikeHtmlPayload(trimmed: string): boolean {
  if (trimmed.startsWith('<')) {
    return true
  }
  const prefixMatch = HTML_ERROR_PREFIX_PATTERN.exec(trimmed)
  return prefixMatch !== null && trimmed[prefixMatch[0].length] === '<'
}

function hasLeadingHtmlDoctype(trimmed: string): boolean {
  if (/^<!doctype\s+html\b[^>]*>/i.test(trimmed)) {
    return true
  }
  const prefixMatch = HTML_ERROR_PREFIX_PATTERN.exec(trimmed)
  if (prefixMatch === null) {
    return false
  }
  return /^<!doctype\s+html\b[^>]*>/i.test(trimmed.slice(prefixMatch[0].length))
}

function hasHtmlShapedPairedBlock(trimmed: string): boolean {
  if (!startsLikeHtmlPayload(trimmed)) {
    return false
  }
  const blockMatch = HTML_PAIRED_BLOCK_TAG_PATTERN.exec(trimmed)
  if (!blockMatch?.[1]) {
    return false
  }
  const matchedTag = blockMatch[1].toLowerCase()
  const tagPattern = /<([a-z][a-z0-9]*)\b[^>]*>/gi
  let tagMatch: RegExpExecArray | null
  while ((tagMatch = tagPattern.exec(trimmed)) !== null) {
    const tagName = tagMatch[1]?.toLowerCase()
    if (tagName !== undefined && tagName !== matchedTag && HTML_STRUCTURAL_TAG_NAMES.has(tagName)) {
      return true
    }
  }
  return false
}

export function isHtmlErrorPayload(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || !trimmed.includes('<')) {
    return false
  }
  if (hasLeadingHtmlDoctype(trimmed) || HTML_DOCTYPE_WITH_TAG_PATTERN.test(trimmed)) {
    return true
  }
  if (
    HTML_OPEN_TO_SECTION_PATTERN.test(trimmed) ||
    HTML_PAIRED_ROOT_PATTERN.test(trimmed) ||
    HTML_HEAD_TO_BODY_PATTERN.test(trimmed) ||
    HTML_PAIRED_SECTION_WITH_CHILD_PATTERN.test(trimmed) ||
    HTML_CLOSING_DOC_PAIR_PATTERN.test(trimmed)
  ) {
    return true
  }
  return hasHtmlShapedPairedBlock(trimmed)
}

export function isUnfencedHtmlErrorPayload(raw: string): boolean {
  return !raw.includes('```') && isHtmlErrorPayload(raw)
}

export function isFatalProviderError(raw: string): boolean {
  if (raw.trim().length === 0) {
    return false
  }
  if (isHtmlErrorPayload(raw)) {
    return true
  }
  return FATAL_PROVIDER_ERROR_PATTERNS.some((pattern) => pattern.test(raw))
}

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase()
    const mapped = HTML_ENTITY_MAP[lower]
    if (mapped !== undefined) {
      return mapped
    }
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16)
      return Number.isFinite(code) && code >= 0x20 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10)
      return Number.isFinite(code) && code >= 0x20 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match
    }
    return match
  })
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function truncateSingleLine(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return ''
  }
  if (text.length <= maxChars) {
    return text
  }
  if (maxChars <= 3) {
    return text.slice(0, maxChars)
  }
  return `${text.slice(0, maxChars - 3).trimEnd()}...`
}

function extractFirstTagText(html: string, tagName: string): string | null {
  const pattern = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i')
  const match = pattern.exec(html)
  if (!match?.[1]) {
    return null
  }
  const stripped = collapseWhitespace(decodeHtmlEntities(match[1].replace(/<[^>]+>/g, ' ')))
  return stripped.length > 0 ? stripped : null
}

function extractHttpStatus(text: string): string | null {
  const patterns: readonly RegExp[] = [
    /\bHTTP(?:\/\d(?:\.\d)?)?\s+([45]\d{2})(?:\s+([A-Za-z][A-Za-z\s-]{1,32}))?/i,
    /\bstatus(?:\s+code)?[:=\s]+([45]\d{2})\b/i,
    /\berror(?:\s+code)?[:\s]+([45]\d{2}|10\d{2})\b/i,
    /^\s*(?:error:\s*)?([45]\d{2})\b(?:\s+([A-Za-z][A-Za-z\s-]{1,32}))?/i,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match?.[1]) {
      const code = match[1]
      const label = match[2]?.trim()
      if (label !== undefined && label.length > 0 && !/^doctype$/i.test(label)) {
        return `HTTP ${code} ${collapseWhitespace(label)}`
      }
      return `HTTP ${code}`
    }
  }
  return null
}

function extractRayOrRequestId(text: string): string | null {
  const rayMatch =
    /\b(?:cloudflare\s+)?(?:ray\s*id|cf-ray)\b[\s:="'>]*([0-9a-f]{8,32}(?:-[A-Z]{3})?)/i.exec(text)
  if (rayMatch?.[1]) {
    return `Ray ID: ${rayMatch[1]}`
  }
  const reqMatch = /\b(?:request[\s_-]*id|trace[\s_-]*id)\b[\s:="'>]*([A-Za-z0-9_-]{6,64})/i.exec(
    text,
  )
  if (reqMatch?.[1]) {
    return `Request ID: ${reqMatch[1]}`
  }
  return null
}

function stripHtmlBlocksAndTags(html: string): string {
  const withoutHeavyBlocks = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, ' ')
  return collapseWhitespace(decodeHtmlEntities(withoutHeavyBlocks.replace(/<[^>]+>/g, ' ')))
}

function appendTraceIdWithinBudget(base: string, traceId: string, maxChars: number): string {
  const suffix = ` (${traceId})`
  if (base.slice(0, maxChars).toLowerCase().includes(traceId.toLowerCase())) {
    return truncateSingleLine(base, maxChars)
  }
  const allowedBase = Math.max(24, maxChars - suffix.length)
  return `${truncateSingleLine(base, allowedBase)}${suffix}`
}

function summarizeHtmlError(raw: string, maxChars: number): string {
  const firstTagIndex = raw.search(/<!doctype\s+html|<[a-z][^>]*>/i)
  const rawPrefix = firstTagIndex > 0 ? collapseWhitespace(raw.slice(0, firstTagIndex)) : ''
  const htmlPortion = firstTagIndex >= 0 ? raw.slice(firstTagIndex) : raw

  const title = extractFirstTagText(htmlPortion, 'title')
  const h1 = extractFirstTagText(htmlPortion, 'h1')
  const h2 = extractFirstTagText(htmlPortion, 'h2')
  const status =
    extractHttpStatus(rawPrefix) ??
    extractHttpStatus(h1 ?? '') ??
    extractHttpStatus(title ?? '') ??
    extractHttpStatus(htmlPortion)
  const paragraph = extractFirstTagText(htmlPortion, 'p')
  const bodyPlain = stripHtmlBlocksAndTags(htmlPortion)
  const traceId = extractRayOrRequestId(raw)

  const parts: string[] = []

  // Preserve informative non-HTML prefix when it adds context beyond just the status code
  const cleanedPrefix = rawPrefix.replace(/[:\s-]+$/, '').trim()
  if (cleanedPrefix.length > 0 && cleanedPrefix.length <= 80) {
    if (
      status !== null &&
      new RegExp(`\\b${status.replace(/^HTTP\s+/, '')}\\b`).test(cleanedPrefix)
    ) {
      parts.push(cleanedPrefix)
    } else if (status !== null) {
      parts.push(`${cleanedPrefix} (${status})`)
    } else {
      parts.push(cleanedPrefix)
    }
  } else if (status !== null) {
    parts.push(status)
  } else {
    parts.push('Upstream HTML error')
  }

  const headline = h1 ?? title ?? h2
  if (headline !== null && !parts.some((p) => p.toLowerCase().includes(headline.toLowerCase()))) {
    parts.push(headline)
  }

  const secondaryTitle =
    title !== null &&
    headline !== null &&
    title.toLowerCase() !== headline.toLowerCase() &&
    !headline.toLowerCase().includes(title.toLowerCase()) &&
    !title.toLowerCase().includes(headline.toLowerCase())
      ? title
      : null
  if (secondaryTitle !== null) {
    parts.push(secondaryTitle)
  }

  const detailCandidate = paragraph ?? (headline === null ? bodyPlain : null)
  if (
    detailCandidate !== null &&
    detailCandidate.length > 0 &&
    !parts.some((p) => p.toLowerCase().includes(detailCandidate.toLowerCase()))
  ) {
    const snippetBudget = Math.max(40, Math.floor(maxChars * 0.45))
    parts.push(truncateSingleLine(detailCandidate, snippetBudget))
  }

  let summary = parts.join(' — ')
  if (traceId !== null) {
    summary = appendTraceIdWithinBudget(summary, traceId, maxChars)
  }

  return truncateSingleLine(summary, maxChars)
}

/**
 * Sanitizes raw provider/driver error text into a concise, readable single-line summary.
 *
 * - Plain short error strings are returned intact (with whitespace collapsed to a single line).
 * - Verbose HTML error pages (e.g., Cloudflare/OpenAI WAF pages with `<style>`/`<svg>`) are
 *   stripped of markup and condensed to status + heading/title + concise detail + Ray/Request ID.
 * - Oversized non-HTML bodies are collapsed and truncated cleanly within `maxChars`.
 */
export function summarizeErrorMessage(raw: string, options: SummarizeErrorOptions = {}): string {
  const maxChars = options.maxChars ?? DEFAULT_ERROR_SUMMARY_MAX_CHARS
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return ''
  }

  if (isHtmlErrorPayload(trimmed)) {
    return summarizeHtmlError(trimmed, maxChars)
  }

  const collapsed = collapseWhitespace(trimmed)
  if (collapsed.length <= maxChars) {
    return collapsed
  }

  const traceId = extractRayOrRequestId(collapsed)
  if (traceId !== null) {
    return appendTraceIdWithinBudget(collapsed, traceId, maxChars)
  }

  return truncateSingleLine(collapsed, maxChars)
}
