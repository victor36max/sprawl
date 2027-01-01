import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildAgyArgs,
  buildAgyUserMessage,
  createAgyDriver,
  prepareAgyEphemeralConfig,
} from '@/adapters/agy'
import {
  isRecord,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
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
    agentId: 'worker-alpha',
    runId: 'run-001',
    workspacePath,
    systemPrompt: 'Coordinate via sprawl MCP tools.',
    initialPrompt: 'Analyze hypothesis A.',
    mcpEndpointUrl: 'http://127.0.0.1:4555/mcp',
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

describe('agy argument & ephemeral config builders', () => {
  it('omits --effort when profile effort or thinking is literal "default"', () => {
    const args = buildAgyArgs(
      createBaseOptions('/tmp/ws'),
      {
        name: 'agy-default',
        harness: 'agy',
        effort: 'default',
        thinking: 'default',
      },
      {
        ephemeralDir: '/tmp/eph',
        settingsPath: '/tmp/eph/settings.json',
      },
    )
    expect(args).not.toContain('--effort')
    expect(args).not.toContain('default')
  })

  it('builds verified stream-json flags without --print for autonomous and strict sandbox modes', () => {
    const autonomousArgs = buildAgyArgs(
      createBaseOptions('/tmp/ws', {
        sandbox: false,
        resumeSessionId: 'conv-prev-99',
      }),
      {
        name: 'agy-high',
        harness: 'agy',
        model: 'gemini-4-neon-high',
        effort: 'high',
        extraArgs: ['--no-server'],
      },
      {
        ephemeralDir: '/tmp/eph',
        settingsPath: '/tmp/eph/settings.json',
      },
    )

    expect(autonomousArgs).not.toContain('--print')
    expect(autonomousArgs).not.toContain('-p')
    expect(autonomousArgs).not.toContain('--sandbox')
    expect(autonomousArgs).not.toContain('--mode')
    expect(autonomousArgs).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--settings',
      '/tmp/eph/settings.json',
      '--add-dir',
      '/tmp/eph',
      '--disable-slash-commands',
      '--dangerously-skip-permissions',
      '--conversation',
      'conv-prev-99',
      '--model',
      'gemini-4-neon-high',
      '--effort',
      'high',
      '--no-server',
    ])

    const sandboxArgs = buildAgyArgs(
      createBaseOptions('/tmp/ws', {
        sandbox: true,
        resumeSessionId: 'conv-prev-99',
      }),
      {
        name: 'agy-sandbox',
        harness: 'agy',
        model: 'gemini-4-neon-high',
        thinking: 'medium',
      },
      {
        ephemeralDir: '/tmp/eph',
        settingsPath: '/tmp/eph/settings.json',
      },
    )

    expect(sandboxArgs).not.toContain('--dangerously-skip-permissions')
    expect(sandboxArgs).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--settings',
      '/tmp/eph/settings.json',
      '--add-dir',
      '/tmp/eph',
      '--disable-slash-commands',
      '--mode',
      'accept-edits',
      '--sandbox',
      '--conversation',
      'conv-prev-99',
      '--model',
      'gemini-4-neon-high',
      '--effort',
      'medium',
    ])
  })

  it('writes ephemeral settings, MCP config, and system rule outside ~/.gemini and workspacePath', async () => {
    const root = await makeTempDir('sprawl-agy-cfg-')
    const workspace = path.join(root, 'workspace')
    const runDir = path.join(root, 'run')
    const options = createBaseOptions(workspace, { runDir, sandbox: false })

    const paths = await prepareAgyEphemeralConfig(options)
    expect(paths.ownedByDriver).toBe(true)
    expect(paths.ephemeralDir.startsWith(path.join(runDir, 'ephemeral'))).toBe(true)

    const settings: unknown = JSON.parse(await readFile(paths.settingsPath, 'utf8'))
    expect(settings).toEqual({
      artifactReviewPolicy: 'always-proceed',
      disableSlashCommands: true,
      trustedWorkspaces: [workspace, paths.ephemeralDir],
    })
    expect(isRecord(settings) && settings['mcpServers']).toBeUndefined()

    // Sandbox mode enables terminal sandbox + proceed-in-sandbox + sprawl MCP allow rule.
    const sandboxPaths = await prepareAgyEphemeralConfig(
      createBaseOptions(workspace, { runDir, sandbox: true }),
    )
    const sandboxSettings: unknown = JSON.parse(await readFile(sandboxPaths.settingsPath, 'utf8'))
    expect(sandboxSettings).toEqual({
      artifactReviewPolicy: 'always-proceed',
      disableSlashCommands: true,
      enableTerminalSandbox: true,
      toolPermission: 'proceed-in-sandbox',
      permissions: {
        allow: ['mcp(sprawl/*)'],
      },
      trustedWorkspaces: [workspace, sandboxPaths.ephemeralDir],
    })

    expect(paths.mcpConfigPath).toBe(path.join(paths.ephemeralDir, '.agents', 'mcp_config.json'))
    const mcpCfg: unknown = JSON.parse(await readFile(paths.mcpConfigPath ?? '', 'utf8'))
    expect(mcpCfg).toEqual({
      mcpServers: {
        sprawl: {
          serverUrl: 'http://127.0.0.1:4555/mcp',
        },
      },
    })

    expect(paths.systemRulePath).toBe(
      path.join(paths.ephemeralDir, '.agents', 'rules', 'sprawl-system.md'),
    )
    const ruleText = await readFile(paths.systemRulePath ?? '', 'utf8')
    expect(ruleText).toContain('trigger: always_on')
    expect(ruleText).toContain('Coordinate via sprawl MCP tools.')

    // Workspace directory itself was never mutated.
    await expect(access(path.join(workspace, '.agents'))).rejects.toThrow()
  })

  it('formats user turn NDJSON payload using event:"user"', () => {
    expect(buildAgyUserMessage('hello')).toEqual({
      event: 'user',
      message: { content: 'hello' },
    })
  })
})

describe('AgyDriver integration with fake agy CLI', () => {
  it('checks availability against executable and missing binaries', async () => {
    const dir = await makeTempDir('sprawl-agy-avail-')
    const fakeAgy = await createFakeScript(
      dir,
      'fake-agy.mjs',
      `#!${process.execPath}\nif (process.argv.includes('--version')) { console.log('1.6.6'); process.exit(0); }\n`,
    )

    const okDriver = createAgyDriver({ command: fakeAgy })
    expect(okDriver.kind).toBe('agy')
    expect(await okDriver.checkAvailable()).toEqual({
      available: true,
      version: '1.6.6',
    })

    const missingDriver = createAgyDriver({ command: path.join(dir, 'nope-agy') })
    const missing = await missingDriver.checkAvailable()
    expect(missing.available).toBe(false)
    expect(missing.reason).toContain('not found')
  })

  it('runs multi-turn stream-json sessions, captures sessionId, computes incremental usage, and cleans up ephemeral files', async () => {
    const dir = await makeTempDir('sprawl-agy-multi-')
    const ws = path.join(dir, 'ws')
    const capturePath = path.join(dir, 'capture.json')
    const fakeAgy = await createFakeScript(
      dir,
      'fake-agy.mjs',
      `#!${process.execPath}
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
if (args.includes('--sandbox') && args.includes('--dangerously-skip-permissions')) {
  process.stderr.write('invalid: --dangerously-skip-permissions must not be combined with --sandbox\\n')
  process.exit(2)
}
const settingsIdx = args.indexOf('--settings')
const addDirIdx = args.indexOf('--add-dir')
const settingsPath = settingsIdx !== -1 ? args[settingsIdx + 1] : null
const addDir = addDirIdx !== -1 ? args[addDirIdx + 1] : null

const capture = {
  args,
  cwd: process.cwd(),
  env: {
    SPRAWL_RUN_ID: process.env.SPRAWL_RUN_ID,
    SPRAWL_AGENT_ID: process.env.SPRAWL_AGENT_ID,
    SPRAWL_MCP_URL: process.env.SPRAWL_MCP_URL,
    SPRAWL_DB_PATH: process.env.SPRAWL_DB_PATH,
  },
  settings: settingsPath ? JSON.parse(fs.readFileSync(settingsPath, 'utf8')) : null,
  mcpConfig: addDir ? JSON.parse(fs.readFileSync(path.join(addDir, '.agents', 'mcp_config.json'), 'utf8')) : null,
  systemRule: addDir ? fs.readFileSync(path.join(addDir, '.agents', 'rules', 'sprawl-system.md'), 'utf8') : null,
  ephemeralDir: addDir,
  received: [],
}
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(capture, null, 2))

const convId = 'agy-conv-777'
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')

send({
  event: 'init',
  conversation_id: convId,
  init: {
    cwd: process.cwd(),
    tools: ['read_file', 'run_command'],
    permission_mode: args.includes('--sandbox') ? 'proceed-in-sandbox' : 'always-proceed',
  },
})

let buf = ''
let turn = 0
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, '')
    buf = buf.slice(idx + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    capture.received.push(msg)
    fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(capture, null, 2))
    turn += 1
    if (turn === 1) {
      send({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 1,
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: { name: 'run_command', parameters: { CommandLine: 'echo hi' } },
        },
      })
      // Repeated ACTIVE update for the same step_index must not emit a duplicate tool_call.
      send({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 1,
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: { name: 'run_command', parameters: { CommandLine: 'echo hi' } },
        },
      })
      send({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 1,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: { name: 'run_command', parameters: { CommandLine: 'echo hi' }, output: 'hi\\n' },
        },
      })
      send({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 2,
          state: 'ACTIVE',
          step_type: 'agent_response',
          text_delta: 'Part 1 ',
        },
      })
      send({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 2,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'Part 2',
          usage: { input_tokens: 1000, output_tokens: 50 },
        },
      })
      send({
        event: 'result',
        result: {
          conversation_id: convId,
          status: 'SUCCESS',
          response: 'Part 1 Part 2',
          num_turns: 1,
          usage: { input_tokens: 1000, output_tokens: 50, total_tokens: 1050 },
        },
      })
    } else if (turn === 2) {
      // Simulate non-streamed turn with cumulative usage (1000 -> 1450, 50 -> 90).
      send({
        event: 'result',
        result: {
          conversation_id: convId,
          status: 'SUCCESS',
          response: 'Follow-up answer: ' + msg.message.content,
          num_turns: 2,
          usage: { input_tokens: 1450, output_tokens: 90, total_tokens: 1540 },
        },
      })
    }
  }
})
process.stdin.on('end', () => {
  process.exit(0)
})
`,
    )

    await mkdir(ws, { recursive: true })

    const driver = createAgyDriver({ command: fakeAgy })
    expect(driver.supportsLiveSteer).toBe(false)
    const handle = trackHandle(
      await driver.start(createBaseOptions(ws, { sandbox: true }), {
        name: 'agy-test',
        harness: 'agy',
        model: 'gemini-4-carbon-low',
        effort: 'low',
      }),
    )
    expect(handle.supportsLiveSteer).toBe(false)
    expect('steer' in handle).toBe(false)

    const iterator = handle.events()[Symbol.asyncIterator]()
    const turn1Events = await collectUntil(iterator, (event) => event.type === 'turn_complete')

    expect(handle.pid).toBeTypeOf('number')
    expect(handle.sessionId).toBe('agy-conv-777')
    expect(turn1Events.map((e) => e.type)).toEqual([
      'session',
      'tool_call',
      'tool_result',
      'text',
      'text',
      'usage',
      'turn_complete',
    ])
    expect(turn1Events[0]?.sessionId).toBe('agy-conv-777')
    expect(turn1Events[1]).toMatchObject({
      type: 'tool_call',
      toolName: 'run_command',
      toolArgs: { CommandLine: 'echo hi' },
    })
    expect(turn1Events[2]).toMatchObject({
      type: 'tool_result',
      toolName: 'run_command',
      toolOutput: 'hi\n',
      isError: false,
    })
    expect(turn1Events[3]?.text).toBe('Part 1 ')
    expect(turn1Events[4]?.text).toBe('Part 2')
    expect(turn1Events[5]).toMatchObject({ type: 'usage', tokensIn: 1000, tokensOut: 50 })
    expect(turn1Events[6]).toMatchObject({ type: 'turn_complete', text: 'Part 1 Part 2' })

    // Send turn 2 on the same warm process.
    await handle.sendTurn('Check dead ends.')
    const turn2Events = await collectUntil(iterator, (event) => event.type === 'turn_complete')

    expect(turn2Events.map((e) => e.type)).toEqual(['text', 'usage', 'turn_complete'])
    expect(turn2Events[0]?.text).toBe('Follow-up answer: Check dead ends.')
    // Delta from cumulative usage: 1450 - 1000 = 450, 90 - 50 = 40.
    expect(turn2Events[1]).toMatchObject({ type: 'usage', tokensIn: 450, tokensOut: 40 })

    await handle.stop()
    const tailEvents = await collectUntil(iterator, (event) => event.type === 'exit')
    expect(tailEvents).toEqual([{ type: 'exit', exitCode: 0 }])

    // Sending another turn after stop rejects cleanly.
    await expect(handle.sendTurn('too late')).rejects.toThrow('no longer running')

    const captured: unknown = JSON.parse(await readFile(capturePath, 'utf8'))
    expect(captured).toMatchObject({
      env: {
        SPRAWL_RUN_ID: 'run-001',
        SPRAWL_AGENT_ID: 'worker-alpha',
        SPRAWL_MCP_URL: 'http://127.0.0.1:4555/mcp',
        SPRAWL_DB_PATH: '/tmp/sprawl/state.db',
      },
      mcpConfig: {
        mcpServers: {
          sprawl: { serverUrl: 'http://127.0.0.1:4555/mcp' },
        },
      },
      received: [
        { event: 'user', message: { content: 'Analyze hypothesis A.' } },
        { event: 'user', message: { content: 'Check dead ends.' } },
      ],
    })
    expect(isRecord(captured)).toBe(true)
    if (isRecord(captured)) {
      expect(captured['args']).toEqual(
        expect.arrayContaining(['--sandbox', '--model', 'gemini-4-carbon-low']),
      )
      expect(captured['systemRule']).toEqual(
        expect.stringContaining('Coordinate via sprawl MCP tools.'),
      )
      const ephemeralDir = captured['ephemeralDir']
      expect(typeof ephemeralDir).toBe('string')
      if (typeof ephemeralDir === 'string') {
        // Ephemeral directory created by driver was cleaned up on stop.
        await expect(access(ephemeralDir)).rejects.toThrow()
      }
    }
  })

  it('surfaces malformed JSON, tool errors, ERROR result status, and unexpected non-zero crash exits', async () => {
    const dir = await makeTempDir('sprawl-agy-err-')
    const fakeAgy = await createFakeScript(
      dir,
      'fake-agy-err.mjs',
      `#!${process.execPath}
process.stdout.write('not valid json\\n')
process.stdout.write('123\\n')
process.stdout.write(JSON.stringify({
  event: 'step_update',
  step_update: {
    conversation_id: 'conv-err-1',
    step_index: 0,
    state: 'DONE',
    step_type: 'tool',
    tool_name: 'run_command',
    tool_info: { name: 'run_command', parameters: {}, error: { type: 'Denied', message: 'blocked by sandbox' } },
    usage: { input_tokens: 10, output_tokens: 5 },
  },
}) + '\\n')
process.stdout.write(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: 'conv-err-1',
    status: 'ERROR',
    response: '',
    error: 'model quota exceeded',
  },
}) + '\\n')
process.stderr.write('fatal crash details\\n')
process.exit(17)
`,
    )

    const driver = createAgyDriver({ command: fakeAgy })
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir, { initialPrompt: '' }), {
        name: 'agy-err',
        harness: 'agy',
      }),
    )

    const events = await collectAll(handle.events())
    const types = events.map((e) => e.type)
    expect(types).toEqual([
      'error',
      'error',
      'session',
      'tool_call',
      'tool_result',
      'error',
      'usage',
      'turn_complete',
      'error',
      'exit',
    ])
    expect(events[4]).toMatchObject({
      type: 'tool_result',
      toolName: 'run_command',
      toolOutput: 'blocked by sandbox',
      isError: true,
    })
    expect(events[5]).toMatchObject({ type: 'error', text: 'model quota exceeded' })
    expect(events[6]).toMatchObject({ type: 'usage', tokensIn: 10, tokensOut: 5 })
    expect(events[8]).toMatchObject({
      type: 'error',
      text: 'fatal crash details',
      exitCode: 17,
    })
    expect(events[9]).toEqual({ type: 'exit', exitCode: 17 })
  })

  it('kills stubborn process groups cleanly via stop() with zero orphan leaks', async () => {
    const dir = await makeTempDir('sprawl-agy-stop-')
    const pidFile = path.join(dir, 'grandchild.pid')
    const fakeAgy = await createFakeScript(
      dir,
      'fake-agy-stubborn.mjs',
      `#!${process.execPath}
import { spawn } from 'node:child_process'
import fs from 'node:fs'
process.on('SIGTERM', () => {})
const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid))
process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-stubborn' }) + '\\n')
setInterval(() => {}, 1000)
`,
    )

    const driver = createAgyDriver({ command: fakeAgy })
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir, { initialPrompt: '', stopGraceMs: 120 }), {
        name: 'agy-stubborn',
        harness: 'agy',
      }),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const initEvents = await collectUntil(iterator, (event) => event.type === 'session')
    expect(initEvents[0]?.sessionId).toBe('conv-stubborn')

    const gcPid = Number.parseInt(await readFile(pidFile, 'utf8'), 10)
    expect(Number.isFinite(gcPid)).toBe(true)

    await handle.stop()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(() => process.kill(gcPid, 0)).toThrow()
  })

  it('supports clean interrupt() preserving sessionId and resuming via --conversation on next sendTurn()', async () => {
    const dir = await makeTempDir('sprawl-agy-interrupt-')
    const ws = path.join(dir, 'ws')
    const invocationsPath = path.join(dir, 'invocations.jsonl')
    await mkdir(ws, { recursive: true })

    const fakeAgy = await createFakeScript(
      dir,
      'fake-agy-interrupt.mjs',
      `#!${process.execPath}
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(invocationsPath)}, JSON.stringify(args) + '\\n')
const convIdx = args.indexOf('--conversation')
const convId = convIdx !== -1 ? args[convIdx + 1] : 'agy-conv-interrupt-1'
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
send({ event: 'init', conversation_id: convId })

let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, '')
    buf = buf.slice(idx + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (msg.message.content === 'hang-turn') {
      send({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 0,
          state: 'ACTIVE',
          step_type: 'agent_response',
          text_delta: 'started-hang',
        },
      })
      // Stay mid-turn until interrupted via SIGTERM.
    } else {
      send({
        event: 'result',
        result: {
          conversation_id: convId,
          status: 'SUCCESS',
          response: 'resumed:' + msg.message.content,
        },
      })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`,
    )

    const driver = createAgyDriver({ command: fakeAgy })
    const handle = trackHandle(
      await driver.start(createBaseOptions(ws, { initialPrompt: 'hang-turn', stopGraceMs: 250 }), {
        name: 'agy-interrupt',
        harness: 'agy',
      }),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const initial = await collectUntil(
      iterator,
      (event) => event.type === 'text' && event.text === 'started-hang',
    )
    expect(
      initial.some((e) => e.type === 'session' && e.sessionId === 'agy-conv-interrupt-1'),
    ).toBe(true)

    await handle.interrupt?.()
    expect(handle.sessionId).toBe('agy-conv-interrupt-1')

    await handle.sendTurn('redirected prompt')
    const resumed = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(resumed.some((e) => e.type === 'error')).toBe(false)
    expect(resumed.some((e) => e.type === 'exit')).toBe(false)
    expect(resumed.find((e) => e.type === 'turn_complete')?.text).toBe('resumed:redirected prompt')

    await handle.stop()

    const lines: unknown[] = (await readFile(invocationsPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line): unknown => JSON.parse(line))
    expect(lines).toHaveLength(2)
    expect(lines[0]).not.toContain('--conversation')
    expect(lines[1]).toEqual(expect.arrayContaining(['--conversation', 'agy-conv-interrupt-1']))
  })
})
