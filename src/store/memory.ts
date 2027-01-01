import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import {
  formatProjectMemoryPromptSection,
  parseProjectMemoryMarkdown,
  renderProjectMemoryMarkdown,
} from '@/store/memory-markdown'
import { SPRAWL_DIR_NAME } from '@/store/run-dir'
import { nowIso, StoreNotFoundError, StoreValidationError, type Clock } from '@/store/types'
import { isPathWithin, normalizeBranchPaths } from '@/workspace/paths'

export { formatProjectMemoryPromptSection, parseProjectMemoryMarkdown, renderProjectMemoryMarkdown }

export const PROJECT_MEMORY_SCHEMA_VERSION = 1 as const
export const PROJECT_MEMORY_JSON_FILENAME = 'memory.json'
export const PROJECT_MEMORY_MD_FILENAME = 'memory.md'

export const DEFAULT_MAX_PROMPT_INVARIANTS = 12
export const DEFAULT_MAX_PROMPT_DEAD_ENDS = 10
export const DEFAULT_MAX_PROMPT_MEMORY_CHARS = 4_000
export const DEFAULT_MAX_ENTRY_TEXT_CHARS = 280

export const PROJECT_MEMORY_ENTRY_KINDS = ['invariant', 'dead_end'] as const
export type ProjectMemoryEntryKind = (typeof PROJECT_MEMORY_ENTRY_KINDS)[number]

export type ProjectMemoryStatus = 'active' | 'expired'

export interface ProjectMemoryPaths {
  readonly rootPath: string
  readonly sprawlDir: string
  readonly jsonPath: string
  readonly markdownPath: string
}

export interface ProjectMemoryInvariantEntry {
  readonly kind: 'invariant'
  readonly id: string
  readonly summary: string
  readonly evidence?: string
  readonly paths?: readonly string[]
  readonly runId: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ProjectMemoryDeadEndEntry {
  readonly kind: 'dead_end'
  readonly id: string
  readonly hypothesis: string
  readonly rootCause: string
  readonly evidence?: string
  readonly reopenIf?: string
  readonly paths?: readonly string[]
  readonly baseCommit?: string | null
  readonly fileHashes?: Readonly<Record<string, string>>
  readonly status: ProjectMemoryStatus
  readonly expiredAt?: string
  readonly expiredReason?: string
  readonly runId: string
  readonly createdAt: string
  readonly updatedAt: string
}

export type ProjectMemoryEntry = ProjectMemoryInvariantEntry | ProjectMemoryDeadEndEntry

export interface ProjectMemoryDocument {
  readonly schemaVersion: typeof PROJECT_MEMORY_SCHEMA_VERSION
  readonly updatedAt: string
  readonly entries: readonly ProjectMemoryEntry[]
}

export interface RememberProjectFactInput {
  readonly rootPath: string
  readonly kind: ProjectMemoryEntryKind
  readonly summary: string
  readonly rootCause?: string
  readonly evidence?: string
  readonly reopenIf?: string
  readonly paths?: readonly string[]
  readonly runId: string
  readonly baseCommit?: string | null
  readonly workspacePath?: string
  readonly clock?: Clock
}

export interface RememberProjectFactResult {
  readonly entry: ProjectMemoryEntry
  readonly deduplicated: boolean
  readonly paths: ProjectMemoryPaths
  readonly totalEntries: number
  readonly activeCount: number
  readonly expiredCount: number
}

export interface ForgetProjectFactInput {
  readonly rootPath: string
  readonly id: string
  readonly clock?: Clock
}

export interface ForgetProjectFactResult {
  readonly removed: ProjectMemoryEntry
  readonly paths: ProjectMemoryPaths
  readonly totalEntries: number
  readonly activeCount: number
  readonly expiredCount: number
}

export interface LoadProjectMemoryOptions {
  readonly persistOnChange?: boolean
  readonly clock?: Clock
}

export interface LoadedProjectMemory {
  readonly rootPath: string
  readonly paths: ProjectMemoryPaths
  readonly exists: boolean
  readonly schemaVersion: typeof PROJECT_MEMORY_SCHEMA_VERSION
  readonly updatedAt: string | null
  readonly entries: readonly ProjectMemoryEntry[]
  readonly activeInvariants: readonly ProjectMemoryInvariantEntry[]
  readonly activeDeadEnds: readonly ProjectMemoryDeadEndEntry[]
  readonly expiredDeadEnds: readonly ProjectMemoryDeadEndEntry[]
  readonly newlyExpiredIds: readonly string[]
  readonly reconciledFromMarkdown: boolean
}

export interface FormatProjectMemoryPromptOptions {
  readonly maxInvariants?: number
  readonly maxDeadEnds?: number
  readonly maxChars?: number
  readonly maxEntryChars?: number
}

const RETRYABLE_RENAME_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100] as const
const SHA256_HEX_RE = /^[a-f0-9]{64}$/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sleepSync(delayMs: number): void {
  if (delayMs <= 0) {
    return
  }
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs)
  } catch {
    const deadline = Date.now() + delayMs
    while (Date.now() < deadline) {
      // Busy-wait fallback when SharedArrayBuffer is unavailable.
    }
  }
}

function replaceFileAtomicSync(tempPath: string, targetPath: string): void {
  const maxAttempts = process.platform === 'win32' ? RENAME_RETRY_DELAYS_MS.length + 1 : 1
  let attempt = 0
  for (;;) {
    try {
      renameSync(tempPath, targetPath)
      return
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { readonly code?: unknown }).code)
          : undefined
      attempt += 1
      if (attempt >= maxAttempts || code === undefined || !RETRYABLE_RENAME_ERROR_CODES.has(code)) {
        throw error
      }
      try {
        if (statSync(targetPath).isDirectory()) {
          throw error
        }
      } catch (statError) {
        if (statError === error) {
          throw error
        }
      }
      sleepSync(RENAME_RETRY_DELAYS_MS[attempt - 1] ?? 25)
    }
  }
}

function writeFileAtomicSync(targetPath: string, content: string): void {
  const tempPath = `${targetPath}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tempPath, content, 'utf8')
    replaceFileAtomicSync(tempPath, targetPath)
  } catch (error) {
    rmSync(tempPath, { force: true })
    throw error
  }
}

function normalizeOptionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function normalizeMatchKey(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase()
}

function generateEntryId(kind: ProjectMemoryEntryKind, existingIds: ReadonlySet<string>): string {
  const prefix = kind === 'invariant' ? 'inv' : 'de'
  for (let i = 0; i < 16; i += 1) {
    const candidate = `${prefix}-${randomBytes(4).toString('hex')}`
    if (!existingIds.has(candidate)) {
      return candidate
    }
  }
  return `${prefix}-${randomBytes(8).toString('hex')}`
}

export function resolveProjectMemoryPaths(rootPath: string): ProjectMemoryPaths {
  const resolvedRoot = resolve(rootPath)
  const sprawlDir = join(resolvedRoot, SPRAWL_DIR_NAME)
  return {
    rootPath: resolvedRoot,
    sprawlDir,
    jsonPath: join(sprawlDir, PROJECT_MEMORY_JSON_FILENAME),
    markdownPath: join(sprawlDir, PROJECT_MEMORY_MD_FILENAME),
  }
}

function normalizeMemoryPaths(rawPaths?: readonly string[]): string[] | undefined {
  if (rawPaths === undefined || rawPaths.length === 0) {
    return undefined
  }
  try {
    const normalized = normalizeBranchPaths(rawPaths)
    return normalized.length > 0 ? normalized : undefined
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new StoreValidationError(`Invalid memory paths: ${detail}`)
  }
}

function tryReadRegularFileSha256(baseDir: string, relativePath: string): string | null {
  const resolvedRoot = resolve(baseDir)
  let realRoot: string
  try {
    realRoot = realpathSync(resolvedRoot)
  } catch {
    return null
  }

  const candidatePath = resolve(resolvedRoot, relativePath)
  if (!isPathWithin(resolvedRoot, candidatePath)) {
    return null
  }

  let linkStat
  try {
    linkStat = lstatSync(candidatePath)
  } catch {
    return null
  }

  let realTarget: string
  try {
    realTarget = realpathSync(candidatePath)
  } catch {
    return null
  }

  if (!isPathWithin(realRoot, realTarget)) {
    return null
  }

  const targetStat = linkStat.isSymbolicLink() ? statSync(realTarget) : linkStat
  if (!targetStat.isFile()) {
    return null
  }

  const bytes = readFileSync(realTarget)
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Computes SHA-256 hex digests for referenced workspace-relative file paths.
 * Prefers files in `rootPath` so hashes match what subsequent runs inspect at startup,
 * falling back to `fallbackWorkspacePath` when a referenced file only exists in the active workspace.
 */
export function computeProjectFileHashes(
  rootPath: string,
  paths?: readonly string[],
  fallbackWorkspacePath?: string,
): Record<string, string> | undefined {
  if (paths === undefined || paths.length === 0) {
    return undefined
  }
  const hashes: Record<string, string> = {}
  let count = 0
  for (const relPath of paths) {
    const fromRoot = tryReadRegularFileSha256(rootPath, relPath)
    if (fromRoot !== null) {
      hashes[relPath] = fromRoot
      count += 1
      continue
    }
    if (fallbackWorkspacePath !== undefined) {
      const fromWorkspace = tryReadRegularFileSha256(fallbackWorkspacePath, relPath)
      if (fromWorkspace !== null) {
        hashes[relPath] = fromWorkspace
        count += 1
      }
    }
  }
  return count > 0 ? hashes : undefined
}

function validateFileHashes(raw: unknown): Readonly<Record<string, string>> | undefined {
  if (raw === undefined || raw === null) {
    return undefined
  }
  if (!isPlainRecord(raw)) {
    throw new StoreValidationError('Project memory dead_end.fileHashes must be an object')
  }
  const validated: Record<string, string> = {}
  let count = 0
  for (const [rawKey, rawHash] of Object.entries(raw)) {
    const normalizedKey = normalizeMemoryPaths([rawKey])?.[0]
    if (normalizedKey === undefined) {
      throw new StoreValidationError(`Invalid fileHashes path "${rawKey}"`)
    }
    if (typeof rawHash !== 'string' || !SHA256_HEX_RE.test(rawHash)) {
      throw new StoreValidationError(`Invalid SHA-256 digest in fileHashes for "${normalizedKey}"`)
    }
    validated[normalizedKey] = rawHash
    count += 1
  }
  return count > 0 ? validated : undefined
}

function parseEntryObject(raw: unknown, index: number, fallbackNow: string): ProjectMemoryEntry {
  if (!isPlainRecord(raw)) {
    throw new StoreValidationError(`Project memory entry[${String(index)}] must be an object`)
  }
  const kind = raw['kind']
  const id = normalizeOptionalText(raw['id'])
  if (id === undefined) {
    throw new StoreValidationError(`Project memory entry[${String(index)}] is missing "id"`)
  }
  const runId = normalizeOptionalText(raw['runId']) ?? 'manual'
  const createdAt = normalizeOptionalText(raw['createdAt']) ?? fallbackNow
  const updatedAt = normalizeOptionalText(raw['updatedAt']) ?? createdAt
  const rawPaths = raw['paths']
  let paths: string[] | undefined
  if (rawPaths !== undefined) {
    if (!Array.isArray(rawPaths) || !rawPaths.every((item) => typeof item === 'string')) {
      throw new StoreValidationError(
        `Project memory entry "${id}" has invalid "paths" (expected string array)`,
      )
    }
    paths = normalizeMemoryPaths(rawPaths)
  }
  const evidence = normalizeOptionalText(raw['evidence'])

  if (kind === 'invariant') {
    const summary = normalizeOptionalText(raw['summary'])
    if (summary === undefined) {
      throw new StoreValidationError(`Project memory invariant "${id}" is missing "summary"`)
    }
    return {
      kind: 'invariant',
      id,
      summary,
      ...(evidence !== undefined ? { evidence } : {}),
      ...(paths !== undefined ? { paths } : {}),
      runId,
      createdAt,
      updatedAt,
    }
  }

  if (kind === 'dead_end') {
    const hypothesis = normalizeOptionalText(raw['hypothesis'])
    if (hypothesis === undefined) {
      throw new StoreValidationError(`Project memory dead_end "${id}" is missing "hypothesis"`)
    }
    const rootCause = normalizeOptionalText(raw['rootCause']) ?? hypothesis
    const reopenIf = normalizeOptionalText(raw['reopenIf'])
    const rawBaseCommit = raw['baseCommit']
    const baseCommit =
      rawBaseCommit === null
        ? null
        : typeof rawBaseCommit === 'string' && rawBaseCommit.trim().length > 0
          ? rawBaseCommit.trim()
          : undefined
    const fileHashes = validateFileHashes(raw['fileHashes'])
    const rawStatus = raw['status']
    const status: ProjectMemoryStatus = rawStatus === 'expired' ? 'expired' : 'active'
    const expiredAt = status === 'expired' ? normalizeOptionalText(raw['expiredAt']) : undefined
    const expiredReason =
      status === 'expired' ? normalizeOptionalText(raw['expiredReason']) : undefined

    return {
      kind: 'dead_end',
      id,
      hypothesis,
      rootCause,
      ...(evidence !== undefined ? { evidence } : {}),
      ...(reopenIf !== undefined ? { reopenIf } : {}),
      ...(paths !== undefined ? { paths } : {}),
      ...(baseCommit !== undefined ? { baseCommit } : {}),
      ...(fileHashes !== undefined ? { fileHashes } : {}),
      status,
      ...(expiredAt !== undefined ? { expiredAt } : {}),
      ...(expiredReason !== undefined ? { expiredReason } : {}),
      runId,
      createdAt,
      updatedAt,
    }
  }

  throw new StoreValidationError(
    `Project memory entry "${id}" has unsupported kind "${String(kind)}"`,
  )
}

function parseProjectMemoryJson(rawText: string, fallbackNow: string): ProjectMemoryDocument {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText) as unknown
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new StoreValidationError(`Invalid JSON in ${PROJECT_MEMORY_JSON_FILENAME}: ${detail}`)
  }

  if (!isPlainRecord(parsed)) {
    throw new StoreValidationError(`${PROJECT_MEMORY_JSON_FILENAME} must contain a JSON object`)
  }

  if (parsed['schemaVersion'] !== PROJECT_MEMORY_SCHEMA_VERSION) {
    throw new StoreValidationError(
      `Unsupported ${PROJECT_MEMORY_JSON_FILENAME} schemaVersion "${String(parsed['schemaVersion'])}" (expected ${String(PROJECT_MEMORY_SCHEMA_VERSION)})`,
    )
  }

  const rawEntries = parsed['entries']
  if (!Array.isArray(rawEntries)) {
    throw new StoreValidationError(`${PROJECT_MEMORY_JSON_FILENAME} "entries" must be an array`)
  }

  const updatedAt = normalizeOptionalText(parsed['updatedAt']) ?? fallbackNow
  const entries = rawEntries.map((entry, idx) => parseEntryObject(entry, idx, updatedAt))

  return {
    schemaVersion: PROJECT_MEMORY_SCHEMA_VERSION,
    updatedAt,
    entries,
  }
}

function writeProjectMemoryFiles(paths: ProjectMemoryPaths, doc: ProjectMemoryDocument): void {
  mkdirSync(paths.sprawlDir, { recursive: true })
  const jsonText = `${JSON.stringify(doc, null, 2)}\n`
  const markdownText = renderProjectMemoryMarkdown(doc)
  writeFileAtomicSync(paths.jsonPath, jsonText)
  writeFileAtomicSync(paths.markdownPath, markdownText)
}

function evaluateDeadEndExpirations(
  rootPath: string,
  entries: readonly ProjectMemoryEntry[],
  now: string,
): {
  readonly entries: readonly ProjectMemoryEntry[]
  readonly newlyExpiredIds: readonly string[]
} {
  const newlyExpiredIds: string[] = []
  const evaluated = entries.map((entry): ProjectMemoryEntry => {
    if (entry.kind !== 'dead_end' || entry.status === 'expired') {
      return entry
    }
    const recordedHashes = entry.fileHashes
    if (recordedHashes === undefined) {
      return entry
    }

    const changedFiles: string[] = []
    const deletedFiles: string[] = []
    const sortedPaths = Object.keys(recordedHashes).toSorted((a, b) => a.localeCompare(b))
    for (const relPath of sortedPaths) {
      const expectedHash = recordedHashes[relPath]
      if (expectedHash === undefined) {
        continue
      }
      const currentHash = tryReadRegularFileSha256(rootPath, relPath)
      if (currentHash === null) {
        deletedFiles.push(relPath)
      } else if (currentHash !== expectedHash) {
        changedFiles.push(relPath)
      }
    }

    if (changedFiles.length === 0 && deletedFiles.length === 0) {
      return entry
    }

    newlyExpiredIds.push(entry.id)
    const reasonParts: string[] = []
    if (changedFiles.length > 0) {
      reasonParts.push(`Referenced file changed: ${changedFiles.join(', ')}`)
    }
    if (deletedFiles.length > 0) {
      reasonParts.push(`Referenced file deleted: ${deletedFiles.join(', ')}`)
    }

    return {
      ...entry,
      status: 'expired',
      expiredAt: now,
      expiredReason: reasonParts.join('; '),
      updatedAt: now,
    }
  })

  return { entries: evaluated, newlyExpiredIds }
}

function partitionEntries(entries: readonly ProjectMemoryEntry[]): {
  readonly activeInvariants: readonly ProjectMemoryInvariantEntry[]
  readonly activeDeadEnds: readonly ProjectMemoryDeadEndEntry[]
  readonly expiredDeadEnds: readonly ProjectMemoryDeadEndEntry[]
} {
  const activeInvariants: ProjectMemoryInvariantEntry[] = []
  const activeDeadEnds: ProjectMemoryDeadEndEntry[] = []
  const expiredDeadEnds: ProjectMemoryDeadEndEntry[] = []

  for (const entry of entries) {
    if (entry.kind === 'invariant') {
      activeInvariants.push(entry)
    } else if (entry.status === 'expired') {
      expiredDeadEnds.push(entry)
    } else {
      activeDeadEnds.push(entry)
    }
  }

  return { activeInvariants, activeDeadEnds, expiredDeadEnds }
}

/**
 * Loads opt-in cross-run project memory from `.sprawl/memory.json` (and reconciles any
 * human edits in `.sprawl/memory.md`). Automatically expires active `Dead Ends` whose
 * referenced files have changed or been deleted in `rootPath`.
 *
 * Strictly non-intrusive: never creates `.sprawl/` or `.sprawl/memory.*` when no memory
 * files exist yet.
 */
export function loadProjectMemory(
  rootPath: string,
  options: LoadProjectMemoryOptions = {},
): LoadedProjectMemory {
  const paths = resolveProjectMemoryPaths(rootPath)
  const hasJson = existsSync(paths.jsonPath)
  const hasMarkdown = existsSync(paths.markdownPath)

  if (!hasJson && !hasMarkdown) {
    return {
      rootPath: paths.rootPath,
      paths,
      exists: false,
      schemaVersion: PROJECT_MEMORY_SCHEMA_VERSION,
      updatedAt: null,
      entries: [],
      activeInvariants: [],
      activeDeadEnds: [],
      expiredDeadEnds: [],
      newlyExpiredIds: [],
      reconciledFromMarkdown: false,
    }
  }

  const now = nowIso(options.clock)
  let doc: ProjectMemoryDocument
  let reconciledFromMarkdown = false

  if (hasJson) {
    const rawJson = readFileSync(paths.jsonPath, 'utf8')
    doc = parseProjectMemoryJson(rawJson, now)
    if (hasMarkdown) {
      const actualMd = readFileSync(paths.markdownPath, 'utf8').replace(/\r\n/g, '\n')
      const expectedMd = renderProjectMemoryMarkdown(doc)
      if (actualMd !== expectedMd) {
        const reconciledEntries = parseProjectMemoryMarkdown({
          markdown: actualMd,
          existingEntries: doc.entries,
          rootPath: paths.rootPath,
          generateId: generateEntryId,
          ...(options.clock !== undefined ? { clock: options.clock } : {}),
        })
        doc = {
          schemaVersion: PROJECT_MEMORY_SCHEMA_VERSION,
          updatedAt: now,
          entries: reconciledEntries,
        }
        reconciledFromMarkdown = true
      }
    }
  } else {
    const rawMd = readFileSync(paths.markdownPath, 'utf8').replace(/\r\n/g, '\n')
    const parsedEntries = parseProjectMemoryMarkdown({
      markdown: rawMd,
      existingEntries: [],
      rootPath: paths.rootPath,
      generateId: generateEntryId,
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
    })
    doc = {
      schemaVersion: PROJECT_MEMORY_SCHEMA_VERSION,
      updatedAt: now,
      entries: parsedEntries,
    }
    reconciledFromMarkdown = true
  }

  const evaluated = evaluateDeadEndExpirations(paths.rootPath, doc.entries, now)
  const changed = reconciledFromMarkdown || evaluated.newlyExpiredIds.length > 0 || !hasMarkdown
  const finalDoc: ProjectMemoryDocument = changed
    ? {
        schemaVersion: PROJECT_MEMORY_SCHEMA_VERSION,
        updatedAt: now,
        entries: evaluated.entries,
      }
    : doc

  if (changed && options.persistOnChange !== false) {
    writeProjectMemoryFiles(paths, finalDoc)
  }

  const partitioned = partitionEntries(finalDoc.entries)
  return {
    rootPath: paths.rootPath,
    paths,
    exists: true,
    schemaVersion: finalDoc.schemaVersion,
    updatedAt: finalDoc.updatedAt,
    entries: finalDoc.entries,
    ...partitioned,
    newlyExpiredIds: evaluated.newlyExpiredIds,
    reconciledFromMarkdown,
  }
}

/**
 * Records (or updates/deduplicates) a cross-run project memory entry in `.sprawl/memory.json`
 * and atomically syncs `.sprawl/memory.md`.
 */
export function rememberProjectFact(input: RememberProjectFactInput): RememberProjectFactResult {
  const summary = input.summary.trim()
  if (summary.length === 0) {
    throw new StoreValidationError('summary must be non-empty')
  }
  const runId = input.runId.trim()
  if (runId.length === 0) {
    throw new StoreValidationError('runId must be non-empty')
  }

  const normalizedPaths = normalizeMemoryPaths(input.paths)
  const evidence = normalizeOptionalText(input.evidence)
  const rootCause = normalizeOptionalText(input.rootCause)
  const reopenIf = normalizeOptionalText(input.reopenIf)

  if (input.kind === 'invariant' && (rootCause !== undefined || reopenIf !== undefined)) {
    throw new StoreValidationError(
      'rootCause and reopenIf are only supported when kind is "dead_end"',
    )
  }

  const now = nowIso(input.clock)
  const loaded = loadProjectMemory(input.rootPath, {
    persistOnChange: false,
    ...(input.clock !== undefined ? { clock: input.clock } : {}),
  })
  const paths = loaded.paths
  const existingEntries = [...loaded.entries]
  const existingIds = new Set(existingEntries.map((entry) => entry.id))
  const matchKey = normalizeMatchKey(summary)

  let savedEntry: ProjectMemoryEntry
  let deduplicated = false

  if (input.kind === 'invariant') {
    const existingIndex = existingEntries.findIndex(
      (entry) => entry.kind === 'invariant' && normalizeMatchKey(entry.summary) === matchKey,
    )
    const existing = existingIndex >= 0 ? existingEntries[existingIndex] : undefined
    if (existing !== undefined && existing.kind === 'invariant') {
      const mergedPaths =
        normalizedPaths !== undefined
          ? normalizedPaths
          : existing.paths !== undefined
            ? [...existing.paths]
            : undefined
      const mergedEvidence = evidence ?? existing.evidence
      savedEntry = {
        kind: 'invariant',
        id: existing.id,
        summary,
        ...(mergedEvidence !== undefined ? { evidence: mergedEvidence } : {}),
        ...(mergedPaths !== undefined ? { paths: mergedPaths } : {}),
        runId,
        createdAt: existing.createdAt,
        updatedAt: now,
      }
      existingEntries[existingIndex] = savedEntry
      deduplicated = true
    } else {
      savedEntry = {
        kind: 'invariant',
        id: generateEntryId('invariant', existingIds),
        summary,
        ...(evidence !== undefined ? { evidence } : {}),
        ...(normalizedPaths !== undefined ? { paths: normalizedPaths } : {}),
        runId,
        createdAt: now,
        updatedAt: now,
      }
      existingEntries.push(savedEntry)
    }
  } else {
    const existingIndex = existingEntries.findIndex(
      (entry) => entry.kind === 'dead_end' && normalizeMatchKey(entry.hypothesis) === matchKey,
    )
    const existing = existingIndex >= 0 ? existingEntries[existingIndex] : undefined
    const effectivePaths =
      normalizedPaths !== undefined
        ? normalizedPaths
        : existing?.paths !== undefined
          ? [...existing.paths]
          : undefined
    const fileHashes = computeProjectFileHashes(paths.rootPath, effectivePaths, input.workspacePath)
    const resolvedBaseCommit =
      input.baseCommit !== undefined
        ? input.baseCommit
        : existing?.kind === 'dead_end'
          ? existing.baseCommit
          : undefined

    if (existing !== undefined && existing.kind === 'dead_end') {
      const mergedRootCause = rootCause ?? existing.rootCause
      const mergedEvidence = evidence ?? existing.evidence
      const mergedReopenIf = reopenIf ?? existing.reopenIf
      savedEntry = {
        kind: 'dead_end',
        id: existing.id,
        hypothesis: summary,
        rootCause: mergedRootCause,
        ...(mergedEvidence !== undefined ? { evidence: mergedEvidence } : {}),
        ...(mergedReopenIf !== undefined ? { reopenIf: mergedReopenIf } : {}),
        ...(effectivePaths !== undefined ? { paths: effectivePaths } : {}),
        ...(resolvedBaseCommit !== undefined ? { baseCommit: resolvedBaseCommit } : {}),
        ...(fileHashes !== undefined ? { fileHashes } : {}),
        status: 'active',
        runId,
        createdAt: existing.createdAt,
        updatedAt: now,
      }
      existingEntries[existingIndex] = savedEntry
      deduplicated = true
    } else {
      savedEntry = {
        kind: 'dead_end',
        id: generateEntryId('dead_end', existingIds),
        hypothesis: summary,
        rootCause: rootCause ?? summary,
        ...(evidence !== undefined ? { evidence } : {}),
        ...(reopenIf !== undefined ? { reopenIf } : {}),
        ...(effectivePaths !== undefined ? { paths: effectivePaths } : {}),
        ...(resolvedBaseCommit !== undefined ? { baseCommit: resolvedBaseCommit } : {}),
        ...(fileHashes !== undefined ? { fileHashes } : {}),
        status: 'active',
        runId,
        createdAt: now,
        updatedAt: now,
      }
      existingEntries.push(savedEntry)
    }
  }

  const nextDoc: ProjectMemoryDocument = {
    schemaVersion: PROJECT_MEMORY_SCHEMA_VERSION,
    updatedAt: now,
    entries: existingEntries,
  }
  writeProjectMemoryFiles(paths, nextDoc)

  const partitioned = partitionEntries(existingEntries)
  return {
    entry: savedEntry,
    deduplicated,
    paths,
    totalEntries: existingEntries.length,
    activeCount: partitioned.activeInvariants.length + partitioned.activeDeadEnds.length,
    expiredCount: partitioned.expiredDeadEnds.length,
  }
}

/**
 * Removes a cross-run project memory entry by ID and atomically syncs `.sprawl/memory.json`
 * and `.sprawl/memory.md`. Never creates files when project memory does not exist.
 */
export function forgetProjectFact(input: ForgetProjectFactInput): ForgetProjectFactResult {
  const targetId = input.id.trim()
  if (targetId.length === 0) {
    throw new StoreValidationError('id must be non-empty')
  }

  const loaded = loadProjectMemory(input.rootPath, {
    persistOnChange: false,
    ...(input.clock !== undefined ? { clock: input.clock } : {}),
  })
  if (!loaded.exists) {
    throw new StoreNotFoundError(
      `Project memory entry "${targetId}" not found (no .sprawl/memory.json exists)`,
    )
  }

  const index = loaded.entries.findIndex((entry) => entry.id === targetId)
  if (index < 0) {
    throw new StoreNotFoundError(`Project memory entry "${targetId}" not found`)
  }

  const removed = loaded.entries[index]
  if (removed === undefined) {
    throw new StoreNotFoundError(`Project memory entry "${targetId}" not found`)
  }

  const now = nowIso(input.clock)
  const remaining = loaded.entries.filter((entry) => entry.id !== targetId)
  const nextDoc: ProjectMemoryDocument = {
    schemaVersion: PROJECT_MEMORY_SCHEMA_VERSION,
    updatedAt: now,
    entries: remaining,
  }
  writeProjectMemoryFiles(loaded.paths, nextDoc)

  const partitioned = partitionEntries(remaining)
  return {
    removed,
    paths: loaded.paths,
    totalEntries: remaining.length,
    activeCount: partitioned.activeInvariants.length + partitioned.activeDeadEnds.length,
    expiredCount: partitioned.expiredDeadEnds.length,
  }
}
