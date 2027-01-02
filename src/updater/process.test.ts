import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  formatReloadHandoffMessage,
  resolvePackageManagerSpawnPlan,
  runPackageManagerCommand,
} from './process'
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

  it('formats crisp session-releasing reload handoff messages for Launcher and Run TUI', () => {
    expect(
      formatReloadHandoffMessage({
        target: 'run',
        runId: 'run-1',
        version: '0.35.0',
        waitingWorker: true,
        alreadyInstalled: false,
      }),
    ).toBe(
      'Paused run run-1 so the background updater can finish installing sprawl v0.35.0.\nResume on the updated version:\n  sprawl resume run-1\n',
    )

    expect(
      formatReloadHandoffMessage({
        target: 'run',
        runId: 'run-2',
        runTerminal: true,
        version: '0.35.0',
        waitingWorker: false,
        alreadyInstalled: true,
      }),
    ).toBe(
      'Exiting run run-2 to reload sprawl v0.35.0.\nReopen on the updated version:\n  sprawl resume run-2\n',
    )

    expect(
      formatReloadHandoffMessage({
        target: 'run',
        runId: 'run-3',
        version: '0.35.0',
        waitingWorker: false,
        alreadyInstalled: false,
      }),
    ).toBe(
      'Paused run run-3 to update sprawl v0.35.0.\nInstall and resume on the updated version:\n  sprawl update && sprawl resume run-3\n',
    )

    expect(
      formatReloadHandoffMessage({
        target: 'launcher',
        version: '0.35.0',
        waitingWorker: true,
        alreadyInstalled: false,
      }),
    ).toBe(
      'Exiting sprawl so the background updater can finish installing v0.35.0.\nRestart on the updated version:\n  sprawl\n',
    )

    expect(
      formatReloadHandoffMessage({
        target: 'launcher',
        version: '0.35.0',
        waitingWorker: false,
        alreadyInstalled: true,
      }),
    ).toBe('sprawl v0.35.0 is ready.\nRestart on the updated version:\n  sprawl\n')

    expect(
      formatReloadHandoffMessage({
        target: 'launcher',
        version: '0.35.0',
        waitingWorker: false,
        alreadyInstalled: false,
      }),
    ).toBe(
      'sprawl v0.35.0 is available.\nInstall and restart on the updated version:\n  sprawl update && sprawl\n',
    )
  })

  it('resolves Windows .cmd shims via buildSpawnPlan for npm and pnpm updates', () => {
    const dir = makeTempDir()
    const nodeExe = path.join(dir, 'node.exe')
    writeFileSync(nodeExe, '', 'utf8')

    // 1. Standard npm-style .cmd shim for npm -> unwrapped directly to node.exe + npm-cli.js
    const npmCli = path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    mkdirSync(path.dirname(npmCli), { recursive: true })
    writeFileSync(npmCli, 'console.log("npm")\n', 'utf8')
    const npmCmd = path.join(dir, 'npm.cmd')
    writeFileSync(
      npmCmd,
      [
        '@ECHO off',
        'GOTO start',
        ':find_dp0',
        'SET dp0=%~dp0',
        'EXIT /b',
        ':start',
        'SETLOCAL',
        'CALL :find_dp0',
        'SET "_prog=%dp0%\\node.exe"',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\node_modules\\npm\\bin\\npm-cli.js" %*',
      ].join('\r\n'),
      'utf8',
    )

    const winEnv = {
      PATH: dir,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    }

    const npmPlan = resolvePackageManagerSpawnPlan(['npm', 'install', '-g', 'sprawl@0.34.0'], {
      env: winEnv,
      platform: 'win32',
      pathDelimiter: ';',
    })
    expect(npmPlan.unwrappedFromBatch).toBe(true)
    expect(npmPlan.usedCmdExe).toBe(false)
    expect(npmPlan.command).toBe(nodeExe)
    expect(npmPlan.args).toEqual([npmCli, 'install', '-g', 'sprawl@0.34.0'])

    // 2. Non-unwrappable custom pnpm.cmd shim -> safely routed through cmd.exe /d /s /c with verbatim args
    const pnpmCmd = path.join(dir, 'pnpm.cmd')
    writeFileSync(pnpmCmd, '@echo off\r\ncall "%~dp0custom-pnpm.exe" %*\r\n', 'utf8')
    const pnpmPlan = resolvePackageManagerSpawnPlan(['pnpm', 'add', '-g', 'sprawl@0.34.0'], {
      env: winEnv,
      platform: 'win32',
      pathDelimiter: ';',
    })
    expect(pnpmPlan.usedCmdExe).toBe(true)
    expect(pnpmPlan.windowsVerbatimArguments).toBe(true)
    expect(pnpmPlan.command).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(pnpmPlan.args.slice(0, 3)).toEqual(['/d', '/s', '/c'])
    expect(pnpmPlan.args[3]).toContain('pnpm.cmd')
    expect(pnpmPlan.args[3]).toContain('sprawl@0.34.0')
  })
})
