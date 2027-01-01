import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ACP_PROTOCOL_VERSION,
  buildAcpEnv,
  buildAcpInitializeParams,
  buildAcpMcpServers,
  buildAcpSessionSetupParams,
  createInitialAcpSessionState,
  emitAcpUsageFromObject,
  extractAcpContentText,
  extractAcpToolOutput,
  findAcpConfigOptionId,
  formatAcpFirstTurnPrompt,
  handleAcpSessionUpdate,
  parseAcpAgentCapabilities,
  parseAcpJsonRpcError,
  parseAcpPermissionRequestParams,
  selectAcpPermissionOutcome,
} from '@/adapters/acp-protocol'
import type { AgentStartOptions, AgentTurnEvent } from '@/adapters/driver'

function makeStartOptions(
  workspacePath: string,
  overrides: Partial<AgentStartOptions> = {},
): AgentStartOptions {
  return {
    agentId: 'a0',
    runId: 'run-acp-proto-test',
    workspacePath,
    systemPrompt: 'Coordinate via sprawl MCP tools.',
    initialPrompt: 'Investigate the bug.',
    mcpEndpointUrl: 'http://127.0.0.1:43123/mcp',
    env: {},
    sandbox: false,
    ...overrides,
  }
}

describe('ACP v1 protocol helpers', () => {
  it('builds spec-compliant initialize params and parses agent capabilities', () => {
    const init = buildAcpInitializeParams('0.23.0')
    expect(init['protocolVersion']).toBe(ACP_PROTOCOL_VERSION)
    expect(init['clientCapabilities']).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    })
    expect(init['clientInfo']).toEqual({
      name: 'sprawl',
      title: 'sprawl',
      version: '0.23.0',
    })

    expect(
      parseAcpAgentCapabilities({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true, sse: true },
          sessionCapabilities: { resume: {}, systemPrompt: {}, close: {} },
        },
      }),
    ).toEqual({
      loadSession: true,
      mcpHttp: true,
      mcpSse: true,
      sessionResume: true,
      sessionSystemPrompt: true,
      sessionClose: true,
    })

    expect(parseAcpAgentCapabilities(null)).toEqual({
      loadSession: false,
      mcpHttp: false,
      mcpSse: false,
      sessionResume: false,
      sessionSystemPrompt: false,
      sessionClose: false,
    })
  })

  it('builds capability-gated mcpServers and session setup params', () => {
    expect(buildAcpMcpServers('http://127.0.0.1:9999/mcp', { mcpHttp: true })).toEqual([
      { type: 'http', name: 'sprawl', url: 'http://127.0.0.1:9999/mcp', headers: [] },
    ])

    // LocalMcpServer is stateless Streamable HTTP (POST-only) and returns 405 on GET,
    // so SSE-only ACP agents must receive [] and fall back cleanly to sprawl-ctl.
    expect(buildAcpMcpServers('http://127.0.0.1:9999/mcp', { mcpHttp: false })).toEqual([])
    expect(
      buildAcpSessionSetupParams(
        {
          workspacePath: '.',
          mcpEndpointUrl: 'http://127.0.0.1:9999/mcp',
          systemPrompt: '',
        },
        { mcpHttp: false, mcpSse: true, sessionSystemPrompt: false },
      )['mcpServers'],
    ).toEqual([])
    expect(buildAcpMcpServers('', { mcpHttp: true })).toEqual([])

    const withSys = buildAcpSessionSetupParams(
      {
        workspacePath: '.',
        mcpEndpointUrl: 'http://127.0.0.1:9999/mcp',
        systemPrompt: '  Stay concise.  ',
      },
      { mcpHttp: true, mcpSse: false, sessionSystemPrompt: true },
    )
    expect(path.isAbsolute(String(withSys['cwd']))).toBe(true)
    expect(withSys['systemPrompt']).toEqual({
      mode: 'append',
      content: [{ type: 'text', text: 'Stay concise.' }],
    })

    const withoutSys = buildAcpSessionSetupParams(
      {
        workspacePath: '.',
        mcpEndpointUrl: '',
        systemPrompt: 'Stay concise.',
      },
      { mcpHttp: false, mcpSse: false, sessionSystemPrompt: false },
      'sess-existing',
    )
    expect(withoutSys['sessionId']).toBe('sess-existing')
    expect(withoutSys['systemPrompt']).toBeUndefined()
  })

  it('selects permission outcomes cleanly for autonomous, sandboxed, and cancelled states', () => {
    const options = [
      { optionId: 'a-always', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'a-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'r-once', name: 'Reject once', kind: 'reject_once' },
    ]

    expect(
      selectAcpPermissionOutcome(
        { toolCall: { kind: 'execute', name: 'bash' }, options },
        false,
        false,
      ),
    ).toEqual({ outcome: 'selected', optionId: 'a-always' })

    expect(
      selectAcpPermissionOutcome(
        { toolCall: { kind: 'execute', name: 'bash' }, options },
        true,
        false,
      ),
    ).toEqual({ outcome: 'selected', optionId: 'r-once' })

    expect(
      selectAcpPermissionOutcome(
        { toolCall: { kind: 'read', name: 'read_file' }, options },
        true,
        false,
      ),
    ).toEqual({ outcome: 'selected', optionId: 'a-once' })

    expect(
      selectAcpPermissionOutcome(
        { toolCall: { kind: 'other', name: 'mcp__sprawl__post_message' }, options },
        true,
        false,
      ),
    ).toEqual({ outcome: 'selected', optionId: 'a-once' })

    expect(
      selectAcpPermissionOutcome(
        { toolCall: { kind: 'execute', name: 'bash' }, options },
        false,
        true,
      ),
    ).toEqual({ outcome: 'cancelled' })

    expect(parseAcpPermissionRequestParams(null)).toEqual({ options: [] })
  })

  it('extracts ACP content blocks, tool outputs, usage, config options, and session updates', () => {
    expect(extractAcpContentText({ type: 'text', text: 'hello' })).toBe('hello')
    expect(
      extractAcpContentText({
        type: 'resource',
        resource: { uri: 'file:///a.ts', text: 'const x = 1' },
      }),
    ).toBe('const x = 1')
    expect(
      extractAcpContentText({ type: 'resource_link', uri: 'file:///a.ts', name: 'a.ts' }),
    ).toBe('[resource: a.ts]')

    expect(
      extractAcpToolOutput(
        [
          { type: 'content', content: { type: 'text', text: 'line1' } },
          { type: 'diff', path: '/tmp/f.ts', newText: 'x' },
          { type: 'terminal', terminalId: 'term-1' },
        ],
        undefined,
      ),
    ).toBe('line1\ndiff /tmp/f.ts\n[terminal:term-1]')
    expect(extractAcpToolOutput(undefined, { ok: true })).toBe('{"ok":true}')
    expect(formatAcpFirstTurnPrompt('SYS', 'USER')).toBe('SYS\n\n---\n\nUSER')
    expect(formatAcpFirstTurnPrompt('   ', 'USER')).toBe('USER')

    expect(findAcpConfigOptionId([{ id: 'm1', category: 'model' }], 'model')).toBe('m1')
    expect(parseAcpJsonRpcError({ code: -32002, message: 'Missing' })).toEqual({
      code: -32002,
      message: 'Missing',
    })

    const env = buildAcpEnv(
      makeStartOptions('/tmp/ws', { sandbox: true }),
      {
        name: 'acp-1',
        harness: 'acp',
        command: 'my-acp',
        model: 'claude-sonnet',
        effort: 'high',
      },
      {},
    )
    expect(env['SPRAWL_WORKSPACE_PATH']).toBe('/tmp/ws')
    expect(env['SPRAWL_SANDBOX']).toBe('1')
    expect(env['SPRAWL_MODEL']).toBe('claude-sonnet')
    expect(env['SPRAWL_EFFORT']).toBe('high')

    const emitted: AgentTurnEvent[] = []
    const state = createInitialAcpSessionState()
    handleAcpSessionUpdate(
      {},
      {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-9',
          title: 'Run tests',
          status: 'failed',
          rawOutput: '1 failed',
        },
      },
      state,
      (e) => emitted.push(e),
    )
    expect(emitted.map((e) => e.type)).toEqual(['tool_call', 'tool_result'])
    expect(emitted[1]?.isError).toBe(true)
    expect(emitted[1]?.toolOutput).toBe('1 failed')

    const usageEvents: AgentTurnEvent[] = []
    expect(emitAcpUsageFromObject({ totalTokens: 50 }, {}, (e) => usageEvents.push(e))).toBe(true)
    expect(usageEvents[0]?.tokensIn).toBe(50)
  })
})
