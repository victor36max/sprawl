import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  MIGRATIONS,
  getAppliedMigrations,
  getCurrentSchemaVersion,
  runMigrations,
  type Migration,
} from '@/store/migrations'
import { ISO_UTC_MS_REGEX, MigrationError } from '@/store/types'

describe('SQLite schema migrations', () => {
  it('applies initial schema idempotently and creates all core tables', () => {
    const db = new DatabaseSync(':memory:')
    try {
      expect(getAppliedMigrations(db)).toEqual([])
      expect(getCurrentSchemaVersion(db)).toBe(0)

      const first = runMigrations(db)
      expect(first.currentVersion).toBe(2)
      expect(first.applied).toHaveLength(2)
      expect(first.applied[0]?.name).toBe('initial_schema')
      expect(first.applied[1]?.name).toBe('add_run_workspace_mode')
      expect(first.applied[0]?.appliedAt).toMatch(ISO_UTC_MS_REGEX)

      const second = runMigrations(db)
      expect(second.applied).toEqual([])
      expect(second.currentVersion).toBe(2)

      const tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC")
        .all()
      const tableNames = tableRows.map((row) => String(row['name']))
      expect(tableNames).toEqual(
        expect.arrayContaining([
          'runs',
          'agents',
          'channels',
          'messages',
          'message_reads',
          'proposals',
          'events',
          'schema_migrations',
        ]),
      )
    } finally {
      db.close()
    }
  })

  it('migrates v1 runs forward cleanly, backfilling workspace_mode for repo and non-repo runs', () => {
    const db = new DatabaseSync(':memory:')
    try {
      const v1Only = MIGRATIONS.slice(0, 1)
      const first = runMigrations(db, { migrations: v1Only })
      expect(first.currentVersion).toBe(1)

      db.prepare(
        `INSERT INTO runs (
          id, prompt, mode, root_path, base_commit, status,
          branch_factor, max_depth, max_agents, max_concurrent,
          config_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'legacy-repo',
        'Legacy repo prompt',
        'repo',
        '/tmp/repo',
        'abc123',
        'running',
        3,
        2,
        10,
        4,
        '{}',
        '2026-12-30T10:00:00.000Z',
        '2026-12-30T10:00:00.000Z',
      )
      db.prepare(
        `INSERT INTO runs (
          id, prompt, mode, root_path, base_commit, status,
          branch_factor, max_depth, max_agents, max_concurrent,
          config_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'legacy-nonrepo',
        'Legacy research prompt',
        'non-repo',
        '/tmp/research',
        null,
        'completed',
        3,
        2,
        10,
        4,
        '{}',
        '2026-12-30T10:00:00.000Z',
        '2026-12-30T10:00:00.000Z',
      )

      const migrated = runMigrations(db)
      expect(migrated.currentVersion).toBe(2)
      expect(migrated.applied.map((m) => m.name)).toEqual(['add_run_workspace_mode'])

      const rows = db
        .prepare('SELECT id, mode, workspace_mode FROM runs ORDER BY id ASC')
        .all()
        .map((row) => ({
          id: String(row['id']),
          mode: String(row['mode']),
          workspace_mode: String(row['workspace_mode']),
        }))
      expect(rows).toEqual([
        { id: 'legacy-nonrepo', mode: 'non-repo', workspace_mode: 'sandbox' },
        { id: 'legacy-repo', mode: 'repo', workspace_mode: 'worktree' },
      ])
    } finally {
      db.close()
    }
  })

  it('applies incremental migrations and rolls back cleanly on failure', () => {
    const db = new DatabaseSync(':memory:')
    try {
      runMigrations(db)

      const v3Success: Migration = {
        version: 3,
        name: 'add_test_marker',
        up(conn) {
          conn.exec('CREATE TABLE migration_marker (id INTEGER PRIMARY KEY)')
        },
      }
      const v4Broken: Migration = {
        version: 4,
        name: 'broken_step',
        up(conn) {
          conn.exec('CREATE TABLE partial_table (id INTEGER PRIMARY KEY)')
          conn.exec('INVALID SQL SYNTAX HERE')
        },
      }

      expect(() => runMigrations(db, { migrations: [...MIGRATIONS, v3Success, v4Broken] })).toThrow(
        MigrationError,
      )

      expect(getCurrentSchemaVersion(db)).toBe(3)

      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => String(row['name']))
      expect(tables).toContain('migration_marker')
      expect(tables).not.toContain('partial_table')
    } finally {
      db.close()
    }
  })

  it('rejects out-of-order, mismatched, or newer-than-code schema versions', () => {
    const db = new DatabaseSync(':memory:')
    try {
      expect(() =>
        runMigrations(db, {
          migrations: [{ version: 0, name: 'zero', up() {} }],
        }),
      ).toThrow(MigrationError)

      expect(() =>
        runMigrations(db, {
          migrations: [
            { version: 2, name: 'second', up() {} },
            { version: 1, name: 'first', up() {} },
          ],
        }),
      ).toThrow(MigrationError)

      expect(() =>
        runMigrations(db, {
          migrations: [{ version: 1, name: '   ', up() {} }],
        }),
      ).toThrow(MigrationError)

      runMigrations(db, {
        migrations: [...MIGRATIONS, { version: 3, name: 'extra', up() {} }],
      })

      expect(() => runMigrations(db)).toThrow(MigrationError)

      expect(() =>
        runMigrations(db, {
          migrations: [
            { version: 1, name: 'renamed_initial', up() {} },
            { version: 2, name: 'add_run_workspace_mode', up() {} },
            { version: 3, name: 'extra', up() {} },
          ],
        }),
      ).toThrow(MigrationError)
    } finally {
      db.close()
    }
  })
})
