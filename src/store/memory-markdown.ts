import {
  DEFAULT_MAX_ENTRY_TEXT_CHARS,
  DEFAULT_MAX_PROMPT_DEAD_ENDS,
  DEFAULT_MAX_PROMPT_INVARIANTS,
  DEFAULT_MAX_PROMPT_MEMORY_CHARS,
  computeProjectFileHashes,
  type FormatProjectMemoryPromptOptions,
  type LoadedProjectMemory,
  type ProjectMemoryDeadEndEntry,
  type ProjectMemoryDocument,
  type ProjectMemoryEntry,
  type ProjectMemoryEntryKind,
  type ProjectMemoryInvariantEntry,
  type ProjectMemoryStatus,
} from '@/store/memory'
import { nowIso, type Clock } from '@/store/types'
import { normalizeBranchPaths } from '@/workspace/paths'

function collapseInlineText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function normalizeOptionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function truncateInline(text: string, maxChars: number): string {
  const clean = collapseInlineText(text)
  if (maxChars <= 0) {
    return ''
  }
  if (clean.length <= maxChars) {
    return clean
  }
  if (maxChars <= 1) {
    return clean.slice(0, maxChars)
  }
  return `${clean.slice(0, maxChars - 1)}…`
}

function formatCodeList(values: readonly string[]): string {
  return values.map((item) => `\`${item}\``).join(', ')
}

function parseInlineCodeList(raw: string): string[] | undefined {
  const tokens = raw
    .split(',')
    .map((part) =>
      part
        .trim()
        .replace(/^`+|`+$/g, '')
        .trim(),
    )
    .filter((part) => part.length > 0)
  if (tokens.length === 0) {
    return undefined
  }
  const normalized = normalizeBranchPaths(tokens)
  return normalized.length > 0 ? normalized : undefined
}

function formatEntryMetadataLine(entry: Pick<ProjectMemoryEntry, 'runId' | 'createdAt'>): string {
  return `- **Run:** \`${entry.runId}\` · **Recorded:** \`${entry.createdAt}\``
}

/**
 * Renders the human-readable, human-editable `.sprawl/memory.md` projection
 * from a schema-versioned `ProjectMemoryDocument`.
 */
export function renderProjectMemoryMarkdown(doc: ProjectMemoryDocument): string {
  const invariants = doc.entries.filter(
    (entry): entry is ProjectMemoryInvariantEntry => entry.kind === 'invariant',
  )
  const activeDeadEnds = doc.entries.filter(
    (entry): entry is ProjectMemoryDeadEndEntry =>
      entry.kind === 'dead_end' && entry.status === 'active',
  )
  const expiredDeadEnds = doc.entries.filter(
    (entry): entry is ProjectMemoryDeadEndEntry =>
      entry.kind === 'dead_end' && entry.status === 'expired',
  )

  const lines: string[] = [
    '# Sprawl Project Memory',
    '',
    '<!-- Managed by sprawl alongside .sprawl/memory.json. Edit entries or delete sections below to curate project memory. -->',
    '',
    '## Invariants',
  ]

  if (invariants.length === 0) {
    lines.push('', '_None recorded._')
  } else {
    for (const inv of invariants) {
      lines.push('', `### [${inv.id}] ${collapseInlineText(inv.summary)}`)
      if (inv.evidence !== undefined) {
        lines.push(`- **Evidence:** ${collapseInlineText(inv.evidence)}`)
      }
      if (inv.paths !== undefined && inv.paths.length > 0) {
        lines.push(`- **Paths:** ${formatCodeList(inv.paths)}`)
      }
      lines.push(formatEntryMetadataLine(inv))
    }
  }

  lines.push('', '## Dead Ends')

  if (activeDeadEnds.length === 0) {
    lines.push('', '_None recorded._')
  } else {
    for (const deadEnd of activeDeadEnds) {
      lines.push('', `### [${deadEnd.id}] ${collapseInlineText(deadEnd.hypothesis)}`)
      lines.push(`- **Root Cause:** ${collapseInlineText(deadEnd.rootCause)}`)
      if (deadEnd.evidence !== undefined) {
        lines.push(`- **Evidence:** ${collapseInlineText(deadEnd.evidence)}`)
      }
      if (deadEnd.reopenIf !== undefined) {
        lines.push(`- **Reopen If:** ${collapseInlineText(deadEnd.reopenIf)}`)
      }
      if (deadEnd.paths !== undefined && deadEnd.paths.length > 0) {
        lines.push(`- **Paths:** ${formatCodeList(deadEnd.paths)}`)
      }
      if (deadEnd.baseCommit !== undefined && deadEnd.baseCommit !== null) {
        lines.push(`- **Base Commit:** \`${deadEnd.baseCommit}\``)
      }
      lines.push(formatEntryMetadataLine(deadEnd))
    }
  }

  if (expiredDeadEnds.length > 0) {
    lines.push('', '## Expired Dead Ends')
    for (const deadEnd of expiredDeadEnds) {
      lines.push('', `### [${deadEnd.id}] ${collapseInlineText(deadEnd.hypothesis)}`)
      lines.push(`- **Root Cause:** ${collapseInlineText(deadEnd.rootCause)}`)
      if (deadEnd.expiredAt !== undefined || deadEnd.expiredReason !== undefined) {
        const atPart = deadEnd.expiredAt !== undefined ? `\`${deadEnd.expiredAt}\`` : 'unknown'
        const reasonPart =
          deadEnd.expiredReason !== undefined
            ? ` — ${collapseInlineText(deadEnd.expiredReason)}`
            : ''
        lines.push(`- **Expired:** ${atPart}${reasonPart}`)
      }
      if (deadEnd.evidence !== undefined) {
        lines.push(`- **Evidence:** ${collapseInlineText(deadEnd.evidence)}`)
      }
      if (deadEnd.reopenIf !== undefined) {
        lines.push(`- **Reopen If:** ${collapseInlineText(deadEnd.reopenIf)}`)
      }
      if (deadEnd.paths !== undefined && deadEnd.paths.length > 0) {
        lines.push(`- **Paths:** ${formatCodeList(deadEnd.paths)}`)
      }
      if (deadEnd.baseCommit !== undefined && deadEnd.baseCommit !== null) {
        lines.push(`- **Base Commit:** \`${deadEnd.baseCommit}\``)
      }
      lines.push(formatEntryMetadataLine(deadEnd))
    }
  }

  lines.push('')
  return lines.join('\n')
}

interface ParsedMarkdownBlock {
  readonly section: 'invariants' | 'dead_ends' | 'expired_dead_ends'
  readonly id?: string
  readonly title: string
  readonly fields: ReadonlyMap<string, string>
}

function parseMarkdownField(
  line: string,
): { readonly label: string; readonly value: string } | null {
  const match = /^-\s+\*\*([^*]+?):\*\*\s*(.+)$/.exec(line.trim())
  if (match?.[1] && match[2]) {
    return {
      label: match[1].trim().toLowerCase(),
      value: match[2].trim(),
    }
  }
  return null
}

function parseMarkdownBlocks(markdown: string): ParsedMarkdownBlock[] {
  const blocks: ParsedMarkdownBlock[] = []
  let section: ParsedMarkdownBlock['section'] | null = null
  let current: {
    readonly section: ParsedMarkdownBlock['section']
    readonly id?: string
    readonly title: string
    readonly fields: Map<string, string>
  } | null = null

  const flush = (): void => {
    if (current !== null) {
      blocks.push(current)
      current = null
    }
  }

  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (trimmed.length === 0 || trimmed.startsWith('<!--') || trimmed === '_None recorded._') {
      continue
    }

    const h2 = /^##\s+(.+)$/.exec(trimmed)
    if (h2?.[1]) {
      flush()
      const heading = h2[1].trim().toLowerCase()
      if (heading === 'invariants') {
        section = 'invariants'
      } else if (heading === 'dead ends') {
        section = 'dead_ends'
      } else if (heading === 'expired dead ends') {
        section = 'expired_dead_ends'
      } else {
        section = null
      }
      continue
    }

    if (section === null) {
      continue
    }

    const h3 = /^###\s+(?:\[([^\]]+)\]\s+)?(.+)$/.exec(trimmed)
    if (h3?.[2]) {
      flush()
      const parsedId = h3[1]?.trim()
      current = {
        section,
        ...(parsedId && parsedId.length > 0 ? { id: parsedId } : {}),
        title: h3[2].trim(),
        fields: new Map<string, string>(),
      }
      continue
    }

    if (current !== null) {
      const field = parseMarkdownField(trimmed)
      if (field !== null) {
        current.fields.set(field.label, field.value)
      }
      continue
    }

    const plainBullet = /^-\s+(?!\*\*[^*]+:\*\*)(.+)$/.exec(trimmed)
    if (plainBullet?.[1]) {
      blocks.push({
        section,
        title: plainBullet[1].trim(),
        fields: new Map<string, string>(),
      })
    }
  }

  flush()
  return blocks
}

function sameStringArray(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) {
    return false
  }
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) {
      return false
    }
  }
  return true
}

/**
 * Reconciles human edits in `.sprawl/memory.md` back into structured entries while
 * preserving untouched metadata (`fileHashes`, `baseCommit`, `runId`, `createdAt`).
 */
export function parseProjectMemoryMarkdown(params: {
  readonly markdown: string
  readonly existingEntries: readonly ProjectMemoryEntry[]
  readonly rootPath: string
  readonly generateId: (kind: ProjectMemoryEntryKind, usedIds: ReadonlySet<string>) => string
  readonly clock?: Clock
}): ProjectMemoryEntry[] {
  const now = nowIso(params.clock)
  const existingById = new Map<string, ProjectMemoryEntry>()
  const usedIds = new Set<string>()
  for (const entry of params.existingEntries) {
    existingById.set(entry.id, entry)
    usedIds.add(entry.id)
  }

  const blocks = parseMarkdownBlocks(params.markdown)
  const nextEntries: ProjectMemoryEntry[] = []

  for (const block of blocks) {
    const existing = block.id !== undefined ? existingById.get(block.id) : undefined
    const rawPaths = block.fields.get('paths')
    let parsedPaths: string[] | undefined
    if (rawPaths !== undefined) {
      try {
        parsedPaths = parseInlineCodeList(rawPaths)
      } catch {
        parsedPaths = existing?.paths !== undefined ? [...existing.paths] : undefined
      }
    }
    const evidence = normalizeOptionalText(block.fields.get('evidence'))

    if (block.section === 'invariants') {
      const id = block.id ?? params.generateId('invariant', usedIds)
      usedIds.add(id)
      const prevInv = existing?.kind === 'invariant' ? existing : undefined
      const summary = collapseInlineText(block.title)
      if (summary.length === 0) {
        continue
      }
      nextEntries.push({
        kind: 'invariant',
        id,
        summary,
        ...(evidence !== undefined ? { evidence } : {}),
        ...(parsedPaths !== undefined ? { paths: parsedPaths } : {}),
        runId: prevInv?.runId ?? 'manual',
        createdAt: prevInv?.createdAt ?? now,
        updatedAt: now,
      })
      continue
    }

    const id = block.id ?? params.generateId('dead_end', usedIds)
    usedIds.add(id)
    const prevDeadEnd = existing?.kind === 'dead_end' ? existing : undefined
    const hypothesis = collapseInlineText(block.title)
    if (hypothesis.length === 0) {
      continue
    }
    const rootCause = normalizeOptionalText(block.fields.get('root cause')) ?? hypothesis
    const reopenIf = normalizeOptionalText(block.fields.get('reopen if'))
    const rawBaseCommit = block.fields
      .get('base commit')
      ?.replace(/^`+|`+$/g, '')
      .trim()
    const baseCommit =
      rawBaseCommit && rawBaseCommit.length > 0 ? rawBaseCommit : prevDeadEnd?.baseCommit

    const pathsChanged = !sameStringArray(parsedPaths, prevDeadEnd?.paths)
    const fileHashes =
      pathsChanged || prevDeadEnd === undefined
        ? computeProjectFileHashes(params.rootPath, parsedPaths)
        : prevDeadEnd.fileHashes

    const status: ProjectMemoryStatus = block.section === 'expired_dead_ends' ? 'expired' : 'active'

    nextEntries.push({
      kind: 'dead_end',
      id,
      hypothesis,
      rootCause,
      ...(evidence !== undefined ? { evidence } : {}),
      ...(reopenIf !== undefined ? { reopenIf } : {}),
      ...(parsedPaths !== undefined ? { paths: parsedPaths } : {}),
      ...(baseCommit !== undefined ? { baseCommit } : {}),
      ...(fileHashes !== undefined ? { fileHashes } : {}),
      status,
      ...(status === 'expired'
        ? {
            expiredAt: prevDeadEnd?.expiredAt ?? now,
            expiredReason: prevDeadEnd?.expiredReason ?? 'Marked expired in .sprawl/memory.md',
          }
        : {}),
      runId: prevDeadEnd?.runId ?? 'manual',
      createdAt: prevDeadEnd?.createdAt ?? now,
      updatedAt: now,
    })
  }

  return nextEntries
}

function formatInvariantPromptBullet(
  entry: ProjectMemoryInvariantEntry,
  maxEntryChars: number,
): string {
  const details: string[] = []
  if (entry.paths !== undefined && entry.paths.length > 0) {
    details.push(
      `Paths: ${entry.paths
        .slice(0, 4)
        .map((p) => `\`${p}\``)
        .join(', ')}`,
    )
  }
  if (entry.evidence !== undefined) {
    details.push(`Evidence: ${truncateInline(entry.evidence, Math.min(120, maxEntryChars))}`)
  }
  const suffix = details.length > 0 ? ` (${details.join('; ')})` : ''
  return `- [\`${entry.id}\`] ${truncateInline(entry.summary, maxEntryChars)}${suffix}`
}

function formatDeadEndPromptBullet(
  entry: ProjectMemoryDeadEndEntry,
  maxEntryChars: number,
): string {
  const parts = [
    `Avoid ${truncateInline(entry.hypothesis, maxEntryChars)}`,
    `Root cause: ${truncateInline(entry.rootCause, Math.min(160, maxEntryChars))}`,
  ]
  if (entry.evidence !== undefined) {
    parts.push(`Evidence: ${truncateInline(entry.evidence, Math.min(120, maxEntryChars))}`)
  }
  if (entry.reopenIf !== undefined) {
    parts.push(`Reopen ONLY if: ${truncateInline(entry.reopenIf, Math.min(120, maxEntryChars))}`)
  }
  const pathSuffix =
    entry.paths !== undefined && entry.paths.length > 0
      ? ` (Paths: ${entry.paths
          .slice(0, 4)
          .map((p) => `\`${p}\``)
          .join(', ')})`
      : ''
  return `- [\`${entry.id}\`] ${parts.join(' — ')}${pathSuffix}`
}

/**
 * Formats a concise, bounded **Project Memory** section for initial prompts using only
 * active (non-expired) invariants and dead ends. Returns `null` when no active entries exist.
 */
export function formatProjectMemoryPromptSection(
  memory: Pick<LoadedProjectMemory, 'activeInvariants' | 'activeDeadEnds'>,
  options: FormatProjectMemoryPromptOptions = {},
): string | null {
  const totalActive = memory.activeInvariants.length + memory.activeDeadEnds.length
  if (totalActive === 0) {
    return null
  }

  const maxInvariants = Math.max(0, options.maxInvariants ?? DEFAULT_MAX_PROMPT_INVARIANTS)
  const maxDeadEnds = Math.max(0, options.maxDeadEnds ?? DEFAULT_MAX_PROMPT_DEAD_ENDS)
  const maxChars = Math.max(200, options.maxChars ?? DEFAULT_MAX_PROMPT_MEMORY_CHARS)
  const maxEntryChars = Math.max(40, options.maxEntryChars ?? DEFAULT_MAX_ENTRY_TEXT_CHARS)

  const selectedInvariants = maxInvariants > 0 ? memory.activeInvariants.slice(-maxInvariants) : []
  const selectedDeadEnds = maxDeadEnds > 0 ? memory.activeDeadEnds.slice(-maxDeadEnds) : []

  const header = '## Project Memory (`.sprawl/memory.md`)'
  const lines: string[] = [header]
  let usedChars = header.length
  let renderedCount = 0

  const tryPush = (line: string): boolean => {
    const projected = usedChars + 1 + line.length
    if (projected > maxChars) {
      return false
    }
    lines.push(line)
    usedChars = projected
    return true
  }

  if (selectedInvariants.length > 0) {
    const invHeader = '\n### Verified Invariants'
    if (tryPush(invHeader)) {
      let pushedAny = false
      for (const inv of selectedInvariants) {
        const bullet = formatInvariantPromptBullet(inv, maxEntryChars)
        if (!tryPush(bullet)) {
          break
        }
        pushedAny = true
        renderedCount += 1
      }
      if (!pushedAny) {
        lines.pop()
        usedChars -= 1 + invHeader.length
      }
    }
  }

  if (selectedDeadEnds.length > 0) {
    const deadEndHeader = '\n### Active Dead Ends (Avoid Repeating Unless Reopen Condition Holds)'
    if (tryPush(deadEndHeader)) {
      let pushedAny = false
      for (const deadEnd of selectedDeadEnds) {
        const bullet = formatDeadEndPromptBullet(deadEnd, maxEntryChars)
        if (!tryPush(bullet)) {
          break
        }
        pushedAny = true
        renderedCount += 1
      }
      if (!pushedAny) {
        lines.pop()
        usedChars -= 1 + deadEndHeader.length
      }
    }
  }

  if (renderedCount === 0) {
    return null
  }

  const omittedCount = totalActive - renderedCount
  if (omittedCount > 0) {
    const footer = `\n_(${String(omittedCount)} additional active ${omittedCount === 1 ? 'entry' : 'entries'} omitted; see \`.sprawl/memory.md\`.)_`
    if (usedChars + 1 + footer.length <= maxChars) {
      lines.push(footer)
    }
  }

  return lines.join('\n')
}
