import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { computeProjectFileHashes, type ProjectMemoryDocument } from '@/store/memory'
import {
  formatProjectMemoryPromptSection,
  parseProjectMemoryMarkdown,
  renderProjectMemoryMarkdown,
} from '@/store/memory-markdown'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('store/memory-markdown', () => {
  it('renders and round-trips invariants, active dead ends, and expired dead ends', () => {
    const root = mkdtempSync(join(tmpdir(), 'sprawl-mem-md-'))
    tempDirs.push(root)
    writeFileSync(join(root, 'a.ts'), 'export const a = 1\n', 'utf8')

    const doc: ProjectMemoryDocument = {
      schemaVersion: 1,
      updatedAt: '2027-01-01T12:00:00.000Z',
      entries: [
        {
          kind: 'invariant',
          id: 'inv-11111111',
          summary: 'WAL mode is always enabled',
          evidence: 'src/store/database.ts',
          paths: ['a.ts'],
          runId: 'run-1',
          createdAt: '2027-01-01T10:00:00.000Z',
          updatedAt: '2027-01-01T10:00:00.000Z',
        },
        {
          kind: 'dead_end',
          id: 'de-22222222',
          hypothesis: 'Avoid sync sleep loops',
          rootCause: 'Blocks event loop',
          evidence: 'Measured 2s stall',
          reopenIf: 'Moved to worker thread',
          paths: ['a.ts'],
          baseCommit: 'abc1234',
          status: 'active',
          runId: 'run-1',
          createdAt: '2027-01-01T10:05:00.000Z',
          updatedAt: '2027-01-01T10:05:00.000Z',
        },
        {
          kind: 'dead_end',
          id: 'de-33333333',
          hypothesis: 'Old expired approach',
          rootCause: 'Stale file API',
          status: 'expired',
          expiredAt: '2027-01-01T11:00:00.000Z',
          expiredReason: 'Referenced file changed: a.ts',
          runId: 'run-0',
          createdAt: '2027-01-01T09:00:00.000Z',
          updatedAt: '2027-01-01T11:00:00.000Z',
        },
      ],
    }

    const md = renderProjectMemoryMarkdown(doc)
    expect(md).toContain('## Invariants')
    expect(md).toContain('## Dead Ends')
    expect(md).toContain('## Expired Dead Ends')

    const parsed = parseProjectMemoryMarkdown({
      markdown: md,
      existingEntries: doc.entries,
      computeFileHashes: (paths) => computeProjectFileHashes(root, paths),
      generateId: (kind) => `${kind === 'invariant' ? 'inv' : 'de'}-generated`,
    })
    expect(parsed).toHaveLength(3)
    expect(parsed[0]?.kind).toBe('invariant')
    expect(parsed[1]?.kind === 'dead_end' && parsed[1].status).toBe('active')
    expect(parsed[2]?.kind === 'dead_end' && parsed[2].status).toBe('expired')
  })

  it('recomputes fileHashes when an expired dead end is moved back to ## Dead Ends', () => {
    const staleHash = '0'.repeat(64)
    const freshHash = 'f'.repeat(64)
    let recomputedFor: readonly string[] | undefined

    const existingEntries: ProjectMemoryDocument['entries'] = [
      {
        kind: 'dead_end',
        id: 'de-expired1',
        hypothesis: 'Try eager cache preload',
        rootCause: 'Blows memory budget',
        paths: ['src/cache.ts'],
        fileHashes: { 'src/cache.ts': staleHash },
        status: 'expired',
        expiredAt: '2027-01-01T11:00:00.000Z',
        expiredReason: 'Referenced file changed: src/cache.ts',
        runId: 'run-1',
        createdAt: '2027-01-01T10:00:00.000Z',
        updatedAt: '2027-01-01T11:00:00.000Z',
      },
    ]

    const reactivatedMd = [
      '# Sprawl Project Memory',
      '',
      '## Dead Ends',
      '',
      '### [de-expired1] Try eager cache preload',
      '- **Root Cause:** Blows memory budget',
      '- **Paths:** `src/cache.ts`',
      '',
    ].join('\n')

    const parsed = parseProjectMemoryMarkdown({
      markdown: reactivatedMd,
      existingEntries,
      computeFileHashes: (paths) => {
        recomputedFor = paths
        return paths !== undefined ? { 'src/cache.ts': freshHash } : undefined
      },
      generateId: () => 'de-unused',
      clock: () => new Date('2027-01-01T12:00:00.000Z'),
    })

    expect(recomputedFor).toEqual(['src/cache.ts'])
    expect(parsed).toHaveLength(1)
    const entry = parsed[0]
    expect(entry?.kind).toBe('dead_end')
    if (entry?.kind !== 'dead_end') {
      throw new Error('Expected dead_end entry')
    }
    expect(entry.id).toBe('de-expired1')
    expect(entry.status).toBe('active')
    expect(entry.fileHashes).toEqual({ 'src/cache.ts': freshHash })
    expect(entry.expiredAt).toBeUndefined()
    expect(entry.expiredReason).toBeUndefined()
    expect(entry.runId).toBe('run-1')
    expect(entry.createdAt).toBe('2027-01-01T10:00:00.000Z')
  })

  it('assigns fresh unique IDs and fresh metadata/hashes for colliding ### [id] blocks', () => {
    const originalHash = '1'.repeat(64)
    const recomputedHash = '2'.repeat(64)
    let counter = 0

    const existingEntries: ProjectMemoryDocument['entries'] = [
      {
        kind: 'invariant',
        id: 'inv-orig',
        summary: 'Original invariant',
        runId: 'run-original',
        createdAt: '2027-01-01T08:00:00.000Z',
        updatedAt: '2027-01-01T08:00:00.000Z',
      },
      {
        kind: 'dead_end',
        id: 'de-orig',
        hypothesis: 'Original dead end',
        rootCause: 'Original cause',
        paths: ['a.ts'],
        fileHashes: { 'a.ts': originalHash },
        status: 'active',
        runId: 'run-original',
        createdAt: '2027-01-01T08:05:00.000Z',
        updatedAt: '2027-01-01T08:05:00.000Z',
      },
    ]

    const duplicatedMd = [
      '# Sprawl Project Memory',
      '',
      '## Invariants',
      '',
      '- Unlabeled invariant before explicit ID',
      '',
      '### [inv-orig] Original invariant',
      '',
      '### [inv-orig] Copied invariant',
      '',
      '## Dead Ends',
      '',
      '### [de-orig] Original dead end',
      '- **Root Cause:** Original cause',
      '- **Paths:** `a.ts`',
      '',
      '### [de-orig] Copied dead end',
      '- **Root Cause:** Copied cause',
      '- **Paths:** `a.ts`',
      '',
    ].join('\n')

    const parsed = parseProjectMemoryMarkdown({
      markdown: duplicatedMd,
      existingEntries,
      computeFileHashes: (paths) => (paths !== undefined ? { 'a.ts': recomputedHash } : undefined),
      generateId: (kind, usedIds) => {
        for (;;) {
          counter += 1
          const candidate = `${kind === 'invariant' ? 'inv' : 'de'}-fresh-${String(counter)}`
          if (!usedIds.has(candidate)) {
            return candidate
          }
        }
      },
      clock: () => new Date('2027-01-01T12:30:00.000Z'),
    })

    expect(parsed).toHaveLength(5)
    const ids = parsed.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(5)

    // Unlabeled invariant got fresh id not colliding with explicit inv-orig
    expect(parsed[0]?.id).toBe('inv-fresh-1')
    expect(parsed[0]?.runId).toBe('manual')

    // First inv-orig keeps original metadata; second gets fresh ID and fresh metadata
    expect(parsed[1]?.id).toBe('inv-orig')
    expect(parsed[1]?.runId).toBe('run-original')
    expect(parsed[1]?.createdAt).toBe('2027-01-01T08:00:00.000Z')
    expect(parsed[2]?.id).toBe('inv-fresh-2')
    expect(parsed[2]?.runId).toBe('manual')
    expect(parsed[2]?.createdAt).toBe('2027-01-01T12:30:00.000Z')

    // First de-orig preserves original hash/metadata; duplicate gets fresh ID, fresh metadata, and fresh hash
    const firstDe = parsed[3]
    const dupDe = parsed[4]
    if (firstDe?.kind !== 'dead_end' || dupDe?.kind !== 'dead_end') {
      throw new Error('Expected dead_end entries')
    }
    expect(firstDe.id).toBe('de-orig')
    expect(firstDe.runId).toBe('run-original')
    expect(firstDe.fileHashes).toEqual({ 'a.ts': originalHash })

    expect(dupDe.id).toBe('de-fresh-3')
    expect(dupDe.runId).toBe('manual')
    expect(dupDe.createdAt).toBe('2027-01-01T12:30:00.000Z')
    expect(dupDe.fileHashes).toEqual({ 'a.ts': recomputedHash })
  })

  it('caps rendered prompt output cleanly and returns null for empty memory', () => {
    expect(
      formatProjectMemoryPromptSection({ activeInvariants: [], activeDeadEnds: [] }),
    ).toBeNull()

    const rendered = formatProjectMemoryPromptSection(
      {
        activeInvariants: [
          {
            kind: 'invariant',
            id: 'inv-1',
            summary: 'Keep modules under 1200 lines',
            paths: ['src/store/memory.ts'],
            runId: 'run-1',
            createdAt: '2027-01-01T00:00:00.000Z',
            updatedAt: '2027-01-01T00:00:00.000Z',
          },
        ],
        activeDeadEnds: [
          {
            kind: 'dead_end',
            id: 'de-1',
            hypothesis: 'Use bun:sqlite',
            rootCause: 'Fails in Node Vitest',
            reopenIf: 'Vitest moves to Bun runtime',
            status: 'active',
            runId: 'run-1',
            createdAt: '2027-01-01T00:00:00.000Z',
            updatedAt: '2027-01-01T00:00:00.000Z',
          },
        ],
      },
      { maxChars: 2_000 },
    )
    expect(rendered).toContain('## Project Memory (`.sprawl/memory.md`)')
    expect(rendered).toContain('Keep modules under 1200 lines')
    expect(rendered).toContain('Use bun:sqlite')
  })
})
