import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createTuiUpdatePoller } from './poller'
import { runPackageManagerCommand } from './process'
import { isProcessPidAlive, resolveUpdateLockPath, writeUpdateState } from './state'

const PidPairSchema = z.object({
  child: z.number().int().positive(),
  grand: z.number().int().positive(),
})

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sprawl-poller-test-'))
  tempDirs.push(dir)
  return dir
}

async function waitForFile(filePath: string, timeoutMs = 4_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const text = readFileSync(filePath, 'utf8').trim()
      if (text.length > 0) {
        return text
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for ${filePath}`)
}

async function waitUntilPidDead(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isProcessPidAlive(pid)) {
      return true
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return !isProcessPidAlive(pid)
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
  it('refreshes live disk state for matching channel and blocks cross-channel or non-updatable leakage', async () => {
    const home = makeTempDir()
    writeUpdateState(
      {
        last_checked_at: new Date().toISOString(),
        latest_version: '0.36.0',
        staged_version: '0.36.0',
        channel: 'standalone',
        last_error: null,
      },
      home,
    )

    // dev, unknown, and mismatched npm channels must NEVER expose standalone's staged notice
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

    // Matching channel picks up staged update and deduplicates onNoticeChange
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

    writeUpdateState(
      {
        last_checked_at: new Date().toISOString(),
        latest_version: '0.36.0',
        staged_version: '0.36.0',
        channel: 'bun',
        last_error: null,
      },
      home2,
    )
    const refreshed = poller.refreshFromDisk()
    expect(refreshed?.kind).toBe('staged')
    expect(refreshed?.version).toBe('0.36.0')
    expect(poller.refreshFromDisk()?.version).toBe('0.36.0')
    expect(onNoticeChange).toHaveBeenCalledTimes(1)
    await poller.stop()
  })

  it('aborts an in-flight network fetch promptly when stop() is called', async () => {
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
      pollIntervalMs: 60_000,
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

    await fetchStarted
    await poller.stop()

    expect(fetchSignalAborted).toBe(true)
    expect(existsSync(resolveUpdateLockPath(home))).toBe(false)
  }, 10_000)

  it('tears down an in-flight detached package-manager process group (SIGTERM -> SIGKILL) and releases update.lock on stop()', async () => {
    const dir = makeTempDir()
    const home = path.join(dir, 'home')
    const pidFile = path.join(dir, 'pm-pids.json')
    const scriptPath = path.join(dir, 'stubborn-pm.mjs')
    writeFileSync(
      scriptPath,
      `import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
process.on('SIGTERM', () => {})
const grand = spawn(
  process.execPath,
  ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
  { stdio: 'ignore' },
)
writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ child: process.pid, grand: grand.pid }), 'utf8')
setInterval(() => {}, 1000)
`,
      'utf8',
    )

    const poller = createTuiUpdatePoller({
      currentVersion: '0.33.0',
      homeDir: home,
      env: {},
      isTty: true,
      command: 'run',
      channelInfo: { channel: 'npm' },
      pollIntervalMs: 60_000,
      killGraceMs: 150,
      fetchImpl: async () =>
        new Response(JSON.stringify({ name: 'sprawl', version: '0.34.0' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      runPackageManagerFn: (_cmd, opts) =>
        runPackageManagerCommand([process.execPath, scriptPath], opts),
    })

    const raw = await waitForFile(pidFile)
    const pids = PidPairSchema.parse(JSON.parse(raw))
    expect(isProcessPidAlive(pids.child)).toBe(true)
    expect(isProcessPidAlive(pids.grand)).toBe(true)
    expect(existsSync(resolveUpdateLockPath(home))).toBe(true)

    await poller.stop()

    expect(await waitUntilPidDead(pids.child)).toBe(true)
    expect(await waitUntilPidDead(pids.grand)).toBe(true)
    expect(existsSync(resolveUpdateLockPath(home))).toBe(false)
  }, 15_000)
})
