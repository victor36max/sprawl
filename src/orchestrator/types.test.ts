import { describe, expect, it } from 'vitest'
import { createDriverRegistry } from '@/adapters/registry'
import type { CliDriver, HarnessKind } from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import { OrchestratorError, resolveDriverMap, resolveProfileForAgent } from '@/orchestrator/types'

function makeDummyDriver(kind: HarnessKind): CliDriver {
  return {
    kind,
    async checkAvailable() {
      return { available: true }
    },
    async start() {
      throw new Error('not used')
    },
  }
}

const TEST_CONFIG: ResolvedRunConfig = {
  branchFactor: 2,
  leadFraming: true,
  maxDepth: 2,
  maxAgents: 10,
  maxConcurrent: 4,
  verifyMode: 'pass-fail',
  direction: 'max',
  workspaceMode: 'auto',
  theme: 'auto',
  sandbox: false,
  headless: false,
  profiles: {
    'agy-high': { name: 'agy-high', harness: 'agy', model: 'gemini-pro', effort: 'high' },
    'pi-default': { name: 'pi-default', harness: 'pi', thinking: 'high' },
  },
  pool: {
    source: 'config',
    profiles: [
      { name: 'agy-high', harness: 'agy', model: 'gemini-pro', effort: 'high' },
      { name: 'pi-default', harness: 'pi', thinking: 'high' },
    ],
    allProfiles: {
      'agy-high': { name: 'agy-high', harness: 'agy', model: 'gemini-pro', effort: 'high' },
      'pi-default': { name: 'pi-default', harness: 'pi', thinking: 'high' },
    },
  },
  sources: {},
}

describe('orchestrator/types', () => {
  it('constructs OrchestratorError with code and details', () => {
    const err = new OrchestratorError('CAP_EXHAUSTED', 'max_agents hit', { maxAgents: 20 })
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('OrchestratorError')
    expect(err.code).toBe('CAP_EXHAUSTED')
    expect(err.details).toEqual({ maxAgents: 20 })
  })

  it('resolves driver maps from both Map and DriverRegistry', () => {
    const agy = makeDummyDriver('agy')
    const pi = makeDummyDriver('pi')

    const fromMap = resolveDriverMap(new Map<HarnessKind, CliDriver>([['agy', agy]]))
    expect(fromMap.get('agy')).toBe(agy)

    const registry = createDriverRegistry({ drivers: [agy, pi] })
    const fromRegistry = resolveDriverMap(registry)
    expect(fromRegistry.get('agy')).toBe(agy)
    expect(fromRegistry.get('pi')).toBe(pi)
  })

  it('resolves HarnessProfile from allProfiles, pool, or agent fallback', () => {
    const exact = resolveProfileForAgent(
      { profileName: 'agy-high', harness: 'agy', model: 'gemini-pro' },
      TEST_CONFIG,
    )
    expect(exact.effort).toBe('high')

    const fallback = resolveProfileForAgent(
      { profileName: 'custom-codex', harness: 'codex', model: 'o3' },
      TEST_CONFIG,
    )
    expect(fallback).toEqual({ name: 'custom-codex', harness: 'codex', model: 'o3' })
  })
})
