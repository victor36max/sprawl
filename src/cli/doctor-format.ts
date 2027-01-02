import type { InstallChannel } from 'cli-ota'
import { requiresProfileCommand, type HarnessKind, type ThemeMode } from '@/config/index'
import type { ExposureAppearance, ExposureColorMode } from '@/tui/theme'

export type DoctorCheckStatus = 'ok' | 'warn' | 'fail'

export interface DoctorUpdateReport {
  readonly currentVersion: string
  readonly channel: InstallChannel
  readonly status: 'current' | 'available' | 'staged' | 'skipped' | 'offline'
  readonly latestVersion: string | null
  readonly stagedVersion: string | null
  readonly detail: string
  readonly upgradeHint: string | null
}

export interface DoctorSqliteReport {
  readonly status: DoctorCheckStatus
  readonly available: boolean
  readonly detail: string
}

export interface DoctorTerminalReport {
  readonly isTty: boolean
  readonly colorMode: ExposureColorMode
  readonly themeMode: ThemeMode
  readonly resolvedAppearance: ExposureAppearance
  readonly noColor: boolean
  readonly colorFgBg: string | null
  readonly term: string | null
}

export interface DoctorRuntimeReport {
  readonly runtime: 'bun' | 'node'
  readonly runtimeVersion: string
  readonly nodeVersion: string
  readonly bunVersion: string | null
  readonly nodeCompatible: boolean
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly osRelease: string
  readonly sqlite: DoctorSqliteReport
  readonly terminal: DoctorTerminalReport
}

export interface DoctorAuthHint {
  readonly status: 'detected' | 'unknown' | 'not_applicable'
  readonly detail: string
}

export interface DoctorHarnessReport {
  readonly name: string
  readonly harness: HarnessKind
  readonly kind: 'builtin' | 'profile'
  readonly command: string
  readonly resolvedPath: string | null
  readonly available: boolean
  readonly status: DoctorCheckStatus
  readonly version: string | null
  readonly reason: string | null
  readonly model: string | null
  readonly thinking: string | null
  readonly authHint: DoctorAuthHint
  readonly remediation: string | null
}

export interface DoctorPoolReport {
  readonly source: 'config' | 'profiles' | 'auto-detected' | 'none'
  readonly profiles: readonly string[]
  readonly healthyProfiles: readonly string[]
  readonly missingProfiles: readonly string[]
  readonly unknownProfiles: readonly string[]
}

export interface DoctorGitReport {
  readonly available: boolean
  readonly resolvedPath: string | null
  readonly version: string | null
  readonly reason: string | null
}

export interface DoctorSymlinkReport {
  readonly applicable: boolean
  readonly supported: boolean
  readonly kind: 'junction' | 'symlink'
  readonly detail: string
}

export interface DoctorWorkspaceReport {
  readonly cwd: string
  readonly status: DoctorCheckStatus
  readonly mode: 'repo' | 'non-repo' | 'unknown'
  readonly workspaceMode: 'worktree' | 'shared' | 'sandbox' | 'unknown'
  readonly rootPath: string | null
  readonly currentBranch: string | null
  readonly baseCommit: string | null
  readonly hasUncommittedChanges: boolean
  readonly dirtyFileCount: number
  readonly git: DoctorGitReport
  readonly symlinkCheck: DoctorSymlinkReport
  readonly warnings: readonly string[]
  readonly error: string | null
}

export interface DoctorConfigFileReport {
  readonly scope: 'user' | 'project'
  readonly path: string
  readonly exists: boolean
  readonly status: 'valid' | 'missing' | 'invalid' | 'same_as_user'
  readonly error?: string
  readonly profileCount?: number
  readonly defaultPool?: readonly string[]
}

export interface DoctorReport {
  readonly ok: boolean
  readonly exitCode: 0 | 1
  readonly checkedAt: string
  readonly runtime: DoctorRuntimeReport
  readonly update?: DoctorUpdateReport
  readonly harnesses: readonly DoctorHarnessReport[]
  readonly pool: DoctorPoolReport
  readonly workspace: DoctorWorkspaceReport
  readonly configs: readonly DoctorConfigFileReport[]
  readonly blockingIssues: readonly string[]
  readonly warnings: readonly string[]
}

export interface HarnessRemediationSpec {
  readonly installPosix: string
  readonly installWin32: string
  readonly login: string
}

export const HARNESS_REMEDIATION: Readonly<
  Record<Exclude<HarnessKind, 'shell' | 'acp'>, HarnessRemediationSpec>
> = {
  agy: {
    installPosix:
      'Install Antigravity CLI (https://antigravity.google/docs/cli) and ensure "agy" is on PATH',
    installWin32:
      'Install Antigravity CLI (https://antigravity.google/docs/cli) and ensure "agy" is on PATH',
    login: 'agy login',
  },
  pi: {
    installPosix: 'npm install -g @earendil-works/pi-coding-agent',
    installWin32: 'npm install -g @earendil-works/pi-coding-agent',
    login: 'pi auth login <provider>',
  },
  claude: {
    installPosix: 'curl -fsSL https://claude.ai/install.sh | bash',
    installWin32: 'irm https://claude.ai/install.ps1 | iex',
    login: 'claude auth login',
  },
  codex: {
    installPosix: 'npm install -g @openai/codex',
    installWin32: 'npm install -g @openai/codex',
    login: 'codex login',
  },
  opencode: {
    installPosix: 'curl -fsSL https://opencode.ai/v2/install | bash',
    installWin32: 'npm install -g @opencode/cli',
    login: 'opencode auth login',
  },
  grok: {
    installPosix: 'curl -fsSL https://x.ai/cli/unified/install.sh | bash',
    installWin32: 'irm https://x.ai/cli/unified/install.ps1 | iex',
    login: 'grok login (or export XAI_API_KEY=...)',
  },
}

export function buildHarnessRemediation(
  harness: HarnessKind,
  command: string,
  platform: NodeJS.Platform,
  available: boolean,
  authHint: DoctorAuthHint,
): string | null {
  if (requiresProfileCommand(harness)) {
    if (available) {
      return null
    }
    return `Install "${command}" on PATH or update profiles.<name>.command in .sprawl/config.json`
  }

  const spec = HARNESS_REMEDIATION[harness]
  if (!available) {
    const install = platform === 'win32' ? spec.installWin32 : spec.installPosix
    return `${install} && ${spec.login}`
  }

  if (authHint.status === 'unknown') {
    return spec.login
  }

  return null
}

function statusTag(status: DoctorCheckStatus): string {
  if (status === 'ok') {
    return '[OK]'
  }
  if (status === 'warn') {
    return '[WARN]'
  }
  return '[FAIL]'
}

function formatWorkspaceModeLabel(mode: DoctorWorkspaceReport['workspaceMode']): string {
  switch (mode) {
    case 'worktree':
      return 'Worktree (git repo)'
    case 'sandbox':
      return 'Sandbox (non-repo)'
    case 'shared':
      return 'Shared'
    default:
      return 'Unavailable'
  }
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = []
  const healthyCount = report.harnesses.filter((h) => h.available).length

  lines.push(`sprawl doctor — ${report.ok ? 'READY' : 'BLOCKED'}`)
  lines.push('')

  // Runtime & Environment
  lines.push('Runtime & Environment')
  const runtimeLabel =
    report.runtime.bunVersion !== null
      ? `Bun ${report.runtime.bunVersion} (Node compat ${report.runtime.nodeVersion})`
      : `Node.js ${report.runtime.nodeVersion}`
  lines.push(
    `  ${statusTag(report.runtime.nodeCompatible ? 'ok' : 'warn')} Runtime: ${runtimeLabel} on ${report.runtime.platform}/${report.runtime.arch} (${report.runtime.osRelease})`,
  )
  lines.push(`  ${statusTag(report.runtime.sqlite.status)} SQLite: ${report.runtime.sqlite.detail}`)
  const termInfo = report.runtime.terminal
  const colorDesc = termInfo.noColor
    ? 'NO_COLOR active (monochrome)'
    : `${termInfo.colorMode} color · theme ${termInfo.themeMode} → ${termInfo.resolvedAppearance}`
  lines.push(
    `  [OK] Terminal: ${termInfo.isTty ? 'TTY' : 'non-TTY'} · ${colorDesc}${termInfo.term ? ` · TERM=${termInfo.term}` : ''}`,
  )
  if (report.update !== undefined) {
    const updateStatus: DoctorCheckStatus =
      report.update.status === 'available' || report.update.status === 'staged'
        ? 'warn'
        : report.update.status === 'offline'
          ? 'warn'
          : 'ok'
    lines.push(`  ${statusTag(updateStatus)} Version: ${report.update.detail}`)
    if (report.update.upgradeHint !== null) {
      lines.push(`         hint: ${report.update.upgradeHint}`)
    }
  }
  lines.push('')

  // Harnesses & Profiles
  lines.push(
    `Harnesses & Profiles (${String(healthyCount)}/${String(report.harnesses.length)} ready)`,
  )
  for (const h of report.harnesses) {
    const kindNote = h.kind === 'profile' ? ` [Profile → ${h.harness}]` : ''
    const modelParts: string[] = []
    if (h.model !== null) {
      modelParts.push(`model=${h.model}`)
    }
    if (h.thinking !== null) {
      modelParts.push(`level=${h.thinking}`)
    }
    const extraMeta = modelParts.length > 0 ? ` (${modelParts.join(', ')})` : ''

    if (h.available) {
      const versionText = h.version !== null ? h.version : 'available'
      const pathText = h.resolvedPath !== null ? ` · ${h.resolvedPath}` : ''
      const authText = h.authHint.status === 'not_applicable' ? '' : ` · auth: ${h.authHint.detail}`
      lines.push(
        `  ${statusTag('ok')} ${h.name}${kindNote}${extraMeta} — ${versionText}${pathText}${authText}`,
      )
      if (h.authHint.status === 'unknown' && h.remediation !== null) {
        lines.push(`         hint: ${h.remediation}`)
      }
    } else {
      const reasonText = h.reason ?? `Command "${h.command}" not found on PATH`
      lines.push(`  ${statusTag(h.status)} ${h.name}${kindNote}${extraMeta} — ${reasonText}`)
      if (h.remediation !== null) {
        lines.push(`         fix:  ${h.remediation}`)
      }
    }
  }
  lines.push('')

  // Pool
  lines.push('Active Pool')
  if (report.pool.profiles.length === 0) {
    lines.push('  [FAIL] No Profiles available for default Pool')
  } else {
    const poolStatus: DoctorCheckStatus =
      report.pool.healthyProfiles.length === 0 || report.pool.unknownProfiles.length > 0
        ? 'fail'
        : report.pool.missingProfiles.length > 0
          ? 'warn'
          : 'ok'
    const unknownSuffix =
      report.pool.unknownProfiles.length > 0
        ? ` (unknown: ${report.pool.unknownProfiles.join(', ')})`
        : ''
    lines.push(
      `  ${statusTag(poolStatus)} ${report.pool.source}: ${report.pool.profiles.join(', ')}${unknownSuffix}`,
    )
  }
  lines.push('')

  // Workspace
  lines.push('Workspace Readiness')
  if (report.workspace.git.available) {
    const gitPath = report.workspace.git.resolvedPath
      ? ` (${report.workspace.git.resolvedPath})`
      : ''
    lines.push(`  [OK] Git: ${report.workspace.git.version ?? 'available'}${gitPath}`)
  } else {
    lines.push(
      `  [WARN] Git: ${report.workspace.git.reason ?? 'not found on PATH'} (non-repo Sandbox mode still available)`,
    )
  }

  if (report.workspace.status === 'fail') {
    lines.push(`  [FAIL] Workspace: ${report.workspace.error ?? 'not ready'}`)
  } else {
    const branchInfo =
      report.workspace.currentBranch !== null
        ? ` · branch ${report.workspace.currentBranch}`
        : report.workspace.baseCommit !== null
          ? ` · commit ${report.workspace.baseCommit.slice(0, 12)}`
          : ''
    const dirtyInfo = report.workspace.hasUncommittedChanges
      ? ` · ${String(report.workspace.dirtyFileCount)} uncommitted change(s)`
      : ''
    lines.push(
      `  ${statusTag(report.workspace.status)} Mode: ${formatWorkspaceModeLabel(report.workspace.workspaceMode)} · ${report.workspace.rootPath ?? report.workspace.cwd}${branchInfo}${dirtyInfo}`,
    )
  }

  if (report.workspace.symlinkCheck.applicable || report.workspace.workspaceMode === 'sandbox') {
    lines.push(
      `  ${statusTag(report.workspace.symlinkCheck.supported ? 'ok' : 'warn')} Links: ${report.workspace.symlinkCheck.detail}`,
    )
  }
  for (const warn of report.workspace.warnings) {
    lines.push(`  [WARN] ${warn}`)
  }
  lines.push('')

  // Config files
  lines.push('Configuration')
  for (const cfg of report.configs) {
    const scopeLabel = cfg.scope === 'user' ? 'User config' : 'Project config'
    if (cfg.status === 'valid') {
      const profileSuffix =
        cfg.profileCount !== undefined && cfg.profileCount > 0
          ? ` (${String(cfg.profileCount)} custom Profile${cfg.profileCount === 1 ? '' : 's'})`
          : ''
      lines.push(`  [OK] ${scopeLabel}: ${cfg.path}${profileSuffix}`)
    } else if (cfg.status === 'missing') {
      lines.push(`  [OK] ${scopeLabel}: ${cfg.path} (not set — using defaults)`)
    } else if (cfg.status === 'same_as_user') {
      lines.push(`  [OK] ${scopeLabel}: ${cfg.path} (same as user config)`)
    } else {
      lines.push(`  [FAIL] ${scopeLabel}: ${cfg.path} — ${cfg.error ?? 'invalid configuration'}`)
    }
  }
  lines.push('')

  // Summary
  if (report.blockingIssues.length > 0) {
    lines.push('Blocking Issues')
    for (const issue of report.blockingIssues) {
      lines.push(`  - ${issue}`)
    }
    lines.push('')
  }
  if (report.warnings.length > 0) {
    lines.push('Warnings')
    for (const warning of report.warnings) {
      lines.push(`  - ${warning}`)
    }
    lines.push('')
  }

  lines.push(
    report.ok
      ? `Summary: Ready to run sprawl (${String(healthyCount)} healthy Harness${healthyCount === 1 ? '' : 'es'}, ${formatWorkspaceModeLabel(report.workspace.workspaceMode)}).`
      : `Summary: ${String(report.blockingIssues.length)} blocking issue${report.blockingIssues.length === 1 ? '' : 's'} detected. Resolve the items above and re-run "sprawl doctor".`,
  )

  return `${lines.join('\n')}\n`
}
