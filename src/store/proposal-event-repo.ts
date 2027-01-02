import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { getAgent } from '@/store/agent-repo'
import { withTransaction } from '@/store/database'
import { mapEventRow, mapProposalRow } from '@/store/row-mappers'
import {
  StoreNotFoundError,
  StoreValidationError,
  nowIso,
  type AppendEventInput,
  type Clock,
  type CreateProposalInput,
  type EventRecord,
  type HumanDecision,
  type ListEventsOptions,
  type ListProposalsFilter,
  type ProposalRecord,
  type RecordCriticVerdictInput,
  type RecordVerifierResultInput,
  type VerifyDirection,
} from '@/store/types'

export function createProposal(
  db: DatabaseSync,
  input: CreateProposalInput,
  clock?: Clock,
): ProposalRecord {
  if (input.summary.trim().length === 0) {
    throw new StoreValidationError('Proposal summary must be non-empty')
  }
  const id = input.id ?? randomUUID()
  if (id.trim().length === 0) {
    throw new StoreValidationError('Proposal id must be non-empty')
  }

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

    const sourceAgentId = input.sourceAgentId ?? null
    if (sourceAgentId !== null) {
      if (sourceAgentId.trim().length === 0) {
        throw new StoreValidationError('Proposal sourceAgentId must be non-empty')
      }
      const sourceAgent = getAgent(db, sourceAgentId)
      if (!sourceAgent) {
        throw new StoreNotFoundError(`Source agent "${sourceAgentId}" not found`)
      }
      if (sourceAgent.runId !== input.runId) {
        throw new StoreValidationError(
          `Source agent "${sourceAgentId}" does not belong to run "${input.runId}"`,
        )
      }
    }

    const timestamp = nowIso(clock)
    const artifactsJson = JSON.stringify(input.artifacts ?? [])

    db.prepare(
      `INSERT INTO proposals (
        id, run_id, agent_id, source_agent_id, summary, artifacts_json,
        verifier_exit_code, verifier_score, verifier_output,
        critic_agent_id, critic_verdict, critic_feedback, human_decision,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
    ).run(
      id,
      input.runId,
      input.agentId,
      sourceAgentId,
      input.summary,
      artifactsJson,
      timestamp,
      timestamp,
    )

    const proposal = getProposal(db, id)
    if (!proposal) {
      throw new StoreNotFoundError(`Failed to load created proposal "${id}"`)
    }
    return proposal
  })
}

export function getProposal(db: DatabaseSync, proposalId: string): ProposalRecord | null {
  const row = db.prepare('SELECT * FROM proposals WHERE id = ?').get(proposalId)
  return row ? mapProposalRow(row) : null
}

export function listProposalsByRun(
  db: DatabaseSync,
  runId: string,
  filter: ListProposalsFilter = {},
): ProposalRecord[] {
  const clauses: string[] = ['run_id = ?']
  const params: SQLInputValue[] = [runId]

  if (filter.agentId !== undefined) {
    clauses.push('agent_id = ?')
    params.push(filter.agentId)
  }
  if (filter.criticVerdict !== undefined) {
    clauses.push('critic_verdict = ?')
    params.push(filter.criticVerdict)
  }
  if (filter.humanDecision !== undefined) {
    clauses.push('human_decision = ?')
    params.push(filter.humanDecision)
  }

  return db
    .prepare(
      `SELECT * FROM proposals WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, id ASC`,
    )
    .all(...params)
    .map((row) => mapProposalRow(row))
}

export function recordProposalVerifierResult(
  db: DatabaseSync,
  proposalId: string,
  input: RecordVerifierResultInput,
  clock?: Clock,
): ProposalRecord {
  if (!Number.isInteger(input.exitCode)) {
    throw new StoreValidationError('verifier exitCode must be an integer')
  }
  if (input.score !== undefined && input.score !== null && !Number.isFinite(input.score)) {
    throw new StoreValidationError('verifier score must be a finite number')
  }

  return withTransaction(db, () => {
    const existing = getProposal(db, proposalId)
    if (!existing) {
      throw new StoreNotFoundError(`Proposal "${proposalId}" not found`)
    }

    const updatedAt = nowIso(clock)
    db.prepare(
      `UPDATE proposals
       SET verifier_exit_code = ?,
           verifier_score = ?,
           verifier_output = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(input.exitCode, input.score ?? null, input.output ?? null, updatedAt, proposalId)

    const updated = getProposal(db, proposalId)
    if (!updated) {
      throw new StoreNotFoundError(`Proposal "${proposalId}" not found after verifier update`)
    }
    return updated
  })
}

export function recordProposalCriticVerdict(
  db: DatabaseSync,
  proposalId: string,
  input: RecordCriticVerdictInput,
  clock?: Clock,
): ProposalRecord {
  return withTransaction(db, () => {
    const existing = getProposal(db, proposalId)
    if (!existing) {
      throw new StoreNotFoundError(`Proposal "${proposalId}" not found`)
    }

    const critic = getAgent(db, input.criticAgentId)
    if (!critic) {
      throw new StoreNotFoundError(`Critic agent "${input.criticAgentId}" not found`)
    }
    if (critic.runId !== existing.runId) {
      throw new StoreValidationError(
        `Critic agent "${input.criticAgentId}" does not belong to run "${existing.runId}"`,
      )
    }

    const updatedAt = nowIso(clock)
    db.prepare(
      `UPDATE proposals
       SET critic_agent_id = ?,
           critic_verdict = ?,
           critic_feedback = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(input.criticAgentId, input.verdict, input.feedback ?? null, updatedAt, proposalId)

    const updated = getProposal(db, proposalId)
    if (!updated) {
      throw new StoreNotFoundError(`Proposal "${proposalId}" not found after critic update`)
    }
    return updated
  })
}

export function recordProposalHumanDecision(
  db: DatabaseSync,
  proposalId: string,
  decision: HumanDecision,
  clock?: Clock,
): ProposalRecord {
  return withTransaction(db, () => {
    const existing = getProposal(db, proposalId)
    if (!existing) {
      throw new StoreNotFoundError(`Proposal "${proposalId}" not found`)
    }

    const updatedAt = nowIso(clock)
    db.prepare('UPDATE proposals SET human_decision = ?, updated_at = ? WHERE id = ?').run(
      decision,
      updatedAt,
      proposalId,
    )

    const updated = getProposal(db, proposalId)
    if (!updated) {
      throw new StoreNotFoundError(`Proposal "${proposalId}" not found after human decision`)
    }
    return updated
  })
}

export function getBestVerifiedProposal(
  db: DatabaseSync,
  runId: string,
  direction: VerifyDirection,
): ProposalRecord | null {
  const order = direction === 'min' ? 'ASC' : 'DESC'
  const row = db
    .prepare(
      `SELECT * FROM proposals
       WHERE run_id = ?
         AND verifier_exit_code = 0
         AND verifier_score IS NOT NULL
       ORDER BY verifier_score ${order}, created_at ASC, id ASC
       LIMIT 1`,
    )
    .get(runId)

  return row ? mapProposalRow(row) : null
}

export function appendEvent(db: DatabaseSync, input: AppendEventInput, clock?: Clock): EventRecord {
  if (input.kind.trim().length === 0) {
    throw new StoreValidationError('Event kind must be non-empty')
  }

  return withTransaction(db, () => {
    const agentId = input.agentId ?? null
    if (agentId !== null) {
      const agent = getAgent(db, agentId)
      if (!agent) {
        throw new StoreNotFoundError(`Agent "${agentId}" not found`)
      }
      if (agent.runId !== input.runId) {
        throw new StoreValidationError(`Agent "${agentId}" does not belong to run "${input.runId}"`)
      }
    }

    const createdAt = nowIso(clock)
    const payloadJson = JSON.stringify(input.payload ?? {})
    const result = db
      .prepare(
        `INSERT INTO events (run_id, agent_id, kind, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(input.runId, agentId, input.kind, payloadJson, createdAt)

    const insertedId = Number(result.lastInsertRowid)
    const row = db.prepare('SELECT * FROM events WHERE id = ?').get(insertedId)
    if (!row) {
      throw new StoreNotFoundError(`Failed to load inserted event ${String(insertedId)}`)
    }
    return mapEventRow(row)
  })
}

export function listEvents(
  db: DatabaseSync,
  runId: string,
  options: ListEventsOptions = {},
): EventRecord[] {
  if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit <= 0)) {
    throw new StoreValidationError(
      `limit must be a positive integer, received: ${String(options.limit)}`,
    )
  }

  const clauses: string[] = ['run_id = ?']
  const params: SQLInputValue[] = [runId]

  if (options.afterId !== undefined) {
    clauses.push('id > ?')
    params.push(options.afterId)
  }
  if (options.agentId !== undefined) {
    clauses.push('agent_id = ?')
    params.push(options.agentId)
  }
  if (options.kind !== undefined) {
    clauses.push('kind = ?')
    params.push(options.kind)
  }

  let sql = `SELECT * FROM events WHERE ${clauses.join(' AND ')} ORDER BY id ASC`
  if (options.limit !== undefined) {
    sql += ' LIMIT ?'
    params.push(options.limit)
  }

  return db
    .prepare(sql)
    .all(...params)
    .map((row) => mapEventRow(row))
}

/**
 * Extracts ordered, deduplicated source agent IDs composed into `targetAgentId`
 * (or across the run when `targetAgentId` is omitted) from persisted
 * `branch_cherry_picked` SQLite events.
 */
export function collectComposedSourceBranches(
  store: { listEvents(runId: string, options?: ListEventsOptions): EventRecord[] },
  runId: string,
  targetAgentId?: string | null,
): string[] {
  const events = store.listEvents(runId, { kind: 'branch_cherry_picked' })
  const seen = new Set<string>()
  const sources: string[] = []

  for (const event of events) {
    const sourceId = event.payload['sourceAgentId']
    const targetId = event.payload['targetAgentId']
    if (typeof sourceId !== 'string' || sourceId.trim().length === 0) {
      continue
    }
    if (targetAgentId !== undefined && targetAgentId !== null && targetId !== targetAgentId) {
      continue
    }
    if (!seen.has(sourceId)) {
      seen.add(sourceId)
      sources.push(sourceId)
    }
  }

  return sources
}
