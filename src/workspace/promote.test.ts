import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detectWorkspace } from '@/workspace/detect'
import { runGit } from '@/workspace/git'
import { createWorkspaceManager } from '@/workspace/manager'
import {
  promoteNonRepoResult,
  promoteRepoResult,
  promoteResult,
  REPORT_FILENAME,
  WINNER_PATCH_FILENAME,
} from '@/workspace/promote'
import type { SprawlReportInput } from '@/workspace/types'

const tempDirs: string[] = []

const TEST_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'sprawl-test',
  GIT_AUTHOR_EMAIL: 'test@sprawl.local',
  GIT_COMMITTER_NAME: 'sprawl-test',
  GIT_COMMITTER_EMAIL: 'test@sprawl.local',
} as const

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createTempGitRepo(): Promise<{ repoDir: string; baseCommit: string }> {
  const repoDir = await makeTempDir('sprawl-promote-repo-')
  await writeFile(
    join(repoDir, 'math.ts'),
    'export function add(a: number, b: number) {\n  return a + b\n}\n',
    'utf8',
  )
  await writeFile(join(repoDir, '.gitignore'), '.sprawl/\n', 'utf8')

  await runGit(['init', '-b', 'main'], { cwd: repoDir })
  await runGit(['add', '-A'], { cwd: repoDir })
  await runGit(['commit', '-m', 'initial'], { cwd: repoDir, env: TEST_GIT_IDENTITY })
  const head = await runGit(['rev-parse', 'HEAD'], { cwd: repoDir })
  return { repoDir, baseCommit: head.stdout.trim() }
}

function makeReportInput(options: {
  readonly runId: string
  readonly mode: 'repo' | 'non-repo'
  readonly rootPath: string
  readonly baseCommit?: string | null
  readonly winnerAgentId: string
}): SprawlReportInput {
  return {
    runId: options.runId,
    prompt: 'Optimize math library and document benchmarks',
    mode: options.mode,
    rootPath: options.rootPath,
    status: 'completed',
    baseCommit: options.baseCommit ?? null,
    startedAt: '2026-12-30T10:00:00.000Z',
    completedAt: '2026-12-30T10:05:00.000Z',
    totalAgents: 2,
    maxDepthReached: 1,
    totalTokensIn: 10_000,
    totalTokensOut: 4_000,
    totalCostUsd: 0.45,
    winner: {
      agentId: options.winnerAgentId,
      profileName: 'agy-high',
      harness: 'agy',
      hypothesis: 'Fast path + benchmark report',
      summary: 'Implemented optimized path and verified output.',
      verifierMode: options.mode === 'repo' ? 'pass-fail' : null,
      verifierExitCode: options.mode === 'repo' ? 0 : null,
      criticVerdict: options.mode === 'non-repo' ? 'approved' : null,
    },
    findings: [{ senderLabel: options.winnerAgentId, body: 'Key bottleneck removed.' }],
    deadEnds: [{ senderLabel: 'a2', body: 'Approach B regressed latency.' }],
    agents: [
      {
        id: options.winnerAgentId,
        parentId: null,
        depth: 0,
        status: 'completed',
        profileName: 'agy-high',
        harness: 'agy',
        hypothesis: 'Fast path + benchmark report',
      },
    ],
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('mode-aware result promotion — repo mode', () => {
  it('promotes winning commits + dirty edits to branch sprawl/<run-id> without mutating user working tree', async () => {
    const { repoDir, baseCommit } = await createTempGitRepo()
    // User has uncommitted changes on main.
    await writeFile(join(repoDir, 'user-notes.txt'), 'keep intact\n', 'utf8')

    const detection = await detectWorkspace(repoDir)
    expect(detection.mode).toBe('repo')
    if (detection.mode !== 'repo') {
      throw new Error('Expected repo mode')
    }

    const runDir = join(repoDir, '.sprawl', 'runs', 'run-branch-1')
    const manager = createWorkspaceManager({ runId: 'run-branch-1', detection, runDir })
    const winner = await manager.createRootWorkspace('a1')

    // Winner makes 1 commit + 1 dirty untracked file.
    await writeFile(
      join(winner.path, 'math.ts'),
      'export function add(a: number, b: number) {\n  return a + b\n}\nexport function mul(a: number, b: number) {\n  return a * b\n}\n',
      'utf8',
    )
    await runGit(['add', 'math.ts'], { cwd: winner.path })
    await runGit(['commit', '-m', 'add mul'], { cwd: winner.path, env: TEST_GIT_IDENTITY })
    await writeFile(join(winner.path, 'bench.txt'), 'score: 99\n', 'utf8')

    const exportDir = await makeTempDir('sprawl-report-export-')
    const result = await promoteResult({
      runId: 'run-branch-1',
      detection,
      runDir,
      winnerAgentId: 'a1',
      winnerWorkspacePath: winner.path,
      strategy: 'branch',
      outputDir: exportDir,
      reportInput: makeReportInput({
        runId: 'run-branch-1',
        mode: 'repo',
        rootPath: detection.rootPath,
        baseCommit,
        winnerAgentId: 'a1',
      }),
    })

    expect(result.mode).toBe('repo')
    if (result.mode !== 'repo') {
      throw new Error('Expected repo result')
    }
    expect(result.strategy).toBe('branch')
    expect(result.branchName).toBe('sprawl/run-branch-1')
    expect(result.patchApplied).toBe(false)
    expect(result.diffStats.filesChanged).toBe(2)
    expect(result.exportedReportPath).toBe(join(exportDir, REPORT_FILENAME))

    // Verify new branch contains both committed math.ts and dirty bench.txt!
    const branchMath = (await runGit(['show', 'sprawl/run-branch-1:math.ts'], { cwd: repoDir }))
      .stdout
    const branchBench = (await runGit(['show', 'sprawl/run-branch-1:bench.txt'], { cwd: repoDir }))
      .stdout
    expect(branchMath).toContain('export function mul')
    expect(branchBench).toBe('score: 99\n')

    // Verify user's current branch is still main and working tree was NEVER touched!
    const currentBranch = (
      await runGit(['symbolic-ref', '--short', 'HEAD'], { cwd: repoDir })
    ).stdout.trim()
    expect(currentBranch).toBe('main')
    expect(await readFile(join(repoDir, 'math.ts'), 'utf8')).not.toContain('mul')
    expect(await readFile(join(repoDir, 'user-notes.txt'), 'utf8')).toBe('keep intact\n')

    // Verify winner.patch and SPRAWL_REPORT.md were created.
    const patchContent = await readFile(result.patchPath, 'utf8')
    expect(patchContent).toContain('export function mul')
    expect(patchContent).toContain('score: 99')
    const reportContent = await readFile(result.reportPath, 'utf8')
    expect(reportContent).toContain('branch `sprawl/run-branch-1`')
    expect(await readFile(join(exportDir, REPORT_FILENAME), 'utf8')).toBe(reportContent)

    // Refusing to overwrite existing branch or existing exported report file.
    await expect(
      promoteRepoResult({
        runId: 'run-branch-1',
        detection,
        runDir,
        winnerAgentId: 'a1',
        winnerWorkspacePath: winner.path,
        strategy: 'branch',
        reportInput: makeReportInput({
          runId: 'run-branch-1',
          mode: 'repo',
          rootPath: detection.rootPath,
          baseCommit,
          winnerAgentId: 'a1',
        }),
      }),
    ).rejects.toMatchObject({ code: 'BRANCH_EXISTS' })

    await expect(
      promoteRepoResult({
        runId: 'run-branch-1',
        detection,
        runDir,
        winnerAgentId: 'a1',
        winnerWorkspacePath: winner.path,
        strategy: 'branch',
        forceBranch: true,
        outputDir: exportDir,
        reportInput: makeReportInput({
          runId: 'run-branch-1',
          mode: 'repo',
          rootPath: detection.rootPath,
          baseCommit,
          winnerAgentId: 'a1',
        }),
      }),
    ).rejects.toMatchObject({ code: 'FILE_EXISTS' })

    // Invalid branch name rejected cleanly.
    await expect(
      promoteRepoResult({
        runId: 'run-branch-1',
        detection,
        runDir,
        winnerAgentId: 'a1',
        winnerWorkspacePath: winner.path,
        strategy: 'branch',
        branchName: 'bad..branch',
        reportInput: makeReportInput({
          runId: 'run-branch-1',
          mode: 'repo',
          rootPath: detection.rootPath,
          baseCommit,
          winnerAgentId: 'a1',
        }),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ID' })

    await manager.cleanupRunWorkspaces({ removeInternalRefs: true })
  })

  it('promotes via squash patch atomically, rejects conflicting patches cleanly, and supports result-only mode', async () => {
    const { repoDir, baseCommit } = await createTempGitRepo()
    const detection = await detectWorkspace(repoDir)
    if (detection.mode !== 'repo') {
      throw new Error('Expected repo mode')
    }

    const runDir = join(repoDir, '.sprawl', 'runs', 'run-patch-1')
    const manager = createWorkspaceManager({ runId: 'run-patch-1', detection, runDir })
    const winner = await manager.createRootWorkspace('a1')
    const cleanWinner = await manager.createRootWorkspace('a2')

    await writeFile(
      join(winner.path, 'math.ts'),
      'export function add(a: number, b: number) {\n  return a + b\n}\nexport const FAST = true\n',
      'utf8',
    )
    await writeFile(join(winner.path, 'new-helper.ts'), 'export const helper = 1\n', 'utf8')

    // 1. Result-only mode leaves repo untouched.
    const resultOnly = await promoteRepoResult({
      runId: 'run-patch-1',
      detection,
      runDir,
      winnerAgentId: 'a1',
      winnerWorkspacePath: winner.path,
      strategy: 'result-only',
      reportInput: makeReportInput({
        runId: 'run-patch-1',
        mode: 'repo',
        rootPath: detection.rootPath,
        baseCommit,
        winnerAgentId: 'a1',
      }),
    })
    expect(resultOnly.branchName).toBeNull()
    expect(resultOnly.patchApplied).toBe(false)
    expect(resultOnly.patchPath.endsWith(WINNER_PATCH_FILENAME)).toBe(true)
    await expect(lstat(join(repoDir, 'new-helper.ts'))).rejects.toThrow()

    // 2. Patch conflict must fail atomically without modifying user's working tree.
    await writeFile(join(repoDir, 'math.ts'), 'CONFLICTING USER EDIT\n', 'utf8')
    await expect(
      promoteRepoResult({
        runId: 'run-patch-1',
        detection,
        runDir,
        winnerAgentId: 'a1',
        winnerWorkspacePath: winner.path,
        strategy: 'patch',
        reportInput: makeReportInput({
          runId: 'run-patch-1',
          mode: 'repo',
          rootPath: detection.rootPath,
          baseCommit,
          winnerAgentId: 'a1',
        }),
      }),
    ).rejects.toMatchObject({ code: 'PATCH_CONFLICT' })
    expect(await readFile(join(repoDir, 'math.ts'), 'utf8')).toBe('CONFLICTING USER EDIT\n')
    await expect(lstat(join(repoDir, 'new-helper.ts'))).rejects.toThrow()

    // 3. Restore clean working tree and apply squash patch cleanly.
    await runGit(['checkout', '--', 'math.ts'], { cwd: repoDir })
    const patched = await promoteRepoResult({
      runId: 'run-patch-1',
      detection,
      runDir,
      winnerAgentId: 'a1',
      winnerWorkspacePath: winner.path,
      strategy: 'patch',
      reportInput: makeReportInput({
        runId: 'run-patch-1',
        mode: 'repo',
        rootPath: detection.rootPath,
        baseCommit,
        winnerAgentId: 'a1',
      }),
    })
    expect(patched.patchApplied).toBe(true)
    expect(await readFile(join(repoDir, 'math.ts'), 'utf8')).toContain('export const FAST = true')
    expect(await readFile(join(repoDir, 'new-helper.ts'), 'utf8')).toBe('export const helper = 1\n')

    // 4. Zero-diff winner in patch mode succeeds cleanly without invoking git apply.
    const noDiff = await promoteRepoResult({
      runId: 'run-patch-2',
      detection,
      runDir: join(repoDir, '.sprawl', 'runs', 'run-patch-2'),
      winnerAgentId: 'a2',
      winnerWorkspacePath: cleanWinner.path,
      strategy: 'patch',
      reportInput: makeReportInput({
        runId: 'run-patch-2',
        mode: 'repo',
        rootPath: detection.rootPath,
        baseCommit,
        winnerAgentId: 'a2',
      }),
    })
    expect(noDiff.patchApplied).toBe(false)
    expect(noDiff.diffStats.hasChanges).toBe(false)

    await manager.cleanupRunWorkspaces({ removeInternalRefs: true })
  })
})

describe('mode-aware result promotion — non-repo mode', () => {
  it('exports sandbox files, nested directories, shared artifacts, and SPRAWL_REPORT.md without overwriting existing files', async () => {
    const projectDir = await makeTempDir('sprawl-promote-nonrepo-')
    await writeFile(join(projectDir, 'input.txt'), 'original input\n', 'utf8')

    const detection = await detectWorkspace(projectDir)
    expect(detection.mode).toBe('non-repo')
    if (detection.mode !== 'non-repo') {
      throw new Error('Expected non-repo mode')
    }

    const runDir = join(projectDir, '.sprawl', 'runs', 'run-nr-01')
    const manager = createWorkspaceManager({ runId: 'run-nr-01', detection, runDir })
    const winner = await manager.createRootWorkspace('w1')

    // Winner produces a single file, a nested directory, and a shared artifact.
    await writeFile(join(winner.path, 'proposal.md'), '# Proposal\nWinner!\n', 'utf8')
    await mkdir(join(winner.path, 'charts', 'v1'), { recursive: true })
    await writeFile(join(winner.path, 'charts', 'v1', 'latency.csv'), 'p50,p99\n2,7\n', 'utf8')
    await writeFile(join(winner.agentSharedDir, 'evidence.json'), '{"verified":true}\n', 'utf8')

    // Export using default output dir (./sprawl-output-<run-id>/).
    const promoted = await promoteResult({
      runId: 'run-nr-01',
      detection,
      runDir,
      winnerAgentId: 'w1',
      winnerWorkspacePath: winner.path,
      artifacts: ['proposal.md', 'charts', 'shared/w1/evidence.json'],
      reportInput: makeReportInput({
        runId: 'run-nr-01',
        mode: 'non-repo',
        rootPath: detection.rootPath,
        winnerAgentId: 'w1',
      }),
    })

    expect(promoted.mode).toBe('non-repo')
    if (promoted.mode !== 'non-repo') {
      throw new Error('Expected non-repo result')
    }

    const expectedOutDir = join(detection.rootPath, 'sprawl-output-run-nr-01')
    expect(promoted.outputDir).toBe(expectedOutDir)
    expect(promoted.exportedArtifacts.length).toBe(3)
    expect(await readFile(join(expectedOutDir, 'proposal.md'), 'utf8')).toBe(
      '# Proposal\nWinner!\n',
    )
    expect(await readFile(join(expectedOutDir, 'charts', 'v1', 'latency.csv'), 'utf8')).toBe(
      'p50,p99\n2,7\n',
    )
    expect(await readFile(join(expectedOutDir, 'shared', 'w1', 'evidence.json'), 'utf8')).toBe(
      '{"verified":true}\n',
    )
    const reportText = await readFile(join(expectedOutDir, REPORT_FILENAME), 'utf8')
    expect(reportText).toContain('# SPRAWL Report — `run-nr-01`')
    expect(reportText).toContain('### Exported Artifacts')
    expect(await readFile(promoted.resultReportPath, 'utf8')).toBe(reportText)

    // Pre-existing file in custom output directory must NEVER be overwritten (atomic refusal).
    const customOutDir = await makeTempDir('sprawl-promote-collision-')
    await writeFile(join(customOutDir, 'proposal.md'), 'EXISTING USER FILE\n', 'utf8')

    await expect(
      promoteNonRepoResult({
        runId: 'run-nr-01',
        detection,
        runDir,
        winnerAgentId: 'w1',
        winnerWorkspacePath: winner.path,
        artifacts: ['charts', 'proposal.md'],
        outputDir: customOutDir,
        reportInput: makeReportInput({
          runId: 'run-nr-01',
          mode: 'non-repo',
          rootPath: detection.rootPath,
          winnerAgentId: 'w1',
        }),
      }),
    ).rejects.toMatchObject({ code: 'FILE_EXISTS' })

    // Verify atomic refusal: neither existing proposal.md nor charts nor SPRAWL_REPORT.md were written!
    expect(await readFile(join(customOutDir, 'proposal.md'), 'utf8')).toBe('EXISTING USER FILE\n')
    await expect(lstat(join(customOutDir, 'charts'))).rejects.toThrow()
    await expect(lstat(join(customOutDir, REPORT_FILENAME))).rejects.toThrow()
  })

  it('blocks path traversal, escaping symlinks, and missing artifacts during non-repo export', async () => {
    const projectDir = await makeTempDir('sprawl-promote-sec-')
    const outsideFile = join(await makeTempDir('sprawl-outside-'), 'secret.txt')
    await writeFile(outsideFile, 'top-secret\n', 'utf8')

    const detection = await detectWorkspace(projectDir)
    if (detection.mode !== 'non-repo') {
      throw new Error('Expected non-repo mode')
    }
    const runDir = join(projectDir, '.sprawl', 'runs', 'run-sec-01')
    const manager = createWorkspaceManager({ runId: 'run-sec-01', detection, runDir })
    const winner = await manager.createRootWorkspace('w1')
    await symlink(outsideFile, join(winner.path, 'escape-link.txt'))

    const reportInput = makeReportInput({
      runId: 'run-sec-01',
      mode: 'non-repo',
      rootPath: detection.rootPath,
      winnerAgentId: 'w1',
    })

    await expect(
      promoteNonRepoResult({
        runId: 'run-sec-01',
        detection,
        runDir,
        winnerAgentId: 'w1',
        winnerWorkspacePath: winner.path,
        artifacts: ['../outside.txt'],
        reportInput,
      }),
    ).rejects.toMatchObject({ code: 'PATH_TRAVERSAL' })

    await expect(
      promoteNonRepoResult({
        runId: 'run-sec-01',
        detection,
        runDir,
        winnerAgentId: 'w1',
        winnerWorkspacePath: winner.path,
        artifacts: [outsideFile],
        reportInput,
      }),
    ).rejects.toMatchObject({ code: 'PATH_TRAVERSAL' })

    await expect(
      promoteNonRepoResult({
        runId: 'run-sec-01',
        detection,
        runDir,
        winnerAgentId: 'w1',
        winnerWorkspacePath: winner.path,
        artifacts: ['escape-link.txt'],
        reportInput,
      }),
    ).rejects.toMatchObject({ code: 'PATH_TRAVERSAL' })

    await expect(
      promoteNonRepoResult({
        runId: 'run-sec-01',
        detection,
        runDir,
        winnerAgentId: 'w1',
        winnerWorkspacePath: winner.path,
        artifacts: ['does-not-exist.md'],
        reportInput,
      }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })

    await expect(
      promoteNonRepoResult({
        runId: 'run-sec-01',
        detection,
        runDir,
        winnerAgentId: 'w1',
        winnerWorkspacePath: join(runDir, 'sandboxes', 'missing'),
        artifacts: [],
        reportInput,
      }),
    ).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })
  })
})
