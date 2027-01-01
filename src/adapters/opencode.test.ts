import { existsSync } from 'node:fs'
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
import {
  buildOpenCodeArgs,
  buildOpenCodeConfig,
  createOpenCodeDriver,
  formatOpenCodeModelArg,
  OPENCODE_CONFIG_SCHEMA_URL,
  prepareOpenCodeEphemeralConfig,
} from '@/adapters/opencode'
import { isProcessGroupAlive } from '@/adapters/process'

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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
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

function parseJsonRecord(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text)
  if (!isRecord(parsed)) {
    throw new Error('Expected JSON object')
  }
  return parsed
}

function parseJsonStringArray(text: string): string[] {
  const parsed: unknown = JSON.parse(text)
  if (!Array.isArray(parsed) || !parsed.every((item): item is string => typeof item === 'string')) {
    throw new Error('Expected JSON string array')
  }
  return parsed
}

function createBaseOptions(
  workspacePath: string,
  overrides: Partial<AgentStartOptions> = {},
): AgentStartOptions {
  return {
    agentId: 'worker-opencode',
    runId: 'run-303',
    workspacePath,
    systemPrompt: 'Coordinate via sprawl MCP or sprawl-ctl.',
    initialPrompt: 'Inspect the parser hot path.',
    mcpEndpointUrl: 'http://127.0.0.1:4888/mcp',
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

describe('opencode argument & ephemeral config builders', () => {
  it('formats provider/model and #variant cleanly without duplicating variants or passing bare variants', () => {
    expect(
      formatOpenCodeModelArg({
        harness: 'opencode',
        model: 'openai/gpt-6.1-sol',
        effort: 'high',
      }),
    ).toBe('openai/gpt-6.1-sol#high')

    expect(
      formatOpenCodeModelArg({
        harness: 'opencode',
        model: 'anthropic/claude-sonnet-5-5',
        thinking: 'max',
      }),
    ).toBe('anthropic/claude-sonnet-5-5#max')

    // Explicit #variant in model is preserved rather than double-appended.
    expect(
      formatOpenCodeModelArg({
        harness: 'opencode',
        model: 'openai/gpt-6.1-sol#low',
        effort: 'high',
      }),
    ).toBe('openai/gpt-6.1-sol#low')

    // Literal "default" does not append #default.
    expect(
      formatOpenCodeModelArg({
        harness: 'opencode',
        model: 'anthropic/claude-sonnet-5-5',
        effort: 'default',
      }),
    ).toBe('anthropic/claude-sonnet-5-5')

    // Variant without a model is omitted because opencode run rejects bare variants.
    expect(
      formatOpenCodeModelArg({
        harness: 'opencode',
        effort: 'high',
      }),
    ).toBeUndefined()
  })

  it('builds autonomous, sandboxed, resume, and explicit --server args accurately', () => {
    const profile: HarnessProfile = {
      name: 'opencode-high',
      harness: 'opencode',
      model: 'openai/gpt-6.1-sol',
      effort: 'high',
      extraArgs: ['--agent', 'build'],
    }

    expect(buildOpenCodeArgs({ sandbox: false }, profile)).toEqual([
      'run',
      '--standalone',
      '--format',
      'json',
      '--archived',
      '--auto',
      '--model',
      'openai/gpt-6.1-sol#high',
      '--agent',
      'build',
    ])

    expect(
      buildOpenCodeArgs(
        { sandbox: true },
        { name: 'opencode-sandbox', harness: 'opencode' },
        'ses_abc123',
      ),
    ).toEqual(['run', '--standalone', '--format', 'json', '--archived', '--session', 'ses_abc123'])

    // Does not combine --standalone with caller-provided --server.
    const withServer = buildOpenCodeArgs(
      { sandbox: false },
      {
        name: 'opencode-remote',
        harness: 'opencode',
        extraArgs: ['--server', 'http://127.0.0.1:4096'],
      },
    )
    expect(withServer).not.toContain('--standalone')
    expect(withServer).toContain('--server')

    const withEqualsServer = buildOpenCodeArgs(
      { sandbox: false },
      {
        name: 'opencode-remote-eq',
        harness: 'opencode',
        extraArgs: ['--server=http://127.0.0.1:4096'],
      },
    )
    expect(withEqualsServer).not.toContain('--standalone')
  })

  it('builds ephemeral V2 OpenCode config with remote MCP, instructions, and autonomous vs sandbox permissions', async () => {
    const runDir = await makeTempDir('sprawl-opencode-run-')
    const workspaceDir = await makeTempDir('sprawl-opencode-ws-')

    const autoPaths = await prepareOpenCodeEphemeralConfig(
      createBaseOptions(workspaceDir, { runDir, sandbox: false }),
    )
    expect(autoPaths.ownedByDriver).toBe(true)
    expect(autoPaths.ephemeralDir.startsWith(path.join(runDir, 'ephemeral'))).toBe(true)
    expect(autoPaths.instructionsPath).toBe(
      path.join(autoPaths.ephemeralDir, 'sprawl-instructions.md'),
    )
    expect(await readFile(autoPaths.instructionsPath ?? '', 'utf8')).toBe(
      'Coordinate via sprawl MCP or sprawl-ctl.\n',
    )

    const parsedAuto = parseJsonRecord(autoPaths.configContent)
    expect(parsedAuto).toEqual({
      $schema: OPENCODE_CONFIG_SCHEMA_URL,
      share: 'disabled',
      automations: false,
      permissions: [{ action: '*', resource: '*', effect: 'allow' }],
      mcp: {
        servers: {
          sprawl: {
            type: 'remote',
            url: 'http://127.0.0.1:4888/mcp',
            oauth: false,
            codemode: false,
          },
        },
      },
      instructions: [autoPaths.instructionsPath],
    })
    expect(parseJsonRecord(await readFile(autoPaths.configPath, 'utf8'))).toEqual(parsedAuto)

    const sandboxConfig = buildOpenCodeConfig({ mcpEndpointUrl: '', sandbox: true })
    expect(sandboxConfig['mcp']).toBeUndefined()
    expect(sandboxConfig['instructions']).toBeUndefined()
    expect(sandboxConfig['permissions']).toEqual([
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'read', resource: '*', effect: 'allow' },
      { action: 'edit', resource: '*', effect: 'allow' },
      { action: 'glob', resource: '*', effect: 'allow' },
      { action: 'grep', resource: '*', effect: 'allow' },
      { action: 'external_directory', resource: '*', effect: 'deny' },
      { action: 'shell', resource: '*', effect: 'deny' },
      { action: 'webfetch', resource: '*', effect: 'deny' },
      { action: 'websearch', resource: '*', effect: 'deny' },
      { action: 'sprawl_*', resource: '*', effect: 'allow' },
    ])
  })
})

describe('OpenCodeDriver integration with fake opencode CLI', () => {
  it('checks availability against executable and missing binaries', async () => {
    const dir = await makeTempDir('sprawl-opencode-avail-')
    const fakeCli = await createFakeScript(
      dir,
      'fake-opencode.mjs',
      `#!${process.execPath}\nif (process.argv.includes('--version')) { console.log('2.7.0'); process.exit(0); }\n`,
    )

    const okDriver = createOpenCodeDriver({ command: fakeCli })
    expect(okDriver.kind).toBe('opencode')
    expect(await okDriver.checkAvailable()).toEqual({
      available: true,
      version: '2.7.0',
    })

    const missingDriver = createOpenCodeDriver({ command: path.join(dir, 'does-not-exist') })
    const missing = await missingDriver.checkAvailable()
    expect(missing.available).toBe(false)
    expect(missing.reason).toContain('not found')
  })

  it('runs multi-turn sessions with ephemeral OPENCODE_CONFIG_CONTENT, JSONL parsing, usage/cost, and --session resume', async () => {
    const dir = await makeTempDir('sprawl-opencode-multi-')
    const runDir = await makeTempDir('sprawl-opencode-rundir-')
    const ctlBinDir = await makeTempDir('sprawl-opencode-ctl-')
    const logPath = path.join(dir, 'invocations.jsonl')

    const fakeCli = await createFakeScript(
      dir,
      'fake-opencode-multi.mjs',
      `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs'

const args = process.argv.slice(2)
const stdinText = readFileSync(0, 'utf8')
const sessionFlagIdx = args.indexOf('--session')
const passedSession = sessionFlagIdx !== -1 ? args[sessionFlagIdx + 1] : null

appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  args,
  stdinText,
  cwd: process.cwd(),
  opencodeConfigContent: process.env.OPENCODE_CONFIG_CONTENT,
  sprawlRunId: process.env.SPRAWL_RUN_ID,
  sprawlAgentId: process.env.SPRAWL_AGENT_ID,
  sprawlDbPath: process.env.SPRAWL_DB_PATH,
  sprawlMcpUrl: process.env.SPRAWL_MCP_URL,
  pathHasCtl: (process.env.PATH || '').includes(${JSON.stringify(ctlBinDir)}),
}) + '\\n')

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
const sid = passedSession || 'ses_opencode_9001'

if (!passedSession) {
  emit({ type: 'step_start', timestamp: 1000, sessionID: sid, part: { id: 'prt_1', sessionID: sid, messageID: 'msg_1', type: 'step-start' } })
  emit({ type: 'reasoning', timestamp: 1001, sessionID: sid, part: { id: 'prt_r1', sessionID: sid, messageID: 'msg_1', type: 'reasoning', text: 'internal thoughts' } })
  emit({
    type: 'tool_use',
    timestamp: 1002,
    sessionID: sid,
    part: {
      partID: 'prt_t1',
      sessionID: sid,
      messageID: 'msg_1',
      type: 'tool',
      id: 'call_1',
      tool: 'sprawl_post_message',
      state: { status: 'completed', input: { channel: 'findings', body: 'ok' }, output: 'posted #1' },
    },
  })
  emit({
    type: 'tool_use',
    timestamp: 1003,
    sessionID: sid,
    part: {
      partID: 'prt_t2',
      sessionID: sid,
      messageID: 'msg_1',
      type: 'tool',
      callID: 'call_2',
      tool: 'shell',
      state: { status: 'error', input: { command: 'false' }, error: 'exit status 1' },
    },
  })
  emit({ type: 'text', timestamp: 1004, sessionID: sid, part: { id: 'prt_txt1', sessionID: sid, messageID: 'msg_1', type: 'text', text: 'Turn 1 complete.' } })
  emit({
    type: 'step_finish',
    timestamp: 1005,
    sessionID: sid,
    part: {
      id: 'prt_fin1',
      sessionID: sid,
      messageID: 'msg_1',
      type: 'step-finish',
      reason: 'stop',
      cost: 0.0125,
      tokens: { input: 1200, output: 350, reasoning: 80, cache: { read: 200, write: 0 } },
    },
  })
} else {
  emit({ type: 'step_start', timestamp: 2000, sessionID: sid, part: { id: 'prt_2', sessionID: sid, messageID: 'msg_2', type: 'step-start' } })
  emit({ type: 'text', timestamp: 2001, sessionID: sid, part: { id: 'prt_txt2', sessionID: sid, messageID: 'msg_2', type: 'text', text: 'Turn 2: ' + stdinText.trim() } })
  emit({
    type: 'step_finish',
    timestamp: 2002,
    sessionID: sid,
    part: {
      id: 'prt_fin2',
      sessionID: sid,
      messageID: 'msg_2',
      type: 'step-finish',
      reason: 'stop',
      cost: 0.005,
      tokens: { input: 400, output: 90, reasoning: 0, cache: { read: 100, write: 0 } },
    },
  })
}
process.exit(0)
`,
    )

    const driver = createOpenCodeDriver({ command: fakeCli })
    expect(driver.supportsLiveSteer).toBe(false)
    const handle = trackHandle(
      await driver.start(
        createBaseOptions(dir, {
          runDir,
          ctlBinDir,
          env: {},
        }),
        {
          name: 'opencode-pro',
          harness: 'opencode',
          model: 'anthropic/claude-sonnet-5-5',
          effort: 'high',
        },
      ),
    )
    expect(handle.supportsLiveSteer).toBe(false)
    expect('steer' in handle).toBe(false)

    const iterator = handle.events()[Symbol.asyncIterator]()
    const turn1 = await collectUntil(iterator, (event) => event.type === 'turn_complete')

    expect(handle.sessionId).toBe('ses_opencode_9001')
    expect(turn1.find((e) => e.type === 'session')?.sessionId).toBe('ses_opencode_9001')
    expect(turn1.filter((e) => e.type === 'text').map((e) => e.text)).toEqual(['Turn 1 complete.'])

    const toolCalls = turn1.filter((e) => e.type === 'tool_call')
    expect(toolCalls).toHaveLength(2)
    expect(toolCalls[0]).toMatchObject({
      toolCallId: 'call_1',
      toolName: 'sprawl_post_message',
      toolArgs: { channel: 'findings', body: 'ok' },
    })
    expect(toolCalls[1]).toMatchObject({
      toolCallId: 'call_2',
      toolName: 'shell',
    })

    const toolResults = turn1.filter((e) => e.type === 'tool_result')
    expect(toolResults).toEqual([
      expect.objectContaining({
        toolCallId: 'call_1',
        toolName: 'sprawl_post_message',
        toolOutput: 'posted #1',
        isError: false,
      }),
      expect.objectContaining({
        toolCallId: 'call_2',
        toolName: 'shell',
        toolOutput: 'exit status 1',
        isError: true,
      }),
    ])

    expect(turn1.find((e) => e.type === 'usage')).toMatchObject({
      tokensIn: 1200,
      tokensOut: 350,
      costUsd: 0.0125,
    })
    expect(turn1.at(-1)).toMatchObject({ type: 'turn_complete', text: 'Turn 1 complete.' })

    // Send turn 2 and verify --session resume
    await handle.sendTurn('Now optimize memory allocations.')
    const turn2 = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(turn2.filter((e) => e.type === 'text').map((e) => e.text)).toEqual([
      'Turn 2: Now optimize memory allocations.',
    ])
    expect(turn2.find((e) => e.type === 'usage')).toMatchObject({
      tokensIn: 400,
      tokensOut: 90,
      costUsd: 0.005,
    })

    // Inspect recorded invocations and ephemeral config
    const invocations = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => parseJsonRecord(line))
    expect(invocations).toHaveLength(2)

    const firstCall = invocations[0]
    expect(isRecord(firstCall)).toBe(true)
    expect(firstCall?.['args']).toEqual([
      'run',
      '--standalone',
      '--format',
      'json',
      '--archived',
      '--auto',
      '--model',
      'anthropic/claude-sonnet-5-5#high',
    ])
    expect(firstCall?.['stdinText']).toBe('Inspect the parser hot path.')
    expect(firstCall?.['sprawlRunId']).toBe('run-303')
    expect(firstCall?.['sprawlAgentId']).toBe('worker-opencode')
    expect(firstCall?.['sprawlDbPath']).toBe(path.join(runDir, 'state.db'))
    expect(firstCall?.['sprawlMcpUrl']).toBe('http://127.0.0.1:4888/mcp')
    expect(firstCall?.['pathHasCtl']).toBe(true)

    const injectedConfig = parseJsonRecord(String(firstCall?.['opencodeConfigContent']))
    expect(injectedConfig['mcp']).toEqual({
      servers: {
        sprawl: {
          type: 'remote',
          url: 'http://127.0.0.1:4888/mcp',
          oauth: false,
          codemode: false,
        },
      },
    })
    const rawInstructions = injectedConfig['instructions']
    expect(Array.isArray(rawInstructions)).toBe(true)
    const firstInstruction =
      Array.isArray(rawInstructions) && typeof rawInstructions[0] === 'string'
        ? rawInstructions[0]
        : ''
    expect(firstInstruction.length).toBeGreaterThan(0)
    const ephemeralDir = path.dirname(firstInstruction)
    expect(existsSync(ephemeralDir)).toBe(true)

    const secondCall = invocations[1]
    expect(secondCall?.['args']).toContain('--session')
    expect(secondCall?.['args']).toContain('ses_opencode_9001')

    await handle.stop()
    expect(existsSync(ephemeralDir)).toBe(false)
    await expect(handle.sendTurn('after stop')).rejects.toThrow('no longer running')
  }, 15_000)

  it('refuses follow-up turn if turn 1 did not emit a sessionID, and supports explicit resumeSessionId', async () => {
    const dir = await makeTempDir('sprawl-opencode-nosid-')
    const fakeCli = await createFakeScript(
      dir,
      'fake-opencode-nosid.mjs',
      `#!${process.execPath}
process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'no sid here' } }) + '\\n')
process.exit(0)
`,
    )

    const driver = createOpenCodeDriver({ command: fakeCli })
    const handle = trackHandle(
      await driver.start(createBaseOptions(dir), { name: 'opencode-nosid', harness: 'opencode' }),
    )
    const iterator = handle.events()[Symbol.asyncIterator]()
    await collectUntil(iterator, (event) => event.type === 'turn_complete')

    await expect(handle.sendTurn('second turn')).rejects.toThrow('no captured sessionID')
    await handle.stop()

    // With explicit resumeSessionId, Turn 1 receives --session immediately
    const captureArgsFile = path.join(dir, 'resume-args.json')
    const resumeCli = await createFakeScript(
      dir,
      'fake-opencode-resume.mjs',
      `#!${process.execPath}
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(captureArgsFile)}, JSON.stringify(process.argv.slice(2)))
process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses_existing_42', part: { type: 'text', text: 'resumed' } }) + '\\n')
process.exit(0)
`,
    )

    const resumed = trackHandle(
      await createOpenCodeDriver({ command: resumeCli }).start(
        createBaseOptions(dir, { resumeSessionId: 'ses_existing_42', sandbox: true }),
        { name: 'opencode-resume', harness: 'opencode' },
      ),
    )
    const resumeEvents = await collectUntil(
      resumed.events()[Symbol.asyncIterator](),
      (event) => event.type === 'turn_complete',
    )
    expect(resumeEvents.find((e) => e.type === 'text')?.text).toBe('resumed')
    const recordedArgs = parseJsonStringArray(await readFile(captureArgsFile, 'utf8'))
    expect(recordedArgs).toContain('--session')
    expect(recordedArgs).toContain('ses_existing_42')
    expect(recordedArgs).not.toContain('--auto')
    await resumed.stop()
  }, 15_000)

  it('surfaces JSON error records, malformed NDJSON, and non-zero process failures cleanly', async () => {
    const dir = await makeTempDir('sprawl-opencode-err-')
    const fakeErrCli = await createFakeScript(
      dir,
      'fake-opencode-err.mjs',
      `#!${process.execPath}
process.stdout.write('not-valid-json\\n')
process.stdout.write('42\\n')
process.stdout.write(JSON.stringify({ type: 'error', sessionID: 'ses_err', error: { type: 'provider', message: 'rate limit exceeded' } }) + '\\n')
process.exit(1)
`,
    )

    const handle = trackHandle(
      await createOpenCodeDriver({ command: fakeErrCli }).start(createBaseOptions(dir), {
        name: 'opencode-err',
        harness: 'opencode',
      }),
    )

    const events = await collectAll(handle.events())
    const errors = events.filter((e) => e.type === 'error').map((e) => e.text ?? '')
    expect(errors.some((msg) => msg.includes('Failed to parse opencode json output'))).toBe(true)
    expect(errors.some((msg) => msg.includes('Unexpected non-object JSON record'))).toBe(true)
    expect(errors).toContain('rate limit exceeded')
    expect(events.at(-1)).toEqual({ type: 'exit', exitCode: 1 })

    // Non-zero exit with stderr and v1 error.data.message shape
    const stderrCli = await createFakeScript(
      dir,
      'fake-opencode-stderr.mjs',
      `#!${process.execPath}
process.stdout.write(JSON.stringify({ type: 'error', sessionID: 'ses_v1', error: { data: { message: 'v1 nested error' } } }) + '\\n')
process.stderr.write('fatal backend disconnect\\n')
process.exit(2)
`,
    )
    const stderrHandle = trackHandle(
      await createOpenCodeDriver({ command: stderrCli }).start(createBaseOptions(dir), {
        name: 'opencode-stderr',
        harness: 'opencode',
      }),
    )
    const stderrEvents = await collectAll(stderrHandle.events())
    const stderrErrors = stderrEvents.filter((e) => e.type === 'error').map((e) => e.text ?? '')
    expect(stderrErrors).toContain('v1 nested error')
    expect(stderrErrors).toContain('fatal backend disconnect')
    expect(stderrEvents.at(-1)).toEqual({ type: 'exit', exitCode: 2 })

    // Spawn error for missing binary
    const missingHandle = trackHandle(
      await createOpenCodeDriver({ command: path.join(dir, 'no-such-opencode') }).start(
        createBaseOptions(dir),
        { name: 'opencode-missing', harness: 'opencode' },
      ),
    )
    const missingEvents = await collectAll(missingHandle.events())
    expect(
      missingEvents.some(
        (e) => e.type === 'error' && (e.text ?? '').includes('Failed to spawn opencode process'),
      ),
    ).toBe(true)
    expect(missingEvents.at(-1)?.type).toBe('exit')
  }, 15_000)

  it('terminates stubborn child and grandchild process groups cleanly on stop()', async () => {
    const dir = await makeTempDir('sprawl-opencode-kill-')
    const pidFile = path.join(dir, 'pids.txt')
    const ephemeralDir = path.join(dir, 'ephemeral-external')
    await mkdir(ephemeralDir, { recursive: true })

    const stubbornCli = await createFakeScript(
      dir,
      'fake-opencode-stubborn.mjs',
      `#!${process.execPath}
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
process.on('SIGTERM', () => {})
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' })
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid) + '\\n' + String(child.pid) + '\\n')
process.stdout.write(JSON.stringify({ type: 'step_start', sessionID: 'ses_hang' }) + '\\n')
setInterval(() => {}, 1000)
`,
    )

    const handle = trackHandle(
      await createOpenCodeDriver({ command: stubbornCli }).start(
        createBaseOptions(dir, { stopGraceMs: 120, ephemeralDir }),
        { name: 'opencode-hang', harness: 'opencode' },
      ),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    await collectUntil(iterator, (event) => event.type === 'session')

    const lines = (await readFile(pidFile, 'utf8')).trim().split('\n')
    const parentPid = Number(lines[0])
    const grandchildPid = Number(lines[1])
    if (process.platform !== 'win32') {
      expect(isProcessGroupAlive(parentPid)).toBe(true)
    }
    expect(isPidAlive(grandchildPid)).toBe(true)

    await handle.stop('SIGTERM')
    expect(isProcessGroupAlive(parentPid)).toBe(false)
    expect(isPidAlive(grandchildPid)).toBe(false)
    // Caller-owned ephemeralDir is preserved.
    expect(existsSync(ephemeralDir)).toBe(true)
  }, 15_000)

  it('supports clean interrupt() preserving sessionID and resuming via --session on next sendTurn()', async () => {
    const dir = await makeTempDir('sprawl-opencode-interrupt-')
    const invocationsPath = path.join(dir, 'invocations.jsonl')
    const fakeCli = await createFakeScript(
      dir,
      'fake-opencode-interrupt.mjs',
      `#!${process.execPath}
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(invocationsPath)}, JSON.stringify(args) + '\\n')
const chunks = []
process.stdin.on('data', (c) => chunks.push(c))
process.stdin.on('end', () => {
  const prompt = Buffer.concat(chunks).toString('utf8').trim()
  if (prompt === 'hang-opencode') {
    process.stdout.write(JSON.stringify({ type: 'step_start', sessionID: 'ses_int_1' }) + '\\n')
    setInterval(() => {}, 1000)
    return
  }
  process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses_int_1', part: { text: 'resumed:' + prompt } }) + '\\n')
  process.exit(0)
})
`,
    )

    const handle = trackHandle(
      await createOpenCodeDriver({ command: fakeCli }).start(
        createBaseOptions(dir, { initialPrompt: 'hang-opencode', stopGraceMs: 250 }),
        { name: 'opencode-int', harness: 'opencode' },
      ),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const started = await collectUntil(iterator, (event) => event.type === 'session')
    expect(started[0]?.sessionId).toBe('ses_int_1')

    await handle.interrupt?.()
    expect(handle.sessionId).toBe('ses_int_1')

    await handle.sendTurn('pivot opencode')
    const resumed = await collectUntil(iterator, (event) => event.type === 'turn_complete')
    expect(resumed.some((e) => e.type === 'error')).toBe(false)
    expect(resumed.some((e) => e.type === 'exit')).toBe(false)
    expect(resumed.find((e) => e.type === 'turn_complete')?.text).toBe('resumed:pivot opencode')

    await handle.stop()

    const lines: unknown[] = (await readFile(invocationsPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line): unknown => JSON.parse(line))
    expect(lines).toHaveLength(2)
    expect(lines[0]).not.toContain('--session')
    expect(lines[1]).toEqual(expect.arrayContaining(['--session', 'ses_int_1']))
  })
})
