import { describe, expect, it } from 'vitest'
import { buildHarnessRemediation, formatDoctorReport, type DoctorReport } from '@/cli/doctor-format'

function makeSampleReport(overrides: Partial<DoctorReport> = {}): DoctorReport {
  return {
    ok: true,
    exitCode: 0,
    checkedAt: '2027-01-01T12:00:00.000Z',
    runtime: {
      runtime: 'bun',
      runtimeVersion: '1.4.5',
      nodeVersion: '26.13.1',
      bunVersion: '1.4.5',
      nodeCompatible: true,
      platform: 'darwin',
      arch: 'arm64',
      osRelease: '24.0.0',
      sqlite: {
        status: 'ok',
        available: true,
        detail: 'node:sqlite ready (SQLite 3.50.0)',
      },
      terminal: {
        isTty: true,
        colorMode: 'truecolor',
        themeMode: 'auto',
        resolvedAppearance: 'dark',
        noColor: false,
        colorFgBg: null,
        term: 'xterm-256color',
      },
    },
    harnesses: [
      {
        name: 'pi',
        harness: 'pi',
        kind: 'builtin',
        command: 'pi',
        resolvedPath: '/usr/local/bin/pi',
        available: true,
        status: 'ok',
        version: '1.10.0',
        reason: null,
        model: null,
        thinking: null,
        authHint: { status: 'detected', detail: 'credentials file found (auth.json)' },
        remediation: null,
      },
    ],
    pool: {
      source: 'auto-detected',
      profiles: ['pi'],
      healthyProfiles: ['pi'],
      missingProfiles: [],
      unknownProfiles: [],
    },
    workspace: {
      cwd: '/tmp/repo',
      status: 'ok',
      mode: 'repo',
      workspaceMode: 'worktree',
      rootPath: '/tmp/repo',
      currentBranch: 'main',
      baseCommit: '1234567890abcdef1234567890abcdef12345678',
      hasUncommittedChanges: false,
      dirtyFileCount: 0,
      git: {
        available: true,
        resolvedPath: '/usr/bin/git',
        version: 'git version 2.50.1',
        reason: null,
      },
      symlinkCheck: {
        applicable: false,
        supported: true,
        kind: 'symlink',
        detail: 'Directory symlinks supported for Sandbox shared links',
      },
      warnings: [],
      error: null,
    },
    configs: [
      {
        scope: 'user',
        path: '/Users/dev/.sprawl/config.json',
        exists: false,
        status: 'missing',
      },
      {
        scope: 'project',
        path: '/tmp/repo/.sprawl/config.json',
        exists: false,
        status: 'missing',
      },
    ],
    blockingIssues: [],
    warnings: [],
    ...overrides,
  }
}

describe('doctor-format', () => {
  it('builds platform-specific install and login remediations for built-in and shell harnesses', () => {
    expect(
      buildHarnessRemediation('claude', 'claude', 'win32', false, {
        status: 'unknown',
        detail: 'not detected',
      }),
    ).toBe('irm https://claude.ai/install.ps1 | iex && claude auth login')

    expect(
      buildHarnessRemediation('claude', 'claude', 'linux', false, {
        status: 'unknown',
        detail: 'not detected',
      }),
    ).toBe('curl -fsSL https://claude.ai/install.sh | bash && claude auth login')

    expect(
      buildHarnessRemediation('opencode', 'opencode', 'win32', false, {
        status: 'unknown',
        detail: 'not detected',
      }),
    ).toBe('npm install -g @opencode/cli && opencode auth login')

    expect(
      buildHarnessRemediation('agy', 'agy', 'darwin', true, {
        status: 'unknown',
        detail: 'not detected',
      }),
    ).toBe('agy login')

    expect(
      buildHarnessRemediation('agy', 'agy', 'darwin', true, {
        status: 'detected',
        detail: 'env GEMINI_API_KEY set',
      }),
    ).toBeNull()

    expect(
      buildHarnessRemediation('shell', 'my-wrapper', 'linux', false, {
        status: 'not_applicable',
        detail: 'custom shell profile',
      }),
    ).toContain('my-wrapper')

    expect(
      buildHarnessRemediation('shell', 'my-wrapper', 'linux', true, {
        status: 'not_applicable',
        detail: 'custom shell profile',
      }),
    ).toBeNull()
  })

  it('formats unknown pool profiles, shared workspace mode, same_as_user config, and detached HEAD', () => {
    const report = makeSampleReport({
      ok: false,
      exitCode: 1,
      runtime: {
        ...makeSampleReport().runtime,
        runtime: 'node',
        runtimeVersion: '22.10.0',
        nodeVersion: '22.10.0',
        bunVersion: null,
        nodeCompatible: false,
      },
      pool: {
        source: 'config',
        profiles: ['pi', 'typo'],
        healthyProfiles: ['pi'],
        missingProfiles: [],
        unknownProfiles: ['typo'],
      },
      workspace: {
        ...makeSampleReport().workspace,
        workspaceMode: 'shared',
        currentBranch: null,
        baseCommit: 'abcdef1234567890',
        hasUncommittedChanges: true,
        dirtyFileCount: 2,
      },
      configs: [
        {
          scope: 'user',
          path: '/tmp/home/.sprawl/config.json',
          exists: true,
          status: 'valid',
          profileCount: 1,
        },
        {
          scope: 'project',
          path: '/tmp/home/.sprawl/config.json',
          exists: true,
          status: 'same_as_user',
        },
      ],
      blockingIssues: ['Unknown harness profile "typo" in defaultPool (UNKNOWN_PROFILE).'],
      warnings: ['Node.js 22.10.0 is below recommended >=22.19.0.'],
    })

    const output = formatDoctorReport(report)
    expect(output).toContain('sprawl doctor — BLOCKED')
    expect(output).toContain('[WARN] Runtime: Node.js 22.10.0')
    expect(output).toContain('[FAIL] config: pi, typo (unknown: typo)')
    expect(output).toContain(
      'Mode: Shared · /tmp/repo · commit abcdef123456 · 2 uncommitted change(s)',
    )
    expect(output).toContain('(1 custom Profile)')
    expect(output).toContain('(same as user config)')
    expect(output).toContain('Blocking Issues')
    expect(output).toContain('Warnings')
    expect(output).toContain('1 blocking issue detected.')
  })
})
