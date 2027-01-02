import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { autoUpdate, type AutoUpdateOptions } from 'cli-ota'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  buildAutoUpdateOptions,
  CLI_OTA_BUSY_CODE,
  CLI_OTA_BUSY_MESSAGE,
  isAutoUpdateDisabledByEnv,
  runEntryAutoUpdate,
  shouldAutoCheckUpdate,
  shouldEnableAutoUpdateForArgv,
  STANDALONE_VERIFY_ARGS,
  UPDATE_CHECK_INTERVAL_MS,
} from './auto'
import { createTuiUpdatePoller } from './poller'
import { formatReloadHandoffMessage } from './process'
import { SPRAWL_OTA_PUBLIC_KEY } from './public-key'
import {
  hasActiveCliOtaWorker,
  hasOtherLiveCliOtaSessions,
  isProcessPidAlive,
  readCliOtaState,
  resolveOtaCacheDir,
  resolveOtaInstallDir,
  resolveOtaStatePath,
} from './state'

const SessionReadySchema = z.object({
  pid: z.number().int().positive(),
  res: z.object({
    status: z.string(),
    statePath: z.string().optional(),
  }),
})

async function waitUntil(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error('Timed out waiting for cli-ota lifecycle condition')
}

function signalProcessOrGroup(pid: number, signal: NodeJS.Signals, processGroup: boolean): void {
  if (processGroup) {
    try {
      process.kill(-pid, signal)
      return
    } catch {
      // Fall back to signaling the PID directly if it is not a process-group leader.
    }
  }
  try {
    process.kill(pid, signal)
  } catch {
    // Process already exited.
  }
}

async function terminatePidGracefully(
  pid: number,
  options: { readonly graceMs?: number; readonly processGroup?: boolean } = {},
): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || !isProcessPidAlive(pid)) {
    return
  }
  const graceMs = options.graceMs ?? 500
  const processGroup = options.processGroup ?? false
  signalProcessOrGroup(pid, 'SIGTERM', processGroup)
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    if (!isProcessPidAlive(pid)) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  if (isProcessPidAlive(pid)) {
    signalProcessOrGroup(pid, 'SIGKILL', processGroup)
    const killDeadline = Date.now() + 500
    while (Date.now() < killDeadline && isProcessPidAlive(pid)) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
}

async function terminateChildGracefully(child: ChildProcess, graceMs = 500): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return
  }
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve())
  })
  try {
    child.kill('SIGTERM')
  } catch {
    return
  }
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, graceMs))])
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL')
    } catch {
      return
    }
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 500))])
  }
}

function collectWorkerPids(installDir: string): number[] {
  const workerDir = path.join(installDir, 'worker')
  if (!existsSync(workerDir)) {
    return []
  }
  const pids = new Set<number>()
  for (const name of readdirSync(workerDir)) {
    const [phase, pidRaw, managerRaw] = name.split('-')
    if (phase !== 'active' && phase !== 'commit') {
      continue
    }
    const pid = Number(pidRaw)
    if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) {
      pids.add(pid)
    }
    if (phase === 'commit' && managerRaw !== undefined && managerRaw.length > 0) {
      const managerPid = Number(managerRaw)
      if (Number.isSafeInteger(managerPid) && managerPid > 0 && managerPid !== process.pid) {
        pids.add(managerPid)
      }
    }
  }
  return [...pids]
}

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sprawl-auto-test-'))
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

describe('updater/auto', () => {
  it('evaluates env opt-outs (SPRAWL_NO_AUTO_UPDATE, CLI_OTA_DISABLE, CI) and argv eligibility accurately', () => {
    expect(isAutoUpdateDisabledByEnv({})).toBe(false)
    expect(isAutoUpdateDisabledByEnv({ SPRAWL_NO_AUTO_UPDATE: '1' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ SPRAWL_NO_AUTO_UPDATE: 'true' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ SPRAWL_NO_AUTO_UPDATE: 'on' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ CLI_OTA_DISABLE: '1' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ CLI_OTA_DISABLE: 'yes' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ CLI_OTA_DISABLE: 'on' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ CI: 'true' })).toBe(true)
    expect(isAutoUpdateDisabledByEnv({ CI: 'github' })).toBe(true)
    expect(
      isAutoUpdateDisabledByEnv({
        CI: '0',
        CLI_OTA_DISABLE: 'false',
        SPRAWL_NO_AUTO_UPDATE: 'FALSE',
      }),
    ).toBe(false)
    expect(isAutoUpdateDisabledByEnv({ CI: '', CLI_OTA_DISABLE: '   ' })).toBe(false)

    // Eligible interactive foreground launches (Launcher, direct prompt, direct-run flags, run, resume)
    for (const argv of [
      [],
      ['--theme', 'dark'],
      ['--theme=light'],
      ['Why did checkout double-charge?'],
      ['Fix', 'the', 'flaky', 'login', 'test'],
      ['-n', '3', 'Why did checkout double-charge?'],
      ['--model', 'agy=opus', 'Why did checkout double-charge?'],
      ['--pool', 'agy', 'pi', 'Why did checkout double-charge?'],
      ['--pool=agy,pi', '--output', './out', 'Why did checkout double-charge?'],
      ['--max-depth', '2', '--max-agents=12', '--thinking', 'agy=high', 'Fix bug'],
      ['--workspace-mode', 'worktree', '--sandbox', 'Fix bug'],
      ['--theme', 'dark', 'Fix', 'the', 'bug'],
      ['--', '-weird prompt'],
      ['--', '--headless', 'prompt'],
      ['run', 'Investigate bug'],
      ['run', 'Investigate --headless bug'],
      ['resume', 'run-123'],
      ['resume', 'run-123', '--follow-up', 'Continue'],
      ['run', 'Prompt', '--headless', '--no-headless'],
    ]) {
      expect(
        shouldEnableAutoUpdateForArgv('cli', argv, {
          env: {},
          isTty: true,
          channel: 'standalone',
          platform: 'darwin',
        }),
      ).toBe(true)
    }

    // Quiet / helper / machine / invalid invocations must pass enabled: false
    for (const argv of [
      ['ctl', 'post-message'],
      ['status'],
      ['status', '--json'],
      ['inspect', 'run-1'],
      ['update'],
      ['update', '--check'],
      ['doctor'],
      ['--version'],
      ['-v'],
      ['--help'],
      ['-h'],
      ['--headless'],
      ['--theme', 'dark', 'status'],
      ['--theme', 'invalid'],
      ['Why did checkout double-charge?', '--headless'],
      ['--headless', '--output', './out', 'Audit memory leaks'],
      ['-n', '3', 'Fix bug', '--json'],
      ['Fix bug', '--format', 'text'],
      ['Fix bug', '--help'],
      ['run', 'Prompt', '--headless'],
      ['run', 'Prompt', '--headless=true'],
      ['run', 'Prompt', '--json'],
      ['run', 'Prompt', '--format', 'json'],
      ['run', 'Prompt', '--format=text'],
      ['resume', 'run-123', '--follow-up', 'Continue', '--headless'],
      ['--unknown-flag'],
      ['--unknown-flag', 'Fix bug'],
      ['--add-agents', '3', 'Fix bug'],
      ['--follow-up', 'Continue'],
      ['run', 'Fix bug', '--follow-up', 'Continue'],
      ['--'],
      ['-n', '3'],
      ['--pool', 'agy'],
      ['   '],
    ]) {
      expect(
        shouldEnableAutoUpdateForArgv('cli', argv, {
          env: {},
          isTty: true,
          channel: 'npm',
          platform: 'linux',
        }),
      ).toBe(false)
    }

    // sprawl-ctl entry always passes enabled: false
    expect(
      shouldEnableAutoUpdateForArgv('ctl', [], {
        env: {},
        isTty: true,
        channel: 'npm',
        platform: 'linux',
      }),
    ).toBe(false)

    // Non-TTY, env opt-out, non-updatable channels, and Windows standalone all disable scheduling
    expect(
      shouldEnableAutoUpdateForArgv('cli', ['run', 'Prompt'], {
        env: {},
        isTty: false,
        channel: 'standalone',
        platform: 'linux',
      }),
    ).toBe(false)
    expect(
      shouldEnableAutoUpdateForArgv('cli', ['run', 'Prompt'], {
        env: { CI: '1' },
        isTty: true,
        channel: 'standalone',
        platform: 'linux',
      }),
    ).toBe(false)
    expect(
      shouldAutoCheckUpdate({
        env: {},
        isTty: true,
        channel: 'standalone',
        platform: 'win32',
      }),
    ).toBe(false)
    for (const channel of ['dev', 'ephemeral', 'unknown'] as const) {
      expect(
        shouldEnableAutoUpdateForArgv('cli', [], {
          env: {},
          isTty: true,
          channel,
          platform: 'darwin',
        }),
      ).toBe(false)
    }
  })

  it('builds exact AutoUpdateOptions with verifyArgs for standalone, allowPackageManager ONLY for npm/bun/pnpm, shared cacheDir, and optional publicKey', () => {
    const homeDir = '/tmp/sprawl-home'
    const expectedCacheDir = resolveOtaCacheDir(homeDir)

    const standaloneDefaultKeyOpts = buildAutoUpdateOptions({
      entry: 'cli',
      argv: ['run', 'Solve problem'],
      currentVersion: '0.34.3',
      homeDir,
      env: {},
      isTty: true,
      platform: 'linux',
      arch: 'x64',
      channelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
    })
    expect(standaloneDefaultKeyOpts.publicKey).toBe(SPRAWL_OTA_PUBLIC_KEY)
    expect(standaloneDefaultKeyOpts.allowPackageManager).toBeUndefined()

    const standaloneOpts = buildAutoUpdateOptions({
      entry: 'cli',
      argv: ['run', 'Solve problem'],
      currentVersion: '0.34.3',
      homeDir,
      env: {},
      isTty: true,
      platform: 'linux',
      arch: 'x64',
      channelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      publicKey: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAtest\n-----END PUBLIC KEY-----',
    })
    expect(standaloneOpts).toEqual({
      repo: 'victor36max/sprawl',
      packageName: 'sprawl',
      binaryName: 'sprawl',
      currentVersion: '0.34.3',
      channel: 'standalone',
      binaryPath: '/usr/local/bin/sprawl',
      verifyArgs: [...STANDALONE_VERIFY_ARGS],
      publicKey: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAtest\n-----END PUBLIC KEY-----\n',
      platform: 'linux',
      arch: 'x64',
      cacheDir: expectedCacheDir,
      intervalMs: UPDATE_CHECK_INTERVAL_MS,
      enabled: true,
    })
    expect(standaloneOpts.allowPackageManager).toBeUndefined()

    // Global npm/bun/pnpm opt into allowPackageManager, even on ctl (enabled: false)
    for (const pm of ['npm', 'bun', 'pnpm'] as const) {
      const pmOpts = buildAutoUpdateOptions({
        entry: 'ctl',
        argv: ['post-message'],
        currentVersion: '0.34.3',
        homeDir,
        env: {},
        isTty: false,
        platform: 'darwin',
        arch: 'arm64',
        channelInfo: { channel: pm },
      })
      expect(pmOpts.channel).toBe(pm)
      expect(pmOpts.allowPackageManager).toBe(true)
      expect(pmOpts.verifyArgs).toBeUndefined()
      expect(pmOpts.publicKey).toBeUndefined()
      expect(pmOpts.enabled).toBe(false)
      expect(pmOpts.cacheDir).toBe(expectedCacheDir)
    }

    // unknown / dev / ephemeral never set allowPackageManager or verifyArgs
    for (const nonUpdatable of ['unknown', 'dev', 'ephemeral'] as const) {
      const opts = buildAutoUpdateOptions({
        entry: 'cli',
        argv: [],
        currentVersion: '0.34.3',
        homeDir,
        env: {},
        isTty: true,
        platform: 'darwin',
        arch: 'arm64',
        channelInfo: { channel: nonUpdatable },
      })
      expect(opts.allowPackageManager).toBeUndefined()
      expect(opts.verifyArgs).toBeUndefined()
      expect(opts.enabled).toBe(false)
    }
  })

  it('registers sessions in cli-ota cacheDir and surfaces CLI_OTA_BUSY cleanly without dispatching', async () => {
    if (process.platform === 'win32') {
      return
    }
    const dir = makeTempDir()
    const homeDir = path.join(dir, 'home')
    const binPath = path.join(dir, 'sprawl')
    writeFileSync(binPath, '#!/bin/sh\necho "sprawl 0.34.3"\n', 'utf8')
    chmodSync(binPath, 0o755)

    // 1. Real cli-ota autoUpdate with enabled: false registers a session in ~/.sprawl/ota-cache/<id>
    const ready = await runEntryAutoUpdate({
      entry: 'ctl',
      argv: ['--version'],
      currentVersion: '0.34.3',
      homeDir,
      env: {},
      isTty: false,
      channelInfo: { channel: 'standalone', binaryPath: binPath },
      autoUpdateFn: autoUpdate,
    })

    expect(ready.kind).toBe('ready')
    if (ready.kind !== 'ready') {
      throw new Error('Expected ready outcome')
    }
    expect(ready.result.status).toBe('skipped')
    expect(ready.result.reason).toBe('disabled')

    const expectedInstallDir = resolveOtaInstallDir(
      { channel: 'standalone', binaryPath: binPath },
      { homeDir },
    )
    const expectedStatePath = resolveOtaStatePath(
      { channel: 'standalone', binaryPath: binPath },
      { homeDir },
    )
    expect(ready.statePath).toBe(expectedStatePath)
    expect(expectedInstallDir).not.toBeNull()
    const files = readdirSync(expectedInstallDir!)
    expect(files.some((entry) => entry.startsWith(`session-${String(process.pid)}-`))).toBe(true)

    // 2. Simulate an active commit phase worker marker in the same cli-ota installDir -> real CLI_OTA_BUSY!
    const workerDir = path.join(expectedInstallDir!, 'worker')
    mkdirSync(workerDir, { recursive: true, mode: 0o700 })
    writeFileSync(
      path.join(
        workerDir,
        `commit-${String(process.pid)}--launch-1-00000000-0000-0000-0000-000000000000`,
      ),
      '',
      'utf8',
    )

    const busy = await runEntryAutoUpdate({
      entry: 'cli',
      argv: ['status'],
      currentVersion: '0.34.3',
      homeDir,
      env: {},
      isTty: false,
      channelInfo: { channel: 'standalone', binaryPath: binPath },
      autoUpdateFn: autoUpdate,
    })
    expect(busy).toEqual({
      kind: 'busy',
      message: CLI_OTA_BUSY_MESSAGE,
      channelInfo: { channel: 'standalone', binaryPath: binPath },
    })

    // 3. Injected CLI_OTA_BUSY error and non-busy error resilience
    const capturedOptions: AutoUpdateOptions[] = []
    const busyInjected = await runEntryAutoUpdate({
      entry: 'cli',
      argv: ['run', 'Test'],
      currentVersion: '0.34.3',
      homeDir,
      env: {},
      isTty: true,
      channelInfo: { channel: 'npm' },
      autoUpdateFn: async (opts) => {
        capturedOptions.push(opts)
        const err = new Error('Installation is being updated') as Error & { code?: string }
        err.code = CLI_OTA_BUSY_CODE
        throw err
      },
    })
    expect(busyInjected.kind).toBe('busy')
    expect(capturedOptions[0]?.enabled).toBe(true)
    expect(capturedOptions[0]?.allowPackageManager).toBe(true)

    const fallback = await runEntryAutoUpdate({
      entry: 'cli',
      argv: ['status'],
      currentVersion: '0.34.3',
      homeDir,
      env: {},
      isTty: false,
      channelInfo: { channel: 'npm' },
      autoUpdateFn: async () => {
        throw new Error('unexpected error')
      },
    })
    expect(fallback.kind).toBe('ready')
    if (fallback.kind === 'ready') {
      expect(fallback.result).toEqual({ status: 'skipped', reason: 'unavailable' })
    }
  })

  it('lets a real waiting detached cli-ota worker commit immediately when a foreground session exits on U reload', async () => {
    if (process.platform === 'win32') {
      return
    }
    const dir = makeTempDir()
    const cacheDir = path.join(dir, 'ota-cache')
    const binPath = path.join(dir, 'sprawl')
    const readyFile = path.join(dir, 'session-ready.json')
    const assetName = `sprawl-${process.platform}-${process.arch}`
    const oldPayload = '#!/bin/sh\necho "sprawl 0.34.3"\n'
    const newPayload = '#!/bin/sh\necho "sprawl 0.35.0"\n'
    const newSha = createHash('sha256').update(newPayload).digest('hex')
    const manifest = `${newSha}  ${assetName}\n`

    writeFileSync(binPath, oldPayload, 'utf8')
    chmodSync(binPath, 0o755)

    const cliOtaUrl = pathToFileURL(path.resolve('node_modules/cli-ota/src/index.js')).href
    const entryScript = path.join(dir, 'session-entry.mjs')
    writeFileSync(
      entryScript,
      `import { writeFileSync } from 'node:fs'
import { autoUpdate } from ${JSON.stringify(cliOtaUrl)}

const assetName = ${JSON.stringify(assetName)}
const manifest = ${JSON.stringify(manifest)}
const newPayload = ${JSON.stringify(newPayload)}

const fetchImpl = async (input) => {
  const url = typeof input === 'string' ? input : input.href
  if (url === 'https://github.com/victor36max/sprawl/releases/latest') {
    return new Response(null, {
      status: 302,
      headers: { location: 'https://github.com/victor36max/sprawl/releases/tag/v0.35.0' },
    })
  }
  if (url === 'https://github.com/victor36max/sprawl/releases/download/v0.35.0/SHA256SUMS.txt') {
    return new Response(manifest, { status: 200 })
  }
  if (url === 'https://github.com/victor36max/sprawl/releases/download/v0.35.0/' + assetName) {
    return new Response(newPayload, { status: 200 })
  }
  return new Response('not found', { status: 404 })
}

const res = await autoUpdate({
  repo: 'victor36max/sprawl',
  packageName: 'sprawl',
  binaryName: 'sprawl',
  currentVersion: '0.34.3',
  channel: 'standalone',
  binaryPath: ${JSON.stringify(binPath)},
  verifyArgs: ['--version'],
  cacheDir: ${JSON.stringify(cacheDir)},
  intervalMs: 0,
  enabled: true,
  fetchImpl,
})

writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, res }), 'utf8')
process.stdin.resume()
process.stdin.once('data', () => {
  process.exit(0)
})
process.stdin.once('end', () => {
  process.exit(0)
})
`,
      'utf8',
    )

    const childEnv = { ...process.env }
    delete childEnv['CI']
    delete childEnv['CLI_OTA_DISABLE']
    delete childEnv['CLI_OTA_WORKER']
    delete childEnv['CLI_OTA_VERIFY']
    delete childEnv['SPRAWL_NO_AUTO_UPDATE']

    const child = spawn(process.execPath, [entryScript], {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const channelInfo = { channel: 'standalone' as const, binaryPath: binPath }
    const installDir = resolveOtaInstallDir(channelInfo, { cacheDir })!
    const statePath = resolveOtaStatePath(channelInfo, { cacheDir })!

    try {
      await waitUntil(() => existsSync(readyFile))
      const ready = SessionReadySchema.parse(JSON.parse(readFileSync(readyFile, 'utf8')))
      expect(ready.res.status).toBe('scheduled')
      expect(ready.res.statePath).toBe(statePath)

      // Detached worker is active and waiting in idle() while the foreground session holds its lease
      await waitUntil(() => {
        const workerDir = path.join(installDir, 'worker')
        if (!existsSync(workerDir)) {
          return false
        }
        return readdirSync(workerDir).some((entry) => entry.startsWith('active-'))
      })
      expect(hasActiveCliOtaWorker(installDir)).toBe(true)
      expect(hasOtherLiveCliOtaSessions(installDir, { currentPid: process.pid })).toBe(true)
      // Binary MUST remain on 0.34.3 while foreground session is still open
      expect(readFileSync(binPath, 'utf8')).toBe(oldPayload)

      // Open-TUI poller detects the waiting detached worker + newer version and enables U reload
      const poller = createTuiUpdatePoller({
        currentVersion: '0.34.3',
        cacheDir,
        statePath,
        env: {},
        isTty: true,
        command: 'run',
        channelInfo,
        pollIntervalMs: 0,
        fetchImpl: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://github.com/victor36max/sprawl/releases/tag/v0.35.0' },
          }),
      })
      try {
        const notice = await poller.pollNow()
        expect(notice).toEqual({
          kind: 'staged',
          version: '0.35.0',
          channel: 'standalone',
          waitingWorker: true,
        })
      } finally {
        await poller.stop()
      }

      const handoff = formatReloadHandoffMessage({
        target: 'run',
        runId: 'run-ota-e2e',
        version: '0.35.0',
        waitingWorker: true,
        alreadyInstalled: false,
      })
      expect(handoff).toContain('sprawl resume run-ota-e2e')

      // Simulate pressing U: foreground session exits cleanly, releasing its session-* lease
      const exitPromise = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code))
      })
      child.stdin.write('U')
      child.stdin.end()
      expect(await exitPromise).toBe(0)

      // Waiting detached cli-ota worker immediately commits the atomic swap and writes result.json!
      await waitUntil(
        () => readCliOtaState(statePath).status === 'updated' && !hasActiveCliOtaWorker(installDir),
      )

      expect(readFileSync(binPath, 'utf8')).toBe(newPayload)
      expect(readFileSync(`${binPath}.ota.bak`, 'utf8')).toBe(oldPayload)
      expect(readCliOtaState(statePath)).toMatchObject({
        status: 'updated',
        latestVersion: '0.35.0',
      })
      expect(hasOtherLiveCliOtaSessions(installDir, { currentPid: process.pid })).toBe(false)
      expect(hasActiveCliOtaWorker(installDir)).toBe(false)
    } finally {
      await terminateChildGracefully(child)
      for (const workerPid of collectWorkerPids(installDir)) {
        await terminatePidGracefully(workerPid, { processGroup: true })
      }
    }
  }, 15_000)
})
