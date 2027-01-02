import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { resolveRelaunchInvocation, runPackageManagerCommand } from './process'
import { isProcessPidAlive } from './state'

const PidPairSchema = z.object({
  child: z.number().int().positive(),
  grand: z.number().int().positive(),
})

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sprawl-updater-proc-test-'))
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
  const scriptPath = path.join(dir, 'stubborn-tree.mjs')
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

describe('updater/process', () => {
  it('runs a local command cleanly and handles empty command or pre-aborted signal', async () => {
    const ok = await runPackageManagerCommand(
      [process.execPath, '-e', 'process.stdout.write("upgraded")'],
      { timeoutMs: 5_000 },
    )
    expect(ok.exitCode).toBe(0)
    expect(ok.stdout).toBe('upgraded')

    const empty = await runPackageManagerCommand([], { timeoutMs: 5_000 })
    expect(empty.exitCode).toBe(1)

    const aborted = new AbortController()
    aborted.abort()
    const abortedRes = await runPackageManagerCommand(
      [process.execPath, '-e', 'process.stdout.write("should-not-run")'],
      { timeoutMs: 5_000, signal: aborted.signal },
    )
    expect(abortedRes.exitCode).toBe(130)
    expect(abortedRes.stdout).toBe('')
  })

  it('escalates SIGTERM to SIGKILL on timeout and leaves zero leaked children or grandchildren', async () => {
    const dir = makeTempDir()
    const pidFile = path.join(dir, 'pids-timeout.json')
    const scriptPath = writeSigtermIgnoringTreeScript(dir, pidFile)

    const startedAt = Date.now()
    const runPromise = runPackageManagerCommand([process.execPath, scriptPath], {
      timeoutMs: 1_200,
      killGraceMs: 200,
    })

    const raw = await waitForFile(pidFile)
    const pids = PidPairSchema.parse(JSON.parse(raw))
    expect(pids.child).toBeGreaterThan(0)
    expect(pids.grand).toBeGreaterThan(0)

    const res = await runPromise
    const elapsed = Date.now() - startedAt

    expect(res.exitCode).toBe(124)
    expect(res.stderr).toContain('timed out')
    // Must not resolve before SIGTERM grace + SIGKILL escalation executes
    if (process.platform !== 'win32') {
      expect(elapsed).toBeGreaterThanOrEqual(1_350)
    }

    expect(await waitUntilPidDead(pids.child)).toBe(true)
    expect(await waitUntilPidDead(pids.grand)).toBe(true)
  }, 15_000)

  it('aborts an in-flight SIGTERM-ignoring process tree cleanly via AbortSignal', async () => {
    const dir = makeTempDir()
    const pidFile = path.join(dir, 'pids-abort.json')
    const scriptPath = writeSigtermIgnoringTreeScript(dir, pidFile)
    const controller = new AbortController()

    const runPromise = runPackageManagerCommand([process.execPath, scriptPath], {
      timeoutMs: 30_000,
      killGraceMs: 150,
      signal: controller.signal,
    })

    const raw = await waitForFile(pidFile)
    const pids = PidPairSchema.parse(JSON.parse(raw))
    expect(isProcessPidAlive(pids.child)).toBe(true)
    expect(isProcessPidAlive(pids.grand)).toBe(true)

    controller.abort(new Error('poller stopped'))
    const res = await runPromise

    expect(res.exitCode).toBe(130)
    expect(res.stderr).toContain('aborted')
    expect(await waitUntilPidDead(pids.child)).toBe(true)
    expect(await waitUntilPidDead(pids.grand)).toBe(true)
  }, 15_000)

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
})
