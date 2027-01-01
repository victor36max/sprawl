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
  const kinds: readonly HarnessKind[] = ['agy', 'pi', 'claude', 'codex', 'opencode', 'shell']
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
})
