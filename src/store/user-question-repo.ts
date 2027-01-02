import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { withTransaction } from '@/store/database'
import { mapUserQuestionRow } from '@/store/row-mappers'
import {
  nowIso,
  StoreNotFoundError,
  StoreValidationError,
  USER_QUESTION_STATUSES,
  type Clock,
  type CreateUserQuestionInput,
  type CreateUserQuestionResult,
  type ListUserQuestionsFilter,
  type UserQuestionOption,
  type UserQuestionRecord,
} from '@/store/types'

function normalizeOptions(
  options: readonly UserQuestionOption[] | null | undefined,
): readonly UserQuestionOption[] | null {
  if (options === undefined || options === null || options.length === 0) {
    return null
  }
  return options.map((opt) => {
    const label = opt.label.trim()
    if (label.length === 0) {
      throw new StoreValidationError('User question option label must be non-empty')
    }
    const description = opt.description?.trim()
    return {
      label,
      ...(description !== undefined && description.length > 0 ? { description } : {}),
    }
  })
}

export function createUserQuestion(
  db: DatabaseSync,
  input: CreateUserQuestionInput,
  clock?: Clock,
): CreateUserQuestionResult {
  const questionText = input.question.trim()
  if (questionText.length === 0) {
    throw new StoreValidationError('User question text must be non-empty')
  }
  const status = input.status ?? 'pending'
  if (!USER_QUESTION_STATUSES.includes(status)) {
    throw new StoreValidationError(`Invalid user question status: ${status}`)
  }
  const normalizedContext =
    input.context !== undefined && input.context !== null && input.context.trim().length > 0
      ? input.context.trim()
      : null
  const normalizedOptions = normalizeOptions(input.options)
  const normalizedAnswer =
    input.answer !== undefined && input.answer !== null && input.answer.trim().length > 0
      ? input.answer.trim()
      : null
  const timestamp = nowIso(clock)
  const id = input.id?.trim() || `q-${randomUUID().replace(/-/g, '').slice(0, 8)}`
  const answeredAt = status === 'pending' ? null : timestamp

  return withTransaction(db, () => {
    const dismissedPreviousIds: string[] = []
    if (status === 'pending') {
      const existingPending = db
        .prepare(
          `SELECT id FROM user_questions WHERE run_id = ? AND status = 'pending' ORDER BY rowid ASC`,
        )
        .all(input.runId)
      if (existingPending.length > 0) {
        for (const row of existingPending) {
          if (typeof row['id'] === 'string') {
            dismissedPreviousIds.push(row['id'])
          }
        }
        db.prepare(
          `UPDATE user_questions
           SET status = 'dismissed', answered_at = ?
           WHERE run_id = ? AND status = 'pending'`,
        ).run(timestamp, input.runId)
      }
    }

    db.prepare(
      `INSERT INTO user_questions (
        id, run_id, agent_id, question, context, options_json, status, answer, created_at, answered_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.runId,
      input.agentId,
      questionText,
      normalizedContext,
      normalizedOptions !== null ? JSON.stringify(normalizedOptions) : null,
      status,
      normalizedAnswer,
      timestamp,
      answeredAt,
    )

    const row = db.prepare('SELECT * FROM user_questions WHERE id = ?').get(id)
    if (!row) {
      throw new StoreNotFoundError(`User question "${id}" not found after insert`)
    }
    return {
      question: mapUserQuestionRow(row),
      dismissedPreviousIds,
    }
  })
}

function hasUserQuestionsTable(db: DatabaseSync): boolean {
  const row = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user_questions' LIMIT 1",
    )
    .get()
  return row !== undefined
}

export function getUserQuestion(db: DatabaseSync, questionId: string): UserQuestionRecord | null {
  if (!hasUserQuestionsTable(db)) {
    return null
  }
  const row = db.prepare('SELECT * FROM user_questions WHERE id = ?').get(questionId)
  return row ? mapUserQuestionRow(row) : null
}

export function getPendingUserQuestion(db: DatabaseSync, runId: string): UserQuestionRecord | null {
  if (!hasUserQuestionsTable(db)) {
    return null
  }
  const row = db
    .prepare(
      `SELECT * FROM user_questions
       WHERE run_id = ? AND status = 'pending'
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(runId)
  return row ? mapUserQuestionRow(row) : null
}

export function listUserQuestionsByRun(
  db: DatabaseSync,
  runId: string,
  filter: ListUserQuestionsFilter = {},
): UserQuestionRecord[] {
  if (!hasUserQuestionsTable(db)) {
    return []
  }
  const clauses: string[] = ['run_id = ?']
  const params: SQLInputValue[] = [runId]

  if (filter.status !== undefined) {
    if (typeof filter.status === 'string') {
      clauses.push('status = ?')
      params.push(filter.status)
    } else {
      if (filter.status.length === 0) {
        return []
      }
      clauses.push(`status IN (${filter.status.map(() => '?').join(', ')})`)
      params.push(...filter.status)
    }
  }

  if (filter.agentId !== undefined) {
    clauses.push('agent_id = ?')
    params.push(filter.agentId)
  }

  let sql = `SELECT * FROM user_questions WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, rowid ASC`
  if (filter.limit !== undefined) {
    if (!Number.isInteger(filter.limit) || filter.limit <= 0) {
      throw new StoreValidationError(`limit must be a positive integer: ${String(filter.limit)}`)
    }
    sql += ' LIMIT ?'
    params.push(filter.limit)
  }

  const rows = db.prepare(sql).all(...params)
  return rows.map((row) => mapUserQuestionRow(row))
}

export function answerUserQuestion(
  db: DatabaseSync,
  questionId: string,
  answer: string,
  clock?: Clock,
): UserQuestionRecord {
  const trimmedAnswer = answer.trim()
  if (trimmedAnswer.length === 0) {
    throw new StoreValidationError('User question answer must be non-empty')
  }
  const timestamp = nowIso(clock)
  return withTransaction(db, () => {
    const existing = getUserQuestion(db, questionId)
    if (existing === null) {
      throw new StoreNotFoundError(`User question "${questionId}" not found`)
    }
    if (existing.status !== 'pending') {
      throw new StoreValidationError(
        `User question "${questionId}" cannot be answered while status is "${existing.status}"`,
      )
    }
    db.prepare(
      `UPDATE user_questions
       SET status = 'answered', answer = ?, answered_at = ?
       WHERE id = ? AND status = 'pending'`,
    ).run(trimmedAnswer, timestamp, questionId)
    const updated = getUserQuestion(db, questionId)
    if (updated === null) {
      throw new StoreNotFoundError(`User question "${questionId}" not found after update`)
    }
    return updated
  })
}

export function autoProceedUserQuestion(
  db: DatabaseSync,
  questionId: string,
  assumption: string,
  clock?: Clock,
): UserQuestionRecord {
  const trimmedAssumption = assumption.trim()
  if (trimmedAssumption.length === 0) {
    throw new StoreValidationError('User question assumption must be non-empty')
  }
  const timestamp = nowIso(clock)
  return withTransaction(db, () => {
    const existing = getUserQuestion(db, questionId)
    if (existing === null) {
      throw new StoreNotFoundError(`User question "${questionId}" not found`)
    }
    if (existing.status !== 'pending') {
      throw new StoreValidationError(
        `User question "${questionId}" cannot be auto-proceeded while status is "${existing.status}"`,
      )
    }
    db.prepare(
      `UPDATE user_questions
       SET status = 'auto_proceeded', answer = ?, answered_at = ?
       WHERE id = ? AND status = 'pending'`,
    ).run(trimmedAssumption, timestamp, questionId)
    const updated = getUserQuestion(db, questionId)
    if (updated === null) {
      throw new StoreNotFoundError(`User question "${questionId}" not found after update`)
    }
    return updated
  })
}

export function dismissUserQuestion(
  db: DatabaseSync,
  questionId: string,
  clock?: Clock,
): UserQuestionRecord | null {
  const timestamp = nowIso(clock)
  return withTransaction(db, () => {
    const existing = getUserQuestion(db, questionId)
    if (existing === null) {
      return null
    }
    if (existing.status !== 'pending') {
      return existing
    }
    db.prepare(
      `UPDATE user_questions
       SET status = 'dismissed', answered_at = ?
       WHERE id = ? AND status = 'pending'`,
    ).run(timestamp, questionId)
    return getUserQuestion(db, questionId)
  })
}

export function dismissPendingUserQuestions(
  db: DatabaseSync,
  runId: string,
  clock?: Clock,
): UserQuestionRecord[] {
  const timestamp = nowIso(clock)
  return withTransaction(db, () => {
    const pending = listUserQuestionsByRun(db, runId, { status: 'pending' })
    if (pending.length === 0) {
      return []
    }
    db.prepare(
      `UPDATE user_questions
       SET status = 'dismissed', answered_at = ?
       WHERE run_id = ? AND status = 'pending'`,
    ).run(timestamp, runId)
    const dismissed: UserQuestionRecord[] = []
    for (const item of pending) {
      const fresh = getUserQuestion(db, item.id)
      if (fresh !== null) {
        dismissed.push(fresh)
      }
    }
    return dismissed
  })
}
