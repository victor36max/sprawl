import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createFakeNodeCli } from '../../tools/test-fake-cli'
import {
  buildClaudeArgs,
  buildClaudeSteerMessage,
  buildClaudeUserMessage,
  createClaudeDriver,
  prepareClaudeEphemeralConfig,
} from '@/adapters/claude'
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
    agentId: 'worker-claude',
    runId: 'run-101',
    workspacePath,
    systemPrompt: 'Coordinate via sprawl MCP tools.',
    initialPrompt: 'Inspect the parser.',
    mcpEndpointUrl: 'http://127.0.0.1:4666/mcp',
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

describe('claude argument & ephemeral config builders', () => {
  it('omits --effort when profile effort or thinking is literal "default"', () => {
    const args = buildClaudeArgs(
      createBaseOptions('/tmp/ws'),
      {
        name: 'claude-default',
        harness: 'claude',
        effort: 'default',
        thinking: 'default',
      },
      {},
    )
    expect(args).not.toContain('--effort')
    expect(args).not.toContain('default')
  })

  it('builds stream-json flags with --strict-mcp-config, --effort, --append-system-prompt-file, and --dangerously-skip-permissions', () => {
    const options = createBaseOptions('/tmp/ws', {
      sandbox: false,
      resumeSessionId: 'sess-prev-42',
    })
    const profile: HarnessProfile = {
      name: 'claude-sonnet',
      harness: 'claude',
      model: 'claude-sonnet-4-6',
      effort: 'high',
      extraArgs: ['--include-partial-messages'],
    }

    const args = buildClaudeArgs(options, profile, {
      mcpConfigPath: '/tmp/eph/mcp-config.json',
      systemPromptPath: '/tmp/eph/system-prompt.md',
    })

    expect(args).toEqual([
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--disable-slash-commands',
      '--mcp-config',
      '/tmp/eph/mcp-config.json',
      '--strict-mcp-config',
      '--append-system-prompt-file',
      '/tmp/eph/system-prompt.md',
      '--resume',
      'sess-prev-42',
      '--model',
      'claude-sonnet-4-6',
      '--effort',
      'high',
      '--dangerously-skip-permissions',
      '--include-partial-messages',
    ])

    const ultracodeArgs = buildClaudeArgs(
      createBaseOptions('/tmp/ws'),
      {
        name: 'claude-fable',
        harness: 'claude',
        model: 'claude-opus-5-6',
        effort: 'ultracode',
      },
      {},
    )
    expect(ultracodeArgs).toContain('--model')
    expect(ultracodeArgs).toContain('claude-opus-5-6')
    expect(ultracodeArgs).toContain('--effort')
    expect(ultracodeArgs).toContain('ultracode')
  })

  it('passes ephemeral --settings and --permission-mode acceptEdits when sandbox is true', () => {
    const args = buildClaudeArgs(
      createBaseOptions('/tmp/ws', {
        sandbox: true,
        systemPrompt: '   ',
      }),
      {
        name: 'claude-sandbox',
        harness: 'claude',
      },
      {
        settingsPath: '/tmp/eph/settings.json',
      },
    )

    expect(args).toEqual([
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--disable-slash-commands',
      '--settings',
      '/tmp/eph/settings.json',
      '--permission-mode',
      'acceptEdits',
    ])
    expect(args).not.toContain('--dangerously-skip-permissions')
    expect(args).not.toContain('dontAsk')
    expect(args).not.toContain('--mcp-config')
    expect(args).not.toContain('--strict-mcp-config')
    expect(args).not.toContain('--append-system-prompt')
    expect(args).not.toContain('--append-system-prompt-file')
  })

  it('writes ephemeral MCP config and system prompt file outside ~/.claude and workspacePath without settings when sandbox is false', async () => {
    const root = await makeTempDir('sprawl-claude-cfg-')
    const workspace = path.join(root, 'workspace')
    const runDir = path.join(root, 'run')
    const options = createBaseOptions(workspace, { runDir, sandbox: false })

    const paths = await prepareClaudeEphemeralConfig(options)
    expect(paths.ownedByDriver).toBe(true)
    expect(paths.ephemeralDir.startsWith(path.join(runDir, 'ephemeral'))).toBe(true)
    expect(paths.mcpConfigPath).toBe(path.join(paths.ephemeralDir, 'mcp-config.json'))
    expect(paths.systemPromptPath).toBe(path.join(paths.ephemeralDir, 'system-prompt.md'))
    expect(paths.settingsPath).toBeUndefined()

    const mcpConfig: unknown = JSON.parse(await readFile(paths.mcpConfigPath ?? '', 'utf8'))
    expect(mcpConfig).toEqual({
      mcpServers: {
        sprawl: {
          type: 'http',
          url: 'http://127.0.0.1:4666/mcp',
        },
      },
    })
    expect(await readFile(paths.systemPromptPath ?? '', 'utf8')).toContain(
      'Coordinate via sprawl MCP tools.',
    )

    await expect(access(path.join(workspace, '.mcp.json'))).rejects.toThrow()
    await expect(access(path.join(workspace, '.claude'))).rejects.toThrow()
  })

  it('writes ephemeral sandbox settings.json with allowUnsandboxedCommands:false inside ephemeralDir when sandbox is true', async () => {
    const root = await makeTempDir('sprawl-claude-sandbox-cfg-')
    const workspace = path.join(root, 'workspace')
    const runDir = path.join(root, 'run')
    const options = createBaseOptions(workspace, { runDir, sandbox: true })

    const paths = await prepareClaudeEphemeralConfig(options)
    expect(paths.ownedByDriver).toBe(true)
    expect(paths.settingsPath).toBe(path.join(paths.ephemeralDir, 'settings.json'))

    const settings: unknown = JSON.parse(await readFile(paths.settingsPath ?? '', 'utf8'))
    expect(settings).toEqual({
      sandbox: {
        enabled: true,
        autoAllowBashIfSandboxed: true,
        allowUnsandboxedCommands: false,
      },
      permissions: {
        defaultMode: 'acceptEdits',
        allow: ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'mcp__sprawl__*'],
      },
    })

    await expect(access(path.join(workspace, '.claude'))).rejects.toThrow()
  })

  it('formats user turn payload using official SDKUserMessage stream-json envelope', () => {
    expect(buildClaudeUserMessage('hello claude')).toEqual({
      type: 'user',
      message: { role: 'user', content: 'hello claude' },
      parent_tool_use_id: null,
    })
  })
})

describe('ClaudeDriver integration with fake claude CLI', () => {
  it('checks availability against executable and missing binaries', async () => {
    const dir = await makeTempDir('sprawl-claude-avail-')
    const fakeClaude = await createFakeScript(
      dir,
      'fake-claude.mjs',
      `#!${process.execPath}\nif (process.argv.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }\n`,
    )

    const okDriver = createClaudeDriver({ command: fakeClaude })
    expect(okDriver.kind).toBe('claude')
    expect(await okDriver.checkAvailable()).toEqual({
      available: true,
      version: '2.1.0 (Claude Code)',
    })

    const missing = await createClaudeDriver({
      command: path.join(dir, 'nope-claude'),
    }).checkAvailable()
    expect(missing.available).toBe(false)
    expect(missing.reason).toContain('not found')
  })

  it('runs multi-turn stream-json sessions, parses tools/deltas/usage/cost, and cleans up ephemeral files', async () => {
    const dir = await makeTempDir('sprawl-claude-multi-')
    const ws = path.join(dir, 'ws')
    const capturePath = path.join(dir, 'capture.json')
    await mkdir(ws, { recursive: true })

    const fakeClaude = await createFakeScript(
      dir,
      'fake-claude.mjs',
      `#!${process.execPath}
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const mcpIdx = args.indexOf('--mcp-config')
const mcpConfigPath = mcpIdx !== -1 ? args[mcpIdx + 1] : null

const capture = {
  args,
  cwd: process.cwd(),
  env: {
    SPRAWL_RUN_ID: process.env.SPRAWL_RUN_ID,
    SPRAWL_AGENT_ID: process.env.SPRAWL_AGENT_ID,
    SPRAWL_MCP_URL: process.env.SPRAWL_MCP_URL,
    SPRAWL_DB_PATH: process.env.SPRAWL_DB_PATH,
  },
  mcpConfig: mcpConfigPath ? JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8')) : null,
  ephemeralDir: mcpConfigPath ? path.dirname(mcpConfigPath) : null,
  received: [],
}
const save = () => fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(capture, null, 2))
save()

const sessionId = 'claude-sess-555'
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')

send({
  type: 'system',
  subtype: 'init',
  session_id: sessionId,
  cwd: process.cwd(),
  tools: ['Read', 'Bash'],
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
    save()
    turn += 1

    if (turn === 1) {
      send({
        type: 'assistant',
        session_id: sessionId,
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
          ],
        },
      })
      send({
        type: 'user',
        session_id: sessionId,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_1',
              content: [{ type: 'text', text: 'README.md' }],
              is_error: false,
            },
          ],
        },
      })
      send({
        type: 'stream_event',
        session_id: sessionId,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Found ' } },
      })
      send({
        type: 'stream_event',
        session_id: sessionId,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'README.md' } },
      })
      // Final assistant message must not duplicate already-streamed text deltas.
      send({
        type: 'assistant',
        session_id: sessionId,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Found README.md' }],
        },
      })
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: sessionId,
        result: 'Found README.md',
        usage: { input_tokens: 1200, output_tokens: 45 },
        total_cost_usd: 0.0085,
      })
    } else if (turn === 2) {
      // Streaming-input sessions report per-turn usage and cumulative total_cost_usd (0.0085 -> 0.0125).
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: sessionId,
        result: 'Turn 2 reply: ' + msg.message.content,
        usage: { input_tokens: 800, output_tokens: 30 },
        total_cost_usd: 0.0125,
      })
    } else if (turn === 3) {
      // Simulate conversation_reset (/clear) resetting cumulative total_cost_usd back to a fresh counter.
      send({
        type: 'system',
        subtype: 'conversation_reset',
        session_id: sessionId,
      })
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: sessionId,
        result: 'Post-reset reply',
        usage: { input_tokens: 300, output_tokens: 15 },
        total_cost_usd: 0.002,
      })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`,
    )

    const driver = createClaudeDriver({ command: fakeClaude })
    const handle = trackHandle(
      await driver.start(createBaseOptions(ws), {
        name: 'claude-test',
        harness: 'claude',
        model: 'claude-opus-4-6',
      }),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const turn1Events = await collectUntil(iterator, (event) => event.type === 'turn_complete')

    expect(handle.pid).toBeTypeOf('number')
    expect(handle.sessionId).toBe('claude-sess-555')
    expect(turn1Events.map((e) => e.type)).toEqual([
      'session',
      'tool_call',
      'tool_result',
      'text',
      'text',
      'usage',
      'turn_complete',
    ])
    expect(turn1Events[1]).toMatchObject({
      type: 'tool_call',
      toolCallId: 'toolu_1',
      toolName: 'Bash',
      toolArgs: { command: 'ls' },
    })
    expect(turn1Events[2]).toMatchObject({
      type: 'tool_result',
      toolCallId: 'toolu_1',
      toolName: 'Bash',
      toolOutput: 'README.md',
      isError: false,
    })
    expect(turn1Events[3]?.text).toBe('Found ')
    expect(turn1Events[4]?.text).toBe('README.md')
    expect(turn1Events[5]).toMatchObject({
      type: 'usage',
      tokensIn: 1200,
      tokensOut: 45,
      costUsd: 0.0085,
    })
    expect(turn1Events[6]).toMatchObject({
      type: 'turn_complete',
      text: 'Found README.md',
    })

    await handle.sendTurn('Now check tests.')
    const turn2Events = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(turn2Events.map((e) => e.type)).toEqual(['text', 'usage', 'turn_complete'])
    expect(turn2Events[0]?.text).toBe('Turn 2 reply: Now check tests.')
    expect(turn2Events[1]?.type).toBe('usage')
    expect(turn2Events[1]?.tokensIn).toBe(800)
    expect(turn2Events[1]?.tokensOut).toBe(30)
    // Cumulative total_cost_usd delta: 0.0125 - 0.0085 = 0.004
    expect(turn2Events[1]?.costUsd).toBeCloseTo(0.004, 8)

    await handle.sendTurn('Fresh after reset.')
    const turn3Events = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(turn3Events[1]?.costUsd).toBeCloseTo(0.002, 8)

    await handle.stop()
    const exitEvents = await collectUntil(iterator, (event) => event.type === 'exit')
    expect(exitEvents).toEqual([{ type: 'exit', exitCode: 0 }])
    await expect(handle.sendTurn('after stop')).rejects.toThrow('no longer running')

    const captured: unknown = JSON.parse(await readFile(capturePath, 'utf8'))
    expect(captured).toMatchObject({
      env: {
        SPRAWL_RUN_ID: 'run-101',
        SPRAWL_AGENT_ID: 'worker-claude',
        SPRAWL_MCP_URL: 'http://127.0.0.1:4666/mcp',
        SPRAWL_DB_PATH: '/tmp/sprawl/state.db',
      },
      mcpConfig: {
        mcpServers: {
          sprawl: { type: 'http', url: 'http://127.0.0.1:4666/mcp' },
        },
      },
      received: [
        {
          type: 'user',
          message: { role: 'user', content: 'Inspect the parser.' },
          parent_tool_use_id: null,
        },
        {
          type: 'user',
          message: { role: 'user', content: 'Now check tests.' },
          parent_tool_use_id: null,
        },
        {
          type: 'user',
          message: { role: 'user', content: 'Fresh after reset.' },
          parent_tool_use_id: null,
        },
      ],
    })
    expect(isRecord(captured)).toBe(true)
    if (isRecord(captured) && typeof captured['ephemeralDir'] === 'string') {
      await expect(access(captured['ephemeralDir'])).rejects.toThrow()
    }
  }, 15_000)

  it('surfaces MCP errors, error results, malformed JSON, and non-zero crash exits', async () => {
    const dir = await makeTempDir('sprawl-claude-err-')
    const fakeClaude = await createFakeScript(
      dir,
      'fake-claude-err.mjs',
      `#!${process.execPath}
process.stdout.write('not-json\\n')
process.stdout.write(JSON.stringify({
  type: 'system',
  subtype: 'init',
  session_id: 'claude-err-1',
  mcp_servers: [
    { name: 'healthy', status: 'connected' },
    { name: 'sprawl', status: 'failed' },
  ],
  mcp_server_errors: [{ name: 'bad-cfg', type: 'invalid_config', message: 'connection refused' }],
}) + '\\n')
process.stdout.write(JSON.stringify({
  type: 'assistant',
  session_id: 'claude-err-1',
  error: 'rate_limit',
  message: {
    role: 'assistant',
    content: [
      { type: 'tool_use', id: 'tu-2', name: 'Read', input: { path: '/etc/shadow' } },
      { type: 'tool_use', id: 'tu-2', name: 'Read', input: { path: '/etc/shadow' } },
    ],
  },
}) + '\\n')
process.stdout.write(JSON.stringify({
  type: 'user',
  session_id: 'claude-err-1',
  message: {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'tu-2', content: 'permission denied', is_error: true }],
  },
}) + '\\n')
process.stdout.write(JSON.stringify({
  type: 'result',
  subtype: 'error_max_turns',
  is_error: true,
  session_id: 'claude-err-1',
  errors: ['Exceeded max turns'],
}) + '\\n')
process.stderr.write('claude fatal error\\n')
process.exit(12)
`,
    )

    const driver = createClaudeDriver({ command: fakeClaude })
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir, { initialPrompt: '' }), {
        name: 'claude-err',
        harness: 'claude',
      }),
    )

    const events = await collectAll(handle.events())
    expect(events.map((e) => e.type)).toEqual([
      'error',
      'session',
      'error',
      'error',
      'error',
      'tool_call',
      'tool_result',
      'error',
      'turn_complete',
      'error',
      'exit',
    ])
    expect(events[2]?.text).toContain('connection refused')
    expect(events[3]?.text).toContain('failed')
    expect(events[3]?.text).toContain('sprawl')
    expect(events[4]?.text).toBe('rate_limit')
    expect(events[6]).toMatchObject({
      type: 'tool_result',
      toolCallId: 'tu-2',
      toolName: 'Read',
      toolOutput: 'permission denied',
      isError: true,
    })
    expect(events[7]?.text).toBe('Exceeded max turns')
    expect(events[9]).toMatchObject({
      type: 'error',
      text: 'claude fatal error',
      exitCode: 12,
    })
    expect(events[10]).toEqual({ type: 'exit', exitCode: 12 })
  })

  it('kills stubborn process groups cleanly via stop() with zero orphan leaks', async () => {
    const dir = await makeTempDir('sprawl-claude-stop-')
    const pidFile = path.join(dir, 'gc.pid')
    const fakeClaude = await createFakeScript(
      dir,
      'fake-claude-stubborn.mjs',
      `#!${process.execPath}
import { spawn } from 'node:child_process'
import fs from 'node:fs'
process.on('SIGTERM', () => {})
const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid))
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-stubborn' }) + '\\n')
setInterval(() => {}, 1000)
`,
    )

    const driver = createClaudeDriver({ command: fakeClaude })
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir, { initialPrompt: '', stopGraceMs: 120 }), {
        name: 'claude-stubborn',
        harness: 'claude',
      }),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const initEvents = await collectUntil(iterator, (event) => event.type === 'session')
    expect(initEvents[0]?.sessionId).toBe('claude-stubborn')

    const gcPid = Number.parseInt(await readFile(pidFile, 'utf8'), 10)
    expect(Number.isFinite(gcPid)).toBe(true)

    await handle.stop()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(() => process.kill(gcPid, 0)).toThrow()
  })

  it('passes ephemeral --settings with sandbox enabled in sandbox mode and cleans it up on stop()', async () => {
    const dir = await makeTempDir('sprawl-claude-sandbox-run-')
    const ws = path.join(dir, 'ws')
    const capturePath = path.join(dir, 'sandbox-capture.json')
    await mkdir(ws, { recursive: true })

    const fakeClaude = await createFakeScript(
      dir,
      'fake-claude-sandbox.mjs',
      `#!${process.execPath}
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const settingsIdx = args.indexOf('--settings')
const settingsPath = settingsIdx !== -1 ? args[settingsIdx + 1] : null
const mcpIdx = args.indexOf('--mcp-config')
const mcpConfigPath = mcpIdx !== -1 ? args[mcpIdx + 1] : null

const capture = {
  args,
  settingsPath,
  ephemeralDir: settingsPath ? path.dirname(settingsPath) : null,
  settings: settingsPath ? JSON.parse(fs.readFileSync(settingsPath, 'utf8')) : null,
  mcpConfig: mcpConfigPath ? JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8')) : null,
}
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(capture, null, 2))

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
send({ type: 'system', subtype: 'init', session_id: 'claude-sandbox-sess' })
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  if (chunk.includes('\\n')) {
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 'claude-sandbox-sess',
      result: 'Sandboxed turn ok',
    })
  }
})
process.stdin.on('end', () => process.exit(0))
`,
    )

    const driver = createClaudeDriver({ command: fakeClaude })
    const handle = trackHandle(
      await driver.start(createBaseOptions(ws, { sandbox: true }), {
        name: 'claude-sandbox-live',
        harness: 'claude',
      }),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const turnEvents = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(turnEvents.find((e) => e.type === 'turn_complete')?.text).toBe('Sandboxed turn ok')

    await handle.stop()

    const captured: unknown = JSON.parse(await readFile(capturePath, 'utf8'))
    expect(captured).toMatchObject({
      settings: {
        sandbox: {
          enabled: true,
          autoAllowBashIfSandboxed: true,
          allowUnsandboxedCommands: false,
        },
        permissions: {
          defaultMode: 'acceptEdits',
          allow: ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'mcp__sprawl__*'],
        },
      },
      mcpConfig: {
        mcpServers: {
          sprawl: { type: 'http', url: 'http://127.0.0.1:4666/mcp' },
        },
      },
    })
    expect(isRecord(captured)).toBe(true)
    if (isRecord(captured)) {
      const args = captured['args']
      expect(args).toEqual(
        expect.arrayContaining(['--settings', '--permission-mode', 'acceptEdits']),
      )
      expect(args).not.toContain('--dangerously-skip-permissions')
      expect(args).not.toContain('dontAsk')

      if (typeof captured['settingsPath'] === 'string') {
        await expect(access(captured['settingsPath'])).rejects.toThrow()
      }
      if (typeof captured['ephemeralDir'] === 'string') {
        await expect(access(captured['ephemeralDir'])).rejects.toThrow()
      }
    }
  })

  it('supports clean interrupt() preserving sessionId and resuming via --resume on next sendTurn()', async () => {
    const dir = await makeTempDir('sprawl-claude-interrupt-')
    const ws = path.join(dir, 'ws')
    const invocationsPath = path.join(dir, 'invocations.jsonl')
    await mkdir(ws, { recursive: true })

    const fakeClaude = await createFakeScript(
      dir,
      'fake-claude-interrupt.mjs',
      `#!${process.execPath}
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(invocationsPath)}, JSON.stringify(args) + '\\n')
const resumeIdx = args.indexOf('--resume')
const sessId = resumeIdx !== -1 ? args[resumeIdx + 1] : 'claude-sess-interrupt-1'
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
send({ type: 'system', subtype: 'init', session_id: sessId })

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
        type: 'stream_event',
        session_id: sessId,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'working...' } },
      })
    } else {
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: sessId,
        result: 'resumed:' + msg.message.content,
      })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`,
    )

    const driver = createClaudeDriver({ command: fakeClaude })
    const handle = trackHandle(
      await driver.start(createBaseOptions(ws, { initialPrompt: 'hang-turn', stopGraceMs: 250 }), {
        name: 'claude-interrupt',
        harness: 'claude',
      }),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const initial = await collectUntil(
      iterator,
      (event) => event.type === 'text' && event.text === 'working...',
    )
    expect(
      initial.some((e) => e.type === 'session' && e.sessionId === 'claude-sess-interrupt-1'),
    ).toBe(true)

    await handle.interrupt?.()
    expect(handle.sessionId).toBe('claude-sess-interrupt-1')

    await handle.sendTurn('redirected claude turn')
    const resumed = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(resumed.some((e) => e.type === 'error')).toBe(false)
    expect(resumed.some((e) => e.type === 'exit')).toBe(false)
    expect(resumed.find((e) => e.type === 'turn_complete')?.text).toBe(
      'resumed:redirected claude turn',
    )

    await handle.stop()

    const lines: unknown[] = (await readFile(invocationsPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line): unknown => JSON.parse(line))
    expect(lines).toHaveLength(2)
    expect(lines[0]).not.toContain('--resume')
    expect(lines[1]).toEqual(expect.arrayContaining(['--resume', 'claude-sess-interrupt-1']))
  })

  it('builds SDKUserMessage steer frames with priority:"next" and delivers live mid-turn steer() during active tool execution', async () => {
    const steerFrame = buildClaudeSteerMessage('Focus on mutex ordering', 'steer-uuid-1')
    expect(steerFrame).toEqual({
      type: 'user',
      message: { role: 'user', content: 'Focus on mutex ordering' },
      parent_tool_use_id: null,
      uuid: 'steer-uuid-1',
      priority: 'next',
      origin: { kind: 'human' },
    })

    const dir = await makeTempDir('sprawl-claude-live-steer-')
    const ws = path.join(dir, 'ws')
    const receivedPath = path.join(dir, 'received.jsonl')
    await mkdir(ws, { recursive: true })

    const fakeClaude = await createFakeScript(
      dir,
      'fake-claude-steer.mjs',
      `#!${process.execPath}
import fs from 'node:fs'
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
send({ type: 'system', subtype: 'init', session_id: 'claude-steer-sess-1' })

let inTurn = false
let initialUuid = null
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
    fs.appendFileSync(${JSON.stringify(receivedPath)}, JSON.stringify(msg) + '\\n')
    if (!inTurn) {
      inTurn = true
      initialUuid = msg.uuid ?? 'turn-1'
      send({
        type: 'assistant',
        session_id: 'claude-steer-sess-1',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'npm test' } }],
        },
      })
    } else {
      // Mid-turn steer received while tool_use is active: complete tool, incorporate steer, emit single result.
      send({
        type: 'user',
        session_id: 'claude-steer-sess-1',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok', is_error: false }],
        },
      })
      send({
        type: 'assistant',
        session_id: 'claude-steer-sess-1',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Steered answer: ' + msg.message.content }],
        },
      })
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'claude-steer-sess-1',
        result: 'Steered answer: ' + msg.message.content,
        user_message_uuids: [initialUuid, msg.uuid],
        queued_turn_count: 0,
        usage: { input_tokens: 120, output_tokens: 45 },
        total_cost_usd: 0.012,
      })
      inTurn = false
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`,
    )

    const driver = createClaudeDriver({ command: fakeClaude })
    expect(driver.supportsLiveSteer).toBe(true)

    const handle = trackHandle(
      await driver.start(createBaseOptions(ws, { initialPrompt: 'Run full test suite' }), {
        name: 'claude-steer',
        harness: 'claude',
      }),
    )
    expect(handle.supportsLiveSteer).toBe(true)

    const iterator = handle.events()[Symbol.asyncIterator]()
    const beforeSteer = await collectUntil(iterator, (event) => event.type === 'tool_call')
    expect(beforeSteer.some((e) => e.type === 'tool_call' && e.toolName === 'Bash')).toBe(true)

    // Mid-turn steer succeeds live without aborting tool_use
    const steered = await handle.steer?.('Skip slow integration tests')
    expect(steered).toBe(true)

    const afterSteer = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(afterSteer.some((e) => e.type === 'tool_result' && e.toolCallId === 'tool-1')).toBe(true)
    expect(afterSteer.find((e) => e.type === 'turn_complete')?.text).toBe(
      'Steered answer: Skip slow integration tests',
    )

    // Idle between turns -> steer() honestly returns false so caller queues/wakes instead
    expect(await handle.steer?.('idle steer should not send')).toBe(false)

    await handle.stop()
    expect(await handle.steer?.('stopped steer should return false')).toBe(false)

    const received: unknown[] = (await readFile(receivedPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line): unknown => JSON.parse(line))
    expect(received).toHaveLength(2)
    const secondFrame = received[1]
    expect(isRecord(secondFrame)).toBe(true)
    if (isRecord(secondFrame)) {
      expect(secondFrame['priority']).toBe('next')
      expect(secondFrame['origin']).toEqual({ kind: 'human' })
      expect(typeof secondFrame['uuid']).toBe('string')
    }
  })

  it('defers turn_complete across a boundary race when Claude reports queued_turn_count > 0 for a pending steer', async () => {
    const dir = await makeTempDir('sprawl-claude-steer-race-')
    const ws = path.join(dir, 'ws')
    await mkdir(ws, { recursive: true })

    const fakeClaude = await createFakeScript(
      dir,
      'fake-claude-race.mjs',
      `#!${process.execPath}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
send({ type: 'system', subtype: 'init', session_id: 'claude-race-1' })

let seen = 0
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
    seen += 1
    if (seen === 1) {
      send({
        type: 'stream_event',
        session_id: 'claude-race-1',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'first-part' } },
      })
    } else if (seen === 2) {
      // Simulate Turn 1 already finishing when steer arrived (queued_turn_count: 1),
      // followed immediately by Turn 2 answering the steered message.
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'claude-race-1',
        result: 'first-part',
        queued_turn_count: 1,
        usage: { input_tokens: 50, output_tokens: 10 },
        total_cost_usd: 0.005,
      })
      send({
        type: 'assistant',
        session_id: 'claude-race-1',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'second-part:' + msg.message.content }],
        },
      })
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'claude-race-1',
        result: 'second-part:' + msg.message.content,
        user_message_uuids: [msg.uuid],
        queued_turn_count: 0,
        usage: { input_tokens: 30, output_tokens: 15 },
        total_cost_usd: 0.009,
      })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`,
    )

    const driver = createClaudeDriver({ command: fakeClaude })
    const handle = trackHandle(
      await driver.start(createBaseOptions(ws, { initialPrompt: 'initial work' }), {
        name: 'claude-race',
        harness: 'claude',
      }),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    await collectUntil(iterator, (event) => event.type === 'text' && event.text === 'first-part')

    expect(await handle.steer?.('boundary steer')).toBe(true)

    const events = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    const turnCompletes = events.filter((e) => e.type === 'turn_complete')
    expect(turnCompletes).toHaveLength(1)
    expect(turnCompletes[0]?.text).toBe('second-part:boundary steer')
    // Usage deltas from both result frames are preserved accurately
    const usages = events.filter((e) => e.type === 'usage')
    expect(usages).toHaveLength(2)
    expect(usages[0]?.costUsd).toBeCloseTo(0.005, 6)
    expect(usages[1]?.costUsd).toBeCloseTo(0.004, 6)

    await handle.stop()
  })

  it('defers turn_complete across a pipe-buffer race when Turn 1 reports queued_turn_count: 0 with unattributed pendingSteerUuids', async () => {
    const dir = await makeTempDir('sprawl-claude-pipe-race-')
    const ws = path.join(dir, 'ws')
    await mkdir(ws, { recursive: true })

    const fakeClaude = await createFakeScript(
      dir,
      'fake-claude-pipe-race.mjs',
      `#!${process.execPath}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
send({ type: 'system', subtype: 'init', session_id: 'claude-pipe-race-1' })

let seen = 0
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
    seen += 1
    if (seen === 1) {
      send({
        type: 'stream_event',
        session_id: 'claude-pipe-race-1',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'turn1-part' } },
      })
    } else if (seen === 2) {
      // Simulate Turn 1 already writing result (with queued_turn_count: 0 and only Turn 1's
      // user_message_uuids) before Claude read the steer frame from stdin, followed by Turn 2
      // attributing the pending steer UUID via user_message_uuid.
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'claude-pipe-race-1',
        result: 'turn1-part',
        user_message_uuids: ['turn-1-uuid'],
        queued_turn_count: 0,
        usage: { input_tokens: 40, output_tokens: 10 },
        total_cost_usd: 0.004,
      })
      send({
        type: 'assistant',
        session_id: 'claude-pipe-race-1',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'turn2-steered:' + msg.message.content }],
        },
      })
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'claude-pipe-race-1',
        result: 'turn2-steered:' + msg.message.content,
        user_message_uuid: msg.uuid,
        queued_turn_count: 0,
        usage: { input_tokens: 25, output_tokens: 12 },
        total_cost_usd: 0.007,
      })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`,
    )

    const driver = createClaudeDriver({ command: fakeClaude })
    const handle = trackHandle(
      await driver.start(createBaseOptions(ws, { initialPrompt: 'initial work' }), {
        name: 'claude-pipe-race',
        harness: 'claude',
      }),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    await collectUntil(iterator, (event) => event.type === 'text' && event.text === 'turn1-part')

    expect(await handle.steer?.('late boundary steer')).toBe(true)

    const events = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    const turnCompletes = events.filter((e) => e.type === 'turn_complete')
    expect(turnCompletes).toHaveLength(1)
    expect(turnCompletes[0]?.text).toBe('turn2-steered:late boundary steer')

    const usages = events.filter((e) => e.type === 'usage')
    expect(usages).toHaveLength(2)
    expect(usages[0]?.costUsd).toBeCloseTo(0.004, 6)
    expect(usages[1]?.costUsd).toBeCloseTo(0.003, 6)

    await handle.stop()
  })

  it('returns false from steer() while interrupt() is in flight', async () => {
    const dir = await makeTempDir('sprawl-claude-steer-interrupt-')
    const ws = path.join(dir, 'ws')
    const receivedPath = path.join(dir, 'received.jsonl')
    await mkdir(ws, { recursive: true })

    const fakeClaude = await createFakeScript(
      dir,
      'fake-claude-steer-interrupt.mjs',
      `#!${process.execPath}
import fs from 'node:fs'
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
send({ type: 'system', subtype: 'init', session_id: 'claude-steer-int-1' })

process.on('SIGTERM', () => {
  setTimeout(() => process.exit(0), 120)
})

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
    fs.appendFileSync(${JSON.stringify(receivedPath)}, JSON.stringify(msg) + '\\n')
    if (msg.message.content === 'hang-for-interrupt') {
      send({
        type: 'stream_event',
        session_id: 'claude-steer-int-1',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'working...' } },
      })
    } else {
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'claude-steer-int-1',
        result: 'resumed:' + msg.message.content,
      })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`,
    )

    const driver = createClaudeDriver({ command: fakeClaude })
    const handle = trackHandle(
      await driver.start(
        createBaseOptions(ws, { initialPrompt: 'hang-for-interrupt', stopGraceMs: 400 }),
        {
          name: 'claude-steer-int',
          harness: 'claude',
        },
      ),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    await collectUntil(iterator, (event) => event.type === 'text' && event.text === 'working...')

    const interruptPromise = handle.interrupt?.()
    expect(await handle.steer?.('should not send during interrupt')).toBe(false)
    await interruptPromise

    await handle.sendTurn('fresh after interrupt')
    const resumed = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(resumed.find((e) => e.type === 'turn_complete')?.text).toBe(
      'resumed:fresh after interrupt',
    )

    await handle.stop()

    const received: unknown[] = (await readFile(receivedPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line): unknown => JSON.parse(line))
    expect(received).toHaveLength(2)
  })

  it.skipIf(process.platform === 'win32')(
    'rolls back pendingSteerUuids and returns false when writing steer() to stdin fails',
    async () => {
      const dir = await makeTempDir('sprawl-claude-steer-epipe-')
      const ws = path.join(dir, 'ws')
      const triggerPath = path.join(dir, 'emit-result.flag')
      await mkdir(ws, { recursive: true })

      const fakeClaude = await createFakeScript(
        dir,
        'fake-claude-steer-epipe.mjs',
        `#!${process.execPath}
import fs from 'node:fs'
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
send({ type: 'system', subtype: 'init', session_id: 'claude-epipe-1' })

// Read the initial prompt directly from fd 0 without creating a libuv process.stdin handle,
// then close fd 0 synchronously so the OS pipe read end is guaranteed closed before tool_call.
const byte = Buffer.alloc(1)
let line = ''
while (!line.includes('\\n')) {
  const n = fs.readSync(0, byte, 0, 1, null)
  if (n === 0) break
  line += byte.toString('utf8')
}
fs.closeSync(0)

send({
  type: 'assistant',
  session_id: 'claude-epipe-1',
  message: {
    role: 'assistant',
    content: [{ type: 'tool_use', id: 'tool-epipe', name: 'Read', input: { path: 'README.md' } }],
  },
})

const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(triggerPath)})) {
    clearInterval(timer)
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 'claude-epipe-1',
      result: 'turn-1-completed-cleanly',
      user_message_uuids: ['turn-1-uuid'],
      queued_turn_count: 0,
    })
    setTimeout(() => process.exit(0), 20)
  }
}, 10)
`,
      )

      const driver = createClaudeDriver({ command: fakeClaude })
      const handle = trackHandle(
        await driver.start(createBaseOptions(ws, { initialPrompt: 'start turn' }), {
          name: 'claude-epipe',
          harness: 'claude',
        }),
      )

      const iterator = handle.events()[Symbol.asyncIterator]()
      await collectUntil(iterator, (event) => event.type === 'tool_call')

      expect(await handle.steer?.('failed steer write')).toBe(false)

      // Trigger Turn 1's attributed result; if pendingSteerUuids was not rolled back,
      // turn_complete would be wrongly deferred because turn-1-uuid does not match the failed steer.
      await writeFile(triggerPath, 'go', 'utf8')
      const events = await collectUntil(iterator, (event) => event.type === 'turn_complete')
      expect(events.find((e) => e.type === 'turn_complete')?.text).toBe('turn-1-completed-cleanly')

      await handle.stop()
    },
  )
})
