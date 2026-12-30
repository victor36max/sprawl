import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { withTransaction } from '@/store/database'
import { mapChannelRow, mapRunRow } from '@/store/row-mappers'
import {
  DEFAULT_CHANNEL_NAMES,
  RUN_WORKSPACE_MODES,
  StoreNotFoundError,
  StoreValidationError,
  nowIso,
  type ChannelKind,
  type ChannelRecord,
  type Clock,
  type CreateRunInput,
  type CreateRunResult,
  type RunRecord,
  type RunStatus,
  type RunWorkspaceMode,
  type UpdateRunConfigInput,
} from '@/store/types'

function assertPositiveInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new StoreValidationError(
      `${label} must be a positive integer, received: ${String(value)}`,
    )
  }
}

function assertNonNegativeInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new StoreValidationError(
      `${label} must be a non-negative integer, received: ${String(value)}`,
    )
  }
}

function insertDefaultChannel(
  db: DatabaseSync,
  runId: string,
  kind: ChannelKind,
  name: string,
  createdAt: string,
): ChannelRecord {
  const id = randomUUID()
  db.prepare(
    `INSERT INTO channels (id, run_id, kind, name, owner_agent_id, created_at)
     VALUES (?, ?, ?, ?, NULL, ?)`,
  ).run(id, runId, kind, name, createdAt)

  const row = db.prepare('SELECT * FROM channels WHERE id = ?').get(id)
  if (!row) {
    throw new StoreNotFoundError(`Failed to load created channel "${id}"`)
  }
  return mapChannelRow(row)
}

export function createRunWithDefaultChannels(
  db: DatabaseSync,
  input: CreateRunInput,
  clock?: Clock,
): CreateRunResult {
  if (input.prompt.trim().length === 0) {
    throw new StoreValidationError('Run prompt must be non-empty')
  }
  if (input.rootPath.trim().length === 0) {
    throw new StoreValidationError('Run rootPath must be non-empty')
  }
  assertPositiveInt(input.branchFactor, 'branchFactor')
  assertNonNegativeInt(input.maxDepth, 'maxDepth')
  assertPositiveInt(input.maxAgents, 'maxAgents')
  assertPositiveInt(input.maxConcurrent, 'maxConcurrent')

  const runId = input.id ?? randomUUID()
  if (runId.trim().length === 0) {
    throw new StoreValidationError('Run id must be non-empty')
  }

  const workspaceMode: RunWorkspaceMode =
    input.workspaceMode ?? (input.mode === 'repo' ? 'worktree' : 'sandbox')
  if (!(RUN_WORKSPACE_MODES as readonly string[]).includes(workspaceMode)) {
    throw new StoreValidationError(`Invalid workspaceMode: ${workspaceMode}`)
  }

  return withTransaction(db, () => {
    const timestamp = nowIso(clock)
    const status: RunStatus = input.status ?? 'running'
    const configJson = JSON.stringify(input.config ?? {})

    db.prepare(
      `INSERT INTO runs (
        id, prompt, mode, workspace_mode, root_path, base_commit, status,
        branch_factor, max_depth, max_agents, max_concurrent,
        verify_cmd, verify_mode, verify_direction, target_score,
        winner_proposal_id, config_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    ).run(
      runId,
      input.prompt,
      input.mode,
      workspaceMode,
      input.rootPath,
      input.baseCommit ?? null,
      status,
      input.branchFactor,
      input.maxDepth,
      input.maxAgents,
      input.maxConcurrent,
      input.verifyCmd ?? null,
      input.verifyMode ?? null,
      input.verifyDirection ?? null,
      input.targetScore ?? null,
      configJson,
      timestamp,
      timestamp,
    )

    const findings = insertDefaultChannel(
      db,
      runId,
      'findings',
      DEFAULT_CHANNEL_NAMES.findings,
      timestamp,
    )
    const deadEnds = insertDefaultChannel(
      db,
      runId,
      'dead_ends',
      DEFAULT_CHANNEL_NAMES.deadEnds,
      timestamp,
    )
    const global = insertDefaultChannel(
      db,
      runId,
      'global',
      DEFAULT_CHANNEL_NAMES.global,
      timestamp,
    )
    const rootScoped = insertDefaultChannel(
      db,
      runId,
      'scoped',
      DEFAULT_CHANNEL_NAMES.rootScoped,
      timestamp,
    )

    const run = getRun(db, runId)
    if (!run) {
      throw new StoreNotFoundError(`Failed to load created run "${runId}"`)
    }

    return {
      run,
      channels: {
        findings,
        deadEnds,
        global,
        rootScoped,
      },
    }
  })
}

export function getRun(db: DatabaseSync, runId: string): RunRecord | null {
  const row = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)
  return row ? mapRunRow(row) : null
}

export function listRuns(
  db: DatabaseSync,
  options: { readonly status?: RunStatus } = {},
): RunRecord[] {
  const params: SQLInputValue[] = []
  let sql = 'SELECT * FROM runs'
  if (options.status !== undefined) {
    sql += ' WHERE status = ?'
    params.push(options.status)
  }
  sql += ' ORDER BY created_at DESC, id ASC'
  return db
    .prepare(sql)
    .all(...params)
    .map((row) => mapRunRow(row))
}

export function updateRunStatus(
  db: DatabaseSync,
  runId: string,
  status: RunStatus,
  clock?: Clock,
): RunRecord {
  return withTransaction(db, () => {
    const existing = getRun(db, runId)
    if (!existing) {
      throw new StoreNotFoundError(`Run "${runId}" not found`)
    }
    const updatedAt = nowIso(clock)
    db.prepare('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?').run(
      status,
      updatedAt,
      runId,
    )
    const updated = getRun(db, runId)
    if (!updated) {
      throw new StoreNotFoundError(`Run "${runId}" not found after update`)
    }
    return updated
  })
}

export function setRunWinnerProposal(
  db: DatabaseSync,
  runId: string,
  proposalId: string | null,
  clock?: Clock,
): RunRecord {
  return withTransaction(db, () => {
    const existing = getRun(db, runId)
    if (!existing) {
      throw new StoreNotFoundError(`Run "${runId}" not found`)
    }

    if (proposalId !== null) {
      const proposalRow = db.prepare('SELECT run_id FROM proposals WHERE id = ?').get(proposalId)
      if (!proposalRow) {
        throw new StoreNotFoundError(`Proposal "${proposalId}" not found`)
      }
      if (proposalRow['run_id'] !== runId) {
        throw new StoreValidationError(`Proposal "${proposalId}" does not belong to run "${runId}"`)
      }
    }

    const updatedAt = nowIso(clock)
    db.prepare('UPDATE runs SET winner_proposal_id = ?, updated_at = ? WHERE id = ?').run(
      proposalId,
      updatedAt,
      runId,
    )

    const updated = getRun(db, runId)
    if (!updated) {
      throw new StoreNotFoundError(`Run "${runId}" not found after update`)
    }
    return updated
  })
}

export function updateRunConfig(
  db: DatabaseSync,
  runId: string,
  input: UpdateRunConfigInput,
  clock?: Clock,
): RunRecord {
  return withTransaction(db, () => {
    const existing = getRun(db, runId)
    if (!existing) {
      throw new StoreNotFoundError(`Run "${runId}" not found`)
    }

    const branchFactor = input.branchFactor ?? existing.branchFactor
    const maxDepth = input.maxDepth ?? existing.maxDepth
    const maxAgents = input.maxAgents ?? existing.maxAgents
    const maxConcurrent = input.maxConcurrent ?? existing.maxConcurrent
    assertPositiveInt(branchFactor, 'branchFactor')
    assertNonNegativeInt(maxDepth, 'maxDepth')
    assertPositiveInt(maxAgents, 'maxAgents')
    assertPositiveInt(maxConcurrent, 'maxConcurrent')

    const verifyCmd = input.verifyCmd !== undefined ? input.verifyCmd : existing.verifyCmd
    const verifyMode = input.verifyMode !== undefined ? input.verifyMode : existing.verifyMode
    const verifyDirection =
      input.verifyDirection !== undefined ? input.verifyDirection : existing.verifyDirection
    const targetScore = input.targetScore !== undefined ? input.targetScore : existing.targetScore
    const configJson = JSON.stringify(input.config !== undefined ? input.config : existing.config)
    const updatedAt = nowIso(clock)

    db.prepare(
      `UPDATE runs
       SET branch_factor = ?,
           max_depth = ?,
           max_agents = ?,
           max_concurrent = ?,
           verify_cmd = ?,
           verify_mode = ?,
           verify_direction = ?,
           target_score = ?,
           config_json = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      branchFactor,
      maxDepth,
      maxAgents,
      maxConcurrent,
      verifyCmd,
      verifyMode,
      verifyDirection,
      targetScore,
      configJson,
      updatedAt,
      runId,
    )

    const updated = getRun(db, runId)
    if (!updated) {
      throw new StoreNotFoundError(`Run "${runId}" not found after update`)
    }
    return updated
  })
}
