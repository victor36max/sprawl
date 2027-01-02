import { randomBytes } from 'node:crypto'
import {
  accessSync,
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { InstallChannel } from 'cli-ota'
import { z } from 'zod'

export const DEFAULT_UPDATE_LOCK_STALE_MS = 5 * 60 * 1000
const STRICT_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/

const InstallChannelSchema = z.enum([
  'standalone',
  'npm',
  'bun',
  'pnpm',
  'dev',
  'ephemeral',
  'unknown',
])

const UpdateStateSchema = z.object({
  last_checked_at: z.string().nullable().optional().default(null),
  latest_version: z.string().nullable().optional().default(null),
  staged_version: z.string().nullable().optional().default(null),
  channel: InstallChannelSchema.nullable().optional().default(null),
  last_error: z.string().nullable().optional().default(null),
})

const UpdateLockPayloadSchema = z.object({
  pid: z.number().int().positive(),
  created_at: z.string(),
})

const ActiveRunPayloadSchema = z.object({
  run_id: z.string().min(1),
  pid: z.number().int().positive(),
  started_at: z.string(),
})

export interface UpdateState {
  readonly last_checked_at: string | null
  readonly latest_version: string | null
  readonly staged_version: string | null
  readonly channel: InstallChannel | null
  readonly last_error: string | null
}

export interface ActiveRunRecord {
  readonly run_id: string
  readonly pid: number
  readonly started_at: string
}

export interface PassiveUpdateNotice {
  readonly kind: 'staged' | 'available'
  readonly version: string
  readonly channel: InstallChannel
  readonly upgradeHint?: string
}

export interface UpdateLockHandle {
  readonly lockPath: string
  release(): void
}

export interface AcquireUpdateLockOptions {
  readonly homeDir?: string
  readonly staleMs?: number
  readonly nowMs?: () => number
  readonly pid?: number
  readonly isProcessAlive?: (pid: number) => boolean
}

export interface ActiveRunRegistryOptions {
  readonly homeDir?: string
  readonly pid?: number
  readonly nowMs?: () => number
  readonly isProcessAlive?: (pid: number) => boolean
  readonly pruneDead?: boolean
}

export function createEmptyUpdateState(): UpdateState {
  return {
    last_checked_at: null,
    latest_version: null,
    staged_version: null,
    channel: null,
    last_error: null,
  }
}

export function resolveSprawlHomeDir(homeDir?: string): string {
  return path.join(path.resolve(homeDir ?? os.homedir()), '.sprawl')
}

export function resolveUpdateStatePath(homeDir?: string): string {
  return path.join(resolveSprawlHomeDir(homeDir), 'update-state.json')
}

export function resolveUpdateLockPath(homeDir?: string): string {
  return path.join(resolveSprawlHomeDir(homeDir), 'update.lock')
}

export function resolveActiveRunsDir(homeDir?: string): string {
  return path.join(resolveSprawlHomeDir(homeDir), 'active-runs')
}

function sanitizeRunFilename(runId: string): string {
  return `${runId.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`
}

export function isProcessPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = getErrorCode(error)
    return code === 'EPERM'
  }
}

export function getErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { readonly code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

export function compareStrictSemver(a: string, b: string): number | null {
  const matchA = STRICT_SEMVER_RE.exec(a.trim())
  const matchB = STRICT_SEMVER_RE.exec(b.trim())
  if (matchA === null || matchB === null) {
    return null
  }
  for (let i = 1; i <= 3; i += 1) {
    const partA = Number(matchA[i])
    const partB = Number(matchB[i])
    if (partA !== partB) {
      return partA > partB ? 1 : -1
    }
  }
  return 0
}

export function isUpdatableChannel(channel: InstallChannel): boolean {
  return channel === 'standalone' || channel === 'npm' || channel === 'bun' || channel === 'pnpm'
}

export function isSemverNewer(candidate: string | null | undefined, current: string): boolean {
  if (candidate === null || candidate === undefined) {
    return false
  }
  const cmp = compareStrictSemver(candidate, current)
  return cmp !== null && cmp > 0
}

export function isSemverAtLeast(candidate: string | null | undefined, target: string): boolean {
  if (candidate === null || candidate === undefined) {
    return false
  }
  const cmp = compareStrictSemver(candidate, target)
  return cmp !== null && cmp >= 0
}

export function readUpdateState(homeDir?: string): UpdateState {
  const statePath = resolveUpdateStatePath(homeDir)
  try {
    const raw = readFileSync(statePath, 'utf8')
    const parsed = UpdateStateSchema.safeParse(JSON.parse(raw))
    if (!parsed.success) {
      return createEmptyUpdateState()
    }
    return parsed.data
  } catch {
    return createEmptyUpdateState()
  }
}

export function writeUpdateState(state: UpdateState, homeDir?: string): void {
  const sprawlDir = resolveSprawlHomeDir(homeDir)
  mkdirSync(sprawlDir, { recursive: true })
  const statePath = resolveUpdateStatePath(homeDir)
  const tmpPath = path.join(
    sprawlDir,
    `update-state.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`,
  )
  try {
    writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
    renameSync(tmpPath, statePath)
  } finally {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Already renamed or cleaned up.
    }
  }
}

function isLockMtimeStale(lockPath: string, staleMs: number, nowMs: number): boolean {
  try {
    const stat = statSync(lockPath)
    return nowMs - stat.mtimeMs >= staleMs
  } catch (error) {
    return getErrorCode(error) === 'ENOENT'
  }
}

function isLockStale(
  lockPath: string,
  staleMs: number,
  nowMs: number,
  isProcessAlive: (pid: number) => boolean,
): boolean {
  let raw: string
  try {
    raw = readFileSync(lockPath, 'utf8')
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return true
    }
    return isLockMtimeStale(lockPath, staleMs, nowMs)
  }

  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return isLockMtimeStale(lockPath, staleMs, nowMs)
  }

  const parsed = UpdateLockPayloadSchema.safeParse(json)
  if (!parsed.success) {
    return isLockMtimeStale(lockPath, staleMs, nowMs)
  }
  if (!isProcessAlive(parsed.data.pid)) {
    return true
  }
  const createdAtMs = Date.parse(parsed.data.created_at)
  if (Number.isNaN(createdAtMs)) {
    return isLockMtimeStale(lockPath, staleMs, nowMs)
  }
  return nowMs - createdAtMs >= staleMs
}

export function acquireUpdateLock(options: AcquireUpdateLockOptions = {}): UpdateLockHandle | null {
  const sprawlDir = resolveSprawlHomeDir(options.homeDir)
  mkdirSync(sprawlDir, { recursive: true })
  const lockPath = resolveUpdateLockPath(options.homeDir)
  const staleMs = options.staleMs ?? DEFAULT_UPDATE_LOCK_STALE_MS
  const now = (options.nowMs ?? (() => Date.now()))()
  const pid = options.pid ?? process.pid
  const isProcessAlive = options.isProcessAlive ?? isProcessPidAlive

  const payload = JSON.stringify({
    pid,
    created_at: new Date(now).toISOString(),
  })

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeSync(fd, `${payload}\n`, null, 'utf8')
      } finally {
        closeSync(fd)
      }
      let released = false
      return {
        lockPath,
        release(): void {
          if (released) {
            return
          }
          released = true
          try {
            const current = readFileSync(lockPath, 'utf8')
            if (current.trim() === payload) {
              unlinkSync(lockPath)
            }
          } catch {
            // Ignore already removed lock file.
          }
        },
      }
    } catch (error) {
      if (getErrorCode(error) !== 'EEXIST') {
        return null
      }
      if (attempt === 0 && isLockStale(lockPath, staleMs, now, isProcessAlive)) {
        try {
          unlinkSync(lockPath)
        } catch {
          // Another process may have already removed or replaced it.
        }
        continue
      }
      return null
    }
  }
  return null
}

export async function withUpdateLock<T>(
  fn: () => Promise<T> | T,
  options: AcquireUpdateLockOptions = {},
): Promise<{ readonly acquired: true; readonly value: T } | { readonly acquired: false }> {
  const handle = acquireUpdateLock(options)
  if (handle === null) {
    return { acquired: false }
  }
  try {
    const value = await fn()
    return { acquired: true, value }
  } finally {
    handle.release()
  }
}

export function registerActiveRun(
  runId: string,
  options: ActiveRunRegistryOptions = {},
): () => void {
  const dir = resolveActiveRunsDir(options.homeDir)
  mkdirSync(dir, { recursive: true })
  const filePath = path.join(dir, sanitizeRunFilename(runId))
  const pid = options.pid ?? process.pid
  const startedAt = new Date((options.nowMs ?? (() => Date.now()))()).toISOString()
  const payload: ActiveRunRecord = {
    run_id: runId,
    pid,
    started_at: startedAt,
  }
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })

  let cleaned = false
  return () => {
    if (cleaned) {
      return
    }
    cleaned = true
    try {
      unlinkSync(filePath)
    } catch {
      // Ignore ENOENT or cleanup race.
    }
  }
}

export function unregisterActiveRun(runId: string, homeDir?: string): void {
  const filePath = path.join(resolveActiveRunsDir(homeDir), sanitizeRunFilename(runId))
  try {
    unlinkSync(filePath)
  } catch {
    // Ignore ENOENT.
  }
}

export function listLiveActiveRuns(options: ActiveRunRegistryOptions = {}): ActiveRunRecord[] {
  const dir = resolveActiveRunsDir(options.homeDir)
  const isProcessAlive = options.isProcessAlive ?? isProcessPidAlive
  const pruneDead = options.pruneDead ?? true

  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }

  const live: ActiveRunRecord[] = []
  for (const entry of entries) {
    if (!entry.endsWith('.json')) {
      continue
    }
    const fullPath = path.join(dir, entry)
    try {
      const raw = readFileSync(fullPath, 'utf8')
      const parsed = ActiveRunPayloadSchema.safeParse(JSON.parse(raw))
      if (!parsed.success || !isProcessAlive(parsed.data.pid)) {
        if (pruneDead) {
          try {
            unlinkSync(fullPath)
          } catch {
            // Ignore race.
          }
        }
        continue
      }
      live.push(parsed.data)
    } catch {
      if (pruneDead) {
        try {
          unlinkSync(fullPath)
        } catch {
          // Ignore race.
        }
      }
    }
  }
  return live
}

export function hasLiveActiveRuns(options: ActiveRunRegistryOptions = {}): boolean {
  return listLiveActiveRuns(options).length > 0
}

export function isBinaryDirWritable(binaryPath: string): boolean {
  try {
    accessSync(path.dirname(binaryPath), constants.W_OK)
    return true
  } catch {
    return false
  }
}

export function isOtaTmpConflictError(error: unknown, binaryPath?: string): boolean {
  if (getErrorCode(error) !== 'EEXIST') {
    return false
  }
  if (binaryPath === undefined) {
    return true
  }
  const message = error instanceof Error ? error.message : String(error)
  const expectedStage = `${binaryPath}.ota.tmp`
  if (message.includes(expectedStage) || message.includes('.ota.tmp')) {
    return true
  }
  if (typeof error === 'object' && error !== null && 'path' in error) {
    const errPath = (error as { readonly path?: unknown }).path
    if (typeof errPath === 'string' && errPath.endsWith('.ota.tmp')) {
      return true
    }
  }
  return false
}

export function formatOtaTmpConflictGuidance(binaryPath: string): string {
  const stagePath = `${binaryPath}.ota.tmp`
  return `Leftover staging file exists at "${stagePath}". Confirm no other sprawl updater is running, inspect the file, and remove it manually before re-running "sprawl update" (never execute "${stagePath}").`
}

export function formatDefaultUpgradeHint(
  channel: InstallChannel,
  latestVersion: string,
): string | undefined {
  switch (channel) {
    case 'npm':
      return `npm install -g sprawl@${latestVersion}`
    case 'bun':
      return `bun add -g sprawl@${latestVersion}`
    case 'pnpm':
      return `pnpm add -g sprawl@${latestVersion}`
    case 'standalone':
      return `sprawl update (or download v${latestVersion} from https://github.com/victor36max/sprawl/releases/tag/v${latestVersion})`
    default:
      return undefined
  }
}

export function resolvePassiveUpdateNotice(
  state: UpdateState,
  currentVersion: string,
  currentChannel: InstallChannel,
): PassiveUpdateNotice | null {
  if (!isUpdatableChannel(currentChannel) || state.channel !== currentChannel) {
    return null
  }

  if (state.staged_version !== null && isSemverNewer(state.staged_version, currentVersion)) {
    return {
      kind: 'staged',
      version: state.staged_version,
      channel: currentChannel,
    }
  }

  if (state.latest_version !== null && isSemverNewer(state.latest_version, currentVersion)) {
    const version = state.latest_version
    const upgradeHint = formatDefaultUpgradeHint(currentChannel, version)
    return {
      kind: 'available',
      version,
      channel: currentChannel,
      ...(upgradeHint !== undefined ? { upgradeHint } : {}),
    }
  }

  return null
}
