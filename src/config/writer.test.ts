import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadRunConfig } from '@/config/loader'
import { ConfigError, type ConfigFile } from '@/config/schema'
import {
  loadLauncherConfigDraft,
  profileToConfigInput,
  resolveConfigFilePath,
  saveSprawlConfig,
} from '@/config/writer'

describe('saveSprawlConfig & loadLauncherConfigDraft', () => {
  it('resolves project and user config paths cleanly', () => {
    const root = mkdtempSync(join(tmpdir(), 'sprawl-writer-path-'))
    try {
      const cwd = join(root, 'repo')
      const homeDir = join(root, 'home')
      expect(resolveConfigFilePath({ scope: 'project', cwd, homeDir })).toBe(
        join(cwd, '.sprawl', 'config.json'),
      )
      expect(resolveConfigFilePath({ scope: 'user', cwd, homeDir })).toBe(
        join(homeDir, '.sprawl', 'config.json'),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('writes schema-validated config atomically and round-trips through loadRunConfig', () => {
    const root = mkdtempSync(join(tmpdir(), 'sprawl-writer-rt-'))
    const homeDir = join(root, 'home')
    const projectDir = join(root, 'project')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(projectDir, { recursive: true })

    try {
      const input: ConfigFile = {
        branchFactor: 4,
        maxDepth: 2,
        maxAgents: 24,
        maxConcurrent: 5,
        maxTime: '45m',
        maxCost: 12.5,
        verify: 'bun test',
        verifyMode: 'numeric',
        direction: 'min',
        targetScore: 100,
        workspaceMode: 'shared',
        sandbox: true,
        defaultPool: ['agy-custom', 'pi'],
        criticProfile: 'pi',
        profiles: {
          'agy-custom': { harness: 'agy', model: 'gemini-pro', effort: 'high' },
          pi: { harness: 'pi', thinking: 'high' },
        },
      }

      const saved = saveSprawlConfig(input, {
        scope: 'project',
        cwd: projectDir,
        homeDir,
      })

      expect(saved.scope).toBe('project')
      expect(saved.path).toBe(join(projectDir, '.sprawl', 'config.json'))
      expect(existsSync(saved.path)).toBe(true)

      // No leftover temporary files after atomic rename
      const entries = readdirSync(join(projectDir, '.sprawl'))
      expect(entries).toEqual(['config.json'])

      // Round-trip via loadRunConfig
      const loaded = loadRunConfig({
        cwd: projectDir,
        homeDir,
        detectAvailable: () => [],
      })

      expect(loaded.branchFactor).toBe(4)
      expect(loaded.maxDepth).toBe(2)
      expect(loaded.maxAgents).toBe(24)
      expect(loaded.maxConcurrent).toBe(5)
      expect(loaded.maxTimeMs).toBe(45 * 60_000)
      expect(loaded.maxCost).toBe(12.5)
      expect(loaded.verify).toBe('bun test')
      expect(loaded.verifyMode).toBe('numeric')
      expect(loaded.direction).toBe('min')
      expect(loaded.targetScore).toBe(100)
      expect(loaded.workspaceMode).toBe('shared')
      expect(loaded.sandbox).toBe(true)
      expect(loaded.pool.profiles.map((p) => p.name)).toEqual(['agy-custom', 'pi'])
      expect(loaded.pool.profiles[0]?.effort).toBe('high')
      expect(loaded.pool.criticProfile?.name).toBe('pi')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('supports user-scope saves and mergeExisting without clobbering unrelated fields', () => {
    const root = mkdtempSync(join(tmpdir(), 'sprawl-writer-user-'))
    const homeDir = join(root, 'home')
    const projectDir = join(root, 'project')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(projectDir, { recursive: true })

    try {
      saveSprawlConfig(
        {
          branchFactor: 3,
          profiles: {
            'agy-base': { harness: 'agy', effort: 'medium' },
          },
          defaultPool: ['agy-base'],
        },
        { scope: 'user', cwd: projectDir, homeDir },
      )

      const merged = saveSprawlConfig(
        {
          maxConcurrent: 8,
          profiles: {
            'pi-fast': { harness: 'pi', thinking: 'low' },
          },
        },
        { scope: 'user', cwd: projectDir, homeDir, mergeExisting: true },
      )

      expect(merged.config.branchFactor).toBe(3)
      expect(merged.config.maxConcurrent).toBe(8)
      expect(Object.keys(merged.config.profiles ?? {})).toEqual(['agy-base', 'pi-fast'])

      // clearKeys removes explicitly cleared optional fields when mergeExisting is true
      saveSprawlConfig(
        {
          maxTime: '30m',
          maxCost: 25,
          verify: 'bun test',
        },
        { scope: 'user', cwd: projectDir, homeDir, mergeExisting: true },
      )
      const cleared = saveSprawlConfig(
        {
          maxConcurrent: 6,
          maxAgents: 20,
        },
        {
          scope: 'user',
          cwd: projectDir,
          homeDir,
          mergeExisting: true,
          clearKeys: ['maxTime', 'maxCost'],
        },
      )
      expect(cleared.config.maxTime).toBeUndefined()
      expect(cleared.config.maxCost).toBeUndefined()
      expect(cleared.config.verify).toBe('bun test')
      expect(cleared.config.maxConcurrent).toBe(6)

      // replaceProfiles: true replaces profiles wholesale while preserving unrelated keys like output/headless
      saveSprawlConfig(
        {
          output: './exported',
          headless: true,
          profiles: {
            'agy-base': { harness: 'agy', model: 'old-model' },
            'pi-fast': { harness: 'pi', thinking: 'high' },
          },
        },
        { scope: 'user', cwd: projectDir, homeDir, mergeExisting: true },
      )
      const replaced = saveSprawlConfig(
        {
          branchFactor: 4,
          profiles: {
            'pi-fast': { harness: 'pi', thinking: 'high' },
          },
        },
        {
          scope: 'user',
          cwd: projectDir,
          homeDir,
          mergeExisting: true,
          replaceProfiles: true,
          clearKeys: ['verify'],
        },
      )
      expect(replaced.config.output).toBe('./exported')
      expect(replaced.config.headless).toBe(true)
      expect(replaced.config.verify).toBeUndefined()
      expect(Object.keys(replaced.config.profiles ?? {})).toEqual(['pi-fast'])

      // replaceProfiles: true with config.profiles === undefined deletes existing.profiles even without clearKeys
      const clearedProfiles = saveSprawlConfig(
        {
          branchFactor: 5,
        },
        {
          scope: 'user',
          cwd: projectDir,
          homeDir,
          mergeExisting: true,
          replaceProfiles: true,
        },
      )
      expect(clearedProfiles.config.branchFactor).toBe(5)
      expect(clearedProfiles.config.output).toBe('./exported')
      expect(clearedProfiles.config.headless).toBe(true)
      expect(clearedProfiles.config.profiles).toBeUndefined()
      const reloadedAfterClear = loadLauncherConfigDraft({
        cwd: projectDir,
        homeDir,
        detectAvailable: () => [],
      })
      expect(Object.keys(reloadedAfterClear.merged.profiles)).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects invalid config objects before touching disk', () => {
    const root = mkdtempSync(join(tmpdir(), 'sprawl-writer-invalid-'))
    try {
      expect(() =>
        saveSprawlConfig(
          {
            branchFactor: 0,
            maxTime: 'not-a-duration',
          },
          { scope: 'project', cwd: root },
        ),
      ).toThrow(ConfigError)
      expect(existsSync(join(root, '.sprawl', 'config.json'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('loads launcher draft cleanly even when zero harnesses are installed or config has errors', () => {
    const root = mkdtempSync(join(tmpdir(), 'sprawl-draft-'))
    const homeDir = join(root, 'home')
    const projectDir = join(root, 'project')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(projectDir, { recursive: true })

    try {
      const emptyDraft = loadLauncherConfigDraft({
        cwd: projectDir,
        homeDir,
        detectAvailable: () => [],
      })
      expect(emptyDraft.detectedHarnesses).toEqual([])
      expect(emptyDraft.activePoolNames).toEqual([])
      expect(emptyDraft.defaultScope).toBe('project')

      // With detected CLIs
      const detectedDraft = loadLauncherConfigDraft({
        cwd: projectDir,
        homeDir,
        detectAvailable: () => ['agy', 'pi'],
      })
      expect(detectedDraft.detectedHarnesses).toEqual(['agy', 'pi'])
      expect(detectedDraft.activePoolNames).toEqual(['agy', 'pi'])
      expect(Object.keys(detectedDraft.availableProfiles)).toEqual(['agy', 'pi'])

      // Converts profile back to config input cleanly
      expect(
        profileToConfigInput({
          name: 'custom-pi',
          harness: 'pi',
          model: 'sonnet',
          thinking: 'high',
          extraArgs: ['--verbose'],
        }),
      ).toEqual({
        harness: 'pi',
        model: 'sonnet',
        thinking: 'high',
        extraArgs: ['--verbose'],
      })

      // Recovers gracefully with configError if config file has malformed JSON
      mkdirSync(join(projectDir, '.sprawl'), { recursive: true })
      writeFileSync(join(projectDir, '.sprawl', 'config.json'), '{bad json')
      const erroredDraft = loadLauncherConfigDraft({
        cwd: projectDir,
        homeDir,
        detectAvailable: () => ['claude'],
      })
      expect(erroredDraft.configError).toContain('Invalid JSON')
      expect(erroredDraft.activePoolNames).toEqual(['claude'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
