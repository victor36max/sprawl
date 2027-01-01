import { randomBytes } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { getAgent } from '@/store/agent-repo'
import { withTransaction } from '@/store/database'
import { listEvents } from '@/store/proposal-event-repo'
import { mapEliteRow } from '@/store/row-mappers'
import {
  nowIso,
  StoreNotFoundError,
  StoreValidationError,
  type Clock,
  type EliteRecord,
  type ListElitesFilter,
  type UpsertEliteInput,
  type UpsertEliteResult,
} from '@/store/types'

export const MAX_ELITE_NICHE_LENGTH = 120

export function normalizeEliteNiche(raw: string): string {
  const normalized = raw.trim().replace(/\s+/g, ' ').toLowerCase()
  if (normalized.length === 0) {
    throw new StoreValidationError('Elite niche must be non-empty')
  }
  if (normalized.length > MAX_ELITE_NICHE_LENGTH) {
    throw new StoreValidationError(
      `Elite niche must be at most ${String(MAX_ELITE_NICHE_LENGTH)} characters`,
    )
  }
  return normalized
}

function normalizeParentEliteIds(parentEliteIds: readonly string[] | undefined): string[] {
  if (parentEliteIds === undefined) {
    return []
  }
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const rawId of parentEliteIds) {
    const trimmed = rawId.trim()
    if (trimmed.length === 0) {
      throw new StoreValidationError('parentEliteIds entries must be non-empty')
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      normalized.push(trimmed)
    }
  }
  return normalized
}

function generateUniqueEliteId(db: DatabaseSync): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `elite-${randomBytes(4).toString('hex')}`
    const existing = db.prepare('SELECT 1 FROM elites WHERE id = ? LIMIT 1').get(candidate)
    if (!existing) {
      return candidate
    }
  }
  return `elite-${randomBytes(8).toString('hex')}`
}

export function getElite(db: DatabaseSync, eliteId: string): EliteRecord | null {
  const row = db.prepare('SELECT * FROM elites WHERE id = ?').get(eliteId)
  return row ? mapEliteRow(row) : null
}

export function getEliteByNiche(
  db: DatabaseSync,
  runId: string,
  niche: string,
): EliteRecord | null {
  const normalizedNiche = normalizeEliteNiche(niche)
  const row = db
    .prepare('SELECT * FROM elites WHERE run_id = ? AND niche = ?')
    .get(runId, normalizedNiche)
  return row ? mapEliteRow(row) : null
}

export function getElitesByIds(
  db: DatabaseSync,
  runId: string,
  eliteIds: readonly string[],
): EliteRecord[] {
  const seen = new Set<string>()
  const results: EliteRecord[] = []
  for (const rawId of eliteIds) {
    const id = rawId.trim()
    if (id.length === 0 || seen.has(id)) {
      continue
    }
    seen.add(id)
    const record = getElite(db, id)
    if (record !== null && record.runId === runId) {
      results.push(record)
    }
  }
  return results
}

export function listElitesByRun(
  db: DatabaseSync,
  runId: string,
  filter: ListElitesFilter = {},
): EliteRecord[] {
  if (filter.limit !== undefined && (!Number.isInteger(filter.limit) || filter.limit <= 0)) {
    throw new StoreValidationError(
      `limit must be a positive integer, received: ${String(filter.limit)}`,
    )
  }

  const clauses: string[] = ['run_id = ?']
  const params: SQLInputValue[] = [runId]

  if (filter.niche !== undefined) {
    clauses.push('niche = ?')
    params.push(normalizeEliteNiche(filter.niche))
  }
  if (filter.agentId !== undefined) {
    clauses.push('agent_id = ?')
    params.push(filter.agentId)
  }

  let sql = `SELECT * FROM elites WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC, created_at DESC, id ASC`
  if (filter.limit !== undefined) {
    sql += ' LIMIT ?'
    params.push(filter.limit)
  }

  return db
    .prepare(sql)
    .all(...params)
    .map((row) => mapEliteRow(row))
}

/**
 * Inserts or replaces a niche-indexed elite for `(runId, niche)`.
 * - If no elite exists for `(runId, niche)`, inserts a new record.
 * - If the existing elite for `(runId, niche)` belongs to the same `agentId`, updates it in place
 *   (preserving `id` and `createdAt`).
 * - If a different `agentId` replaces the niche champion, deletes the prior slot occupant and
 *   inserts a fresh elite record with a new `id`, returning the superseded record in `replaced`.
 */
export function upsertElite(
  db: DatabaseSync,
  input: UpsertEliteInput,
  clock?: Clock,
): UpsertEliteResult {
  const niche = normalizeEliteNiche(input.niche)
  const summary = input.summary.trim()
  if (summary.length === 0) {
    throw new StoreValidationError('Elite summary must be non-empty')
  }
  const evidence = input.evidence.trim()
  if (evidence.length === 0) {
    throw new StoreValidationError('Elite evidence must be non-empty')
  }
  if (input.score !== undefined && input.score !== null && !Number.isFinite(input.score)) {
    throw new StoreValidationError('Elite score must be a finite number')
  }
  const parentEliteIds = normalizeParentEliteIds(input.parentEliteIds)
  const snapshotRef =
    input.snapshotRef !== undefined && input.snapshotRef !== null
      ? input.snapshotRef.trim().length > 0
        ? input.snapshotRef.trim()
        : null
      : null

  return withTransaction(db, () => {
    const agent = getAgent(db, input.agentId)
    if (!agent) {
      throw new StoreNotFoundError(`Agent "${input.agentId}" not found`)
    }
    if (agent.runId !== input.runId) {
      throw new StoreValidationError(
        `Agent "${input.agentId}" does not belong to run "${input.runId}"`,
      )
    }

    const harness = (input.harness ?? agent.harness).trim()
    const profileName = (input.profileName ?? agent.profileName).trim()
    if (harness.length === 0) {
      throw new StoreValidationError('Elite harness must be non-empty')
    }
    if (profileName.length === 0) {
      throw new StoreValidationError('Elite profileName must be non-empty')
    }

    const timestamp = nowIso(clock)
    const parentEliteIdsJson = JSON.stringify(parentEliteIds)
    const existing = getEliteByNiche(db, input.runId, niche)

    if (existing !== null && existing.agentId === input.agentId) {
      if (parentEliteIds.includes(existing.id)) {
        throw new StoreValidationError(
          `Elite "${existing.id}" cannot reference itself in parentEliteIds`,
        )
      }
      db.prepare(
        `UPDATE elites
         SET harness = ?,
             profile_name = ?,
             summary = ?,
             evidence = ?,
             score = ?,
             snapshot_ref = ?,
             parent_elite_ids_json = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        harness,
        profileName,
        summary,
        evidence,
        input.score ?? null,
        snapshotRef,
        parentEliteIdsJson,
        timestamp,
        existing.id,
      )

      const updated = getElite(db, existing.id)
      if (!updated) {
        throw new StoreNotFoundError(`Failed to load updated elite "${existing.id}"`)
      }
      return {
        elite: updated,
        replaced: null,
        updated: true,
      }
    }

    const id = input.id !== undefined ? input.id.trim() : generateUniqueEliteId(db)
    if (id.length === 0) {
      throw new StoreValidationError('Elite id must be non-empty')
    }
    if (parentEliteIds.includes(id)) {
      throw new StoreValidationError(`Elite "${id}" cannot reference itself in parentEliteIds`)
    }

    if (existing !== null) {
      db.prepare('DELETE FROM elites WHERE id = ?').run(existing.id)
    }

    db.prepare(
      `INSERT INTO elites (
        id, run_id, agent_id, niche, harness, profile_name,
        summary, evidence, score, snapshot_ref, parent_elite_ids_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.runId,
      input.agentId,
      niche,
      harness,
      profileName,
      summary,
      evidence,
      input.score ?? null,
      snapshotRef,
      parentEliteIdsJson,
      timestamp,
      timestamp,
    )

    const inserted = getElite(db, id)
    if (!inserted) {
      throw new StoreNotFoundError(`Failed to load created elite "${id}"`)
    }
    return {
      elite: inserted,
      replaced: existing,
      updated: false,
    }
  })
}

function reconstructEliteFromRecordedEvent(
  runId: string,
  payload: Readonly<Record<string, unknown>>,
  createdAt: string,
): EliteRecord | null {
  const id = payload['eliteId']
  const agentId = payload['agentId']
  const niche = payload['niche']
  const harness = payload['harness']
  const profileName = payload['profileName']
  const summary = payload['summary']
  const evidence = payload['evidence']
  if (
    typeof id !== 'string' ||
    typeof agentId !== 'string' ||
    typeof niche !== 'string' ||
    typeof harness !== 'string' ||
    typeof profileName !== 'string' ||
    typeof summary !== 'string' ||
    typeof evidence !== 'string'
  ) {
    return null
  }
  const rawScore = payload['score']
  const score = typeof rawScore === 'number' && Number.isFinite(rawScore) ? rawScore : null
  const rawSnapshotRef = payload['snapshotRef']
  const snapshotRef = typeof rawSnapshotRef === 'string' ? rawSnapshotRef : null
  const rawParents = payload['parentEliteIds']
  const parentEliteIds = Array.isArray(rawParents)
    ? rawParents.filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0,
      )
    : []

  return {
    id,
    runId,
    agentId,
    niche,
    harness,
    profileName,
    summary,
    evidence,
    score,
    snapshotRef,
    parentEliteIds,
    createdAt,
    updatedAt: createdAt,
  }
}

/**
 * Checks whether an elite ID exists in the active `elites` archive or was previously
 * recorded in `events` (`kind = 'elite_recorded'`) for the same `runId` before being superseded.
 */
export function hasEliteInRunHistory(db: DatabaseSync, runId: string, eliteId: string): boolean {
  const trimmed = eliteId.trim()
  if (trimmed.length === 0) {
    return false
  }
  const active = getElite(db, trimmed)
  if (active !== null && active.runId === runId) {
    return true
  }
  const events = listEvents(db, runId, { kind: 'elite_recorded' })
  return events.some((event) => event.payload['eliteId'] === trimmed)
}

/**
 * Reads `seedEliteIds` recorded on `agentId`'s `agent_spawned` event.
 */
export function getSeededEliteIdsForAgent(
  db: DatabaseSync,
  runId: string,
  agentId: string,
): string[] {
  const events = listEvents(db, runId, { agentId, kind: 'agent_spawned' })
  const seen = new Set<string>()
  const ids: string[] = []
  for (const event of events) {
    const raw = event.payload['seedEliteIds']
    if (!Array.isArray(raw)) {
      continue
    }
    for (const item of raw) {
      if (typeof item === 'string') {
        const trimmed = item.trim()
        if (trimmed.length > 0 && !seen.has(trimmed)) {
          seen.add(trimmed)
          ids.push(trimmed)
        }
      }
    }
  }
  return ids
}

/**
 * Resolves the seeded `EliteRecord`s assigned to `agentId` at spawn time, falling back
 * to historical `elite_recorded` event payloads if an elite was later replaced in its niche.
 */
export function resolveSeededElitesForAgent(
  db: DatabaseSync,
  runId: string,
  agentId: string,
): EliteRecord[] {
  const seedIds = getSeededEliteIdsForAgent(db, runId, agentId)
  if (seedIds.length === 0) {
    return []
  }

  let historicalEvents: ReturnType<typeof listEvents> | null = null
  const resolved: EliteRecord[] = []

  for (const id of seedIds) {
    const live = getElite(db, id)
    if (live !== null && live.runId === runId) {
      resolved.push(live)
      continue
    }
    if (historicalEvents === null) {
      historicalEvents = listEvents(db, runId, { kind: 'elite_recorded' })
    }
    for (let i = historicalEvents.length - 1; i >= 0; i -= 1) {
      const event = historicalEvents[i]
      if (event !== undefined && event.payload['eliteId'] === id) {
        const reconstructed = reconstructEliteFromRecordedEvent(
          runId,
          event.payload,
          event.createdAt,
        )
        if (reconstructed !== null) {
          resolved.push(reconstructed)
        }
        break
      }
    }
  }

  return resolved
}

/**
 * Returns the deduplicated source `agentId`s referenced by `agentId`'s seeded elites.
 */
export function getSeededEliteAgentIdsForAgent(
  db: DatabaseSync,
  runId: string,
  agentId: string,
): string[] {
  const elites = resolveSeededElitesForAgent(db, runId, agentId)
  const seen = new Set<string>()
  const agentIds: string[] = []
  for (const elite of elites) {
    if (!seen.has(elite.agentId)) {
      seen.add(elite.agentId)
      agentIds.push(elite.agentId)
    }
  }
  return agentIds
}
