import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  loadRunConfig,
  mergeConfigLayers,
  readConfigFile,
  validateVerificationConfig,
} from '@/config/loader'
import { ConfigError } from '@/config/schema'
import { saveSprawlConfig } from '@/config/writer'

function writeJson(dir: string, relPath: string, data: unknown): string {
  const fullPath = join(dir, relPath)
  mkdirSync(join(dir, '.sprawl'), { recursive: true })
  writeFileSync(fullPath, JSON.stringify(data, null, 2))
  return fullPath
}

describe('config loading and precedence', () => {
  it('merges precedence: CLI flags > .sprawl/config.json > ~/.sprawl/config.json > built-in defaults', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'sprawl-cfg-'))
    const homeDir = join(tempRoot, 'home')
    const projectDir = join(tempRoot, 'project')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(projectDir, { recursive: true })

    try {
      const userPath = writeJson(homeDir, '.sprawl/config.json', {
        branchFactor: 4,
        leadFraming: false,
        maxDepth: 5,
        maxAgents: 30,
        maxConcurrent: 8,
        maxTime: '2h',
        workspaceMode: 'sandbox',
        sandbox: true,
        defaultPool: ['agy-user', 'pi-user'],
        criticProfile: 'pi-user',
        profiles: {
          'agy-user': { harness: 'agy', effort: 'medium' },
          'pi-user': { harness: 'pi', thinking: 'high' },
        },
      })

      const projectPath = writeJson(projectDir, '.sprawl/config.json', {
        branchFactor: 5,
        maxDepth: 2,
        maxTime: '45m',
        verify: 'bun test',
        verifyMode: 'numeric',
        direction: 'min',
        workspaceMode: 'shared',
        defaultPool: ['agy-proj', 'pi-user'],
        profiles: {
          'agy-proj': { harness: 'agy', effort: 'high' },
        },
      })

      const resolved = loadRunConfig({
        cwd: projectDir,
        homeDir,
        cli: {
          branchFactor: 6,
          sandbox: false,
          targetScore: 10.5,
        },
      })

      expect(resolved.branchFactor).toBe(6)
      expect(resolved.leadFraming).toBe(false)
      expect(resolved.maxDepth).toBe(2)
      expect(resolved.maxAgents).toBe(30)
      expect(resolved.maxConcurrent).toBe(8)
      expect(resolved.maxTimeMs).toBe(45 * 60_000)
      expect(resolved.sandbox).toBe(false)
      expect(resolved.headless).toBe(false)
      expect(resolved.verify).toBe('bun test')
      expect(resolved.verifyMode).toBe('numeric')
      expect(resolved.direction).toBe('min')
      expect(resolved.workspaceMode).toBe('shared')
      expect(resolved.targetScore).toBe(10.5)
      expect(resolved.pool.source).toBe('config')
      expect(resolved.pool.profiles.map((p) => p.name)).toEqual(['agy-proj', 'pi-user'])
      expect(resolved.pool.criticProfile?.name).toBe('pi-user')
      expect(resolved.sources).toEqual({
        userConfigPath: userPath,
        projectConfigPath: projectPath,
      })
      const cliOverride = loadRunConfig({
        cwd: projectDir,
        homeDir,
        cli: {
          workspaceMode: 'worktree',
          leadFraming: true,
        },
      })
      expect(cliOverride.workspaceMode).toBe('worktree')
      expect(cliOverride.leadFraming).toBe(true)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('falls back to built-in defaults and PATH auto-detection when no config files exist', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'sprawl-empty-'))
    const homeDir = join(tempRoot, 'home')
    const projectDir = join(tempRoot, 'project')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(projectDir, { recursive: true })

    try {
      const resolved = loadRunConfig({
        cwd: projectDir,
        homeDir,
        detectAvailable: () => ['agy', 'pi'],
      })

      expect(resolved.branchFactor).toBe(3)
      expect(resolved.leadFraming).toBe(true)
      expect(resolved.maxDepth).toBe(3)
      expect(resolved.maxAgents).toBe(20)
      expect(resolved.maxConcurrent).toBe(6)
      expect(resolved.verifyMode).toBe('pass-fail')
      expect(resolved.direction).toBe('max')
      expect(resolved.workspaceMode).toBe('auto')
      expect(resolved.sandbox).toBe(false)
      expect(resolved.headless).toBe(false)
      expect(resolved.pool.source).toBe('auto-detect')
      expect(resolved.pool.profiles.map((p) => p.name)).toEqual(['agy', 'pi'])
      expect(resolved.sources).toEqual({})
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('rejects malformed JSON and invalid config files with file path context', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'sprawl-bad-'))
    try {
      const badJsonPath = join(tempRoot, 'bad.json')
      writeFileSync(badJsonPath, '{not valid json')
      expect(() => readConfigFile(badJsonPath)).toThrow(/Invalid JSON in config file/)

      const badSchemaPath = join(tempRoot, 'schema.json')
      writeFileSync(badSchemaPath, JSON.stringify({ branchFactor: 0, extra: true }))
      expect(() => readConfigFile(badSchemaPath)).toThrow(/Invalid configuration in/)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('rejects --target-score without --verify or without numeric verify-mode unless deferred for resume', () => {
    expect(() =>
      mergeConfigLayers({
        cli: { targetScore: 50 },
      }),
    ).toThrow(ConfigError)

    expect(() =>
      mergeConfigLayers({
        cli: { verify: 'bun test', verifyMode: 'pass-fail', targetScore: 50 },
      }),
    ).toThrow(/--target-score requires --verify-mode numeric/)

    const deferred = mergeConfigLayers({
      cli: { targetScore: 50 },
      deferVerifyValidation: true,
    })
    expect(deferred.targetScore).toBe(50)
    expect(deferred.verify).toBeUndefined()

    expect(() =>
      mergeConfigLayers({
        cli: { targetScore: 50, verifyMode: 'pass-fail' },
        deferVerifyValidation: true,
      }),
    ).toThrow(/--target-score requires --verify-mode numeric/)

    expect(() =>
      validateVerificationConfig({ verify: 'bun bench', verifyMode: 'numeric', targetScore: 50 }),
    ).not.toThrow()
    expect(() => validateVerificationConfig({ verifyMode: 'numeric', targetScore: 50 })).toThrow(
      /--target-score requires --verify/,
    )
  })

  it('deduplicates config path when cwd equals homeDir', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'sprawl-same-'))
    try {
      const configPath = writeJson(tempRoot, '.sprawl/config.json', {
        profiles: {
          'agy-only': { harness: 'agy' },
        },
      })

      const resolved = loadRunConfig({ cwd: tempRoot, homeDir: tempRoot })
      expect(resolved.sources).toEqual({ userConfigPath: configPath })
      expect(resolved.pool.profiles.map((p) => p.name)).toEqual(['agy-only'])
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('merges profiles across user and project configs, overriding same-named profiles while preserving others', () => {
    const merged = mergeConfigLayers({
      user: {
        profiles: {
          shared: { harness: 'agy', effort: 'low' },
          'user-only': { harness: 'pi', thinking: 'medium' },
        },
      },
      project: {
        profiles: {
          shared: { harness: 'agy', effort: 'high' },
          'project-only': { harness: 'codex' },
        },
      },
    })

    expect(merged.profiles['shared']).toEqual({
      name: 'shared',
      harness: 'agy',
      effort: 'high',
    })
    expect(merged.profiles['user-only']).toEqual({
      name: 'user-only',
      harness: 'pi',
      thinking: 'medium',
    })
    expect(merged.profiles['project-only']).toEqual({
      name: 'project-only',
      harness: 'codex',
    })
  })

  it('applies CLI --model and --thinking/--effort overrides with precedence over config files without mutating disk', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'sprawl-overrides-'))
    const homeDir = join(tempRoot, 'home')
    const projectDir = join(tempRoot, 'project')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(projectDir, { recursive: true })

    try {
      const projectPath = writeJson(projectDir, '.sprawl/config.json', {
        defaultPool: ['agy-opus', 'pi'],
        profiles: {
          'agy-opus': { harness: 'agy', model: 'old-model', thinking: 'low' },
          pi: { harness: 'pi', effort: 'low' },
          'custom-sh': { harness: 'shell', command: './run.sh' },
        },
      })
      const diskBefore = readFileSync(projectPath, 'utf8')

      const resolved = loadRunConfig({
        cwd: projectDir,
        homeDir,
        cli: {
          modelOverrides: {
            'agy-opus': 'claude-opus-5-5-high',
            pi: 'openai-codex/gpt-6.3-astra',
          },
          thinkingOverrides: {
            'agy-opus': 'xhigh',
            pi: 'high',
            'custom-sh': 'custom-budget',
          },
        },
      })

      expect(resolved.profiles['agy-opus']).toEqual({
        name: 'agy-opus',
        harness: 'agy',
        model: 'claude-opus-5-5-high',
        effort: 'xhigh',
      })
      expect(resolved.profiles['pi']).toEqual({
        name: 'pi',
        harness: 'pi',
        model: 'openai-codex/gpt-6.3-astra',
        thinking: 'high',
      })
      expect(resolved.profiles['custom-sh']).toEqual({
        name: 'custom-sh',
        harness: 'shell',
        command: './run.sh',
        effort: 'custom-budget',
      })
      expect(resolved.pool.profiles.map((p) => ({ name: p.name, model: p.model }))).toEqual([
        { name: 'agy-opus', model: 'claude-opus-5-5-high' },
        { name: 'pi', model: 'openai-codex/gpt-6.3-astra' },
      ])

      // Clearing thinking back to default removes both effort and thinking
      const cleared = loadRunConfig({
        cwd: projectDir,
        homeDir,
        cli: { thinkingOverrides: { 'agy-opus': 'default' } },
      })
      expect(cleared.profiles['agy-opus']?.effort).toBeUndefined()
      expect(cleared.profiles['agy-opus']?.thinking).toBeUndefined()

      // Config file on disk must remain untouched
      expect(readFileSync(projectPath, 'utf8')).toBe(diskBefore)

      // Unknown profile or invalid thinking level throws actionable ConfigError
      expect(() =>
        loadRunConfig({
          cwd: projectDir,
          homeDir,
          cli: { modelOverrides: { nonexistent: 'foo' } },
        }),
      ).toThrow(/Unknown harness profile "nonexistent"/)

      expect(() =>
        loadRunConfig({
          cwd: projectDir,
          homeDir,
          cli: { thinkingOverrides: { 'agy-opus': 'minimal' } },
        }),
      ).toThrow(/Invalid thinking\/effort level "minimal" for profile "agy-opus"/)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('preserves auto-detected pool when applying CLI --model/--thinking to a built-in harness without config files', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'sprawl-autodetect-override-'))
    const homeDir = join(tempRoot, 'home')
    const projectDir = join(tempRoot, 'project')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(projectDir, { recursive: true })

    try {
      const resolved = loadRunConfig({
        cwd: projectDir,
        homeDir,
        detectAvailable: () => ['agy', 'pi'],
        cli: {
          modelOverrides: { agy: 'claude-opus-5-5-high' },
          thinkingOverrides: { agy: 'high', pi: 'xhigh' },
        },
      })

      expect(resolved.pool.source).toBe('auto-detect')
      expect(resolved.pool.profiles).toEqual([
        { name: 'agy', harness: 'agy', model: 'claude-opus-5-5-high', effort: 'high' },
        { name: 'pi', harness: 'pi', thinking: 'xhigh' },
      ])

      const resolvedOpenCode = loadRunConfig({
        cwd: projectDir,
        homeDir,
        detectAvailable: () => ['opencode'],
        cli: {
          modelOverrides: { opencode: 'anthropic/claude-sonnet-5-5' },
          thinkingOverrides: { opencode: 'xhigh' },
        },
      })
      expect(resolvedOpenCode.pool.source).toBe('auto-detect')
      expect(resolvedOpenCode.pool.profiles).toEqual([
        {
          name: 'opencode',
          harness: 'opencode',
          model: 'anthropic/claude-sonnet-5-5',
          effort: 'xhigh',
        },
      ])

      expect(() =>
        loadRunConfig({
          cwd: projectDir,
          homeDir,
          detectAvailable: () => ['opencode'],
          cli: { thinkingOverrides: { opencode: 'off' } },
        }),
      ).toThrow(/Invalid thinking\/effort level "off" for profile "opencode"/)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('round-trips multiple profiles for the same harness through saveSprawlConfig and loadRunConfig', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'sprawl-multiprofile-'))
    const homeDir = join(tempRoot, 'home')
    const projectDir = join(tempRoot, 'project')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(projectDir, { recursive: true })

    try {
      saveSprawlConfig(
        {
          defaultPool: ['agy-opus', 'agy-neon'],
          profiles: {
            'agy-opus': { harness: 'agy', model: 'claude-opus-5-5-high', effort: 'high' },
            'agy-neon': { harness: 'agy', model: 'gemini-4-neon-high', effort: 'xhigh' },
          },
        },
        { scope: 'project', cwd: projectDir, homeDir },
      )

      const loaded = loadRunConfig({ cwd: projectDir, homeDir })
      expect(loaded.pool.profiles).toEqual([
        { name: 'agy-opus', harness: 'agy', model: 'claude-opus-5-5-high', effort: 'high' },
        { name: 'agy-neon', harness: 'agy', model: 'gemini-4-neon-high', effort: 'xhigh' },
      ])
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('validates and applies verified CLI --model and --thinking overrides for claude and codex', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'sprawl-claude-codex-overrides-'))
    const homeDir = join(tempRoot, 'home')
    const projectDir = join(tempRoot, 'project')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(projectDir, { recursive: true })

    try {
      const resolved = loadRunConfig({
        cwd: projectDir,
        homeDir,
        detectAvailable: () => ['claude', 'codex'],
        cli: {
          modelOverrides: {
            claude: 'claude-opus-5-6',
            codex: 'gpt-6.3-astra',
          },
          thinkingOverrides: {
            claude: 'ultracode',
            codex: 'persistent',
          },
        },
      })

      expect(resolved.pool.profiles).toEqual([
        { name: 'claude', harness: 'claude', model: 'claude-opus-5-6', effort: 'ultracode' },
        { name: 'codex', harness: 'codex', model: 'gpt-6.3-astra', effort: 'persistent' },
      ])

      const claudeXhigh = loadRunConfig({
        cwd: projectDir,
        homeDir,
        detectAvailable: () => ['claude', 'codex'],
        cli: {
          thinkingOverrides: {
            claude: 'xhigh',
            codex: 'ultra',
          },
        },
      })
      expect(claudeXhigh.pool.allProfiles['claude']?.effort).toBe('xhigh')
      expect(claudeXhigh.pool.allProfiles['codex']?.effort).toBe('ultra')

      expect(() =>
        loadRunConfig({
          cwd: projectDir,
          homeDir,
          detectAvailable: () => ['claude'],
          cli: { thinkingOverrides: { claude: 'persistent' } },
        }),
      ).toThrow(/Invalid thinking\/effort level "persistent" for profile "claude"/)

      expect(() =>
        loadRunConfig({
          cwd: projectDir,
          homeDir,
          detectAvailable: () => ['codex'],
          cli: { thinkingOverrides: { codex: 'ultracode' } },
        }),
      ).toThrow(/Invalid thinking\/effort level "ultracode" for profile "codex"/)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('resolves theme with default auto and CLI > project > user precedence', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'sprawl-theme-precedence-'))
    const homeDir = join(tempRoot, 'home')
    const projectDir = join(tempRoot, 'project')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(projectDir, { recursive: true })

    try {
      expect(
        loadRunConfig({ cwd: projectDir, homeDir, detectAvailable: () => ['agy'] }).theme,
      ).toBe('auto')

      saveSprawlConfig({ theme: 'light' }, { scope: 'user', cwd: projectDir, homeDir })
      expect(
        loadRunConfig({ cwd: projectDir, homeDir, detectAvailable: () => ['agy'] }).theme,
      ).toBe('light')

      saveSprawlConfig({ theme: 'dark' }, { scope: 'project', cwd: projectDir, homeDir })
      expect(
        loadRunConfig({ cwd: projectDir, homeDir, detectAvailable: () => ['agy'] }).theme,
      ).toBe('dark')

      expect(
        loadRunConfig({
          cwd: projectDir,
          homeDir,
          detectAvailable: () => ['agy'],
          cli: { theme: 'light' },
        }).theme,
      ).toBe('light')
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})
