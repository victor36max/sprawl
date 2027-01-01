import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isRecord,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
  type HarnessProfile,
} from '@/adapters/driver'
import {
  buildPiArgs,
  createPiDriver,
  preparePiSessionPaths,
  sanitizePiSessionId,
} from '@/adapters/pi'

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
    agentId: 'agent_beta_01',
    runId: 'run-999',
    workspacePath,
    systemPrompt: 'Use sprawl-ctl to share findings.',
    initialPrompt: 'Explore branch B.',
    mcpEndpointUrl: 'http://127.0.0.1:4888/mcp',
    env: {
      SPRAWL_DB_PATH: '/tmp/sprawl/run-999/state.db',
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

describe('pi helpers & argument builder', () => {
  it('omits --thinking when profile thinking or effort is literal "default"', () => {
    const args = buildPiArgs(
      createBaseOptions('/tmp/ws'),
      {
        name: 'pi-default',
        harness: 'pi',
        thinking: 'default',
        effort: 'default',
      },
      {
        sessionDir: '/tmp/run/pi-sessions/agent-1',
        sessionId: 'agent-1',
      },
    )
    expect(args).not.toContain('--thinking')
    expect(args).not.toContain('default')
  })

  it('sanitizes session IDs to satisfy pi [A-Za-z0-9._-] start/end alphanumeric rules', () => {
    expect(sanitizePiSessionId('agent-1.2_3')).toBe('agent-1.2_3')
    expect(sanitizePiSessionId('--weird/id!@#--')).toBe('weird-id')
    expect(sanitizePiSessionId('---')).toBe('sprawl-session')
  })

  it('builds verified --mode rpc args for default autonomous, ephemeral MCP, and sandbox modes', () => {
    const defaultArgs = buildPiArgs(
      createBaseOptions('/tmp/ws', { sandbox: false }),
      {
        name: 'pi-high',
        harness: 'pi',
        model: 'openai-codex/gpt-6.2-astra',
        thinking: 'high',
        extraArgs: ['--no-extensions'],
      },
      {
        sessionDir: '/tmp/run/pi-sessions/agent-1',
        sessionId: 'agent-1',
        systemPromptPath: '/tmp/eph/system-prompt.md',
        mcpExtensionPath: '/tmp/eph/sprawl-mcp-extension.mjs',
      },
    )

    expect(defaultArgs).toEqual([
      '--mode',
      'rpc',
      '--session-dir',
      '/tmp/run/pi-sessions/agent-1',
      '--session-id',
      'agent-1',
      '--append-system-prompt',
      '/tmp/eph/system-prompt.md',
      '--extension',
      'builtin:mcp',
      '--extension',
      '/tmp/eph/sprawl-mcp-extension.mjs',
      '--model',
      'openai-codex/gpt-6.2-astra',
      '--thinking',
      'high',
      '--approve',
      '--no-extensions',
    ])

    const noMcpArgs = buildPiArgs(
      createBaseOptions('/tmp/ws', { sandbox: false }),
      {
        name: 'pi-nomcp',
        harness: 'pi',
        extraArgs: ['--no-mcp'],
      },
      {
        sessionDir: '/tmp/run/pi-sessions/agent-1',
        sessionId: 'agent-1',
        mcpExtensionPath: '/tmp/eph/sprawl-mcp-extension.mjs',
      },
    )
    expect(noMcpArgs).not.toContain('--extension')

    const sandboxArgs = buildPiArgs(
      createBaseOptions('/tmp/ws', { sandbox: true }),
      {
        name: 'pi-sandbox',
        harness: 'pi',
        effort: 'medium',
      },
      {
        sessionDir: '/tmp/run/pi-sessions/agent-1',
        sessionId: 'agent-1',
        mcpExtensionPath: '/tmp/eph/sprawl-mcp-extension.mjs',
      },
    )
    expect(sandboxArgs).toContain('--extension')
    expect(sandboxArgs).toContain('/tmp/eph/sprawl-mcp-extension.mjs')
    expect(sandboxArgs).not.toContain('builtin:mcp')
    expect(sandboxArgs).toContain('--thinking')
    expect(sandboxArgs).toContain('medium')
    expect(sandboxArgs).toContain('--no-approve')
    expect(sandboxArgs).not.toContain('--approve')
    expect(sandboxArgs).not.toContain('--sandbox')
  })

  it('isolates sessionDir and ephemeral MCP extension inside runDir without mutating ~/.pi', async () => {
    const root = await makeTempDir('sprawl-pi-paths-')
    const ws = path.join(root, 'ws')
    const runDir = path.join(root, 'run')
    const paths = await preparePiSessionPaths(
      createBaseOptions(ws, { runDir, resumeSessionId: 'prev-session-7' }),
    )

    expect(paths.sessionDir).toBe(path.join(runDir, 'pi-sessions', 'agent_beta_01'))
    expect(paths.sessionId).toBe('prev-session-7')
    expect(paths.systemPromptPath).toBe(path.join(paths.ephemeralDir, 'system-prompt.md'))
    expect(await readFile(paths.systemPromptPath ?? '', 'utf8')).toContain(
      'Use sprawl-ctl to share findings.',
    )
    expect(paths.mcpExtensionPath).toBe(path.join(paths.ephemeralDir, 'sprawl-mcp-extension.mjs'))
    const extSource = await readFile(paths.mcpExtensionPath ?? '', 'utf8')
    expect(extSource).toContain("pi.registerMcpServer('sprawl'")
    expect(extSource).toContain('http://127.0.0.1:4888/mcp')
    expect(extSource).toContain("exposure: 'direct'")
    await expect(access(path.join(ws, '.pi'))).rejects.toThrow()
  })
})

describe('PiDriver integration with fake pi RPC CLI', () => {
  it('checks availability against executable and missing binaries', async () => {
    const dir = await makeTempDir('sprawl-pi-avail-')
    const fakePi = await createFakeScript(
      dir,
      'fake-pi.mjs',
      `#!${process.execPath}\nif (process.argv.includes('--version')) { console.log('1.10.0'); process.exit(0); }\n`,
    )

    const okDriver = createPiDriver({ command: fakePi })
    expect(okDriver.kind).toBe('pi')
    expect(await okDriver.checkAvailable()).toEqual({
      available: true,
      version: '1.10.0',
    })

    const missing = await createPiDriver({ command: path.join(dir, 'nope-pi') }).checkAvailable()
    expect(missing.available).toBe(false)
    expect(missing.reason).toContain('not found')
  })

  it('drives multi-turn JSON-RPC sessions, parses usage/cost, auto-cancels UI dialogs, and preserves runDir sessions', async () => {
    const dir = await makeTempDir('sprawl-pi-rpc-')
    const ws = path.join(dir, 'ws')
    const runDir = path.join(dir, 'run')
    const capturePath = path.join(dir, 'capture.json')
    await mkdir(ws, { recursive: true })

    const fakePi = await createFakeScript(
      dir,
      'fake-pi.mjs',
      `#!${process.execPath}
import fs from 'node:fs'

const args = process.argv.slice(2)
const sysIdx = args.indexOf('--append-system-prompt')
const sessionDirIdx = args.indexOf('--session-dir')
const sessionIdIdx = args.indexOf('--session-id')

const capture = {
  args,
  env: {
    SPRAWL_RUN_ID: process.env.SPRAWL_RUN_ID,
    SPRAWL_AGENT_ID: process.env.SPRAWL_AGENT_ID,
    SPRAWL_MCP_URL: process.env.SPRAWL_MCP_URL,
    SPRAWL_DB_PATH: process.env.SPRAWL_DB_PATH,
  },
  systemPrompt: sysIdx !== -1 ? fs.readFileSync(args[sysIdx + 1], 'utf8') : null,
  sessionDir: sessionDirIdx !== -1 ? args[sessionDirIdx + 1] : null,
  sessionId: sessionIdIdx !== -1 ? args[sessionIdIdx + 1] : null,
  commands: [],
}
const save = () => fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(capture, null, 2))
save()

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')

// Emit a benign status UI notification immediately on startup (must be ignored).
send({ type: 'extension_ui_request', id: 'ui-status-1', method: 'setStatus', statusKey: 'loop', statusText: 'ok' })

let buf = ''
let promptCount = 0
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, '')
    buf = buf.slice(idx + 1)
    if (!line) continue
    const cmd = JSON.parse(line)
    capture.commands.push(cmd)
    save()

    if (cmd.type === 'get_state') {
      send({
        id: cmd.id,
        type: 'response',
        command: 'get_state',
        success: true,
        data: {
          sessionId: capture.sessionId || 'pi-sess-1',
          isStreaming: false,
        },
      })
    } else if (cmd.type === 'prompt') {
      promptCount += 1
      if (promptCount === 1) {
        send({
          id: cmd.id,
          type: 'response',
          command: 'prompt',
          success: true,
          data: { disposition: 'started' },
        })
        // Send a blocking dialog request to ensure driver auto-cancels it instead of hanging.
        send({
          type: 'extension_ui_request',
          id: 'ui-confirm-1',
          method: 'confirm',
          title: 'Proceed?',
          message: 'Allow?',
        })
      } else if (promptCount === 2) {
        // Test "handled" disposition where Pi completes without emitting agent_settled.
        send({
          id: cmd.id,
          type: 'response',
          command: 'prompt',
          success: true,
          data: { disposition: 'handled' },
        })
      }
    } else if (cmd.type === 'extension_ui_response' && cmd.id === 'ui-confirm-1') {
      send({ type: 'agent_start' })
      send({ type: 'turn_start' })
      send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } })
      send({
        type: 'tool_execution_start',
        toolCallId: 'call-1',
        toolName: 'bash',
        args: { command: 'sprawl-ctl read-messages --json' },
      })
      send({
        type: 'tool_execution_end',
        toolCallId: 'call-1',
        toolName: 'bash',
        result: { content: [{ type: 'text', text: '[]' }] },
        isError: false,
      })
      send({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Result\\u2028with line sep' },
      })
      send({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Result\\u2028with line sep' }],
          stopReason: 'stop',
          usage: {
            input: 2500,
            output: 120,
            cacheRead: 400,
            cacheWrite: 0,
            totalTokens: 2620,
            cost: { input: 0.02, output: 0.0048, cacheRead: 0.0002, cacheWrite: 0, total: 0.025 },
          },
        },
      })
      send({ type: 'agent_end', messages: [], willRetry: false })
      send({ type: 'agent_settled', aborted: false })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`,
    )

    const driver = createPiDriver({ command: fakePi })
    expect(driver.supportsLiveSteer).toBe(true)
    const profile: HarnessProfile = {
      name: 'pi-default',
      harness: 'pi',
      model: 'openai-codex/gpt-6.2-astra',
      thinking: 'high',
    }
    const handle = trackHandle(await driver.start(createBaseOptions(ws, { runDir }), profile))
    expect(handle.supportsLiveSteer).toBe(true)

    const iterator = handle.events()[Symbol.asyncIterator]()
    const turn1Events = await collectUntil(iterator, (event) => event.type === 'turn_complete')

    expect(handle.pid).toBeTypeOf('number')
    expect(handle.sessionId).toBe('agent_beta_01')
    expect(turn1Events.map((e) => e.type)).toEqual([
      'session',
      'tool_call',
      'tool_result',
      'text',
      'usage',
      'turn_complete',
    ])
    expect(turn1Events[0]?.sessionId).toBe('agent_beta_01')
    expect(turn1Events[1]).toMatchObject({
      type: 'tool_call',
      toolCallId: 'call-1',
      toolName: 'bash',
      toolArgs: { command: 'sprawl-ctl read-messages --json' },
    })
    expect(turn1Events[2]).toMatchObject({
      type: 'tool_result',
      toolCallId: 'call-1',
      toolName: 'bash',
      toolOutput: '[]',
      isError: false,
    })
    expect(turn1Events[3]?.text).toBe('Result\u2028with line sep')
    expect(turn1Events[4]).toMatchObject({
      type: 'usage',
      tokensIn: 2500,
      tokensOut: 120,
      costUsd: 0.025,
    })
    expect(turn1Events[5]).toMatchObject({
      type: 'turn_complete',
      text: 'Result\u2028with line sep',
    })

    // Turn 2 tests "handled" disposition completing cleanly without waiting for agent_settled.
    await handle.sendTurn('/status')
    const turn2Events = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(turn2Events).toHaveLength(1)
    expect(turn2Events[0]?.type).toBe('turn_complete')

    await handle.stop()
    const exitEvents = await collectUntil(iterator, (event) => event.type === 'exit')
    expect(exitEvents).toEqual([{ type: 'exit', exitCode: 0 }])
    await expect(handle.sendTurn('after stop')).rejects.toThrow('no longer running')

    const captured: unknown = JSON.parse(await readFile(capturePath, 'utf8'))
    expect(captured).toMatchObject({
      env: {
        SPRAWL_RUN_ID: 'run-999',
        SPRAWL_AGENT_ID: 'agent_beta_01',
        SPRAWL_MCP_URL: 'http://127.0.0.1:4888/mcp',
        SPRAWL_DB_PATH: '/tmp/sprawl/run-999/state.db',
      },
    })
    expect(isRecord(captured)).toBe(true)
    if (isRecord(captured)) {
      expect(captured['systemPrompt']).toEqual(
        expect.stringContaining('Use sprawl-ctl to share findings.'),
      )
      expect(captured['commands']).toEqual(
        expect.arrayContaining([
          {
            type: 'extension_ui_response',
            id: 'ui-confirm-1',
            cancelled: true,
          },
        ]),
      )
      const sessionDir = captured['sessionDir']
      expect(typeof sessionDir).toBe('string')
      if (typeof sessionDir === 'string') {
        // Persistent runDir session storage survives stop() for sprawl resume.
        await expect(access(sessionDir)).resolves.toBeUndefined()
      }
    }
  })

  it('reports RPC command errors, retry/compaction failures, provider stopReason errors, extension errors, malformed JSON, and crash exits', async () => {
    const dir = await makeTempDir('sprawl-pi-err-')
    const fakePi = await createFakeScript(
      dir,
      'fake-pi-err.mjs',
      `#!${process.execPath}
process.stdout.write('{broken json\\n')
process.stdout.write(JSON.stringify({ id: 'p1', type: 'response', command: 'prompt', success: false, error: 'Model not found' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'extension_error', extensionPath: '/ext.ts', event: 'tool_call', error: 'ext boom' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'auto_retry_end', success: false, attempt: 3, finalError: '529 overloaded after retries' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: false, errorMessage: 'compaction failed' }) + '\\n')
process.stdout.write(JSON.stringify({
  type: 'message_end',
  message: {
    role: 'assistant',
    content: [{ type: 'text', text: 'partial fallback' }],
    stopReason: 'error',
    errorMessage: '403 upstream blocked',
    usage: { input: 10, output: 0, cost: { total: 0 } },
  },
}) + '\\n')
process.stdout.write(JSON.stringify({ type: 'agent_settled', aborted: false }) + '\\n')
process.stderr.write('unhandled pi crash\\n')
process.exit(9)
`,
    )

    const driver = createPiDriver({ command: fakePi })
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir, { initialPrompt: '' }), {
        name: 'pi-err',
        harness: 'pi',
      }),
    )

    const events = await collectAll(handle.events())
    expect(events.map((e) => e.type)).toEqual([
      'error',
      'error',
      'error',
      'error',
      'error',
      'text',
      'error',
      'usage',
      'turn_complete',
      'error',
      'exit',
    ])
    expect(events[1]).toMatchObject({ type: 'error', text: 'Model not found' })
    expect(events[2]).toMatchObject({ type: 'error', text: 'ext boom' })
    expect(events[3]).toMatchObject({ type: 'error', text: '529 overloaded after retries' })
    expect(events[4]).toMatchObject({ type: 'error', text: 'compaction failed' })
    expect(events[5]).toMatchObject({ type: 'text', text: 'partial fallback' })
    expect(events[6]).toMatchObject({ type: 'error', text: '403 upstream blocked' })
    expect(events[9]).toMatchObject({ type: 'error', text: 'unhandled pi crash', exitCode: 9 })
    expect(events[10]).toEqual({ type: 'exit', exitCode: 9 })
  })

  it('tears down stubborn process groups cleanly via stop() with zero orphan leaks', async () => {
    const dir = await makeTempDir('sprawl-pi-stop-')
    const pidFile = path.join(dir, 'gc.pid')
    const fakePi = await createFakeScript(
      dir,
      'fake-pi-stubborn.mjs',
      `#!${process.execPath}
import { spawn } from 'node:child_process'
import fs from 'node:fs'
process.on('SIGTERM', () => {})
const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid))
process.stdout.write(JSON.stringify({ id: 'sprawl-get-state', type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-stubborn', isStreaming: false } }) + '\\n')
setInterval(() => {}, 1000)
`,
    )

    const driver = createPiDriver({ command: fakePi })
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir, { initialPrompt: '', stopGraceMs: 120 }), {
        name: 'pi-stubborn',
        harness: 'pi',
      }),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const events = await collectUntil(iterator, (event) => event.type === 'session')
    expect(events[0]?.sessionId).toBe('pi-stubborn')

    const gcPid = Number.parseInt(await readFile(pidFile, 'utf8'), 10)
    await handle.stop()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(() => process.kill(gcPid, 0)).toThrow()
  })

  it('sends streamingBehavior:"followUp" while a prompt is in-flight before agent_start and resets after agent_settled', async () => {
    const dir = await makeTempDir('sprawl-pi-followup-')
    const ws = path.join(dir, 'ws')
    const capturePath = path.join(dir, 'commands.json')
    await mkdir(ws, { recursive: true })

    const fakePi = await createFakeScript(
      dir,
      'fake-pi-followup.mjs',
      `#!${process.execPath}
import fs from 'node:fs'

const commands = []
const save = () => fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(commands, null, 2))
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')

let buf = ''
let promptCount = 0
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, '')
    buf = buf.slice(idx + 1)
    if (!line) continue
    const cmd = JSON.parse(line)
    commands.push(cmd)
    save()

    if (cmd.type === 'get_state') {
      send({
        id: cmd.id,
        type: 'response',
        command: 'get_state',
        success: true,
        data: { sessionId: 'pi-followup-1', isStreaming: false },
      })
    } else if (cmd.type === 'prompt') {
      promptCount += 1
      if (promptCount === 1) {
        // Respond disposition: "started" WITHOUT emitting agent_start yet.
        send({
          id: cmd.id,
          type: 'response',
          command: 'prompt',
          success: true,
          data: { disposition: 'started' },
        })
      } else if (promptCount === 2) {
        send({
          id: cmd.id,
          type: 'response',
          command: 'prompt',
          success: true,
          data: { disposition: 'queued' },
        })
        // Now settle both turn 1 and its follow-up.
        send({ type: 'agent_start' })
        send({
          type: 'message_end',
          message: { role: 'assistant', content: [{ type: 'text', text: 'merged reply' }], stopReason: 'stop' },
        })
        send({ type: 'agent_settled', aborted: false })
      } else if (promptCount === 3) {
        send({
          id: cmd.id,
          type: 'response',
          command: 'prompt',
          success: true,
          data: { disposition: 'started' },
        })
        send({
          type: 'message_end',
          message: { role: 'assistant', content: [{ type: 'text', text: 'fresh turn' }], stopReason: 'stop' },
        })
        send({ type: 'agent_settled', aborted: false })
      }
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`,
    )

    const driver = createPiDriver({ command: fakePi })
    const handle = trackHandle(
      await driver.start(createBaseOptions(ws, { initialPrompt: 'Turn 1' }), {
        name: 'pi-followup',
        harness: 'pi',
      }),
    )

    // Immediately send Turn 2 before agent_start arrives (must include streamingBehavior: 'followUp').
    await handle.sendTurn('Urgent peer discovery')

    const iterator = handle.events()[Symbol.asyncIterator]()
    const firstBatch = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(firstBatch.some((e) => e.type === 'text' && e.text === 'merged reply')).toBe(true)

    // After agent_settled, Turn 3 must NOT set streamingBehavior.
    await handle.sendTurn('Turn 3 after settle')
    const secondBatch = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(secondBatch.some((e) => e.type === 'text' && e.text === 'fresh turn')).toBe(true)

    await handle.stop()

    const recorded: unknown = JSON.parse(await readFile(capturePath, 'utf8'))
    expect(Array.isArray(recorded)).toBe(true)
    if (Array.isArray(recorded)) {
      const prompts = recorded.filter((c) => isRecord(c) && c['type'] === 'prompt')
      expect(prompts).toHaveLength(3)
      expect(prompts[0]).toMatchObject({ message: 'Turn 1' })
      expect(isRecord(prompts[0]) ? prompts[0]['streamingBehavior'] : undefined).toBeUndefined()
      expect(prompts[1]).toMatchObject({
        message: 'Urgent peer discovery',
        streamingBehavior: 'followUp',
      })
      expect(prompts[2]).toMatchObject({ message: 'Turn 3 after settle' })
      expect(isRecord(prompts[2]) ? prompts[2]['streamingBehavior'] : undefined).toBeUndefined()
    }
  })

  it('deduplicates assistant error events emitted in both message_update and message_end', async () => {
    const dir = await makeTempDir('sprawl-pi-dedup-err-')
    const fakePi = await createFakeScript(
      dir,
      'fake-pi-dedup-err.mjs',
      `#!${process.execPath}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
send({ type: 'agent_start' })
send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } })
send({
  type: 'message_update',
  assistantMessageEvent: { type: 'error', error: { errorMessage: '429 rate limited' } },
})
send({
  type: 'message_end',
  message: {
    role: 'assistant',
    content: [],
    stopReason: 'error',
    errorMessage: '429 rate limited',
  },
})
// Second message has no message_update error, so message_end stopReason: aborted MUST still emit.
send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } })
send({
  type: 'message_end',
  message: {
    role: 'assistant',
    content: [],
    stopReason: 'aborted',
  },
})
send({ type: 'agent_settled', aborted: true })
process.exit(0)
`,
    )

    const driver = createPiDriver({ command: fakePi })
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir, { initialPrompt: '' }), {
        name: 'pi-dedup',
        harness: 'pi',
      }),
    )

    const events = await collectAll(handle.events())
    const errors = events.filter((e) => e.type === 'error')
    expect(errors).toHaveLength(2)
    expect(errors[0]?.text).toBe('429 rate limited')
    expect(errors[1]?.text).toBe('pi assistant message ended with stopReason "aborted"')
  })

  it('supports native mid-turn RPC steer() and abort interrupt() while keeping the persistent RPC process alive', async () => {
    const dir = await makeTempDir('sprawl-pi-steer-abort-')
    const ws = path.join(dir, 'ws')
    const capturePath = path.join(dir, 'rpc-commands.json')
    await mkdir(ws, { recursive: true })

    const fakePi = await createFakeScript(
      dir,
      'fake-pi-steer-abort.mjs',
      `#!${process.execPath}
import fs from 'node:fs'
const commands = []
const save = () => fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(commands, null, 2))
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')

let buf = ''
let streaming = false
const queuedSteers = []
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, '')
    buf = buf.slice(idx + 1)
    if (!line) continue
    const cmd = JSON.parse(line)
    commands.push(cmd)
    save()

    if (cmd.type === 'get_state') {
      send({
        id: cmd.id,
        type: 'response',
        command: 'get_state',
        success: true,
        data: { sessionId: 'pi-live-1', isStreaming: streaming },
      })
    } else if (cmd.type === 'prompt') {
      streaming = true
      send({
        id: cmd.id,
        type: 'response',
        command: 'prompt',
        success: true,
        data: { disposition: 'started' },
      })
      send({ type: 'agent_start' })
      send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } })
      send({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'working:' + cmd.message },
      })
      if (cmd.message === 'turn-after-abort') {
        streaming = false
        send({
          type: 'message_end',
          message: { role: 'assistant', content: [{ type: 'text', text: 'resumed:' + cmd.message }], stopReason: 'stop' },
        })
        send({ type: 'agent_settled', aborted: false })
      }
    } else if (cmd.type === 'steer') {
      queuedSteers.push(cmd.message)
      send({
        id: cmd.id,
        type: 'response',
        command: 'steer',
        success: true,
        data: { disposition: 'queued' },
      })
    } else if (cmd.type === 'clear_queue') {
      const drained = queuedSteers.splice(0)
      send({
        id: cmd.id,
        type: 'response',
        command: 'clear_queue',
        success: true,
        data: { steering: drained, followUp: [] },
      })
    } else if (cmd.type === 'abort') {
      streaming = false
      send({
        type: 'message_end',
        message: { role: 'assistant', content: [], stopReason: 'aborted' },
      })
      send({ type: 'agent_settled', aborted: true })
      send({
        id: cmd.id,
        type: 'response',
        command: 'abort',
        success: true,
      })
      // Mirror Pi 1.10.0 semantics: if queued steers were NOT cleared before abort, execute them!
      if (queuedSteers.length > 0) {
        const leakedSteer = queuedSteers.shift()
        send({ type: 'agent_start' })
        send({
          type: 'message_end',
          message: { role: 'assistant', content: [{ type: 'text', text: 'leaked-steer:' + leakedSteer }], stopReason: 'stop' },
        })
        send({ type: 'agent_settled', aborted: false })
      }
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`,
    )

    const driver = createPiDriver({ command: fakePi })
    const handle = trackHandle(
      await driver.start(createBaseOptions(ws, { initialPrompt: 'turn-1' }), {
        name: 'pi-live',
        harness: 'pi',
      }),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const started = await collectUntil(
      iterator,
      (event) => event.type === 'text' && event.text === 'working:turn-1',
    )
    expect(started.some((e) => e.type === 'session' && e.sessionId === 'pi-live-1')).toBe(true)
    const initialPid = handle.pid
    expect(initialPid).toBeTypeOf('number')

    // Live mid-turn steer succeeds while streaming.
    expect(await handle.steer?.('focus on edge cases')).toBe(true)

    // Native RPC clear_queue + abort interrupts the in-flight turn WITHOUT executing the queued steer or killing the process.
    await handle.interrupt?.()
    expect(handle.pid).toBe(initialPid)
    expect(handle.sessionId).toBe('pi-live-1')

    // When idle after abort, steer() returns false so callers fall back to sendTurn / wake.
    expect(await handle.steer?.('idle steer')).toBe(false)

    // Next sendTurn runs seamlessly on the SAME persistent RPC process with no spurious abort error or leaked steer.
    await handle.sendTurn('turn-after-abort')
    const resumedBatch = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(resumedBatch.some((e) => e.type === 'error')).toBe(false)
    expect(resumedBatch.some((e) => e.type === 'exit')).toBe(false)
    expect(resumedBatch.some((e) => e.text?.includes('leaked-steer:'))).toBe(false)
    expect(resumedBatch.find((e) => e.type === 'turn_complete')?.text).toBe(
      'resumed:turn-after-abort',
    )

    await handle.stop()

    const recorded: unknown = JSON.parse(await readFile(capturePath, 'utf8'))
    expect(Array.isArray(recorded)).toBe(true)
    if (Array.isArray(recorded)) {
      const types = recorded.filter(isRecord).map((cmd) => cmd['type'])
      const steerIdx = types.indexOf('steer')
      const clearQueueIdx = types.indexOf('clear_queue')
      const abortIdx = types.indexOf('abort')
      expect(steerIdx).toBeGreaterThan(-1)
      expect(clearQueueIdx).toBeGreaterThan(steerIdx)
      expect(abortIdx).toBeGreaterThan(clearQueueIdx)
    }
  })

  it('seeds handle.sessionId immediately from paths.sessionId before get_state responds and tolerates unsupported clear_queue', async () => {
    const dir = await makeTempDir('sprawl-pi-seed-sid-')
    const ws = path.join(dir, 'ws')
    await mkdir(ws, { recursive: true })

    const fakePi = await createFakeScript(
      dir,
      'fake-pi-delayed-state.mjs',
      `#!${process.execPath}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
let pendingGetStateId = null
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, '')
    buf = buf.slice(idx + 1)
    if (!line) continue
    const cmd = JSON.parse(line)
    if (cmd.type === 'get_state') {
      // Delay get_state response until after interrupt() is called.
      pendingGetStateId = cmd.id
    } else if (cmd.type === 'clear_queue') {
      // Simulate older Pi CLI returning unsupported clear_queue error.
      send({
        id: cmd.id,
        type: 'response',
        command: 'clear_queue',
        success: false,
        error: 'Unknown command: clear_queue',
      })
    } else if (cmd.type === 'abort') {
      send({ id: cmd.id, type: 'response', command: 'abort', success: true })
      if (pendingGetStateId) {
        send({
          id: pendingGetStateId,
          type: 'response',
          command: 'get_state',
          success: true,
          data: { sessionId: 'agent-1', isStreaming: false },
        })
        pendingGetStateId = null
      }
    } else if (cmd.type === 'prompt') {
      send({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } })
      send({ type: 'agent_start' })
      send({
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok:' + cmd.message }], stopReason: 'stop' },
      })
      send({ type: 'agent_settled', aborted: false })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`,
    )

    const driver = createPiDriver({ command: fakePi })
    const handle = trackHandle(
      await driver.start(createBaseOptions(ws, { agentId: 'agent-1', initialPrompt: '' }), {
        name: 'pi-seed',
        harness: 'pi',
      }),
    )

    // sessionId must already be seeded immediately before get_state returns!
    expect(handle.sessionId).toBe('agent-1')

    // Interrupting before get_state responds preserves sessionId and does NOT emit spurious clear_queue error.
    await handle.interrupt?.()
    expect(handle.sessionId).toBe('agent-1')

    await handle.sendTurn('hello after early interrupt')
    const iterator = handle.events()[Symbol.asyncIterator]()
    const batch = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(batch.some((e) => e.type === 'error')).toBe(false)
    // Confirm get_state still emits the initial session event even when sid matches seeded paths.sessionId.
    expect(batch.some((e) => e.type === 'session' && e.sessionId === 'agent-1')).toBe(true)
    expect(batch.find((e) => e.type === 'turn_complete')?.text).toBe(
      'ok:hello after early interrupt',
    )

    await handle.stop()
  })
})
