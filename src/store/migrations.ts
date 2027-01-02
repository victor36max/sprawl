import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { MigrationError, nowIso, type Clock, type SchemaMigrationRecord } from '@/store/types'

export interface Migration {
  readonly version: number
  readonly name: string
  readonly up: (db: DatabaseSync) => void
}

export interface RunMigrationsOptions {
  readonly migrations?: readonly Migration[]
  readonly clock?: Clock
}

export interface RunMigrationsResult {
  readonly applied: readonly SchemaMigrationRecord[]
  readonly currentVersion: number
}

const INITIAL_SCHEMA_SQL = `
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  prompt TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('repo', 'non-repo')),
  root_path TEXT NOT NULL,
  base_commit TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'paused_human', 'completed', 'failed', 'cancelled')),
  branch_factor INTEGER NOT NULL,
  max_depth INTEGER NOT NULL,
  max_agents INTEGER NOT NULL,
  max_concurrent INTEGER NOT NULL,
  verify_cmd TEXT,
  verify_mode TEXT CHECK (verify_mode IN ('pass-fail', 'numeric')),
  verify_direction TEXT CHECK (verify_direction IN ('max', 'min')),
  target_score REAL,
  winner_proposal_id TEXT,
  config_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  parent_id TEXT REFERENCES agents(id),
  depth INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('worker', 'critic')),
  hypothesis TEXT NOT NULL,
  angle TEXT NOT NULL,
  profile_name TEXT NOT NULL,
  harness TEXT NOT NULL,
  model TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'sleeping', 'pruned', 'completed', 'failed', 'cancelled')),
  cli_session_id TEXT,
  workspace_path TEXT NOT NULL,
  scoped_channel_id TEXT,
  turn_count INTEGER NOT NULL DEFAULT 0,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  last_activity_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE channels (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  kind TEXT NOT NULL CHECK (kind IN ('scoped', 'findings', 'dead_ends', 'global')),
  name TEXT NOT NULL,
  owner_agent_id TEXT REFERENCES agents(id),
  created_at TEXT NOT NULL
);

CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id),
  channel_id TEXT NOT NULL REFERENCES channels(id),
  sender_agent_id TEXT,
  sender_label TEXT NOT NULL,
  body TEXT NOT NULL,
  metadata_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE message_reads (
  agent_id TEXT NOT NULL REFERENCES agents(id),
  channel_id TEXT NOT NULL REFERENCES channels(id),
  last_read_message_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, channel_id)
);

CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  summary TEXT NOT NULL,
  artifacts_json TEXT NOT NULL,
  verifier_exit_code INTEGER,
  verifier_score REAL,
  verifier_output TEXT,
  critic_agent_id TEXT REFERENCES agents(id),
  critic_verdict TEXT CHECK (critic_verdict IN ('pending', 'approved', 'rejected')),
  critic_feedback TEXT,
  human_decision TEXT CHECK (human_decision IN ('pending', 'accepted', 'steered', 'expanded', 'rejected')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id),
  agent_id TEXT REFERENCES agents(id),
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_agents_run_status ON agents(run_id, status);
CREATE INDEX idx_agents_run_parent ON agents(run_id, parent_id);
CREATE INDEX idx_agents_run_depth ON agents(run_id, depth);
CREATE INDEX idx_channels_run_kind ON channels(run_id, kind);
CREATE INDEX idx_channels_run_owner ON channels(run_id, owner_agent_id);
CREATE UNIQUE INDEX idx_channels_run_name ON channels(run_id, name);
CREATE INDEX idx_messages_channel_id ON messages(channel_id, id);
CREATE INDEX idx_messages_run_channel_id ON messages(run_id, channel_id, id);
CREATE INDEX idx_proposals_run_created ON proposals(run_id, created_at);
CREATE INDEX idx_proposals_agent ON proposals(agent_id);
CREATE INDEX idx_events_run_id ON events(run_id, id);
CREATE INDEX idx_events_agent_id ON events(agent_id, id);
`

const ADD_RUN_WORKSPACE_MODE_SQL = `
ALTER TABLE runs
  ADD COLUMN workspace_mode TEXT
  CHECK (workspace_mode IN ('worktree', 'shared', 'sandbox'));

UPDATE runs
  SET workspace_mode = CASE WHEN mode = 'repo' THEN 'worktree' ELSE 'sandbox' END
  WHERE workspace_mode IS NULL;
`

const ADD_AGENT_SPECIALIZATION_AND_TURN_BUDGET_SQL = `
ALTER TABLE agents
  ADD COLUMN specialization TEXT
  CHECK (specialization IN ('explorer', 'falsifier', 'synthesizer'));

ALTER TABLE agents
  ADD COLUMN turn_budget INTEGER
  CHECK (turn_budget IS NULL OR turn_budget >= 1);
`

const ADD_ELITES_ARCHIVE_SQL = `
CREATE TABLE elites (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  niche TEXT NOT NULL,
  harness TEXT NOT NULL,
  profile_name TEXT NOT NULL,
  summary TEXT NOT NULL,
  evidence TEXT NOT NULL,
  score REAL,
  snapshot_ref TEXT,
  parent_elite_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_elites_run_niche ON elites(run_id, niche);
CREATE INDEX idx_elites_run_updated ON elites(run_id, updated_at);
CREATE INDEX idx_elites_agent ON elites(agent_id);
`

const ADD_USER_QUESTIONS_SQL = `
CREATE TABLE user_questions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  question TEXT NOT NULL,
  context TEXT,
  options_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'answered', 'auto_proceeded', 'dismissed')),
  answer TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT
);

CREATE INDEX idx_user_questions_run_created ON user_questions(run_id, created_at);
CREATE INDEX idx_user_questions_run_status ON user_questions(run_id, status);
CREATE INDEX idx_user_questions_agent ON user_questions(agent_id);
`

const ADD_PROPOSAL_SOURCE_AGENT_ID_SQL = `
ALTER TABLE proposals
  ADD COLUMN source_agent_id TEXT REFERENCES agents(id);
`

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    up(db) {
      db.exec(INITIAL_SCHEMA_SQL)
    },
  },
  {
    version: 2,
    name: 'add_run_workspace_mode',
    up(db) {
      db.exec(ADD_RUN_WORKSPACE_MODE_SQL)
    },
  },
  {
    version: 3,
    name: 'add_agent_specialization_and_turn_budget',
    up(db) {
      db.exec(ADD_AGENT_SPECIALIZATION_AND_TURN_BUDGET_SQL)
    },
  },
  {
    version: 4,
    name: 'add_elites_archive',
    up(db) {
      db.exec(ADD_ELITES_ARCHIVE_SQL)
    },
  },
  {
    version: 5,
    name: 'add_user_questions',
    up(db) {
      db.exec(ADD_USER_QUESTIONS_SQL)
    },
  },
  {
    version: 6,
    name: 'add_proposal_source_agent_id',
    up(db) {
      db.exec(ADD_PROPOSAL_SOURCE_AGENT_ID_SQL)
    },
  },
]

const CREATE_MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
`

function mapMigrationRow(row: Record<string, SQLOutputValue>): SchemaMigrationRecord {
  const version = row['version']
  const name = row['name']
  const appliedAt = row['applied_at']
  if (typeof version !== 'number' || typeof name !== 'string' || typeof appliedAt !== 'string') {
    throw new MigrationError('Corrupt schema_migrations row encountered')
  }
  return { version, name, appliedAt }
}

function validateMigrations(migrations: readonly Migration[]): void {
  let previousVersion = 0
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version <= 0) {
      throw new MigrationError(`Invalid migration version: ${String(migration.version)}`)
    }
    if (migration.version <= previousVersion) {
      throw new MigrationError(
        `Migrations must be strictly ascending: version ${String(migration.version)} follows ${String(previousVersion)}`,
      )
    }
    if (migration.name.trim().length === 0) {
      throw new MigrationError(`Migration ${String(migration.version)} must have a non-empty name`)
    }
    previousVersion = migration.version
  }
}

export function getAppliedMigrations(db: DatabaseSync): SchemaMigrationRecord[] {
  const tableRow = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations' LIMIT 1",
    )
    .get()
  if (!tableRow) {
    return []
  }
  const rows = db
    .prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC')
    .all()
  return rows.map((row) => mapMigrationRow(row))
}

export function getCurrentSchemaVersion(db: DatabaseSync): number {
  const applied = getAppliedMigrations(db)
  const last = applied[applied.length - 1]
  return last ? last.version : 0
}

export function runMigrations(
  db: DatabaseSync,
  options: RunMigrationsOptions = {},
): RunMigrationsResult {
  const migrations = options.migrations ?? MIGRATIONS
  validateMigrations(migrations)

  db.exec(CREATE_MIGRATIONS_TABLE_SQL)

  const existing = getAppliedMigrations(db)
  const appliedByVersion = new Map<number, SchemaMigrationRecord>(
    existing.map((record) => [record.version, record]),
  )

  const latestKnownVersion = migrations[migrations.length - 1]?.version ?? 0
  const highestApplied = existing[existing.length - 1]?.version ?? 0
  if (highestApplied > latestKnownVersion) {
    throw new MigrationError(
      `Database schema version ${String(highestApplied)} is newer than supported version ${String(latestKnownVersion)}`,
    )
  }

  for (const migration of migrations) {
    const existingRecord = appliedByVersion.get(migration.version)
    if (existingRecord && existingRecord.name !== migration.name) {
      throw new MigrationError(
        `Migration version ${String(migration.version)} mismatch: database has "${existingRecord.name}", code expects "${migration.name}"`,
      )
    }
  }

  const newlyApplied: SchemaMigrationRecord[] = []
  const insertMigration = db.prepare(
    'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
  )

  for (const migration of migrations) {
    if (appliedByVersion.has(migration.version)) {
      continue
    }

    const appliedAt = nowIso(options.clock)
    db.exec('BEGIN IMMEDIATE')
    try {
      migration.up(db)
      insertMigration.run(migration.version, migration.name, appliedAt)
      db.exec('COMMIT')
    } catch (error) {
      if (db.isTransaction) {
        db.exec('ROLLBACK')
      }
      const message = error instanceof Error ? error.message : String(error)
      throw new MigrationError(
        `Failed applying migration ${String(migration.version)} (${migration.name}): ${message}`,
        { cause: error },
      )
    }

    const record: SchemaMigrationRecord = {
      version: migration.version,
      name: migration.name,
      appliedAt,
    }
    newlyApplied.push(record)
    appliedByVersion.set(migration.version, record)
  }

  return {
    applied: newlyApplied,
    currentVersion: Math.max(highestApplied, latestKnownVersion),
  }
}
