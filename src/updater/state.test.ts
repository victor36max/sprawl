import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  compareStrictSemver,
  createEmptyCliOtaState,
  formatDefaultUpgradeHint,
  formatOtaTmpConflictGuidance,
  getErrorCode,
  hasActiveCliOtaWorker,
  hasOtherLiveCliOtaSessions,
  isBinaryDirWritable,
  isOtaCheckDue,
  isOtaTmpConflictError,
  isProcessPidAlive,
  isSemverAtLeast,
  isSemverNewer,
  isUpdatableChannel,
  readCliOtaState,
  resolveOtaCacheDir,
  resolveOtaInstallDir,
  resolveOtaStatePath,
  resolvePassiveUpdateNotice,
  resolveSprawlHomeDir,
  writeCliOtaState,
} from './state'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sprawl-updater-state-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('updater/state', () => {
  it('compares strict semver versions and rejects non-strict formats', () => {
    expect(compareStrictSemver('0.34.0', '0.33.9')).toBe(1)
    expect(compareStrictSemver('0.33.0', '0.33.0')).toBe(0)
    expect(compareStrictSemver('0.33.0', '1.0.0')).toBe(-1)
    expect(compareStrictSemver('v0.33.0', '0.33.0')).toBeNull()
    expect(compareStrictSemver('0.33.0-beta.1', '0.33.0')).toBeNull()

    expect(isSemverNewer('0.34.0', '0.33.0')).toBe(true)
    expect(isSemverNewer('0.33.0', '0.33.0')).toBe(false)
    expect(isSemverNewer(null, '0.33.0')).toBe(false)
    expect(isSemverAtLeast('0.34.0', '0.34.0')).toBe(true)
    expect(isSemverAtLeast('0.35.0', '0.34.0')).toBe(true)
    expect(isSemverAtLeast('0.33.9', '0.34.0')).toBe(false)
  })

  it('resolves cli-ota cacheDir, installDir, and statePath matching cli-ota namespace hashing', () => {
    const home = makeTempDir()
    expect(resolveSprawlHomeDir(home)).toBe(path.join(home, '.sprawl'))
    expect(resolveOtaCacheDir(home)).toBe(path.join(home, '.sprawl', 'ota-cache'))

    const npmDir = resolveOtaInstallDir({ channel: 'npm' }, { homeDir: home })
    const bunDir = resolveOtaInstallDir({ channel: 'bun' }, { homeDir: home })
    const standaloneDir = resolveOtaInstallDir(
      { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      { homeDir: home },
    )
    expect(npmDir).not.toBeNull()
    expect(bunDir).not.toBeNull()
    expect(standaloneDir).not.toBeNull()
    expect(npmDir).not.toBe(bunDir)
    expect(npmDir).not.toBe(standaloneDir)
    expect(resolveOtaStatePath({ channel: 'npm' }, { homeDir: home })).toBe(
      path.join(npmDir!, 'result.json'),
    )

    // Non-updatable channels or standalone without binaryPath return null
    expect(resolveOtaInstallDir({ channel: 'dev' }, { homeDir: home })).toBeNull()
    expect(resolveOtaInstallDir({ channel: 'unknown' }, { homeDir: home })).toBeNull()
    expect(resolveOtaInstallDir({ channel: 'standalone' }, { homeDir: home })).toBeNull()
    expect(resolveOtaStatePath({ channel: 'ephemeral' }, { homeDir: home })).toBeNull()
  })

  it('reads and writes cli-ota result.json atomically with 0700 dir and 0600 file permissions', () => {
    const home = makeTempDir()
    const statePath = resolveOtaStatePath({ channel: 'npm' }, { homeDir: home })!

    expect(readCliOtaState(null)).toEqual(createEmptyCliOtaState())
    expect(readCliOtaState(statePath)).toEqual(createEmptyCliOtaState())

    const checkedAt = Date.parse('2027-01-02T12:00:00.000Z')
    writeCliOtaState(statePath, {
      checkedAt,
      status: 'updated',
      latestVersion: '0.35.0',
      reason: null,
    })

    expect(readCliOtaState(statePath)).toEqual({
      checkedAt,
      status: 'updated',
      latestVersion: '0.35.0',
      reason: null,
    })

    if (process.platform !== 'win32') {
      expect(statSync(path.dirname(statePath)).mode & 0o077).toBe(0)
      expect(statSync(statePath).mode & 0o077).toBe(0)
    }

    // Corrupt JSON recovers safely
    writeFileSync(statePath, '{not-valid-json', 'utf8')
    expect(readCliOtaState(statePath)).toEqual(createEmptyCliOtaState())
  })

  it('enforces 4h check interval and cli-ota 15-minute error retry cap', () => {
    const t0 = Date.parse('2027-01-02T00:00:00.000Z')
    const fourHours = 4 * 60 * 60 * 1000
    expect(isOtaCheckDue(createEmptyCliOtaState(), t0, fourHours)).toBe(true)

    const okState = {
      checkedAt: t0,
      status: 'current' as const,
      latestVersion: '0.34.3',
      reason: null,
    }
    expect(isOtaCheckDue(okState, t0 + fourHours - 1, fourHours)).toBe(false)
    expect(isOtaCheckDue(okState, t0 + fourHours, fourHours)).toBe(true)
    expect(isOtaCheckDue(okState, t0 - 1_000, fourHours)).toBe(true)

    const errState = {
      checkedAt: t0,
      status: 'error' as const,
      latestVersion: null,
      reason: 'install',
    }
    expect(isOtaCheckDue(errState, t0 + 14 * 60 * 1000, fourHours)).toBe(false)
    expect(isOtaCheckDue(errState, t0 + 15 * 60 * 1000, fourHours)).toBe(true)
  })

  it('detects other live cli-ota sessions while ignoring currentPid and dead PIDs', () => {
    const home = makeTempDir()
    const installDir = resolveOtaInstallDir({ channel: 'npm' }, { homeDir: home })!
    mkdirSync(installDir, { recursive: true, mode: 0o700 })

    expect(hasOtherLiveCliOtaSessions(null)).toBe(false)
    expect(
      hasOtherLiveCliOtaSessions(installDir, { currentPid: 100, isProcessAlive: () => true }),
    ).toBe(false)

    // Own session marker does not block
    writeFileSync(path.join(installDir, 'session-100-aaaa'), '', 'utf8')
    expect(
      hasOtherLiveCliOtaSessions(installDir, {
        currentPid: 100,
        isProcessAlive: (pid) => pid === 100,
      }),
    ).toBe(false)

    // Dead other session marker does not block
    writeFileSync(path.join(installDir, 'session-200-bbbb'), '', 'utf8')
    expect(
      hasOtherLiveCliOtaSessions(installDir, {
        currentPid: 100,
        isProcessAlive: (pid) => pid === 100,
      }),
    ).toBe(false)

    // Live other session marker DOES block
    expect(
      hasOtherLiveCliOtaSessions(installDir, {
        currentPid: 100,
        isProcessAlive: (pid) => pid === 100 || pid === 200,
      }),
    ).toBe(true)
  })

  it('detects active cli-ota workers across launch, active, and commit phases', () => {
    const home = makeTempDir()
    const installDir = resolveOtaInstallDir({ channel: 'npm' }, { homeDir: home })!
    const workerDir = path.join(installDir, 'worker')
    mkdirSync(workerDir, { recursive: true, mode: 0o700 })

    const now = Date.now()
    expect(hasActiveCliOtaWorker(null)).toBe(false)
    expect(hasActiveCliOtaWorker(installDir, { nowMs: () => now })).toBe(false)

    // Fresh launch marker blocks within 30s, expires after 30s
    const launchFile = path.join(workerDir, 'launch-555-uuid')
    writeFileSync(launchFile, '', 'utf8')
    expect(hasActiveCliOtaWorker(installDir, { nowMs: () => now + 5_000 })).toBe(true)
    const staleDate = new Date(now - 35_000)
    utimesSync(launchFile, staleDate, staleDate)
    expect(hasActiveCliOtaWorker(installDir, { nowMs: () => now })).toBe(false)
    rmSync(launchFile)

    // Active worker with live pid blocks, dead pid does not
    const activeFile = path.join(workerDir, 'active-777--launch-1-uuid')
    writeFileSync(activeFile, '', 'utf8')
    expect(hasActiveCliOtaWorker(installDir, { isProcessAlive: (pid) => pid === 777 })).toBe(true)
    expect(hasActiveCliOtaWorker(installDir, { isProcessAlive: () => false })).toBe(false)
    rmSync(activeFile)

    // Commit marker with dead worker pid but live manager pid STILL blocks
    const commitFile = path.join(workerDir, 'commit-777-888-launch-1-uuid')
    writeFileSync(commitFile, '', 'utf8')
    expect(hasActiveCliOtaWorker(installDir, { isProcessAlive: (pid) => pid === 888 })).toBe(true)
    expect(hasActiveCliOtaWorker(installDir, { isProcessAlive: () => false })).toBe(false)
  })

  it('reconciles passive update notices from cli-ota state against currentVersion', () => {
    const updatedState = {
      checkedAt: Date.now(),
      status: 'updated' as const,
      latestVersion: '0.35.0',
      reason: null,
    }
    expect(resolvePassiveUpdateNotice(updatedState, '0.34.3', 'standalone')).toEqual({
      kind: 'staged',
      version: '0.35.0',
      channel: 'standalone',
    })
    // Reconciles away once running >= latestVersion
    expect(resolvePassiveUpdateNotice(updatedState, '0.35.0', 'standalone')).toBeNull()
    expect(resolvePassiveUpdateNotice(updatedState, '0.36.0', 'standalone')).toBeNull()
    // Non-updatable channels never show notices
    expect(resolvePassiveUpdateNotice(updatedState, '0.34.3', 'dev')).toBeNull()
    expect(resolvePassiveUpdateNotice(updatedState, '0.34.3', 'unknown')).toBeNull()

    // Manual / deferred / available statuses show available notice with channel upgrade hint
    for (const status of ['available', 'manual', 'deferred'] as const) {
      const notice = resolvePassiveUpdateNotice(
        { checkedAt: Date.now(), status, latestVersion: '0.35.0', reason: null },
        '0.34.3',
        'npm',
      )
      expect(notice).toEqual({
        kind: 'available',
        version: '0.35.0',
        channel: 'npm',
        upgradeHint: 'npm install -g sprawl@0.35.0',
      })
    }

    expect(
      resolvePassiveUpdateNotice(
        { checkedAt: Date.now(), status: 'current', latestVersion: '0.35.0', reason: null },
        '0.34.3',
        'npm',
      ),
    ).toBeNull()
    expect(
      resolvePassiveUpdateNotice(
        { checkedAt: Date.now(), status: 'error', latestVersion: '0.35.0', reason: 'install' },
        '0.34.3',
        'npm',
      ),
    ).toBeNull()
  })

  it('provides accurate helpers for writability, .ota.tmp conflicts, error codes, and upgrade hints', () => {
    const dir = makeTempDir()
    const binPath = path.join(dir, 'sprawl')
    writeFileSync(binPath, 'x', 'utf8')
    expect(isBinaryDirWritable(binPath)).toBe(true)
    expect(isBinaryDirWritable(path.join(dir, 'missing', 'sprawl'))).toBe(false)

    expect(isProcessPidAlive(process.pid)).toBe(true)
    expect(isProcessPidAlive(-1)).toBe(false)
    expect(isUpdatableChannel('standalone')).toBe(true)
    expect(isUpdatableChannel('pnpm')).toBe(true)
    expect(isUpdatableChannel('dev')).toBe(false)

    const eexist = Object.assign(new Error(`EEXIST: file already exists '${binPath}.ota.tmp'`), {
      code: 'EEXIST',
      path: `${binPath}.ota.tmp`,
    })
    expect(getErrorCode(eexist)).toBe('EEXIST')
    expect(getErrorCode('plain')).toBeUndefined()
    expect(isOtaTmpConflictError(eexist, binPath)).toBe(true)
    expect(isOtaTmpConflictError(new Error('other'), binPath)).toBe(false)
    expect(formatOtaTmpConflictGuidance(binPath)).toContain(`${binPath}.ota.tmp`)

    expect(formatDefaultUpgradeHint('npm', '0.35.0')).toBe('npm install -g sprawl@0.35.0')
    expect(formatDefaultUpgradeHint('bun', '0.35.0')).toBe('bun add -g sprawl@0.35.0')
    expect(formatDefaultUpgradeHint('pnpm', '0.35.0')).toBe('pnpm add -g sprawl@0.35.0')
    expect(formatDefaultUpgradeHint('standalone', '0.35.0')).toContain('sprawl update')
    expect(formatDefaultUpgradeHint('dev', '0.35.0')).toBeUndefined()
  })
})
