import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createFakeNodeCli } from '../../tools/test-fake-cli'
import { buildAgyArgs } from '@/adapters/agy'
import { buildClaudeArgs } from '@/adapters/claude'
import { buildCodexArgs } from '@/adapters/codex'
import type { AgentStartOptions, CliDriver } from '@/adapters/driver'
import { buildGrokArgs } from '@/adapters/grok'
import { buildOpenCodeArgs } from '@/adapters/opencode'
import { buildPiArgs } from '@/adapters/pi'
import {
  ALL_HARNESS_KINDS,
  AUTO_DETECT_HARNESS_KINDS,
  buildAutoDetectedProfiles,
  createDefaultDrivers,
  createDriverRegistry,
  probeAvailableDrivers,
} from '@/adapters/registry'
import { buildShellEnv } from '@/adapters/shell'
import { resolveHarnessPool } from '@/config/pool'
import {
  normalizeHarnessProfile,
  type HarnessProfile as ConfigHarnessProfile,
} from '@/config/schema'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createFakeCli(dir: string, name: string, versionOutput: string): Promise<string> {
  return createFakeNodeCli(dir, name, `console.log(${JSON.stringify(versionOutput)})\n`)
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('driver registry factory & PATH auto-detection', () => {
  it('registers all 6 v1 adapters and resolves HarnessProfile.harness', () => {
    const registry = createDriverRegistry()

    expect(registry.list().map((driver) => driver.kind)).toEqual([...ALL_HARNESS_KINDS])
    for (const kind of ALL_HARNESS_KINDS) {
      expect(registry.has(kind)).toBe(true)
      expect(registry.get(kind).kind).toBe(kind)
      expect(registry.resolve({ harness: kind }).kind).toBe(kind)
    }

    const emptyRegistry = createDriverRegistry({ drivers: [] })
    expect(emptyRegistry.has('codex')).toBe(false)
    expect(() => emptyRegistry.get('codex')).toThrow('No CLI driver registered for harness "codex"')
  })

  it('auto-detects installed CLIs on PATH without including unconfigured shell', async () => {
    const binDir = await makeTempDir('sprawl-path-detect-')
    await createFakeCli(binDir, 'claude', '2.1.0 (Claude Code)')
    await createFakeCli(binDir, 'codex', 'codex-cli 0.45.0')

    const registry = createDriverRegistry({
      env: { PATH: binDir },
    })

    const allProbed = await registry.detectAvailable({ includeUnavailable: true })
    expect(allProbed.map((entry) => entry.kind)).toEqual([...AUTO_DETECT_HARNESS_KINDS])
    expect(allProbed).toEqual([
      {
        kind: 'agy',
        result: { available: false, reason: 'Command "agy" not found on PATH' },
      },
      {
        kind: 'pi',
        result: { available: false, reason: 'Command "pi" not found on PATH' },
      },
      {
        kind: 'claude',
        result: { available: true, version: '2.1.0 (Claude Code)' },
      },
      {
        kind: 'codex',
        result: { available: true, version: 'codex-cli 0.45.0' },
      },
      {
        kind: 'opencode',
        result: { available: false, reason: 'Command "opencode" not found on PATH' },
      },
      {
        kind: 'grok',
        result: { available: false, reason: 'Command "grok" not found on PATH' },
      },
    ])

    const availableOnly = await registry.detectAvailable()
    expect(availableOnly.map((entry) => entry.kind)).toEqual(['claude', 'codex'])

    const profiles = await registry.detectAvailableProfiles()
    expect(profiles).toEqual([
      { name: 'claude', harness: 'claude' },
      { name: 'codex', harness: 'codex' },
    ])

    // Auto-detected profile names must align with src/config/pool.ts built-in names.
    const resolvedPool = resolveHarnessPool({
      profiles: {},
      detectAvailable: () => ['claude', 'codex'],
    })
    expect(profiles).toEqual(resolvedPool.profiles)
  })

  it('allows overriding registered drivers and building profiles from probed availability', async () => {
    const registry = createDriverRegistry()
    const customDriver: CliDriver = {
      kind: 'shell',
      async checkAvailable() {
        return { available: true, version: 'custom-1.0' }
      },
      async start() {
        throw new Error('not invoked in this test')
      },
    }

    registry.register(customDriver)
    expect(registry.resolve({ harness: 'shell' })).toBe(customDriver)

    const shellProbed = await registry.detectAvailable({ kinds: ['shell'] })
    expect(shellProbed).toEqual([
      { kind: 'shell', result: { available: true, version: 'custom-1.0' } },
    ])
    expect(buildAutoDetectedProfiles(shellProbed)).toEqual([{ name: 'shell', harness: 'shell' }])
  })

  it('accepts readonly HarnessProfile instances from src/config/schema.ts under strict TypeScript', () => {
    const configProfile: ConfigHarnessProfile = normalizeHarnessProfile('codex-strict', {
      harness: 'codex',
      model: 'gpt-5.3-codex',
      effort: 'high',
      extraArgs: ['--color', 'never'],
    })

    const baseOptions: AgentStartOptions = {
      agentId: 'agent-1',
      runId: 'run-1',
      workspacePath: '/tmp/ws',
      systemPrompt: 'sys',
      initialPrompt: 'hi',
      mcpEndpointUrl: 'http://127.0.0.1:4555/mcp',
      env: {},
      sandbox: false,
    }

    const registry = createDriverRegistry()
    expect(registry.resolve(configProfile).kind).toBe('codex')
    expect(buildCodexArgs(baseOptions, configProfile)).toContain('--color')
    expect(buildOpenCodeArgs(baseOptions, configProfile)).toContain('--color')
    expect(buildGrokArgs(baseOptions, configProfile)).toContain('--color')
    expect(buildClaudeArgs(baseOptions, configProfile, {})).toContain('--color')
    expect(
      buildAgyArgs(baseOptions, configProfile, {
        ephemeralDir: '/tmp/eph',
        settingsPath: '/tmp/eph/settings.json',
      }),
    ).toContain('--color')
    expect(
      buildPiArgs(baseOptions, configProfile, {
        sessionDir: '/tmp/sess',
        sessionId: 'sess-1',
      }),
    ).toContain('--color')
    expect(buildShellEnv(baseOptions, configProfile, 1)['SPRAWL_MODEL']).toBe('gpt-5.3-codex')
  })

  it('creates all 8 default drivers via createDefaultDrivers and probes concurrently', async () => {
    const binDir = await makeTempDir('sprawl-default-drivers-')
    const fakeAgy = await createFakeCli(binDir, 'agy', '1.6.6')
    const fakeOpenCode = await createFakeCli(binDir, 'opencode', '2.7.0')
    const fakeGrok = await createFakeCli(binDir, 'grok', 'grok 2.0.31')
    const fakeAcp = await createFakeCli(binDir, 'my-acp', 'ok')
    const fakeShell = await createFakeCli(binDir, 'my-shell', 'ok')

    const drivers = createDefaultDrivers({
      env: { PATH: binDir },
      agy: { command: fakeAgy },
      opencode: { command: fakeOpenCode },
      grok: { command: fakeGrok },
      acp: { command: fakeAcp },
      shell: { command: fakeShell },
    })

    expect([...drivers.keys()]).toEqual([
      'agy',
      'pi',
      'claude',
      'codex',
      'opencode',
      'grok',
      'acp',
      'shell',
    ])
    expect(drivers.get('pi')?.supportsLiveSteer).toBe(true)
    expect(drivers.get('claude')?.supportsLiveSteer).toBe(true)
    expect(drivers.get('agy')?.supportsLiveSteer).toBe(false)
    expect(drivers.get('codex')?.supportsLiveSteer).toBe(false)
    expect(drivers.get('opencode')?.supportsLiveSteer).toBe(false)
    expect(drivers.get('grok')?.supportsLiveSteer).toBe(false)
    expect(drivers.get('acp')?.supportsLiveSteer).toBe(false)
    expect(drivers.get('shell')?.supportsLiveSteer).toBe(false)

    const probed = await probeAvailableDrivers(drivers.values())
    expect(probed.filter((entry) => entry.result.available).map((entry) => entry.kind)).toEqual([
      'agy',
      'opencode',
      'grok',
      'acp',
      'shell',
    ])
  })
})
