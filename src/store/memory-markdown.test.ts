import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProjectMemoryDocument } from '@/store/memory'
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
      rootPath: root,
      generateId: (kind) => `${kind === 'invariant' ? 'inv' : 'de'}-generated`,
    })
    expect(parsed).toHaveLength(3)
    expect(parsed[0]?.kind).toBe('invariant')
    expect(parsed[1]?.kind === 'dead_end' && parsed[1].status).toBe('active')
    expect(parsed[2]?.kind === 'dead_end' && parsed[2].status).toBe('expired')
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
