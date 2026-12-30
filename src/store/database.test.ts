import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  getDatabasePragmas,
  openDatabase,
  withTransaction,
} from '@/store/database'
import { createRunWithDefaultChannels, getRun } from '@/store/run-repo'
import { StoreNotFoundError, StoreValidationError } from '@/store/types'

const tempDirs: string[] = []

function makeTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sprawl-db-test-'))
  tempDirs.push(dir)
  return join(dir, 'nested', 'state.db')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('SQLite database lifecycle, pragmas, transactions, and WAL concurrency', () => {
  it('configures WAL mode, foreign keys, and 5000ms busy timeout on file-backed DBs', () => {
    const dbPath = makeTempDbPath()
    const db = openDatabase(dbPath)
    try {
      const pragmas = getDatabasePragmas(db)
      expect(pragmas).toEqual({
        journalMode: 'wal',
        foreignKeys: true,
        busyTimeout: DEFAULT_BUSY_TIMEOUT_MS,
      })

      expect(existsSync(dbPath)).toBe(true)

      // Enforce foreign keys strictly: inserting an agent for a nonexistent run must fail
      expect(() =>
        db
          .prepare(
            `INSERT INTO agents (
              id, run_id, parent_id, depth, role, hypothesis, angle,
              profile_name, harness, model, status, cli_session_id,
              workspace_path, scoped_channel_id, last_activity_at, created_at, updated_at
            ) VALUES (
              'a1', 'missing-run', NULL, 0, 'worker', 'h', 'a',
              'p', 'agy', NULL, 'queued', NULL, '/tmp/w', NULL,
              '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
            )`,
          )
          .run(),
      ).toThrow(/FOREIGN KEY constraint failed/i)
    } finally {
      db.close()
    }
  })

  it('rejects invalid busyTimeoutMs and supports readOnly connections', () => {
    const dbPath = makeTempDbPath()
    expect(() => openDatabase(dbPath, { busyTimeoutMs: -1 })).toThrow(StoreValidationError)
    expect(() => openDatabase(dbPath, { readOnly: true })).toThrow(StoreNotFoundError)

    const writer = openDatabase(dbPath)
    createRunWithDefaultChannels(writer, {
      id: 'run-ro',
      prompt: 'test',
      mode: 'non-repo',
      rootPath: '/tmp/work',
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 4,
    })
    writer.close()

    const reader = openDatabase(dbPath, { readOnly: true })
    try {
      expect(getDatabasePragmas(reader).foreignKeys).toBe(true)
      expect(getRun(reader, 'run-ro')?.prompt).toBe('test')
      expect(() =>
        reader.prepare("UPDATE runs SET status = 'completed' WHERE id = 'run-ro'").run(),
      ).toThrow()
    } finally {
      reader.close()
    }
  })

  it('supports nested transactions via SAVEPOINT with partial rollback', () => {
    const db = openDatabase(':memory:')
    try {
      const result = withTransaction(db, () => {
        const created = createRunWithDefaultChannels(db, {
          id: 'run-outer',
          prompt: 'outer',
          mode: 'repo',
          rootPath: '/tmp/repo',
          branchFactor: 3,
          maxDepth: 2,
          maxAgents: 10,
          maxConcurrent: 4,
        })

        expect(() =>
          withTransaction(db, () => {
            createRunWithDefaultChannels(db, {
              id: 'run-inner',
              prompt: 'inner',
              mode: 'repo',
              rootPath: '/tmp/repo',
              branchFactor: 3,
              maxDepth: 2,
              maxAgents: 10,
              maxConcurrent: 4,
            })
            throw new Error('rollback inner only')
          }),
        ).toThrow('rollback inner only')

        return created.run.id
      })

      expect(result).toBe('run-outer')
      expect(getRun(db, 'run-outer')).not.toBeNull()
      expect(getRun(db, 'run-inner')).toBeNull()
    } finally {
      db.close()
    }
  })

  it('supports concurrent WAL readers alongside an active writer connection', () => {
    const dbPath = makeTempDbPath()
    const connA = openDatabase(dbPath)
    const connB = openDatabase(dbPath)
    try {
      createRunWithDefaultChannels(connA, {
        id: 'run-wal',
        prompt: 'initial',
        mode: 'repo',
        rootPath: '/tmp/repo',
        branchFactor: 3,
        maxDepth: 3,
        maxAgents: 20,
        maxConcurrent: 6,
      })

      // Open a read snapshot on connB
      connB.exec('BEGIN DEFERRED')
      expect(getRun(connB, 'run-wal')?.status).toBe('running')

      // While connB holds a read transaction, connA commits a write (enabled by WAL mode)
      withTransaction(connA, () => {
        connA.prepare("UPDATE runs SET status = 'paused_human' WHERE id = 'run-wal'").run()
      })

      // connB still sees its consistent snapshot until its read transaction finishes
      expect(getRun(connB, 'run-wal')?.status).toBe('running')
      connB.exec('COMMIT')

      // After finishing its snapshot, connB sees connA's committed write
      expect(getRun(connB, 'run-wal')?.status).toBe('paused_human')
    } finally {
      connB.close()
      connA.close()
    }
  })
})
