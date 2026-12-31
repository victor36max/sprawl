import { EventEmitter } from 'node:events'
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getErrorCode } from '@/adapters/driver'
import {
  buildSpawnPlan,
  buildWindowsCmdCommandLine,
  escapeWindowsCmdArg,
  escapeWindowsCmdCommand,
  isProcessGroupAlive,
  probeCliAvailability,
  resolveExecutableOnPath,
  runWindowsTaskkill,
  setupEphemeralDir,
  signalProcessGroup,
  spawnManagedProcess,
  spawnManagedProcessWithCleanup,
  stopWindowsProcessTree,
  tryUnwrapWindowsCmdShim,
  type ManagedProcess,
  type SpawnManagedOptions,
} from '@/adapters/process'

const tempDirs: string[] = []
const activeProcesses: ManagedProcess[] = []

function spawnTrackedProcess(options: SpawnManagedOptions): ManagedProcess {
  const managed = spawnManagedProcess(options)
  activeProcesses.push(managed)
  return managed
}

async function readFirstLinePid(managed: ManagedProcess): Promise<number> {
  return new Promise<number>((resolve, reject) => {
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
}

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
  await Promise.allSettled(
    activeProcesses.splice(0).map((proc) => proc.stop('SIGKILL', { graceMs: 0 })),
  )
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('spawnManagedProcess', () => {
  it('captures normal exit codes and transitions isRunning to false', async () => {
    const managed = spawnTrackedProcess({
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
    const managed = spawnTrackedProcess({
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

    const managed = spawnTrackedProcess({
      command: script,
      args: [],
      cwd: dir,
      env: { PATH: process.env['PATH'] ?? '' },
      stopGraceMs: 120,
    })

    const grandchildPid = await readFirstLinePid(managed)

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

    expect(isPidAlive(grandchildPid)).toBe(false)
    if (managed.pid !== undefined) {
      expect(isPidAlive(managed.pid)).toBe(false)
      expect(isProcessGroupAlive(managed.pid)).toBe(false)
    }
  })

  it('kills stubborn grandchildren even when the direct child exits cleanly on stdin EOF', async () => {
    const dir = await makeTempDir('sprawl-proc-eof-gc-')
    const script = await createExecutable(
      dir,
      'eof-exit-with-stubborn-gc.mjs',
      `#!${process.execPath}
import { spawn } from 'node:child_process'
const grandchild = spawn(
  process.execPath,
  ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
  { stdio: 'ignore' },
)
process.stdout.write(String(grandchild.pid) + '\\n')
process.stdin.resume()
process.stdin.on('end', () => {
  // Direct child exits cleanly on EOF, leaving grandchild alive in the same process group.
  process.exit(0)
})
`,
    )

    const managed = spawnTrackedProcess({
      command: script,
      args: [],
      cwd: dir,
      env: { PATH: process.env['PATH'] ?? '' },
      stopGraceMs: 120,
    })

    const grandchildPid = await readFirstLinePid(managed)
    expect(isPidAlive(grandchildPid)).toBe(true)

    const info = await managed.stop('SIGTERM', { closeStdinFirst: true, graceMs: 120 })
    expect(info.exitCode).toBe(0)
    expect(managed.isRunning).toBe(false)
    expect(isPidAlive(grandchildPid)).toBe(false)
    if (managed.pid !== undefined) {
      expect(isProcessGroupAlive(managed.pid)).toBe(false)
    }
  })

  it('escalates to SIGKILL for stubborn grandchildren even when the direct child obeys SIGTERM', async () => {
    const dir = await makeTempDir('sprawl-proc-term-gc-')
    const script = await createExecutable(
      dir,
      'term-exit-with-stubborn-gc.mjs',
      `#!${process.execPath}
import { spawn } from 'node:child_process'
const grandchild = spawn(
  process.execPath,
  ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
  { stdio: 'ignore' },
)
process.stdout.write(String(grandchild.pid) + '\\n')
setInterval(() => {}, 1000)
`,
    )

    const managed = spawnTrackedProcess({
      command: script,
      args: [],
      cwd: dir,
      env: { PATH: process.env['PATH'] ?? '' },
      stopGraceMs: 120,
    })

    const grandchildPid = await readFirstLinePid(managed)
    expect(isPidAlive(grandchildPid)).toBe(true)

    const info = await managed.stop('SIGTERM', { graceMs: 120 })
    expect(info.signal).toBe('SIGTERM')
    expect(managed.isRunning).toBe(false)
    expect(isPidAlive(grandchildPid)).toBe(false)
    if (managed.pid !== undefined) {
      expect(isProcessGroupAlive(managed.pid)).toBe(false)
    }
  })

  it('immediately escalates when stop("SIGKILL") is called during an active SIGTERM grace window', async () => {
    const dir = await makeTempDir('sprawl-proc-escalate-')
    const script = await createExecutable(
      dir,
      'ignore-term.mjs',
      `#!${process.execPath}
import { spawn } from 'node:child_process'
process.on('SIGTERM', () => {})
const grandchild = spawn(
  process.execPath,
  ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
  { stdio: 'ignore' },
)
process.stdout.write(String(grandchild.pid) + '\\n')
setInterval(() => {}, 1000)
`,
    )

    const managed = spawnTrackedProcess({
      command: script,
      args: [],
      cwd: dir,
      env: { PATH: process.env['PATH'] ?? '' },
      stopGraceMs: 10_000,
    })

    const grandchildPid = await readFirstLinePid(managed)
    expect(isPidAlive(grandchildPid)).toBe(true)

    const startedAt = Date.now()
    const gracefulPromise = managed.stop('SIGTERM', { graceMs: 10_000 })
    await new Promise((resolve) => setTimeout(resolve, 40))
    const forcedPromise = managed.stop('SIGKILL')

    const [gracefulInfo, forcedInfo] = await Promise.all([gracefulPromise, forcedPromise])
    const elapsedMs = Date.now() - startedAt

    expect(gracefulInfo).toEqual(forcedInfo)
    expect(forcedInfo.signal).toBe('SIGKILL')
    expect(elapsedMs).toBeLessThan(2_000)
    expect(isPidAlive(grandchildPid)).toBe(false)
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

    // Case-insensitive Path env override is recognized during probeCliAvailability.
    const mixedCaseResult = await probeCliAvailability('good-cli', {
      env: { Path: dir },
    })
    expect(mixedCaseResult).toEqual({
      available: true,
      version: '1.2.3',
    })
  })
})

describe('Windows .cmd/.bat spawning, shim unwrapping & taskkill teardown', () => {
  it('escapes Windows cmd.exe command paths and arguments safely for spaces, quotes, newlines, JSON, and metacharacters', () => {
    expect(escapeWindowsCmdCommand('C:\\Program Files\\Codex\\codex.cmd')).toBe(
      '"C:\\Program Files\\Codex\\codex.cmd"',
    )
    expect(escapeWindowsCmdCommand('C:\\Users\\100%dev\\tool.cmd')).toBe(
      '"C:\\Users\\100"^%"dev\\tool.cmd"',
    )

    // Spaces and empty string
    expect(escapeWindowsCmdArg('hello world')).toBe('^"hello world^"')
    expect(escapeWindowsCmdArg('')).toBe('^"^"')

    // Trailing backslashes and quotes inside JSON
    expect(escapeWindowsCmdArg('C:\\Program Files\\dir\\')).toBe('^"C:\\Program Files\\dir\\\\^"')
    const jsonArg = '{"prompt":"a & b | c ^ d %PATH% !VAR!","nested":"x\\"y"}'
    const escapedJson = escapeWindowsCmdArg(jsonArg)
    expect(escapedJson).not.toMatch(/(?<!\^)[&|<>()%!]/)
    expect(escapedJson).toContain('^&')
    expect(escapedJson).toContain('^|')
    expect(escapedJson).toContain('^^')
    expect(escapedJson).toContain('^%PATH^%')
    expect(escapedJson).toContain('^!VAR^!')

    // Newlines are sanitized so raw CR/LF can never split or inject a second cmd.exe command
    const multiLine = escapeWindowsCmdArg('line1\nwhoami\r\nline3\rline4')
    expect(multiLine).not.toContain('\n')
    expect(multiLine).not.toContain('\r')
    expect(multiLine).toBe('^"line1 whoami line3 line4^"')

    // Full /c command line has outer quotes for cmd.exe /d /s /c + windowsVerbatimArguments
    const cmdLine = buildWindowsCmdCommandLine('C:\\Program Files\\tool.cmd', [
      '--flag=val',
      'a & b',
    ])
    expect(cmdLine).toBe('""C:\\Program Files\\tool.cmd" ^"--flag=val^" ^"a ^& b^""')
  })

  it('unwraps standard modern and legacy npm .cmd shims and direct .cmd wrappers directly to executables', async () => {
    const dir = await makeTempDir('sprawl-win-shim-')
    const nodeExe = path.join(dir, 'node.exe')
    const codexScriptDir = path.join(dir, 'node_modules', '@openai', 'codex', 'bin')
    await mkdir(codexScriptDir, { recursive: true })
    const codexScript = path.join(codexScriptDir, 'codex.js')
    await writeFile(nodeExe, 'fake node exe', 'utf8')
    await writeFile(codexScript, 'console.log("ok")\n', 'utf8')

    // Modern npm cmd-shim
    const modernShim = path.join(dir, 'codex.cmd')
    await writeFile(
      modernShim,
      [
        '@ECHO off',
        'GOTO start',
        ':find_dp0',
        'SET dp0=%~dp0',
        'EXIT /b',
        ':start',
        'SETLOCAL',
        'CALL :find_dp0',
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ') ELSE (',
        '  SET "_prog=node"',
        '  SET PATHEXT=%PATHEXT:;.JS;=;%',
        ')',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
      ].join('\r\n'),
      'utf8',
    )

    const multiLinePrompt = 'Line 1\nLine 2 with {"json":true} & %PATH%'
    const plan = buildSpawnPlan(
      {
        command: 'codex',
        args: ['exec', '--prompt', multiLinePrompt],
        env: { Path: `"${dir}"` },
      },
      { platform: 'win32' },
    )
    expect(plan).toEqual({
      command: nodeExe,
      args: [codexScript, 'exec', '--prompt', multiLinePrompt],
      windowsVerbatimArguments: false,
      windowsHide: true,
      detached: false,
      unwrappedFromBatch: true,
      usedCmdExe: false,
    })

    // Legacy npm cmd-shim
    const legacyShim = path.join(dir, 'agy.cmd')
    await writeFile(
      legacyShim,
      [
        '@IF EXIST "%~dp0\\node.exe" (',
        '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
        ') ELSE (',
        '  @SETLOCAL',
        '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
        '  node  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
        ')',
      ].join('\r\n'),
      'utf8',
    )
    expect(tryUnwrapWindowsCmdShim(legacyShim, { env: { Path: dir }, platform: 'win32' })).toEqual({
      command: nodeExe,
      prefixArgs: [codexScript],
    })

    // Simple sprawl-ctl.cmd style wrapper
    const ctlShim = path.join(dir, 'sprawl-ctl.cmd')
    await writeFile(ctlShim, `@echo off\r\n"${nodeExe}" "${codexScript}" %*\r\n`, 'utf8')
    expect(tryUnwrapWindowsCmdShim(ctlShim, { env: { Path: dir }, platform: 'win32' })).toEqual({
      command: nodeExe,
      prefixArgs: [codexScript],
    })
  })

  it('falls back to ComSpec cmd.exe /d /s /c for custom .cmd/.bat scripts and preserves direct .exe and POSIX plans', async () => {
    const dir = await makeTempDir('sprawl-win-custom-cmd-')
    const customCmd = path.join(dir, 'custom.cmd')
    const nativeExe = path.join(dir, 'agy.exe')
    // Custom SET env var prevents unwrapping so full batch logic executes under cmd.exe.
    await writeFile(customCmd, '@echo off\r\nSET CUSTOM_FLAG=1\r\necho %*\r\n', 'utf8')
    await writeFile(nativeExe, 'pe binary', 'utf8')

    const customPlan = buildSpawnPlan(
      {
        command: 'custom',
        args: ['--json', '{"a":"b&c"}'],
        env: {
          Path: dir,
          ComSpec: 'C:\\Windows\\System32\\cmd.exe',
        },
      },
      { platform: 'win32' },
    )
    expect(customPlan.command).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(customPlan.args.slice(0, 3)).toEqual(['/d', '/s', '/c'])
    expect(customPlan.args[3]).toBe(
      buildWindowsCmdCommandLine(customCmd, ['--json', '{"a":"b&c"}']),
    )
    expect(customPlan.windowsVerbatimArguments).toBe(true)
    expect(customPlan.windowsHide).toBe(true)
    expect(customPlan.detached).toBe(false)
    expect(customPlan.usedCmdExe).toBe(true)
    expect(customPlan.unwrappedFromBatch).toBe(false)

    // Native .exe resolves via PATH+PATHEXT and spawns directly without cmd.exe.
    const exePlan = buildSpawnPlan(
      {
        command: 'agy',
        args: ['--version'],
        env: { Path: dir },
      },
      { platform: 'win32' },
    )
    expect(exePlan).toEqual({
      command: nativeExe,
      args: ['--version'],
      windowsVerbatimArguments: false,
      windowsHide: true,
      detached: false,
      unwrappedFromBatch: false,
      usedCmdExe: false,
    })

    // POSIX preserves exact direct detached spawn.
    const posixPlan = buildSpawnPlan(
      {
        command: 'codex',
        args: ['exec'],
        env: { PATH: dir },
      },
      { platform: 'darwin' },
    )
    expect(posixPlan).toEqual({
      command: 'codex',
      args: ['exec'],
      windowsVerbatimArguments: false,
      windowsHide: false,
      detached: true,
      unwrappedFromBatch: false,
      usedCmdExe: false,
    })
  })

  it('dispatches taskkill /pid <pid> /T /F with windowsHide and best-effort error handling on win32', async () => {
    class FakeTaskkillChild extends EventEmitter {
      kill(): boolean {
        return true
      }
    }

    const calls: Array<{ command: string; args: readonly string[]; options: unknown }> = []
    await runWindowsTaskkill(4242, {
      spawnFn: (command, args, options) => {
        calls.push({ command, args, options })
        const emitter = new FakeTaskkillChild()
        queueMicrotask(() => {
          emitter.emit('close', 0, null)
        })
        return emitter
      },
    })
    expect(calls).toEqual([
      {
        command: 'taskkill',
        args: ['/pid', '4242', '/T', '/F'],
        options: { stdio: 'ignore', windowsHide: true },
      },
    ])

    // Best-effort ignores ENOENT / spawn errors cleanly.
    await expect(
      runWindowsTaskkill(9999, {
        spawnFn: () => {
          const emitter = new FakeTaskkillChild()
          queueMicrotask(() => {
            emitter.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' }))
          })
          return emitter
        },
      }),
    ).resolves.toBeUndefined()

    // stopWindowsProcessTree runs killTree before child.kill fallback.
    const order: string[] = []
    const fakeChild = {
      pid: 7777,
      kill: vi.fn((sig?: NodeJS.Signals | number) => {
        order.push(`child.kill:${String(sig)}`)
        return true
      }),
    }
    await stopWindowsProcessTree(fakeChild, 'SIGTERM', {
      killTree: async (pid) => {
        order.push(`taskkill:${String(pid)}`)
      },
      isRunning: () => true,
    })
    expect(order).toEqual(['taskkill:7777', 'child.kill:SIGTERM'])

    // If taskkill already terminated the process, redundant child.kill is skipped.
    const alreadyStoppedChild = {
      pid: 8888,
      kill: vi.fn(() => true),
    }
    await stopWindowsProcessTree(alreadyStoppedChild, 'SIGKILL', {
      killTree: async () => {},
      isRunning: () => false,
    })
    expect(alreadyStoppedChild.kill).not.toHaveBeenCalled()

    // signalProcessGroup on win32 dispatches killTree.
    const killedPids: number[] = []
    const signaledChild = {
      pid: 5555,
      kill: vi.fn(() => true),
    }
    signalProcessGroup(signaledChild, 'SIGTERM', {
      platform: 'win32',
      killTree: async (pid) => {
        killedPids.push(pid)
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(killedPids).toEqual([5555])
  })
})

describe('setupEphemeralDir & spawnManagedProcessWithCleanup', () => {
  it('cleans up driver-owned ephemeralDir when setup fails and preserves caller-owned dirs', async () => {
    const runDir = await makeTempDir('sprawl-setup-eph-')
    let createdDir = ''

    await expect(
      setupEphemeralDir({ agentId: 'worker-1', runDir }, 'test', async ({ ephemeralDir }) => {
        createdDir = ephemeralDir
        await writeFile(path.join(ephemeralDir, 'partial.json'), '{}', 'utf8')
        throw new Error('disk full')
      }),
    ).rejects.toThrow('disk full')

    expect(createdDir.length).toBeGreaterThan(0)
    await expect(access(createdDir)).rejects.toThrow()

    const callerDir = path.join(runDir, 'caller-owned')
    await expect(
      setupEphemeralDir(
        { agentId: 'worker-1', ephemeralDir: callerDir },
        'test',
        async ({ ephemeralDir }) => {
          await writeFile(path.join(ephemeralDir, 'keep.txt'), 'ok', 'utf8')
          throw new Error('write failed')
        },
      ),
    ).rejects.toThrow('write failed')

    await expect(access(path.join(callerDir, 'keep.txt'))).resolves.toBeUndefined()
  })

  it('cleans up driver-owned ephemeralDir when spawn throws synchronously and preserves caller-owned dirs', async () => {
    const driverDir = await mkdtemp(path.join(os.tmpdir(), 'sprawl-sync-spawn-'))
    const callerDir = await makeTempDir('sprawl-sync-spawn-caller-')

    await expect(
      spawnManagedProcessWithCleanup(
        {
          command: 'bad\0command',
          args: [],
          cwd: process.cwd(),
          env: {},
        },
        { ephemeralDir: driverDir, ownedByDriver: true },
      ),
    ).rejects.toThrow()
    await expect(access(driverDir)).rejects.toThrow()

    await expect(
      spawnManagedProcessWithCleanup(
        {
          command: 'bad\0command',
          args: [],
          cwd: process.cwd(),
          env: {},
        },
        { ephemeralDir: callerDir, ownedByDriver: false },
      ),
    ).rejects.toThrow()
    await expect(access(callerDir)).resolves.toBeUndefined()
  })
})
