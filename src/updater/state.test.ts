import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  acquireUpdateLock,
  compareStrictSemver,
  createEmptyUpdateState,
  formatOtaTmpConflictGuidance,
  hasLiveActiveRuns,
  isBinaryDirWritable,
  isOtaTmpConflictError,
  isSemverAtLeast,
  isSemverNewer,
  isUpdatableChannel,
  listLiveActiveRuns,
  readUpdateState,
  registerActiveRun,
  resolveActiveRunsDir,
  resolvePassiveUpdateNotice,
  resolveUpdateLockPath,
  resolveUpdateStatePath,
  unregisterActiveRun,
  withUpdateLock,
  writeUpdateState,
} from './state'

const tempDirs: string[] = []

function makeHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sprawl-state-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      try {
        chmodSync(dir, 0o755)
      } catch {
        // Ignore cleanup chmod failures.
      }
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('updater/state', () => {
  it('compares strict semver values accurately', () => {
    expect(compareStrictSemver('0.34.0', '0.33.0')).toBe(1)
    expect(compareStrictSemver('0.33.0', '0.33.0')).toBe(0)
    expect(compareStrictSemver('0.32.9', '0.33.0')).toBe(-1)
    expect(compareStrictSemver('invalid', '0.33.0')).toBeNull()
    expect(isSemverNewer('0.34.0', '0.33.0')).toBe(true)
    expect(isSemverNewer('0.33.0', '0.33.0')).toBe(false)
    expect(isSemverNewer(null, '0.33.0')).toBe(false)
    expect(isSemverAtLeast('0.34.0', '0.34.0')).toBe(true)
    expect(isSemverAtLeast('0.35.0', '0.34.0')).toBe(true)
    expect(isSemverAtLeast('0.33.0', '0.34.0')).toBe(false)
    expect(isSemverAtLeast(null, '0.34.0')).toBe(false)
    expect(isUpdatableChannel('standalone')).toBe(true)
    expect(isUpdatableChannel('npm')).toBe(true)
    expect(isUpdatableChannel('dev')).toBe(false)
    expect(isUpdatableChannel('ephemeral')).toBe(false)
    expect(isUpdatableChannel('unknown')).toBe(false)
  })

  it('persists and reads update-state.json atomically and tolerates corrupt files', () => {
    const home = makeHome()
    expect(readUpdateState(home)).toEqual(createEmptyUpdateState())

    const next = {
      last_checked_at: '2027-01-02T08:00:00.000Z',
      latest_version: '0.34.0',
      staged_version: '0.34.0',
      channel: 'standalone' as const,
      last_error: null,
    }
    writeUpdateState(next, home)
    expect(readUpdateState(home)).toEqual(next)

    writeFileSync(resolveUpdateStatePath(home), '{not-json', 'utf8')
    expect(readUpdateState(home)).toEqual(createEmptyUpdateState())
  })

  it('enforces exclusive update.lock and recovers stale or dead-PID locks', async () => {
    const home = makeHome()
    const now = Date.parse('2027-01-02T10:00:00.000Z')

    const first = acquireUpdateLock({
      homeDir: home,
      pid: 4242,
      nowMs: () => now,
      isProcessAlive: () => true,
    })
    expect(first).not.toBeNull()
    expect(existsSync(resolveUpdateLockPath(home))).toBe(true)

    // Contended lock fails while owner PID is live and fresh
    const second = acquireUpdateLock({
      homeDir: home,
      pid: 4243,
      nowMs: () => now + 1_000,
      isProcessAlive: () => true,
    })
    expect(second).toBeNull()

    // Stale-age lock is reclaimed
    const reclaimedStale = acquireUpdateLock({
      homeDir: home,
      pid: 4244,
      nowMs: () => now + 10 * 60 * 1000,
      isProcessAlive: () => true,
    })
    expect(reclaimedStale).not.toBeNull()
    // Old handle releasing must NOT delete the new owner's lock
    first?.release()
    expect(existsSync(resolveUpdateLockPath(home))).toBe(true)
    reclaimedStale?.release()
    expect(existsSync(resolveUpdateLockPath(home))).toBe(false)

    // Dead PID lock is reclaimed immediately
    const deadOwner = acquireUpdateLock({
      homeDir: home,
      pid: 999999,
      nowMs: () => now,
      isProcessAlive: () => false,
    })
    expect(deadOwner).not.toBeNull()

    const lockResult = await withUpdateLock(async () => 'ran-under-lock', {
      homeDir: home,
      pid: 4245,
      nowMs: () => now + 500,
      isProcessAlive: (pid) => pid === 4245,
    })
    expect(lockResult).toEqual({ acquired: true, value: 'ran-under-lock' })
    expect(existsSync(resolveUpdateLockPath(home))).toBe(false)
  })

  it('guards empty or corrupt update.lock reclamation with stat.mtimeMs so fresh mid-write locks are not unlinked', () => {
    const home = makeHome()
    const lockPath = resolveUpdateLockPath(home)
    mkdirSync(path.dirname(lockPath), { recursive: true })

    for (const rawContent of ['', '{', '{"pid":"bad"}', '{"pid":42,"created_at":"not-a-date"}']) {
      writeFileSync(lockPath, rawContent, 'utf8')
      const mtimeMs = Date.parse('2027-01-02T10:00:00.000Z')
      const mtimeDate = new Date(mtimeMs)
      utimesSync(lockPath, mtimeDate, mtimeDate)

      // Fresh empty/corrupt lock (< staleMs old) must NOT be unlinked or reclaimed
      const freshAttempt = acquireUpdateLock({
        homeDir: home,
        pid: 5001,
        staleMs: 60_000,
        nowMs: () => mtimeMs + 1_000,
        isProcessAlive: () => true,
      })
      expect(freshAttempt).toBeNull()
      expect(readFileSync(lockPath, 'utf8')).toBe(rawContent)

      // Once aged past staleMs, reclamation succeeds cleanly
      const staleAttempt = acquireUpdateLock({
        homeDir: home,
        pid: 5002,
        staleMs: 60_000,
        nowMs: () => mtimeMs + 60_000,
        isProcessAlive: () => true,
      })
      expect(staleAttempt).not.toBeNull()
      staleAttempt?.release()
      expect(existsSync(lockPath)).toBe(false)
    }
  })

  it('tracks active runs and prunes dead PIDs cleanly', () => {
    const home = makeHome()
    expect(hasLiveActiveRuns({ homeDir: home })).toBe(false)

    const cleanupLive = registerActiveRun('run-live-1', { homeDir: home, pid: 1001 })
    registerActiveRun('run-dead-2', { homeDir: home, pid: 1002 })

    const liveRuns = listLiveActiveRuns({
      homeDir: home,
      isProcessAlive: (pid) => pid === 1001,
    })
    expect(liveRuns.map((r) => r.run_id)).toEqual(['run-live-1'])
    expect(existsSync(path.join(resolveActiveRunsDir(home), 'run-dead-2.json'))).toBe(false)
    expect(hasLiveActiveRuns({ homeDir: home, isProcessAlive: (pid) => pid === 1001 })).toBe(true)

    cleanupLive()
    cleanupLive() // idempotent
    expect(hasLiveActiveRuns({ homeDir: home, isProcessAlive: (pid) => pid === 1001 })).toBe(false)

    registerActiveRun('run-explicit-3', { homeDir: home, pid: 1003 })
    unregisterActiveRun('run-explicit-3', home)
    expect(hasLiveActiveRuns({ homeDir: home, isProcessAlive: () => true })).toBe(false)
  })

  it('checks binary directory writability and identifies EEXIST .ota.tmp errors safely', () => {
    const dir = makeHome()
    const binPath = path.join(dir, 'sprawl')
    writeFileSync(binPath, 'bin', 'utf8')
    expect(isBinaryDirWritable(binPath)).toBe(true)

    const eexistErr = Object.assign(
      new Error(`EEXIST: file already exists, open '${binPath}.ota.tmp'`),
      {
        code: 'EEXIST',
        path: `${binPath}.ota.tmp`,
      },
    )
    expect(isOtaTmpConflictError(eexistErr, binPath)).toBe(true)
    expect(isOtaTmpConflictError(new Error('network timeout'), binPath)).toBe(false)

    const guidance = formatOtaTmpConflictGuidance(binPath)
    expect(guidance).toContain(`${binPath}.ota.tmp`)
    expect(guidance).toContain('never execute')
  })

  it('resolves passive notices for matching updatable channels and blocks cross-channel or non-updatable leakage', () => {
    const standaloneStaged = {
      last_checked_at: '2027-01-02T08:00:00.000Z',
      latest_version: '0.34.0',
      staged_version: '0.34.0',
      channel: 'standalone' as const,
      last_error: null,
    }

    expect(resolvePassiveUpdateNotice(standaloneStaged, '0.33.0', 'standalone')).toEqual({
      kind: 'staged',
      version: '0.34.0',
      channel: 'standalone',
    })

    // Cross-channel & non-updatable channels must NEVER receive a staged or available notice
    expect(resolvePassiveUpdateNotice(standaloneStaged, '0.33.0', 'dev')).toBeNull()
    expect(resolvePassiveUpdateNotice(standaloneStaged, '0.33.0', 'ephemeral')).toBeNull()
    expect(resolvePassiveUpdateNotice(standaloneStaged, '0.33.0', 'unknown')).toBeNull()
    expect(resolvePassiveUpdateNotice(standaloneStaged, '0.33.0', 'npm')).toBeNull()
    expect(resolvePassiveUpdateNotice(standaloneStaged, '0.33.0', 'bun')).toBeNull()
    expect(resolvePassiveUpdateNotice(standaloneStaged, '0.33.0', 'pnpm')).toBeNull()

    expect(
      resolvePassiveUpdateNotice(
        {
          last_checked_at: '2027-01-02T08:00:00.000Z',
          latest_version: '0.34.0',
          staged_version: '0.34.0',
          channel: 'npm',
          last_error: null,
        },
        '0.33.0',
        'npm',
      ),
    ).toEqual({
      kind: 'staged',
      version: '0.34.0',
      channel: 'npm',
    })

    const available = resolvePassiveUpdateNotice(
      {
        last_checked_at: '2027-01-02T08:00:00.000Z',
        latest_version: '0.34.0',
        staged_version: null,
        channel: 'bun',
        last_error: 'permission denied',
      },
      '0.33.0',
      'bun',
    )
    expect(available).toEqual({
      kind: 'available',
      version: '0.34.0',
      channel: 'bun',
      upgradeHint: 'bun add -g sprawl@0.34.0',
    })

    // Already on staged version -> no notice
    expect(resolvePassiveUpdateNotice(standaloneStaged, '0.34.0', 'standalone')).toBeNull()
  })
})
