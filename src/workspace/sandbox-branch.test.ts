import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cherryPickSandboxBranch,
  cherryPickSharedBranch,
  countTextLines,
  inspectSandboxBranch,
  inspectSharedBranch,
  isBinaryBuffer,
} from '@/workspace/sandbox-branch'
import { SHARED_SYMLINK_NAME } from '@/workspace/sandbox-fs'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('workspace sandbox-branch helpers', () => {
  it('detects binary buffers vs valid UTF-8 text and counts lines accurately', () => {
    expect(isBinaryBuffer(Buffer.alloc(0))).toBe(false)
    expect(isBinaryBuffer(Buffer.from('Hello café 🚀\nLine 2\n', 'utf8'))).toBe(false)
    expect(isBinaryBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a]))).toBe(true)
    expect(isBinaryBuffer(Buffer.from([0xff, 0xfe, 0xfd]))).toBe(true)

    expect(countTextLines('')).toBe(0)
    expect(countTextLines('one')).toBe(1)
    expect(countTextLines('one\n')).toBe(1)
    expect(countTextLines('one\ntwo\nthree\n')).toBe(3)
  })

  it('inspects a non-git sandbox ignoring .sprawl-shared, classifying created/modified vs baseline, skipping binaries, and bounding UTF-8 previews', async () => {
    const root = await makeTempDir('sprawl-sandbox-inspect-')
    const baselineDir = join(root, 'baseline')
    const sharedDir = join(root, 'shared')
    const sandboxDir = join(root, 'sandbox-a1')

    await mkdir(join(baselineDir, 'src'), { recursive: true })
    await mkdir(sharedDir, { recursive: true })
    await mkdir(join(sandboxDir, 'src'), { recursive: true })
    await mkdir(join(sandboxDir, 'assets'), { recursive: true })

    // Baseline files
    await writeFile(join(baselineDir, 'README.md'), 'unchanged baseline\n', 'utf8')
    await writeFile(join(baselineDir, 'src', 'app.ts'), 'export const v = 1\n', 'utf8')

    // Sandbox files: unchanged README, modified app.ts, created notes.md, binary png, and .sprawl-shared symlink
    await writeFile(join(sandboxDir, 'README.md'), 'unchanged baseline\n', 'utf8')
    await writeFile(
      join(sandboxDir, 'src', 'app.ts'),
      'export const v = 2\nexport const fixed = true\n',
      'utf8',
    )
    await writeFile(join(sandboxDir, 'notes.md'), 'Line 1: café\nLine 2: details\n', 'utf8')
    await writeFile(
      join(sandboxDir, 'assets', 'chart.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
    )
    await writeFile(
      join(sharedDir, 'ignore-me.txt'),
      'should not appear via .sprawl-shared\n',
      'utf8',
    )
    await symlink(sharedDir, join(sandboxDir, SHARED_SYMLINK_NAME), 'dir')

    // Full inspection without paths: ignores unchanged README and .sprawl-shared, skips binary preview
    const full = await inspectSandboxBranch({
      sandboxPath: sandboxDir,
      baselineRootPath: baselineDir,
    })
    expect(full.files.map((f) => [f.path, f.status, f.isBinary, f.lineCount])).toEqual([
      ['assets/chart.png', 'created', true, null],
      ['notes.md', 'created', false, 2],
      ['src/app.ts', 'modified', false, 2],
    ])
    expect(full.skippedBinaryPaths).toEqual(['assets/chart.png'])
    expect(full.previews.map((p) => p.path)).toEqual(['notes.md', 'src/app.ts'])
    expect(full.previews[0]?.content).toContain('café')
    expect(full.truncated).toBe(false)

    // statOnly suppresses previews while preserving file metadata & binary list
    const statOnly = await inspectSandboxBranch({
      sandboxPath: sandboxDir,
      baselineRootPath: baselineDir,
      statOnly: true,
    })
    expect(statOnly.files).toHaveLength(3)
    expect(statOnly.previews).toEqual([])
    expect(statOnly.skippedBinaryPaths).toEqual(['assets/chart.png'])

    // Bounded maxBytes truncates cleanly on UTF-8 boundary
    const bounded = await inspectSandboxBranch({
      sandboxPath: sandboxDir,
      baselineRootPath: baselineDir,
      paths: ['notes.md'],
      maxBytes: 12,
    })
    expect(bounded.truncated).toBe(true)
    expect(bounded.previews).toHaveLength(1)
    expect(Buffer.byteLength(bounded.previews[0]?.content ?? '', 'utf8')).toBeLessThanOrEqual(12)

    // Path traversal or internal .sprawl-shared path is rejected
    await expect(
      inspectSandboxBranch({
        sandboxPath: sandboxDir,
        paths: ['../baseline/README.md'],
      }),
    ).rejects.toMatchObject({ code: 'PATH_TRAVERSAL' })

    await expect(
      inspectSandboxBranch({
        sandboxPath: sandboxDir,
        paths: ['.sprawl-shared/ignore-me.txt'],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARTIFACT_PATH' })
  })

  it('cherry-picks sandbox files with atomic overwrite-conflict detection, baseline safety, dryRun, and overwrite escape hatch', async () => {
    const root = await makeTempDir('sprawl-sandbox-pick-')
    const baselineDir = join(root, 'baseline')
    const targetDir = join(root, 'sandbox-a0')
    const sourceA1 = join(root, 'sandbox-a1')
    const sourceA2 = join(root, 'sandbox-a2')

    await mkdir(baselineDir, { recursive: true })
    await mkdir(targetDir, { recursive: true })
    await mkdir(sourceA1, { recursive: true })
    await mkdir(sourceA2, { recursive: true })

    // Initial seeded baseline
    await writeFile(join(baselineDir, 'core.txt'), 'v0\n', 'utf8')
    await writeFile(join(baselineDir, 'config.txt'), 'default\n', 'utf8')

    // Target a0 starts from baseline, unmodified on core.txt, modified on config.txt
    await writeFile(join(targetDir, 'core.txt'), 'v0\n', 'utf8')
    await writeFile(join(targetDir, 'config.txt'), 'a0-custom\n', 'utf8')

    // Child a1 modifies unmodified-in-a0 core.txt AND creates helper.txt
    await writeFile(join(sourceA1, 'core.txt'), 'v1-from-a1\n', 'utf8')
    await writeFile(join(sourceA1, 'config.txt'), 'default\n', 'utf8')
    await writeFile(join(sourceA1, 'helper.txt'), 'helper-from-a1\n', 'utf8')

    // Child a2 modifies config.txt (conflicts with a0's edit!) AND creates tests.txt
    await writeFile(join(sourceA2, 'core.txt'), 'v0\n', 'utf8')
    await writeFile(join(sourceA2, 'config.txt'), 'a2-conflict\n', 'utf8')
    await writeFile(join(sourceA2, 'tests.txt'), 'tests-from-a2\n', 'utf8')

    // 1. Dry-run from a1 succeeds without writing files
    const dryA1 = await cherryPickSandboxBranch({
      sourceSandboxPath: sourceA1,
      targetSandboxPath: targetDir,
      baselineRootPath: baselineDir,
      dryRun: true,
    })
    expect(dryA1).toMatchObject({
      applied: false,
      dryRun: true,
      conflict: false,
      copiedPaths: ['core.txt', 'helper.txt'],
    })
    expect(await readFile(join(targetDir, 'core.txt'), 'utf8')).toBe('v0\n')

    // 2. Real cherry-pick from a1 copies core.txt (unmodified from baseline in a0) + helper.txt
    const pickA1 = await cherryPickSandboxBranch({
      sourceSandboxPath: sourceA1,
      targetSandboxPath: targetDir,
      baselineRootPath: baselineDir,
    })
    expect(pickA1).toMatchObject({
      applied: true,
      dryRun: false,
      conflict: false,
      copiedPaths: ['core.txt', 'helper.txt'],
    })
    expect(await readFile(join(targetDir, 'core.txt'), 'utf8')).toBe('v1-from-a1\n')
    expect(await readFile(join(targetDir, 'helper.txt'), 'utf8')).toBe('helper-from-a1\n')

    // 3. Cherry-pick all changes from a2 aborts ATOMICALLY on config.txt conflict (tests.txt is NOT written!)
    const conflictA2 = await cherryPickSandboxBranch({
      sourceSandboxPath: sourceA2,
      targetSandboxPath: targetDir,
      baselineRootPath: baselineDir,
    })
    expect(conflictA2).toMatchObject({
      applied: false,
      conflict: true,
      conflictingPaths: ['config.txt'],
      copiedPaths: [],
    })
    expect(await readFile(join(targetDir, 'config.txt'), 'utf8')).toBe('a0-custom\n')
    await expect(readFile(join(targetDir, 'tests.txt'), 'utf8')).rejects.toThrow()

    // 4. Narrowing paths to non-conflicting tests.txt succeeds cleanly
    const pickA2Tests = await cherryPickSandboxBranch({
      sourceSandboxPath: sourceA2,
      targetSandboxPath: targetDir,
      baselineRootPath: baselineDir,
      paths: ['tests.txt'],
    })
    expect(pickA2Tests).toMatchObject({
      applied: true,
      conflict: false,
      copiedPaths: ['tests.txt'],
    })
    expect(await readFile(join(targetDir, 'tests.txt'), 'utf8')).toBe('tests-from-a2\n')

    // 5. Explicit overwrite: true allows overwriting a0's modified config.txt
    const overwriteA2 = await cherryPickSandboxBranch({
      sourceSandboxPath: sourceA2,
      targetSandboxPath: targetDir,
      baselineRootPath: baselineDir,
      paths: ['config.txt'],
      overwrite: true,
    })
    expect(overwriteA2).toMatchObject({
      applied: true,
      conflict: false,
      copiedPaths: ['config.txt'],
    })
    expect(await readFile(join(targetDir, 'config.txt'), 'utf8')).toBe('a2-conflict\n')
  })

  it('handles shared mode inspection (declared artifacts + $SPRAWL_AGENT_SHARED_DIR) and shared-dir copy vs shared-in-place reporting without git errors', async () => {
    const root = await makeTempDir('sprawl-shared-branch-')
    const workspaceDir = join(root, 'workspace')
    const sharedDir = join(root, 'shared')
    const a1Shared = join(sharedDir, 'a1')
    const a0Shared = join(sharedDir, 'a0')

    await mkdir(workspaceDir, { recursive: true })
    await mkdir(a1Shared, { recursive: true })
    await mkdir(a0Shared, { recursive: true })

    await writeFile(join(workspaceDir, 'shared-report.md'), '# Shared Workspace File\n', 'utf8')
    await writeFile(join(a1Shared, 'analysis.md'), 'Child a1 private shared note\n', 'utf8')
    await writeFile(join(a1Shared, 'raw.bin'), Buffer.from([0x00, 0x01, 0x02]))

    // 1. Inspect shared branch discovers both agent_shared_dir files and declared artifacts
    const inspected = await inspectSharedBranch({
      workspacePath: workspaceDir,
      agentSharedDir: a1Shared,
      sharedDir,
      declaredArtifacts: ['shared-report.md'],
    })
    expect(inspected.files.map((f) => [f.path, f.source, f.isBinary])).toEqual([
      ['analysis.md', 'agent_shared_dir', false],
      ['raw.bin', 'agent_shared_dir', true],
      ['shared-report.md', 'artifact', false],
    ])
    expect(inspected.skippedBinaryPaths).toEqual(['raw.bin'])
    expect(inspected.previews.map((p) => p.path)).toEqual(['analysis.md', 'shared-report.md'])

    // 2. Cherry-pick from $SPRAWL_AGENT_SHARED_DIR copies into target agent's shared dir
    const copied = await cherryPickSharedBranch({
      workspacePath: workspaceDir,
      sourceAgentSharedDir: a1Shared,
      targetAgentSharedDir: a0Shared,
      paths: ['analysis.md'],
    })
    expect(copied).toMatchObject({
      applied: true,
      sharedInPlace: false,
      copiedPaths: ['analysis.md'],
      conflict: false,
    })
    expect(await readFile(join(a0Shared, 'analysis.md'), 'utf8')).toBe(
      'Child a1 private shared note\n',
    )

    // 3. Cherry-pick a file that lives only in the shared workspace reports sharedInPlace cleanly
    const inPlace = await cherryPickSharedBranch({
      workspacePath: workspaceDir,
      sourceAgentSharedDir: a1Shared,
      targetAgentSharedDir: a0Shared,
      paths: ['shared-report.md'],
    })
    expect(inPlace).toMatchObject({
      applied: false,
      sharedInPlace: true,
      conflict: false,
      copiedPaths: [],
    })
    expect(inPlace.message).toContain('shared in place')

    // 4. Non-existent requested path returns ARTIFACT_NOT_FOUND
    await expect(
      cherryPickSharedBranch({
        workspacePath: workspaceDir,
        sourceAgentSharedDir: a1Shared,
        targetAgentSharedDir: a0Shared,
        paths: ['does-not-exist.md'],
      }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })

    // 5. Mixed paths (one in $SPRAWL_AGENT_SHARED_DIR + one missing) still throw ARTIFACT_NOT_FOUND atomically
    await writeFile(join(a1Shared, 'mixed-ok.md'), 'should not copy on partial error\n', 'utf8')
    await expect(
      cherryPickSharedBranch({
        workspacePath: workspaceDir,
        sourceAgentSharedDir: a1Shared,
        targetAgentSharedDir: a0Shared,
        paths: ['mixed-ok.md', 'does-not-exist.md'],
      }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })
    await expect(readFile(join(a0Shared, 'mixed-ok.md'), 'utf8')).rejects.toThrow()

    // 6. Mixed paths (one in $SPRAWL_AGENT_SHARED_DIR + one in shared workspace) succeed cleanly
    const mixedValid = await cherryPickSharedBranch({
      workspacePath: workspaceDir,
      sourceAgentSharedDir: a1Shared,
      targetAgentSharedDir: a0Shared,
      paths: ['mixed-ok.md', 'shared-report.md'],
    })
    expect(mixedValid).toMatchObject({
      applied: true,
      sharedInPlace: false,
      copiedPaths: ['mixed-ok.md'],
      conflict: false,
    })
  })

  it('reports all conflictingPaths (regular-file + symlink/dir) when overwrite=false and only nonOverwritableConflicts when overwrite=true', async () => {
    const root = await makeTempDir('sprawl-sandbox-mixed-conflicts-')
    const baselineDir = join(root, 'baseline')
    const sourceDir = join(root, 'source')
    const targetDir = join(root, 'target')
    await mkdir(baselineDir, { recursive: true })
    await mkdir(sourceDir, { recursive: true })
    await mkdir(targetDir, { recursive: true })

    await writeFile(join(baselineDir, 'app.txt'), 'base\n', 'utf8')
    await writeFile(join(sourceDir, 'app.txt'), 'source-app\n', 'utf8')
    await writeFile(join(sourceDir, 'slot.txt'), 'source-slot\n', 'utf8')
    await writeFile(join(sourceDir, 'clean.txt'), 'source-clean\n', 'utf8')

    // Target modified app.txt (overwritable conflict) AND turned slot.txt into a directory (non-overwritable conflict)
    await writeFile(join(targetDir, 'app.txt'), 'target-app\n', 'utf8')
    await mkdir(join(targetDir, 'slot.txt'), { recursive: true })

    const withoutOverwrite = await cherryPickSandboxBranch({
      sourceSandboxPath: sourceDir,
      targetSandboxPath: targetDir,
      baselineRootPath: baselineDir,
      overwrite: false,
    })
    expect(withoutOverwrite).toMatchObject({
      applied: false,
      conflict: true,
      copiedPaths: [],
    })
    expect(withoutOverwrite.conflictingPaths.toSorted()).toEqual(['app.txt', 'slot.txt'])
    await expect(readFile(join(targetDir, 'clean.txt'), 'utf8')).rejects.toThrow()

    const withOverwrite = await cherryPickSandboxBranch({
      sourceSandboxPath: sourceDir,
      targetSandboxPath: targetDir,
      baselineRootPath: baselineDir,
      overwrite: true,
    })
    expect(withOverwrite).toMatchObject({
      applied: false,
      conflict: true,
      conflictingPaths: ['slot.txt'],
      copiedPaths: [],
    })
    await expect(readFile(join(targetDir, 'clean.txt'), 'utf8')).rejects.toThrow()
  })
})
