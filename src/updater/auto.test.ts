import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { autoUpdate, type AutoUpdateOptions } from 'cli-ota'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildAutoUpdateOptions,
  CLI_OTA_BUSY_CODE,
  CLI_OTA_BUSY_MESSAGE,
  isAutoUpdateDisabledByEnv,
  runEntryAutoUpdate,
  shouldAutoCheckUpdate,
  shouldEnableAutoUpdateForArgv,
  STANDALONE_VERIFY_ARGS,
  UPDATE_CHECK_INTERVAL_MS,
} from './auto'
import { resolveOtaCacheDir, resolveOtaInstallDir, resolveOtaStatePath } from './state'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sprawl-auto-test-'))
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

describe('updater/auto', () => {
  it('evaluates env opt-outs (SPRAWL_NO_AUTO_UPDATE, CLI_OTA_DISABLE, CI) and argv eligibility accurately', () => {
    expect(isAutoUpdateDisabledByEnv({})).toBe(false)
    expect(isAutoUpdateDisabledByEnv({ SPRAWL_NO_AUTO_UPDATE: '1' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ SPRAWL_NO_AUTO_UPDATE: 'true' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ CLI_OTA_DISABLE: '1' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ CLI_OTA_DISABLE: 'yes' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ CI: 'true' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ CI: '0', CLI_OTA_DISABLE: 'false' })).toBe(false)

    // Eligible interactive foreground launches
    for (const argv of [
      [],
      ['--theme', 'dark'],
      ['--theme=light'],
      ['run', 'Investigate bug'],
      ['run', 'Investigate --headless bug'],
      ['resume', 'run-123'],
      ['follow-up', 'run-123', 'Continue'],
      ['run', 'Prompt', '--headless', '--no-headless'],
    ]) {
      expect(
        shouldEnableAutoUpdateForArgv('cli', argv, {
          env: {},
          isTty: true,
          channel: 'standalone',
          platform: 'darwin',
        }),
      ).toBe(true)
    }

    // Quiet / helper / machine invocations must pass enabled: false
    for (const argv of [
      ['ctl', 'post-message'],
      ['status'],
      ['status', '--json'],
      ['inspect', 'run-1'],
      ['update'],
      ['update', '--check'],
      ['doctor'],
      ['--version'],
      ['-v'],
      ['--help'],
      ['-h'],
      ['run', 'Prompt', '--headless'],
      ['run', 'Prompt', '--headless=true'],
      ['run', 'Prompt', '--json'],
      ['run', 'Prompt', '--format', 'json'],
      ['run', 'Prompt', '--format=text'],
      ['unknown-subcommand'],
    ]) {
      expect(
        shouldEnableAutoUpdateForArgv('cli', argv, {
          env: {},
          isTty: true,
          channel: 'npm',
          platform: 'linux',
        }),
      ).toBe(false)
    }

    // sprawl-ctl entry always passes enabled: false
    expect(
      shouldEnableAutoUpdateForArgv('ctl', [], {
        env: {},
        isTty: true,
        channel: 'npm',
        platform: 'linux',
      }),
    ).toBe(false)

    // Non-TTY, env opt-out, non-updatable channels, and Windows standalone all disable scheduling
    expect(
      shouldEnableAutoUpdateForArgv('cli', ['run', 'Prompt'], {
        env: {},
        isTty: false,
        channel: 'standalone',
        platform: 'linux',
      }),
    ).toBe(false)
    expect(
      shouldEnableAutoUpdateForArgv('cli', ['run', 'Prompt'], {
        env: { CI: '1' },
        isTty: true,
        channel: 'standalone',
        platform: 'linux',
      }),
    ).toBe(false)
    expect(
      shouldAutoCheckUpdate({
        env: {},
        isTty: true,
        channel: 'standalone',
        platform: 'win32',
      }),
    ).toBe(false)
    for (const channel of ['dev', 'ephemeral', 'unknown'] as const) {
      expect(
        shouldEnableAutoUpdateForArgv('cli', [], {
          env: {},
          isTty: true,
          channel,
          platform: 'darwin',
        }),
      ).toBe(false)
    }
  })

  it('builds exact AutoUpdateOptions with verifyArgs for standalone, allowPackageManager ONLY for npm/bun/pnpm, shared cacheDir, and optional publicKey', () => {
    const homeDir = '/tmp/sprawl-home'
    const expectedCacheDir = resolveOtaCacheDir(homeDir)

    const standaloneOpts = buildAutoUpdateOptions({
      entry: 'cli',
      argv: ['run', 'Solve problem'],
      currentVersion: '0.34.3',
      homeDir,
      env: {},
      isTty: true,
      platform: 'linux',
      arch: 'x64',
      channelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      publicKey: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAtest\n-----END PUBLIC KEY-----',
    })
    expect(standaloneOpts).toEqual({
      repo: 'victor36max/sprawl',
      packageName: 'sprawl',
      binaryName: 'sprawl',
      currentVersion: '0.34.3',
      channel: 'standalone',
      binaryPath: '/usr/local/bin/sprawl',
      verifyArgs: [...STANDALONE_VERIFY_ARGS],
      publicKey: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAtest\n-----END PUBLIC KEY-----\n',
      platform: 'linux',
      arch: 'x64',
      cacheDir: expectedCacheDir,
      intervalMs: UPDATE_CHECK_INTERVAL_MS,
      enabled: true,
    })
    expect(standaloneOpts.allowPackageManager).toBeUndefined()

    // Global npm/bun/pnpm opt into allowPackageManager, even on ctl (enabled: false)
    for (const pm of ['npm', 'bun', 'pnpm'] as const) {
      const pmOpts = buildAutoUpdateOptions({
        entry: 'ctl',
        argv: ['post-message'],
        currentVersion: '0.34.3',
        homeDir,
        env: {},
        isTty: false,
        platform: 'darwin',
        arch: 'arm64',
        channelInfo: { channel: pm },
      })
      expect(pmOpts.channel).toBe(pm)
      expect(pmOpts.allowPackageManager).toBe(true)
      expect(pmOpts.verifyArgs).toBeUndefined()
      expect(pmOpts.publicKey).toBeUndefined()
      expect(pmOpts.enabled).toBe(false)
      expect(pmOpts.cacheDir).toBe(expectedCacheDir)
    }

    // unknown / dev / ephemeral never set allowPackageManager or verifyArgs
    for (const nonUpdatable of ['unknown', 'dev', 'ephemeral'] as const) {
      const opts = buildAutoUpdateOptions({
        entry: 'cli',
        argv: [],
        currentVersion: '0.34.3',
        homeDir,
        env: {},
        isTty: true,
        platform: 'darwin',
        arch: 'arm64',
        channelInfo: { channel: nonUpdatable },
      })
      expect(opts.allowPackageManager).toBeUndefined()
      expect(opts.verifyArgs).toBeUndefined()
      expect(opts.enabled).toBe(false)
    }
  })

  it('registers sessions in cli-ota cacheDir and surfaces CLI_OTA_BUSY cleanly without dispatching', async () => {
    if (process.platform === 'win32') {
      return
    }
    const dir = makeTempDir()
    const homeDir = path.join(dir, 'home')
    const binPath = path.join(dir, 'sprawl')
    writeFileSync(binPath, '#!/bin/sh\necho "sprawl 0.34.3"\n', 'utf8')
    chmodSync(binPath, 0o755)

    // 1. Real cli-ota autoUpdate with enabled: false registers a session in ~/.sprawl/ota-cache/<id>
    const ready = await runEntryAutoUpdate({
      entry: 'ctl',
      argv: ['--version'],
      currentVersion: '0.34.3',
      homeDir,
      env: {},
      isTty: false,
      channelInfo: { channel: 'standalone', binaryPath: binPath },
      autoUpdateFn: autoUpdate,
    })

    expect(ready.kind).toBe('ready')
    if (ready.kind !== 'ready') {
      throw new Error('Expected ready outcome')
    }
    expect(ready.result.status).toBe('skipped')
    expect(ready.result.reason).toBe('disabled')

    const expectedInstallDir = resolveOtaInstallDir(
      { channel: 'standalone', binaryPath: binPath },
      { homeDir },
    )
    const expectedStatePath = resolveOtaStatePath(
      { channel: 'standalone', binaryPath: binPath },
      { homeDir },
    )
    expect(ready.statePath).toBe(expectedStatePath)
    expect(expectedInstallDir).not.toBeNull()
    const files = readdirSync(expectedInstallDir!)
    expect(files.some((entry) => entry.startsWith(`session-${String(process.pid)}-`))).toBe(true)

    // 2. Simulate an active commit phase worker marker in the same cli-ota installDir -> real CLI_OTA_BUSY!
    const workerDir = path.join(expectedInstallDir!, 'worker')
    mkdirSync(workerDir, { recursive: true, mode: 0o700 })
    writeFileSync(
      path.join(
        workerDir,
        `commit-${String(process.pid)}--launch-1-00000000-0000-0000-0000-000000000000`,
      ),
      '',
      'utf8',
    )

    const busy = await runEntryAutoUpdate({
      entry: 'cli',
      argv: ['status'],
      currentVersion: '0.34.3',
      homeDir,
      env: {},
      isTty: false,
      channelInfo: { channel: 'standalone', binaryPath: binPath },
      autoUpdateFn: autoUpdate,
    })
    expect(busy).toEqual({
      kind: 'busy',
      message: CLI_OTA_BUSY_MESSAGE,
      channelInfo: { channel: 'standalone', binaryPath: binPath },
    })

    // 3. Injected CLI_OTA_BUSY error and non-busy error resilience
    const capturedOptions: AutoUpdateOptions[] = []
    const busyInjected = await runEntryAutoUpdate({
      entry: 'cli',
      argv: ['run', 'Test'],
      currentVersion: '0.34.3',
      homeDir,
      env: {},
      isTty: true,
      channelInfo: { channel: 'npm' },
      autoUpdateFn: async (opts) => {
        capturedOptions.push(opts)
        const err = new Error('Installation is being updated') as Error & { code?: string }
        err.code = CLI_OTA_BUSY_CODE
        throw err
      },
    })
    expect(busyInjected.kind).toBe('busy')
    expect(capturedOptions[0]?.enabled).toBe(true)
    expect(capturedOptions[0]?.allowPackageManager).toBe(true)

    const fallback = await runEntryAutoUpdate({
      entry: 'cli',
      argv: ['status'],
      currentVersion: '0.34.3',
      homeDir,
      env: {},
      isTty: false,
      channelInfo: { channel: 'npm' },
      autoUpdateFn: async () => {
        throw new Error('unexpected error')
      },
    })
    expect(fallback.kind).toBe('ready')
    if (fallback.kind === 'ready') {
      expect(fallback.result).toEqual({ status: 'skipped', reason: 'unavailable' })
    }
  })
})
