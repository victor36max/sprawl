import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { ACP_METHOD_NOT_FOUND_CODE, AcpCliDriver, createAcpDriver } from '@/adapters/acp'
import {
  isRecord,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
  type HarnessProfile,
} from '@/adapters/driver'

const LogEntrySchema = z.array(z.record(z.string(), z.unknown()))

async function readMockLog(logPath: string): Promise<Array<Record<string, unknown>>> {
  return LogEntrySchema.parse(JSON.parse(await readFile(logPath, 'utf8')))
}

const tempDirs: string[] = []
const activeHandles: AgentSessionHandle[] = []

function trackHandle(handle: AgentSessionHandle): AgentSessionHandle {
  activeHandles.push(handle)
  return handle
}

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sprawl-acp-test-'))
  tempDirs.push(dir)
  return dir
}

async function writeMockAcpAgent(dir: string, name: string, source: string): Promise<string> {
  const filePath = path.join(dir, name)
  await writeFile(filePath, source, 'utf8')
  return filePath
}

function makeStartOptions(
  workspacePath: string,
  overrides: Partial<AgentStartOptions> = {},
): AgentStartOptions {
  return {
    agentId: 'a0',
    runId: 'run-acp-test',
    workspacePath,
    systemPrompt: 'Coordinate via sprawl MCP tools.',
    initialPrompt: 'Investigate the bug.',
    mcpEndpointUrl: 'http://127.0.0.1:43123/mcp',
    env: {},
    sandbox: false,
    stopGraceMs: 1_000,
    ...overrides,
  }
}

function makeNodeAcpProfile(
  scriptPath: string,
  overrides: Partial<HarnessProfile> = {},
): HarnessProfile {
  return {
    name: 'custom-acp',
    harness: 'acp',
    command: process.execPath,
    extraArgs: [scriptPath],
    ...overrides,
  }
}

async function waitForEvent(
  iterator: AsyncIterator<AgentTurnEvent>,
  predicate: (event: AgentTurnEvent) => boolean,
  collected: AgentTurnEvent[],
  timeoutMs = 10_000,
): Promise<AgentTurnEvent> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now())
    let timer: ReturnType<typeof setTimeout> | undefined
    const nextResult = await Promise.race([
      iterator.next(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), remaining)
        timer.unref()
      }),
    ])
    if (timer !== undefined) {
      clearTimeout(timer)
    }
    if (nextResult === null) {
      throw new Error(
        `Timed out waiting for ACP event. Collected: ${JSON.stringify(collected.map((e) => e.type))}`,
      )
    }
    if (nextResult.done) {
      throw new Error(
        `ACP event stream ended before predicate matched. Collected: ${JSON.stringify(collected.map((e) => e.type))}`,
      )
    }
    collected.push(nextResult.value)
    if (predicate(nextResult.value)) {
      return nextResult.value
    }
  }
  throw new Error('Timed out waiting for ACP event')
}

async function collectAllEvents(
  events: AsyncIterable<AgentTurnEvent>,
  timeoutMs = 10_000,
): Promise<AgentTurnEvent[]> {
  const result: AgentTurnEvent[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `Timed out collecting all ACP events. Collected so far: ${JSON.stringify(result.map((e) => e.type))}`,
        ),
      )
    }, timeoutMs)
    timer.unref()
  })
  try {
    await Promise.race([
      (async () => {
        for await (const event of events) {
          result.push(event)
        }
      })(),
      timeoutPromise,
    ])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
  return result
}

/**
 * Deterministic mock ACP v1 agent implementing JSON-RPC 2.0 over stdio:
 * - initialize (returns configurable capabilities & protocolVersion)
 * - session/new, session/load (replaying history), session/resume, session/close
 * - session/set_config_option (model + thought_level)
 * - session/prompt (streams agent_thought_chunk, agent_message_chunk, tool_call,
 *   tool_call_update, usage_update, notice, permission requests, unsupported client RPC)
 * - session/cancel (interrupts delayed turns with stopReason: "cancelled")
 */
const MOCK_ACP_AGENT_SCRIPT = `
import { readFileSync, writeFileSync } from 'node:fs'

const configPath = process.env.MOCK_ACP_CONFIG_PATH
const logPath = process.env.MOCK_ACP_LOG_PATH
const cfg = configPath ? JSON.parse(readFileSync(configPath, 'utf8')) : {}
const receivedLog = []

function recordLog(entry) {
  receivedLog.push(entry)
  if (logPath) {
    writeFileSync(logPath, JSON.stringify(receivedLog, null, 2), 'utf8')
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n')
}

let sessionCounter = 0
let cumulativeCost = 0
let activePrompt = null
let pendingClientCalls = new Map()
let nextClientReqId = 9000

function callClient(method, params) {
  return new Promise((resolve) => {
    const id = nextClientReqId++
    pendingClientCalls.set(String(id), resolve)
    send({ jsonrpc: '2.0', id, method, params })
  })
}

async function handlePrompt(req) {
  const { id, params } = req
  const sessionId = params.sessionId
  const promptText = Array.isArray(params.prompt)
    ? params.prompt.map((b) => (b && b.type === 'text' ? b.text : '')).join('')
    : ''

  if (promptText.includes('TRIGGER_REFUSAL')) {
    send({ jsonrpc: '2.0', id, result: { stopReason: 'refusal' } })
    return
  }

  if (promptText.includes('TRIGGER_RPC_ERROR')) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: 'Internal mock agent error' },
    })
    return
  }

  if (promptText.includes('TRIGGER_SLOW')) {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Starting slow work...' },
        },
      },
    })
    const timer = setTimeout(() => {
      activePrompt = null
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: ' finished slowly.' },
          },
        },
      })
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    }, 5000)
    activePrompt = { id, sessionId, timer }
    return
  }

  // Emit agent thought (should NOT leak to text)
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'internal reasoning' },
      },
    },
  })

  if (promptText.includes('TRIGGER_PERMISSION')) {
    const permResp = await callClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'tc-perm-1',
        title: 'Run shell command',
        name: 'bash',
        kind: 'execute',
      },
      options: [
        { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
      ],
    })
    recordLog({ kind: 'permission_response', response: permResp })

    const unsupportedResp = await callClient('terminal/create', { command: 'ls' })
    recordLog({ kind: 'unsupported_response', response: unsupportedResp })
  }

  // Stream tool_call + tool_call_update
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'Read src/app.ts',
        name: 'read_file',
        kind: 'read',
        status: 'in_progress',
        rawInput: { path: 'src/app.ts' },
      },
    },
  })

  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        status: 'completed',
        content: [
          { type: 'content', content: { type: 'text', text: 'export const ok = true' } },
          { type: 'diff', path: '/repo/src/app.ts', newText: 'export const ok = true' },
        ],
      },
    },
  })

  // Stream text chunks
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Echo: ' },
      },
    },
  })
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: promptText },
      },
    },
  })

  // Cumulative session cost update
  cumulativeCost += 0.02
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'usage_update',
        used: 1200,
        size: 128000,
        cost: { amount: Number(cumulativeCost.toFixed(4)), currency: 'USD' },
      },
    },
  })

  if (promptText.includes('TRIGGER_NOTICE_ERROR')) {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'notice',
          severity: 'error',
          title: 'Rate limit warning',
          description: 'Slowing down requests',
        },
      },
    })
  }

  send({
    jsonrpc: '2.0',
    id,
    result: {
      stopReason: 'end_turn',
      usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
    },
  })
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let nl = buffer.indexOf('\\n')
  while (nl !== -1) {
    const line = buffer.slice(0, nl).replace(/\\r$/, '')
    buffer = buffer.slice(nl + 1)
    if (line.length > 0) {
      const msg = JSON.parse(line)
      recordLog({ kind: 'inbound', msg })

      // Client response to agent-initiated request
      if (msg.id !== undefined && msg.method === undefined) {
        const resolver = pendingClientCalls.get(String(msg.id))
        if (resolver) {
          pendingClientCalls.delete(String(msg.id))
          resolver(msg)
        }
      } else if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: cfg.protocolVersion ?? 1,
            agentCapabilities: cfg.agentCapabilities ?? {
              loadSession: true,
              mcpCapabilities: { http: true, sse: false },
              sessionCapabilities: {
                systemPrompt: {},
                close: {},
              },
            },
            agentInfo: { name: 'mock-acp-agent', version: '0.1.0' },
          },
        })
      } else if (msg.method === 'session/new') {
        sessionCounter += 1
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'acp-sess-' + String(sessionCounter),
            configOptions: cfg.configOptions ?? [
              { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'default', options: [] },
              { id: 'thought_level', name: 'Reasoning', category: 'thought_level', type: 'select', currentValue: 'medium', options: [] },
            ],
          },
        })
      } else if (msg.method === 'session/load') {
        if (cfg.failLoad) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32002, message: 'Session not found' },
          })
        } else {
          // Replay historical message per ACP spec before returning session/load response
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: msg.params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'REPLAYED_OLD_HISTORY' },
              },
            },
          })
          send({ jsonrpc: '2.0', id: msg.id, result: {} })
        }
      } else if (msg.method === 'session/resume') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'session/set_config_option') {
        send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } })
      } else if (msg.method === 'session/prompt') {
        void handlePrompt(msg)
      } else if (msg.method === 'session/cancel') {
        if (activePrompt) {
          clearTimeout(activePrompt.timer)
          const cancelled = activePrompt
          activePrompt = null
          send({
            jsonrpc: '2.0',
            id: cancelled.id,
            result: { stopReason: 'cancelled' },
          })
        }
      } else if (msg.method === 'session/close') {
        send({ jsonrpc: '2.0', id: msg.id, result: null })
      }
    }
    nl = buffer.indexOf('\\n')
  }
})

process.stdin.on('end', () => {
  process.exit(0)
})
`

afterEach(async () => {
  await Promise.allSettled(activeHandles.splice(0).map((handle) => handle.stop('SIGKILL')))
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('AcpCliDriver availability', () => {
  it('reports availability truthfully via checkAvailable()', async () => {
    const bare = createAcpDriver()
    const bareRes = await bare.checkAvailable()
    expect(bareRes.available).toBe(false)
    expect(bareRes.reason).toContain('HarnessProfile.command')

    const missing = createAcpDriver({ command: 'definitely-nonexistent-acp-bin-xyz-999' })
    const missingRes = await missing.checkAvailable()
    expect(missingRes.available).toBe(false)

    const valid = createAcpDriver({ command: process.execPath })
    const validRes = await valid.checkAvailable()
    expect(validRes.available).toBe(true)
  })
})

describe('AcpCliDriver end-to-end JSON-RPC stdio lifecycle', () => {
  it('completes initialize, session/new, config options, streaming prompt, permissions, multi-turn, and clean shutdown', async () => {
    const dir = await createTempDir()
    const scriptPath = await writeMockAcpAgent(dir, 'mock-acp.mjs', MOCK_ACP_AGENT_SCRIPT)
    const logPath = path.join(dir, 'acp-log.json')

    const driver = new AcpCliDriver()
    const handle = trackHandle(
      await driver.start(
        makeStartOptions(dir, {
          initialPrompt: 'Hello ACP TRIGGER_PERMISSION TRIGGER_NOTICE_ERROR',
          env: { MOCK_ACP_LOG_PATH: logPath },
        }),
        makeNodeAcpProfile(scriptPath, {
          model: 'custom-model-1',
          effort: 'high',
        }),
      ),
    )

    expect(handle.sessionId).toBe('acp-sess-1')
    expect(handle.supportsLiveSteer).toBe(false)

    const collected: AgentTurnEvent[] = []
    const iter = handle.events()[Symbol.asyncIterator]()

    await waitForEvent(iter, (e) => e.type === 'turn_complete', collected)

    expect(collected.some((e) => e.type === 'session' && e.sessionId === 'acp-sess-1')).toBe(true)
    expect(collected.some((e) => e.type === 'tool_call' && e.toolName === 'read_file')).toBe(true)
    expect(
      collected.some(
        (e) =>
          e.type === 'tool_result' &&
          e.toolName === 'read_file' &&
          e.isError === false &&
          e.toolOutput?.includes('export const ok = true'),
      ),
    ).toBe(true)

    const textCombined = collected
      .filter((e) => e.type === 'text')
      .map((e) => e.text ?? '')
      .join('')
    expect(textCombined).toContain('Echo: Hello ACP')
    expect(textCombined).not.toContain('internal reasoning')

    // Usage events: cost delta from usage_update + tokens from PromptResponse.usage
    expect(collected.some((e) => e.type === 'usage' && e.costUsd === 0.02)).toBe(true)
    expect(
      collected.some((e) => e.type === 'usage' && e.tokensIn === 100 && e.tokensOut === 25),
    ).toBe(true)
    expect(
      collected.some((e) => e.type === 'error' && e.text?.includes('Rate limit warning')),
    ).toBe(true)

    // Turn 2 on same warm session — verifies cumulative cost delta (0.04 - 0.02 = 0.02)
    const turn2StartIdx = collected.length
    await handle.sendTurn('Second turn prompt')
    await waitForEvent(iter, (e) => e.type === 'turn_complete', collected)
    const turn2Events = collected.slice(turn2StartIdx)
    const turn2Text = turn2Events
      .filter((e) => e.type === 'text')
      .map((e) => e.text ?? '')
      .join('')
    expect(turn2Text).toBe('Echo: Second turn prompt')
    const turn2Cost = turn2Events.find((e) => e.type === 'usage' && e.costUsd !== undefined)
    expect(turn2Cost?.costUsd).toBeCloseTo(0.02, 5)

    // Clean shutdown
    await handle.stop('SIGTERM')
    await waitForEvent(iter, (e) => e.type === 'exit', collected)

    // Verify exact ACP JSON-RPC frames exchanged
    const log = await readMockLog(logPath)
    const methods = log
      .filter((entry) => entry['kind'] === 'inbound')
      .map((entry) => (isRecord(entry['msg']) ? entry['msg']['method'] : undefined))
    expect(methods).toContain('initialize')
    expect(methods).toContain('session/new')
    expect(methods).toContain('session/set_config_option')
    expect(methods).toContain('session/prompt')
    expect(methods).toContain('session/close')

    const permEntry = log.find((e) => e['kind'] === 'permission_response')?.['response']
    expect(isRecord(permEntry) ? permEntry['result'] : undefined).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-always' },
    })

    const unsupportedEntry = log.find((e) => e['kind'] === 'unsupported_response')?.['response']
    const unsupportedError = isRecord(unsupportedEntry) ? unsupportedEntry['error'] : undefined
    expect(isRecord(unsupportedError) ? unsupportedError['code'] : undefined).toBe(
      ACP_METHOD_NOT_FOUND_CODE,
    )
  })

  it('rejects execute permissions in sandbox mode', async () => {
    const dir = await createTempDir()
    const scriptPath = await writeMockAcpAgent(dir, 'mock-acp-sb.mjs', MOCK_ACP_AGENT_SCRIPT)
    const logPath = path.join(dir, 'acp-sb-log.json')

    const driver = new AcpCliDriver()
    const handle = trackHandle(
      await driver.start(
        makeStartOptions(dir, {
          sandbox: true,
          initialPrompt: 'TRIGGER_PERMISSION',
          env: { MOCK_ACP_LOG_PATH: logPath },
        }),
        makeNodeAcpProfile(scriptPath),
      ),
    )

    const collected: AgentTurnEvent[] = []
    const iter = handle.events()[Symbol.asyncIterator]()
    await waitForEvent(iter, (e) => e.type === 'turn_complete', collected)
    await handle.stop('SIGTERM')

    const log = await readMockLog(logPath)
    const permEntry = log.find((e) => e['kind'] === 'permission_response')?.['response']
    expect(isRecord(permEntry) ? permEntry['result'] : undefined).toEqual({
      outcome: { outcome: 'selected', optionId: 'reject-once' },
    })
  })

  it('interrupts an in-flight turn via ACP session/cancel and resumes cleanly on the next turn', async () => {
    const dir = await createTempDir()
    const scriptPath = await writeMockAcpAgent(dir, 'mock-acp-cancel.mjs', MOCK_ACP_AGENT_SCRIPT)

    const driver = new AcpCliDriver()
    const handle = trackHandle(
      await driver.start(
        makeStartOptions(dir, { initialPrompt: 'TRIGGER_SLOW' }),
        makeNodeAcpProfile(scriptPath),
      ),
    )

    const collected: AgentTurnEvent[] = []
    const iter = handle.events()[Symbol.asyncIterator]()

    // Wait for first chunk of slow turn
    await waitForEvent(
      iter,
      (e) => e.type === 'text' && (e.text?.includes('Starting slow work') ?? false),
      collected,
    )

    // Interrupt via session/cancel
    await handle.interrupt?.()

    // Send a new turn immediately after cancel on the same warm session
    const afterCancelIdx = collected.length
    await handle.sendTurn('Fresh follow-up after cancel')
    const completed = await waitForEvent(iter, (e) => e.type === 'turn_complete', collected)
    expect(completed.text).toBe('Echo: Fresh follow-up after cancel')

    // Ensure cancelled turn did not emit a spurious error
    const errors = collected.slice(0, afterCancelIdx).filter((e) => e.type === 'error')
    expect(errors).toHaveLength(0)

    await handle.stop('SIGTERM')
  })

  it('resumes sessions via session/load (suppressing replayed history) and falls back to session/new when load fails', async () => {
    const dir = await createTempDir()
    const scriptPath = await writeMockAcpAgent(dir, 'mock-acp-load.mjs', MOCK_ACP_AGENT_SCRIPT)

    // 1. Successful session/load suppresses REPLAYED_OLD_HISTORY
    const driver = new AcpCliDriver()
    const resumedHandle = trackHandle(
      await driver.start(
        makeStartOptions(dir, {
          resumeSessionId: 'prev-session-42',
          initialPrompt: 'Continue work',
        }),
        makeNodeAcpProfile(scriptPath),
      ),
    )
    expect(resumedHandle.sessionId).toBe('prev-session-42')

    const resumedEvents: AgentTurnEvent[] = []
    const iter1 = resumedHandle.events()[Symbol.asyncIterator]()
    await waitForEvent(iter1, (e) => e.type === 'turn_complete', resumedEvents)

    const resumedText = resumedEvents
      .filter((e) => e.type === 'text')
      .map((e) => e.text ?? '')
      .join('')
    expect(resumedText).toBe('Echo: Continue work')
    expect(resumedText).not.toContain('REPLAYED_OLD_HISTORY')
    await resumedHandle.stop('SIGTERM')

    // 2. Failed session/load falls back to session/new and prepends systemPrompt if unadvertised
    const cfgPath = path.join(dir, 'fail-load-cfg.json')
    await writeFile(
      cfgPath,
      JSON.stringify({
        failLoad: true,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: false, sse: false },
          sessionCapabilities: {},
        },
      }),
      'utf8',
    )

    const fallbackHandle = trackHandle(
      await driver.start(
        makeStartOptions(dir, {
          resumeSessionId: 'stale-session-99',
          systemPrompt: 'SYSTEM_INSTRUCTIONS',
          initialPrompt: 'USER_PROMPT',
          env: { MOCK_ACP_CONFIG_PATH: cfgPath },
        }),
        makeNodeAcpProfile(scriptPath),
      ),
    )
    expect(fallbackHandle.sessionId).toBe('acp-sess-1')

    const fbEvents: AgentTurnEvent[] = []
    const iter2 = fallbackHandle.events()[Symbol.asyncIterator]()
    await waitForEvent(iter2, (e) => e.type === 'turn_complete', fbEvents)
    const fbText = fbEvents
      .filter((e) => e.type === 'text')
      .map((e) => e.text ?? '')
      .join('')
    expect(fbText).toContain('SYSTEM_INSTRUCTIONS')
    expect(fbText).toContain('USER_PROMPT')
    await fallbackHandle.stop('SIGTERM')
  })

  it('surfaces refusal, RPC error, incompatible protocolVersion, and missing command cleanly', async () => {
    const dir = await createTempDir()
    const scriptPath = await writeMockAcpAgent(dir, 'mock-acp-err.mjs', MOCK_ACP_AGENT_SCRIPT)
    const driver = new AcpCliDriver()

    // Refusal + RPC error during prompt turns
    const handle = trackHandle(
      await driver.start(
        makeStartOptions(dir, { initialPrompt: 'TRIGGER_REFUSAL' }),
        makeNodeAcpProfile(scriptPath),
      ),
    )
    const events: AgentTurnEvent[] = []
    const iter = handle.events()[Symbol.asyncIterator]()
    await waitForEvent(iter, (e) => e.type === 'turn_complete', events)
    expect(events.some((e) => e.type === 'error' && e.text?.includes('refused'))).toBe(true)

    const rpcErrStart = events.length
    await handle.sendTurn('TRIGGER_RPC_ERROR')
    await waitForEvent(iter, (e) => e.type === 'turn_complete', events)
    expect(
      events
        .slice(rpcErrStart)
        .some((e) => e.type === 'error' && e.text?.includes('Internal mock agent error')),
    ).toBe(true)
    await handle.stop('SIGTERM')

    // Incompatible protocolVersion stops process and emits error + exit
    const badProtoPath = path.join(dir, 'bad-proto.json')
    await writeFile(badProtoPath, JSON.stringify({ protocolVersion: 99 }), 'utf8')
    const badHandle = trackHandle(
      await driver.start(
        makeStartOptions(dir, {
          initialPrompt: '',
          env: { MOCK_ACP_CONFIG_PATH: badProtoPath },
        }),
        makeNodeAcpProfile(scriptPath),
      ),
    )
    const badEvents = await collectAllEvents(badHandle.events())
    expect(badEvents.some((e) => e.type === 'error' && e.text?.includes('protocolVersion'))).toBe(
      true,
    )
    expect(badEvents.some((e) => e.type === 'exit')).toBe(true)

    // Missing profile.command rejects cleanly
    await expect(
      driver.start(makeStartOptions(dir), { name: 'broken-acp', harness: 'acp' }),
    ).rejects.toThrow(/requires a non-empty command/i)
  })

  it('handles spawn ENOENT and immediate child exit during initialize without unhandled rejections', async () => {
    const dir = await createTempDir()
    const driver = new AcpCliDriver()
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      // 1. Spawn ENOENT (nonexistent executable)
      const missingCommand = path.join(dir, 'does-not-exist-acp-binary')
      const missingHandle = trackHandle(
        await driver.start(makeStartOptions(dir), {
          name: 'missing-acp',
          harness: 'acp',
          command: missingCommand,
        }),
      )
      const missingEvents = await collectAllEvents(missingHandle.events())
      expect(
        missingEvents.some((e) => e.type === 'error' && (e.text ?? '').includes('Failed to spawn')),
      ).toBe(true)
      expect(missingEvents.some((e) => e.type === 'exit')).toBe(true)

      // 2. Immediate exit before reading initialize request
      const crashScript = await writeMockAcpAgent(
        dir,
        'crash-immediately.mjs',
        'process.stderr.write("fatal startup error\\n"); process.exit(2);\n',
      )
      const crashHandle = trackHandle(
        await driver.start(makeStartOptions(dir), makeNodeAcpProfile(crashScript)),
      )
      const crashEvents = await collectAllEvents(crashHandle.events())
      expect(
        crashEvents.some(
          (e) => e.type === 'error' && (e.text ?? '').includes('fatal startup error'),
        ),
      ).toBe(true)
      expect(crashEvents.some((e) => e.type === 'exit' && e.exitCode === 2)).toBe(true)

      // Flush microtask/macrotask queues so any detached rejection would surface here.
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
