import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTuiUpdatePoller } from './poller'
import { resolveOtaStatePath, writeCliOtaState } from './state'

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
    writeCliOtaState(standaloneStatePath, {
      checkedAt: Date.now(),
      status: 'updated',
      latestVersion: '0.36.0',
      reason: null,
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
    writeCliOtaState(bunStatePath, {
      checkedAt: Date.now(),
      status: 'updated',
      latestVersion: '0.36.0',
      reason: null,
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
    writeCliOtaState(npmStatePath, {
      checkedAt: Date.now(),
      status: 'updated',
      latestVersion: '0.35.0',
      reason: null,
    })
    expect(availPoller.refreshFromDisk()).toEqual({
      kind: 'staged',
      version: '0.35.0',
      channel: 'npm',
    })
    await availPoller.stop()
  }, 10_000)
})
