import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SPRAWL_OTA_PUBLIC_KEY } from './public-key'
import { resolveExplicitUpdateLockPath, resolveOtaInstallDir, resolveOtaStatePath } from './state'
import { executeUpdateOperation } from './worker'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sprawl-updater-worker-test-'))
  tempDirs.push(dir)
  return dir
}

function createGithubReleaseFetch(params: {
  readonly repo?: string
  readonly latestVersion: string
  readonly assetName: string
  readonly payload: Buffer
  readonly shaOverride?: string
  readonly signatureBytes?: Buffer
}): typeof fetch {
  const repo = params.repo ?? 'victor36max/sprawl'
  const sha = params.shaOverride ?? createHash('sha256').update(params.payload).digest('hex')
  const manifest = `${sha}  ${params.assetName}\n`

  return async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === `https://github.com/${repo}/releases/latest`) {
      return new Response(null, {
        status: 302,
        headers: { location: `https://github.com/${repo}/releases/tag/v${params.latestVersion}` },
      })
    }
    if (
      url === `https://github.com/${repo}/releases/download/v${params.latestVersion}/SHA256SUMS.txt`
    ) {
      return new Response(manifest, { status: 200 })
    }
    if (
      url ===
      `https://github.com/${repo}/releases/download/v${params.latestVersion}/SHA256SUMS.txt.sig`
    ) {
      if (params.signatureBytes !== undefined) {
        return new Response(new Uint8Array(params.signatureBytes), { status: 200 })
      }
      return new Response('missing sig', { status: 404 })
    }
    if (
      url ===
      `https://github.com/${repo}/releases/download/v${params.latestVersion}/${params.assetName}`
    ) {
      return new Response(new Uint8Array(params.payload), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }
}

function createNpmRegistryFetch(latestVersion: string): typeof fetch {
  return async (): Promise<Response> =>
    new Response(JSON.stringify({ name: 'sprawl', version: latestVersion }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
}

function signManifestV1(
  repo: string,
  version: string,
  manifestText: string,
  privateKeyPem: string,
): Buffer {
  const prefix = Buffer.from(`cli-ota/v1\n${repo}\nv${version}\n`)
  return sign(null, Buffer.concat([prefix, Buffer.from(manifestText, 'utf8')]), privateKeyPem)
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
  it('verifies SHA-256, runs verifyArgs --version smoke check, and verifies Ed25519 signature via real cli-ota@0.2.0 applyUpdate', async () => {
    if (process.platform === 'win32') {
      return
    }
    const dir = makeTempDir()
    const home = path.join(dir, 'home')
    const binPath = path.join(dir, 'sprawl')
    writeFileSync(binPath, '#!/bin/sh\necho "sprawl 0.33.0"\n', 'utf8')
    chmodSync(binPath, 0o755)

    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' })
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' })

    const assetName = `sprawl-${process.platform}-${process.arch}`
    const newPayload = Buffer.from('#!/bin/sh\necho "sprawl 0.34.0"\n', 'utf8')
    const sha = createHash('sha256').update(newPayload).digest('hex')
    const manifest = `${sha}  ${assetName}\n`
    const validSig = signManifestV1('victor36max/sprawl', '0.34.0', manifest, privateKeyPem)

    // 0. Omitting options.publicKey enforces pinned SPRAWL_OTA_PUBLIC_KEY and rejects unsigned releases
    const unsignedRes = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'explicit',
      homeDir: home,
      channelInfo: { channel: 'standalone', binaryPath: binPath },
      fetchImpl: createGithubReleaseFetch({
        latestVersion: '0.34.0',
        assetName,
        payload: newPayload,
      }),
    })
    expect(unsignedRes.status).toBe('error')
    expect(unsignedRes.reason).toContain('HTTP 404')
    expect(readFileSync(binPath, 'utf8')).toContain('0.33.0')

    // 1. Tampered signature must fail and preserve original binary
    const tamperedSig = Buffer.from(validSig)
    tamperedSig[0] = (tamperedSig[0] ?? 0) ^ 0xff
    const badSigRes = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'explicit',
      homeDir: home,
      channelInfo: { channel: 'standalone', binaryPath: binPath },
      publicKey: publicKeyPem,
      fetchImpl: createGithubReleaseFetch({
        latestVersion: '0.34.0',
        assetName,
        payload: newPayload,
        signatureBytes: tamperedSig,
      }),
    })
    expect(badSigRes.status).toBe('error')
    expect(badSigRes.reason).toContain('Invalid release signature')
    expect(readFileSync(binPath, 'utf8')).toContain('0.33.0')

    // 2. Failing --version smoke test must abort swap and preserve original binary
    const crashingPayload = Buffer.from('#!/bin/sh\nexit 2\n', 'utf8')
    const crashingSha = createHash('sha256').update(crashingPayload).digest('hex')
    const crashingManifest = `${crashingSha}  ${assetName}\n`
    const crashingSig = signManifestV1(
      'victor36max/sprawl',
      '0.34.0',
      crashingManifest,
      privateKeyPem,
    )
    const crashRes = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'explicit',
      homeDir: home,
      channelInfo: { channel: 'standalone', binaryPath: binPath },
      publicKey: publicKeyPem,
      fetchImpl: createGithubReleaseFetch({
        latestVersion: '0.34.0',
        assetName,
        payload: crashingPayload,
        signatureBytes: crashingSig,
      }),
    })
    expect(crashRes.status).toBe('error')
    expect(crashRes.reason).toContain('Staged smoke check failed')
    expect(readFileSync(binPath, 'utf8')).toContain('0.33.0')

    // 3. Valid signature + passing --version smoke check swaps binary atomically WITHOUT writing cli-ota result.json
    const okRes = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'explicit',
      homeDir: home,
      channelInfo: { channel: 'standalone', binaryPath: binPath },
      publicKey: publicKeyPem,
      fetchImpl: createGithubReleaseFetch({
        latestVersion: '0.34.0',
        assetName,
        payload: newPayload,
        signatureBytes: validSig,
      }),
    })
    expect(okRes.status).toBe('updated')
    expect(okRes.latestVersion).toBe('0.34.0')
    expect(okRes.stagedVersion).toBe('0.34.0')
    expect(readFileSync(binPath, 'utf8')).toBe(newPayload.toString('utf8'))

    const statePath = resolveOtaStatePath(
      { channel: 'standalone', binaryPath: binPath },
      { homeDir: home },
    )!
    expect(existsSync(statePath)).toBe(false)
  })

  it('holds an exclusive lock across explicit sprawl update so concurrent standalone and package-manager runs return locked', async () => {
    // 1. Concurrent global npm updates: second returns locked, first finishes, lock released cleanly
    const npmHome = makeTempDir()
    const sentinelStatePath = resolveOtaStatePath({ channel: 'npm' }, { homeDir: npmHome })!
    mkdirSync(path.dirname(sentinelStatePath), { recursive: true, mode: 0o700 })
    const existingResultJson = JSON.stringify({
      checkedAt: 1_700_000_000_000,
      status: 'current',
      latestVersion: '0.33.0',
    })
    writeFileSync(sentinelStatePath, existingResultJson, 'utf8')

    let releaseFirstPm!: () => void
    let firstPmStarted!: () => void
    const firstPmStartedPromise = new Promise<void>((resolve) => {
      firstPmStarted = resolve
    })
    let pmCalls = 0

    const firstUpdatePromise = executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'explicit',
      homeDir: npmHome,
      channelInfo: { channel: 'npm' },
      fetchImpl: createNpmRegistryFetch('0.35.0'),
      runPackageManagerFn: async () => {
        pmCalls += 1
        firstPmStarted()
        await new Promise<void>((resolve) => {
          releaseFirstPm = resolve
        })
        return { exitCode: 0, stdout: 'installed', stderr: '' }
      },
    })

    await firstPmStartedPromise

    const concurrentSecond = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'explicit',
      homeDir: npmHome,
      channelInfo: { channel: 'npm' },
      fetchImpl: createNpmRegistryFetch('0.35.0'),
      runPackageManagerFn: async () => {
        pmCalls += 1
        return { exitCode: 0, stdout: 'should-not-run', stderr: '' }
      },
    })
    expect(concurrentSecond.status).toBe('locked')
    expect(pmCalls).toBe(1)

    releaseFirstPm()
    const firstResult = await firstUpdatePromise
    expect(firstResult.status).toBe('updated')

    // Lock is released after completion and cli-ota's private result.json was NEVER overwritten
    const npmLockPath = resolveExplicitUpdateLockPath({ channel: 'npm' }, { homeDir: npmHome })!
    expect(existsSync(npmLockPath)).toBe(false)
    expect(readFileSync(sentinelStatePath, 'utf8')).toBe(existingResultJson)

    // Subsequent explicit update acquires the released lock cleanly
    const thirdResult = await executeUpdateOperation({
      currentVersion: '0.35.0',
      mode: 'explicit',
      homeDir: npmHome,
      channelInfo: { channel: 'npm' },
      fetchImpl: createNpmRegistryFetch('0.35.0'),
    })
    expect(thirdResult.status).toBe('current')

    // 2. Concurrent standalone applyUpdate holds exclusive lock through the swap and recovers stale dead-PID locks
    if (process.platform !== 'win32') {
      const standaloneDir = makeTempDir()
      const standaloneHome = path.join(standaloneDir, 'home')
      const binPath = path.join(standaloneDir, 'sprawl')
      writeFileSync(binPath, '#!/bin/sh\necho "sprawl 0.33.0"\n', 'utf8')
      chmodSync(binPath, 0o755)
      const channelInfo = { channel: 'standalone' as const, binaryPath: binPath }

      // Plant a stale lock from a dead PID and verify recovery
      const lockPath = resolveExplicitUpdateLockPath(channelInfo, { homeDir: standaloneHome })!
      mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 })
      writeFileSync(
        lockPath,
        JSON.stringify({
          pid: 999999,
          ownerId: '999999-dead',
          createdAt: new Date().toISOString(),
        }),
        'utf8',
      )

      let releaseApply!: () => void
      let applyStarted!: () => void
      const applyStartedPromise = new Promise<void>((resolve) => {
        applyStarted = resolve
      })

      const capturedPublicKeys: Array<string | undefined> = []
      const applyOnePromise = executeUpdateOperation({
        currentVersion: '0.33.0',
        mode: 'explicit',
        homeDir: standaloneHome,
        channelInfo,
        isProcessAlive: (pid) => pid === process.pid,
        applyUpdateFn: async (opts) => {
          capturedPublicKeys.push(opts.publicKey)
          applyStarted()
          await new Promise<void>((resolve) => {
            releaseApply = resolve
          })
          return { status: 'updated', latestVersion: '0.34.0' }
        },
      })

      await applyStartedPromise
      const applyTwo = await executeUpdateOperation({
        currentVersion: '0.33.0',
        mode: 'explicit',
        homeDir: standaloneHome,
        channelInfo,
        isProcessAlive: (pid) => pid === process.pid,
        applyUpdateFn: async () => ({ status: 'updated', latestVersion: '0.34.0' }),
      })
      expect(applyTwo.status).toBe('locked')

      releaseApply()
      expect((await applyOnePromise).status).toBe('updated')
      expect(capturedPublicKeys).toEqual([SPRAWL_OTA_PUBLIC_KEY])
      expect(existsSync(lockPath)).toBe(false)
    }
  })

  it('defers when another live cli-ota session exists and returns locked when a cli-ota worker is active', async () => {
    if (process.platform === 'win32') {
      return
    }
    const dir = makeTempDir()
    const home = path.join(dir, 'home')
    const binPath = path.join(dir, 'sprawl')
    writeFileSync(binPath, '#!/bin/sh\necho "sprawl 0.33.0"\n', 'utf8')
    chmodSync(binPath, 0o755)

    const channelInfo = { channel: 'standalone' as const, binaryPath: binPath }
    const installDir = resolveOtaInstallDir(channelInfo, { homeDir: home })!
    mkdirSync(installDir, { recursive: true, mode: 0o700 })

    // 1. Live other cli-ota session defers WITHOUT downloading binary
    const otherSessionPath = path.join(installDir, 'session-99999-test-uuid')
    writeFileSync(otherSessionPath, '', 'utf8')
    let downloadCalls = 0
    const deferred = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'explicit',
      homeDir: home,
      channelInfo,
      currentPid: 11111,
      isProcessAlive: (pid) => pid === 99999,
      fetchImpl: async (input: string | URL | Request): Promise<Response> => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.includes('/releases/download/')) {
          downloadCalls += 1
        }
        return new Response(null, {
          status: 302,
          headers: { location: 'https://github.com/victor36max/sprawl/releases/tag/v0.34.0' },
        })
      },
    })
    expect(deferred.status).toBe('deferred')
    expect(deferred.latestVersion).toBe('0.34.0')
    expect(downloadCalls).toBe(0)
    expect(readFileSync(binPath, 'utf8')).toContain('0.33.0')
    rmSync(otherSessionPath)

    // 2. Active detached cli-ota worker returns locked immediately
    const workerDir = path.join(installDir, 'worker')
    mkdirSync(workerDir, { recursive: true, mode: 0o700 })
    const workerMarker = path.join(workerDir, 'active-88888--launch-1-uuid')
    writeFileSync(workerMarker, '', 'utf8')
    const locked = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'explicit',
      homeDir: home,
      channelInfo,
      isProcessAlive: (pid) => pid === 88888,
    })
    expect(locked.status).toBe('locked')

    // 3. Passing a custom options.statePath derives installDir from path.dirname(options.statePath)
    const customCacheDir = path.join(dir, 'custom-ota-cache')
    const customInstallDir = path.join(customCacheDir, 'custom-install-namespace')
    const customStatePath = path.join(customInstallDir, 'result.json')
    mkdirSync(customInstallDir, { recursive: true, mode: 0o700 })
    const customSessionPath = path.join(customInstallDir, 'session-55555-custom-uuid')
    writeFileSync(customSessionPath, '', 'utf8')

    const customDeferred = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'explicit',
      statePath: customStatePath,
      channelInfo,
      currentPid: 11111,
      isProcessAlive: (pid) => pid === 55555,
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://github.com/victor36max/sprawl/releases/tag/v0.34.0' },
        }),
    })
    expect(customDeferred.status).toBe('deferred')
    expect(customDeferred.latestVersion).toBe('0.34.0')
    rmSync(customSessionPath)

    const customWorkerDir = path.join(customInstallDir, 'worker')
    mkdirSync(customWorkerDir, { recursive: true, mode: 0o700 })
    writeFileSync(path.join(customWorkerDir, 'active-66666--launch-1-uuid'), '', 'utf8')
    const customLocked = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'explicit',
      statePath: customStatePath,
      channelInfo,
      isProcessAlive: (pid) => pid === 66666,
    })
    expect(customLocked.status).toBe('locked')
  })

  it('surfaces clear manual guidance on leftover .ota.tmp conflict, non-writable dir, and Windows standalone', async () => {
    if (process.platform !== 'win32') {
      const dir = makeTempDir()
      const home = path.join(dir, 'home')
      const binPath = path.join(dir, 'sprawl')
      const stagePath = `${binPath}.ota.tmp`
      writeFileSync(binPath, '#!/bin/sh\necho "sprawl 0.33.0"\n', 'utf8')
      chmodSync(binPath, 0o755)
      writeFileSync(stagePath, 'stale', 'utf8')

      const assetName = `sprawl-${process.platform}-${process.arch}`
      const conflictRes = await executeUpdateOperation({
        currentVersion: '0.33.0',
        mode: 'explicit',
        homeDir: home,
        channelInfo: { channel: 'standalone', binaryPath: binPath },
        fetchImpl: createGithubReleaseFetch({
          latestVersion: '0.34.0',
          assetName,
          payload: Buffer.from('#!/bin/sh\necho "sprawl 0.34.0"\n', 'utf8'),
        }),
      })
      expect(conflictRes.status).toBe('manual_required')
      expect(conflictRes.otaTmpPath).toBe(stagePath)
      expect(conflictRes.manualHint).toContain(stagePath)
      expect(existsSync(stagePath)).toBe(true)

      const nonWritableRes = await executeUpdateOperation({
        currentVersion: '0.33.0',
        mode: 'explicit',
        homeDir: home,
        channelInfo: { channel: 'standalone', binaryPath: binPath },
        isDirWritableFn: () => false,
        fetchImpl: createGithubReleaseFetch({
          latestVersion: '0.34.0',
          assetName,
          payload: Buffer.from('#!/bin/sh\necho "sprawl 0.34.0"\n', 'utf8'),
        }),
      })
      expect(nonWritableRes.status).toBe('manual_required')
      expect(nonWritableRes.reason).toContain('not writable')
    }

    const winHome = makeTempDir()
    const winRes = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'explicit',
      homeDir: winHome,
      platform: 'win32',
      arch: 'x64',
      channelInfo: { channel: 'standalone', binaryPath: 'C:\\tools\\sprawl.exe' },
      fetchImpl: createGithubReleaseFetch({
        latestVersion: '0.34.0',
        assetName: 'sprawl-windows-x64.exe',
        payload: Buffer.from('win-exe', 'utf8'),
      }),
    })
    expect(winRes.status).toBe('manual_required')
    expect(winRes.asset).toBe('sprawl-windows-x64.exe')
    expect(winRes.manualHint).toContain('sprawl-windows-x64.exe')
  })

  it('upgrades verified global npm/bun/pnpm installs via pinned commands and respects non-updatable channels', async () => {
    for (const [channel, expectedCmd] of [
      ['npm', ['npm', 'install', '-g', 'sprawl@0.35.0']],
      ['bun', ['bun', 'add', '-g', 'sprawl@0.35.0']],
      ['pnpm', ['pnpm', 'add', '-g', 'sprawl@0.35.0']],
    ] as const) {
      const home = makeTempDir()
      const ranCommands: Array<readonly string[]> = []
      const res = await executeUpdateOperation({
        currentVersion: '0.33.0',
        mode: 'explicit',
        homeDir: home,
        channelInfo: { channel },
        fetchImpl: createNpmRegistryFetch('0.35.0'),
        runPackageManagerFn: async (cmd) => {
          ranCommands.push(cmd)
          return { exitCode: 0, stdout: 'installed', stderr: '' }
        },
      })
      expect(res.status).toBe('updated')
      expect(res.latestVersion).toBe('0.35.0')
      expect(ranCommands).toEqual([expectedCmd])
      const statePath = resolveOtaStatePath({ channel }, { homeDir: home })!
      expect(existsSync(statePath)).toBe(false)
    }

    // Failed PM command falls back cleanly to manual_required with exact command hint
    const failHome = makeTempDir()
    const failedRes = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'explicit',
      homeDir: failHome,
      channelInfo: { channel: 'npm' },
      fetchImpl: createNpmRegistryFetch('0.35.0'),
      runPackageManagerFn: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'EACCES permission denied',
      }),
    })
    expect(failedRes.status).toBe('manual_required')
    expect(failedRes.reason).toContain('EACCES')
    expect(failedRes.manualHint).toContain('npm install -g sprawl@0.35.0')

    // Active other session defers global PM upgrade too
    const deferHome = makeTempDir()
    const npmInstallDir = resolveOtaInstallDir({ channel: 'npm' }, { homeDir: deferHome })!
    mkdirSync(npmInstallDir, { recursive: true, mode: 0o700 })
    writeFileSync(path.join(npmInstallDir, 'session-77777-active'), '', 'utf8')
    let pmCalled = false
    const deferredPm = await executeUpdateOperation({
      currentVersion: '0.33.0',
      mode: 'explicit',
      homeDir: deferHome,
      channelInfo: { channel: 'npm' },
      currentPid: 11111,
      isProcessAlive: (pid) => pid === 77777,
      fetchImpl: createNpmRegistryFetch('0.35.0'),
      runPackageManagerFn: async () => {
        pmCalled = true
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    })
    expect(deferredPm.status).toBe('deferred')
    expect(pmCalled).toBe(false)

    // Non-updatable channels never mutate
    expect(
      (
        await executeUpdateOperation({
          currentVersion: '0.33.0',
          mode: 'explicit',
          channelInfo: { channel: 'dev' },
        })
      ).status,
    ).toBe('skipped')
    expect(
      (
        await executeUpdateOperation({
          currentVersion: '0.33.0',
          mode: 'explicit',
          channelInfo: { channel: 'unknown', reason: 'Homebrew' },
        })
      ).status,
    ).toBe('manual_required')
  })
})
