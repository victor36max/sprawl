import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertSafeIdentifier,
  buildDefaultPromotionBranch,
  buildInternalSnapshotRef,
  isSafeIdentifier,
  resolveDefaultRunDir,
  resolveRunDirectories,
  WorkspaceError,
  type NonRepoWorkspaceDetection,
  type RepoWorkspaceDetection,
} from '@/workspace/types'

describe('workspace types and helpers', () => {
  it('validates safe identifiers and rejects traversal or invalid git ref segments', () => {
    expect(isSafeIdentifier('run-01_a.2')).toBe(true)
    expect(isSafeIdentifier('.tmp')).toBe(false)
    expect(assertSafeIdentifier('run-01_a.2', 'runId')).toBe('run-01_a.2')
    expect(assertSafeIdentifier('a1.1', 'agentId')).toBe('a1.1')

    const invalidValues = [
      '',
      '.hidden',
      '-leading-dash',
      'a..b',
      'a/b',
      'a\\b',
      'trailing.',
      'branch.lock',
      'space here',
      '../escape',
    ]

    for (const invalid of invalidValues) {
      expect(() => assertSafeIdentifier(invalid, 'agentId')).toThrowError(WorkspaceError)
      try {
        assertSafeIdentifier(invalid, 'agentId')
      } catch (error) {
        expect(error).toBeInstanceOf(WorkspaceError)
        if (error instanceof WorkspaceError) {
          expect(error.code).toBe('INVALID_ID')
        }
      }
    }
  })

  it('builds internal snapshot refs and default promotion branches', () => {
    expect(buildInternalSnapshotRef('run-42', 'a1.2')).toBe('refs/sprawl/run-42/a1.2')
    expect(buildDefaultPromotionBranch('run-42')).toBe('sprawl/run-42')
  })

  it('resolves run directories layout and default run dir for repo and non-repo modes', () => {
    const dirs = resolveRunDirectories('/tmp/example/.sprawl/runs/run-1')
    expect(dirs).toEqual({
      runDir: resolve('/tmp/example/.sprawl/runs/run-1'),
      worktreesDir: join(resolve('/tmp/example/.sprawl/runs/run-1'), 'worktrees'),
      sandboxesDir: join(resolve('/tmp/example/.sprawl/runs/run-1'), 'sandboxes'),
      sharedDir: join(resolve('/tmp/example/.sprawl/runs/run-1'), 'shared'),
      logsDir: join(resolve('/tmp/example/.sprawl/runs/run-1'), 'logs'),
      resultDir: join(resolve('/tmp/example/.sprawl/runs/run-1'), 'result'),
    })

    const repoDetection: RepoWorkspaceDetection = {
      mode: 'repo',
      workspaceMode: 'worktree',
      targetPath: '/tmp/repo',
      rootPath: '/tmp/repo',
      baseCommit: 'abc123',
      currentBranch: 'main',
      hasUncommittedChanges: false,
      dirtyFiles: [],
      warnings: [],
    }
    expect(resolveDefaultRunDir(repoDetection, 'run-1')).toBe(
      join('/tmp/repo', '.sprawl', 'runs', 'run-1'),
    )

    const nonRepoDetection: NonRepoWorkspaceDetection = {
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      targetPath: '/tmp/research',
      rootPath: '/tmp/research',
      baseCommit: null,
      currentBranch: null,
      hasUncommittedChanges: false,
      dirtyFiles: [],
      warnings: [],
    }
    expect(resolveDefaultRunDir(nonRepoDetection, 'run-2')).toBe(
      join('/tmp/research', '.sprawl', 'runs', 'run-2'),
    )
    expect(
      resolveDefaultRunDir(nonRepoDetection, 'run-2', {
        preferHomeForNonRepo: true,
        homeDir: '/tmp/fake-home',
      }),
    ).toBe(join('/tmp/fake-home', '.sprawl', 'runs', 'run-2'))
  })
})
