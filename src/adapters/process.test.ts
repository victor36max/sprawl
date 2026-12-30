import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getErrorCode } from '@/adapters/driver'
import {
  probeCliAvailability,
  resolveExecutableOnPath,
  spawnManagedProcess,
} from '@/adapters/process'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createExecutable(dir: string, name: string, source: string): Promise<string> {
  const filePath = path.join(dir, name)
  await writeFile(filePath, source, 'utf8')
  await chmod(filePath, 0o755)
  return filePath
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return getErrorCode(error) === 'EPERM'
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('spawnManagedProcess', () => {
  it('captures normal exit codes and transitions isRunning to false', async () => {
    const managed = spawnManagedProcess({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("hello"); process.exit(0)'],
      cwd: process.cwd(),
      env: { PATH: process.env['PATH'] ?? '' },
    })

    const chunks: Buffer[] = []
    managed.child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    const info = await managed.exited

    expect(managed.pid).toBeTypeOf('number')
    expect(managed.isRunning).toBe(false)
    expect(info.exitCode).toBe(0)
    expect(info.signal).toBeNull()
    expect(Buffer.concat(chunks).toString('utf8')).toBe('hello')
    // Stopping an already exited process resolves idempotently.
    expect(await managed.stop()).toEqual(info)
  })

  it('surfaces spawnError when binary does not exist', async () => {
    const managed = spawnManagedProcess({
      command: '/nonexistent/sprawl-does-not-exist-binary',
      args: [],
      cwd: process.cwd(),
      env: {},
    })

    const info = await managed.exited
    expect(info.spawnError).toBeDefined()
    expect(managed.isRunning).toBe(false)
  })

  it('escalates SIGTERM to SIGKILL across the entire process group with zero leaked grandchildren', async () => {
    const dir = await makeTempDir('sprawl-proc-group-')
    const script = await createExecutable(
      dir,
      'stubborn.mjs',
      `#!${process.execPath}
import { spawn } from 'node:child_process'
process.on('SIGTERM', () => {
  // Intentionally ignore SIGTERM to verify SIGKILL escalation.
})
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: 'ignore',
})
process.stdout.write(String(grandchild.pid) + '\\n')
setInterval(() => {}, 1000)
`,
    )

    const managed = spawnManagedProcess({
      command: script,
      args: [],
      cwd: dir,
      env: { PATH: process.env['PATH'] ?? '' },
      stopGraceMs: 120,
    })

    const grandchildPid = await new Promise<number>((resolve, reject) => {
      let buf = ''
      managed.child.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        const idx = buf.indexOf('\n')
        if (idx !== -1) {
          const parsed = Number.parseInt(buf.slice(0, idx).trim(), 10)
          if (Number.isFinite(parsed)) {
            resolve(parsed)
          } else {
            reject(new Error(`Unexpected grandchild PID output: ${buf}`))
          }
        }
      })
      void managed.exited.then((info) => {
        reject(new Error(`Exited early before reporting grandchild PID: ${JSON.stringify(info)}`))
      })
    })

    expect(managed.pid).toBeTypeOf('number')
    expect(isPidAlive(grandchildPid)).toBe(true)

    // Concurrent stop calls share one teardown lifecycle.
    const [info1, info2] = await Promise.all([
      managed.stop('SIGTERM', { closeStdinFirst: true, graceMs: 120 }),
      managed.stop('SIGTERM', { closeStdinFirst: true, graceMs: 120 }),
    ])

    expect(info1).toEqual(info2)
    expect(info1.signal).toBe('SIGKILL')
    expect(managed.isRunning).toBe(false)

    // Give the OS kernel a brief tick to reap the killed grandchild.
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(isPidAlive(grandchildPid)).toBe(false)
    if (managed.pid !== undefined) {
      expect(isPidAlive(managed.pid)).toBe(false)
    }
  })
})

describe('resolveExecutableOnPath & probeCliAvailability', () => {
  it('resolves executables on PATH and rejects directories or missing files', async () => {
    const dir = await makeTempDir('sprawl-path-test-')
    const exe = await createExecutable(
      dir,
      'fake-tool',
      `#!${process.execPath}\nconsole.log('fake-tool 2.3.4')\n`,
    )
    const nonExe = path.join(dir, 'plain.txt')
    await writeFile(nonExe, 'not executable', 'utf8')

    expect(await resolveExecutableOnPath('')).toBeUndefined()
    expect(await resolveExecutableOnPath(dir)).toBeUndefined()
    expect(await resolveExecutableOnPath(nonExe)).toBeUndefined()
    expect(await resolveExecutableOnPath(exe)).toBe(exe)
    expect(await resolveExecutableOnPath('fake-tool', `${dir}${path.delimiter}/usr/bin`)).toBe(exe)
    expect(await resolveExecutableOnPath('missing-tool', dir)).toBeUndefined()
  })

  it('probes available version, non-zero exit, missing command, and timeout teardown', async () => {
    const dir = await makeTempDir('sprawl-probe-test-')
    const good = await createExecutable(
      dir,
      'good-cli',
      `#!${process.execPath}\nconsole.log('1.2.3\\nextra line')\n`,
    )
    const bad = await createExecutable(
      dir,
      'bad-cli',
      `#!${process.execPath}\nconsole.error('auth failed')\nprocess.exit(2)\n`,
    )
    const slow = await createExecutable(
      dir,
      'slow-cli',
      `#!${process.execPath}\nsetInterval(() => {}, 1000)\n`,
    )

    expect(await probeCliAvailability(good)).toEqual({
      available: true,
      version: '1.2.3',
    })

    const badResult = await probeCliAvailability(bad)
    expect(badResult.available).toBe(false)
    expect(badResult.reason).toContain('auth failed')

    const missingResult = await probeCliAvailability('definitely-not-installed-sprawl-xyz', {
      env: { PATH: dir },
    })
    expect(missingResult.available).toBe(false)
    expect(missingResult.reason).toContain('not found on PATH')

    const slowResult = await probeCliAvailability(slow, { timeoutMs: 120 })
    expect(slowResult.available).toBe(false)
    expect(slowResult.reason).toContain('timed out')
  })
})
