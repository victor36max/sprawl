import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTuiUpdatePoller } from './poller'
import { resolveOtaInstallDir, resolveOtaStatePath } from './state'

function writeResultFixture(
  statePath: string,
  payload: {
    readonly checkedAt: number
    readonly status: string
    readonly latestVersion?: string | null
    readonly reason?: string | null
  },
): void {
  mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 })
  writeFileSync(statePath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
}

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sprawl-poller-test-'))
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

describe('updater/poller', () => {
  it('reads cli-ota statePath for matching install namespace and isolates other channels', async () => {
    const home = makeTempDir()
    const standaloneChannel = {
      channel: 'standalone' as const,
      binaryPath: '/usr/local/bin/sprawl',
    }
    const standaloneStatePath = resolveOtaStatePath(standaloneChannel, { homeDir: home })!
    writeResultFixture(standaloneStatePath, {
      checkedAt: Date.now(),
      status: 'updated',
      latestVersion: '0.36.0',
    })

    // dev, ephemeral, unknown, and npm have different (or null) cli-ota statePaths
    for (const channel of ['dev', 'ephemeral', 'unknown', 'npm'] as const) {
      const gatedPoller = createTuiUpdatePoller({
        currentVersion: '0.33.0',
        homeDir: home,
        env: { SPRAWL_NO_AUTO_UPDATE: '1' },
        isTty: true,
        channelInfo: { channel },
        pollIntervalMs: 0,
      })
      expect(gatedPoller.getNotice()).toBeNull()
      expect(gatedPoller.refreshFromDisk()).toBeNull()
      await gatedPoller.stop()
    }

    // Matching standalone channel immediately sees staged update and reconciles away once updated
    const matchingPoller = createTuiUpdatePoller({
      currentVersion: '0.33.0',
      homeDir: home,
      env: { SPRAWL_NO_AUTO_UPDATE: '1' },
      isTty: true,
      channelInfo: standaloneChannel,
      pollIntervalMs: 0,
    })
    expect(matchingPoller.getNotice()).toEqual({
      kind: 'staged',
      version: '0.36.0',
      channel: 'standalone',
    })
    await matchingPoller.stop()

    const alreadyUpdatedPoller = createTuiUpdatePoller({
      currentVersion: '0.36.0',
      homeDir: home,
      env: { SPRAWL_NO_AUTO_UPDATE: '1' },
      isTty: true,
      channelInfo: standaloneChannel,
      pollIntervalMs: 0,
    })
    expect(alreadyUpdatedPoller.getNotice()).toBeNull()
    await alreadyUpdatedPoller.stop()

    // Deduplicates onNoticeChange when disk updates
    const home2 = makeTempDir()
    const onNoticeChange = vi.fn()
    const poller = createTuiUpdatePoller({
      currentVersion: '0.33.0',
      homeDir: home2,
      env: { SPRAWL_NO_AUTO_UPDATE: '1' },
      isTty: true,
      channelInfo: { channel: 'bun' },
      pollIntervalMs: 60_000,
      onNoticeChange,
    })
    expect(poller.getNotice()).toBeNull()

    const bunStatePath = resolveOtaStatePath({ channel: 'bun' }, { homeDir: home2 })!
    writeResultFixture(bunStatePath, {
      checkedAt: Date.now(),
      status: 'updated',
      latestVersion: '0.36.0',
    })
    const refreshed = poller.refreshFromDisk()
    expect(refreshed?.kind).toBe('staged')
    expect(refreshed?.version).toBe('0.36.0')
    expect(poller.refreshFromDisk()?.version).toBe('0.36.0')
    expect(onNoticeChange).toHaveBeenCalledTimes(1)
    await poller.stop()
  })

  it('refreshes passive availability via read-only checkUpdate when 4h TTL is due and aborts promptly on stop()', async () => {
    const home = makeTempDir()
    let sawFetchStarted!: () => void
    const fetchStarted = new Promise<void>((resolve) => {
      sawFetchStarted = resolve
    })
    let fetchSignalAborted = false

    const poller = createTuiUpdatePoller({
      currentVersion: '0.33.0',
      homeDir: home,
      env: {},
      isTty: true,
      command: 'launcher',
      channelInfo: { channel: 'npm' },
      pollIntervalMs: 0,
      fetchImpl: async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        sawFetchStarted()
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              fetchSignalAborted = true
              reject(new Error('aborted'))
            },
            { once: true },
          )
        })
      },
    })

    const pollPromise = poller.pollNow()
    await fetchStarted
    await poller.stop()
    await pollPromise

    expect(fetchSignalAborted).toBe(true)

    // When a newer version is returned by read-only checkUpdate, surfaces 'available' notice
    const onNoticeChange = vi.fn()
    const home2 = makeTempDir()
    const availPoller = createTuiUpdatePoller({
      currentVersion: '0.33.0',
      homeDir: home2,
      env: {},
      isTty: true,
      command: 'run',
      channelInfo: { channel: 'npm' },
      pollIntervalMs: 0,
      fetchImpl: async () =>
        new Response(JSON.stringify({ name: 'sprawl', version: '0.35.0' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      onNoticeChange,
    })

    const notice = await availPoller.pollNow()
    expect(notice).toEqual({
      kind: 'available',
      version: '0.35.0',
      channel: 'npm',
      upgradeHint: 'npm install -g sprawl@0.35.0',
    })
    expect(onNoticeChange).toHaveBeenCalledTimes(1)

    // Disk 'staged' upgrade overrides in-memory 'available'
    const npmStatePath = resolveOtaStatePath({ channel: 'npm' }, { homeDir: home2 })!
    writeResultFixture(npmStatePath, {
      checkedAt: Date.now(),
      status: 'updated',
      latestVersion: '0.35.0',
    })
    expect(availPoller.refreshFromDisk()).toEqual({
      kind: 'staged',
      version: '0.35.0',
      channel: 'npm',
    })
    await availPoller.stop()
  }, 10_000)

  it('promotes available updates to reloadable staged notices while a detached cli-ota worker is waiting and respects CI=github / CLI_OTA_DISABLE=on', async () => {
    const home = makeTempDir()
    const channelInfo = { channel: 'npm' as const }
    const installDir = resolveOtaInstallDir(channelInfo, { homeDir: home })!
    const workerDir = path.join(installDir, 'worker')
    mkdirSync(workerDir, { recursive: true, mode: 0o700 })
    const activeWorkerMarker = path.join(workerDir, 'active-42424--launch-1-uuid')
    writeFileSync(activeWorkerMarker, '', 'utf8')

    // 1. CI=github and CLI_OTA_DISABLE=on disable passive polling consistently with cli-ota@0.2.0
    for (const env of [{ CI: 'github' }, { CLI_OTA_DISABLE: 'on' }]) {
      let fetchCalls = 0
      const disabledPoller = createTuiUpdatePoller({
        currentVersion: '0.33.0',
        homeDir: home,
        env,
        isTty: true,
        command: 'launcher',
        channelInfo,
        pollIntervalMs: 0,
        fetchImpl: async () => {
          fetchCalls += 1
          return new Response(JSON.stringify({ name: 'sprawl', version: '0.35.0' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      })
      expect(await disabledPoller.pollNow()).toBeNull()
      expect(fetchCalls).toBe(0)
      await disabledPoller.stop()
    }

    // 2. While detached worker is active, immediate discovery promotes notice to staged (waitingWorker: true)
    let workerAlive = true
    const notices: Array<{ readonly kind: string; readonly waitingWorker?: boolean }> = []
    const poller = createTuiUpdatePoller({
      currentVersion: '0.33.0',
      homeDir: home,
      env: {},
      isTty: true,
      command: 'run',
      channelInfo,
      autoUpdateScheduled: true,
      pollIntervalMs: 60_000,
      isProcessAlive: (pid) => workerAlive && pid === 42424,
      fetchImpl: async () =>
        new Response(JSON.stringify({ name: 'sprawl', version: '0.35.0' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      onNoticeChange: (notice) => {
        if (notice !== null) {
          notices.push({
            kind: notice.kind,
            ...(notice.waitingWorker !== undefined ? { waitingWorker: notice.waitingWorker } : {}),
          })
        }
      },
    })

    // Wait for automatic immediate check triggered by waiting worker
    const deadline = Date.now() + 3_000
    while (poller.getNotice() === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }

    expect(poller.getNotice()).toEqual({
      kind: 'staged',
      version: '0.35.0',
      channel: 'npm',
      waitingWorker: true,
    })
    expect(notices).toEqual([{ kind: 'staged', waitingWorker: true }])

    // If the worker exits without committing, refreshFromDisk demotes back to passive available
    workerAlive = false
    expect(poller.refreshFromDisk()).toEqual({
      kind: 'available',
      version: '0.35.0',
      channel: 'npm',
      upgradeHint: 'npm install -g sprawl@0.35.0',
    })

    await poller.stop()
  })

  it('reconciles failed and exiting cli-ota workers on a bounded interval without waiting 30 minutes', async () => {
    const home = makeTempDir()
    const channelInfo = {
      channel: 'standalone' as const,
      binaryPath: '/usr/local/bin/sprawl',
    }
    const installDir = resolveOtaInstallDir(channelInfo, { homeDir: home })!
    const statePath = resolveOtaStatePath(channelInfo, { homeDir: home })!
    const workerDir = path.join(installDir, 'worker')
    mkdirSync(workerDir, { recursive: true, mode: 0o700 })
    const activeMarker = path.join(workerDir, 'active-51515--launch-1-uuid')
    writeFileSync(activeMarker, '', 'utf8')

    let workerAlive = true
    let livenessChecks = 0
    const observedNotices: Array<{
      readonly kind: string
      readonly version: string
      readonly waitingWorker?: boolean
    } | null> = []

    const poller = createTuiUpdatePoller({
      currentVersion: '0.35.0',
      homeDir: home,
      env: {},
      isTty: true,
      command: 'run',
      platform: 'linux',
      arch: 'x64',
      channelInfo,
      autoUpdateScheduled: true,
      pollIntervalMs: 30 * 60 * 1000,
      workerPollIntervalMs: 20,
      isProcessAlive: (pid) => {
        livenessChecks += 1
        return workerAlive && pid === 51515
      },
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://github.com/victor36max/sprawl/releases/tag/v0.36.0' },
        }),
      onNoticeChange: (notice) => {
        observedNotices.push(
          notice === null
            ? null
            : {
                kind: notice.kind,
                version: notice.version,
                ...(notice.waitingWorker !== undefined
                  ? { waitingWorker: notice.waitingWorker }
                  : {}),
              },
        )
      },
    })

    try {
      const stagedDeadline = Date.now() + 3_000
      while (poller.getNotice()?.kind !== 'staged' && Date.now() < stagedDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 15))
      }
      expect(poller.getNotice()).toEqual({
        kind: 'staged',
        version: '0.36.0',
        channel: 'standalone',
        waitingWorker: true,
      })

      // Worker fails verification (e.g., bad signature or --version smoke failure), writes status: 'error', and exits
      workerAlive = false
      rmSync(activeMarker, { force: true })
      writeResultFixture(statePath, {
        checkedAt: Date.now() + 50,
        status: 'error',
        reason: 'check-or-stage',
      })

      // Bounded worker reconciliation timer clears the stale notice automatically (no manual refreshFromDisk/pollNow!)
      const clearDeadline = Date.now() + 3_000
      while (poller.getNotice() !== null && Date.now() < clearDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 15))
      }
      expect(poller.getNotice()).toBeNull()
      expect(observedNotices).toEqual([
        { kind: 'staged', version: '0.36.0', waitingWorker: true },
        null,
      ])

      // Verify the worker reconciliation interval stopped once the worker exited
      const checksAfterExit = livenessChecks
      await new Promise((resolve) => setTimeout(resolve, 80))
      expect(livenessChecks).toBe(checksAfterExit)
    } finally {
      await poller.stop()
    }

    // Also verify automatic downgrade (staged -> available) if worker exits without writing status: 'error'
    const home2 = makeTempDir()
    const npmChannel = { channel: 'npm' as const }
    const npmInstallDir = resolveOtaInstallDir(npmChannel, { homeDir: home2 })!
    const npmWorkerDir = path.join(npmInstallDir, 'worker')
    mkdirSync(npmWorkerDir, { recursive: true, mode: 0o700 })
    writeFileSync(path.join(npmWorkerDir, 'active-61616--launch-2-uuid'), '', 'utf8')

    let npmWorkerAlive = true
    const npmPoller = createTuiUpdatePoller({
      currentVersion: '0.35.0',
      homeDir: home2,
      env: {},
      isTty: true,
      command: 'run',
      channelInfo: npmChannel,
      autoUpdateScheduled: true,
      pollIntervalMs: 30 * 60 * 1000,
      workerPollIntervalMs: 20,
      isProcessAlive: (pid) => npmWorkerAlive && pid === 61616,
      fetchImpl: async () =>
        new Response(JSON.stringify({ name: 'sprawl', version: '0.36.0' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    })

    try {
      const stagedDeadline = Date.now() + 3_000
      while (npmPoller.getNotice()?.kind !== 'staged' && Date.now() < stagedDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 15))
      }
      expect(npmPoller.getNotice()?.waitingWorker).toBe(true)

      npmWorkerAlive = false
      const downgradeDeadline = Date.now() + 3_000
      while (npmPoller.getNotice()?.kind !== 'available' && Date.now() < downgradeDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 15))
      }
      expect(npmPoller.getNotice()).toEqual({
        kind: 'available',
        version: '0.36.0',
        channel: 'npm',
        upgradeHint: 'npm install -g sprawl@0.36.0',
      })
    } finally {
      await npmPoller.stop()
    }
  })
})
