import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { acquireUpdateLock, readUpdateState, registerActiveRun, writeUpdateState } from './state'
import {
  createTuiUpdatePoller,
  executeUpdateOperation,
  isAutoUpdateDisabledByEnv,
  isUpdateCheckDue,
  maybeScheduleAutoUpdate,
  resolveRelaunchInvocation,
  runBackgroundUpdateCheck,
  runPackageManagerCommand,
  shouldAutoCheckUpdate,
  UPDATE_CHECK_INTERVAL_MS,
} from './worker'

const tempDirs: string[] = []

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

  it('verifies SHA-256 and atomically swaps POSIX standalone binary via real cli-ota.applyUpdate', async () => {
    const dir = makeTempDir()
    const home = path.join(dir, 'home')
    const binaryPath = path.join(dir, 'sprawl')
    writeFileSync(binaryPath, '#!/bin/sh\necho old-0.33.0\n', 'utf8')
    chmodSync(binaryPath, 0o755)

    const newBytes = Buffer.from('#!/bin/sh\necho new-0.34.0\n', 'utf8')
    const platform = process.platform === 'win32' ? 'linux' : process.platform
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
  })

  it('defers POSIX standalone swap when an active sprawl run is live', async () => {
    const dir = makeTempDir()
    const home = path.join(dir, 'home')
    const binaryPath = path.join(dir, 'sprawl')
    writeFileSync(binaryPath, '#!/bin/sh\necho old-0.33.0\n', 'utf8')
    chmodSync(binaryPath, 0o755)

    const cleanupRun = registerActiveRun('run-active-1', { homeDir: home, pid: process.pid })
    try {
      const platform = process.platform === 'win32' ? 'linux' : process.platform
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

  it('never deletes leftover .ota.tmp on EEXIST and records manual inspection guidance', async () => {
    const dir = makeTempDir()
    const home = path.join(dir, 'home')
    const binaryPath = path.join(dir, 'sprawl')
    const stagePath = `${binaryPath}.ota.tmp`
    writeFileSync(binaryPath, '#!/bin/sh\necho old\n', 'utf8')
    chmodSync(binaryPath, 0o755)
    writeFileSync(stagePath, 'leftover-staging-bytes', 'utf8')

    const platform = process.platform === 'win32' ? 'linux' : process.platform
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
  })

  it('falls back to manual_required + available notice when standalone directory is unwritable', async () => {
    const dir = makeTempDir()
    const home = path.join(dir, 'home')
    const binaryPath = path.join(dir, 'sprawl')
    writeFileSync(binaryPath, '#!/bin/sh\necho old\n', 'utf8')
    chmodSync(binaryPath, 0o755)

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

  it('fails silently on network errors in background mode and polls live state in TUI poller', async () => {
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

    // maybeScheduleAutoUpdate skips when TTL is not due
    const scheduled = await maybeScheduleAutoUpdate({
      currentVersion: '0.33.0',
      homeDir: home,
      env: {},
      isTty: true,
      command: 'launcher',
      channelInfo: { channel: 'bun' },
      fetchImpl: makeFakeNpmFetch('0.34.0'),
    })
    expect(scheduled).toBeNull()

    // TUI poller refreshes disk state and clears timers on stop()
    const onNoticeChange = vi.fn()
    const poller = createTuiUpdatePoller({
      currentVersion: '0.33.0',
      homeDir: home,
      env: { SPRAWL_NO_AUTO_UPDATE: '1' },
      isTty: true,
      pollIntervalMs: 60_000,
      onNoticeChange,
    })
    expect(poller.getNotice()).toBeNull()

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
    const refreshed = poller.refreshFromDisk()
    expect(refreshed?.kind).toBe('staged')
    expect(refreshed?.version).toBe('0.36.0')
    expect(onNoticeChange).toHaveBeenCalledTimes(1)
    poller.stop()
  })

  it('resolves relaunch invocations for standalone, npm/bun, and pnpm installs', () => {
    expect(
      resolveRelaunchInvocation(['resume', 'run-1'], {
        channelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      }),
    ).toEqual({
      command: '/usr/local/bin/sprawl',
      args: ['resume', 'run-1'],
    })

    expect(
      resolveRelaunchInvocation([], {
        channelInfo: { channel: 'npm' },
        execPath: '/usr/local/bin/node',
        argv1: '/usr/local/bin/sprawl',
      }),
    ).toEqual({
      command: '/usr/local/bin/node',
      args: ['/usr/local/bin/sprawl'],
    })

    expect(
      resolveRelaunchInvocation(['resume', 'run-2'], {
        channelInfo: { channel: 'pnpm' },
        execPath: '/usr/local/bin/node',
        argv1:
          '/Users/dev/Library/pnpm/global/5/.pnpm/sprawl@0.33.0/node_modules/sprawl/dist/cli.js',
      }),
    ).toEqual({
      command: 'sprawl',
      args: ['resume', 'run-2'],
    })
  })

  it('runs a real local command cleanly via runPackageManagerCommand and handles errors', async () => {
    const ok = await runPackageManagerCommand(
      [process.execPath, '-e', 'process.stdout.write("upgraded")'],
      { timeoutMs: 5_000 },
    )
    expect(ok.exitCode).toBe(0)
    expect(ok.stdout).toBe('upgraded')

    const empty = await runPackageManagerCommand([], { timeoutMs: 5_000 })
    expect(empty.exitCode).toBe(1)
  })
})
