import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { acquireUpdateLock, readUpdateState, registerActiveRun, writeUpdateState } from './state'
import {
  executeUpdateOperation,
  isAutoUpdateDisabledByEnv,
  isUpdateCheckDue,
  maybeScheduleAutoUpdate,
  runBackgroundUpdateCheck,
  shouldAutoCheckUpdate,
  UPDATE_CHECK_INTERVAL_MS,
} from './worker'

const tempDirs: string[] = []
const itPosix = process.platform === 'win32' ? it.skip : it

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sprawl-worker-test-'))
  tempDirs.push(dir)
  return dir
}

function makeFakeStandaloneFetch(params: {
  readonly latestVersion: string
  readonly assetName: string
  readonly payload: Buffer
}): typeof fetch {
  const sha = createHash('sha256').update(params.payload).digest('hex')
  const manifest = `${sha}  ${params.assetName}\n`

  return async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === 'https://github.com/victor36max/sprawl/releases/latest') {
      return new Response(null, {
        status: 302,
        headers: {
          location: `https://github.com/victor36max/sprawl/releases/tag/v${params.latestVersion}`,
        },
      })
    }
    if (
      url ===
      `https://github.com/victor36max/sprawl/releases/download/v${params.latestVersion}/SHA256SUMS.txt`
    ) {
      return new Response(manifest, { status: 200 })
    }
    if (
      url ===
      `https://github.com/victor36max/sprawl/releases/download/v${params.latestVersion}/${params.assetName}`
    ) {
      return new Response(new Uint8Array(params.payload), { status: 200 })
    }
    return new Response('Not found', { status: 404 })
  }
}

function makeFakeNpmFetch(latestVersion: string): typeof fetch {
  return async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === 'https://registry.npmjs.org/sprawl/latest') {
      return new Response(JSON.stringify({ name: 'sprawl', version: latestVersion }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('Not found', { status: 404 })
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('updater/worker', () => {
  it('enforces opt-out env flags, TTY/headless/command gating, and 4h TTL', () => {
    expect(isAutoUpdateDisabledByEnv({ SPRAWL_NO_AUTO_UPDATE: '1' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ SPRAWL_NO_AUTO_UPDATE: 'true' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ CI: 'true' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ CI: '1' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({})).toBe(false)

    expect(
      shouldAutoCheckUpdate({ env: {}, isTty: true, command: 'run', channel: 'standalone' }),
    ).toBe(true)
    expect(
      shouldAutoCheckUpdate({
        env: { SPRAWL_NO_AUTO_UPDATE: '1' },
        isTty: true,
        channel: 'standalone',
      }),
    ).toBe(false)
    expect(shouldAutoCheckUpdate({ env: { CI: '1' }, isTty: true, channel: 'standalone' })).toBe(
      false,
    )
    expect(shouldAutoCheckUpdate({ env: {}, isTty: false, channel: 'standalone' })).toBe(false)
    expect(
      shouldAutoCheckUpdate({ env: {}, isTty: true, headless: true, channel: 'standalone' }),
    ).toBe(false)
    expect(
      shouldAutoCheckUpdate({ env: {}, isTty: true, command: 'ctl', channel: 'standalone' }),
    ).toBe(false)
    expect(
      shouldAutoCheckUpdate({ env: {}, isTty: true, command: 'status', channel: 'standalone' }),
    ).toBe(false)
    expect(
      shouldAutoCheckUpdate({ env: {}, isTty: true, command: 'inspect', channel: 'standalone' }),
    ).toBe(false)
    expect(shouldAutoCheckUpdate({ env: {}, isTty: true, command: 'run', channel: 'dev' })).toBe(
      false,
    )
    expect(
      shouldAutoCheckUpdate({ env: {}, isTty: true, command: 'run', channel: 'ephemeral' }),
    ).toBe(false)
    expect(
      shouldAutoCheckUpdate({ env: {}, isTty: true, command: 'run', channel: 'unknown' }),
    ).toBe(false)

    const now = Date.parse('2027-01-02T12:00:00.000Z')
    expect(
      isUpdateCheckDue(
        {
          last_checked_at: new Date(now - UPDATE_CHECK_INTERVAL_MS + 60_000).toISOString(),
          latest_version: null,
          staged_version: null,
          channel: 'standalone',
          last_error: null,
        },
        now,
      ),
    ).toBe(false)
    expect(
      isUpdateCheckDue(
        {
          last_checked_at: new Date(now - UPDATE_CHECK_INTERVAL_MS).toISOString(),
          latest_version: null,
          staged_version: null,
          channel: 'standalone',
          last_error: null,
        },
        now,
      ),
    ).toBe(true)
  })

  itPosix(
    'verifies SHA-256 and atomically swaps POSIX standalone binary via real cli-ota.applyUpdate',
    async () => {
      const dir = makeTempDir()
      const home = path.join(dir, 'home')
      const binaryPath = path.join(dir, 'sprawl')
      writeFileSync(binaryPath, '#!/bin/sh\necho old-0.33.0\n', 'utf8')
      chmodSync(binaryPath, 0o755)

      const newBytes = Buffer.from('#!/bin/sh\necho new-0.34.0\n', 'utf8')
      const platform = process.platform
      const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
      const assetName = `sprawl-${platform}-${arch}`

      const res = await executeUpdateOperation({
        currentVersion: '0.33.0',
        mode: 'explicit',
        homeDir: home,
        platform,
        arch,
        channelInfo: { channel: 'standalone', binaryPath },
        fetchImpl: makeFakeStandaloneFetch({
          latestVersion: '0.34.0',
          assetName,
          payload: newBytes,
        }),
      })

      expect(res.status).toBe('updated')
      expect(res.latestVersion).toBe('0.34.0')
      expect(res.stagedVersion).toBe('0.34.0')
      expect(readFileSync(binaryPath, 'utf8')).toBe('#!/bin/sh\necho new-0.34.0\n')

      const state = readUpdateState(home)
      expect(state.staged_version).toBe('0.34.0')
      expect(state.latest_version).toBe('0.34.0')
      expect(state.channel).toBe('standalone')
      expect(state.last_error).toBeNull()
    },
  )

  itPosix('defers POSIX standalone swap when an active sprawl run is live', async () => {
    const dir = makeTempDir()
    const home = path.join(dir, 'home')
    const binaryPath = path.join(dir, 'sprawl')
    writeFileSync(binaryPath, '#!/bin/sh\necho old-0.33.0\n', 'utf8')
    chmodSync(binaryPath, 0o755)

    const cleanupRun = registerActiveRun('run-active-1', { homeDir: home, pid: process.pid })
    try {
      const platform = process.platform
      const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
      const assetName = `sprawl-${platform}-${arch}`

      const res = await executeUpdateOperation({
        currentVersion: '0.33.0',
        mode: 'background',
        homeDir: home,
        platform,
        arch,
        channelInfo: { channel: 'standalone', binaryPath },
        fetchImpl: makeFakeStandaloneFetch({
          latestVersion: '0.34.0',
          assetName,
          payload: Buffer.from('#!/bin/sh\necho new-0.34.0\n', 'utf8'),
        }),
      })

      expect(res.status).toBe('deferred')
      expect(readFileSync(binaryPath, 'utf8')).toBe('#!/bin/sh\necho old-0.33.0\n')
      const state = readUpdateState(home)
      expect(state.latest_version).toBe('0.34.0')
      expect(state.staged_version).toBeNull()
    } finally {
      cleanupRun()
    }
  })

  itPosix(
    'never deletes leftover .ota.tmp on EEXIST and records manual inspection guidance',
    async () => {
      const dir = makeTempDir()
      const home = path.join(dir, 'home')
      const binaryPath = path.join(dir, 'sprawl')
      const stagePath = `${binaryPath}.ota.tmp`
      writeFileSync(binaryPath, '#!/bin/sh\necho old\n', 'utf8')
      chmodSync(binaryPath, 0o755)
      writeFileSync(stagePath, 'leftover-staging-bytes', 'utf8')

      const platform = process.platform
      const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
      const assetName = `sprawl-${platform}-${arch}`

      const res = await executeUpdateOperation({
        currentVersion: '0.33.0',
        mode: 'explicit',
        homeDir: home,
        platform,
        arch,
        channelInfo: { channel: 'standalone', binaryPath },
        fetchImpl: makeFakeStandaloneFetch({
          latestVersion: '0.34.0',
          assetName,
          payload: Buffer.from('#!/bin/sh\necho new\n', 'utf8'),
        }),
      })

      expect(res.status).toBe('manual_required')
      expect(res.otaTmpPath).toBe(stagePath)
      expect(res.manualHint).toContain(stagePath)
      expect(existsSync(stagePath)).toBe(true)
      expect(readFileSync(stagePath, 'utf8')).toBe('leftover-staging-bytes')
      expect(readUpdateState(home).last_error).toContain(stagePath)
    },
  )

  it('handles POSIX standalone updated, deferred (via canApply), and EEXIST .ota.tmp cross-platform', async () => {
    const dir = makeTempDir()
    const home = path.join(dir, 'home')
    const binaryPath = '/usr/local/bin/sprawl'
    const stagePath = `${binaryPath}.ota.tmp`

    // 1. Active run triggers canApply() === false -> deferred
    const cleanupRun = registerActiveRun('run-cross-1', { homeDir: home, pid: process.pid })
    try {
      const deferredRes = await executeUpdateOperation({
        currentVersion: '0.33.0',
        mode: 'background',
        homeDir: home,
        platform: 'linux',
        arch: 'x64',
        channelInfo: { channel: 'standalone', binaryPath },
        isDirWritableFn: () => true,
        applyUpdateFn: async (opts) => {
          const allowed = await opts.canApply?.()
          return allowed
            ? { status: 'updated', latestVersion: '0.34.0', asset: 'sprawl-linux-x64' }
            : { status: 'deferred', latestVersion: '0.34.0', asset: 'sprawl-linux-x64' }
        },
      })
      expect(deferredRes.status).toBe('deferred')
      expect(readUpdateState(home).staged_version).toBeNull()
      expect(readUpdateState(home).latest_version).toBe('0.34.0')
    } finally {
      cleanupRun()
    }

    // 2. EEXIST on .ota.tmp surfaces manual_required with non-destructive guidance
    const eexistRes = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'explicit',
      homeDir: home,
      platform: 'linux',
      arch: 'x64',
      channelInfo: { channel: 'standalone', binaryPath },
      isDirWritableFn: () => true,
      applyUpdateFn: async () => {
        throw Object.assign(new Error(`EEXIST: file already exists, open '${stagePath}'`), {
          code: 'EEXIST',
          path: stagePath,
        })
      },
    })
    expect(eexistRes.status).toBe('manual_required')
    expect(eexistRes.otaTmpPath).toBe(stagePath)
    expect(eexistRes.manualHint).toContain(stagePath)
    expect(readUpdateState(home).last_error).toContain(stagePath)

    // 3. Clean applyUpdate records staged_version
    const updatedRes = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'explicit',
      homeDir: home,
      platform: 'linux',
      arch: 'x64',
      channelInfo: { channel: 'standalone', binaryPath },
      isDirWritableFn: () => true,
      applyUpdateFn: async (opts) => {
        expect(await opts.canApply?.()).toBe(true)
        return { status: 'updated', latestVersion: '0.34.0', asset: 'sprawl-linux-x64' }
      },
    })
    expect(updatedRes.status).toBe('updated')
    expect(updatedRes.stagedVersion).toBe('0.34.0')
    expect(readUpdateState(home).staged_version).toBe('0.34.0')
  })

  it('short-circuits periodic 4h checks when the same or newer version is already staged on both standalone and global pm channels', async () => {
    const t0 = Date.parse('2027-01-02T00:00:00.000Z')
    const t4h = t0 + UPDATE_CHECK_INTERVAL_MS + 60_000

    // 1. Standalone already has v0.34.0 staged -> 4h check verifies latest via checkUpdate without calling applyUpdate
    const standaloneHome = makeTempDir()
    writeUpdateState(
      {
        last_checked_at: new Date(t0).toISOString(),
        latest_version: '0.34.0',
        staged_version: '0.34.0',
        channel: 'standalone',
        last_error: null,
      },
      standaloneHome,
    )

    const applySpy = vi.fn(async () => ({
      status: 'updated' as const,
      latestVersion: '0.35.0',
      asset: 'sprawl-darwin-arm64',
    }))

    const sameStandalone = await runBackgroundUpdateCheck({
      currentVersion: '0.33.0',
      homeDir: standaloneHome,
      env: {},
      isTty: true,
      command: 'launcher',
      platform: 'darwin',
      arch: 'arm64',
      nowMs: () => t4h,
      channelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      isDirWritableFn: () => true,
      fetchImpl: makeFakeStandaloneFetch({
        latestVersion: '0.34.0',
        assetName: 'sprawl-darwin-arm64',
        payload: Buffer.from('unused'),
      }),
      applyUpdateFn: applySpy,
    })

    expect(sameStandalone?.status).toBe('updated')
    expect(sameStandalone?.stagedVersion).toBe('0.34.0')
    expect(applySpy).not.toHaveBeenCalled()
    expect(readUpdateState(standaloneHome)).toMatchObject({
      last_checked_at: new Date(t4h).toISOString(),
      staged_version: '0.34.0',
      channel: 'standalone',
      last_error: null,
    })

    // When a strictly newer release v0.35.0 arrives later, applyUpdate DOES run
    const t8h = t4h + UPDATE_CHECK_INTERVAL_MS + 60_000
    const newerStandalone = await runBackgroundUpdateCheck({
      currentVersion: '0.33.0',
      homeDir: standaloneHome,
      env: {},
      isTty: true,
      command: 'launcher',
      platform: 'darwin',
      arch: 'arm64',
      nowMs: () => t8h,
      channelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      isDirWritableFn: () => true,
      fetchImpl: makeFakeStandaloneFetch({
        latestVersion: '0.35.0',
        assetName: 'sprawl-darwin-arm64',
        payload: Buffer.from('unused'),
      }),
      applyUpdateFn: applySpy,
    })
    expect(newerStandalone?.status).toBe('updated')
    expect(newerStandalone?.stagedVersion).toBe('0.35.0')
    expect(applySpy).toHaveBeenCalledTimes(1)

    // 2. Global npm already has v0.34.0 staged -> 4h check does NOT re-run `npm install -g`
    const npmHome = makeTempDir()
    writeUpdateState(
      {
        last_checked_at: new Date(t0).toISOString(),
        latest_version: '0.34.0',
        staged_version: '0.34.0',
        channel: 'npm',
        last_error: null,
      },
      npmHome,
    )

    const pmSpy = vi.fn(async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }))
    const sameNpm = await runBackgroundUpdateCheck({
      currentVersion: '0.33.0',
      homeDir: npmHome,
      env: {},
      isTty: true,
      command: 'run',
      nowMs: () => t4h,
      channelInfo: { channel: 'npm' },
      fetchImpl: makeFakeNpmFetch('0.34.0'),
      runPackageManagerFn: pmSpy,
    })
    expect(sameNpm?.status).toBe('updated')
    expect(sameNpm?.stagedVersion).toBe('0.34.0')
    expect(pmSpy).not.toHaveBeenCalled()
    expect(readUpdateState(npmHome).last_checked_at).toBe(new Date(t4h).toISOString())
    expect(readUpdateState(npmHome).staged_version).toBe('0.34.0')

    // Strictly newer npm version v0.35.0 DOES invoke `npm install -g sprawl@0.35.0`
    const newerNpm = await runBackgroundUpdateCheck({
      currentVersion: '0.33.0',
      homeDir: npmHome,
      env: {},
      isTty: true,
      command: 'run',
      nowMs: () => t8h,
      channelInfo: { channel: 'npm' },
      fetchImpl: makeFakeNpmFetch('0.35.0'),
      runPackageManagerFn: pmSpy,
    })
    expect(newerNpm?.status).toBe('updated')
    expect(newerNpm?.stagedVersion).toBe('0.35.0')
    expect(pmSpy).toHaveBeenCalledTimes(1)
  })

  it('falls back to manual_required + available notice when standalone directory is unwritable', async () => {
    const dir = makeTempDir()
    const home = path.join(dir, 'home')
    const binaryPath = path.join(dir, 'sprawl')
    writeFileSync(binaryPath, '#!/bin/sh\necho old\n', 'utf8')
    if (process.platform !== 'win32') {
      chmodSync(binaryPath, 0o755)
    }

    const res = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'background',
      homeDir: home,
      platform: 'darwin',
      arch: 'arm64',
      channelInfo: { channel: 'standalone', binaryPath },
      isDirWritableFn: () => false,
      fetchImpl: makeFakeStandaloneFetch({
        latestVersion: '0.34.0',
        assetName: 'sprawl-darwin-arm64',
        payload: Buffer.from('unused'),
      }),
    })

    expect(res.status).toBe('manual_required')
    expect(res.latestVersion).toBe('0.34.0')
    expect(res.manualHint).toContain('not writable')
    const state = readUpdateState(home)
    expect(state.latest_version).toBe('0.34.0')
    expect(state.staged_version).toBeNull()
    expect(state.last_error).toContain('not writable')
  })

  it('handles Windows standalone with checkUpdate only and never mutates the binary', async () => {
    const home = makeTempDir()
    const res = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'background',
      homeDir: home,
      platform: 'win32',
      arch: 'x64',
      channelInfo: { channel: 'standalone', binaryPath: 'C:\\bin\\sprawl.exe' },
      fetchImpl: makeFakeStandaloneFetch({
        latestVersion: '0.34.0',
        assetName: 'sprawl-windows-x64.exe',
        payload: Buffer.from('unused'),
      }),
    })

    expect(res.status).toBe('manual_required')
    expect(res.latestVersion).toBe('0.34.0')
    expect(res.asset).toBe('sprawl-windows-x64.exe')
    const state = readUpdateState(home)
    expect(state.latest_version).toBe('0.34.0')
    expect(state.staged_version).toBeNull()
  })

  it('executes exact pinned command[] for verified global npm/bun/pnpm and records staged_version or fallback available', async () => {
    const home = makeTempDir()
    const executedCommands: (readonly string[])[] = []

    const npmSuccess = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'background',
      homeDir: home,
      channelInfo: { channel: 'npm' },
      fetchImpl: makeFakeNpmFetch('0.34.0'),
      runPackageManagerFn: async (cmd) => {
        executedCommands.push(cmd)
        return { exitCode: 0, stdout: 'added 1 package', stderr: '' }
      },
    })

    expect(npmSuccess.status).toBe('updated')
    expect(npmSuccess.stagedVersion).toBe('0.34.0')
    expect(executedCommands[0]).toEqual(['npm', 'install', '-g', 'sprawl@0.34.0'])
    expect(readUpdateState(home).staged_version).toBe('0.34.0')

    // Permission failure on pnpm falls back to latest_version + last_error (no staged_version)
    const home2 = makeTempDir()
    const pnpmFail = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'background',
      homeDir: home2,
      channelInfo: { channel: 'pnpm' },
      fetchImpl: makeFakeNpmFetch('0.35.0'),
      runPackageManagerFn: async (cmd) => {
        executedCommands.push(cmd)
        return { exitCode: 1, stdout: '', stderr: 'EACCES: permission denied' }
      },
    })

    expect(pnpmFail.status).toBe('manual_required')
    expect(executedCommands[1]).toEqual(['pnpm', 'add', '-g', 'sprawl@0.35.0'])
    expect(pnpmFail.manualHint).toContain('pnpm add -g sprawl@0.35.0')
    const state2 = readUpdateState(home2)
    expect(state2.latest_version).toBe('0.35.0')
    expect(state2.staged_version).toBeNull()
    expect(state2.last_error).toContain('EACCES')
  })

  it('returns locked when update.lock is already held', async () => {
    const home = makeTempDir()
    const lock = acquireUpdateLock({
      homeDir: home,
      pid: process.pid,
      isProcessAlive: () => true,
    })
    try {
      const res = await executeUpdateOperation({
        currentVersion: '0.33.0',
        mode: 'explicit',
        homeDir: home,
        channelInfo: { channel: 'npm' },
        fetchImpl: makeFakeNpmFetch('0.34.0'),
        isProcessAlive: () => true,
      })
      expect(res.status).toBe('locked')
    } finally {
      lock?.release()
    }
  })

  it('fails silently on network errors in background mode and passes channel-scoped notice to maybeScheduleAutoUpdate', async () => {
    const home = makeTempDir()
    const bgRes = await runBackgroundUpdateCheck({
      currentVersion: '0.33.0',
      homeDir: home,
      env: {},
      isTty: true,
      command: 'run',
      channelInfo: { channel: 'bun' },
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED')
      },
    })
    expect(bgRes?.status).toBe('error')
    expect(readUpdateState(home).last_error).toContain('ECONNREFUSED')

    // maybeScheduleAutoUpdate skips when TTL is not due on the same channel
    const onComplete = vi.fn()
    const scheduled = await maybeScheduleAutoUpdate({
      currentVersion: '0.33.0',
      homeDir: home,
      env: {},
      isTty: true,
      command: 'launcher',
      channelInfo: { channel: 'bun' },
      fetchImpl: makeFakeNpmFetch('0.34.0'),
      onComplete,
    })
    expect(scheduled).toBeNull()
    expect(onComplete).toHaveBeenCalledWith(null, null)

    // Cross-channel dev invocation does NOT receive staged notice from bun
    writeUpdateState(
      {
        last_checked_at: new Date().toISOString(),
        latest_version: '0.36.0',
        staged_version: '0.36.0',
        channel: 'bun',
        last_error: null,
      },
      home,
    )
    const devComplete = vi.fn()
    await maybeScheduleAutoUpdate({
      currentVersion: '0.33.0',
      homeDir: home,
      env: {},
      isTty: true,
      command: 'launcher',
      channelInfo: { channel: 'dev' },
      onComplete: devComplete,
    })
    expect(devComplete).toHaveBeenCalledWith(null, null)
  })

  it('always executes applyUpdate / pinned command[] in explicit mode even when staged_version is already set', async () => {
    const t0 = Date.parse('2027-01-02T00:00:00.000Z')

    // 1. Standalone explicit update does NOT short-circuit when staged_version matches latest
    const standaloneHome = makeTempDir()
    writeUpdateState(
      {
        last_checked_at: new Date(t0).toISOString(),
        latest_version: '0.34.0',
        staged_version: '0.34.0',
        channel: 'standalone',
        last_error: null,
      },
      standaloneHome,
    )
    const applySpy = vi.fn(async () => ({
      status: 'updated' as const,
      latestVersion: '0.34.0',
      asset: 'sprawl-darwin-arm64',
    }))
    const standaloneRes = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'explicit',
      homeDir: standaloneHome,
      platform: 'darwin',
      arch: 'arm64',
      channelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      isDirWritableFn: () => true,
      applyUpdateFn: applySpy,
    })
    expect(standaloneRes.status).toBe('updated')
    expect(standaloneRes.stagedVersion).toBe('0.34.0')
    expect(applySpy).toHaveBeenCalledTimes(1)

    // 2. Global npm explicit update still runs pinned command[] when staged_version is already set
    const npmHome = makeTempDir()
    writeUpdateState(
      {
        last_checked_at: new Date(t0).toISOString(),
        latest_version: '0.34.0',
        staged_version: '0.34.0',
        channel: 'npm',
        last_error: null,
      },
      npmHome,
    )
    const pmSpy = vi.fn(async () => ({ exitCode: 0, stdout: 'installed', stderr: '' }))
    const npmRes = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'explicit',
      homeDir: npmHome,
      channelInfo: { channel: 'npm' },
      fetchImpl: makeFakeNpmFetch('0.34.0'),
      runPackageManagerFn: pmSpy,
    })
    expect(npmRes.status).toBe('updated')
    expect(npmRes.stagedVersion).toBe('0.34.0')
    expect(pmSpy).toHaveBeenCalledTimes(1)
    expect(pmSpy).toHaveBeenCalledWith(
      ['npm', 'install', '-g', 'sprawl@0.34.0'],
      expect.any(Object),
    )
  })

  it('pre-checks canApply without downloading binary on active runs, preserves last_checked_at on deferred, and forwards skipped on unwritable standalone dirs', async () => {
    const dir = makeTempDir()
    const home = path.join(dir, 'home')
    const binaryPath = path.join(dir, 'sprawl')
    writeFileSync(binaryPath, '#!/bin/sh\necho old\n', 'utf8')
    if (process.platform !== 'win32') {
      chmodSync(binaryPath, 0o755)
    }

    // 1. Pre-check defers before downloading binary and leaves last_checked_at unchanged
    const fetchedUrls: string[] = []
    const baseFetch = makeFakeStandaloneFetch({
      latestVersion: '0.34.0',
      assetName: 'sprawl-linux-x64',
      payload: Buffer.from('new-binary'),
    })
    const trackingFetch: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      fetchedUrls.push(url)
      return baseFetch(input, init)
    }

    const oldCheckedAt = '2027-01-01T00:00:00.000Z'
    writeUpdateState(
      {
        last_checked_at: oldCheckedAt,
        latest_version: null,
        staged_version: null,
        channel: 'standalone',
        last_error: null,
      },
      home,
    )

    const deferred = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'background',
      homeDir: home,
      platform: 'linux',
      arch: 'x64',
      channelInfo: { channel: 'standalone', binaryPath },
      isDirWritableFn: () => true,
      canApplyFn: () => false,
      fetchImpl: trackingFetch,
    })

    expect(deferred.status).toBe('deferred')
    expect(deferred.latestVersion).toBe('0.34.0')
    expect(fetchedUrls.some((url) => url.includes('sprawl-linux-x64'))).toBe(false)
    expect(fetchedUrls.some((url) => url.includes('SHA256SUMS.txt'))).toBe(false)
    expect(readUpdateState(home).last_checked_at).toBe(oldCheckedAt)
    expect(readUpdateState(home).latest_version).toBe('0.34.0')

    // 2. Unwritable standalone dir forwards checkRes.status === 'skipped'
    const skippedUnwritable = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'background',
      homeDir: home,
      platform: 'linux',
      arch: 'x64',
      channelInfo: { channel: 'standalone', binaryPath },
      isDirWritableFn: () => false,
      checkUpdateFn: async () => ({ status: 'skipped', reason: 'unsupported arch' }),
    })
    expect(skippedUnwritable.status).toBe('skipped')
    expect(skippedUnwritable.reason).toBe('unsupported arch')
  })
})
