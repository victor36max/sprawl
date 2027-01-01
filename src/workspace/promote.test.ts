import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detectWorkspace } from '@/workspace/detect'
import { runGit } from '@/workspace/git'
import { createWorkspaceManager, SHARED_SYMLINK_NAME } from '@/workspace/manager'
import {
  promoteNonRepoResult,
  promoteRepoResult,
  promoteResult,
  promoteSharedResult,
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

    // 3b. Repeated patch promotion with overwriteExisting cleanly replaces the prior applied patch.
    await writeFile(
      join(winner.path, 'math.ts'),
      'export function add(a: number, b: number) {\n  return a + b\n}\nexport const FAST = true\nexport const V2 = 2\n',
      'utf8',
    )
    const patchedV2 = await promoteRepoResult({
      runId: 'run-patch-1',
      detection,
      runDir,
      winnerAgentId: 'a1',
      winnerWorkspacePath: winner.path,
      strategy: 'patch',
      overwriteExisting: true,
      reportInput: makeReportInput({
        runId: 'run-patch-1',
        mode: 'repo',
        rootPath: detection.rootPath,
        baseCommit,
        winnerAgentId: 'a1',
      }),
    })
    expect(patchedV2.patchApplied).toBe(true)
    expect(await readFile(join(repoDir, 'math.ts'), 'utf8')).toContain('export const V2 = 2')

    // 3c. Re-promoting the exact same diff with overwriteExisting is idempotent.
    const patchedV2Again = await promoteRepoResult({
      runId: 'run-patch-1',
      detection,
      runDir,
      winnerAgentId: 'a1',
      winnerWorkspacePath: winner.path,
      strategy: 'patch',
      overwriteExisting: true,
      reportInput: makeReportInput({
        runId: 'run-patch-1',
        mode: 'repo',
        rootPath: detection.rootPath,
        baseCommit,
        winnerAgentId: 'a1',
      }),
    })
    expect(patchedV2Again.patchApplied).toBe(true)
    expect(await readFile(join(repoDir, 'math.ts'), 'utf8')).toContain('export const V2 = 2')

    // 3d. Conflicting user edit between repeated patch checkpoints fails atomically and preserves prior patch & tree.
    const prevPatchBeforeConflict = await readFile(patchedV2.patchPath, 'utf8')
    await writeFile(join(repoDir, 'math.ts'), 'MANUAL USER CONFLICT\n', 'utf8')
    await writeFile(
      join(winner.path, 'math.ts'),
      'export function add(a: number, b: number) {\n  return a + b\n}\nexport const V3 = 3\n',
      'utf8',
    )
    await expect(
      promoteRepoResult({
        runId: 'run-patch-1',
        detection,
        runDir,
        winnerAgentId: 'a1',
        winnerWorkspacePath: winner.path,
        strategy: 'patch',
        overwriteExisting: true,
        reportInput: makeReportInput({
          runId: 'run-patch-1',
          mode: 'repo',
          rootPath: detection.rootPath,
          baseCommit,
          winnerAgentId: 'a1',
        }),
      }),
    ).rejects.toMatchObject({ code: 'PATCH_CONFLICT' })
    expect(await readFile(join(repoDir, 'math.ts'), 'utf8')).toBe('MANUAL USER CONFLICT\n')
    expect(await readFile(patchedV2.patchPath, 'utf8')).toBe(prevPatchBeforeConflict)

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

    // 5. Export report fails pre-flight if outputDir itself is an existing regular file.
    const blockingFile = join(await makeTempDir('sprawl-repo-out-file-'), 'not-a-dir')
    await writeFile(blockingFile, 'existing file\n', 'utf8')
    await expect(
      promoteRepoResult({
        runId: 'run-patch-2',
        detection,
        runDir: join(repoDir, '.sprawl', 'runs', 'run-patch-2'),
        winnerAgentId: 'a2',
        winnerWorkspacePath: cleanWinner.path,
        strategy: 'result-only',
        outputDir: blockingFile,
        reportInput: makeReportInput({
          runId: 'run-patch-2',
          mode: 'repo',
          rootPath: detection.rootPath,
          baseCommit,
          winnerAgentId: 'a2',
        }),
      }),
    ).rejects.toMatchObject({ code: 'FILE_EXISTS' })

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

  it('resolves .sprawl-shared symlinks, symlinked absolute paths, double-dot filenames, and empty directories', async () => {
    const projectDir = await makeTempDir('sprawl-promote-edge-')
    const detection = await detectWorkspace(projectDir)
    if (detection.mode !== 'non-repo') {
      throw new Error('Expected non-repo mode')
    }

    const runDir = join(projectDir, '.sprawl', 'runs', 'run-nr-edge')
    const manager = createWorkspaceManager({ runId: 'run-nr-edge', detection, runDir })
    const winner = await manager.createRootWorkspace('w1')

    await writeFile(join(winner.path, '..notes.md'), 'leading double-dot filename\n', 'utf8')
    await writeFile(join(winner.path, 'abs-file.txt'), 'absolute via symlinked root\n', 'utf8')
    await mkdir(join(winner.path, 'empty-dir'), { recursive: true })
    await mkdir(join(winner.path, 'nested-empty', 'leaf-empty'), { recursive: true })
    await writeFile(join(winner.agentSharedDir, 'via-symlink.json'), '{"via":"symlink"}\n', 'utf8')
    await writeFile(join(winner.agentSharedDir, 'via-abs.json'), '{"via":"abs"}\n', 'utf8')

    // Create an external symlink alias pointing to runDir (simulating macOS /var -> /private/var).
    const aliasParent = await makeTempDir('sprawl-alias-root-')
    const aliasedRunDir = join(aliasParent, 'run-alias')
    await symlink(runDir, aliasedRunDir, 'dir')

    const aliasedWorkspaceFile = join(aliasedRunDir, 'sandboxes', 'w1', 'abs-file.txt')
    const aliasedSharedFile = join(aliasedRunDir, 'shared', 'w1', 'via-abs.json')
    const aliasedMissingFile = join(aliasedRunDir, 'sandboxes', 'w1', 'does-not-exist.txt')

    const reportInput = makeReportInput({
      runId: 'run-nr-edge',
      mode: 'non-repo',
      rootPath: detection.rootPath,
      winnerAgentId: 'w1',
    })

    // Missing file under a symlinked workspace root must raise ARTIFACT_NOT_FOUND, not PATH_TRAVERSAL.
    await expect(
      promoteNonRepoResult({
        runId: 'run-nr-edge',
        detection,
        runDir,
        winnerAgentId: 'w1',
        winnerWorkspacePath: winner.path,
        artifacts: [aliasedMissingFile],
        reportInput,
      }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })

    const outDir = await makeTempDir('sprawl-promote-edge-out-')
    const promoted = await promoteNonRepoResult({
      runId: 'run-nr-edge',
      detection,
      runDir,
      winnerAgentId: 'w1',
      winnerWorkspacePath: winner.path,
      artifacts: [
        '..notes.md',
        `${SHARED_SYMLINK_NAME}/w1/via-symlink.json`,
        aliasedWorkspaceFile,
        aliasedSharedFile,
        'empty-dir',
        'nested-empty',
      ],
      outputDir: outDir,
      reportInput,
    })

    expect(promoted.exportedArtifacts.length).toBe(6)
    expect(await readFile(join(outDir, '..notes.md'), 'utf8')).toBe('leading double-dot filename\n')
    expect(await readFile(join(outDir, 'shared', 'w1', 'via-symlink.json'), 'utf8')).toBe(
      '{"via":"symlink"}\n',
    )
    expect(await readFile(join(outDir, 'abs-file.txt'), 'utf8')).toBe(
      'absolute via symlinked root\n',
    )
    expect(await readFile(join(outDir, 'shared', 'w1', 'via-abs.json'), 'utf8')).toBe(
      '{"via":"abs"}\n',
    )
    expect((await lstat(join(outDir, 'empty-dir'))).isDirectory()).toBe(true)
    expect((await lstat(join(outDir, 'nested-empty', 'leaf-empty'))).isDirectory()).toBe(true)
    expect((await lstat(join(runDir, 'result', 'artifacts', 'empty-dir'))).isDirectory()).toBe(true)
  })

  it('atomically rejects file-vs-directory ancestor collisions and root-directory artifact declarations', async () => {
    const projectDir = await makeTempDir('sprawl-promote-atomic-')
    const detection = await detectWorkspace(projectDir)
    if (detection.mode !== 'non-repo') {
      throw new Error('Expected non-repo mode')
    }

    const runDir = join(projectDir, '.sprawl', 'runs', 'run-nr-atomic')
    const manager = createWorkspaceManager({ runId: 'run-nr-atomic', detection, runDir })
    const winner = await manager.createRootWorkspace('w1')

    await writeFile(join(winner.path, 'first.md'), 'should not be written on collision\n', 'utf8')
    await mkdir(join(winner.path, 'charts', 'v1'), { recursive: true })
    await writeFile(join(winner.path, 'charts', 'v1', 'latency.csv'), 'p50\n1\n', 'utf8')
    await mkdir(join(winner.path, 'empty-dir'), { recursive: true })

    const reportInput = makeReportInput({
      runId: 'run-nr-atomic',
      mode: 'non-repo',
      rootPath: detection.rootPath,
      winnerAgentId: 'w1',
    })

    // 1. Existing regular file at ancestor path `outputDir/charts` blocks `charts/v1/latency.csv`.
    const ancestorConflictOut = await makeTempDir('sprawl-ancestor-conflict-')
    await writeFile(join(ancestorConflictOut, 'charts'), 'existing regular file\n', 'utf8')

    await expect(
      promoteNonRepoResult({
        runId: 'run-nr-atomic',
        detection,
        runDir,
        winnerAgentId: 'w1',
        winnerWorkspacePath: winner.path,
        artifacts: ['first.md', 'charts'],
        outputDir: ancestorConflictOut,
        reportInput,
      }),
    ).rejects.toMatchObject({ code: 'FILE_EXISTS' })

    // Verify zero partial writes occurred before pre-flight rejection.
    expect(await readFile(join(ancestorConflictOut, 'charts'), 'utf8')).toBe(
      'existing regular file\n',
    )
    await expect(lstat(join(ancestorConflictOut, 'first.md'))).rejects.toThrow()
    await expect(lstat(join(ancestorConflictOut, REPORT_FILENAME))).rejects.toThrow()

    // 2. Existing regular file at empty directory artifact destination blocks atomically.
    const emptyDirConflictOut = await makeTempDir('sprawl-emptydir-conflict-')
    await writeFile(join(emptyDirConflictOut, 'empty-dir'), 'file not dir\n', 'utf8')

    await expect(
      promoteNonRepoResult({
        runId: 'run-nr-atomic',
        detection,
        runDir,
        winnerAgentId: 'w1',
        winnerWorkspacePath: winner.path,
        artifacts: ['first.md', 'empty-dir'],
        outputDir: emptyDirConflictOut,
        reportInput,
      }),
    ).rejects.toMatchObject({ code: 'FILE_EXISTS' })
    await expect(lstat(join(emptyDirConflictOut, 'first.md'))).rejects.toThrow()

    // 3. Existing regular file at outputDir itself blocks atomically.
    const fileAsOutDir = join(await makeTempDir('sprawl-out-is-file-'), 'out-file')
    await writeFile(fileAsOutDir, 'cannot export into file\n', 'utf8')
    await expect(
      promoteNonRepoResult({
        runId: 'run-nr-atomic',
        detection,
        runDir,
        winnerAgentId: 'w1',
        winnerWorkspacePath: winner.path,
        artifacts: ['first.md'],
        outputDir: fileAsOutDir,
        reportInput,
      }),
    ).rejects.toMatchObject({ code: 'FILE_EXISTS' })

    // 4. Declaring workspace root ('.') or shared root ('.sprawl-shared') rejects with INVALID_ARTIFACT_PATH.
    await expect(
      promoteNonRepoResult({
        runId: 'run-nr-atomic',
        detection,
        runDir,
        winnerAgentId: 'w1',
        winnerWorkspacePath: winner.path,
        artifacts: ['.'],
        reportInput,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARTIFACT_PATH' })

    await expect(
      promoteNonRepoResult({
        runId: 'run-nr-atomic',
        detection,
        runDir,
        winnerAgentId: 'w1',
        winnerWorkspacePath: winner.path,
        artifacts: [SHARED_SYMLINK_NAME],
        reportInput,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARTIFACT_PATH' })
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

  it('allows symlinked outputDir and symlinked parent ancestors while still rejecting broken symlinks and internal output symlinks', async () => {
    const projectDir = await makeTempDir('sprawl-promote-symlink-out-')
    const detection = await detectWorkspace(projectDir)
    if (detection.mode !== 'non-repo') {
      throw new Error('Expected non-repo mode')
    }
    const runDir = join(projectDir, '.sprawl', 'runs', 'run-sym-01')
    const manager = createWorkspaceManager({ runId: 'run-sym-01', detection, runDir })
    const winner = await manager.createRootWorkspace('w1')

    await writeFile(join(winner.path, 'result.md'), '# Exported via symlink\n', 'utf8')
    await mkdir(join(winner.path, 'nested'), { recursive: true })
    await writeFile(join(winner.path, 'nested', 'data.csv'), 'k,v\n1,2\n', 'utf8')

    const reportInput = makeReportInput({
      runId: 'run-sym-01',
      mode: 'non-repo',
      rootPath: detection.rootPath,
      winnerAgentId: 'w1',
    })

    const linkHost = await makeTempDir('sprawl-symlink-host-')
    const realTargetA = await makeTempDir('sprawl-symlink-target-a-')
    const realTargetB = await makeTempDir('sprawl-symlink-target-b-')

    // 1. Direct symlinked outputDir (e.g. --output /path/to/symlink-dir).
    const symlinkedOutDir = join(linkHost, 'out-link')
    await symlink(realTargetA, symlinkedOutDir, 'dir')

    const resA = await promoteNonRepoResult({
      runId: 'run-sym-01',
      detection,
      runDir,
      winnerAgentId: 'w1',
      winnerWorkspacePath: winner.path,
      artifacts: ['result.md', 'nested'],
      outputDir: symlinkedOutDir,
      reportInput,
    })
    expect(resA.outputDir).toBe(symlinkedOutDir)
    expect(await readFile(join(realTargetA, 'result.md'), 'utf8')).toBe('# Exported via symlink\n')
    expect(await readFile(join(realTargetA, 'nested', 'data.csv'), 'utf8')).toBe('k,v\n1,2\n')
    expect(await readFile(join(realTargetA, REPORT_FILENAME), 'utf8')).toContain('run-sym-01')

    // Re-exporting into the same symlinked outputDir still refuses to overwrite existing files.
    await expect(
      promoteNonRepoResult({
        runId: 'run-sym-01',
        detection,
        runDir,
        winnerAgentId: 'w1',
        winnerWorkspacePath: winner.path,
        artifacts: ['result.md'],
        outputDir: symlinkedOutDir,
        reportInput,
      }),
    ).rejects.toMatchObject({ code: 'FILE_EXISTS' })

    // 2. New nested outputDir beneath a symlinked parent ancestor (mirrors macOS /tmp/my-run).
    const symlinkedParent = join(linkHost, 'tmp-like-link')
    await symlink(realTargetB, symlinkedParent, 'dir')
    const nestedUnderSymlink = join(symlinkedParent, 'sub', 'my-run')

    const resB = await promoteNonRepoResult({
      runId: 'run-sym-01',
      detection,
      runDir,
      winnerAgentId: 'w1',
      winnerWorkspacePath: winner.path,
      artifacts: ['result.md'],
      outputDir: nestedUnderSymlink,
      reportInput,
    })
    expect(resB.outputDir).toBe(nestedUnderSymlink)
    expect(await readFile(join(realTargetB, 'sub', 'my-run', 'result.md'), 'utf8')).toBe(
      '# Exported via symlink\n',
    )

    // 3. Broken/dangling symlink or symlink to a regular file must still be rejected as FILE_EXISTS.
    const danglingLink = join(linkHost, 'dangling-link')
    await symlink(join(linkHost, 'nonexistent-target'), danglingLink, 'dir')
    await expect(
      promoteNonRepoResult({
        runId: 'run-sym-01',
        detection,
        runDir,
        winnerAgentId: 'w1',
        winnerWorkspacePath: winner.path,
        artifacts: ['result.md'],
        outputDir: join(danglingLink, 'out'),
        reportInput,
      }),
    ).rejects.toMatchObject({ code: 'FILE_EXISTS' })

    const plainFile = join(linkHost, 'plain.txt')
    await writeFile(plainFile, 'not a dir\n', 'utf8')
    const linkToFile = join(linkHost, 'link-to-file')
    await symlink(plainFile, linkToFile)
    await expect(
      promoteNonRepoResult({
        runId: 'run-sym-01',
        detection,
        runDir,
        winnerAgentId: 'w1',
        winnerWorkspacePath: winner.path,
        artifacts: ['result.md'],
        outputDir: linkToFile,
        reportInput,
      }),
    ).rejects.toMatchObject({ code: 'FILE_EXISTS' })

    // 4. Symlink-to-directory planted INSIDE outputDir is strictly rejected by lstat() (atomic refusal).
    const outWithInternalSymlink = await makeTempDir('sprawl-internal-symlink-out-')
    const outsideDir = await makeTempDir('sprawl-outside-target-')
    await symlink(outsideDir, join(outWithInternalSymlink, 'nested'), 'dir')

    await expect(
      promoteNonRepoResult({
        runId: 'run-sym-01',
        detection,
        runDir,
        winnerAgentId: 'w1',
        winnerWorkspacePath: winner.path,
        artifacts: ['result.md', 'nested'],
        outputDir: outWithInternalSymlink,
        reportInput,
      }),
    ).rejects.toMatchObject({ code: 'FILE_EXISTS' })
    await expect(lstat(join(outWithInternalSymlink, 'result.md'))).rejects.toThrow()
    await expect(lstat(join(outsideDir, 'data.csv'))).rejects.toThrow()

    // 5. Repo promotion also supports symlinked outputDir and symlinked parent ancestors for report export.
    const { repoDir, baseCommit } = await createTempGitRepo()
    const repoDetection = await detectWorkspace(repoDir)
    if (repoDetection.mode !== 'repo') {
      throw new Error('Expected repo mode')
    }
    const repoRunDir = join(repoDir, '.sprawl', 'runs', 'run-sym-repo')
    const repoManager = createWorkspaceManager({
      runId: 'run-sym-repo',
      detection: repoDetection,
      runDir: repoRunDir,
    })
    const repoWinner = await repoManager.createRootWorkspace('a1')
    const repoReportExportDir = join(symlinkedParent, 'repo-report', 'out')

    const repoPromoted = await promoteRepoResult({
      runId: 'run-sym-repo',
      detection: repoDetection,
      runDir: repoRunDir,
      winnerAgentId: 'a1',
      winnerWorkspacePath: repoWinner.path,
      strategy: 'result-only',
      outputDir: repoReportExportDir,
      reportInput: makeReportInput({
        runId: 'run-sym-repo',
        mode: 'repo',
        rootPath: repoDetection.rootPath,
        baseCommit,
        winnerAgentId: 'a1',
      }),
    })
    expect(repoPromoted.exportedReportPath).toBe(join(repoReportExportDir, REPORT_FILENAME))
    expect(
      await readFile(join(realTargetB, 'repo-report', 'out', REPORT_FILENAME), 'utf8'),
    ).toContain('run-sym-repo')

    // 6. AbortSignal cancels both repo and non-repo promotion cleanly without side effects.
    const aborted = new AbortController()
    aborted.abort(new Error('Ctrl-C during promotion'))

    await expect(
      promoteRepoResult({
        runId: 'run-sym-repo',
        detection: repoDetection,
        runDir: repoRunDir,
        winnerAgentId: 'a1',
        winnerWorkspacePath: repoWinner.path,
        strategy: 'branch',
        branchName: 'sprawl/should-not-exist',
        signal: aborted.signal,
        reportInput: makeReportInput({
          runId: 'run-sym-repo',
          mode: 'repo',
          rootPath: repoDetection.rootPath,
          baseCommit,
          winnerAgentId: 'a1',
        }),
      }),
    ).rejects.toMatchObject({ code: 'ABORTED' })

    const branchCheck = await runGit(
      ['show-ref', '--verify', 'refs/heads/sprawl/should-not-exist'],
      {
        cwd: repoDir,
        allowFailure: true,
      },
    )
    expect(branchCheck.exitCode).not.toBe(0)

    const abortedNonRepoOut = join(linkHost, 'aborted-nonrepo-out')
    await expect(
      promoteNonRepoResult({
        runId: 'run-sym-01',
        detection,
        runDir,
        winnerAgentId: 'w1',
        winnerWorkspacePath: winner.path,
        artifacts: ['result.md'],
        outputDir: abortedNonRepoOut,
        signal: aborted.signal,
        reportInput,
      }),
    ).rejects.toMatchObject({ code: 'ABORTED' })
    await expect(lstat(abortedNonRepoOut)).rejects.toThrow()

    await repoManager.cleanupRunWorkspaces({ removeInternalRefs: true })
  })

  it('promotes shared-mode runs cleanly without git worktree/branch/patch operations, leaving in-place edits intact', async () => {
    const { repoDir, baseCommit } = await createTempGitRepo()
    const detection = await detectWorkspace(repoDir, { workspaceMode: 'shared' })
    const runDir = join(repoDir, '.sprawl', 'runs', 'run-shared-promo')
    const manager = createWorkspaceManager({
      runId: 'run-shared-promo',
      detection,
      runDir,
    })

    const winner = await manager.createRootWorkspace('a1')
    // Agent modifies repo file in-place AND writes an investigation artifact into $SPRAWL_AGENT_SHARED_DIR
    await writeFile(
      join(repoDir, 'math.ts'),
      'export function add(a: number, b: number) {\n  return a + b + 0 // optimized in-place\n}\n',
      'utf8',
    )
    const sharedNotePath = join(winner.agentSharedDir, 'analysis.md')
    await writeFile(sharedNotePath, '# Shared Analysis\nRoot cause identified.\n', 'utf8')
    await writeFile(join(repoDir, 'summary.txt'), 'In-place summary\n', 'utf8')

    const reportInput: SprawlReportInput = {
      ...makeReportInput({
        runId: 'run-shared-promo',
        mode: 'repo',
        rootPath: detection.rootPath,
        baseCommit,
        winnerAgentId: 'a1',
      }),
      workspaceMode: 'shared',
    }

    // 1. Without --output: writes SPRAWL_REPORT.md + artifacts into <run-dir>/result/ only
    const defaultPromoted = await promoteResult({
      runId: 'run-shared-promo',
      detection,
      runDir,
      winnerAgentId: 'a1',
      winnerWorkspacePath: winner.path,
      artifacts: [sharedNotePath, 'summary.txt'],
      reportInput,
    })

    expect(defaultPromoted.mode).toBe('shared')
    if (defaultPromoted.mode !== 'shared') {
      throw new Error('Expected shared promotion result')
    }
    expect(defaultPromoted.outputDir).toBe(manager.directories.resultDir)
    expect(defaultPromoted.reportPath).toBe(join(manager.directories.resultDir, REPORT_FILENAME))
    expect(defaultPromoted.exportedArtifacts).toHaveLength(2)

    const reportContent = await readFile(defaultPromoted.reportPath, 'utf8')
    expect(reportContent).toContain('| Workspace Mode | `shared` |')
    expect(reportContent).toContain('in-place workspace')
    // Artifact from $SPRAWL_AGENT_SHARED_DIR is normalized under shared/a1/analysis.md (not .sprawl/runs/...)
    expect(
      await readFile(
        join(manager.directories.resultDir, 'artifacts', 'shared', 'a1', 'analysis.md'),
        'utf8',
      ),
    ).toContain('Root cause identified')
    expect(
      await readFile(join(manager.directories.resultDir, 'artifacts', 'summary.txt'), 'utf8'),
    ).toBe('In-place summary\n')

    // Zero sprawl/* git branches and zero winner.patch created
    const branchCheck = await runGit(['for-each-ref', 'refs/heads/sprawl/'], { cwd: repoDir })
    expect(branchCheck.stdout.trim()).toBe('')
    await expect(
      lstat(join(manager.directories.resultDir, WINNER_PATCH_FILENAME)),
    ).rejects.toThrow()
    // No sprawl-output-* directory created inside repo root
    await expect(lstat(join(repoDir, 'sprawl-output-run-shared-promo'))).rejects.toThrow()

    // In-place repo edits remain 100% intact
    expect(await readFile(join(repoDir, 'math.ts'), 'utf8')).toContain('optimized in-place')

    // 2. With explicit --output: exports SPRAWL_REPORT.md + artifacts and rejects collisions atomically
    const exportDir = await makeTempDir('sprawl-shared-export-')
    const explicitOut = join(exportDir, 'bundle')
    const exported = await promoteSharedResult({
      runId: 'run-shared-promo',
      detection,
      runDir,
      winnerAgentId: 'a1',
      winnerWorkspacePath: winner.path,
      artifacts: [sharedNotePath, 'summary.txt'],
      outputDir: explicitOut,
      reportInput,
    })

    expect(exported.outputDir).toBe(explicitOut)
    expect(exported.reportPath).toBe(join(explicitOut, REPORT_FILENAME))
    expect(await readFile(exported.reportPath, 'utf8')).toContain('run-shared-promo')
    expect(await readFile(join(explicitOut, 'shared', 'a1', 'analysis.md'), 'utf8')).toContain(
      'Root cause identified',
    )
    expect(await readFile(join(explicitOut, 'summary.txt'), 'utf8')).toBe('In-place summary\n')

    // Re-running into the same --output refuses to overwrite existing files
    await expect(
      promoteSharedResult({
        runId: 'run-shared-promo',
        detection,
        runDir,
        winnerAgentId: 'a1',
        winnerWorkspacePath: winner.path,
        artifacts: ['summary.txt'],
        outputDir: explicitOut,
        reportInput,
      }),
    ).rejects.toMatchObject({ code: 'FILE_EXISTS' })

    // 3. Unborn-HEAD repo in shared mode with zero declared artifacts succeeds cleanly
    const unbornRepo = await makeTempDir('sprawl-shared-unborn-promo-')
    await writeFile(join(unbornRepo, 'wip.ts'), 'export const wip = true\n', 'utf8')
    await runGit(['init', '-b', 'main'], { cwd: unbornRepo })
    const unbornDetection = await detectWorkspace(unbornRepo, { workspaceMode: 'shared' })
    const unbornRunDir = join(unbornRepo, '.sprawl', 'runs', 'run-unborn-promo')
    const unbornMgr = createWorkspaceManager({
      runId: 'run-unborn-promo',
      detection: unbornDetection,
      runDir: unbornRunDir,
    })
    const unbornWinner = await unbornMgr.createRootWorkspace('a1')
    const unbornPromoted = await promoteResult({
      runId: 'run-unborn-promo',
      detection: unbornDetection,
      runDir: unbornRunDir,
      winnerAgentId: 'a1',
      winnerWorkspacePath: unbornWinner.path,
      artifacts: [],
      reportInput: {
        ...makeReportInput({
          runId: 'run-unborn-promo',
          mode: 'repo',
          rootPath: unbornDetection.rootPath,
          baseCommit: null,
          winnerAgentId: 'a1',
        }),
        workspaceMode: 'shared',
      },
    })
    expect(unbornPromoted.mode).toBe('shared')
    expect(await readFile(unbornPromoted.reportPath, 'utf8')).toContain('run-unborn-promo')
    expect(await readFile(join(unbornRepo, 'wip.ts'), 'utf8')).toBe('export const wip = true\n')
  })
})
