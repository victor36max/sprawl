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
})
