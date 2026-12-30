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
      expect(first.currentVersion).toBe(1)
      expect(first.applied).toHaveLength(1)
      expect(first.applied[0]?.name).toBe('initial_schema')
      expect(first.applied[0]?.appliedAt).toMatch(ISO_UTC_MS_REGEX)

      const second = runMigrations(db)
      expect(second.applied).toEqual([])
      expect(second.currentVersion).toBe(1)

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

  it('applies incremental migrations and rolls back cleanly on failure', () => {
    const db = new DatabaseSync(':memory:')
    try {
      runMigrations(db)

      const v2Success: Migration = {
        version: 2,
        name: 'add_test_marker',
        up(conn) {
          conn.exec('CREATE TABLE migration_marker (id INTEGER PRIMARY KEY)')
        },
      }
      const v3Broken: Migration = {
        version: 3,
        name: 'broken_step',
        up(conn) {
          conn.exec('CREATE TABLE partial_table (id INTEGER PRIMARY KEY)')
          conn.exec('INVALID SQL SYNTAX HERE')
        },
      }

      expect(() => runMigrations(db, { migrations: [...MIGRATIONS, v2Success, v3Broken] })).toThrow(
        MigrationError,
      )

      expect(getCurrentSchemaVersion(db)).toBe(2)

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
        migrations: [...MIGRATIONS, { version: 2, name: 'extra', up() {} }],
      })

      expect(() => runMigrations(db)).toThrow(MigrationError)

      expect(() =>
        runMigrations(db, {
          migrations: [
            { version: 1, name: 'renamed_initial', up() {} },
            { version: 2, name: 'extra', up() {} },
          ],
        }),
      ).toThrow(MigrationError)
    } finally {
      db.close()
    }
  })
})
