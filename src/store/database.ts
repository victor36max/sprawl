import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations, type Migration } from '@/store/migrations'
import { StoreNotFoundError, StoreValidationError, type Clock } from '@/store/types'

export const DEFAULT_BUSY_TIMEOUT_MS = 5000

export interface OpenDatabaseOptions {
  readonly busyTimeoutMs?: number
  readonly readOnly?: boolean
  readonly migrate?: boolean
  readonly migrations?: readonly Migration[]
  readonly clock?: Clock
}

export interface DatabasePragmaState {
  readonly journalMode: string
  readonly foreignKeys: boolean
  readonly busyTimeout: number
}

export type TransactionMode = 'IMMEDIATE' | 'DEFERRED'

let savepointCounter = 0

function validateBusyTimeout(ms: number): number {
  if (!Number.isInteger(ms) || ms < 0) {
    throw new StoreValidationError(
      `busyTimeoutMs must be a non-negative integer, received: ${String(ms)}`,
    )
  }
  return ms
}

export function configureDatabasePragmas(
  db: DatabaseSync,
  options: { readonly busyTimeoutMs?: number; readonly readOnly?: boolean } = {},
): void {
  const busyTimeoutMs = validateBusyTimeout(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS)
  if (!options.readOnly) {
    db.exec('PRAGMA journal_mode = WAL;')
  }
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(`PRAGMA busy_timeout = ${String(busyTimeoutMs)};`)
  if (options.readOnly) {
    db.exec('PRAGMA query_only = ON;')
  }
}

export function getDatabasePragmas(db: DatabaseSync): DatabasePragmaState {
  const journalRow = db.prepare('PRAGMA journal_mode;').get()
  const fkRow = db.prepare('PRAGMA foreign_keys;').get()
  const busyRow = db.prepare('PRAGMA busy_timeout;').get()

  const journalMode =
    typeof journalRow?.['journal_mode'] === 'string' ? journalRow['journal_mode'].toLowerCase() : ''
  const foreignKeys = Number(fkRow?.['foreign_keys'] ?? 0) === 1
  const busyTimeout = Number(busyRow?.['timeout'] ?? busyRow?.['busy_timeout'] ?? 0)

  return {
    journalMode,
    foreignKeys,
    busyTimeout,
  }
}

export function openDatabase(dbPath: string, options: OpenDatabaseOptions = {}): DatabaseSync {
  const busyTimeoutMs = validateBusyTimeout(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS)
  const readOnly = options.readOnly ?? false
  const isFilePath = dbPath !== ':memory:' && !dbPath.startsWith('file:')
  if (readOnly && isFilePath && !existsSync(dbPath)) {
    throw new StoreNotFoundError(`Database file "${dbPath}" does not exist`)
  }
  if (!readOnly && isFilePath) {
    mkdirSync(dirname(dbPath), { recursive: true })
  }

  // Open without SQLITE_OPEN_READONLY so cleanly closed WAL-mode databases remain readable
  // in both Node and Bun (which requires -shm access), then enforce read-only via PRAGMA query_only.
  const db = new DatabaseSync(dbPath)
  try {
    configureDatabasePragmas(db, {
      busyTimeoutMs,
      readOnly,
    })

    const shouldMigrate = options.migrate ?? !readOnly
    if (shouldMigrate) {
      runMigrations(db, {
        ...(options.migrations ? { migrations: options.migrations } : {}),
        ...(options.clock ? { clock: options.clock } : {}),
      })
    }

    return db
  } catch (error) {
    if (db.isOpen) {
      db.close()
    }
    throw error
  }
}

export function withTransaction<T>(
  db: DatabaseSync,
  fn: () => T,
  mode: TransactionMode = 'IMMEDIATE',
): T {
  if (db.isTransaction) {
    savepointCounter += 1
    const savepoint = `sprawl_sp_${String(savepointCounter)}`
    db.exec(`SAVEPOINT ${savepoint}`)
    try {
      const result = fn()
      db.exec(`RELEASE SAVEPOINT ${savepoint}`)
      return result
    } catch (error) {
      if (db.isTransaction) {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`)
        db.exec(`RELEASE SAVEPOINT ${savepoint}`)
      }
      throw error
    }
  }

  db.exec(`BEGIN ${mode}`)
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }
    throw error
  }
}
