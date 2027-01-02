import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { formatUpdateResult, handleUpdateCommand } from './command'
import { isProcessPidAlive, resolveUpdateLockPath } from './state'

const PidPairSchema = z.object({
  child: z.number().int().positive(),
  grand: z.number().int().positive(),
})

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sprawl-updater-cmd-test-'))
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

function writeSigtermIgnoringTreeScript(dir: string, pidFile: string): string {
  const scriptPath = path.join(dir, 'stubborn-pm-tree.mjs')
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
  return scriptPath
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('updater/command', () => {
  it('supports --check in read-only mode with text and JSON output', async () => {
    const checkText = await handleUpdateCommand(
      { check: true, json: false },
      {
        currentVersion: '0.33.0',
        channelInfo: { channel: 'npm' },
        checkUpdateFn: async () => ({
          status: 'manual',
          latestVersion: '0.34.0',
          command: ['npm', 'install', '-g', 'sprawl@0.34.0'],
        }),
      },
    )
    expect(checkText.exitCode).toBe(0)
    expect(checkText.stdout).toContain('Update available: sprawl v0.34.0')
    expect(checkText.stdout).toContain('npm install -g sprawl@0.34.0')

    const checkJson = await handleUpdateCommand(
      { check: true, json: true },
      {
        currentVersion: '0.33.0',
        channelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
        checkUpdateFn: async () => ({
          status: 'available',
          latestVersion: '0.34.0',
          asset: 'sprawl-darwin-arm64',
        }),
      },
    )
    expect(checkJson.exitCode).toBe(0)
    const parsed = z
      .object({ status: z.string(), latestVersion: z.string() })
      .parse(JSON.parse(checkJson.stdout))
    expect(parsed.status).toBe('available')
    expect(parsed.latestVersion).toBe('0.34.0')
  })

  it('formats all update execution statuses cleanly', () => {
    expect(
      formatUpdateResult(
        {
          status: 'current',
          channel: 'standalone',
          currentVersion: '0.33.0',
          latestVersion: '0.33.0',
        },
        { checkOnly: false },
      ),
    ).toContain('up to date')

    expect(
      formatUpdateResult(
        {
          status: 'updated',
          channel: 'standalone',
          currentVersion: '0.33.0',
          latestVersion: '0.34.0',
          stagedVersion: '0.34.0',
        },
        { checkOnly: false },
      ),
    ).toContain('Updated sprawl from v0.33.0 to v0.34.0')

    expect(
      formatUpdateResult(
        {
          status: 'deferred',
          channel: 'standalone',
          currentVersion: '0.33.0',
          latestVersion: '0.34.0',
          reason: 'Active runs in progress',
        },
        { checkOnly: false },
      ),
    ).toContain('deferred')

    expect(
      formatUpdateResult(
        { status: 'locked', channel: 'standalone', currentVersion: '0.33.0' },
        { checkOnly: false },
      ),
    ).toContain('already in progress'.replace('already', 'currently'))

    expect(
      formatUpdateResult(
        {
          status: 'skipped',
          channel: 'dev',
          currentVersion: '0.33.0',
          reason: 'Running from source',
        },
        { checkOnly: false },
      ),
    ).toContain('skipped')

    expect(
      formatUpdateResult(
        { status: 'error', channel: 'npm', currentVersion: '0.33.0', reason: 'timeout' },
        { checkOnly: false },
      ),
    ).toContain('timeout')
  })

  it('returns exitCode 1 and stderr on error in text mode', async () => {
    const res = await handleUpdateCommand(
      { check: true, json: false },
      {
        currentVersion: '0.33.0',
        channelInfo: { channel: 'npm' },
        checkUpdateFn: async () => {
          throw new Error('registry offline')
        },
      },
    )
    expect(res.exitCode).toBe(1)
    expect(res.stderr).toContain('registry offline')
  })

  it('prints manual_required guidance for unknown channels in explicit mode', async () => {
    const res = await handleUpdateCommand(
      { check: false, json: false },
      {
        currentVersion: '0.33.0',
        channelInfo: { channel: 'unknown', reason: 'Managed by Homebrew' },
      },
    )
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain('Manual update required')
    expect(res.stdout).toContain('Managed by Homebrew')
  })

  it('aborts an in-flight detached package-manager process tree on SIGINT, releases update.lock, cleans up listeners, and exits 130', async () => {
    const dir = makeTempDir()
    const homeDir = path.join(dir, 'home')
    const pidFile = path.join(dir, 'pids-sigint.json')
    const scriptPath = writeSigtermIgnoringTreeScript(dir, pidFile)
    const signalTarget = new EventEmitter()

    const cmdPromise = handleUpdateCommand(
      { check: false, json: false },
      {
        currentVersion: '0.33.0',
        homeDir,
        channelInfo: { channel: 'npm' },
        killGraceMs: 150,
        signalTarget,
        checkUpdateFn: async () => ({
          status: 'manual',
          latestVersion: '0.34.0',
          command: [process.execPath, scriptPath],
        }),
      },
    )

    const raw = await waitForFile(pidFile)
    const pids = PidPairSchema.parse(JSON.parse(raw))
    expect(isProcessPidAlive(pids.child)).toBe(true)
    expect(isProcessPidAlive(pids.grand)).toBe(true)
    expect(existsSync(resolveUpdateLockPath(homeDir))).toBe(true)
    expect(signalTarget.listenerCount('SIGINT')).toBe(1)
    expect(signalTarget.listenerCount('SIGTERM')).toBe(1)

    signalTarget.emit('SIGINT')
    const res = await cmdPromise

    expect(res.exitCode).toBe(130)
    expect(res.stdout).toBe('')
    expect(res.stderr).toContain('SIGINT')
    expect(existsSync(resolveUpdateLockPath(homeDir))).toBe(false)
    expect(signalTarget.listenerCount('SIGINT')).toBe(0)
    expect(signalTarget.listenerCount('SIGTERM')).toBe(0)
    expect(await waitUntilPidDead(pids.child)).toBe(true)
    expect(await waitUntilPidDead(pids.grand)).toBe(true)
  }, 15_000)

  it('aborts on SIGTERM in JSON mode with exitCode 143 and composes caller-supplied AbortSignal cleanly', async () => {
    const dir = makeTempDir()
    const homeDir = path.join(dir, 'home')
    const pidFile = path.join(dir, 'pids-sigterm.json')
    const scriptPath = writeSigtermIgnoringTreeScript(dir, pidFile)
    const signalTarget = new EventEmitter()

    const sigtermPromise = handleUpdateCommand(
      { check: false, json: true },
      {
        currentVersion: '0.33.0',
        homeDir,
        channelInfo: { channel: 'bun' },
        killGraceMs: 150,
        signalTarget,
        checkUpdateFn: async () => ({
          status: 'manual',
          latestVersion: '0.34.0',
          command: [process.execPath, scriptPath],
        }),
      },
    )

    const raw = await waitForFile(pidFile)
    const pids = PidPairSchema.parse(JSON.parse(raw))
    expect(existsSync(resolveUpdateLockPath(homeDir))).toBe(true)

    signalTarget.emit('SIGTERM')
    const sigtermRes = await sigtermPromise

    expect(sigtermRes.exitCode).toBe(143)
    expect(sigtermRes.stderr).toBe('')
    const parsed = z
      .object({ status: z.string(), reason: z.string() })
      .parse(JSON.parse(sigtermRes.stdout))
    expect(parsed.status).toBe('skipped')
    expect(parsed.reason).toContain('SIGTERM')
    expect(existsSync(resolveUpdateLockPath(homeDir))).toBe(false)
    expect(signalTarget.listenerCount('SIGINT')).toBe(0)
    expect(signalTarget.listenerCount('SIGTERM')).toBe(0)
    expect(await waitUntilPidDead(pids.child)).toBe(true)
    expect(await waitUntilPidDead(pids.grand)).toBe(true)

    // Caller-supplied AbortSignal is composed via AbortSignal.any and still cleans up listeners
    const callerController = new AbortController()
    const pidFile2 = path.join(dir, 'pids-caller.json')
    const scriptPath2 = writeSigtermIgnoringTreeScript(dir, pidFile2)
    const callerPromise = handleUpdateCommand(
      { check: false, json: false },
      {
        currentVersion: '0.33.0',
        homeDir,
        channelInfo: { channel: 'pnpm' },
        killGraceMs: 150,
        signalTarget,
        signal: callerController.signal,
        checkUpdateFn: async () => ({
          status: 'manual',
          latestVersion: '0.34.0',
          command: [process.execPath, scriptPath2],
        }),
      },
    )

    const raw2 = await waitForFile(pidFile2)
    const pids2 = PidPairSchema.parse(JSON.parse(raw2))
    callerController.abort(new Error('caller cancelled'))
    const callerRes = await callerPromise

    expect(callerRes.exitCode).toBe(0)
    expect(callerRes.stdout).toContain('Update check aborted')
    expect(existsSync(resolveUpdateLockPath(homeDir))).toBe(false)
    expect(signalTarget.listenerCount('SIGINT')).toBe(0)
    expect(signalTarget.listenerCount('SIGTERM')).toBe(0)
    expect(await waitUntilPidDead(pids2.child)).toBe(true)
    expect(await waitUntilPidDead(pids2.grand)).toBe(true)
  }, 15_000)
})
