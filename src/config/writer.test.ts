import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { loadRunConfig, readConfigFile } from '@/config/loader'
import { ConfigError, type ConfigFile } from '@/config/schema'
import {
  loadLauncherConfigDraft,
  profileToConfigInput,
  replaceFileWithRetrySync,
  resolveConfigFilePath,
  saveGlobalTheme,
  saveScopedRunConfig,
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
        workspaceMode: 'shared',
        sandbox: true,
        defaultPool: ['agy-custom', 'pi'],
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
      expect(loaded.workspaceMode).toBe('shared')
      expect(loaded.sandbox).toBe(true)
      expect(loaded.pool.profiles.map((p) => p.name)).toEqual(['agy-custom', 'pi'])
      expect(loaded.pool.profiles[0]?.effort).toBe('high')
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
          output: './out-keep',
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
      expect(cleared.config.output).toBe('./out-keep')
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
        },
      )
      expect(replaced.config.output).toBe('./exported')
      expect(replaced.config.headless).toBe(true)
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

      // Converts profile back to config input cleanly (preserving optional capabilities)
      expect(
        profileToConfigInput({
          name: 'custom-pi',
          harness: 'pi',
          model: 'sonnet',
          thinking: 'high',
          extraArgs: ['--verbose'],
          capabilities: ['deep-reasoning', 'falsifier'],
        }),
      ).toEqual({
        harness: 'pi',
        model: 'sonnet',
        thinking: 'high',
        extraArgs: ['--verbose'],
        capabilities: ['deep-reasoning', 'falsifier'],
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

  it('persists theme globally via saveGlobalTheme, clears stale project theme only when project file exists, and keeps run config free of theme', () => {
    const root = mkdtempSync(join(tmpdir(), 'sprawl-writer-split-'))
    const homeDir = join(root, 'home')
    const projectA = join(root, 'project-a')
    const projectB = join(root, 'project-b')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(projectA, { recursive: true })
    mkdirSync(projectB, { recursive: true })

    try {
      // 1. When project-a has no .sprawl/config.json, saveGlobalTheme writes ONLY ~/.sprawl/config.json
      const firstTheme = saveGlobalTheme('light', { cwd: projectA, homeDir })
      expect(firstTheme.path).toBe(join(homeDir, '.sprawl', 'config.json'))
      expect(firstTheme.clearedProjectTheme).toBe(false)
      expect(existsSync(join(projectA, '.sprawl', 'config.json'))).toBe(false)
      expect(readConfigFile(join(homeDir, '.sprawl', 'config.json'))?.theme).toBe('light')

      // 2. Different directory inherits global theme automatically
      const loadedB = loadRunConfig({ cwd: projectB, homeDir, detectAvailable: () => ['agy'] })
      expect(loadedB.theme).toBe('light')

      // 3. Stale theme in project-a/.sprawl/config.json is cleared on theme change while preserving run config
      saveSprawlConfig(
        { branchFactor: 4, theme: 'dark', defaultPool: ['agy'] },
        { scope: 'project', cwd: projectA, homeDir },
      )
      const secondTheme = saveGlobalTheme('light', { cwd: projectA, homeDir })
      expect(secondTheme.clearedProjectTheme).toBe(true)
      const rawProject = readConfigFile(join(projectA, '.sprawl', 'config.json'))
      expect(rawProject?.theme).toBeUndefined()
      expect(rawProject?.branchFactor).toBe(4)
      expect(rawProject?.defaultPool).toEqual(['agy'])
      const loadedA = loadRunConfig({ cwd: projectA, homeDir, detectAvailable: () => ['agy'] })
      expect(loadedA.theme).toBe('light')
      expect(loadedA.branchFactor).toBe(4)

      // 4. saveScopedRunConfig strips theme so project config is never polluted and user theme is preserved
      saveScopedRunConfig(
        { branchFactor: 5, theme: 'dark', defaultPool: ['agy'] },
        { scope: 'project', cwd: projectA, homeDir, mergeExisting: true },
      )
      expect(readConfigFile(join(projectA, '.sprawl', 'config.json'))?.theme).toBeUndefined()
      expect(readConfigFile(join(projectA, '.sprawl', 'config.json'))?.branchFactor).toBe(5)

      saveScopedRunConfig(
        { branchFactor: 2, theme: 'dark', defaultPool: ['agy'] },
        { scope: 'user', cwd: projectA, homeDir, mergeExisting: true },
      )
      const userAfterRunSave = readConfigFile(join(homeDir, '.sprawl', 'config.json'))
      expect(userAfterRunSave?.theme).toBe('light')
      expect(userAfterRunSave?.branchFactor).toBe(2)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('creates .sprawl/.gitignore inside git repos without root .gitignore so git status stays clean, and surfaces atomic WRITE_ERROR cleanly', () => {
    const root = mkdtempSync(join(tmpdir(), 'sprawl-writer-git-'))
    const homeDir = join(root, 'home')
    const repoDir = join(root, 'repo')
    const blockedDir = join(root, 'blocked')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(blockedDir, { recursive: true })

    try {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
      writeFileSync(join(repoDir, 'index.ts'), 'export const ok = true\n', 'utf8')
      execFileSync('git', ['add', 'index.ts'], { cwd: repoDir })
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir })

      saveScopedRunConfig(
        { branchFactor: 4, defaultPool: ['agy'] },
        { scope: 'project', cwd: repoDir, homeDir },
      )

      expect(existsSync(join(repoDir, '.sprawl', 'config.json'))).toBe(true)
      expect(readFileSync(join(repoDir, '.sprawl', '.gitignore'), 'utf8')).toBe('*\n')
      const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], {
        cwd: repoDir,
        encoding: 'utf8',
      })
      expect(status).toBe('')

      // Atomic write error when .sprawl is blocked by a regular file throws ConfigError('WRITE_ERROR')
      writeFileSync(join(blockedDir, '.sprawl'), 'not a directory\n', 'utf8')
      let caughtRunError: unknown
      try {
        saveScopedRunConfig({ branchFactor: 3 }, { scope: 'project', cwd: blockedDir, homeDir })
      } catch (error) {
        caughtRunError = error
      }
      expect(caughtRunError).toBeInstanceOf(ConfigError)
      if (caughtRunError instanceof ConfigError) {
        expect(caughtRunError.code).toBe('WRITE_ERROR')
      }

      // Atomic rename failure when target config.json is a directory cleans up temp file and throws WRITE_ERROR
      const dirCollision = join(root, 'dir-collision')
      mkdirSync(join(dirCollision, '.sprawl', 'config.json'), { recursive: true })
      let caughtThemeError: unknown
      try {
        saveSprawlConfig(
          { theme: 'dark' },
          { scope: 'user', cwd: dirCollision, homeDir: dirCollision },
        )
      } catch (error) {
        caughtThemeError = error
      }
      expect(caughtThemeError).toBeInstanceOf(ConfigError)
      if (caughtThemeError instanceof ConfigError) {
        expect(caughtThemeError.code).toBe('WRITE_ERROR')
      }
      expect(readdirSync(join(dirCollision, '.sprawl'))).toEqual(['config.json'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('tolerates legacy config keys on read and strips them cleanly on next save', () => {
    const root = mkdtempSync(join(tmpdir(), 'sprawl-writer-legacy-'))
    const homeDir = join(root, 'home')
    const projectDir = join(root, 'project')
    mkdirSync(join(projectDir, '.sprawl'), { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    try {
      const legacyPath = join(projectDir, '.sprawl', 'config.json')
      writeFileSync(
        legacyPath,
        JSON.stringify(
          {
            branchFactor: 4,
            leadFraming: false,
            criticProfile: 'pi',
            verify: 'bun test',
            verifyMode: 'numeric',
            direction: 'min',
            targetScore: 95,
            defaultPool: ['agy'],
          },
          null,
          2,
        ),
      )

      const draft = loadLauncherConfigDraft({
        cwd: projectDir,
        homeDir,
        detectAvailable: () => ['agy'],
      })
      expect(draft.configError).toBeUndefined()
      expect(draft.merged.branchFactor).toBe(4)

      saveScopedRunConfig(
        { branchFactor: 5 },
        { scope: 'project', cwd: projectDir, homeDir, mergeExisting: true },
      )
      const persistedRaw = z
        .record(z.string(), z.unknown())
        .parse(JSON.parse(readFileSync(legacyPath, 'utf8')))
      expect(persistedRaw['branchFactor']).toBe(5)
      expect(persistedRaw['defaultPool']).toEqual(['agy'])
      expect(persistedRaw['leadFraming']).toBeUndefined()
      expect(persistedRaw['criticProfile']).toBeUndefined()
      expect(persistedRaw['verify']).toBeUndefined()
      expect(persistedRaw['verifyMode']).toBeUndefined()
      expect(persistedRaw['direction']).toBeUndefined()
      expect(persistedRaw['targetScore']).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('retries transient EPERM/EBUSY rename locks on win32 without delaying permanent directory collisions', () => {
    const root = mkdtempSync(join(tmpdir(), 'sprawl-writer-win-retry-'))
    try {
      const tempFile = join(root, 'config.json.tmp')
      const targetFile = join(root, 'config.json')
      writeFileSync(tempFile, '{"branchFactor":3}\n', 'utf8')
      writeFileSync(targetFile, '{"branchFactor":2}\n', 'utf8')

      let attempts = 0
      const sleeps: number[] = []
      replaceFileWithRetrySync(tempFile, targetFile, {
        platform: 'win32',
        retryDelaysMs: [5, 10, 20],
        sleepFn: (ms) => {
          sleeps.push(ms)
        },
        renameFn: () => {
          attempts += 1
          if (attempts < 3) {
            const err: NodeJS.ErrnoException = new Error('EBUSY: file locked')
            err.code = attempts === 1 ? 'EPERM' : 'EBUSY'
            throw err
          }
        },
      })
      expect(attempts).toBe(3)
      expect(sleeps).toEqual([5, 10])

      // Directory target fails fast without sleeping/retrying.
      const dirTarget = join(root, 'target-dir')
      mkdirSync(dirTarget, { recursive: true })
      const dirSleeps: number[] = []
      expect(() =>
        replaceFileWithRetrySync(tempFile, dirTarget, {
          platform: 'win32',
          retryDelaysMs: [5, 10],
          sleepFn: (ms) => {
            dirSleeps.push(ms)
          },
          renameFn: () => {
            const err: NodeJS.ErrnoException = new Error('EPERM: directory collision')
            err.code = 'EPERM'
            throw err
          },
        }),
      ).toThrow(/directory collision/)
      expect(dirSleeps).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
