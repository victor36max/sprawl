import { createHash, randomBytes } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { InstallChannel } from 'cli-ota'
import { z } from 'zod'
import { SPRAWL_OTA_PRODUCT, type InstallChannelDetection } from './channel'

const STRICT_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/
const ERROR_RETRY_CAP_MS = 15 * 60 * 1000
const WORKER_LAUNCH_STALE_MS = 30_000
const EXPLICIT_LOCK_INCOMPLETE_GRACE_MS = 5_000

const CliOtaStateStatusSchema = z.enum([
  'current',
  'available',
  'manual',
  'updated',
  'deferred',
  'skipped',
  'error',
])

const CliOtaStateFileSchema = z.object({
  checkedAt: z.number().finite().nullable().optional().default(null),
  status: CliOtaStateStatusSchema.nullable().optional().default(null),
  latestVersion: z.string().nullable().optional().default(null),
  reason: z.string().nullable().optional().default(null),
})

const ExplicitUpdateLockSchema = z.object({
  pid: z.number().int().positive(),
  ownerId: z.string().min(1),
  createdAt: z.string().min(1),
})

export type CliOtaStateStatus = z.infer<typeof CliOtaStateStatusSchema>

export interface CliOtaState {
  readonly checkedAt: number | null
  readonly status: CliOtaStateStatus | null
  readonly latestVersion: string | null
  readonly reason: string | null
}

export interface PassiveUpdateNotice {
  readonly kind: 'staged' | 'available'
  readonly version: string
  readonly channel: InstallChannel
  readonly waitingWorker?: boolean
  readonly upgradeHint?: string
}

export interface ResolvePassiveUpdateNoticeOptions {
  readonly waitingWorker?: boolean
}

export interface ResolveOtaPathOptions {
  readonly homeDir?: string
  readonly cacheDir?: string
  readonly packageName?: string
}

export interface ExplicitUpdateLockOptions extends ResolveOtaPathOptions {
  readonly currentPid?: number
  readonly nowMs?: () => number
  readonly isProcessAlive?: (pid: number) => boolean
}

export interface ExplicitUpdateLockHandle {
  readonly lockPath: string
  readonly ownerId: string
  release(): void
}

export interface CliOtaSessionCheckOptions {
  readonly currentPid?: number
  readonly isProcessAlive?: (pid: number) => boolean
}

export interface CliOtaWorkerCheckOptions {
  readonly nowMs?: () => number
  readonly isProcessAlive?: (pid: number) => boolean
}

export function createEmptyCliOtaState(): CliOtaState {
  return {
    checkedAt: null,
    status: null,
    latestVersion: null,
    reason: null,
  }
}

export function resolveSprawlHomeDir(homeDir?: string): string {
  return path.join(path.resolve(homeDir ?? os.homedir()), '.sprawl')
}

export function resolveOtaCacheDir(homeDir?: string): string {
  return path.join(resolveSprawlHomeDir(homeDir), 'ota-cache')
}

function computeInstallNamespaceId(
  channelInfo: InstallChannelDetection,
  options: ResolveOtaPathOptions = {},
): string | null {
  if (!isUpdatableChannel(channelInfo.channel)) {
    return null
  }
  let target =
    channelInfo.channel === 'standalone'
      ? channelInfo.binaryPath
      : (options.packageName ?? SPRAWL_OTA_PRODUCT.packageName)
  if (target === undefined || target.length === 0) {
    return null
  }
  if (channelInfo.channel === 'standalone') {
    try {
      target = realpathSync(target)
    } catch {
      // Keep original path when target does not exist on disk (e.g. mocked paths in tests).
    }
  }
  return createHash('sha256').update(`${channelInfo.channel}:${target}`).digest('hex')
}

export function resolveOtaInstallDir(
  channelInfo: InstallChannelDetection,
  options: ResolveOtaPathOptions = {},
): string | null {
  const id = computeInstallNamespaceId(channelInfo, options)
  if (id === null) {
    return null
  }
  const cacheDir = path.resolve(options.cacheDir ?? resolveOtaCacheDir(options.homeDir))
  return path.join(cacheDir, id)
}

export function resolveOtaStatePath(
  channelInfo: InstallChannelDetection,
  options: ResolveOtaPathOptions = {},
): string | null {
  const dir = resolveOtaInstallDir(channelInfo, options)
  return dir === null ? null : path.join(dir, 'result.json')
}

export function resolveExplicitUpdateLockPath(
  channelInfo: InstallChannelDetection,
  options: ResolveOtaPathOptions = {},
): string | null {
  const id = computeInstallNamespaceId(channelInfo, options)
  if (id === null) {
    return null
  }
  const baseDir =
    options.homeDir !== undefined
      ? resolveSprawlHomeDir(options.homeDir)
      : options.cacheDir !== undefined
        ? path.resolve(options.cacheDir)
        : resolveSprawlHomeDir()
  return path.join(baseDir, `update-explicit-${id.slice(0, 16)}.lock`)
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

export function readCliOtaState(statePath: string | null | undefined): CliOtaState {
  if (statePath === null || statePath === undefined || statePath.length === 0) {
    return createEmptyCliOtaState()
  }
  try {
    const raw = readFileSync(statePath, 'utf8')
    const parsed = CliOtaStateFileSchema.safeParse(JSON.parse(raw))
    if (!parsed.success) {
      return createEmptyCliOtaState()
    }
    return parsed.data
  } catch {
    return createEmptyCliOtaState()
  }
}

function isExplicitLockLive(
  lockPath: string,
  nowMs: number,
  isProcessAlive: (pid: number) => boolean,
): boolean {
  try {
    const raw = readFileSync(lockPath, 'utf8')
    const parsed = ExplicitUpdateLockSchema.safeParse(JSON.parse(raw))
    if (parsed.success) {
      return isProcessAlive(parsed.data.pid)
    }
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return false
    }
  }
  try {
    const age = nowMs - statSync(lockPath).mtimeMs
    return age >= -1_000 && age < EXPLICIT_LOCK_INCOMPLETE_GRACE_MS
  } catch {
    return false
  }
}

export function acquireExplicitUpdateLock(
  channelInfo: InstallChannelDetection,
  options: ExplicitUpdateLockOptions = {},
): ExplicitUpdateLockHandle | null {
  const lockPath = resolveExplicitUpdateLockPath(channelInfo, options)
  if (lockPath === null) {
    return null
  }
  const dir = path.dirname(lockPath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    try {
      chmodSync(dir, 0o700)
    } catch {
      // Best-effort permission tightening on POSIX.
    }
  }

  const currentPid = options.currentPid ?? process.pid
  const nowMs = options.nowMs ?? (() => Date.now())
  const isProcessAlive = options.isProcessAlive ?? isProcessPidAlive
  const ownerId = `${String(currentPid)}-${randomBytes(8).toString('hex')}`
  const payload = JSON.stringify({
    pid: currentPid,
    ownerId,
    createdAt: new Date(nowMs()).toISOString(),
  })

  const tryCreate = (): boolean => {
    try {
      writeFileSync(lockPath, payload, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      })
      return true
    } catch (error) {
      if (getErrorCode(error) === 'EEXIST') {
        return false
      }
      throw error
    }
  }

  if (!tryCreate()) {
    if (isExplicitLockLive(lockPath, nowMs(), isProcessAlive)) {
      return null
    }
    try {
      unlinkSync(lockPath)
    } catch (error) {
      if (getErrorCode(error) !== 'ENOENT') {
        return null
      }
    }
    if (!tryCreate()) {
      return null
    }
  }

  let released = false
  return {
    lockPath,
    ownerId,
    release(): void {
      if (released) {
        return
      }
      released = true
      try {
        const raw = readFileSync(lockPath, 'utf8')
        const parsed = ExplicitUpdateLockSchema.safeParse(JSON.parse(raw))
        if (parsed.success && parsed.data.ownerId !== ownerId) {
          return
        }
        unlinkSync(lockPath)
      } catch {
        // Lock already removed or unreadable.
      }
    },
  }
}

export function isOtaCheckDue(
  state: CliOtaState,
  nowMs: number = Date.now(),
  intervalMs: number = 4 * 60 * 60 * 1000,
): boolean {
  if (state.checkedAt === null || !Number.isFinite(state.checkedAt)) {
    return true
  }
  const age = nowMs - state.checkedAt
  const limit = state.status === 'error' ? Math.min(intervalMs, ERROR_RETRY_CAP_MS) : intervalMs
  return age < 0 || age >= limit
}

function parseSessionMarkerPid(name: string): number | null {
  if (!name.startsWith('session-')) {
    return null
  }
  const parts = name.split('-')
  const pid = Number(parts[1])
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null
}

function isWorkerMarkerLive(
  workerDir: string,
  name: string,
  nowMs: number,
  isProcessAlive: (pid: number) => boolean,
): boolean {
  if (name.startsWith('launch-')) {
    try {
      const mtime = statSync(path.join(workerDir, name)).mtimeMs
      return nowMs - mtime < WORKER_LAUNCH_STALE_MS
    } catch {
      return false
    }
  }
  const [phase, pidRaw, managerRaw] = name.split('-')
  if (phase !== 'active' && phase !== 'commit') {
    return false
  }
  const pid = Number(pidRaw)
  if (Number.isSafeInteger(pid) && pid > 0 && isProcessAlive(pid)) {
    return true
  }
  if (phase === 'commit' && managerRaw !== undefined && managerRaw.length > 0) {
    const managerPid = Number(managerRaw)
    if (Number.isSafeInteger(managerPid) && managerPid > 0 && isProcessAlive(managerPid)) {
      return true
    }
  }
  return false
}

export function hasOtherLiveCliOtaSessions(
  installDir: string | null | undefined,
  options: CliOtaSessionCheckOptions = {},
): boolean {
  if (installDir === null || installDir === undefined || installDir.length === 0) {
    return false
  }
  const currentPid = options.currentPid ?? process.pid
  const isProcessAlive = options.isProcessAlive ?? isProcessPidAlive
  let entries: string[]
  try {
    entries = readdirSync(installDir)
  } catch {
    return false
  }
  for (const name of entries) {
    const pid = parseSessionMarkerPid(name)
    if (pid === null || pid === currentPid) {
      continue
    }
    if (isProcessAlive(pid)) {
      return true
    }
  }
  return false
}

export function hasActiveCliOtaWorker(
  installDir: string | null | undefined,
  options: CliOtaWorkerCheckOptions = {},
): boolean {
  if (installDir === null || installDir === undefined || installDir.length === 0) {
    return false
  }
  const workerDir = path.join(installDir, 'worker')
  const now = (options.nowMs ?? (() => Date.now()))()
  const isProcessAlive = options.isProcessAlive ?? isProcessPidAlive
  let entries: string[]
  try {
    entries = readdirSync(workerDir)
  } catch {
    return false
  }
  return entries.some((name) => isWorkerMarkerLive(workerDir, name, now, isProcessAlive))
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
  state: CliOtaState,
  currentVersion: string,
  currentChannel: InstallChannel,
  options: ResolvePassiveUpdateNoticeOptions = {},
): PassiveUpdateNotice | null {
  if (!isUpdatableChannel(currentChannel)) {
    return null
  }
  if (state.latestVersion === null || !isSemverNewer(state.latestVersion, currentVersion)) {
    return null
  }

  if (state.status === 'updated') {
    return {
      kind: 'staged',
      version: state.latestVersion,
      channel: currentChannel,
    }
  }

  if (state.status === 'available' || state.status === 'manual' || state.status === 'deferred') {
    if (options.waitingWorker === true) {
      return {
        kind: 'staged',
        version: state.latestVersion,
        channel: currentChannel,
        waitingWorker: true,
      }
    }
    const upgradeHint = formatDefaultUpgradeHint(currentChannel, state.latestVersion)
    return {
      kind: 'available',
      version: state.latestVersion,
      channel: currentChannel,
      ...(upgradeHint !== undefined ? { upgradeHint } : {}),
    }
  }

  return null
}
