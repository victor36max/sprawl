import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CliAvailabilityResult, CliDriver, HarnessKind } from '@/adapters/driver'
import { createDriverRegistry } from '@/adapters/registry'
import {
  buildHarnessRemediation,
  detectHarnessAuthHint,
  formatDoctorReport,
  handleDoctorCommand,
  isNodeVersionCompatible,
  probeDirectoryLinkSupport,
  probeSqliteAvailability,
  runDoctor,
} from '@/cli/doctor'
import { ConfigError } from '@/config/index'
import { resolveOtaStatePath } from '@/updater/index'
import type { DetectWorkspaceOptions } from '@/workspace/detect'
import { runGit } from '@/workspace/git'
import { WorkspaceError, type WorkspaceDetection } from '@/workspace/types'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFakeDriver(kind: HarnessKind, availability: CliAvailabilityResult): CliDriver {
  return {
    kind,
    async checkAvailable(): Promise<CliAvailabilityResult> {
      return availability
    },
    async start() {
      throw new Error('start should never be called by doctor')
    },
  }
}

function makeFakeRegistry(map: Partial<Record<HarnessKind, CliAvailabilityResult>>) {
  const kinds: readonly HarnessKind[] = [
    'agy',
    'pi',
    'claude',
    'codex',
    'opencode',
    'grok',
    'acp',
    'shell',
  ]
  return createDriverRegistry({
    drivers: kinds.map((kind) =>
      makeFakeDriver(
        kind,
        map[kind] ?? { available: false, reason: `Command "${kind}" not found on PATH` },
      ),
    ),
  })
}

function makeRepoDetection(cwd: string, dirtyFiles: readonly string[] = []): WorkspaceDetection {
  return {
    mode: 'repo',
    workspaceMode: 'worktree',
    targetPath: cwd,
    rootPath: cwd,
    baseCommit: '1234567890abcdef1234567890abcdef12345678',
    currentBranch: 'main',
    hasUncommittedChanges: dirtyFiles.length > 0,
    dirtyFiles,
    warnings:
      dirtyFiles.length > 0
        ? [`Detected ${String(dirtyFiles.length)} uncommitted change(s) in working tree.`]
        : [],
  }
}

function makeSandboxDetection(cwd: string, warnings: readonly string[] = []): WorkspaceDetection {
  return {
    mode: 'non-repo',
    workspaceMode: 'sandbox',
    targetPath: cwd,
    rootPath: cwd,
    baseCommit: null,
    currentBranch: null,
    hasUncommittedChanges: false,
    dirtyFiles: [],
    warnings,
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('sprawl doctor', () => {
  it('reports healthy runtime, harnesses, custom profiles, git worktree, and valid configs with exitCode 0 without mutating homeDir', async () => {
    const root = makeTempDir('sprawl-doctor-healthy-')
    const homeDir = path.join(root, 'home')
    const cwd = path.join(root, 'repo')
    mkdirSync(path.join(homeDir, '.sprawl'), { recursive: true })
    mkdirSync(path.join(homeDir, '.pi', 'agent'), { recursive: true })
    mkdirSync(path.join(cwd, '.sprawl'), { recursive: true })

    writeFileSync(path.join(homeDir, '.pi', 'agent', 'auth.json'), '{}\n', 'utf8')
    writeFileSync(
      path.join(homeDir, '.sprawl', 'config.json'),
      JSON.stringify({
        theme: 'light',
        profiles: {
          'agy-fast': { harness: 'agy', model: 'gemini-3', effort: 'high' },
          'local-shell': { harness: 'shell', command: 'my-agent-sh' },
        },
      }),
      'utf8',
    )
    writeFileSync(
      path.join(cwd, '.sprawl', 'config.json'),
      JSON.stringify({
        defaultPool: ['agy-fast', 'pi', 'local-shell'],
      }),
      'utf8',
    )

    const beforeHomeEntries = readdirSync(homeDir).toSorted()

    const registry = makeFakeRegistry({
      agy: { available: true, version: '1.6.7' },
      pi: { available: true, version: '1.10.0' },
      claude: { available: false, reason: 'Command "claude" not found on PATH' },
      codex: { available: false, reason: 'Command "codex" not found on PATH' },
      opencode: { available: false, reason: 'Command "opencode" not found on PATH' },
    })

    const report = await runDoctor({
      cwd,
      homeDir,
      platform: 'darwin',
      arch: 'arm64',
      osRelease: '24.0.0',
      isTty: true,
      env: {
        PATH: '/usr/local/bin',
        TERM: 'xterm-256color',
        GEMINI_API_KEY: 'test-placeholder-never-logged',
      },
      driverRegistry: registry,
      resolveExecutable: async (command) => {
        if (command === 'agy') return '/usr/local/bin/agy'
        if (command === 'pi') return '/usr/local/bin/pi'
        if (command === 'my-agent-sh') return '/usr/local/bin/my-agent-sh'
        if (command === 'git') return '/usr/bin/git'
        return undefined
      },
      probeCommand: async (command) => {
        if (command.includes('git')) {
          return { available: true, version: 'git version 2.50.1' }
        }
        return { available: false, reason: `Command "${command}" not found on PATH` }
      },
      detectWorkspaceFn: async () => makeRepoDetection(cwd),
      checkSymlink: async () => ({
        applicable: false,
        supported: true,
        kind: 'symlink',
        detail: 'Directory symlinks supported for Sandbox shared links',
      }),
      now: () => new Date('2027-01-01T12:00:00.000Z'),
    })

    expect(report.ok).toBe(true)
    expect(report.exitCode).toBe(0)
    expect(report.checkedAt).toBe('2027-01-01T12:00:00.000Z')
    expect(report.blockingIssues).toEqual([])
    expect(report.runtime.sqlite.available).toBe(true)
    expect(report.runtime.terminal.themeMode).toBe('light')
    expect(report.runtime.terminal.resolvedAppearance).toBe('light')

    const agyFast = report.harnesses.find((h) => h.name === 'agy-fast')
    expect(agyFast).toMatchObject({
      harness: 'agy',
      kind: 'profile',
      available: true,
      status: 'ok',
      version: '1.6.7',
      model: 'gemini-3',
      thinking: 'high',
      authHint: { status: 'detected', detail: 'env GEMINI_API_KEY set' },
    })

    const piEntry = report.harnesses.find((h) => h.name === 'pi')
    expect(piEntry).toMatchObject({
      available: true,
      version: '1.10.0',
      authHint: { status: 'detected', detail: 'credentials file found (auth.json)' },
    })

    const shellEntry = report.harnesses.find((h) => h.name === 'local-shell')
    expect(shellEntry).toMatchObject({
      harness: 'shell',
      kind: 'profile',
      available: true,
      resolvedPath: '/usr/local/bin/my-agent-sh',
      authHint: { status: 'not_applicable' },
    })

    expect(report.pool).toEqual({
      source: 'config',
      profiles: ['agy-fast', 'pi', 'local-shell'],
      healthyProfiles: ['agy-fast', 'pi', 'local-shell'],
      missingProfiles: [],
      unknownProfiles: [],
    })
    expect(report.workspace.status).toBe('ok')
    expect(report.workspace.workspaceMode).toBe('worktree')
    expect(report.configs.map((c) => c.status)).toEqual(['valid', 'valid'])

    const formatted = formatDoctorReport(report)
    expect(formatted).toContain('sprawl doctor — READY')
    expect(formatted).toContain('Harnesses & Profiles')
    expect(formatted).toContain('agy-fast [Profile → agy]')
    expect(formatted).toContain('local-shell [Profile → shell]')
    expect(formatted).toContain('Worktree (git repo)')
    expect(formatted).not.toContain('test-placeholder-never-logged')

    // Never mutates user global directories
    expect(readdirSync(homeDir).toSorted()).toEqual(beforeHomeEntries)
    expect(existsSync(path.join(homeDir, '.gemini'))).toBe(false)
    expect(existsSync(path.join(homeDir, '.claude'))).toBe(false)
    expect(existsSync(path.join(homeDir, '.codex'))).toBe(false)
  })

  it('handles partial harness availability with exitCode 0 and actionable remediation', async () => {
    const root = makeTempDir('sprawl-doctor-partial-')
    const homeDir = path.join(root, 'home')
    const cwd = path.join(root, 'sandbox')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(cwd, { recursive: true })

    const registry = makeFakeRegistry({
      codex: { available: true, version: 'codex 0.180.0' },
    })

    const result = await handleDoctorCommand(
      { json: false },
      {
        cwd,
        homeDir,
        platform: 'linux',
        env: { PATH: '/usr/bin', NO_COLOR: '1', TERM: 'xterm' },
        driverRegistry: registry,
        resolveExecutable: async (command) => (command === 'codex' ? '/usr/bin/codex' : undefined),
        detectWorkspaceFn: async () =>
          makeSandboxDetection(cwd, [
            'git executable not found on PATH; running in non-repo sandbox mode.',
          ]),
        checkSymlink: async () => ({
          applicable: false,
          supported: true,
          kind: 'symlink',
          detail: 'Directory symlinks supported for Sandbox shared links',
        }),
      },
    )

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('sprawl doctor — READY')
    expect(result.stdout).toContain('NO_COLOR active (monochrome)')
    expect(result.stdout).toContain('codex — codex 0.180.0')
    expect(result.stdout).toContain('hint: codex login')
    expect(result.stdout).toContain(
      'fix:  npm install -g @earendil-works/pi-coding-agent && pi auth login <provider>',
    )
    expect(result.stdout).toContain(
      'fix:  curl -fsSL https://claude.ai/install.sh | bash && claude auth login',
    )
    expect(result.stdout).toContain('Sandbox (non-repo)')
  })

  it('returns exitCode 1 when all harnesses are missing and supports --json output', async () => {
    const root = makeTempDir('sprawl-doctor-missing-all-')
    const homeDir = path.join(root, 'home')
    const cwd = path.join(root, 'workspace')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(cwd, { recursive: true })

    const result = await handleDoctorCommand(
      { json: true },
      {
        cwd,
        homeDir,
        platform: 'win32',
        env: { Path: 'C:\\Windows\\System32', COLORFGBG: '0;15' },
        driverRegistry: makeFakeRegistry({}),
        resolveExecutable: async () => undefined,
        detectWorkspaceFn: async () => makeSandboxDetection(cwd),
        checkSymlink: async () => ({
          applicable: true,
          supported: false,
          kind: 'junction',
          detail:
            'Windows junction/symlink probe failed (EPERM); Sandbox runs fall back to SPRAWL_SHARED_DIR',
        }),
      },
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe('')
    const parsed: unknown = JSON.parse(result.stdout)
    expect(parsed).toMatchObject({
      ok: false,
      exitCode: 1,
      pool: { source: 'none', profiles: [] },
      runtime: { terminal: { resolvedAppearance: 'light' } },
      workspace: {
        symlinkCheck: {
          applicable: true,
          supported: false,
          kind: 'junction',
        },
      },
    })
    expect(result.stdout).toContain('SPRAWL_SHARED_DIR')
    expect(result.stdout).toContain('No healthy Harness found')
    expect(result.stdout).toContain('irm https://claude.ai/install.ps1 | iex')
  })

  it('reports invalid config files and blocking workspace/sqlite errors with exitCode 1', async () => {
    const root = makeTempDir('sprawl-doctor-invalid-')
    const homeDir = path.join(root, 'home')
    const cwd = path.join(root, 'repo')
    mkdirSync(path.join(homeDir, '.sprawl'), { recursive: true })
    mkdirSync(path.join(cwd, '.sprawl'), { recursive: true })

    writeFileSync(path.join(homeDir, '.sprawl', 'config.json'), '{ invalid json', 'utf8')
    writeFileSync(
      path.join(cwd, '.sprawl', 'config.json'),
      JSON.stringify({ maxAgents: -5 }),
      'utf8',
    )

    const report = await runDoctor({
      cwd,
      homeDir,
      driverRegistry: makeFakeRegistry({
        pi: { available: true, version: '1.10.0' },
      }),
      resolveExecutable: async (cmd) => (cmd === 'pi' ? '/usr/local/bin/pi' : undefined),
      checkSqlite: () => ({ available: false, detail: 'node:sqlite unavailable: missing' }),
      detectWorkspaceFn: async () => {
        throw new WorkspaceError('UNBORN_HEAD', 'Git repository has no commits yet (unborn HEAD).')
      },
      checkSymlink: async () => ({
        applicable: false,
        supported: true,
        kind: 'symlink',
        detail: 'Directory symlinks supported for Sandbox shared links',
      }),
    })

    expect(report.ok).toBe(false)
    expect(report.exitCode).toBe(1)
    expect(report.runtime.sqlite.status).toBe('fail')
    expect(report.workspace.status).toBe('fail')
    expect(report.workspace.error).toContain('unborn HEAD')
    expect(report.configs.map((c) => c.status)).toEqual(['invalid', 'invalid'])
    expect(report.blockingIssues.length).toBeGreaterThanOrEqual(4)

    const formatted = formatDoctorReport(report)
    expect(formatted).toContain('sprawl doctor — BLOCKED')
    expect(formatted).toContain('Blocking Issues')
    expect(formatted).toContain('[FAIL] User config:')
    expect(formatted).toContain('[FAIL] Project config:')
    expect(formatted).toContain('[FAIL] Workspace:')
  })

  it('blocks when configured defaultPool has zero healthy profiles and warns when partially healthy', async () => {
    const root = makeTempDir('sprawl-doctor-pool-')
    const homeDir = path.join(root, 'home')
    const cwd = path.join(root, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(path.join(cwd, '.sprawl'), { recursive: true })
    writeFileSync(
      path.join(cwd, '.sprawl', 'config.json'),
      JSON.stringify({
        defaultPool: ['claude', 'codex'],
      }),
      'utf8',
    )

    const blocked = await runDoctor({
      cwd,
      homeDir,
      driverRegistry: makeFakeRegistry({
        pi: { available: true, version: '1.10.0' },
      }),
      resolveExecutable: async (cmd) => (cmd === 'pi' ? '/usr/local/bin/pi' : undefined),
      detectWorkspaceFn: async () => makeRepoDetection(cwd),
    })

    expect(blocked.ok).toBe(false)
    expect(blocked.exitCode).toBe(1)
    expect(blocked.pool.healthyProfiles).toEqual([])
    expect(blocked.pool.missingProfiles).toEqual(['claude', 'codex'])
    expect(blocked.blockingIssues.some((b) => b.includes('Configured Pool'))).toBe(true)

    const partial = await runDoctor({
      cwd,
      homeDir,
      driverRegistry: makeFakeRegistry({
        claude: { available: true, version: '2.1.350' },
      }),
      resolveExecutable: async (cmd) => (cmd === 'claude' ? '/usr/local/bin/claude' : undefined),
      detectWorkspaceFn: async () => makeRepoDetection(cwd, ['src/index.ts']),
    })

    expect(partial.ok).toBe(true)
    expect(partial.exitCode).toBe(0)
    expect(partial.pool.healthyProfiles).toEqual(['claude'])
    expect(partial.pool.missingProfiles).toEqual(['codex'])
    expect(partial.warnings.some((w) => w.includes('codex'))).toBe(true)
    expect(partial.workspace.hasUncommittedChanges).toBe(true)
    expect(partial.workspace.dirtyFileCount).toBe(1)
  })

  it('probes custom command profiles and validates helper functions', async () => {
    const root = makeTempDir('sprawl-doctor-helpers-')
    const homeDir = path.join(root, 'home')
    mkdirSync(path.join(homeDir, '.claude'), { recursive: true })
    mkdirSync(path.join(homeDir, '.codex'), { recursive: true })
    mkdirSync(path.join(homeDir, '.config', 'opencode'), { recursive: true })
    writeFileSync(path.join(homeDir, '.claude', 'settings.json'), '{}', 'utf8')
    writeFileSync(path.join(homeDir, '.codex', 'config.toml'), '', 'utf8')

    expect(isNodeVersionCompatible('26.13.1')).toBe(true)
    expect(isNodeVersionCompatible('v22.19.0')).toBe(true)
    expect(isNodeVersionCompatible('22.18.9')).toBe(false)
    expect(isNodeVersionCompatible('invalid')).toBe(false)

    const sqlite = probeSqliteAvailability()
    expect(sqlite.available).toBe(true)
    expect(sqlite.detail).toContain('SQLite')

    const linkCheck = await probeDirectoryLinkSupport()
    expect(linkCheck.supported).toBe(true)

    expect(detectHarnessAuthHint('claude', {}, homeDir).status).toBe('detected')
    expect(detectHarnessAuthHint('codex', {}, homeDir).status).toBe('detected')
    expect(detectHarnessAuthHint('opencode', {}, homeDir).status).toBe('detected')
    expect(detectHarnessAuthHint('grok', {}, homeDir).status).toBe('unknown')
    expect(detectHarnessAuthHint('grok', { XAI_API_KEY: 'xai-placeholder' }, homeDir)).toEqual({
      status: 'detected',
      detail: 'env XAI_API_KEY set',
    })
    mkdirSync(path.join(homeDir, '.grok'), { recursive: true })
    writeFileSync(path.join(homeDir, '.grok', 'auth.json'), '{}', 'utf8')
    expect(detectHarnessAuthHint('grok', {}, homeDir)).toEqual({
      status: 'detected',
      detail: 'credentials file found (auth.json)',
    })
    const customGrokHome = path.join(root, 'custom-grok')
    mkdirSync(customGrokHome, { recursive: true })
    writeFileSync(path.join(customGrokHome, 'config.toml'), '', 'utf8')
    expect(detectHarnessAuthHint('grok', { GROK_HOME: customGrokHome }, homeDir)).toEqual({
      status: 'detected',
      detail: 'local Grok config found (config.toml)',
    })
    expect(
      buildHarnessRemediation('grok', 'grok', 'darwin', false, {
        status: 'unknown',
        detail: 'not detected',
      }),
    ).toContain('https://x.ai/cli/unified/install.sh')
    expect(
      buildHarnessRemediation('grok', 'grok', 'win32', false, {
        status: 'unknown',
        detail: 'not detected',
      }),
    ).toContain('https://x.ai/cli/unified/install.ps1')
    expect(
      buildHarnessRemediation('grok', 'grok', 'linux', true, {
        status: 'unknown',
        detail: 'not detected',
      }),
    ).toContain('grok login')
    expect(detectHarnessAuthHint('agy', {}, homeDir).status).toBe('unknown')
    expect(detectHarnessAuthHint('shell', {}, homeDir).status).toBe('not_applicable')

    expect(
      buildHarnessRemediation('shell', 'custom-bin', 'linux', false, {
        status: 'not_applicable',
        detail: 'custom shell profile',
      }),
    ).toContain('custom-bin')
    expect(
      buildHarnessRemediation('shell', 'custom-bin', 'linux', true, {
        status: 'not_applicable',
        detail: 'custom shell profile',
      }),
    ).toBeNull()
  })

  it('uses the profiles pool tier when custom profiles exist without defaultPool and blocks if none are healthy', async () => {
    const root = makeTempDir('sprawl-doctor-profiles-tier-')
    const homeDir = path.join(root, 'home')
    const cwd = path.join(root, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(path.join(cwd, '.sprawl'), { recursive: true })

    writeFileSync(
      path.join(cwd, '.sprawl', 'config.json'),
      JSON.stringify({
        profiles: {
          'broken-shell': { harness: 'shell', command: 'missing-custom-bin' },
        },
      }),
      'utf8',
    )

    // Unrelated built-in "pi" is healthy on PATH, but custom profiles define the active pool.
    const blocked = await runDoctor({
      cwd,
      homeDir,
      driverRegistry: makeFakeRegistry({
        pi: { available: true, version: '1.10.0' },
      }),
      resolveExecutable: async (cmd) => (cmd === 'pi' ? '/usr/local/bin/pi' : undefined),
      detectWorkspaceFn: async () => makeRepoDetection(cwd),
    })

    expect(blocked.ok).toBe(false)
    expect(blocked.exitCode).toBe(1)
    expect(blocked.pool).toEqual({
      source: 'profiles',
      profiles: ['broken-shell'],
      healthyProfiles: [],
      missingProfiles: ['broken-shell'],
      unknownProfiles: [],
    })
    expect(blocked.blockingIssues.some((issue) => issue.includes('broken-shell'))).toBe(true)

    // Add a healthy custom profile alongside the broken one -> profiles pool is partially healthy (exit 0 + warning)
    writeFileSync(
      path.join(cwd, '.sprawl', 'config.json'),
      JSON.stringify({
        profiles: {
          'good-shell': { harness: 'shell', command: 'present-custom-bin' },
          'broken-shell': { harness: 'shell', command: 'missing-custom-bin' },
        },
      }),
      'utf8',
    )

    const partial = await runDoctor({
      cwd,
      homeDir,
      driverRegistry: makeFakeRegistry({
        pi: { available: true, version: '1.10.0' },
      }),
      resolveExecutable: async (cmd) => {
        if (cmd === 'pi') return '/usr/local/bin/pi'
        if (cmd === 'present-custom-bin') return '/usr/local/bin/present-custom-bin'
        return undefined
      },
      detectWorkspaceFn: async () => makeRepoDetection(cwd),
    })

    expect(partial.ok).toBe(true)
    expect(partial.exitCode).toBe(0)
    expect(partial.pool).toEqual({
      source: 'profiles',
      profiles: ['good-shell', 'broken-shell'],
      healthyProfiles: ['good-shell'],
      missingProfiles: ['broken-shell'],
      unknownProfiles: [],
    })
    expect(partial.warnings.some((w) => w.includes('broken-shell'))).toBe(true)
  })

  it('blocks on undefined defaultPool entries (UNKNOWN_PROFILE) even when other profiles are healthy', async () => {
    const root = makeTempDir('sprawl-doctor-unknown-pool-')
    const homeDir = path.join(root, 'home')
    const cwd = path.join(root, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(path.join(cwd, '.sprawl'), { recursive: true })
    writeFileSync(
      path.join(cwd, '.sprawl', 'config.json'),
      JSON.stringify({
        defaultPool: ['pi', 'typo'],
      }),
      'utf8',
    )

    const report = await runDoctor({
      cwd,
      homeDir,
      driverRegistry: makeFakeRegistry({
        pi: { available: true, version: '1.10.0' },
      }),
      resolveExecutable: async (cmd) => (cmd === 'pi' ? '/usr/local/bin/pi' : undefined),
      detectWorkspaceFn: async () => makeRepoDetection(cwd),
    })

    expect(report.ok).toBe(false)
    expect(report.exitCode).toBe(1)
    expect(report.pool).toEqual({
      source: 'config',
      profiles: ['pi', 'typo'],
      healthyProfiles: ['pi'],
      missingProfiles: [],
      unknownProfiles: ['typo'],
    })
    expect(
      report.blockingIssues.some(
        (issue) => issue.includes('UNKNOWN_PROFILE') && issue.includes('typo'),
      ),
    ).toBe(true)
    const formatted = formatDoctorReport(report)
    expect(formatted).toContain('[FAIL] config: pi, typo (unknown: typo)')
  })

  it('surfaces invalid maxTime and mergeConfigLayers errors as blocking issues instead of swallowing them', async () => {
    const root = makeTempDir('sprawl-doctor-merge-error-')
    const homeDir = path.join(root, 'home')
    const cwd = path.join(root, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(path.join(cwd, '.sprawl'), { recursive: true })

    writeFileSync(
      path.join(cwd, '.sprawl', 'config.json'),
      JSON.stringify({ maxTime: 'bogus' }),
      'utf8',
    )

    const invalidDurationReport = await runDoctor({
      cwd,
      homeDir,
      driverRegistry: makeFakeRegistry({
        pi: { available: true, version: '1.10.0' },
      }),
      resolveExecutable: async (cmd) => (cmd === 'pi' ? '/usr/local/bin/pi' : undefined),
      detectWorkspaceFn: async () => makeRepoDetection(cwd),
    })

    expect(invalidDurationReport.ok).toBe(false)
    expect(invalidDurationReport.exitCode).toBe(1)
    expect(invalidDurationReport.blockingIssues.some((issue) => issue.includes('maxTime'))).toBe(
      true,
    )

    // Also verify mergeConfigLayers() exceptions are never swallowed
    writeFileSync(
      path.join(cwd, '.sprawl', 'config.json'),
      JSON.stringify({ theme: 'dark' }),
      'utf8',
    )
    const mergeThrowReport = await runDoctor({
      cwd,
      homeDir,
      driverRegistry: makeFakeRegistry({
        pi: { available: true, version: '1.10.0' },
      }),
      resolveExecutable: async (cmd) => (cmd === 'pi' ? '/usr/local/bin/pi' : undefined),
      detectWorkspaceFn: async () => makeRepoDetection(cwd),
      mergeConfigLayersFn: () => {
        throw new ConfigError('INVALID_OPTIONS', 'Invalid maxTime duration "bogus" during merge')
      },
    })

    expect(mergeThrowReport.ok).toBe(false)
    expect(mergeThrowReport.exitCode).toBe(1)
    expect(
      mergeThrowReport.blockingIssues.some((issue) =>
        issue.includes('Invalid maxTime duration "bogus" during merge'),
      ),
    ).toBe(true)
  })

  it('respects override.harness when a custom profile reuses a built-in harness name', async () => {
    const root = makeTempDir('sprawl-doctor-builtin-override-')
    const homeDir = path.join(root, 'home')
    const cwd = path.join(root, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(path.join(cwd, '.sprawl'), { recursive: true })

    writeFileSync(
      path.join(cwd, '.sprawl', 'config.json'),
      JSON.stringify({
        profiles: {
          claude: { harness: 'shell', command: 'claude-wrapper' },
          codex: { harness: 'pi', model: 'sonnet-4' },
        },
      }),
      'utf8',
    )

    const probedCommands: string[] = []
    const report = await runDoctor({
      cwd,
      homeDir,
      platform: 'linux',
      driverRegistry: makeFakeRegistry({
        pi: { available: true, version: '1.10.0' },
        claude: { available: false, reason: 'should not probe claude registry driver' },
        codex: { available: false, reason: 'should not probe codex registry driver' },
      }),
      resolveExecutable: async (cmd) => {
        if (cmd === 'claude-wrapper') return '/usr/local/bin/claude-wrapper'
        if (cmd === 'pi') return '/usr/local/bin/pi'
        return undefined
      },
      probeCommand: async (cmd) => {
        probedCommands.push(cmd)
        return { available: false, reason: 'unexpected --version probe for shell override' }
      },
      detectWorkspaceFn: async () => makeRepoDetection(cwd),
    })

    expect(report.ok).toBe(true)
    expect(report.exitCode).toBe(0)
    expect(probedCommands).toEqual([])

    const claudeEntry = report.harnesses.find((h) => h.name === 'claude')
    expect(claudeEntry).toMatchObject({
      name: 'claude',
      harness: 'shell',
      kind: 'profile',
      command: 'claude-wrapper',
      resolvedPath: '/usr/local/bin/claude-wrapper',
      available: true,
      status: 'ok',
      authHint: { status: 'not_applicable' },
      remediation: null,
    })

    const codexEntry = report.harnesses.find((h) => h.name === 'codex')
    expect(codexEntry).toMatchObject({
      name: 'codex',
      harness: 'pi',
      kind: 'profile',
      command: 'pi',
      resolvedPath: '/usr/local/bin/pi',
      available: true,
      status: 'ok',
      version: '1.10.0',
      model: 'sonnet-4',
    })

    // Missing shell override on built-in name reports shell remediation, not claude install script
    const missingShellReport = await runDoctor({
      cwd,
      homeDir,
      platform: 'linux',
      driverRegistry: makeFakeRegistry({
        pi: { available: true, version: '1.10.0' },
      }),
      resolveExecutable: async (cmd) => (cmd === 'pi' ? '/usr/local/bin/pi' : undefined),
      probeCommand: async (cmd) => {
        probedCommands.push(cmd)
        return { available: false, reason: 'unexpected probe' }
      },
      detectWorkspaceFn: async () => makeRepoDetection(cwd),
    })
    const missingClaude = missingShellReport.harnesses.find((h) => h.name === 'claude')
    expect(missingClaude).toMatchObject({
      harness: 'shell',
      available: false,
      status: 'fail',
      authHint: { status: 'not_applicable' },
    })
    expect(missingClaude?.remediation).toContain('claude-wrapper')
    expect(missingClaude?.remediation).not.toContain('claude.ai/install')
  })

  it('passes gitTimeoutMs and env to detectWorkspace so git availability and workspaceMode stay consistent', async () => {
    const root = makeTempDir('sprawl-doctor-env-git-')
    const homeDir = path.join(root, 'home')
    const repoDir = path.join(root, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(repoDir, { recursive: true })

    // 1. Verify gitTimeoutMs and env are forwarded to detectWorkspaceFn
    let capturedOptions: DetectWorkspaceOptions | undefined
    await runDoctor({
      cwd: repoDir,
      homeDir,
      probeTimeoutMs: 1_234,
      env: { PATH: '/custom/bin' },
      driverRegistry: makeFakeRegistry({
        pi: { available: true, version: '1.10.0' },
      }),
      resolveExecutable: async (cmd) => (cmd === 'pi' ? '/custom/bin/pi' : undefined),
      detectWorkspaceFn: async (_dir, opts) => {
        capturedOptions = opts
        return makeSandboxDetection(repoDir)
      },
    })
    expect(capturedOptions?.gitTimeoutMs).toBe(1_234)
    expect(capturedOptions?.env?.['PATH']).toBe('/custom/bin')

    // 2. Real git repo with PATH: '' must consistently report git unavailable and sandbox mode (not worktree)
    writeFileSync(path.join(repoDir, 'index.ts'), 'export const x = 1\n', 'utf8')
    await runGit(['init', '-b', 'main'], { cwd: repoDir })
    await runGit(['add', '-A'], { cwd: repoDir })
    await runGit(['commit', '-m', 'init'], {
      cwd: repoDir,
      env: {
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    })

    const noGitEnvReport = await runDoctor({
      cwd: repoDir,
      homeDir,
      env: { PATH: '' },
      driverRegistry: makeFakeRegistry({
        pi: { available: true, version: '1.10.0' },
      }),
    })

    expect(noGitEnvReport.workspace.git.available).toBe(false)
    expect(noGitEnvReport.workspace.workspaceMode).toBe('sandbox')
    expect(noGitEnvReport.workspace.mode).toBe('non-repo')
    expect(noGitEnvReport.workspace.warnings.some((w) => w.includes('git executable'))).toBe(true)

    // With explicit workspaceMode: 'worktree' and PATH: '', doctor blocks cleanly
    mkdirSync(path.join(repoDir, '.sprawl'), { recursive: true })
    writeFileSync(
      path.join(repoDir, '.sprawl', 'config.json'),
      JSON.stringify({ workspaceMode: 'worktree' }),
      'utf8',
    )
    const blockedWorktreeReport = await runDoctor({
      cwd: repoDir,
      homeDir,
      env: { PATH: '' },
      driverRegistry: makeFakeRegistry({
        pi: { available: true, version: '1.10.0' },
      }),
    })
    expect(blockedWorktreeReport.workspace.git.available).toBe(false)
    expect(blockedWorktreeReport.workspace.status).toBe('fail')
    expect(blockedWorktreeReport.ok).toBe(false)
    expect(blockedWorktreeReport.exitCode).toBe(1)
  })

  it('probes custom ACP profiles via PATH resolution and reports remediation when missing', async () => {
    const root = makeTempDir('sprawl-doctor-acp-')
    const homeDir = path.join(root, 'home')
    const cwd = path.join(root, 'repo')
    mkdirSync(path.join(cwd, '.sprawl'), { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    writeFileSync(
      path.join(cwd, '.sprawl', 'config.json'),
      JSON.stringify({
        profiles: {
          'acp-ok': { harness: 'acp', command: 'my-acp-cli', model: 'acp-model-1', effort: 'high' },
          'acp-missing': { harness: 'acp', command: 'missing-acp-cli' },
        },
        defaultPool: ['acp-ok'],
      }),
      'utf8',
    )

    const report = await runDoctor({
      cwd,
      homeDir,
      platform: 'darwin',
      env: { PATH: '/usr/local/bin' },
      driverRegistry: makeFakeRegistry({}),
      resolveExecutable: async (command) =>
        command === 'my-acp-cli' ? '/usr/local/bin/my-acp-cli' : undefined,
      detectWorkspaceFn: async () => makeSandboxDetection(cwd),
    })

    expect(report.ok).toBe(true)
    expect(report.exitCode).toBe(0)

    const acpOk = report.harnesses.find((h) => h.name === 'acp-ok')
    expect(acpOk).toMatchObject({
      harness: 'acp',
      kind: 'profile',
      available: true,
      status: 'ok',
      resolvedPath: '/usr/local/bin/my-acp-cli',
      model: 'acp-model-1',
      thinking: 'high',
      authHint: { status: 'not_applicable' },
      remediation: null,
    })

    const acpMissing = report.harnesses.find((h) => h.name === 'acp-missing')
    expect(acpMissing).toMatchObject({
      harness: 'acp',
      kind: 'profile',
      available: false,
      status: 'fail',
      authHint: { status: 'not_applicable' },
    })
    expect(acpMissing?.remediation).toContain('missing-acp-cli')

    const formatted = formatDoctorReport(report)
    expect(formatted).toContain('acp-ok [Profile → acp]')
    expect(formatted).toContain('acp-missing [Profile → acp]')
  })

  it('reports version and update status cleanly and handles offline errors without hanging', async () => {
    const root = makeTempDir('sprawl-doctor-update-')
    const homeDir = path.join(root, 'home')
    const cwd = path.join(root, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(cwd, { recursive: true })

    // 1. Available update via npm registry
    const availReport = await runDoctor({
      cwd,
      homeDir,
      currentVersion: '0.33.0',
      channelInfo: { channel: 'npm' },
      updateFetchImpl: async () =>
        new Response(JSON.stringify({ name: 'sprawl', version: '0.35.0' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      driverRegistry: makeFakeRegistry({ pi: { available: true, version: '1.0.0' } }),
      detectWorkspaceFn: async () => makeSandboxDetection(cwd),
    })
    expect(availReport.update).toMatchObject({
      currentVersion: '0.33.0',
      channel: 'npm',
      status: 'available',
      latestVersion: '0.35.0',
      stagedVersion: null,
    })
    const availText = formatDoctorReport(availReport)
    expect(availText).toContain('v0.35.0 available')
    expect(availText).toContain('sprawl update')

    // 2. Offline / network error returns gracefully with status: 'offline' without failing doctor
    const offlineReport = await runDoctor({
      cwd,
      homeDir,
      currentVersion: '0.33.0',
      channelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      updateFetchImpl: async () => {
        throw new Error('network unreachable')
      },
      driverRegistry: makeFakeRegistry({ pi: { available: true, version: '1.0.0' } }),
      detectWorkspaceFn: async () => makeSandboxDetection(cwd),
    })
    expect(offlineReport.ok).toBe(true)
    expect(offlineReport.update).toMatchObject({
      status: 'offline',
      channel: 'standalone',
    })
    expect(formatDoctorReport(offlineReport)).toContain('update check unavailable')

    // 3. Staged cli-ota result.json only applies to matching install namespace; never leaks to dev/unknown or mismatched channels
    const standaloneStatePath = resolveOtaStatePath(
      { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      { homeDir },
    )!
    mkdirSync(path.dirname(standaloneStatePath), { recursive: true, mode: 0o700 })
    writeFileSync(
      standaloneStatePath,
      JSON.stringify({
        checkedAt: Date.now(),
        status: 'updated',
        latestVersion: '0.36.0',
      }),
      { encoding: 'utf8', mode: 0o600 },
    )

    const matchingStagedReport = await runDoctor({
      cwd,
      homeDir,
      currentVersion: '0.33.0',
      channelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      driverRegistry: makeFakeRegistry({ pi: { available: true, version: '1.0.0' } }),
      detectWorkspaceFn: async () => makeSandboxDetection(cwd),
    })
    expect(matchingStagedReport.update).toMatchObject({
      status: 'staged',
      channel: 'standalone',
      stagedVersion: '0.36.0',
    })

    for (const nonUpdatable of ['dev', 'ephemeral', 'unknown'] as const) {
      const skippedReport = await runDoctor({
        cwd,
        homeDir,
        currentVersion: '0.33.0',
        channelInfo: { channel: nonUpdatable },
        driverRegistry: makeFakeRegistry({ pi: { available: true, version: '1.0.0' } }),
        detectWorkspaceFn: async () => makeSandboxDetection(cwd),
      })
      expect(skippedReport.update).toMatchObject({
        status: 'skipped',
        channel: nonUpdatable,
        stagedVersion: null,
      })
    }

    const mismatchedChannelReport = await runDoctor({
      cwd,
      homeDir,
      currentVersion: '0.33.0',
      channelInfo: { channel: 'npm' },
      updateFetchImpl: async () =>
        new Response(JSON.stringify({ name: 'sprawl', version: '0.33.0' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      driverRegistry: makeFakeRegistry({ pi: { available: true, version: '1.0.0' } }),
      detectWorkspaceFn: async () => makeSandboxDetection(cwd),
    })
    expect(mismatchedChannelReport.update).toMatchObject({
      status: 'current',
      channel: 'npm',
      stagedVersion: null,
    })
  })
})
