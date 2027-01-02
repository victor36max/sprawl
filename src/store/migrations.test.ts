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
      expect(first.currentVersion).toBe(6)
      expect(first.applied).toHaveLength(6)
      expect(first.applied[0]?.name).toBe('initial_schema')
      expect(first.applied[1]?.name).toBe('add_run_workspace_mode')
      expect(first.applied[2]?.name).toBe('add_agent_specialization_and_turn_budget')
      expect(first.applied[3]?.name).toBe('add_elites_archive')
      expect(first.applied[4]?.name).toBe('add_user_questions')
      expect(first.applied[5]?.name).toBe('add_proposal_source_agent_id')
      expect(first.applied[0]?.appliedAt).toMatch(ISO_UTC_MS_REGEX)

      const second = runMigrations(db)
      expect(second.applied).toEqual([])
      expect(second.currentVersion).toBe(6)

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
          'elites',
          'user_questions',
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
      expect(migrated.currentVersion).toBe(6)
      expect(migrated.applied.map((m) => m.name)).toEqual([
        'add_run_workspace_mode',
        'add_agent_specialization_and_turn_budget',
        'add_elites_archive',
        'add_user_questions',
        'add_proposal_source_agent_id',
      ])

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

  it('migrates v2 historical agents forward cleanly without touching legacy role and maps v2 read-only rows to null specialization/turnBudget', () => {
    const db = new DatabaseSync(':memory:')
    try {
      const v2Only = MIGRATIONS.slice(0, 2)
      const first = runMigrations(db, { migrations: v2Only })
      expect(first.currentVersion).toBe(2)

      db.prepare(
        `INSERT INTO runs (
          id, prompt, mode, workspace_mode, root_path, base_commit, status,
          branch_factor, max_depth, max_agents, max_concurrent,
          config_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'legacy-v2-run',
        'Historical run before specialization',
        'repo',
        'worktree',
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

      const insertAgent = db.prepare(
        `INSERT INTO agents (
          id, run_id, parent_id, depth, role, hypothesis, angle,
          profile_name, harness, model, status, cli_session_id,
          workspace_path, scoped_channel_id, turn_count, tokens_in,
          tokens_out, cost_usd, last_activity_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?)`,
      )
      insertAgent.run(
        'a0',
        'legacy-v2-run',
        null,
        0,
        'worker',
        'Root lead',
        'Lead',
        'agy',
        'agy',
        null,
        'sleeping',
        null,
        '/tmp/repo/wt/a0',
        null,
        '2026-12-30T10:00:00.000Z',
        '2026-12-30T10:00:00.000Z',
        '2026-12-30T10:00:00.000Z',
      )
      insertAgent.run(
        'critic-legacy',
        'legacy-v2-run',
        null,
        0,
        'critic',
        'Legacy critic',
        'Audit',
        'claude',
        'claude',
        null,
        'completed',
        null,
        '/tmp/repo/wt/a0',
        null,
        '2026-12-30T10:00:00.000Z',
        '2026-12-30T10:00:00.000Z',
        '2026-12-30T10:00:00.000Z',
      )

      // Migrate v2 -> v6
      const migrated = runMigrations(db)
      expect(migrated.currentVersion).toBe(6)
      expect(migrated.applied.map((m) => m.name)).toEqual([
        'add_agent_specialization_and_turn_budget',
        'add_elites_archive',
        'add_user_questions',
        'add_proposal_source_agent_id',
      ])

      const rows = db
        .prepare('SELECT id, role, specialization, turn_budget FROM agents ORDER BY id ASC')
        .all()
      expect(rows).toEqual([
        { id: 'a0', role: 'worker', specialization: null, turn_budget: null },
        { id: 'critic-legacy', role: 'critic', specialization: null, turn_budget: null },
      ])

      // CHECK constraints enforce valid specialization and positive turn_budget
      expect(() =>
        db.prepare("UPDATE agents SET specialization = 'invalid' WHERE id = 'a0'").run(),
      ).toThrow()
      expect(() => db.prepare("UPDATE agents SET turn_budget = 0 WHERE id = 'a0'").run()).toThrow()

      // elites UNIQUE(run_id, niche) constraint is enforced by migration v4
      const insertElite = db.prepare(
        `INSERT INTO elites (
          id, run_id, agent_id, niche, harness, profile_name,
          summary, evidence, score, snapshot_ref, parent_elite_ids_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)`,
      )
      insertElite.run(
        'elite-1',
        'legacy-v2-run',
        'a0',
        'minimal-patch',
        'agy',
        'agy',
        'First elite',
        'Tests pass',
        10,
        'refs/sprawl/legacy-v2-run/a0',
        '2026-12-30T10:00:00.000Z',
        '2026-12-30T10:00:00.000Z',
      )
      expect(() =>
        insertElite.run(
          'elite-2',
          'legacy-v2-run',
          'a0',
          'minimal-patch',
          'agy',
          'agy',
          'Duplicate niche',
          'Tests pass',
          11,
          'refs/sprawl/legacy-v2-run/a0',
          '2026-12-30T10:00:01.000Z',
          '2026-12-30T10:00:01.000Z',
        ),
      ).toThrow()
    } finally {
      db.close()
    }
  })

  it('migrates v5 databases to v6 preserving existing proposals with null source_agent_id', () => {
    const db = new DatabaseSync(':memory:')
    try {
      runMigrations(db, { migrations: MIGRATIONS.slice(0, 5) })
      expect(getCurrentSchemaVersion(db)).toBe(5)

      db.prepare(
        `INSERT INTO runs (id, prompt, mode, workspace_mode, root_path, status, branch_factor, max_depth, max_agents, max_concurrent, config_json, created_at, updated_at)
         VALUES ('run-v5', 'prompt', 'repo', 'worktree', '/tmp/r', 'running', 2, 2, 6, 2, '{}', '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z')`,
      ).run()
      db.prepare(
        `INSERT INTO agents (id, run_id, parent_id, depth, role, hypothesis, angle, profile_name, harness, status, workspace_path, last_activity_at, created_at, updated_at)
         VALUES ('a0', 'run-v5', NULL, 0, 'worker', 'lead', 'lead', 'agy', 'agy', 'running', '/tmp/r/a0', '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z')`,
      ).run()
      db.prepare(
        `INSERT INTO agents (id, run_id, parent_id, depth, role, hypothesis, angle, profile_name, harness, status, workspace_path, last_activity_at, created_at, updated_at)
         VALUES ('a2', 'run-v5', 'a0', 1, 'worker', 'child', 'child', 'pi', 'pi', 'completed', '/tmp/r/a2', '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z')`,
      ).run()
      db.prepare(
        `INSERT INTO proposals (id, run_id, agent_id, summary, artifacts_json, created_at, updated_at)
         VALUES ('p-old', 'run-v5', 'a0', 'Legacy proposal', '[]', '2026-12-30T00:00:01.000Z', '2026-12-30T00:00:01.000Z')`,
      ).run()

      const upgraded = runMigrations(db)
      expect(upgraded.currentVersion).toBe(6)
      expect(upgraded.applied.map((m) => m.name)).toEqual(['add_proposal_source_agent_id'])

      const oldRow = db.prepare('SELECT source_agent_id FROM proposals WHERE id = ?').get('p-old')
      expect(oldRow?.['source_agent_id']).toBeNull()

      db.prepare(
        `INSERT INTO proposals (id, run_id, agent_id, source_agent_id, summary, artifacts_json, created_at, updated_at)
         VALUES ('p-new', 'run-v5', 'a0', 'a2', 'Promoted child branch', '[]', '2026-12-30T00:00:02.000Z', '2026-12-30T00:00:02.000Z')`,
      ).run()
      const newRow = db.prepare('SELECT source_agent_id FROM proposals WHERE id = ?').get('p-new')
      expect(newRow?.['source_agent_id']).toBe('a2')
    } finally {
      db.close()
    }
  })

  it('applies incremental migrations and rolls back cleanly on failure', () => {
    const db = new DatabaseSync(':memory:')
    try {
      runMigrations(db)

      const v7Success: Migration = {
        version: 7,
        name: 'add_test_marker',
        up(conn) {
          conn.exec('CREATE TABLE migration_marker (id INTEGER PRIMARY KEY)')
        },
      }
      const v8Broken: Migration = {
        version: 8,
        name: 'broken_step',
        up(conn) {
          conn.exec('CREATE TABLE partial_table (id INTEGER PRIMARY KEY)')
          conn.exec('INVALID SQL SYNTAX HERE')
        },
      }

      expect(() => runMigrations(db, { migrations: [...MIGRATIONS, v7Success, v8Broken] })).toThrow(
        MigrationError,
      )

      expect(getCurrentSchemaVersion(db)).toBe(7)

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
        migrations: [...MIGRATIONS, { version: 7, name: 'extra', up() {} }],
      })

      expect(() => runMigrations(db)).toThrow(MigrationError)

      expect(() =>
        runMigrations(db, {
          migrations: [
            { version: 1, name: 'renamed_initial', up() {} },
            { version: 2, name: 'add_run_workspace_mode', up() {} },
            { version: 3, name: 'add_agent_specialization_and_turn_budget', up() {} },
            { version: 4, name: 'add_elites_archive', up() {} },
            { version: 5, name: 'add_user_questions', up() {} },
            { version: 6, name: 'add_proposal_source_agent_id', up() {} },
            { version: 7, name: 'extra', up() {} },
          ],
        }),
      ).toThrow(MigrationError)
    } finally {
      db.close()
    }
  })
})
