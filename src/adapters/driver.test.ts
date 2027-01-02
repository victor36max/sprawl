import path from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import {
  AsyncEventQueue,
  buildAgentEnv,
  DEFAULT_LIVE_STEER_SUPPORT_BY_HARNESS,
  driverSupportsLiveSteer,
  formatErrorMessage,
  getErrorCode,
  harnessSupportsLiveSteer,
  isRecord,
  NdjsonLineSplitter,
  readFiniteNumber,
  sessionSupportsLiveSteer,
  writeJsonLine,
  writeTextAndCloseStdin,
  type AgentStartOptions,
} from '@/adapters/driver'

function createStartOptions(overrides: Partial<AgentStartOptions> = {}): AgentStartOptions {
  return {
    agentId: 'agent-1',
    runId: 'run-42',
    workspacePath: '/tmp/workspace',
    systemPrompt: 'Be thorough.',
    initialPrompt: 'Start investigating.',
    mcpEndpointUrl: 'http://127.0.0.1:4321/mcp',
    env: {
      SPRAWL_DB_PATH: '/tmp/run/state.db',
      CUSTOM_FLAG: 'yes',
    },
    sandbox: false,
    ...overrides,
  }
}

describe('buildAgentEnv', () => {
  it('merges base env, options.env, and required sprawl variables', () => {
    const env = buildAgentEnv(createStartOptions(), {
      PATH: '/usr/local/bin:/usr/bin',
      EXISTING: 'base',
      UNDEFINED_VAR: undefined,
    })

    expect(env['PATH']).toBe('/usr/local/bin:/usr/bin')
    expect(env['EXISTING']).toBe('base')
    expect(env['UNDEFINED_VAR']).toBeUndefined()
    expect(env['CUSTOM_FLAG']).toBe('yes')
    expect(env['SPRAWL_DB_PATH']).toBe('/tmp/run/state.db')
    expect(env['SPRAWL_RUN_ID']).toBe('run-42')
    expect(env['SPRAWL_AGENT_ID']).toBe('agent-1')
    expect(env['SPRAWL_MCP_URL']).toBe('http://127.0.0.1:4321/mcp')
  })

  it('omits SPRAWL_MCP_URL when mcpEndpointUrl is empty unless provided in env', () => {
    const env = buildAgentEnv(createStartOptions({ mcpEndpointUrl: '', env: {} }), {})
    expect(env['SPRAWL_MCP_URL']).toBeUndefined()
    expect(env['SPRAWL_DB_PATH']).toBeUndefined()
    expect(env['SPRAWL_RUN_ID']).toBe('run-42')
    expect(env['SPRAWL_AGENT_ID']).toBe('agent-1')
  })

  it('auto-derives SPRAWL_DB_PATH from runDir and prepends ctlBinDir onto PATH without duplicates', () => {
    const env = buildAgentEnv(
      createStartOptions({
        env: {},
        runDir: '/tmp/sprawl/runs/run-42',
        ctlBinDir: '/opt/sprawl/bin',
      }),
      { PATH: `/usr/local/bin${path.delimiter}/usr/bin` },
    )

    expect(env['SPRAWL_DB_PATH']).toBe(path.join('/tmp/sprawl/runs/run-42', 'state.db'))
    expect(env['PATH']).toBe(
      `/opt/sprawl/bin${path.delimiter}/usr/local/bin${path.delimiter}/usr/bin`,
    )

    // Does not override explicit SPRAWL_DB_PATH or duplicate an existing ctlBinDir entry.
    const explicit = buildAgentEnv(
      createStartOptions({
        env: { SPRAWL_DB_PATH: '/custom/state.db' },
        runDir: '/tmp/sprawl/runs/run-42',
        ctlBinDir: '/usr/local/bin',
      }),
      { PATH: `/usr/local/bin${path.delimiter}/usr/bin` },
    )
    expect(explicit['SPRAWL_DB_PATH']).toBe('/custom/state.db')
    expect(explicit['PATH']).toBe(`/usr/local/bin${path.delimiter}/usr/bin`)
  })

  it('prefers runDir over ambient baseEnv.SPRAWL_DB_PATH while preserving explicit options.env override', () => {
    const derivedOverAmbient = buildAgentEnv(
      createStartOptions({
        env: {},
        runDir: '/tmp/sprawl/runs/run-99',
      }),
      { SPRAWL_DB_PATH: '/stale/state.db' },
    )
    expect(derivedOverAmbient['SPRAWL_DB_PATH']).toBe(
      path.join('/tmp/sprawl/runs/run-99', 'state.db'),
    )

    const explicitOverAmbient = buildAgentEnv(
      createStartOptions({
        env: { SPRAWL_DB_PATH: '/explicit/state.db' },
        runDir: '/tmp/sprawl/runs/run-99',
      }),
      { SPRAWL_DB_PATH: '/stale/state.db' },
    )
    expect(explicitOverAmbient['SPRAWL_DB_PATH']).toBe('/explicit/state.db')

    const ambientWithoutRunDir = buildAgentEnv(
      createStartOptions({
        env: {},
      }),
      { SPRAWL_DB_PATH: '/inherited/state.db' },
    )
    expect(ambientWithoutRunDir['SPRAWL_DB_PATH']).toBe('/inherited/state.db')
  })

  it('preserves a single Path key on Windows without duplicating Path and PATH', () => {
    const env = buildAgentEnv(
      createStartOptions({
        env: {},
        ctlBinDir: 'C:\\sprawl\\runs\\run-42\\bin',
      }),
      { Path: 'C:\\Windows\\System32;C:\\Program Files\\nodejs' },
      { platform: 'win32' },
    )

    expect(env['Path']).toBe(
      'C:\\sprawl\\runs\\run-42\\bin;C:\\Windows\\System32;C:\\Program Files\\nodejs',
    )
    expect(env['PATH']).toBeUndefined()
    expect(Object.keys(env).filter((key) => key.toLowerCase() === 'path')).toEqual(['Path'])

    // Explicit PATH override in options.env replaces baseEnv.Path without keeping both keys.
    const overridden = buildAgentEnv(
      createStartOptions({
        env: { PATH: 'C:\\Custom\\bin' },
        ctlBinDir: 'C:\\sprawl\\bin',
      }),
      { Path: 'C:\\Windows\\System32' },
      { platform: 'win32' },
    )
    expect(overridden['PATH']).toBe('C:\\sprawl\\bin;C:\\Custom\\bin')
    expect(overridden['Path']).toBeUndefined()
    expect(Object.keys(overridden).filter((key) => key.toLowerCase() === 'path')).toEqual(['PATH'])
  })
})

describe('isRecord', () => {
  it('identifies plain objects and rejects primitives, null, and arrays', () => {
    expect(isRecord({ a: 1 })).toBe(true)
    expect(isRecord({})).toBe(true)
    expect(isRecord(null)).toBe(false)
    expect(isRecord(undefined)).toBe(false)
    expect(isRecord([1, 2])).toBe(false)
    expect(isRecord('hello')).toBe(false)
    expect(isRecord(123)).toBe(false)
    expect(formatErrorMessage(new Error('boom'))).toBe('boom')
    expect(formatErrorMessage('plain')).toBe('plain')
    expect(getErrorCode({ code: 'ESRCH' })).toBe('ESRCH')
    expect(getErrorCode('no-code')).toBeUndefined()
    expect(readFiniteNumber(42)).toBe(42)
    expect(readFiniteNumber(0)).toBe(0)
    expect(readFiniteNumber(Number.NaN)).toBeUndefined()
    expect(readFiniteNumber(Number.POSITIVE_INFINITY)).toBeUndefined()
    expect(readFiniteNumber('42')).toBeUndefined()
  })
})

describe('NdjsonLineSplitter', () => {
  it('splits strictly on LF, strips optional CR, and preserves U+2028/U+2029 inside JSON', () => {
    const splitter = new NdjsonLineSplitter()
    const payload = JSON.stringify({ text: 'line1\u2028line2\u2029end' })
    const raw = `${payload}\r\n{"n":2}\n\n{"n":3}`

    const first = splitter.push(raw.slice(0, 15))
    const second = splitter.push(raw.slice(15))
    const flushed = splitter.flush()

    expect([...first, ...second, ...flushed]).toEqual([payload, '{"n":2}', '{"n":3}'])
    expect(JSON.parse([...first, ...second, ...flushed][0] ?? '')).toEqual({
      text: 'line1\u2028line2\u2029end',
    })
  })

  it('reconstructs multi-byte UTF-8 sequences split across Buffer chunks', () => {
    const splitter = new NdjsonLineSplitter()
    const buf = Buffer.from('{"emoji":"🚀"}\n', 'utf8')
    const part1 = buf.subarray(0, 12)
    const part2 = buf.subarray(12)

    const out1 = splitter.push(part1)
    const out2 = splitter.push(part2)
    expect(out1).toEqual([])
    expect(out2).toEqual(['{"emoji":"🚀"}'])
    expect(splitter.flush()).toEqual([])
  })
})

describe('AsyncEventQueue', () => {
  it('buffers items pushed before consumption and wakes waiting consumers in FIFO order', async () => {
    const queue = new AsyncEventQueue<number>()
    queue.push(1)
    queue.push(2)

    const iterator = queue[Symbol.asyncIterator]()
    expect(await iterator.next()).toEqual({ value: 1, done: false })
    expect(await iterator.next()).toEqual({ value: 2, done: false })

    const pending = iterator.next()
    queue.push(3)
    expect(await pending).toEqual({ value: 3, done: false })

    const pendingDone = iterator.next()
    queue.close()
    expect(queue.isClosed).toBe(true)
    expect(await pendingDone).toEqual({ value: undefined, done: true })

    // Pushes and extra close calls after close are ignored.
    queue.push(4)
    queue.close()
    expect(await iterator.next()).toEqual({ value: undefined, done: true })
  })
})

describe('writeJsonLine', () => {
  it('serializes JSON followed by a single LF and honors backpressure', async () => {
    const chunks: string[] = []
    const slowStream = new Writable({
      highWaterMark: 4,
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk.toString('utf8'))
        setTimeout(callback, 5)
      },
    })

    await writeJsonLine(slowStream, { hello: 'world' })
    expect(chunks.join('')).toBe('{"hello":"world"}\n')
  })

  it('rejects when stream is already ended or destroyed', async () => {
    const stream = new PassThrough()
    stream.end()
    await expect(writeJsonLine(stream, { ok: true })).rejects.toThrow('stdin is closed')
  })

  it('rejects when stream emits a write error', async () => {
    const failing = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error('broken pipe'))
      },
    })

    await expect(writeJsonLine(failing, { ok: true })).rejects.toThrow('broken pipe')
  })

  it('rejects on async write errors even when stream.write() returns true', async () => {
    const asyncFailing = new Writable({
      highWaterMark: 16_384,
      write(_chunk, _encoding, callback) {
        setTimeout(() => {
          const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
          callback(err)
        }, 10)
      },
    })

    await expect(writeJsonLine(asyncFailing, { ok: true })).rejects.toThrow('write EPIPE')
  })

  it('rejects promptly if stream closes during backpressure without drain or error', async () => {
    const stalled = new Writable({
      highWaterMark: 4,
      write(_chunk, _encoding, _callback) {
        // Intentionally leave write pending so stream stays backpressured.
      },
    })

    const writePromise = writeJsonLine(stalled, { payload: 'exceeds-high-water-mark' })
    setTimeout(() => {
      stalled.destroy()
    }, 10)

    await expect(writePromise).rejects.toThrow('stdin closed')
  })
})

describe('writeTextAndCloseStdin', () => {
  it('writes UTF-8 text and closes the writable stream', async () => {
    const chunks: string[] = []
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk.toString('utf8'))
        callback()
      },
    })

    await writeTextAndCloseStdin(sink, 'hello world', 'codex')
    expect(chunks.join('')).toBe('hello world')
    expect(sink.writableEnded).toBe(true)
  })

  it('rejects when stream is already closed or emits a write error', async () => {
    const closed = new PassThrough()
    closed.end()
    await expect(writeTextAndCloseStdin(closed, 'nope', 'codex')).rejects.toThrow(
      'codex stdin is closed',
    )

    const failing = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error('epipe failure'))
      },
    })
    await expect(writeTextAndCloseStdin(failing, 'nope', 'shell')).rejects.toThrow('epipe failure')
  })
})

describe('live mid-turn steer capability helpers', () => {
  it('reports audited defaults for all 8 built-in harnesses and false for unknown harnesses', () => {
    expect(DEFAULT_LIVE_STEER_SUPPORT_BY_HARNESS).toEqual({
      pi: true,
      claude: true,
      agy: false,
      codex: false,
      opencode: false,
      grok: false,
      acp: false,
      shell: false,
    })
    expect(harnessSupportsLiveSteer('pi')).toBe(true)
    expect(harnessSupportsLiveSteer('claude')).toBe(true)
    expect(harnessSupportsLiveSteer('agy')).toBe(false)
    expect(harnessSupportsLiveSteer('codex')).toBe(false)
    expect(harnessSupportsLiveSteer('opencode')).toBe(false)
    expect(harnessSupportsLiveSteer('grok')).toBe(false)
    expect(harnessSupportsLiveSteer('acp')).toBe(false)
    expect(harnessSupportsLiveSteer('shell')).toBe(false)
    expect(harnessSupportsLiveSteer('custom-unknown')).toBe(false)
  })

  it('prefers explicit driver/session supportsLiveSteer flags over fallback heuristics', () => {
    expect(driverSupportsLiveSteer({ kind: 'claude' })).toBe(true)
    expect(driverSupportsLiveSteer({ kind: 'claude', supportsLiveSteer: false })).toBe(false)
    expect(driverSupportsLiveSteer({ kind: 'codex' })).toBe(false)
    expect(driverSupportsLiveSteer({ kind: 'codex', supportsLiveSteer: true })).toBe(true)

    expect(sessionSupportsLiveSteer({ supportsLiveSteer: true })).toBe(false)
    expect(sessionSupportsLiveSteer({ supportsLiveSteer: true, steer: async () => true })).toBe(
      true,
    )
    expect(sessionSupportsLiveSteer({ supportsLiveSteer: false, steer: async () => true })).toBe(
      false,
    )
    expect(sessionSupportsLiveSteer({ steer: async () => true })).toBe(true)
    expect(sessionSupportsLiveSteer({})).toBe(false)
  })
})
