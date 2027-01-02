import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createDefaultDrivers, createDriverRegistry, probeAvailableDrivers } from '@/adapters/index'
import { createFakeNodeCli } from '../../tools/test-fake-cli'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('adapters index barrel exports', () => {
  it('registers all 8 default drivers and probes availability concurrently', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sprawl-idx-test-'))
    tempDirs.push(dir)

    const fakeAgy = await createFakeNodeCli(dir, 'fake-agy', `console.log('1.6.6')\n`)

    const drivers = createDefaultDrivers({
      env: { PATH: dir },
      agy: { command: fakeAgy },
      pi: { command: path.join(dir, 'missing-pi') },
      claude: { command: path.join(dir, 'missing-claude') },
      codex: { command: path.join(dir, 'missing-codex') },
      opencode: { command: path.join(dir, 'missing-opencode') },
      grok: { command: path.join(dir, 'missing-grok') },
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

    const probed = await probeAvailableDrivers(drivers.values())
    expect(probed).toEqual([
      {
        kind: 'agy',
        result: { available: true, version: '1.6.6' },
      },
      {
        kind: 'pi',
        result: {
          available: false,
          reason: `Command "${path.join(dir, 'missing-pi')}" not found on PATH`,
        },
      },
      {
        kind: 'claude',
        result: {
          available: false,
          reason: `Command "${path.join(dir, 'missing-claude')}" not found on PATH`,
        },
      },
      {
        kind: 'codex',
        result: {
          available: false,
          reason: `Command "${path.join(dir, 'missing-codex')}" not found on PATH`,
        },
      },
      {
        kind: 'opencode',
        result: {
          available: false,
          reason: `Command "${path.join(dir, 'missing-opencode')}" not found on PATH`,
        },
      },
      {
        kind: 'grok',
        result: {
          available: false,
          reason: `Command "${path.join(dir, 'missing-grok')}" not found on PATH`,
        },
      },
      {
        kind: 'acp',
        result: {
          available: false,
          reason: 'ACP driver requires an explicit command in HarnessProfile.command',
        },
      },
      {
        kind: 'shell',
        result: {
          available: false,
          reason: 'Shell driver requires an explicit command in HarnessProfile.command',
        },
      },
    ])

    const registry = createDriverRegistry({ env: { PATH: dir }, agy: { command: fakeAgy } })
    expect(registry.resolve({ harness: 'agy' }).kind).toBe('agy')
    expect(registry.resolve({ harness: 'claude' }).kind).toBe('claude')
    expect(registry.resolve({ harness: 'codex' }).kind).toBe('codex')
    expect(registry.resolve({ harness: 'opencode' }).kind).toBe('opencode')
    expect(registry.resolve({ harness: 'grok' }).kind).toBe('grok')
    expect(registry.resolve({ harness: 'acp' }).kind).toBe('acp')
    expect(registry.resolve({ harness: 'shell' }).kind).toBe('shell')
  })
})
