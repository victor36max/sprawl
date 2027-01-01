import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildCodexArgs, createCodexDriver, formatCodexPrompt } from '@/adapters/codex'
import {
  isRecord,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
  type HarnessProfile,
} from '@/adapters/driver'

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
  const filePath = path.join(dir, name)
  await writeFile(filePath, source, 'utf8')
  await chmod(filePath, 0o755)
  return filePath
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
    agentId: 'worker-codex',
    runId: 'run-202',
    workspacePath,
    systemPrompt: 'Coordinate via sprawl-ctl or MCP.',
    initialPrompt: 'Profile the hot loop.',
    mcpEndpointUrl: 'http://127.0.0.1:4777/mcp',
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

describe('codex argument & prompt builders', () => {
  it('omits --effort when profile effort or thinking is literal "default"', () => {
    const args = buildCodexArgs(
      { mcpEndpointUrl: 'http://127.0.0.1:4777/mcp', sandbox: false },
      {
        name: 'codex-default',
        harness: 'codex',
        effort: 'default',
        thinking: 'default',
      },
    )
    expect(args).not.toContain('--effort')
    expect(args).not.toContain('default')
  })

  it('builds initial exec --json args with --dangerously-bypass-approvals-and-sandbox, model, --effort, and inline MCP config', () => {
    const profile: HarnessProfile = {
      name: 'codex-high',
      harness: 'codex',
      model: 'gpt-5.3-codex',
      effort: 'high',
      extraArgs: ['--color', 'never'],
    }

    const args = buildCodexArgs(
      { mcpEndpointUrl: 'http://127.0.0.1:4777/mcp', sandbox: false },
      profile,
    )

    expect(args).not.toContain('--full-auto')
    expect(args).toEqual([
      'exec',
      '--dangerously-bypass-approvals-and-sandbox',
      '--json',
      '--skip-git-repo-check',
      '--model',
      'gpt-5.3-codex',
      '--effort',
      'high',
      '-c',
      'mcp_servers.sprawl.url="http://127.0.0.1:4777/mcp"',
      '--color',
      'never',
      '-',
    ])
  }, 15_000)

  it('places exec-level --sandbox and approval_policy override before resume <session-id> --json', () => {
    const sandboxArgs = buildCodexArgs(
      { mcpEndpointUrl: '', sandbox: true },
      { name: 'codex-sandbox', harness: 'codex' },
      '019e45eb-cb03-7123-bb36-3efc21390f32',
    )

    expect(sandboxArgs).toEqual([
      'exec',
      '--sandbox',
      'workspace-write',
      '-c',
      'approval_policy="never"',
      'resume',
      '019e45eb-cb03-7123-bb36-3efc21390f32',
      '--json',
      '--skip-git-repo-check',
      '-',
    ])
    expect(sandboxArgs).not.toContain('--full-auto')
    expect(sandboxArgs).not.toContain('--dangerously-bypass-approvals-and-sandbox')
    expect(sandboxArgs.indexOf('--sandbox')).toBeLessThan(sandboxArgs.indexOf('resume'))

    const autonomousArgs = buildCodexArgs(
      { mcpEndpointUrl: '', sandbox: false },
      { name: 'codex-auto', harness: 'codex' },
      '019e45eb-cb03-7123-bb36-3efc21390f32',
    )

    expect(autonomousArgs).toEqual([
      'exec',
      '--dangerously-bypass-approvals-and-sandbox',
      'resume',
      '019e45eb-cb03-7123-bb36-3efc21390f32',
      '--json',
      '--skip-git-repo-check',
      '-',
    ])
    expect(autonomousArgs).not.toContain('--full-auto')

    const persistentResumeArgs = buildCodexArgs(
      { mcpEndpointUrl: 'http://127.0.0.1:4777/mcp', sandbox: true },
      {
        name: 'codex-astra',
        harness: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'persistent',
      },
      '019e45eb-cb03-7123-bb36-3efc21390f32',
    )
    expect(persistentResumeArgs).toEqual([
      'exec',
      '--sandbox',
      'workspace-write',
      '-c',
      'approval_policy="never"',
      'resume',
      '019e45eb-cb03-7123-bb36-3efc21390f32',
      '--json',
      '--skip-git-repo-check',
      '--model',
      'gpt-6.3-astra',
      '--effort',
      'persistent',
      '-c',
      'mcp_servers.sprawl.url="http://127.0.0.1:4777/mcp"',
      '-',
    ])
  }, 15_000)

  it('prepends system prompt only for fresh turns', () => {
    expect(formatCodexPrompt('System rules.', 'Task prompt.', true)).toBe(
      'System rules.\n\nTask prompt.',
    )
    expect(formatCodexPrompt('System rules.', 'Follow-up.', false)).toBe('Follow-up.')
    expect(formatCodexPrompt('   ', 'Task prompt.', true)).toBe('Task prompt.')
  })
})

describe('CodexDriver integration with fake codex CLI', () => {
  it('checks availability against executable and missing binaries', async () => {
    const dir = await makeTempDir('sprawl-codex-avail-')
    const fakeCodex = await createFakeScript(
      dir,
      'fake-codex.mjs',
      `#!${process.execPath}\nif (process.argv.includes('--version')) { console.log('codex-cli 0.45.0'); process.exit(0); }\n`,
    )

    const okDriver = createCodexDriver({ command: fakeCodex })
    expect(okDriver.kind).toBe('codex')
    expect(await okDriver.checkAvailable()).toEqual({
      available: true,
      version: 'codex-cli 0.45.0',
    })

    const missing = await createCodexDriver({
      command: path.join(dir, 'nope-codex'),
    }).checkAvailable()
    expect(missing.available).toBe(false)
    expect(missing.reason).toContain('not found')
  })

  it('runs turn 1 via codex exec --json, captures thread_id, and continues turn 2 via codex exec resume', async () => {
    const dir = await makeTempDir('sprawl-codex-multi-')
    const ws = path.join(dir, 'ws')
    const logPath = path.join(dir, 'invocations.jsonl')
    await mkdir(ws, { recursive: true })

    const fakeCodex = await createFakeScript(
      dir,
      'fake-codex.mjs',
      `#!${process.execPath}
import fs from 'node:fs'

const args = process.argv.slice(2)
const chunks = []
process.stdin.on('data', (c) => chunks.push(c))
process.stdin.on('end', () => {
  const prompt = Buffer.concat(chunks).toString('utf8')
  const record = {
    args,
    prompt,
    cwd: process.cwd(),
    env: {
      SPRAWL_RUN_ID: process.env.SPRAWL_RUN_ID,
      SPRAWL_AGENT_ID: process.env.SPRAWL_AGENT_ID,
      SPRAWL_MCP_URL: process.env.SPRAWL_MCP_URL,
      SPRAWL_DB_PATH: process.env.SPRAWL_DB_PATH,
    },
  }
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(record) + '\\n')

  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
  if (args.includes('--full-auto')) {
    process.stderr.write("error: unexpected argument '--full-auto' found\\n")
    process.exit(2)
  }
  const resumeIdx = args.indexOf('resume')
  const isResume = args[0] === 'exec' && resumeIdx > 0
  if (isResume) {
    const afterResume = args.slice(resumeIdx + 1)
    if (afterResume.includes('--sandbox')) {
      process.stderr.write("error: unexpected argument '--sandbox' after 'resume' subcommand\\n")
      process.exit(2)
    }
  }
  const resumeId = isResume ? args[resumeIdx + 1] : null

  if (!isResume) {
    send({ type: 'thread.started', thread_id: 'thread-codex-900' })
    send({ type: 'turn.started' })
    send({
      type: 'item.started',
      item: { id: 'cmd_1', type: 'command_execution', command: 'bun test' },
    })
    send({
      type: 'item.completed',
      item: {
        id: 'cmd_1',
        type: 'command_execution',
        command: 'bun test',
        exit_code: 0,
        status: 'completed',
        aggregated_output: 'all tests passed',
      },
    })
    send({
      type: 'item.completed',
      item: {
        id: 'mcp_1',
        type: 'mcp_tool_call',
        server: 'sprawl',
        tool: 'post_message',
        arguments: { channel: 'findings', body: 'baseline 42ms' },
        status: 'completed',
        result: { content: [{ type: 'text', text: 'posted' }] },
      },
    })
    send({
      type: 'item.completed',
      item: { id: 'msg_1', type: 'agent_message', text: 'Profiled baseline at 42ms.' },
    })
    send({
      type: 'turn.completed',
      usage: {
        input_tokens: 3400,
        cached_input_tokens: 1000,
        cache_write_input_tokens: 0,
        output_tokens: 180,
        reasoning_output_tokens: 40,
      },
    })
  } else {
    send({ type: 'thread.started', thread_id: resumeId })
    send({ type: 'turn.started' })
    send({
      type: 'item.completed',
      item: {
        id: 'fc_1',
        type: 'file_change',
        status: 'completed',
        changes: [{ path: 'src/hot.ts', kind: 'update' }],
      },
    })
    send({
      type: 'item.completed',
      item: { id: 'msg_2', type: 'agent_message', text: 'Applied optimization for: ' + prompt },
    })
    send({
      type: 'turn.completed',
      usage: { input_tokens: 1500, output_tokens: 95, cost_usd: 0.012 },
    })
  }
  process.exit(0)
})
`,
    )

    const driver = createCodexDriver({ command: fakeCodex })
    expect(driver.supportsLiveSteer).toBe(false)
    const handle = trackHandle(
      await driver.start(createBaseOptions(ws), {
        name: 'codex-test',
        harness: 'codex',
        model: 'gpt-5.3-codex',
      }),
    )
    expect(handle.supportsLiveSteer).toBe(false)
    expect('steer' in handle).toBe(false)

    const iterator = handle.events()[Symbol.asyncIterator]()
    const turn1 = await collectUntil(iterator, (event) => event.type === 'turn_complete')

    expect(handle.sessionId).toBe('thread-codex-900')
    expect(turn1.map((e) => e.type)).toEqual([
      'session',
      'tool_call',
      'tool_result',
      'tool_call',
      'tool_result',
      'text',
      'usage',
      'turn_complete',
    ])
    expect(turn1[0]?.sessionId).toBe('thread-codex-900')
    expect(turn1[1]).toMatchObject({
      type: 'tool_call',
      toolCallId: 'cmd_1',
      toolName: 'command_execution',
      toolArgs: { command: 'bun test' },
    })
    expect(turn1[2]).toMatchObject({
      type: 'tool_result',
      toolCallId: 'cmd_1',
      toolName: 'command_execution',
      toolOutput: 'all tests passed',
      isError: false,
    })
    expect(turn1[3]).toMatchObject({
      type: 'tool_call',
      toolCallId: 'mcp_1',
      toolName: 'sprawl/post_message',
    })
    expect(turn1[4]).toMatchObject({
      type: 'tool_result',
      toolCallId: 'mcp_1',
      toolName: 'sprawl/post_message',
      toolOutput: 'posted',
      isError: false,
    })
    expect(turn1[5]?.text).toBe('Profiled baseline at 42ms.')
    expect(turn1[6]).toMatchObject({ type: 'usage', tokensIn: 3400, tokensOut: 180 })
    expect(turn1[7]).toMatchObject({ type: 'turn_complete', text: 'Profiled baseline at 42ms.' })

    // Immediately call sendTurn right after turn_complete (must serialize with turn 1 exit).
    await handle.sendTurn('Reduce allocations.')
    const turn2 = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(turn2.map((e) => e.type)).toEqual([
      'tool_call',
      'tool_result',
      'text',
      'usage',
      'turn_complete',
    ])
    expect(turn2[2]?.text).toBe('Applied optimization for: Reduce allocations.')
    expect(turn2[3]).toMatchObject({
      type: 'usage',
      tokensIn: 1500,
      tokensOut: 95,
      costUsd: 0.012,
    })

    await handle.stop()
    const tail = await collectUntil(iterator, (event) => event.type === 'exit')
    expect(tail).toEqual([{ type: 'exit', exitCode: 0 }])
    await expect(handle.sendTurn('too late')).rejects.toThrow('no longer running')

    const lines = (await readFile(logPath, 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(2)
    const inv1: unknown = JSON.parse(lines[0] ?? '')
    const inv2: unknown = JSON.parse(lines[1] ?? '')

    expect(inv1).toMatchObject({
      prompt: 'Coordinate via sprawl-ctl or MCP.\n\nProfile the hot loop.',
      env: {
        SPRAWL_RUN_ID: 'run-202',
        SPRAWL_AGENT_ID: 'worker-codex',
        SPRAWL_MCP_URL: 'http://127.0.0.1:4777/mcp',
        SPRAWL_DB_PATH: '/tmp/sprawl/state.db',
      },
    })
    expect(isRecord(inv1) && inv1['args']).toEqual([
      'exec',
      '--dangerously-bypass-approvals-and-sandbox',
      '--json',
      '--skip-git-repo-check',
      '--model',
      'gpt-5.3-codex',
      '-c',
      'mcp_servers.sprawl.url="http://127.0.0.1:4777/mcp"',
      '-',
    ])

    expect(inv2).toMatchObject({
      prompt: 'Reduce allocations.',
    })
    expect(isRecord(inv2) && inv2['args']).toEqual([
      'exec',
      '--dangerously-bypass-approvals-and-sandbox',
      'resume',
      'thread-codex-900',
      '--json',
      '--skip-git-repo-check',
      '--model',
      'gpt-5.3-codex',
      '-c',
      'mcp_servers.sprawl.url="http://127.0.0.1:4777/mcp"',
      '-',
    ])

    // Verify sandbox: true also places --sandbox workspace-write before resume <id>.
    const sandboxHandle = trackHandle(
      await driver.start(createBaseOptions(ws, { sandbox: true, mcpEndpointUrl: '' }), {
        name: 'codex-sandbox-test',
        harness: 'codex',
      }),
    )
    const sandboxIter = sandboxHandle.events()[Symbol.asyncIterator]()
    await collectUntil(sandboxIter, (event) => event.type === 'turn_complete')
    await sandboxHandle.sendTurn('Sandboxed follow-up.')
    const sandboxTurn2 = await collectUntil(sandboxIter, (event) => event.type === 'turn_complete')
    expect(sandboxTurn2.find((e) => e.type === 'text')?.text).toBe(
      'Applied optimization for: Sandboxed follow-up.',
    )
    await sandboxHandle.stop()

    const allLines = (await readFile(logPath, 'utf8')).trim().split('\n')
    expect(allLines).toHaveLength(4)
    const inv4: unknown = JSON.parse(allLines[3] ?? '')
    expect(isRecord(inv4) && inv4['args']).toEqual([
      'exec',
      '--sandbox',
      'workspace-write',
      '-c',
      'approval_policy="never"',
      'resume',
      'thread-codex-900',
      '--json',
      '--skip-git-repo-check',
      '-',
    ])
  }, 15_000)

  it('rejects follow-up turn when previous turn never emitted thread_id', async () => {
    const dir = await makeTempDir('sprawl-codex-notid-')
    const fakeCodex = await createFakeScript(
      dir,
      'fake-codex-notid.mjs',
      `#!${process.execPath}
process.stdin.resume()
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'done' } }) + '\\n')
  process.exit(0)
})
`,
    )

    const driver = createCodexDriver({ command: fakeCodex })
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir), { name: 'codex-notid', harness: 'codex' }),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const turn1 = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(turn1.map((e) => e.type)).toEqual(['text', 'turn_complete'])

    await expect(handle.sendTurn('turn 2')).rejects.toThrow('no captured thread_id')
    await handle.stop()
  })

  it('surfaces malformed JSON, turn.failed, failed commands, and non-zero exits', async () => {
    const dir = await makeTempDir('sprawl-codex-err-')
    const fakeCodex = await createFakeScript(
      dir,
      'fake-codex-err.mjs',
      `#!${process.execPath}
process.stdin.resume()
process.stdin.on('end', () => {
  process.stdout.write('{bad json\\n')
  process.stdout.write(JSON.stringify({ type: 'error', message: 'reconnecting' }) + '\\n')
  process.stdout.write(JSON.stringify({
    type: 'item.completed',
    item: { id: 'cmd_fail', type: 'command_execution', command: 'false', exit_code: 1, status: 'failed', aggregated_output: 'command failed' },
  }) + '\\n')
  process.stdout.write(JSON.stringify({
    type: 'item.completed',
    item: { id: 'cmd_declined', type: 'command_execution', command: 'rm -rf /', exit_code: null, status: 'declined', aggregated_output: 'declined by policy' },
  }) + '\\n')
  process.stdout.write(JSON.stringify({
    type: 'turn.failed',
    error: { message: 'context window exceeded' },
  }) + '\\n')
  process.stderr.write('codex fatal stderr\\n')
  process.exit(4)
})
`,
    )

    const driver = createCodexDriver({ command: fakeCodex })
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir), { name: 'codex-err', harness: 'codex' }),
    )

    const events = await collectAll(handle.events())
    expect(events.map((e) => e.type)).toEqual([
      'error',
      'error',
      'tool_call',
      'tool_result',
      'tool_call',
      'tool_result',
      'error',
      'turn_complete',
      'error',
      'exit',
    ])
    expect(events[1]?.text).toBe('reconnecting')
    expect(events[3]).toMatchObject({
      type: 'tool_result',
      toolCallId: 'cmd_fail',
      toolOutput: 'command failed',
      isError: true,
    })
    expect(events[5]).toMatchObject({
      type: 'tool_result',
      toolCallId: 'cmd_declined',
      toolOutput: 'declined by policy',
      isError: true,
    })
    expect(events[6]?.text).toBe('context window exceeded')
    expect(events[8]).toMatchObject({
      type: 'error',
      text: 'codex fatal stderr',
      exitCode: 4,
    })
    expect(events[9]).toEqual({ type: 'exit', exitCode: 4 })
  })

  it('kills stubborn process groups cleanly via stop() with zero orphan leaks', async () => {
    const dir = await makeTempDir('sprawl-codex-stop-')
    const pidFile = path.join(dir, 'gc.pid')
    const fakeCodex = await createFakeScript(
      dir,
      'fake-codex-stubborn.mjs',
      `#!${process.execPath}
import { spawn } from 'node:child_process'
import fs from 'node:fs'
process.on('SIGTERM', () => {})
const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid))
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thread-stubborn' }) + '\\n')
setInterval(() => {}, 1000)
`,
    )

    const driver = createCodexDriver({ command: fakeCodex })
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir, { stopGraceMs: 120 }), {
        name: 'codex-stubborn',
        harness: 'codex',
      }),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const started = await collectUntil(iterator, (event) => event.type === 'session')
    expect(started[0]?.sessionId).toBe('thread-stubborn')

    const gcPid = Number.parseInt(await readFile(pidFile, 'utf8'), 10)
    expect(Number.isFinite(gcPid)).toBe(true)

    await handle.stop()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(() => process.kill(gcPid, 0)).toThrow()
  })

  it('reaps surviving grandchildren from an exit-0 turn before emitting turn_complete', async () => {
    const dir = await makeTempDir('sprawl-codex-turn-gc-')
    const pidFile = path.join(dir, 'turn-gc.pid')
    const fakeCodex = await createFakeScript(
      dir,
      'fake-codex-turn-gc.mjs',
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
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thread-gc-1' }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'done with bg child' } }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n')
  process.exit(0)
})
`,
    )

    const driver = createCodexDriver({ command: fakeCodex })
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir, { stopGraceMs: 120 }), {
        name: 'codex-turn-gc',
        harness: 'codex',
      }),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const turn1 = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(turn1.find((e) => e.type === 'turn_complete')?.text).toBe('done with bg child')

    // Even before handle.stop() is called, the grandchild spawned during the exit-0 turn must already be reaped.
    const gcPid = Number.parseInt(await readFile(pidFile, 'utf8'), 10)
    expect(Number.isFinite(gcPid)).toBe(true)
    expect(() => process.kill(gcPid, 0)).toThrow()

    await handle.stop()
  })

  it('serializes back-to-back sendTurn calls without overlapping child processes', async () => {
    const dir = await makeTempDir('sprawl-codex-serial-')
    const orderLog = path.join(dir, 'order.log')
    const fakeCodex = await createFakeScript(
      dir,
      'fake-codex-serial.mjs',
      `#!${process.execPath}
import fs from 'node:fs'
const chunks = []
process.stdin.on('data', (c) => chunks.push(c))
process.stdin.on('end', () => {
  const prompt = Buffer.concat(chunks).toString('utf8').trim()
  fs.appendFileSync(${JSON.stringify(orderLog)}, 'start:' + prompt + '\\n')
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thread-serial-1' }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm', type: 'agent_message', text: prompt } }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n')
    fs.appendFileSync(${JSON.stringify(orderLog)}, 'end:' + prompt + '\\n')
    process.exit(0)
  }, 40)
})
`,
    )

    const driver = createCodexDriver({ command: fakeCodex })
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir, { initialPrompt: 'T1', systemPrompt: '' }), {
        name: 'codex-serial',
        harness: 'codex',
      }),
    )

    // Queue T2 and T3 back-to-back while T1 is still running.
    const t2Promise = handle.sendTurn('T2')
    const t3Promise = handle.sendTurn('T3')
    await Promise.all([t2Promise, t3Promise])

    const iterator = handle.events()[Symbol.asyncIterator]()
    const turns: string[] = []
    for (let i = 0; i < 3; i += 1) {
      const batch = await collectUntil(iterator, (event) => event.type === 'turn_complete')
      const complete = batch.find((e) => e.type === 'turn_complete')
      if (complete?.text !== undefined) {
        turns.push(complete.text)
      }
    }
    expect(turns).toEqual(['T1', 'T2', 'T3'])

    await handle.stop()
    const orderLines = (await readFile(orderLog, 'utf8')).trim().split('\n')
    expect(orderLines).toEqual(['start:T1', 'end:T1', 'start:T2', 'end:T2', 'start:T3', 'end:T3'])
  })

  it('supports clean interrupt() preserving thread_id and resuming via exec resume on next sendTurn()', async () => {
    const dir = await makeTempDir('sprawl-codex-interrupt-')
    const invocationsPath = path.join(dir, 'invocations.jsonl')
    const fakeCodex = await createFakeScript(
      dir,
      'fake-codex-interrupt.mjs',
      `#!${process.execPath}
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(invocationsPath)}, JSON.stringify(args) + '\\n')
const chunks = []
process.stdin.on('data', (c) => chunks.push(c))
process.stdin.on('end', () => {
  const prompt = Buffer.concat(chunks).toString('utf8').trim()
  if (prompt.includes('hang-codex')) {
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thread-int-1' }) + '\\n')
    setInterval(() => {}, 1000)
    return
  }
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: 'resumed:' + prompt } }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 6 } }) + '\\n')
  process.exit(0)
})
`,
    )

    const driver = createCodexDriver({ command: fakeCodex })
    const handle = trackHandle(
      await driver.start(
        createBaseOptions(dir, { initialPrompt: 'hang-codex', systemPrompt: '', stopGraceMs: 250 }),
        { name: 'codex-int', harness: 'codex' },
      ),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const started = await collectUntil(iterator, (event) => event.type === 'session')
    expect(started[0]?.sessionId).toBe('thread-int-1')

    await handle.interrupt?.()
    expect(handle.sessionId).toBe('thread-int-1')

    await handle.sendTurn('pivot codex')
    const resumed = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(resumed.some((e) => e.type === 'error')).toBe(false)
    expect(resumed.some((e) => e.type === 'exit')).toBe(false)
    expect(resumed.find((e) => e.type === 'turn_complete')?.text).toBe('resumed:pivot codex')

    await handle.stop()

    const lines: unknown[] = (await readFile(invocationsPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line): unknown => JSON.parse(line))
    expect(lines).toHaveLength(2)
    expect(lines[0]).not.toContain('resume')
    expect(lines[1]).toEqual(expect.arrayContaining(['resume', 'thread-int-1']))
  })
})
