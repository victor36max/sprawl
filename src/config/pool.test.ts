import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  allocateCohortProfiles,
  createPoolDistributor,
  detectAvailableHarnesses,
  resolveHarnessPool,
  selectCriticProfile,
} from '@/config/pool'
import { ConfigError, type HarnessProfile } from '@/config/schema'

const SAMPLE_PROFILES: Readonly<Record<string, HarnessProfile>> = {
  'agy-high': { name: 'agy-high', harness: 'agy', effort: 'high' },
  'pi-default': { name: 'pi-default', harness: 'pi', thinking: 'high' },
  'claude-opus': { name: 'claude-opus', harness: 'claude', model: 'opus' },
}

function expectUnknownProfileError(fn: () => unknown): void {
  try {
    fn()
    expect.unreachable('Expected ConfigError with code UNKNOWN_PROFILE')
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError)
    if (error instanceof ConfigError) {
      expect(error.code).toBe('UNKNOWN_PROFILE')
    }
  }
}

describe('detectAvailableHarnesses', () => {
  it('auto-detects executable harness binaries from PATH in deterministic order', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sprawl-path-'))
    try {
      const piPath = join(dir, 'pi')
      const codexPath = join(dir, 'codex')
      const nonExecAgy = join(dir, 'agy')

      writeFileSync(piPath, '#!/bin/sh\necho pi\n')
      chmodSync(piPath, 0o755)
      writeFileSync(codexPath, '#!/bin/sh\necho codex\n')
      chmodSync(codexPath, 0o755)
      writeFileSync(nonExecAgy, 'not executable')
      chmodSync(nonExecAgy, 0o644)

      expect(detectAvailableHarnesses({ pathEntries: [dir] })).toEqual(['pi', 'codex'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns empty array when no known harness binaries exist', () => {
    expect(
      detectAvailableHarnesses({
        pathEntries: ['/nonexistent-sprawl-dir'],
        isExecutable: () => false,
      }),
    ).toEqual([])
  })

  it('does not fall back to process.env.PATH when explicit env omits PATH', () => {
    expect(
      detectAvailableHarnesses({
        env: {},
        isExecutable: () => true,
      }),
    ).toEqual([])
  })

  it('auto-detects .exe, .cmd, and .bat harnesses on simulated win32 with mixed-case Path and quoted entries', () => {
    const dirWithSpaces = mkdtempSync(join(tmpdir(), 'sprawl win pool '))
    const secondDir = mkdtempSync(join(tmpdir(), 'sprawl-win-pool-2-'))
    try {
      // Leave files non-executable (0o644) to verify win32 uses F_OK + PATHEXT.
      writeFileSync(join(dirWithSpaces, 'agy.exe'), 'fake exe')
      chmodSync(join(dirWithSpaces, 'agy.exe'), 0o644)
      // Extensionless POSIX shim in dir1 should be skipped in favor of codex.cmd in dir2.
      writeFileSync(join(dirWithSpaces, 'codex'), '#!/bin/sh\n')
      chmodSync(join(dirWithSpaces, 'codex'), 0o755)
      writeFileSync(join(secondDir, 'codex.cmd'), '@echo off\r\n')
      chmodSync(join(secondDir, 'codex.cmd'), 0o644)
      writeFileSync(join(secondDir, 'opencode.bat'), '@echo off\r\n')
      chmodSync(join(secondDir, 'opencode.bat'), 0o644)
      // Extensionless pi file alone should NOT be detected on win32.
      writeFileSync(join(secondDir, 'pi'), '#!/bin/sh\n')
      chmodSync(join(secondDir, 'pi'), 0o755)

      expect(
        detectAvailableHarnesses({
          env: { Path: `"${dirWithSpaces}";${secondDir}` },
          platform: 'win32',
        }),
      ).toEqual(['agy', 'codex', 'opencode'])
    } finally {
      rmSync(dirWithSpaces, { recursive: true, force: true })
      rmSync(secondDir, { recursive: true, force: true })
    }
  })
})

describe('resolveHarnessPool', () => {
  it('follows precedence: cliPool > configDefaultPool > configured profiles > PATH auto-detect', () => {
    const fromCli = resolveHarnessPool({
      profiles: SAMPLE_PROFILES,
      cliPool: ['claude-opus', 'agy-high'],
      configDefaultPool: ['agy-high', 'pi-default'],
    })
    expect(fromCli.source).toBe('cli')
    expect(fromCli.profiles.map((p) => p.name)).toEqual(['claude-opus', 'agy-high'])

    const fromConfig = resolveHarnessPool({
      profiles: SAMPLE_PROFILES,
      configDefaultPool: ['agy-high', 'pi-default'],
    })
    expect(fromConfig.source).toBe('config')
    expect(fromConfig.profiles.map((p) => p.name)).toEqual(['agy-high', 'pi-default'])

    const fromProfiles = resolveHarnessPool({
      profiles: SAMPLE_PROFILES,
    })
    expect(fromProfiles.source).toBe('profiles')
    expect(fromProfiles.profiles.map((p) => p.name)).toEqual([
      'agy-high',
      'pi-default',
      'claude-opus',
    ])

    const fromAutoDetect = resolveHarnessPool({
      profiles: {},
      detectAvailable: () => ['agy', 'pi'],
    })
    expect(fromAutoDetect.source).toBe('auto-detect')
    expect(fromAutoDetect.profiles).toEqual([
      { name: 'agy', harness: 'agy' },
      { name: 'pi', harness: 'pi' },
    ])
  })

  it('supports built-in harness names in --pool without a config file', () => {
    const resolved = resolveHarnessPool({
      profiles: {},
      cliPool: ['agy', 'codex'],
    })
    expect(resolved.profiles).toEqual([
      { name: 'agy', harness: 'agy' },
      { name: 'codex', harness: 'codex' },
    ])
  })

  it('rejects unknown profile names, unknown criticProfile, empty pool, and empty PATH auto-detect', () => {
    expect(() =>
      resolveHarnessPool({
        profiles: SAMPLE_PROFILES,
        cliPool: ['agy-high', 'missing-profile'],
      }),
    ).toThrow(/Unknown harness profile "missing-profile".*agy-high, pi-default, claude-opus/)

    expect(() =>
      resolveHarnessPool({
        profiles: SAMPLE_PROFILES,
        configDefaultPool: ['agy-high'],
        criticProfile: 'ghost-critic',
      }),
    ).toThrow(/Unknown criticProfile "ghost-critic"/)

    expect(() =>
      resolveHarnessPool({
        profiles: SAMPLE_PROFILES,
        cliPool: [],
      }),
    ).toThrow(ConfigError)

    expect(() =>
      resolveHarnessPool({
        profiles: {},
        detectAvailable: () => [],
      }),
    ).toThrow(/No harness profiles configured/)
  })

  it('rejects Object.prototype property names in --pool, defaultPool, and criticProfile', () => {
    for (const protoName of ['toString', 'constructor', 'valueOf']) {
      expectUnknownProfileError(() =>
        resolveHarnessPool({
          profiles: SAMPLE_PROFILES,
          cliPool: [protoName],
        }),
      )
      expectUnknownProfileError(() =>
        resolveHarnessPool({
          profiles: SAMPLE_PROFILES,
          configDefaultPool: [protoName],
        }),
      )
      expectUnknownProfileError(() =>
        resolveHarnessPool({
          profiles: SAMPLE_PROFILES,
          configDefaultPool: ['agy-high'],
          criticProfile: protoName,
        }),
      )
    }
  })
})

describe('allocateCohortProfiles and distributor', () => {
  it('diversifies round-robin deterministically across configured profiles', () => {
    const pool = resolveHarnessPool({
      profiles: SAMPLE_PROFILES,
      configDefaultPool: ['agy-high', 'pi-default', 'claude-opus'],
    })

    const first = allocateCohortProfiles(pool, [{}, {}, {}, {}, {}])
    expect(first.profiles.map((p) => p.name)).toEqual([
      'agy-high',
      'pi-default',
      'claude-opus',
      'agy-high',
      'pi-default',
    ])
    expect(first.nextIndex).toBe(2)
  })

  it('honors explicit profile overrides while diversifying remaining siblings', () => {
    const pool = resolveHarnessPool({
      profiles: SAMPLE_PROFILES,
      configDefaultPool: ['agy-high', 'pi-default', 'claude-opus'],
    })

    const result = allocateCohortProfiles(pool, [{ requestedProfile: 'agy-high' }, {}, {}])
    expect(result.profiles.map((p) => p.name)).toEqual(['agy-high', 'pi-default', 'claude-opus'])

    const second = allocateCohortProfiles(pool, [{ requestedProfile: 'pi-default' }, {}, {}])
    expect(second.profiles.map((p) => p.name)).toEqual(['pi-default', 'agy-high', 'claude-opus'])

    const weightedPool = resolveHarnessPool({
      profiles: SAMPLE_PROFILES,
      cliPool: ['agy-high', 'agy-high', 'pi-default'],
    })
    const weightedResult = allocateCohortProfiles(weightedPool, [{}, {}, {}])
    expect(weightedResult.profiles.map((p) => p.name)).toEqual([
      'agy-high',
      'agy-high',
      'pi-default',
    ])
  })

  it('rejects unknown and configured-but-unpooled explicit profile overrides with active pool names', () => {
    const pool = resolveHarnessPool({
      profiles: SAMPLE_PROFILES,
      cliPool: ['agy-high', 'pi-default'],
      criticProfile: 'claude-opus',
    })

    expect(() => allocateCohortProfiles(pool, [{ requestedProfile: 'unknown' }])).toThrow(
      /Unknown requested profile "unknown" in active pool\. Active pool profiles: agy-high, pi-default\./,
    )

    // Configured profile and dedicated criticProfile outside the active pool must be rejected
    expect(() => allocateCohortProfiles(pool, [{ requestedProfile: 'claude-opus' }])).toThrow(
      /Unknown requested profile "claude-opus" in active pool\. Active pool profiles: agy-high, pi-default\./,
    )
  })

  it('rotates consecutive cohorts through createPoolDistributor', () => {
    const pool = resolveHarnessPool({
      profiles: SAMPLE_PROFILES,
      configDefaultPool: ['agy-high', 'pi-default', 'claude-opus'],
    })
    const distributor = createPoolDistributor(pool)

    expect(distributor.allocateCount(2).map((p) => p.name)).toEqual(['agy-high', 'pi-default'])
    expect(distributor.allocateCount(2).map((p) => p.name)).toEqual(['claude-opus', 'agy-high'])
    expect(distributor.allocateCount(2).map((p) => p.name)).toEqual(['pi-default', 'claude-opus'])
  })

  it('selects configured criticProfile or a diverse non-proposer harness profile', () => {
    const withCritic = resolveHarnessPool({
      profiles: SAMPLE_PROFILES,
      configDefaultPool: ['agy-high', 'pi-default'],
      criticProfile: 'claude-opus',
    })
    expect(selectCriticProfile(withCritic, 'agy-high').name).toBe('claude-opus')

    const withoutCritic = resolveHarnessPool({
      profiles: SAMPLE_PROFILES,
      configDefaultPool: ['agy-high', 'pi-default'],
    })
    expect(selectCriticProfile(withoutCritic, 'agy-high').name).toBe('pi-default')
    expect(selectCriticProfile(withoutCritic, 'pi-default').name).toBe('agy-high')

    const singleProfile = resolveHarnessPool({
      profiles: SAMPLE_PROFILES,
      configDefaultPool: ['agy-high'],
    })
    expect(selectCriticProfile(singleProfile, 'agy-high').name).toBe('agy-high')

    // Prototype property names as proposerProfileName must not match Object.prototype methods
    expect(selectCriticProfile(withoutCritic, 'toString').name).toBe('agy-high')
    expect(selectCriticProfile(withoutCritic, 'constructor').name).toBe('agy-high')
    expect(selectCriticProfile(withoutCritic, 'valueOf').name).toBe('agy-high')
  })

  it('prefers a different model before falling back to any different name when all active profiles share a harness', () => {
    const sameHarnessProfiles: Readonly<Record<string, HarnessProfile>> = {
      'claude-opus-low': {
        name: 'claude-opus-low',
        harness: 'claude',
        model: 'opus',
        effort: 'low',
      },
      'claude-opus-high': {
        name: 'claude-opus-high',
        harness: 'claude',
        model: 'opus',
        effort: 'high',
      },
      'claude-default': { name: 'claude-default', harness: 'claude', effort: 'high' },
      'claude-sonnet': { name: 'claude-sonnet', harness: 'claude', model: 'sonnet' },
    }

    const withDifferentExplicitModel = resolveHarnessPool({
      profiles: sameHarnessProfiles,
      cliPool: ['claude-opus-low', 'claude-opus-high', 'claude-default', 'claude-sonnet'],
    })
    expect(selectCriticProfile(withDifferentExplicitModel, 'claude-opus-low').name).toBe(
      'claude-sonnet',
    )

    const withDefaultAndSameModel = resolveHarnessPool({
      profiles: sameHarnessProfiles,
      cliPool: ['claude-opus-low', 'claude-opus-high', 'claude-default'],
    })
    expect(selectCriticProfile(withDefaultAndSameModel, 'claude-opus-low').name).toBe(
      'claude-default',
    )

    const withOnlySameModel = resolveHarnessPool({
      profiles: sameHarnessProfiles,
      cliPool: ['claude-opus-low', 'claude-opus-high'],
    })
    expect(selectCriticProfile(withOnlySameModel, 'claude-opus-low').name).toBe('claude-opus-high')
  })
})
