import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertSafePathSegment,
  createRunDirectory,
  findGitRoot,
  findProjectSprawlRoot,
  listRunDirectories,
  locateRunDirectory,
  resolveRunDirectory,
  resolveRunsBaseDir,
} from '@/store/run-dir'
import { StoreValidationError } from '@/store/types'

const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sprawl-rundir-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('per-run directory layout manager', () => {
  it('resolves project .sprawl/runs/<run-id> inside git repos and git worktrees', () => {
    const root = makeTempRoot()
    const homeDir = join(root, 'home')
    const repoRoot = join(root, 'repo')
    const nested = join(repoRoot, 'src', 'deep')
    mkdirSync(join(repoRoot, '.git'), { recursive: true })
    mkdirSync(nested, { recursive: true })

    expect(findGitRoot(nested)).toBe(repoRoot)

    const resolved = resolveRunsBaseDir({ cwd: nested, homeDir })
    expect(resolved).toEqual({
      baseDir: join(repoRoot, '.sprawl', 'runs'),
      location: 'project',
      projectRoot: repoRoot,
    })

    // Git worktrees have a .git file rather than directory
    const worktreeRoot = join(root, 'worktree')
    const wtNested = join(worktreeRoot, 'packages', 'app')
    mkdirSync(wtNested, { recursive: true })
    writeFileSync(join(worktreeRoot, '.git'), 'gitdir: /some/path/.git/worktrees/wt\n')

    expect(findGitRoot(wtNested)).toBe(worktreeRoot)
    const wtResolved = resolveRunsBaseDir({ cwd: wtNested, homeDir })
    expect(wtResolved.baseDir).toBe(join(worktreeRoot, '.sprawl', 'runs'))
  })

  it('resolves project .sprawl/runs when a non-home .sprawl marker exists and ~/.sprawl/runs outside projects', () => {
    const root = makeTempRoot()
    const homeDir = join(root, 'home')
    mkdirSync(join(homeDir, '.sprawl'), { recursive: true })

    // Outside any project (including inside homeDir itself) -> ~/.sprawl/runs
    const outsideDir = join(homeDir, 'scratch')
    mkdirSync(outsideDir, { recursive: true })
    expect(findProjectSprawlRoot(outsideDir, homeDir)).toBeNull()

    const homeResolved = resolveRunsBaseDir({ cwd: outsideDir, homeDir })
    expect(homeResolved).toEqual({
      baseDir: join(homeDir, '.sprawl', 'runs'),
      location: 'home',
      projectRoot: null,
    })

    // Inside a non-git project with its own .sprawl/ directory -> <project>/.sprawl/runs
    const projectDir = join(homeDir, 'research-project')
    const subDir = join(projectDir, 'notes')
    mkdirSync(join(projectDir, '.sprawl'), { recursive: true })
    mkdirSync(subDir, { recursive: true })

    expect(findProjectSprawlRoot(subDir, homeDir)).toBe(projectDir)
    const projectResolved = resolveRunsBaseDir({ cwd: subDir, homeDir })
    expect(projectResolved).toEqual({
      baseDir: join(projectDir, '.sprawl', 'runs'),
      location: 'project',
      projectRoot: projectDir,
    })
  })

  it('creates all required run subdirectories and computes agent/result paths safely', () => {
    const root = makeTempRoot()
    const baseDir = join(root, 'custom-runs')
    const runDir = createRunDirectory('run-2026-01', { baseDir })

    expect(runDir.location).toBe('custom')
    expect(runDir.exists()).toBe(true)
    expect(runDir.hasStateDb()).toBe(false)
    expect(existsSync(runDir.worktreesDir)).toBe(true)
    expect(existsSync(runDir.sandboxesDir)).toBe(true)
    expect(existsSync(runDir.sharedDir)).toBe(true)
    expect(existsSync(runDir.logsDir)).toBe(true)
    expect(existsSync(runDir.resultDir)).toBe(true)

    expect(runDir.stateDbPath).toBe(join(baseDir, 'run-2026-01', 'state.db'))
    expect(runDir.worktreePath('agent-1')).toBe(
      join(baseDir, 'run-2026-01', 'worktrees', 'agent-1'),
    )
    expect(runDir.sandboxPath('agent-1')).toBe(join(baseDir, 'run-2026-01', 'sandboxes', 'agent-1'))
    expect(runDir.sharedAgentDir('agent-1')).toBe(join(baseDir, 'run-2026-01', 'shared', 'agent-1'))
    expect(runDir.agentLogPath('agent-1')).toBe(
      join(baseDir, 'run-2026-01', 'logs', 'agent-1.jsonl'),
    )
    expect(runDir.resultFilePath('SPRAWL_REPORT.md')).toBe(
      join(baseDir, 'run-2026-01', 'result', 'SPRAWL_REPORT.md'),
    )

    // Idempotent second ensure
    expect(runDir.ensure().runDir).toBe(runDir.runDir)
  })

  it('rejects path traversal in runId, agentId, and filenames', () => {
    const root = makeTempRoot()
    const runDir = resolveRunDirectory('safe-run', { baseDir: root })

    for (const bad of ['', '..', '../escape', 'a/b', 'a\\b', '.hidden', 'a..b']) {
      expect(() => assertSafePathSegment(bad, 'runId')).toThrow(StoreValidationError)
      expect(() => resolveRunDirectory(bad, { baseDir: root })).toThrow(StoreValidationError)
      expect(() => runDir.worktreePath(bad)).toThrow(StoreValidationError)
      expect(() => runDir.resultFilePath(bad)).toThrow(StoreValidationError)
    }
  })

  it('locates runs across project and home scopes and lists runs deterministically', () => {
    const root = makeTempRoot()
    const homeDir = join(root, 'home')
    const repoRoot = join(root, 'repo')
    mkdirSync(join(repoRoot, '.git'), { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    expect(listRunDirectories({ cwd: repoRoot, homeDir })).toEqual([])
    expect(locateRunDirectory('missing-run', { cwd: repoRoot, homeDir })).toBeNull()

    const projRun = createRunDirectory('run-b', { cwd: repoRoot, homeDir, scope: 'project' })
    createRunDirectory('run-a', { cwd: repoRoot, homeDir, scope: 'project' })
    const homeRun = createRunDirectory('run-home', { cwd: repoRoot, homeDir, scope: 'home' })

    expect(locateRunDirectory('run-b', { cwd: repoRoot, homeDir })?.runDir).toBe(projRun.runDir)
    expect(locateRunDirectory('run-home', { cwd: repoRoot, homeDir })?.runDir).toBe(homeRun.runDir)

    const listed = listRunDirectories({ cwd: repoRoot, homeDir })
    expect(listed.map((d) => d.runId)).toEqual(['run-a', 'run-b'])
  })
})
