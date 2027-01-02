import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { withTransaction } from '@/store/database'
import { mapAgentRow } from '@/store/row-mappers'
import {
  AGENT_SPECIALIZATIONS,
  InvalidAgentTransitionError,
  NON_TERMINAL_AGENT_STATUSES,
  StoreNotFoundError,
  StoreValidationError,
  TERMINAL_AGENT_STATUSES,
  isValidAgentStatusTransition,
  nowIso,
  type AgentRecord,
  type AgentStatus,
  type AgentUsageDelta,
  type Clock,
  type CreateAgentInput,
  type ListAgentsFilter,
  type ResetOrphanedAgentsOptions,
  type ResetOrphanedAgentsResult,
  type TransitionAgentStatusOptions,
} from '@/store/types'

function assertNonEmpty(value: string, label: string): void {
  if (value.trim().length === 0) {
    throw new StoreValidationError(`${label} must be non-empty`)
  }
}

export function createAgent(db: DatabaseSync, input: CreateAgentInput, clock?: Clock): AgentRecord {
  if (!Number.isInteger(input.depth) || input.depth < 0) {
    throw new StoreValidationError(
      `Agent depth must be a non-negative integer, received: ${String(input.depth)}`,
    )
  }
  const specialization = input.specialization ?? null
  if (specialization !== null && !AGENT_SPECIALIZATIONS.includes(specialization)) {
    throw new StoreValidationError(
      `Agent specialization must be one of ${AGENT_SPECIALIZATIONS.join(', ')}, received: ${specialization}`,
    )
  }
  const turnBudget = input.turnBudget ?? null
  if (turnBudget !== null && (!Number.isInteger(turnBudget) || turnBudget < 1)) {
    throw new StoreValidationError(
      `Agent turnBudget must be a positive integer, received: ${String(turnBudget)}`,
    )
  }
  assertNonEmpty(input.hypothesis, 'hypothesis')
  assertNonEmpty(input.angle, 'angle')
  assertNonEmpty(input.profileName, 'profileName')
  assertNonEmpty(input.harness, 'harness')
  assertNonEmpty(input.workspacePath, 'workspacePath')

  const id = input.id ?? randomUUID()
  assertNonEmpty(id, 'agent id')

  return withTransaction(db, () => {
    const parentId = input.parentId ?? null
    if (parentId !== null) {
      const parent = getAgent(db, parentId)
      if (!parent) {
        throw new StoreNotFoundError(`Parent agent "${parentId}" not found`)
      }
      if (parent.runId !== input.runId) {
        throw new StoreValidationError(
          `Parent agent "${parentId}" belongs to run "${parent.runId}", not "${input.runId}"`,
        )
      }
      if (input.depth !== parent.depth + 1) {
        throw new StoreValidationError(
          `Child agent depth (${String(input.depth)}) must equal parent depth + 1 (${String(parent.depth + 1)})`,
        )
      }
    }

    const scopedChannelId = input.scopedChannelId ?? null
    if (scopedChannelId !== null) {
      const channelRow = db.prepare('SELECT run_id FROM channels WHERE id = ?').get(scopedChannelId)
      if (!channelRow) {
        throw new StoreNotFoundError(`Scoped channel "${scopedChannelId}" not found`)
      }
      if (channelRow['run_id'] !== input.runId) {
        throw new StoreValidationError(
          `Scoped channel "${scopedChannelId}" does not belong to run "${input.runId}"`,
        )
      }
    }

    const timestamp = nowIso(clock)
    const role = input.role ?? 'worker'
    const status = input.status ?? 'queued'

    db.prepare(
      `INSERT INTO agents (
        id, run_id, parent_id, depth, role, specialization, turn_budget, hypothesis, angle,
        profile_name, harness, model, status, cli_session_id,
        workspace_path, scoped_channel_id, turn_count, tokens_in,
        tokens_out, cost_usd, last_activity_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?)`,
    ).run(
      id,
      input.runId,
      parentId,
      input.depth,
      role,
      specialization,
      turnBudget,
      input.hypothesis,
      input.angle,
      input.profileName,
      input.harness,
      input.model ?? null,
      status,
      input.cliSessionId ?? null,
      input.workspacePath,
      scopedChannelId,
      timestamp,
      timestamp,
      timestamp,
    )

    const created = getAgent(db, id)
    if (!created) {
      throw new StoreNotFoundError(`Failed to load created agent "${id}"`)
    }
    return created
  })
}

export function getAgent(db: DatabaseSync, agentId: string): AgentRecord | null {
  const row = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
  return row ? mapAgentRow(row) : null
}

function buildAgentFilterClause(
  runId: string,
  filter: ListAgentsFilter,
): { readonly whereSql: string; readonly params: SQLInputValue[] } {
  const clauses: string[] = ['run_id = ?']
  const params: SQLInputValue[] = [runId]

  if (filter.status !== undefined) {
    if (typeof filter.status === 'string') {
      clauses.push('status = ?')
      params.push(filter.status)
    } else if (filter.status.length === 0) {
      clauses.push('1 = 0')
    } else {
      const placeholders = filter.status.map(() => '?').join(', ')
      clauses.push(`status IN (${placeholders})`)
      params.push(...filter.status)
    }
  }

  if (filter.role !== undefined) {
    clauses.push('role = ?')
    params.push(filter.role)
  }

  if (filter.specialization !== undefined) {
    clauses.push('specialization = ?')
    params.push(filter.specialization)
  }

  if (filter.parentId !== undefined) {
    if (filter.parentId === null) {
      clauses.push('parent_id IS NULL')
    } else {
      clauses.push('parent_id = ?')
      params.push(filter.parentId)
    }
  }

  if (filter.depth !== undefined) {
    clauses.push('depth = ?')
    params.push(filter.depth)
  }

  return {
    whereSql: clauses.join(' AND '),
    params,
  }
}

export function listAgentsByRun(
  db: DatabaseSync,
  runId: string,
  filter: ListAgentsFilter = {},
): AgentRecord[] {
  const { whereSql, params } = buildAgentFilterClause(runId, filter)
  const rows = db
    .prepare(`SELECT * FROM agents WHERE ${whereSql} ORDER BY depth ASC, created_at ASC, id ASC`)
    .all(...params)
  return rows.map((row) => mapAgentRow(row))
}

export function countAgentsByRun(
  db: DatabaseSync,
  runId: string,
  filter: ListAgentsFilter = {},
): number {
  const { whereSql, params } = buildAgentFilterClause(runId, filter)
  const row = db.prepare(`SELECT COUNT(*) AS count FROM agents WHERE ${whereSql}`).get(...params)
  return Number(row?.['count'] ?? 0)
}

export function countActiveAgentsByRun(
  db: DatabaseSync,
  runId: string,
  filter: Omit<ListAgentsFilter, 'status'> = {},
): number {
  return countAgentsByRun(db, runId, {
    ...filter,
    status: NON_TERMINAL_AGENT_STATUSES,
  })
}

export function transitionAgentStatus(
  db: DatabaseSync,
  agentId: string,
  nextStatus: AgentStatus,
  options: TransitionAgentStatusOptions = {},
  clock?: Clock,
): AgentRecord {
  return withTransaction(db, () => {
    const current = getAgent(db, agentId)
    if (!current) {
      throw new StoreNotFoundError(`Agent "${agentId}" not found`)
    }

    if (options.expectedStatus !== undefined) {
      const allowedExpected: readonly AgentStatus[] =
        typeof options.expectedStatus === 'string'
          ? [options.expectedStatus]
          : options.expectedStatus
      if (!allowedExpected.includes(current.status)) {
        throw new InvalidAgentTransitionError(agentId, current.status, nextStatus)
      }
    }

    if (!options.force && !isValidAgentStatusTransition(current.status, nextStatus)) {
      throw new InvalidAgentTransitionError(agentId, current.status, nextStatus)
    }

    const nextCliSessionId =
      options.cliSessionId !== undefined ? options.cliSessionId : current.cliSessionId
    const nextScopedChannelId =
      options.scopedChannelId !== undefined ? options.scopedChannelId : current.scopedChannelId

    if (options.scopedChannelId !== undefined && options.scopedChannelId !== null) {
      const channelRow = db
        .prepare('SELECT run_id FROM channels WHERE id = ?')
        .get(options.scopedChannelId)
      if (!channelRow) {
        throw new StoreNotFoundError(`Scoped channel "${options.scopedChannelId}" not found`)
      }
      if (channelRow['run_id'] !== current.runId) {
        throw new StoreValidationError(
          `Scoped channel "${options.scopedChannelId}" does not belong to run "${current.runId}"`,
        )
      }
    }

    const timestamp = nowIso(clock)
    db.prepare(
      `UPDATE agents
       SET status = ?, cli_session_id = ?, scoped_channel_id = ?,
           last_activity_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(nextStatus, nextCliSessionId, nextScopedChannelId, timestamp, timestamp, agentId)

    const updated = getAgent(db, agentId)
    if (!updated) {
      throw new StoreNotFoundError(`Agent "${agentId}" not found after status update`)
    }
    return updated
  })
}

export function updateAgentSession(
  db: DatabaseSync,
  agentId: string,
  cliSessionId: string | null,
  clock?: Clock,
): AgentRecord {
  return withTransaction(db, () => {
    const existing = getAgent(db, agentId)
    if (!existing) {
      throw new StoreNotFoundError(`Agent "${agentId}" not found`)
    }
    const timestamp = nowIso(clock)
    db.prepare(
      'UPDATE agents SET cli_session_id = ?, last_activity_at = ?, updated_at = ? WHERE id = ?',
    ).run(cliSessionId, timestamp, timestamp, agentId)
    const updated = getAgent(db, agentId)
    if (!updated) {
      throw new StoreNotFoundError(`Agent "${agentId}" not found after update`)
    }
    return updated
  })
}

export function updateAgentScopedChannel(
  db: DatabaseSync,
  agentId: string,
  scopedChannelId: string | null,
  clock?: Clock,
): AgentRecord {
  return withTransaction(db, () => {
    const existing = getAgent(db, agentId)
    if (!existing) {
      throw new StoreNotFoundError(`Agent "${agentId}" not found`)
    }
    if (scopedChannelId !== null) {
      const channelRow = db.prepare('SELECT run_id FROM channels WHERE id = ?').get(scopedChannelId)
      if (!channelRow) {
        throw new StoreNotFoundError(`Scoped channel "${scopedChannelId}" not found`)
      }
      if (channelRow['run_id'] !== existing.runId) {
        throw new StoreValidationError(
          `Scoped channel "${scopedChannelId}" does not belong to run "${existing.runId}"`,
        )
      }
    }
    const timestamp = nowIso(clock)
    db.prepare('UPDATE agents SET scoped_channel_id = ?, updated_at = ? WHERE id = ?').run(
      scopedChannelId,
      timestamp,
      agentId,
    )
    const updated = getAgent(db, agentId)
    if (!updated) {
      throw new StoreNotFoundError(`Agent "${agentId}" not found after update`)
    }
    return updated
  })
}

export function recordAgentUsage(
  db: DatabaseSync,
  agentId: string,
  delta: AgentUsageDelta,
  clock?: Clock,
): AgentRecord {
  const turns = delta.turns ?? 0
  const tokensIn = delta.tokensIn ?? 0
  const tokensOut = delta.tokensOut ?? 0
  const costUsd = delta.costUsd ?? 0

  if (!Number.isInteger(turns) || turns < 0) {
    throw new StoreValidationError(`turns delta must be a non-negative integer`)
  }
  if (!Number.isInteger(tokensIn) || tokensIn < 0) {
    throw new StoreValidationError(`tokensIn delta must be a non-negative integer`)
  }
  if (!Number.isInteger(tokensOut) || tokensOut < 0) {
    throw new StoreValidationError(`tokensOut delta must be a non-negative integer`)
  }
  if (!Number.isFinite(costUsd) || costUsd < 0) {
    throw new StoreValidationError(`costUsd delta must be a non-negative finite number`)
  }

  return withTransaction(db, () => {
    const existing = getAgent(db, agentId)
    if (!existing) {
      throw new StoreNotFoundError(`Agent "${agentId}" not found`)
    }
    const timestamp = nowIso(clock)
    db.prepare(
      `UPDATE agents
       SET turn_count = turn_count + ?,
           tokens_in = tokens_in + ?,
           tokens_out = tokens_out + ?,
           cost_usd = cost_usd + ?,
           last_activity_at = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(turns, tokensIn, tokensOut, costUsd, timestamp, timestamp, agentId)

    const updated = getAgent(db, agentId)
    if (!updated) {
      throw new StoreNotFoundError(`Agent "${agentId}" not found after usage update`)
    }
    return updated
  })
}

export function touchAgentActivity(db: DatabaseSync, agentId: string, clock?: Clock): AgentRecord {
  return withTransaction(db, () => {
    const existing = getAgent(db, agentId)
    if (!existing) {
      throw new StoreNotFoundError(`Agent "${agentId}" not found`)
    }
    const timestamp = nowIso(clock)
    db.prepare('UPDATE agents SET last_activity_at = ?, updated_at = ? WHERE id = ?').run(
      timestamp,
      timestamp,
      agentId,
    )
    const updated = getAgent(db, agentId)
    if (!updated) {
      throw new StoreNotFoundError(`Agent "${agentId}" not found after touch`)
    }
    return updated
  })
}

export function getAgentChildren(db: DatabaseSync, parentId: string): AgentRecord[] {
  const rows = db
    .prepare('SELECT * FROM agents WHERE parent_id = ? ORDER BY created_at ASC, id ASC')
    .all(parentId)
  return rows.map((row) => mapAgentRow(row))
}

export function getAgentAncestors(db: DatabaseSync, agentId: string): AgentRecord[] {
  const rows = db
    .prepare(
      `WITH RECURSIVE ancestors(id, parent_id, hop) AS (
         SELECT id, parent_id, 0 FROM agents WHERE id = ?
         UNION ALL
         SELECT a.id, a.parent_id, anc.hop + 1
         FROM agents a
         JOIN ancestors anc ON a.id = anc.parent_id
         WHERE anc.hop < 128
       )
       SELECT a.*
       FROM ancestors anc
       JOIN agents a ON a.id = anc.id
       WHERE anc.hop > 0
       ORDER BY anc.hop ASC`,
    )
    .all(agentId)
  return rows.map((row) => mapAgentRow(row))
}

export function getAgentDescendants(db: DatabaseSync, agentId: string): AgentRecord[] {
  const rows = db
    .prepare(
      `WITH RECURSIVE descendants(id, hop) AS (
         SELECT id, 0 FROM agents WHERE id = ?
         UNION ALL
         SELECT a.id, d.hop + 1
         FROM agents a
         JOIN descendants d ON a.parent_id = d.id
         WHERE d.hop < 128
       )
       SELECT a.*
       FROM descendants d
       JOIN agents a ON a.id = d.id
       WHERE d.hop > 0
       ORDER BY a.depth ASC, a.created_at ASC, a.id ASC`,
    )
    .all(agentId)
  return rows.map((row) => mapAgentRow(row))
}

export function isAgentDescendant(
  db: DatabaseSync,
  ancestorId: string,
  candidateDescendantId: string,
): boolean {
  if (ancestorId === candidateDescendantId) {
    return false
  }
  const row = db
    .prepare(
      `WITH RECURSIVE ancestors(id, parent_id, hop) AS (
         SELECT id, parent_id, 0 FROM agents WHERE id = ?
         UNION ALL
         SELECT a.id, a.parent_id, anc.hop + 1
         FROM agents a
         JOIN ancestors anc ON a.id = anc.parent_id
         WHERE anc.hop < 128
       )
       SELECT 1 AS found FROM ancestors WHERE hop > 0 AND id = ? LIMIT 1`,
    )
    .get(candidateDescendantId, ancestorId)
  return row !== undefined
}

function transitionSubtreeStatus(
  db: DatabaseSync,
  target: AgentRecord,
  status: 'pruned' | 'completed',
  clock?: Clock,
): AgentRecord[] {
  const subtree = [target, ...getAgentDescendants(db, target.id)]
  const toTransition = subtree.filter((agent) => !TERMINAL_AGENT_STATUSES.has(agent.status))
  if (toTransition.length === 0) {
    return []
  }

  const timestamp = nowIso(clock)
  const updateStmt = db.prepare(
    'UPDATE agents SET status = ?, last_activity_at = ?, updated_at = ? WHERE id = ?',
  )
  for (const agent of toTransition) {
    updateStmt.run(status, timestamp, timestamp, agent.id)
  }

  return toTransition.map((agent) => {
    const updated = getAgent(db, agent.id)
    if (!updated) {
      throw new StoreNotFoundError(`Agent "${agent.id}" not found after ${status} transition`)
    }
    return updated
  })
}

export function pruneAgentSubtree(
  db: DatabaseSync,
  parentId: string,
  targetChildId: string,
  clock?: Clock,
): AgentRecord[] {
  return withTransaction(db, () => {
    const parent = getAgent(db, parentId)
    if (!parent) {
      throw new StoreNotFoundError(`Parent agent "${parentId}" not found`)
    }
    const target = getAgent(db, targetChildId)
    if (!target) {
      throw new StoreNotFoundError(`Target child agent "${targetChildId}" not found`)
    }
    if (!isAgentDescendant(db, parentId, targetChildId)) {
      throw new StoreValidationError(
        `Agent "${targetChildId}" is not a descendant of "${parentId}"`,
      )
    }

    return transitionSubtreeStatus(db, target, 'pruned', clock)
  })
}

export function completeAgentSubtree(
  db: DatabaseSync,
  targetAgentId: string,
  clock?: Clock,
): AgentRecord[] {
  return withTransaction(db, () => {
    const target = getAgent(db, targetAgentId)
    if (!target) {
      throw new StoreNotFoundError(`Target agent "${targetAgentId}" not found`)
    }

    return transitionSubtreeStatus(db, target, 'completed', clock)
  })
}

export function resetOrphanedRunningAgents(
  db: DatabaseSync,
  runId: string,
  options: ResetOrphanedAgentsOptions = {},
  clock?: Clock,
): ResetOrphanedAgentsResult {
  return withTransaction(db, () => {
    const runRow = db.prepare('SELECT id FROM runs WHERE id = ?').get(runId)
    if (!runRow) {
      throw new StoreNotFoundError(`Run "${runId}" not found`)
    }

    const excludeSet = new Set(options.excludeAgentIds ?? [])
    const runningAgents = listAgentsByRun(db, runId, { status: 'running' })
    const orphaned = runningAgents.filter((agent) => !excludeSet.has(agent.id))

    if (orphaned.length === 0) {
      return {
        runId,
        resetAgentIds: [],
        resetAgents: [],
      }
    }

    const timestamp = nowIso(clock)
    const updateStmt = db.prepare(
      "UPDATE agents SET status = 'queued', last_activity_at = ?, updated_at = ? WHERE id = ? AND status = 'running'",
    )

    const resetAgents: AgentRecord[] = []
    for (const agent of orphaned) {
      const result = updateStmt.run(timestamp, timestamp, agent.id)
      if (Number(result.changes) > 0) {
        const refreshed = getAgent(db, agent.id)
        if (refreshed) {
          resetAgents.push(refreshed)
        }
      }
    }

    const resetAgentIds = resetAgents.map((agent) => agent.id)
    if (resetAgentIds.length > 0 && options.recordEvent !== false) {
      db.prepare(
        `INSERT INTO events (run_id, agent_id, kind, payload_json, created_at)
         VALUES (?, NULL, 'orphaned_agents_reset', ?, ?)`,
      ).run(
        runId,
        JSON.stringify({
          agentIds: resetAgentIds,
          count: resetAgentIds.length,
        }),
        timestamp,
      )
    }

    return {
      runId,
      resetAgentIds,
      resetAgents,
    }
  })
}
