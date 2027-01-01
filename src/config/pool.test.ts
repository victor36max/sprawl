import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  allocateCohortProfiles,
  createPoolDistributor,
  detectAvailableHarnesses,
  resolveHarnessPool,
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

      expect(
        detectAvailableHarnesses({
          pathEntries: [dir],
          platform: 'linux',
          ...(process.platform === 'win32'
            ? { isExecutable: (filePath: string) => filePath === piPath || filePath === codexPath }
            : {}),
        }),
      ).toEqual(['pi', 'codex'])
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

  it('rejects unknown profile names, empty pool, and empty PATH auto-detect', () => {
    expect(() =>
      resolveHarnessPool({
        profiles: SAMPLE_PROFILES,
        cliPool: ['agy-high', 'missing-profile'],
      }),
    ).toThrow(/Unknown harness profile "missing-profile".*agy-high, pi-default, claude-opus/)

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

  it('rejects Object.prototype property names in --pool and defaultPool', () => {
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
    })

    expect(() => allocateCohortProfiles(pool, [{ requestedProfile: 'unknown' }])).toThrow(
      /Unknown requested profile "unknown" in active pool\. Active pool profiles: agy-high, pi-default\./,
    )

    // Configured profile outside the active pool must be rejected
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

  it('prefers capability-tagged profiles and cross-vendor harnesses with round-robin fallback', () => {
    const taggedPool = resolveHarnessPool({
      profiles: {
        'codex-edit': {
          name: 'codex-edit',
          harness: 'codex',
          capabilities: ['repo-edit'],
        },
        'claude-falsifier': {
          name: 'claude-falsifier',
          harness: 'claude',
          capabilities: ['deep-reasoning', 'falsifier'],
        },
        'agy-scout': {
          name: 'agy-scout',
          harness: 'agy',
          capabilities: ['fast-scout'],
        },
      },
      configDefaultPool: ['codex-edit', 'claude-falsifier', 'agy-scout'],
    })

    const allocated = allocateCohortProfiles(taggedPool, [
      { capability: 'fast-scout' },
      { capability: 'falsifier', preferDifferentHarnessFrom: 'codex' },
      { capability: 'unmatched-tag' },
    ])
    expect(allocated.profiles.map((p) => p.name)).toEqual([
      'agy-scout',
      'claude-falsifier',
      'codex-edit',
    ])
  })
})
