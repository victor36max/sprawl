import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createFakeNodeCli } from '../../tools/test-fake-cli'
import {
  isRecord,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
  type HarnessProfile,
} from '@/adapters/driver'
import { buildShellEnv, createShellDriver, expandShellArgs } from '@/adapters/shell'
import { runCtl } from '@/ctl'
import { createRunDirectory, SprawlStore } from '@/store/index'

const tempDirs: string[] = []
const activeHandles: AgentSessionHandle[] = []

function trackHandle(handle: AgentSessionHandle): AgentSessionHandle {
  activeHandles.push(handle)
  return handle
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createFakeScript(dir: string, name: string, source: string): Promise<string> {
  return createFakeNodeCli(dir, name, source)
}

async function collectUntil(
  iterator: AsyncIterator<AgentTurnEvent>,
  predicate: (event: AgentTurnEvent) => boolean,
): Promise<AgentTurnEvent[]> {
  const collected: AgentTurnEvent[] = []
  while (true) {
    const next = await iterator.next()
    if (next.done) {
      break
    }
    collected.push(next.value)
    if (predicate(next.value)) {
      break
    }
  }
  return collected
}

async function collectAll(iterable: AsyncIterable<AgentTurnEvent>): Promise<AgentTurnEvent[]> {
  const events: AgentTurnEvent[] = []
  for await (const event of iterable) {
    events.push(event)
  }
  return events
}

function createBaseOptions(
  workspacePath: string,
  overrides: Partial<AgentStartOptions> = {},
): AgentStartOptions {
  return {
    agentId: 'worker-shell',
    runId: 'run-303',
    workspacePath,
    systemPrompt: 'Use sprawl-ctl for board sync.',
    initialPrompt: 'Run custom exploration.',
    mcpEndpointUrl: 'http://127.0.0.1:4999/mcp',
    env: {
      SPRAWL_DB_PATH: '/tmp/sprawl/state.db',
    },
    sandbox: false,
    ...overrides,
  }
}

afterEach(async () => {
  await Promise.allSettled(activeHandles.splice(0).map((handle) => handle.stop('SIGKILL')))
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('shell template expansion & env helpers', () => {
  it('omits SPRAWL_EFFORT when profile effort or thinking is literal "default"', () => {
    const env = buildShellEnv(
      createBaseOptions('/tmp/ws'),
      {
        name: 'shell-default',
        harness: 'shell',
        command: './agent.sh',
        effort: 'default',
        thinking: 'default',
      },
      1,
      undefined,
      {},
    )
    expect(env['SPRAWL_EFFORT']).toBeUndefined()
  })

  it('interpolates template placeholders in a single pass without double-expanding user prompt values', () => {
    const expanded = expandShellArgs(
      [
        '--prompt',
        '{{prompt}}',
        '--system={{systemPrompt}}',
        '--ws',
        '{{workspace}}',
        '--meta',
        '{{runId}}/{{agentId}}/{{sessionId}}/{{model}}/{{turn}}',
      ],
      {
        prompt: 'Inspect literal {{workspace}} string',
        systemPrompt: 'Rule 1',
        workspace: '/tmp/ws',
        agentId: 'agent-9',
        runId: 'run-7',
        sessionId: 'sess-3',
        model: 'custom-v1',
        turn: '2',
      },
    )

    expect(expanded.promptInterpolated).toBe(true)
    expect(expanded.args).toEqual([
      '--prompt',
      'Inspect literal {{workspace}} string',
      '--system=Rule 1',
      '--ws',
      '/tmp/ws',
      '--meta',
      'run-7/agent-9/sess-3/custom-v1/2',
    ])
  })

  it('reports promptInterpolated=false when {{prompt}} is absent so prompt is sent via stdin', () => {
    const expanded = expandShellArgs(['--agent', '{{agentId}}'], {
      prompt: 'stdin prompt',
      systemPrompt: '',
      workspace: '/tmp/ws',
      agentId: 'agent-1',
      runId: 'run-1',
      sessionId: '',
      model: '',
      turn: '1',
    })

    expect(expanded.promptInterpolated).toBe(false)
    expect(expanded.args).toEqual(['--agent', 'agent-1'])
  })

  it('builds sprawl-ctl and shell metadata environment variables', () => {
    const env = buildShellEnv(
      createBaseOptions('/tmp/ws', { sandbox: true, ctlBinDir: '/opt/sprawl/bin' }),
      { name: 'custom', harness: 'shell', model: 'local-llm', effort: 'high' },
      2,
      'shell-sess-9',
      { PATH: '/usr/bin' },
    )

    expect(env).toMatchObject({
      PATH: `/opt/sprawl/bin${path.delimiter}/usr/bin`,
      SPRAWL_RUN_ID: 'run-303',
      SPRAWL_AGENT_ID: 'worker-shell',
      SPRAWL_DB_PATH: '/tmp/sprawl/state.db',
      SPRAWL_MCP_URL: 'http://127.0.0.1:4999/mcp',
      SPRAWL_WORKSPACE_PATH: '/tmp/ws',
      SPRAWL_SYSTEM_PROMPT: 'Use sprawl-ctl for board sync.',
      SPRAWL_SANDBOX: '1',
      SPRAWL_TURN_INDEX: '2',
      SPRAWL_SESSION_ID: 'shell-sess-9',
      SPRAWL_MODEL: 'local-llm',
      SPRAWL_EFFORT: 'high',
    })
  })
})

describe('ShellDriver integration with fake shell scripts', () => {
  it('checks availability for explicit commands and reports unconfigured default driver', async () => {
    const dir = await makeTempDir('sprawl-shell-avail-')
    const customBin = await createFakeScript(dir, 'my-agent.sh', 'console.log("ok")\n')

    const unconfigured = createShellDriver()
    expect(unconfigured.kind).toBe('shell')
    expect(await unconfigured.checkAvailable()).toEqual({
      available: false,
      reason: 'Shell driver requires an explicit command in HarnessProfile.command',
    })

    const configured = createShellDriver({ command: customBin })
    expect(await configured.checkAvailable()).toEqual({ available: true })

    const missing = createShellDriver({ command: path.join(dir, 'missing-agent.sh') })
    const res = await missing.checkAvailable()
    expect(res.available).toBe(false)
    expect(res.reason).toContain('not found')
  })

  it('rejects start() when neither profile.command nor driver default command is provided', async () => {
    const dir = await makeTempDir('sprawl-shell-nocmd-')
    const driver = createShellDriver()
    await expect(
      driver.start(createBaseOptions(dir), { name: 'broken-shell', harness: 'shell' }),
    ).rejects.toThrow('requires a non-empty command')
  })

  it('delivers prompts via stdin across multiple turns, extracts session/usage events, and propagates SPRAWL_SESSION_ID', async () => {
    const dir = await makeTempDir('sprawl-shell-stdin-')
    const ws = path.join(dir, 'ws')
    const logPath = path.join(dir, 'turns.jsonl')
    await mkdir(ws, { recursive: true })

    const fakeShell = await createFakeScript(
      dir,
      'custom-agent.mjs',
      `#!${process.execPath}
import fs from 'node:fs'

const chunks = []
process.stdin.on('data', (c) => chunks.push(c))
process.stdin.on('end', () => {
  const prompt = Buffer.concat(chunks).toString('utf8')
  const turn = process.env.SPRAWL_TURN_INDEX
  const entry = {
    args: process.argv.slice(2),
    prompt,
    env: {
      SPRAWL_RUN_ID: process.env.SPRAWL_RUN_ID,
      SPRAWL_AGENT_ID: process.env.SPRAWL_AGENT_ID,
      SPRAWL_DB_PATH: process.env.SPRAWL_DB_PATH,
      SPRAWL_MCP_URL: process.env.SPRAWL_MCP_URL,
      SPRAWL_TURN_INDEX: turn,
      SPRAWL_SESSION_ID: process.env.SPRAWL_SESSION_ID ?? null,
    },
  }
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(entry) + '\\n')

  if (turn === '1') {
    process.stdout.write(JSON.stringify({ type: 'session', sessionId: 'shell-sess-42' }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'tool_call', toolCallId: 't1', toolName: 'sprawl-ctl', toolArgs: { cmd: 'read-messages' } }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'tool_result', toolCallId: 't1', toolName: 'sprawl-ctl', toolOutput: '[]', isError: false }) + '\\n')
    process.stdout.write('Plain stdout line for: ' + prompt + '\\n')
    // Arbitrary non-sprawl JSON object must pass through as text.
    process.stdout.write(JSON.stringify({ metric: 99.5 }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'usage', tokensIn: 500, tokensOut: 40, costUsd: 0.002 }) + '\\n')
  } else {
    process.stdout.write(JSON.stringify({ type: 'text', text: 'Turn 2 got ' + prompt }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'usage', input_tokens: 200, output_tokens: 25 }) + '\\n')
  }
  process.exit(0)
})
`,
    )

    const driver = createShellDriver()
    expect(driver.supportsLiveSteer).toBe(false)
    const profile: HarnessProfile = {
      name: 'custom-stdin',
      harness: 'shell',
      command: fakeShell,
      extraArgs: ['--turn', '{{turn}}'],
    }

    const handle = trackHandle(await driver.start(createBaseOptions(ws), profile))
    expect(handle.supportsLiveSteer).toBe(false)
    expect('steer' in handle).toBe(false)
    const iterator = handle.events()[Symbol.asyncIterator]()
    const turn1 = await collectUntil(iterator, (event) => event.type === 'turn_complete')

    expect(handle.sessionId).toBe('shell-sess-42')
    expect(turn1.map((e) => e.type)).toEqual([
      'session',
      'tool_call',
      'tool_result',
      'text',
      'text',
      'usage',
      'turn_complete',
    ])
    expect(turn1[3]?.text).toBe('Plain stdout line for: Run custom exploration.\n')
    expect(turn1[4]?.text).toBe('{"metric":99.5}\n')
    expect(turn1[5]).toMatchObject({ type: 'usage', tokensIn: 500, tokensOut: 40, costUsd: 0.002 })
    expect(turn1[6]?.text).toBe('Plain stdout line for: Run custom exploration.\n{"metric":99.5}')

    await handle.sendTurn('Follow-up via stdin')
    const turn2 = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(turn2.map((e) => e.type)).toEqual(['text', 'usage', 'turn_complete'])
    expect(turn2[0]?.text).toBe('Turn 2 got Follow-up via stdin')
    expect(turn2[1]).toMatchObject({ type: 'usage', tokensIn: 200, tokensOut: 25 })

    await handle.stop()
    const exitEvents = await collectUntil(iterator, (event) => event.type === 'exit')
    expect(exitEvents).toEqual([{ type: 'exit', exitCode: 0 }])
    await expect(handle.sendTurn('after stop')).rejects.toThrow('no longer running')

    const lines = (await readFile(logPath, 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      args: ['--turn', '1'],
      prompt: 'Run custom exploration.',
      env: {
        SPRAWL_RUN_ID: 'run-303',
        SPRAWL_AGENT_ID: 'worker-shell',
        SPRAWL_DB_PATH: '/tmp/sprawl/state.db',
        SPRAWL_MCP_URL: 'http://127.0.0.1:4999/mcp',
        SPRAWL_TURN_INDEX: '1',
        SPRAWL_SESSION_ID: null,
      },
    })
    expect(JSON.parse(lines[1] ?? '')).toMatchObject({
      args: ['--turn', '2'],
      prompt: 'Follow-up via stdin',
      env: {
        SPRAWL_TURN_INDEX: '2',
        SPRAWL_SESSION_ID: 'shell-sess-42',
      },
    })
  })

  it('delivers prompts via {{prompt}} template args and closes stdin immediately', async () => {
    const dir = await makeTempDir('sprawl-shell-arg-')
    const fakeShell = await createFakeScript(
      dir,
      'arg-agent.mjs',
      `#!${process.execPath}
const pIdx = process.argv.indexOf('--prompt')
const promptArg = pIdx !== -1 ? process.argv[pIdx + 1] : ''
const chunks = []
process.stdin.on('data', (c) => chunks.push(c))
process.stdin.on('end', () => {
  console.log('ARG=' + promptArg + '|STDIN_LEN=' + Buffer.concat(chunks).length)
  process.exit(0)
})
`,
    )

    const driver = createShellDriver()
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir, { initialPrompt: 'hello arg mode' }), {
        name: 'custom-arg',
        harness: 'shell',
        command: fakeShell,
        extraArgs: ['--prompt', '{{prompt}}'],
      }),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const turn1 = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(turn1[0]?.text).toBe('ARG=hello arg mode|STDIN_LEN=0\n')
    await handle.stop()
  })

  it('surfaces structured error events and non-zero exits cleanly', async () => {
    const dir = await makeTempDir('sprawl-shell-err-')
    const fakeShell = await createFakeScript(
      dir,
      'fail-agent.mjs',
      `#!${process.execPath}
process.stdout.write(JSON.stringify({ type: 'error', message: 'tool unavailable' }) + '\\n')
process.stderr.write('shell crash details\\n')
process.exit(7)
`,
    )

    const driver = createShellDriver()
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir), {
        name: 'fail-shell',
        harness: 'shell',
        command: fakeShell,
      }),
    )

    const events = await collectAll(handle.events())
    expect(events.map((e) => e.type)).toEqual(['error', 'error', 'exit'])
    expect(events[0]?.text).toBe('tool unavailable')
    expect(events[1]).toMatchObject({
      type: 'error',
      text: 'shell crash details',
      exitCode: 7,
    })
    expect(events[2]).toEqual({ type: 'exit', exitCode: 7 })
  })

  it('kills stubborn process groups cleanly via stop() with zero orphan leaks', async () => {
    const dir = await makeTempDir('sprawl-shell-stop-')
    const pidFile = path.join(dir, 'gc.pid')
    const fakeShell = await createFakeScript(
      dir,
      'stubborn-shell.mjs',
      `#!${process.execPath}
import { spawn } from 'node:child_process'
import fs from 'node:fs'
process.on('SIGTERM', () => {})
const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid))
process.stdout.write(JSON.stringify({ type: 'session', sessionId: 'shell-stubborn' }) + '\\n')
setInterval(() => {}, 1000)
`,
    )

    const driver = createShellDriver()
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir, { stopGraceMs: 120 }), {
        name: 'stubborn-shell',
        harness: 'shell',
        command: fakeShell,
      }),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const started = await collectUntil(iterator, (event) => event.type === 'session')
    expect(started[0]?.sessionId).toBe('shell-stubborn')

    const gcPid = Number.parseInt(await readFile(pidFile, 'utf8'), 10)
    expect(Number.isFinite(gcPid)).toBe(true)

    await handle.stop()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(() => process.kill(gcPid, 0)).toThrow()
  })

  it('reaps surviving grandchildren from an exit-0 turn before emitting turn_complete', async () => {
    const dir = await makeTempDir('sprawl-shell-turn-gc-')
    const pidFile = path.join(dir, 'turn-gc.pid')
    const fakeShell = await createFakeScript(
      dir,
      'turn-gc-shell.mjs',
      `#!${process.execPath}
import { spawn } from 'node:child_process'
import fs from 'node:fs'
process.stdin.resume()
process.stdin.on('end', () => {
  const gc = spawn(
    process.execPath,
    ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
    { stdio: 'ignore' },
  )
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid))
  console.log('shell turn finished')
  process.exit(0)
})
`,
    )

    const driver = createShellDriver()
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir, { stopGraceMs: 120 }), {
        name: 'turn-gc-shell',
        harness: 'shell',
        command: fakeShell,
      }),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const turn1 = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(turn1.find((e) => e.type === 'turn_complete')?.text).toBe('shell turn finished')

    // Even before handle.stop() is called, the grandchild spawned during the exit-0 turn must already be reaped.
    const gcPid = Number.parseInt(await readFile(pidFile, 'utf8'), 10)
    expect(Number.isFinite(gcPid)).toBe(true)
    expect(() => process.kill(gcPid, 0)).toThrow()

    await handle.stop()
  })

  it('serializes back-to-back sendTurn calls without overlapping shell processes', async () => {
    const dir = await makeTempDir('sprawl-shell-serial-')
    const orderLog = path.join(dir, 'order.log')
    const fakeShell = await createFakeScript(
      dir,
      'serial-shell.mjs',
      `#!${process.execPath}
import fs from 'node:fs'
const chunks = []
process.stdin.on('data', (c) => chunks.push(c))
process.stdin.on('end', () => {
  const prompt = Buffer.concat(chunks).toString('utf8').trim()
  fs.appendFileSync(${JSON.stringify(orderLog)}, 'start:' + prompt + '\\n')
  setTimeout(() => {
    console.log(prompt)
    fs.appendFileSync(${JSON.stringify(orderLog)}, 'end:' + prompt + '\\n')
    process.exit(0)
  }, 40)
})
`,
    )

    const driver = createShellDriver()
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir, { initialPrompt: 'S1' }), {
        name: 'serial-shell',
        harness: 'shell',
        command: fakeShell,
      }),
    )

    await Promise.all([handle.sendTurn('S2'), handle.sendTurn('S3')])

    const iterator = handle.events()[Symbol.asyncIterator]()
    const turns: string[] = []
    for (let i = 0; i < 3; i += 1) {
      const batch = await collectUntil(iterator, (event) => event.type === 'turn_complete')
      const complete = batch.find((e) => e.type === 'turn_complete')
      if (complete?.text !== undefined) {
        turns.push(complete.text)
      }
    }
    expect(turns).toEqual(['S1', 'S2', 'S3'])

    await handle.stop()
    const orderLines = (await readFile(orderLog, 'utf8')).trim().split('\n')
    expect(orderLines).toEqual(['start:S1', 'end:S1', 'start:S2', 'end:S2', 'start:S3', 'end:S3'])
  })

  it('auto-injects SPRAWL_DB_PATH and ctlBinDir on PATH for end-to-end sprawl-ctl compatibility', async () => {
    const dir = await makeTempDir('sprawl-shell-ctl-')
    const binDir = path.join(dir, 'bin')
    const ws = path.join(dir, 'ws')
    await mkdir(binDir, { recursive: true })
    await mkdir(ws, { recursive: true })

    const runDirObj = createRunDirectory('run-ctl-e2e', { baseDir: dir })
    const dbPath = runDirObj.stateDbPath
    const store = SprawlStore.openForRunDir(runDirObj)
    const { run, channels } = store.createRun({
      id: 'run-ctl-e2e',
      prompt: 'Verify shell sprawl-ctl env injection',
      mode: 'non-repo',
      rootPath: ws,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    const agent = store.createAgent({
      id: 'agent-ctl-e2e',
      runId: run.id,
      depth: 0,
      hypothesis: 'Shell integration test',
      angle: 'Verify sprawl-ctl PATH and SPRAWL_DB_PATH',
      profileName: 'custom-shell',
      harness: 'shell',
      status: 'running',
      workspacePath: ws,
      scopedChannelId: channels.rootScoped.id,
    })
    store.close()

    // Create a sprawl-ctl shim in binDir to verify PATH resolution + env var delivery.
    const ctlOutputPath = path.join(dir, 'ctl-env.json')
    await createFakeScript(
      binDir,
      'sprawl-ctl',
      `#!${process.execPath}
import fs from 'node:fs'
fs.writeFileSync(${JSON.stringify(ctlOutputPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  SPRAWL_RUN_ID: process.env.SPRAWL_RUN_ID,
  SPRAWL_AGENT_ID: process.env.SPRAWL_AGENT_ID,
  SPRAWL_DB_PATH: process.env.SPRAWL_DB_PATH,
  SPRAWL_MCP_URL: process.env.SPRAWL_MCP_URL,
}))
console.log(JSON.stringify({ ok: true }))
`,
    )

    const shellAgent = await createFakeScript(
      dir,
      'ctl-caller.mjs',
      `import { execFileSync, spawnSync } from 'node:child_process'
const args = ['post-message', '--channel', 'findings', '--body', 'hello from shell', '--json']
if (process.platform === 'win32') {
  const cmdLine = '"' + ['"sprawl-ctl.cmd"', ...args.map((a) => '"' + a + '"')].join(' ') + '"'
  const res = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
    stdio: 'inherit',
    env: process.env,
    windowsVerbatimArguments: true,
  })
  if (res.status !== 0) process.exit(res.status ?? 1)
} else {
  execFileSync('sprawl-ctl', args, { stdio: 'inherit', env: process.env })
}
`,
    )

    const driver = createShellDriver()
    const handle = trackHandle(
      await driver.start(
        createBaseOptions(ws, {
          runId: run.id,
          agentId: agent.id,
          runDir: runDirObj.runDir,
          ctlBinDir: binDir,
          env: {},
        }),
        {
          name: 'custom-shell',
          harness: 'shell',
          command: shellAgent,
        },
      ),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    await collectUntil(iterator, (event) => event.type === 'turn_complete')
    await handle.stop()

    const capturedEnv: unknown = JSON.parse(await readFile(ctlOutputPath, 'utf8'))
    expect(capturedEnv).toEqual({
      argv: ['post-message', '--channel', 'findings', '--body', 'hello from shell', '--json'],
      SPRAWL_RUN_ID: run.id,
      SPRAWL_AGENT_ID: agent.id,
      SPRAWL_DB_PATH: dbPath,
      SPRAWL_MCP_URL: 'http://127.0.0.1:4999/mcp',
    })
    expect(isRecord(capturedEnv)).toBe(true)
    if (!isRecord(capturedEnv)) {
      throw new Error('Expected captured sprawl-ctl env to be an object')
    }

    // Also run the real runCtl() with that exact injected environment against SQLite WAL.
    const ctlEnv = {
      SPRAWL_RUN_ID: String(capturedEnv['SPRAWL_RUN_ID']),
      SPRAWL_AGENT_ID: String(capturedEnv['SPRAWL_AGENT_ID']),
      SPRAWL_DB_PATH: String(capturedEnv['SPRAWL_DB_PATH']),
    }
    const ctlResult = await runCtl(
      ['post-message', '--channel', 'findings', '--body', 'verified via real sprawl-ctl', '--json'],
      { env: ctlEnv },
    )
    expect(ctlResult.exitCode).toBe(0)
    const readResult = await runCtl(['read-messages', '--channel', 'findings', '--all', '--json'], {
      env: ctlEnv,
    })
    expect(readResult.exitCode).toBe(0)
    expect(readResult.stdout).toContain('verified via real sprawl-ctl')
  })

  it('locates shell commands when probe env uses mixed-case Path', async () => {
    const dir = await makeTempDir('sprawl-shell-mixed-path-')
    await createFakeScript(dir, 'custom-shell-agent', 'console.log("ok")\n')
    const driver = createShellDriver({
      command: 'custom-shell-agent',
      env: { Path: dir },
    })
    expect(await driver.checkAvailable()).toEqual({ available: true })
  })

  it('supports clean interrupt() preserving SPRAWL_SESSION_ID for the next sendTurn()', async () => {
    const dir = await makeTempDir('sprawl-shell-interrupt-')
    const fakeShell = await createFakeScript(
      dir,
      'fake-shell-interrupt.mjs',
      `#!${process.execPath}
const chunks = []
process.stdin.on('data', (c) => chunks.push(c))
process.stdin.on('end', () => {
  const prompt = Buffer.concat(chunks).toString('utf8').trim()
  if (prompt === 'hang-shell') {
    process.stdout.write(JSON.stringify({ type: 'session', sessionId: 'shell-sess-int-1' }) + '\\n')
    setInterval(() => {}, 1000)
    return
  }
  process.stdout.write(JSON.stringify({ type: 'text', text: (process.env.SPRAWL_SESSION_ID ?? 'none') + ':' + prompt }) + '\\n')
  process.exit(0)
})
`,
    )

    const driver = createShellDriver({ command: fakeShell })
    const handle = trackHandle(
      await driver.start(
        createBaseOptions(dir, { initialPrompt: 'hang-shell', stopGraceMs: 250 }),
        { name: 'shell-int', harness: 'shell', command: fakeShell },
      ),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const started = await collectUntil(iterator, (event) => event.type === 'session')
    expect(started[0]?.sessionId).toBe('shell-sess-int-1')

    await handle.interrupt?.()
    expect(handle.sessionId).toBe('shell-sess-int-1')

    await handle.sendTurn('redirect shell')
    const resumed = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(resumed.some((e) => e.type === 'error')).toBe(false)
    expect(resumed.some((e) => e.type === 'exit')).toBe(false)
    expect(resumed.find((e) => e.type === 'turn_complete')?.text).toBe(
      'shell-sess-int-1:redirect shell',
    )

    await handle.stop()
  })
})
