import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createFakeNodeCli } from '../../tools/test-fake-cli'
import {
  isRecord,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
  type HarnessProfile,
} from '@/adapters/driver'
import {
  buildGrokArgs,
  buildGrokAuthenticateParams,
  buildGrokEnv,
  createGrokDriver,
  GROK_DEFAULT_COMMAND,
  GrokDriver,
  selectGrokAcpAuthMethod,
} from '@/adapters/grok'
import { resolveExecutableOnPath } from '@/adapters/path-utils'
import { buildSpawnPlan, isProcessGroupAlive } from '@/adapters/process'

const LogSchema = z.array(z.record(z.string(), z.unknown()))

const tempDirs: string[] = []
const activeHandles: AgentSessionHandle[] = []

function trackHandle(handle: AgentSessionHandle): AgentSessionHandle {
  activeHandles.push(handle)
  return handle
}

async function createTempDir(prefix = 'sprawl-grok-test-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeExecutable(dir: string, filename: string, content: string): Promise<string> {
  return createFakeNodeCli(dir, filename, content)
}

function makeStartOptions(
  workspacePath: string,
  overrides: Partial<AgentStartOptions> = {},
): AgentStartOptions {
  return {
    agentId: 'a1',
    runId: 'run-grok-test',
    workspacePath,
    systemPrompt: 'Coordinate via sprawl MCP tools.',
    initialPrompt: 'Inspect the parser bug.',
    mcpEndpointUrl: 'http://127.0.0.1:43210/mcp',
    env: {},
    sandbox: false,
    stopGraceMs: 1_000,
    ...overrides,
  }
}

function makeGrokProfile(command: string, overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return {
    name: 'grok-main',
    harness: 'grok',
    command,
    ...overrides,
  }
}

async function readJsonLog(logPath: string): Promise<Array<Record<string, unknown>>> {
  return LogSchema.parse(JSON.parse(await readFile(logPath, 'utf8')))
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
        `Timed out waiting for grok event. Collected: ${JSON.stringify(collected.map((e) => e.type))}`,
      )
    }
    if (nextResult.done) {
      throw new Error(
        `grok event stream ended early. Collected: ${JSON.stringify(collected.map((e) => e.type))}`,
      )
    }
    collected.push(nextResult.value)
    if (predicate(nextResult.value)) {
      return nextResult.value
    }
  }
  throw new Error('Timed out waiting for grok event')
}

async function collectAllEvents(
  events: AsyncIterable<AgentTurnEvent>,
  timeoutMs = 10_000,
): Promise<AgentTurnEvent[]> {
  const collected: AgentTurnEvent[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `Timed out collecting grok events. Collected: ${JSON.stringify(collected.map((e) => e.type))}`,
        ),
      )
    }, timeoutMs)
    timer.unref()
  })
  try {
    await Promise.race([
      (async () => {
        for await (const event of events) {
          collected.push(event)
        }
      })(),
      timeout,
    ])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
  return collected
}

/**
 * Generates an executable Node mock of `grok` implementing `--version` and
 * `grok [--no-auto-update] agent [--no-leader] ... stdio` ACP JSON-RPC 2.0.
 */
function buildMockGrokExecutableSource(config: {
  readonly logPath: string
  readonly versionOutput?: string
  readonly authMethods?: readonly { readonly id: string; readonly name?: string }[]
  readonly defaultAuthMethodId?: string
  readonly failResume?: boolean
  readonly currentModelValue?: string
  readonly currentEffortValue?: string
  readonly askPermissionsOnPrompt?: boolean
  readonly stallOnInitialize?: boolean
  readonly stallOnPrompt?: boolean
  readonly htmlStderrExitCode?: number
}): string {
  const serialized = JSON.stringify(config)
  return `#!${process.execPath}
import fs from 'node:fs';
const cfg = ${serialized};
const argv = process.argv.slice(2);

if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write((cfg.versionOutput ?? 'grok 2.0.31 (mock) [unified]') + '\\n');
  process.exit(0);
}

const log = [];
function saveLog(entry) {
  log.push(entry);
  fs.writeFileSync(cfg.logPath, JSON.stringify(log, null, 2));
}

saveLog({
  type: 'spawn',
  argv,
  env: {
    GROK_DISABLE_AUTOUPDATER: process.env.GROK_DISABLE_AUTOUPDATER ?? null,
    GROK_SANDBOX: process.env.GROK_SANDBOX ?? null,
    GROK_SANDBOX_AUTO_ALLOW_BASH: process.env.GROK_SANDBOX_AUTO_ALLOW_BASH ?? null,
    SPRAWL_RUN_ID: process.env.SPRAWL_RUN_ID ?? null,
    SPRAWL_AGENT_ID: process.env.SPRAWL_AGENT_ID ?? null,
    SPRAWL_MCP_URL: process.env.SPRAWL_MCP_URL ?? null,
    XAI_API_KEY: process.env.XAI_API_KEY ? '[SET]' : null,
  },
});

if (typeof cfg.htmlStderrExitCode === 'number') {
  process.stderr.write(
    'HTTP 502 Bad Gateway: <!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body><h1>Bad Gateway</h1><p>Cloudflare edge error</p><span>Ray ID: abc12345def67890</span></body></html>\\n',
  );
  process.exit(cfg.htmlStderrExitCode);
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

let activePromptId = null;
let turnCounter = 0;
let pendingPermissionResolve = null;

function askPermission(id, toolCall, options) {
  return new Promise((resolve) => {
    pendingPermissionResolve = resolve;
    send({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: { sessionId: 'grok-sess-1', toolCall, options },
    });
  });
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', async (chunk) => {
  buffer += chunk;
  const lines = buffer.split('\\n');
  buffer = lines.pop() ?? '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const msg = JSON.parse(line);
    saveLog({ type: 'rpc_in', msg });

    if (msg.id !== undefined && msg.method === undefined && pendingPermissionResolve) {
      const resolve = pendingPermissionResolve;
      pendingPermissionResolve = null;
      resolve(msg.result);
      continue;
    }

    if (msg.method === 'initialize') {
      if (cfg.stallOnInitialize) {
        return;
      }
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            mcpCapabilities: { http: true, sse: true },
            sessionCapabilities: { list: {}, resume: {}, close: {} },
          },
          authMethods: cfg.authMethods ?? [
            { id: 'cached_token', name: 'cached_token' },
            { id: 'grok.com', name: 'Grok Build' },
          ],
          _meta: {
            defaultAuthMethodId: cfg.defaultAuthMethodId ?? 'cached_token',
            agentVersion: '2.0.31',
          },
        },
      });
      continue;
    }

    if (msg.method === 'authenticate') {
      send({ jsonrpc: '2.0', id: msg.id, result: { _meta: { auth_mode: 'headless' } } });
      continue;
    }

    if (msg.method === 'session/resume') {
      if (cfg.failResume) {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32002, message: 'Session not resumable in-memory' },
        });
        continue;
      }
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: msg.params.sessionId,
          configOptions: [
            { id: 'model', category: 'model', currentValue: cfg.currentModelValue ?? 'grok-4.7' },
            { id: 'reasoning_effort', category: 'thought_level', currentValue: cfg.currentEffortValue ?? 'high' },
          ],
        },
      });
      continue;
    }

    if (msg.method === 'session/load') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'replayed history should be suppressed' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          configOptions: [
            { id: 'model', category: 'model', currentValue: cfg.currentModelValue ?? 'grok-4.7' },
          ],
        },
      });
      continue;
    }

    if (msg.method === 'session/new') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: 'grok-sess-1',
          configOptions: [
            { id: 'model', category: 'model', currentValue: cfg.currentModelValue ?? 'grok-4.7' },
            { id: 'reasoning_effort', category: 'thought_level', currentValue: cfg.currentEffortValue ?? 'high' },
          ],
        },
      });
      continue;
    }

    if (msg.method === 'session/set_config_option') {
      send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
      continue;
    }

    if (msg.method === 'session/cancel') {
      if (activePromptId !== null) {
        const cancelledId = activePromptId;
        activePromptId = null;
        send({
          jsonrpc: '2.0',
          id: cancelledId,
          result: { stopReason: 'cancelled' },
        });
      }
      continue;
    }

    if (msg.method === 'session/prompt') {
      turnCounter += 1;
      activePromptId = msg.id;
      const promptText = msg.params?.prompt?.[0]?.text ?? '';

      if (cfg.stallOnPrompt && turnCounter === 1) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: msg.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Working...' },
            },
          },
        });
        continue;
      }

      if (cfg.askPermissionsOnPrompt) {
        const readDecision = await askPermission(
          'perm-read',
          { toolCallId: 'tc-read', name: 'Read', kind: 'read' },
          [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
          ],
        );
        saveLog({ type: 'permission_decision', tool: 'Read', decision: readDecision });

        const mcpDecision = await askPermission(
          'perm-mcp',
          { toolCallId: 'tc-mcp', name: 'sprawl__post_message', kind: 'other' },
          [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
          ],
        );
        saveLog({ type: 'permission_decision', tool: 'sprawl__post_message', decision: mcpDecision });

        const shellDecision = await askPermission(
          'perm-shell',
          { toolCallId: 'tc-shell', name: 'Bash', kind: 'execute' },
          [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
          ],
        );
        saveLog({ type: 'permission_decision', tool: 'Bash', decision: shellDecision });
      }

      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-' + turnCounter,
            name: 'sprawl__read_messages',
            rawInput: { channel: 'root' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-' + turnCounter,
            name: 'sprawl__read_messages',
            status: 'completed',
            rawOutput: { count: turnCounter },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Turn ' + turnCounter + ': ' + promptText.slice(0, 40) },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            inputTokens: 100 * turnCounter,
            outputTokens: 25 * turnCounter,
            cost: { amount: 0.01 * turnCounter, currency: 'USD' },
          },
        },
      });
      activePromptId = null;
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn' },
      });
      continue;
    }

    if (msg.method === 'session/close') {
      send({ jsonrpc: '2.0', id: msg.id, result: { _meta: { 'x.ai/closeOutcome': 'closed' } } });
      continue;
    }
  }
});

process.stdin.on('end', () => {
  process.exit(0);
});
`
}

afterEach(async () => {
  while (activeHandles.length > 0) {
    const handle = activeHandles.pop()
    if (handle !== undefined) {
      await handle.stop('SIGKILL').catch(() => {})
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
})

describe('grok argument, env, and ACP auth builders', () => {
  it('builds verified grok agent stdio arguments for autonomous and sandboxed modes', () => {
    expect(buildGrokArgs({ sandbox: false }, { name: 'grok', harness: 'grok' })).toEqual([
      '--no-auto-update',
      'agent',
      '--no-leader',
      '--always-approve',
      'stdio',
    ])

    expect(
      buildGrokArgs(
        { sandbox: false },
        {
          name: 'grok-deep',
          harness: 'grok',
          model: 'grok-4.7',
          effort: 'xhigh',
        },
      ),
    ).toEqual([
      '--no-auto-update',
      'agent',
      '--no-leader',
      '-m',
      'grok-4.7',
      '--reasoning-effort',
      'xhigh',
      '--always-approve',
      'stdio',
    ])

    // Sandbox omits --always-approve and falls back to profile.thinking when effort is unset
    expect(
      buildGrokArgs(
        { sandbox: true },
        {
          name: 'grok-safe',
          harness: 'grok',
          model: 'grok-4.6',
          thinking: 'medium',
        },
      ),
    ).toEqual([
      '--no-auto-update',
      'agent',
      '--no-leader',
      '-m',
      'grok-4.6',
      '--reasoning-effort',
      'medium',
      'stdio',
    ])

    // Respects explicit extraArgs without duplicating flags or stdio subcommand
    expect(
      buildGrokArgs(
        { sandbox: false },
        {
          name: 'grok-custom',
          harness: 'grok',
          model: 'grok-4.7',
          effort: 'high',
          extraArgs: ['--leader', '--model=grok-5-beta', '--effort=max', '--debug', 'stdio'],
        },
      ),
    ).toEqual([
      '--no-auto-update',
      'agent',
      '--always-approve',
      '--leader',
      '--model=grok-5-beta',
      '--effort=max',
      '--debug',
      'stdio',
    ])

    // Always keeps --no-auto-update before the agent subcommand even when listed in extraArgs
    expect(
      buildGrokArgs(
        { sandbox: false },
        {
          name: 'grok-extra-flag',
          harness: 'grok',
          extraArgs: ['--no-auto-update', '--debug'],
        },
      ),
    ).toEqual(['--no-auto-update', 'agent', '--no-leader', '--always-approve', '--debug', 'stdio'])
  })

  it('builds isolated Grok env vars without mutating global config', () => {
    const workspace = '/tmp/ws-grok'
    const autoEnv = buildGrokEnv(
      makeStartOptions(workspace, { ctlBinDir: '/tmp/sprawl-ctl-bin' }),
      { name: 'grok', harness: 'grok', model: 'grok-4.7', effort: 'high' },
      { PATH: '/usr/bin' },
    )
    expect(autoEnv['GROK_DISABLE_AUTOUPDATER']).toBe('1')
    expect(autoEnv['GROK_SANDBOX']).toBeUndefined()
    expect(autoEnv['SPRAWL_MCP_URL']).toBe('http://127.0.0.1:43210/mcp')
    expect(autoEnv['SPRAWL_MODEL']).toBe('grok-4.7')
    expect(autoEnv['SPRAWL_EFFORT']).toBe('high')
    expect(autoEnv['PATH']).toContain('/tmp/sprawl-ctl-bin')

    const sandboxEnv = buildGrokEnv(
      makeStartOptions(workspace, { sandbox: true }),
      { name: 'grok', harness: 'grok' },
      { PATH: '/usr/bin' },
    )
    expect(sandboxEnv['GROK_DISABLE_AUTOUPDATER']).toBe('1')
    expect(sandboxEnv['GROK_SANDBOX']).toBe('workspace')
    expect(sandboxEnv['GROK_SANDBOX_AUTO_ALLOW_BASH']).toBe('0')

    // Caller override for GROK_SANDBOX is preserved
    const customSandboxEnv = buildGrokEnv(
      makeStartOptions(workspace, { sandbox: true, env: { GROK_SANDBOX: 'strict' } }),
      { name: 'grok', harness: 'grok' },
      { PATH: '/usr/bin' },
    )
    expect(customSandboxEnv['GROK_SANDBOX']).toBe('strict')
  })

  it('selects non-interactive ACP auth methods per official docs and rejects interactive-only auth', () => {
    const methodsBoth = {
      authMethods: [{ id: 'xai.api_key' }, { id: 'cached_token' }, { id: 'grok.com' }],
    }
    expect(selectGrokAcpAuthMethod(methodsBoth, { XAI_API_KEY: 'xai-test-placeholder' })).toBe(
      'xai.api_key',
    )
    expect(selectGrokAcpAuthMethod(methodsBoth, {})).toBe('cached_token')

    expect(
      buildGrokAuthenticateParams(methodsBoth, { XAI_API_KEY: 'xai-test-placeholder' }),
    ).toEqual({
      methodId: 'xai.api_key',
      _meta: { headless: true },
    })

    // Falls back to non-interactive defaultAuthMethodId
    expect(
      selectGrokAcpAuthMethod(
        {
          authMethods: [{ id: 'enterprise_oidc' }, { id: 'grok.com' }],
          _meta: { defaultAuthMethodId: 'enterprise_oidc' },
        },
        {},
      ),
    ).toBe('enterprise_oidc')

    // Omitted/empty authMethods requires no authenticate RPC
    expect(selectGrokAcpAuthMethod({}, {})).toBeUndefined()
    expect(selectGrokAcpAuthMethod({ authMethods: [] }, {})).toBeUndefined()

    // Interactive browser auth only -> actionable error
    expect(() =>
      selectGrokAcpAuthMethod(
        {
          authMethods: [{ id: 'grok.com' }],
          _meta: { defaultAuthMethodId: 'grok.com' },
        },
        {},
      ),
    ).toThrow(/grok login/i)
  })
})

describe('GrokDriver availability and cross-platform Windows spawn support', () => {
  it('detects mock grok binary via PATH and reports version, or unavailable when missing', async () => {
    const dir = await createTempDir()
    const binDir = path.join(dir, 'bin')
    const grokPath = await writeExecutable(
      dir,
      'grok',
      `#!${process.execPath}
process.stdout.write('grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]\\n');
process.exit(0);
`,
    )

    const resolved = await resolveExecutableOnPath(GROK_DEFAULT_COMMAND, {
      env: { PATH: dir },
    })
    expect(resolved).toBe(grokPath)

    const driver = createGrokDriver({ env: { PATH: dir } })
    expect(driver.kind).toBe('grok')
    expect(driver.supportsLiveSteer).toBe(false)

    const available = await driver.checkAvailable()
    expect(available).toEqual({
      available: true,
      version: 'grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]',
    })

    const missingDriver = new GrokDriver({ command: path.join(binDir, 'missing-grok') })
    const missing = await missingDriver.checkAvailable()
    expect(missing.available).toBe(false)
    expect(missing.reason).toContain('not found')
  })

  it('resolves Windows .cmd and .exe spawn plans cleanly for grok', async () => {
    const dir = await createTempDir('sprawl-grok-win-')
    const cmdPath = path.join(dir, 'grok.cmd')
    const exePath = path.join(dir, 'grok.exe')
    await writeFile(cmdPath, '@echo off\r\necho grok\r\n', 'utf8')
    await writeFile(exePath, 'MZ', 'utf8')

    const cmdPlan = buildSpawnPlan(
      {
        command: 'grok',
        args: ['--no-auto-update', 'agent', '--no-leader', 'stdio'],
        env: { Path: dir, PATHEXT: '.CMD;.EXE', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      },
      { platform: 'win32' },
    )
    expect(cmdPlan.command).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(cmdPlan.windowsVerbatimArguments).toBe(true)
    expect(cmdPlan.args.join(' ')).toContain('grok.cmd')
    expect(cmdPlan.args.join(' ')).toContain('stdio')

    const exePlan = buildSpawnPlan(
      {
        command: 'grok',
        args: ['--no-auto-update', 'agent', '--no-leader', 'stdio'],
        env: { Path: dir, PATHEXT: '.EXE;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      },
      { platform: 'win32' },
    )
    expect(exePlan.command).toBe(exePath)
    expect(exePlan.windowsVerbatimArguments).toBe(false)
    expect(exePlan.args).toEqual(['--no-auto-update', 'agent', '--no-leader', 'stdio'])
  })
})

describe('GrokDriver stateful ACP lifecycle', () => {
  it('runs autonomous multi-turn session, injects Streamable HTTP MCP per-session, streams events, and leaves ~/.grok untouched', async () => {
    const dir = await createTempDir()
    const workspace = await createTempDir('sprawl-grok-ws-')
    const grokHome = await createTempDir('sprawl-grok-home-')
    const logPath = path.join(dir, 'log.json')
    const mockGrok = await writeExecutable(
      dir,
      'fake-grok.mjs',
      buildMockGrokExecutableSource({
        logPath,
        currentModelValue: 'grok-4.7',
        currentEffortValue: 'low',
      }),
    )

    const driver = createGrokDriver({ command: mockGrok })
    const handle = trackHandle(
      await driver.start(
        makeStartOptions(workspace, {
          env: { GROK_HOME: grokHome },
        }),
        makeGrokProfile(mockGrok, {
          model: 'grok-4.7',
          effort: 'high',
        }),
      ),
    )

    const pid = handle.pid
    expect(pid).toBeTypeOf('number')
    expect(handle.sessionId).toBe('grok-sess-1')
    expect(handle.supportsLiveSteer).toBe(false)

    const iterator = handle.events()[Symbol.asyncIterator]()
    const collected: AgentTurnEvent[] = []
    await waitForEvent(iterator, (e) => e.type === 'turn_complete', collected)

    expect(collected.some((e) => e.type === 'session' && e.sessionId === 'grok-sess-1')).toBe(true)
    expect(
      collected.some((e) => e.type === 'tool_call' && e.toolName === 'sprawl__read_messages'),
    ).toBe(true)
    expect(
      collected.some(
        (e) => e.type === 'tool_result' && e.toolName === 'sprawl__read_messages' && !e.isError,
      ),
    ).toBe(true)
    expect(collected.some((e) => e.type === 'text' && (e.text ?? '').includes('Turn 1:'))).toBe(
      true,
    )
    expect(
      collected.some((e) => e.type === 'usage' && e.tokensIn === 100 && e.costUsd === 0.01),
    ).toBe(true)

    // Turn 2 reuses the same live ACP process and emits cumulative cost delta
    await handle.sendTurn('Apply the fix and verify.')
    const turn2Start = collected.length
    await waitForEvent(iterator, (e) => e.type === 'turn_complete', collected)
    const turn2Events = collected.slice(turn2Start)
    expect(
      turn2Events.some(
        (e) => e.type === 'text' && (e.text ?? '').includes('Turn 2: Apply the fix'),
      ),
    ).toBe(true)
    const turn2Usage = turn2Events.find((e) => e.type === 'usage')
    expect(turn2Usage?.tokensIn).toBe(200)
    expect(turn2Usage?.costUsd).toBeCloseTo(0.01, 6)

    await handle.stop('SIGTERM')
    const tail = await collectAllEvents({
      [Symbol.asyncIterator]: () => iterator,
    })
    expect(tail.some((e) => e.type === 'exit')).toBe(true)
    if (pid !== undefined) {
      expect(isProcessGroupAlive(pid)).toBe(false)
    }

    // Verify exact wire sequence & config isolation
    const entries = await readJsonLog(logPath)
    const spawnEntry = entries.find((e) => e['type'] === 'spawn')
    expect(spawnEntry?.['argv']).toEqual([
      '--no-auto-update',
      'agent',
      '--no-leader',
      '-m',
      'grok-4.7',
      '--reasoning-effort',
      'high',
      '--always-approve',
      'stdio',
    ])

    const rpcCalls = entries
      .filter((e) => e['type'] === 'rpc_in')
      .map((e) => e['msg'])
      .filter(isRecord)
    const methods = rpcCalls.map((m) => m['method'])
    expect(methods.slice(0, 3)).toEqual(['initialize', 'authenticate', 'session/new'])
    expect(methods).toContain('session/close')

    // Model already matched currentValue ('grok-4.7'), effort differed ('low' vs 'high') -> only thought_level set!
    const setConfigCalls = rpcCalls.filter((m) => m['method'] === 'session/set_config_option')
    expect(setConfigCalls).toHaveLength(1)
    expect(setConfigCalls[0]?.['params']).toEqual({
      sessionId: 'grok-sess-1',
      configId: 'reasoning_effort',
      value: 'high',
    })

    const authCall = rpcCalls.find((m) => m['method'] === 'authenticate')
    expect(authCall?.['params']).toEqual({
      methodId: 'cached_token',
      _meta: { headless: true },
    })

    const newCall = rpcCalls.find((m) => m['method'] === 'session/new')
    const newParams = isRecord(newCall?.['params']) ? newCall['params'] : {}
    expect(newParams['mcpServers']).toEqual([
      {
        type: 'http',
        name: 'sprawl',
        url: 'http://127.0.0.1:43210/mcp',
        headers: [],
      },
    ])

    // Strict safety invariant: GROK_HOME was never mutated
    expect(await readdir(grokHome)).toEqual([])
  })

  it('authenticates via xai.api_key when XAI_API_KEY is set and falls back from session/resume to session/load', async () => {
    const dir = await createTempDir()
    const workspace = await createTempDir('sprawl-grok-resume-ws-')
    const logPath = path.join(dir, 'resume-log.json')
    const mockGrok = await writeExecutable(
      dir,
      'fake-grok-resume.mjs',
      buildMockGrokExecutableSource({
        logPath,
        authMethods: [{ id: 'xai.api_key' }, { id: 'cached_token' }],
        failResume: true,
      }),
    )

    const driver = createGrokDriver({ command: mockGrok })
    const handle = trackHandle(
      await driver.start(
        makeStartOptions(workspace, {
          resumeSessionId: 'existing-grok-uuid',
          initialPrompt: 'Continue from checkpoint.',
          env: { XAI_API_KEY: 'xai-unit-test-placeholder' },
        }),
        makeGrokProfile(mockGrok),
      ),
    )

    expect(handle.sessionId).toBe('existing-grok-uuid')
    const iterator = handle.events()[Symbol.asyncIterator]()
    const collected: AgentTurnEvent[] = []
    await waitForEvent(iterator, (e) => e.type === 'turn_complete', collected)

    // History replayed during session/load must be suppressed
    expect(
      collected.some((e) => e.type === 'text' && (e.text ?? '').includes('replayed history')),
    ).toBe(false)
    expect(
      collected.some((e) => e.type === 'text' && (e.text ?? '').includes('Continue from')),
    ).toBe(true)

    await handle.stop()
    const entries = await readJsonLog(logPath)
    const rpcCalls = entries
      .filter((e) => e['type'] === 'rpc_in')
      .map((e) => e['msg'])
      .filter(isRecord)
    expect(rpcCalls.find((m) => m['method'] === 'authenticate')?.['params']).toEqual({
      methodId: 'xai.api_key',
      _meta: { headless: true },
    })
    expect(rpcCalls.map((m) => m['method'])).toContain('session/resume')
    expect(rpcCalls.map((m) => m['method'])).toContain('session/load')
  })

  it('enforces sandbox env vars and ACP permission policy in sandbox mode', async () => {
    const dir = await createTempDir()
    const workspace = await createTempDir('sprawl-grok-sandbox-ws-')
    const logPath = path.join(dir, 'sandbox-log.json')
    const mockGrok = await writeExecutable(
      dir,
      'fake-grok-sandbox.mjs',
      buildMockGrokExecutableSource({
        logPath,
        askPermissionsOnPrompt: true,
      }),
    )

    const driver = createGrokDriver({ command: mockGrok })
    const handle = trackHandle(
      await driver.start(makeStartOptions(workspace, { sandbox: true }), makeGrokProfile(mockGrok)),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const collected: AgentTurnEvent[] = []
    await waitForEvent(iterator, (e) => e.type === 'turn_complete', collected)
    await handle.stop()

    const entries = await readJsonLog(logPath)
    const spawnEntry = entries.find((e) => e['type'] === 'spawn')
    expect(spawnEntry?.['argv']).not.toContain('--always-approve')
    const spawnedEnv = isRecord(spawnEntry?.['env']) ? spawnEntry['env'] : {}
    expect(spawnedEnv['GROK_SANDBOX']).toBe('workspace')
    expect(spawnedEnv['GROK_SANDBOX_AUTO_ALLOW_BASH']).toBe('0')

    const decisions = entries.filter((e) => e['type'] === 'permission_decision')
    const byTool = new Map(decisions.map((d) => [String(d['tool']), d['decision']]))
    expect(byTool.get('Read')).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' },
    })
    expect(byTool.get('sprawl__post_message')).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' },
    })
    expect(byTool.get('Bash')).toEqual({
      outcome: { outcome: 'selected', optionId: 'reject-once' },
    })
  })

  it('supports mid-turn interrupt via session/cancel and clean subsequent sendTurn', async () => {
    const dir = await createTempDir()
    const workspace = await createTempDir('sprawl-grok-int-ws-')
    const logPath = path.join(dir, 'int-log.json')
    const mockGrok = await writeExecutable(
      dir,
      'fake-grok-int.mjs',
      buildMockGrokExecutableSource({
        logPath,
        stallOnPrompt: true,
      }),
    )

    const driver = createGrokDriver({ command: mockGrok })
    const handle = trackHandle(
      await driver.start(makeStartOptions(workspace), makeGrokProfile(mockGrok)),
    )

    const iterator = handle.events()[Symbol.asyncIterator]()
    const collected: AgentTurnEvent[] = []
    await waitForEvent(iterator, (e) => e.type === 'text', collected)

    await handle.interrupt?.()
    await handle.sendTurn('Fresh direction after cancel')
    await waitForEvent(iterator, (e) => e.type === 'turn_complete', collected)

    expect(collected.some((e) => e.type === 'error')).toBe(false)
    expect(
      collected.some(
        (e) => e.type === 'text' && (e.text ?? '').includes('Fresh direction after cancel'),
      ),
    ).toBe(true)

    await handle.stop()
    const entries = await readJsonLog(logPath)
    const methods = entries
      .filter((e) => e['type'] === 'rpc_in')
      .map((e) => (isRecord(e['msg']) ? e['msg']['method'] : undefined))
    expect(methods).toContain('session/cancel')
  })

  it('surfaces actionable error on interactive-only auth, summarizes HTML stderr, and cleans up on RPC timeout', async () => {
    const dir = await createTempDir()
    const workspace = await createTempDir('sprawl-grok-err-ws-')

    // 1. Unauthenticated (interactive browser auth only) -> actionable error & clean exit
    const unauthMock = await writeExecutable(
      dir,
      'fake-grok-unauth.mjs',
      buildMockGrokExecutableSource({
        logPath: path.join(dir, 'unauth.json'),
        authMethods: [{ id: 'grok.com' }],
        defaultAuthMethodId: 'grok.com',
      }),
    )
    const unauthDriver = createGrokDriver({ command: unauthMock })
    const unauthHandle = trackHandle(
      await unauthDriver.start(makeStartOptions(workspace), makeGrokProfile(unauthMock)),
    )
    const unauthEvents = await collectAllEvents(unauthHandle.events())
    const unauthError = unauthEvents.find((e) => e.type === 'error')
    expect(unauthError?.text).toContain('grok login')
    expect(unauthEvents.some((e) => e.type === 'exit')).toBe(true)

    // 2. HTML stderr on non-zero exit -> summarized via summarizeErrorMessage (no raw HTML tags)
    const htmlMock = await writeExecutable(
      dir,
      'fake-grok-html.mjs',
      buildMockGrokExecutableSource({
        logPath: path.join(dir, 'html.json'),
        htmlStderrExitCode: 1,
      }),
    )
    const htmlDriver = createGrokDriver({ command: htmlMock })
    const htmlHandle = trackHandle(
      await htmlDriver.start(makeStartOptions(workspace), makeGrokProfile(htmlMock)),
    )
    const htmlEvents = await collectAllEvents(htmlHandle.events())
    const stderrError = htmlEvents.find((e) => e.type === 'error' && e.exitCode === 1)
    expect(stderrError?.text).toContain('502 Bad Gateway')
    expect(stderrError?.text).toContain('Ray ID: abc12345def67890')
    expect(stderrError?.text).not.toContain('<!DOCTYPE html>')
    expect(stderrError?.text).not.toContain('<h1>')

    // 3. RPC initialize timeout -> clean error and process-group teardown
    const stallMock = await writeExecutable(
      dir,
      'fake-grok-stall.mjs',
      buildMockGrokExecutableSource({
        logPath: path.join(dir, 'stall.json'),
        stallOnInitialize: true,
      }),
    )
    const timeoutDriver = createGrokDriver({ command: stallMock, rpcTimeoutMs: 250 })
    const timeoutHandle = trackHandle(
      await timeoutDriver.start(
        makeStartOptions(workspace, { stopGraceMs: 200 }),
        makeGrokProfile(stallMock),
      ),
    )
    const timeoutPid = timeoutHandle.pid
    const timeoutEvents = await collectAllEvents(timeoutHandle.events())
    expect(
      timeoutEvents.some((e) => e.type === 'error' && (e.text ?? '').includes('timed out')),
    ).toBe(true)
    expect(timeoutEvents.some((e) => e.type === 'exit')).toBe(true)
    if (timeoutPid !== undefined) {
      expect(isProcessGroupAlive(timeoutPid)).toBe(false)
    }
  })
})
