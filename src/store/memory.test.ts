import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  computeProjectFileHashes,
  forgetProjectFact,
  formatProjectMemoryPromptSection,
  loadProjectMemory,
  PROJECT_MEMORY_SCHEMA_VERSION,
  rememberProjectFact,
  renderProjectMemoryMarkdown,
  resolveProjectMemoryPaths,
  type ProjectMemoryDocument,
} from '@/store/memory'
import { StoreNotFoundError, StoreValidationError } from '@/store/types'

const tempDirs: string[] = []

function makeTempDir(prefix = 'sprawl-memory-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('store/memory', () => {
  it('stays strictly opt-in and never creates .sprawl/memory.* when loading or forgetting empty memory', () => {
    const root = makeTempDir()
    const paths = resolveProjectMemoryPaths(root)

    const loaded = loadProjectMemory(root)
    expect(loaded.exists).toBe(false)
    expect(loaded.entries).toEqual([])
    expect(loaded.activeInvariants).toEqual([])
    expect(loaded.activeDeadEnds).toEqual([])
    expect(loaded.expiredDeadEnds).toEqual([])
    expect(loaded.newlyExpiredIds).toEqual([])
    expect(existsSync(paths.sprawlDir)).toBe(false)
    expect(existsSync(paths.jsonPath)).toBe(false)
    expect(existsSync(paths.markdownPath)).toBe(false)

    expect(() => forgetProjectFact({ rootPath: root, id: 'inv-missing' })).toThrow(
      StoreNotFoundError,
    )
    expect(existsSync(paths.sprawlDir)).toBe(false)
  })

  it('persists schema-versioned memory.json and synced readable memory.md atomically for invariants and dead ends', () => {
    const root = makeTempDir()
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src', 'db.ts'), 'export const WAL = true\n', 'utf8')
    writeFileSync(join(root, 'src', 'cache.ts'), 'export const cache = new Map()\n', 'utf8')

    let tick = 0
    const clock = () => {
      tick += 1
      return new Date(Date.UTC(2027, 0, 1, 12, 0, tick, 123))
    }

    const invResult = rememberProjectFact({
      rootPath: root,
      kind: 'invariant',
      summary: 'All SQLite connections must use node:sqlite with WAL mode enabled',
      evidence: 'src/db.ts configures PRAGMA journal_mode = WAL',
      paths: ['./src/db.ts'],
      runId: 'run-001',
      clock,
    })

    expect(invResult.deduplicated).toBe(false)
    expect(invResult.entry.kind).toBe('invariant')
    expect(invResult.entry.id).toMatch(/^inv-[a-f0-9]{8}$/)
    expect(invResult.entry.createdAt).toBe('2027-01-01T12:00:01.123Z')
    expect(invResult.entry.updatedAt).toBe('2027-01-01T12:00:01.123Z')
    expect(invResult.entry.paths).toEqual(['src/db.ts'])

    const deResult = rememberProjectFact({
      rootPath: root,
      kind: 'dead_end',
      summary: 'Store string cache keys inside WeakMap',
      rootCause: 'JavaScript WeakMap rejects primitive string keys at runtime',
      evidence: 'TypeError: Invalid value used as weak map key',
      reopenIf: 'Cache keys are refactored to wrapper objects',
      paths: ['src/cache.ts'],
      baseCommit: 'abc1234',
      runId: 'run-001',
      clock,
    })

    expect(deResult.deduplicated).toBe(false)
    expect(deResult.entry.kind).toBe('dead_end')
    expect(deResult.totalEntries).toBe(2)
    expect(deResult.activeCount).toBe(2)
    expect(deResult.expiredCount).toBe(0)

    if (deResult.entry.kind !== 'dead_end') {
      throw new Error('Expected dead_end entry')
    }
    const deadEnd = deResult.entry
    expect(deadEnd.hypothesis).toBe('Store string cache keys inside WeakMap')
    expect(deadEnd.rootCause).toBe('JavaScript WeakMap rejects primitive string keys at runtime')
    expect(deadEnd.baseCommit).toBe('abc1234')
    expect(deadEnd.status).toBe('active')
    expect(deadEnd.fileHashes).toEqual({
      'src/cache.ts': sha256('export const cache = new Map()\n'),
    })

    const rawJson = z
      .object({
        schemaVersion: z.number(),
        entries: z.array(z.unknown()),
      })
      .parse(JSON.parse(readFileSync(deResult.paths.jsonPath, 'utf8')))
    expect(rawJson.schemaVersion).toBe(PROJECT_MEMORY_SCHEMA_VERSION)
    expect(rawJson.entries).toHaveLength(2)

    const md = readFileSync(deResult.paths.markdownPath, 'utf8')
    expect(md).toContain('# Sprawl Project Memory')
    expect(md).toContain('## Invariants')
    expect(md).toContain(`### [${invResult.entry.id}]`)
    expect(md).toContain('## Dead Ends')
    expect(md).toContain(`### [${deadEnd.id}] Store string cache keys inside WeakMap`)
    expect(md).toContain('**Root Cause:** JavaScript WeakMap rejects primitive string keys')
    expect(md).toContain('**Reopen If:** Cache keys are refactored to wrapper objects')
    expect(md).toContain('**Base Commit:** `abc1234`')
    expect(md).not.toContain('## Expired Dead Ends')
  })

  it('deduplicates invariants and dead ends in place and forgets entries cleanly by id', () => {
    const root = makeTempDir()
    writeFileSync(join(root, 'notes.txt'), 'v1\n', 'utf8')

    const firstInv = rememberProjectFact({
      rootPath: root,
      kind: 'invariant',
      summary: 'Prefer deterministic stubs in unit tests',
      runId: 'run-1',
    })
    const dupInv = rememberProjectFact({
      rootPath: root,
      kind: 'invariant',
      summary: '  prefer   deterministic stubs in unit tests ',
      evidence: 'AGENTS.md forbids live paid LLM calls in tests',
      paths: ['notes.txt'],
      runId: 'run-2',
    })

    expect(dupInv.deduplicated).toBe(true)
    expect(dupInv.entry.id).toBe(firstInv.entry.id)
    expect(dupInv.entry.createdAt).toBe(firstInv.entry.createdAt)
    expect(dupInv.entry.runId).toBe('run-2')
    expect(dupInv.entry.evidence).toBe('AGENTS.md forbids live paid LLM calls in tests')
    expect(dupInv.totalEntries).toBe(1)

    const firstDe = rememberProjectFact({
      rootPath: root,
      kind: 'dead_end',
      summary: 'Parse custom YAML with regex',
      paths: ['notes.txt'],
      runId: 'run-1',
    })
    if (firstDe.entry.kind !== 'dead_end') {
      throw new Error('Expected dead_end entry')
    }
    expect(firstDe.entry.rootCause).toBe('Parse custom YAML with regex')

    // Modify file so dead_end expires on load, then re-remember to reactivate with fresh hash
    writeFileSync(join(root, 'notes.txt'), 'v2\n', 'utf8')
    const afterEdit = loadProjectMemory(root)
    expect(afterEdit.newlyExpiredIds).toEqual([firstDe.entry.id])
    expect(afterEdit.activeDeadEnds).toHaveLength(0)
    expect(afterEdit.expiredDeadEnds).toHaveLength(1)

    const reactivated = rememberProjectFact({
      rootPath: root,
      kind: 'dead_end',
      summary: 'Parse custom YAML with regex',
      rootCause: 'Nested multiline blocks break regex backtracking',
      paths: ['notes.txt'],
      runId: 'run-3',
    })
    expect(reactivated.deduplicated).toBe(true)
    expect(reactivated.entry.id).toBe(firstDe.entry.id)
    if (reactivated.entry.kind !== 'dead_end') {
      throw new Error('Expected dead_end entry')
    }
    expect(reactivated.entry.status).toBe('active')
    expect(reactivated.entry.fileHashes).toEqual({
      'notes.txt': sha256('v2\n'),
    })

    const forgotten = forgetProjectFact({ rootPath: root, id: firstInv.entry.id })
    expect(forgotten.removed.id).toBe(firstInv.entry.id)
    expect(forgotten.totalEntries).toBe(1)

    expect(() => forgetProjectFact({ rootPath: root, id: firstInv.entry.id })).toThrow(
      StoreNotFoundError,
    )
  })

  it('automatically expires dead ends when referenced files are modified or deleted (works without git)', () => {
    const root = makeTempDir('sprawl-nonrepo-memory-')
    writeFileSync(join(root, 'spec.md'), 'initial spec\n', 'utf8')
    writeFileSync(join(root, 'ephemeral.txt'), 'temp data\n', 'utf8')
    writeFileSync(join(root, 'stable.txt'), 'unchanged\n', 'utf8')

    const inv = rememberProjectFact({
      rootPath: root,
      kind: 'invariant',
      summary: 'Non-repo artifacts live in the root directory',
      paths: ['spec.md'],
      runId: 'run-1',
    })
    const deModified = rememberProjectFact({
      rootPath: root,
      kind: 'dead_end',
      summary: 'Use regex parser on spec.md',
      rootCause: 'Spec format has nested sections',
      paths: ['spec.md'],
      runId: 'run-1',
    })
    const deDeleted = rememberProjectFact({
      rootPath: root,
      kind: 'dead_end',
      summary: 'Read ephemeral.txt during startup',
      rootCause: 'ephemeral.txt is malformed',
      paths: ['ephemeral.txt'],
      runId: 'run-1',
    })
    const deStable = rememberProjectFact({
      rootPath: root,
      kind: 'dead_end',
      summary: 'Parse stable.txt as JSON',
      rootCause: 'stable.txt is plain text',
      paths: ['stable.txt'],
      runId: 'run-1',
    })

    // Before file changes: everything stays active
    const initialLoad = loadProjectMemory(root)
    expect(initialLoad.newlyExpiredIds).toEqual([])
    expect(initialLoad.activeInvariants).toHaveLength(1)
    expect(initialLoad.activeDeadEnds).toHaveLength(3)

    // Modify spec.md and delete ephemeral.txt; leave stable.txt untouched
    writeFileSync(join(root, 'spec.md'), 'updated spec v2\n', 'utf8')
    rmSync(join(root, 'ephemeral.txt'))

    const secondLoad = loadProjectMemory(root)
    expect(secondLoad.newlyExpiredIds).toEqual([deModified.entry.id, deDeleted.entry.id])
    expect(secondLoad.activeInvariants.map((e) => e.id)).toEqual([inv.entry.id])
    expect(secondLoad.activeDeadEnds.map((e) => e.id)).toEqual([deStable.entry.id])
    expect(secondLoad.expiredDeadEnds).toHaveLength(2)

    const modExpired = secondLoad.expiredDeadEnds.find((e) => e.id === deModified.entry.id)
    const delExpired = secondLoad.expiredDeadEnds.find((e) => e.id === deDeleted.entry.id)
    expect(modExpired?.expiredReason).toContain('Referenced file changed: spec.md')
    expect(delExpired?.expiredReason).toContain('Referenced file deleted: ephemeral.txt')

    // Subsequent load is idempotent (no newly expired IDs)
    const thirdLoad = loadProjectMemory(root)
    expect(thirdLoad.newlyExpiredIds).toEqual([])
    expect(thirdLoad.expiredDeadEnds).toHaveLength(2)

    // .sprawl/memory.md reflects expired section
    const md = readFileSync(secondLoad.paths.markdownPath, 'utf8')
    expect(md).toContain('## Expired Dead Ends')
    expect(md).toContain('Referenced file changed: spec.md')
    expect(md).toContain('Referenced file deleted: ephemeral.txt')
  })

  it('reconciles human edits, deletions, and additions in .sprawl/memory.md back into memory.json', () => {
    const root = makeTempDir()
    writeFileSync(join(root, 'app.ts'), 'export const x = 1\n', 'utf8')

    const inv = rememberProjectFact({
      rootPath: root,
      kind: 'invariant',
      summary: 'Original invariant summary',
      runId: 'run-1',
    })
    const de = rememberProjectFact({
      rootPath: root,
      kind: 'dead_end',
      summary: 'Original dead end',
      rootCause: 'Original cause',
      paths: ['app.ts'],
      baseCommit: 'deadbeef',
      runId: 'run-1',
    })

    // Human edits memory.md: removes the invariant, updates dead end root cause, adds a manual invariant bullet
    const editedMd = [
      '# Sprawl Project Memory',
      '',
      '## Invariants',
      '',
      '- Always run typecheck before committing',
      '',
      '## Dead Ends',
      '',
      `### [${de.entry.id}] Original dead end`,
      '- **Root Cause:** Refined human root cause',
      '- **Paths:** `app.ts`',
      '- **Base Commit:** `deadbeef`',
      '',
    ].join('\n')

    writeFileSync(de.paths.markdownPath, editedMd, 'utf8')

    const loaded = loadProjectMemory(root)
    expect(loaded.reconciledFromMarkdown).toBe(true)
    expect(loaded.activeInvariants).toHaveLength(1)
    expect(loaded.activeInvariants[0]?.summary).toBe('Always run typecheck before committing')
    expect(loaded.entries.some((e) => e.id === inv.entry.id)).toBe(false)
    expect(loaded.activeDeadEnds).toHaveLength(1)
    expect(loaded.activeDeadEnds[0]?.rootCause).toBe('Refined human root cause')
    // Preserved fileHashes from memory.json since paths did not change!
    expect(loaded.activeDeadEnds[0]?.fileHashes).toEqual({
      'app.ts': sha256('export const x = 1\n'),
    })
  })

  it('keeps an expired dead end active after human reactivation in .sprawl/memory.md and deduplicates colliding IDs', () => {
    const root = makeTempDir()
    writeFileSync(join(root, 'app.ts'), 'export const v = 1\n', 'utf8')

    const inv = rememberProjectFact({
      rootPath: root,
      kind: 'invariant',
      summary: 'Keep strict types enabled',
      runId: 'run-1',
    })
    const de = rememberProjectFact({
      rootPath: root,
      kind: 'dead_end',
      summary: 'Use sync polling loop',
      rootCause: 'Blocks main thread',
      paths: ['app.ts'],
      runId: 'run-1',
    })

    // Modify app.ts so de expires automatically on load
    writeFileSync(join(root, 'app.ts'), 'export const v = 2\n', 'utf8')
    const expiredLoad = loadProjectMemory(root)
    expect(expiredLoad.newlyExpiredIds).toEqual([de.entry.id])
    expect(expiredLoad.expiredDeadEnds).toHaveLength(1)

    // Human moves de back under ## Dead Ends and copy-pastes inv without changing its [id]
    const editedMd = [
      '# Sprawl Project Memory',
      '',
      '## Invariants',
      '',
      `### [${inv.entry.id}] Keep strict types enabled`,
      '',
      `### [${inv.entry.id}] Keep strict types enabled (copied for another rule)`,
      '',
      '## Dead Ends',
      '',
      `### [${de.entry.id}] Use sync polling loop`,
      '- **Root Cause:** Blocks main thread',
      '- **Paths:** `app.ts`',
      '',
    ].join('\n')
    writeFileSync(de.paths.markdownPath, editedMd, 'utf8')

    // Reactivated dead end must stay active on the same load with refreshed hash for v2,
    // and duplicated invariant ID must receive a fresh unique ID.
    const reloaded = loadProjectMemory(root)
    expect(reloaded.reconciledFromMarkdown).toBe(true)
    expect(reloaded.newlyExpiredIds).toEqual([])
    expect(reloaded.activeDeadEnds).toHaveLength(1)
    expect(reloaded.expiredDeadEnds).toHaveLength(0)
    expect(reloaded.activeDeadEnds[0]?.id).toBe(de.entry.id)
    expect(reloaded.activeDeadEnds[0]?.fileHashes).toEqual({
      'app.ts': sha256('export const v = 2\n'),
    })

    expect(reloaded.activeInvariants).toHaveLength(2)
    const invIds = reloaded.activeInvariants.map((entry) => entry.id)
    expect(new Set(invIds).size).toBe(2)
    expect(invIds[0]).toBe(inv.entry.id)

    // Forgetting original inv.entry.id must remove only the original entry, not the duplicate!
    const forgotten = forgetProjectFact({ rootPath: root, id: inv.entry.id })
    expect(forgotten.removed.id).toBe(inv.entry.id)
    expect(forgotten.totalEntries).toBe(2)
    const afterForget = loadProjectMemory(root)
    expect(afterForget.activeInvariants).toHaveLength(1)
    expect(afterForget.activeInvariants[0]?.summary).toBe(
      'Keep strict types enabled (copied for another rule)',
    )

    // Subsequent edit to app.ts -> v3 expires the reactivated dead end again
    writeFileSync(join(root, 'app.ts'), 'export const v = 3\n', 'utf8')
    const reExpired = loadProjectMemory(root)
    expect(reExpired.newlyExpiredIds).toEqual([de.entry.id])
    expect(reExpired.expiredDeadEnds).toHaveLength(1)
  })

  it('supports hand-authored .sprawl/memory.md when memory.json does not yet exist', () => {
    const root = makeTempDir()
    const paths = resolveProjectMemoryPaths(root)
    mkdirSync(paths.sprawlDir, { recursive: true })
    writeFileSync(
      paths.markdownPath,
      '# Sprawl Project Memory\n\n## Invariants\n\n- Manual invariant from human\n',
      'utf8',
    )

    const loaded = loadProjectMemory(root)
    expect(loaded.exists).toBe(true)
    expect(loaded.reconciledFromMarkdown).toBe(true)
    expect(loaded.activeInvariants).toHaveLength(1)
    expect(loaded.activeInvariants[0]?.summary).toBe('Manual invariant from human')
    expect(existsSync(paths.jsonPath)).toBe(true)
  })

  it('validates paths, rejects symlink escapes in file hashes, and rejects corrupt JSON/schema', () => {
    const root = makeTempDir()
    const outsideDir = makeTempDir('sprawl-outside-')
    const outsideFile = join(outsideDir, 'secret.txt')
    writeFileSync(outsideFile, 'do-not-read\n', 'utf8')
    symlinkSync(outsideFile, join(root, 'escape-link.txt'))

    expect(() =>
      rememberProjectFact({
        rootPath: root,
        kind: 'invariant',
        summary: 'Bad traversal path',
        paths: ['../outside.txt'],
        runId: 'run-1',
      }),
    ).toThrow(StoreValidationError)

    expect(() =>
      rememberProjectFact({
        rootPath: root,
        kind: 'invariant',
        summary: 'Bad internal path',
        paths: ['.sprawl/memory.json'],
        runId: 'run-1',
      }),
    ).toThrow(StoreValidationError)

    expect(() =>
      rememberProjectFact({
        rootPath: root,
        kind: 'invariant',
        summary: 'Invariant with rootCause',
        rootCause: 'Not allowed',
        runId: 'run-1',
      }),
    ).toThrow(StoreValidationError)

    // Symlink pointing outside root must not be hashed
    expect(computeProjectFileHashes(root, ['escape-link.txt'])).toBeUndefined()

    // Fallback workspace hashing works when file exists only in workspacePath
    const ws = makeTempDir('sprawl-ws-')
    writeFileSync(join(ws, 'draft.ts'), 'export const draft = 1\n', 'utf8')
    expect(computeProjectFileHashes(root, ['draft.ts'], ws)).toEqual({
      'draft.ts': sha256('export const draft = 1\n'),
    })

    // Corrupt JSON and bad schemaVersion throw StoreValidationError
    const paths = resolveProjectMemoryPaths(root)
    mkdirSync(paths.sprawlDir, { recursive: true })
    writeFileSync(paths.jsonPath, '{bad json', 'utf8')
    expect(() => loadProjectMemory(root)).toThrow(StoreValidationError)

    writeFileSync(
      paths.jsonPath,
      JSON.stringify({ schemaVersion: 99, updatedAt: '2027-01-01T00:00:00.000Z', entries: [] }),
      'utf8',
    )
    expect(() => loadProjectMemory(root)).toThrow(StoreValidationError)
  })

  it('formats a concise, bounded Project Memory prompt section and returns null when empty', () => {
    expect(
      formatProjectMemoryPromptSection({ activeInvariants: [], activeDeadEnds: [] }),
    ).toBeNull()

    const doc: ProjectMemoryDocument = {
      schemaVersion: 1,
      updatedAt: '2027-01-01T12:00:00.000Z',
      entries: Array.from({ length: 20 }, (_, i) =>
        i % 2 === 0
          ? {
              kind: 'invariant' as const,
              id: `inv-${String(i).padStart(8, '0')}`,
              summary: `Invariant #${String(i)}: ${'x'.repeat(200)}`,
              evidence: `Evidence for ${String(i)}`,
              paths: [`src/file-${String(i)}.ts`],
              runId: 'run-1',
              createdAt: '2027-01-01T12:00:00.000Z',
              updatedAt: '2027-01-01T12:00:00.000Z',
            }
          : {
              kind: 'dead_end' as const,
              id: `de-${String(i).padStart(8, '0')}`,
              hypothesis: `Dead end #${String(i)}: ${'y'.repeat(200)}`,
              rootCause: `Root cause #${String(i)}`,
              reopenIf: `Reopen condition #${String(i)}`,
              paths: [`src/file-${String(i)}.ts`],
              status: 'active' as const,
              runId: 'run-1',
              createdAt: '2027-01-01T12:00:00.000Z',
              updatedAt: '2027-01-01T12:00:00.000Z',
            },
      ),
    }

    expect(renderProjectMemoryMarkdown(doc)).toContain('## Invariants')

    const activeInvariants = doc.entries.filter((e) => e.kind === 'invariant')
    const activeDeadEnds = doc.entries.filter((e) => e.kind === 'dead_end')

    const bounded = formatProjectMemoryPromptSection(
      { activeInvariants, activeDeadEnds },
      { maxInvariants: 3, maxDeadEnds: 2, maxChars: 1_200, maxEntryChars: 80 },
    )
    expect(bounded).not.toBeNull()
    expect(bounded!.length).toBeLessThanOrEqual(1_200)
    expect(bounded).toContain('## Project Memory (`.sprawl/memory.md`)')
    expect(bounded).toContain('### Verified Invariants')
    expect(bounded).toContain('### Active Dead Ends')
    expect(bounded).toContain('omitted; see `.sprawl/memory.md`')
  })
})
