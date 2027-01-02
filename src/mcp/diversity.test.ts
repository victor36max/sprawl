import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { loadRunConfig } from '@/config/loader'
import {
  assertSpawnDiversity,
  assignProfilesForChildren,
  extractPoolFromRunConfig,
  jaccardSimilarity,
  normalizeTextForSimilarity,
  tokenizeForDiversity,
  validateSpawnDiversity,
} from '@/mcp/diversity'
import { McpToolError, type HarnessPoolProfile } from '@/mcp/types'

const baseRun = {
  branchFactor: 3,
  maxDepth: 2,
  maxAgents: 10,
}

const baseParent = {
  id: 'a1',
  depth: 0,
  hypothesis: 'Optimize JSON parser latency across large payloads',
  angle: 'Profiling hot loop allocation overhead',
  profileName: 'agy-high',
  harness: 'agy',
  model: 'gemini-3-pro',
}

const diverseChildren = [
  {
    hypothesis: 'Replace recursive descent with SIMD structural tape scanner',
    angle: 'AVX2 bitmask structural indexing',
  },
  {
    hypothesis: 'Eliminate intermediate string allocations via arena buffer slices',
    angle: 'Zero-copy byte offset views and bump allocator',
  },
  {
    hypothesis: 'Precompile schema-specific specialized deserializers ahead of time',
    angle: 'Static codegen skipping dynamic key hash lookups',
  },
]

describe('diversity contract validator', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })
  it('normalizes text, stems/filters stopwords, and computes Jaccard similarity accurately', () => {
    expect(normalizeTextForSimilarity('  Café — Lock-Free!! Queues  ')).toBe(
      'cafe lock free queues',
    )
    expect(tokenizeForDiversity('the and with')).toEqual(new Set(['the', 'and', 'with']))
    expect(tokenizeForDiversity('')).toEqual(new Set())

    const a = tokenizeForDiversity('Using lock-free queues for batching')
    const b = tokenizeForDiversity('Lock-free queue batch')
    expect(jaccardSimilarity(a, b)).toBe(1)
    expect(jaccardSimilarity(new Set(), new Set())).toBe(1)
    expect(jaccardSimilarity(a, new Set())).toBe(0)
  })

  it('accepts genuinely diverse children within branch factor, depth, and agent caps', () => {
    const result = validateSpawnDiversity({
      run: baseRun,
      parent: baseParent,
      activeAgentsInRun: 3,
      children: diverseChildren,
    })

    expect(result).toEqual({
      ok: true,
      remainingBudgetAfterSpawn: 4,
    })
    expect(
      assertSpawnDiversity({
        run: baseRun,
        parent: baseParent,
        activeAgentsInRun: 3,
        children: diverseChildren,
      }),
    ).toBe(4)
  })

  it('allows parent-determined dynamic fan-out (1..maxBranch) and rejects 0 or > maxBranch', () => {
    const oneChild = validateSpawnDiversity({
      run: baseRun,
      parent: baseParent,
      activeAgentsInRun: 3,
      children: diverseChildren.slice(0, 1),
    })
    expect(oneChild).toEqual({
      ok: true,
      remainingBudgetAfterSpawn: 6,
    })

    const twoChildren = validateSpawnDiversity({
      run: baseRun,
      parent: baseParent,
      activeAgentsInRun: 3,
      children: diverseChildren.slice(0, 2),
    })
    expect(twoChildren).toEqual({
      ok: true,
      remainingBudgetAfterSpawn: 5,
    })

    const zeroChildren = validateSpawnDiversity({
      run: baseRun,
      parent: baseParent,
      activeAgentsInRun: 3,
      children: [],
    })
    expect(zeroChildren.ok).toBe(false)
    if (!zeroChildren.ok) {
      expect(zeroChildren.code).toBe('BRANCH_FACTOR_MISMATCH')
      expect(zeroChildren.maxBranch).toBe(3)
      expect(zeroChildren.remainingBudget).toBe(7)
      expect(zeroChildren.message).toContain('maxBranch: 3')
      expect(zeroChildren.message).toContain('remainingBudget: 7')
    }

    const tooMany = validateSpawnDiversity({
      run: baseRun,
      parent: baseParent,
      activeAgentsInRun: 3,
      children: [
        ...diverseChildren,
        {
          hypothesis: 'Stream tokens with coroutine ring buffer',
          angle: 'Asynchronous producer-consumer pipeline',
        },
      ],
    })
    expect(tooMany.ok).toBe(false)
    if (!tooMany.ok) {
      expect(tooMany.code).toBe('BRANCH_FACTOR_MISMATCH')
      expect(tooMany.maxBranch).toBe(3)
      expect(tooMany.remainingBudget).toBe(7)
      expect(tooMany.message).toContain('at most 3 children')
    }
  })

  it('enforces parent.depth + 1 <= max_depth', () => {
    const result = validateSpawnDiversity({
      run: baseRun,
      parent: { ...baseParent, depth: 2 },
      activeAgentsInRun: 3,
      children: diverseChildren,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('MAX_DEPTH_EXCEEDED')
      expect(result.message).toContain('max_depth (2)')
    }
  })

  it('enforces activeAgentsInRun + children.length <= max_agents, reports maxBranch & remainingBudget, and succeeds when spawning within remainingBudget < maxBranch', () => {
    const result = validateSpawnDiversity({
      run: { ...baseRun, maxAgents: 5 },
      parent: baseParent,
      activeAgentsInRun: 3,
      children: diverseChildren,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('MAX_AGENTS_EXCEEDED')
      expect(result.maxBranch).toBe(3)
      expect(result.remainingBudget).toBe(2)
      expect(result.message).toContain('active agents would reach 6, exceeding max_agents (5)')
      expect(result.message).toContain('maxBranch: 3')
      expect(result.message).toContain('remainingBudget: 2')
    }

    // Spawning remainingBudget (2 < maxBranch 3) succeeds cleanly
    const fitsBudget = validateSpawnDiversity({
      run: { ...baseRun, maxAgents: 5 },
      parent: baseParent,
      activeAgentsInRun: 3,
      children: diverseChildren.slice(0, 2),
    })
    expect(fitsBudget).toEqual({
      ok: true,
      remainingBudgetAfterSpawn: 0,
    })

    expect(() =>
      assertSpawnDiversity({
        run: { ...baseRun, maxAgents: 5 },
        parent: baseParent,
        activeAgentsInRun: 3,
        children: diverseChildren,
      }),
    ).toThrow(McpToolError)
  })

  it('rejects empty or punctuation-only hypothesis or angle fields', () => {
    const emptyHyp = validateSpawnDiversity({
      run: baseRun,
      parent: baseParent,
      activeAgentsInRun: 3,
      children: [{ hypothesis: '   ', angle: 'Valid angle' }, ...diverseChildren.slice(1)],
    })
    expect(emptyHyp.ok).toBe(false)
    if (!emptyHyp.ok) {
      expect(emptyHyp.code).toBe('DIVERSITY_VIOLATION')
      expect(emptyHyp.message).toContain('Child #1')
    }

    const punctAngle = validateSpawnDiversity({
      run: baseRun,
      parent: baseParent,
      activeAgentsInRun: 3,
      children: [
        diverseChildren[0]!,
        { hypothesis: 'Valid hyp', angle: '---!!!' },
        diverseChildren[2]!,
      ],
    })
    expect(punctAngle.ok).toBe(false)
    if (!punctAngle.ok) {
      expect(punctAngle.code).toBe('DIVERSITY_VIOLATION')
      expect(punctAngle.message).toContain('Child #2')
    }
  })

  it('rejects near-duplicate sibling hypotheses, angles, and combined phrasing', () => {
    const dupHyp = validateSpawnDiversity({
      run: baseRun,
      parent: baseParent,
      activeAgentsInRun: 3,
      children: [
        {
          hypothesis: 'Use SIMD structural tape scanner for JSON parsing',
          angle: 'AVX2 vector masks',
        },
        {
          hypothesis: 'Using SIMD structural tape scanners for JSON parsing',
          angle: 'NEON ARM vectorization',
        },
        diverseChildren[2]!,
      ],
    })
    expect(dupHyp.ok).toBe(false)
    if (!dupHyp.ok) {
      expect(dupHyp.code).toBe('DIVERSITY_VIOLATION')
      expect(dupHyp.violations?.[0]?.kind).toBe('sibling_overlap')
      expect(dupHyp.violations?.[0]?.field).toBe('hypothesis')
      expect(dupHyp.message).toContain('Children #1 and #2')
    }

    const dupAngle = validateSpawnDiversity({
      run: baseRun,
      parent: baseParent,
      activeAgentsInRun: 3,
      children: [
        { hypothesis: 'Try custom B-tree index', angle: 'Memory-mapped disk pages' },
        { hypothesis: 'Switch to LSM compaction', angle: 'Memory-mapped disk page' },
        diverseChildren[2]!,
      ],
    })
    expect(dupAngle.ok).toBe(false)
    if (!dupAngle.ok) {
      expect(dupAngle.code).toBe('DIVERSITY_VIOLATION')
      expect(dupAngle.violations?.[0]?.field).toBe('angle')
    }
  })

  it('rejects identical or near-duplicate hypothesis and angle within the same child', () => {
    const identicalSelf = validateSpawnDiversity({
      run: baseRun,
      parent: baseParent,
      activeAgentsInRun: 3,
      children: [
        { hypothesis: 'Use SIMD scanner', angle: 'Use SIMD scanner' },
        diverseChildren[1]!,
        diverseChildren[2]!,
      ],
    })
    expect(identicalSelf.ok).toBe(false)
    if (!identicalSelf.ok) {
      expect(identicalSelf.code).toBe('DIVERSITY_VIOLATION')
      expect(identicalSelf.violations?.[0]?.kind).toBe('self_hypothesis_angle_overlap')
      expect(identicalSelf.violations?.[0]?.field).toBe('hypothesis_vs_angle')
      expect(identicalSelf.message).toContain(
        'Child #1 has identical or near-duplicate hypothesis and angle',
      )
    }

    const nearDupSelf = validateSpawnDiversity({
      run: baseRun,
      parent: baseParent,
      activeAgentsInRun: 3,
      children: [
        diverseChildren[0]!,
        {
          hypothesis: 'Using SIMD structural tape scanners',
          angle: 'SIMD structural tape scanner',
        },
        diverseChildren[2]!,
      ],
    })
    expect(nearDupSelf.ok).toBe(false)
    if (!nearDupSelf.ok) {
      expect(nearDupSelf.code).toBe('DIVERSITY_VIOLATION')
      expect(nearDupSelf.violations?.[0]?.kind).toBe('self_hypothesis_angle_overlap')
      expect(nearDupSelf.violations?.[0]?.childIndex).toBe(1)
    }
  })

  it('rejects overlap with existing children of the same parent or near-identical parent clone', () => {
    const dupExisting = validateSpawnDiversity({
      run: baseRun,
      parent: baseParent,
      activeAgentsInRun: 3,
      existingChildren: [
        {
          id: 'a1-c1',
          hypothesis: 'Replace recursive descent with SIMD structural tape scanner',
          angle: 'AVX2 bitmask indexing',
        },
      ],
      children: diverseChildren,
    })
    expect(dupExisting.ok).toBe(false)
    if (!dupExisting.ok) {
      expect(dupExisting.violations?.[0]?.kind).toBe('existing_child_overlap')
      expect(dupExisting.violations?.[0]?.otherAgentId).toBe('a1-c1')
    }

    const parentClone = validateSpawnDiversity({
      run: baseRun,
      parent: baseParent,
      activeAgentsInRun: 3,
      children: [
        {
          hypothesis: 'Optimize JSON parser latency across large payloads',
          angle: 'Profiling hot loop allocation overhead',
        },
        diverseChildren[1]!,
        diverseChildren[2]!,
      ],
    })
    expect(parentClone.ok).toBe(false)
    if (!parentClone.ok) {
      expect(parentClone.violations?.[0]?.kind).toBe('parent_clone')
      expect(parentClone.message).toContain('duplicates parent "a1"')
    }
  })

  it('extracts harness pool from run.config and diversifies child profile assignments', () => {
    const pool = extractPoolFromRunConfig({
      defaultPool: ['pi-default', 'agy-high', 'claude-sonnet'],
      profiles: {
        'agy-high': { harness: 'agy', model: 'gemini-3-pro' },
        'pi-default': { harness: 'pi' },
        'claude-sonnet': { harness: 'claude', model: 'claude-sonnet-4' },
        broken: { harness: '' },
      },
    })
    expect(pool.map((p) => p.name)).toEqual(['pi-default', 'agy-high', 'claude-sonnet'])

    // Parent uses agy-high (index 1); rotation starts at index 2 (claude-sonnet) -> pi-default -> agy-high
    const assigned = assignProfilesForChildren(diverseChildren, pool, baseParent)
    expect(assigned.map((p) => p.name)).toEqual(['claude-sonnet', 'pi-default', 'agy-high'])

    // Explicit valid profile override is honored and auto-assigned siblings still diversify across the pool
    const withOverride = assignProfilesForChildren(
      [{ ...diverseChildren[0]!, profile: 'pi-default' }, diverseChildren[1]!, diverseChildren[2]!],
      pool,
      baseParent,
    )
    expect(withOverride.map((p) => p.name)).toEqual(['pi-default', 'claude-sonnet', 'agy-high'])

    // Two-profile pool with mixed explicit + auto siblings diversifies regardless of explicit override position
    const twoPool: HarnessPoolProfile[] = [
      { name: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
      { name: 'pi-default', harness: 'pi', model: null },
    ]
    const explicitFirst = assignProfilesForChildren(
      [{ ...diverseChildren[0]!, profile: 'pi-default' }, diverseChildren[1]!],
      twoPool,
      baseParent,
    )
    expect(explicitFirst.map((p) => p.name)).toEqual(['pi-default', 'agy-high'])

    const explicitSecond = assignProfilesForChildren(
      [diverseChildren[0]!, { ...diverseChildren[1]!, profile: 'pi-default' }],
      twoPool,
      baseParent,
    )
    expect(explicitSecond.map((p) => p.name)).toEqual(['agy-high', 'pi-default'])

    // Unknown profile override throws actionable INVALID_PROFILE error
    expect(() =>
      assignProfilesForChildren(
        [
          { ...diverseChildren[0]!, profile: 'nonexistent' },
          diverseChildren[1]!,
          diverseChildren[2]!,
        ],
        pool,
        baseParent,
      ),
    ).toThrow(McpToolError)

    // Empty pool falls back to parent profile and rejects unknown explicit override
    const emptyPool: HarnessPoolProfile[] = []
    expect(
      assignProfilesForChildren(diverseChildren, emptyPool, baseParent).map((p) => p.name),
    ).toEqual(['agy-high', 'agy-high', 'agy-high'])
    expect(() =>
      assignProfilesForChildren(
        [{ ...diverseChildren[0]!, profile: 'other' }],
        emptyPool,
        baseParent,
      ),
    ).toThrow(McpToolError)
  })

  it('extracts harness pool from ResolvedRunConfig (auto-detected, --pool, configDefaultPool) and MergedRunConfig shapes', () => {
    const tempBase = mkdtempSync(join(tmpdir(), 'sprawl-div-cfg-'))
    tempDirs.push(tempBase)
    const emptyHome = join(tempBase, 'home')
    const emptyCwd = join(tempBase, 'empty-project')
    mkdirSync(emptyHome, { recursive: true })
    mkdirSync(emptyCwd, { recursive: true })

    const jsonObjectSchema = z.record(z.string(), z.unknown())

    // 1. Auto-detected ResolvedRunConfig (profiles map is empty, pool.profiles has detected harnesses)
    const autoDetected = loadRunConfig({
      cwd: emptyCwd,
      homeDir: emptyHome,
      detectAvailable: () => ['agy', 'pi', 'claude'],
    })
    const autoSerialized = jsonObjectSchema.parse(JSON.parse(JSON.stringify(autoDetected)))
    expect(extractPoolFromRunConfig(autoSerialized)).toEqual([
      { name: 'agy', harness: 'agy', model: null },
      { name: 'pi', harness: 'pi', model: null },
      { name: 'claude', harness: 'claude', model: null },
    ])

    // 2. ResolvedRunConfig with project config + CLI --pool override mixing custom profile and built-in harness
    const projectDir = join(tempBase, 'configured-project')
    mkdirSync(join(projectDir, '.sprawl'), { recursive: true })
    writeFileSync(
      join(projectDir, '.sprawl', 'config.json'),
      JSON.stringify({
        defaultPool: ['pi-fast', 'agy-pro'],
        profiles: {
          'agy-pro': { harness: 'agy', model: 'gemini-3-pro' },
          'pi-fast': { harness: 'pi', model: 'sonnet-4' },
        },
      }),
      'utf8',
    )

    const cliOverride = loadRunConfig({
      cwd: projectDir,
      homeDir: emptyHome,
      cli: { pool: ['claude', 'agy-pro'] },
    })
    const cliSerialized = jsonObjectSchema.parse(JSON.parse(JSON.stringify(cliOverride)))
    expect(extractPoolFromRunConfig(cliSerialized)).toEqual([
      { name: 'claude', harness: 'claude', model: null },
      { name: 'agy-pro', harness: 'agy', model: 'gemini-3-pro' },
    ])

    // 3. ResolvedRunConfig using project defaultPool (configDefaultPool)
    const configDefault = loadRunConfig({
      cwd: projectDir,
      homeDir: emptyHome,
    })
    const configSerialized = jsonObjectSchema.parse(JSON.parse(JSON.stringify(configDefault)))
    expect(extractPoolFromRunConfig(configSerialized)).toEqual([
      { name: 'pi-fast', harness: 'pi', model: 'sonnet-4' },
      { name: 'agy-pro', harness: 'agy', model: 'gemini-3-pro' },
    ])

    // 4. MergedRunConfig shape without resolved `pool` object (`cliPool` takes precedence over `configDefaultPool`)
    expect(
      extractPoolFromRunConfig({
        cliPool: ['codex', 'agy-pro'],
        configDefaultPool: ['pi-fast'],
        profiles: {
          'agy-pro': { name: 'agy-pro', harness: 'agy', model: 'gemini-3-pro' },
          'pi-fast': { name: 'pi-fast', harness: 'pi', model: 'sonnet-4' },
        },
      }),
    ).toEqual([
      { name: 'codex', harness: 'codex', model: null },
      { name: 'agy-pro', harness: 'agy', model: 'gemini-3-pro' },
    ])

    // 5. MergedRunConfig with only `configDefaultPool` + `profiles`
    expect(
      extractPoolFromRunConfig({
        configDefaultPool: ['pi-fast', 'agy'],
        profiles: {
          'pi-fast': { name: 'pi-fast', harness: 'pi' },
        },
      }),
    ).toEqual([
      { name: 'pi-fast', harness: 'pi', model: null },
      { name: 'agy', harness: 'agy', model: null },
    ])

    // 6. Empty or malformed config returns []
    expect(extractPoolFromRunConfig({})).toEqual([])
    expect(
      extractPoolFromRunConfig({ pool: { profiles: [{ name: '', harness: 'agy' }] } }),
    ).toEqual([])
  })

  it('deprioritizes unhealthy profiles during automatic child assignment while honoring explicit overrides and all-unhealthy fallback', () => {
    const pool: HarnessPoolProfile[] = [
      { name: 'agy-high', harness: 'agy', model: 'gemini-3-pro' },
      { name: 'pi-default', harness: 'pi', model: null },
      { name: 'codex-fast', harness: 'codex', model: 'o3' },
    ]

    // When pi-default is unhealthy, automatic assignments diversify across healthy profiles only
    const assignedHealthy = assignProfilesForChildren(
      diverseChildren,
      pool,
      baseParent,
      0,
      new Set(['pi-default']),
    )
    expect(assignedHealthy.map((p) => p.name)).not.toContain('pi-default')
    expect(assignedHealthy.map((p) => p.name)).toEqual(['codex-fast', 'agy-high', 'codex-fast'])

    // Explicit override still succeeds against the full pool
    const withExplicitUnhealthy = assignProfilesForChildren(
      [{ ...diverseChildren[0]!, profile: 'pi-default' }, diverseChildren[1]!, diverseChildren[2]!],
      pool,
      baseParent,
      0,
      new Set(['pi-default']),
    )
    expect(withExplicitUnhealthy.map((p) => p.name)).toEqual([
      'pi-default',
      'codex-fast',
      'agy-high',
    ])

    // If every profile in the pool is marked unhealthy, falls back to the full pool
    const allUnhealthy = assignProfilesForChildren(
      diverseChildren,
      pool,
      baseParent,
      0,
      new Set(['agy-high', 'pi-default', 'codex-fast']),
    )
    expect(allUnhealthy).toHaveLength(3)
  })

  it('rejects cross-tree near-duplicate spawns against prior #dead-ends and supports override_dead_end_id + override_reason escape hatch', () => {
    const priorDeadEnds = [
      {
        id: '42',
        messageId: 42,
        hypothesis: 'Use static slab pool allocator for request buffers',
        angle: 'Fixed 4KB contiguous slab ring',
        rootCause: 'Head-of-line blocking under 64 concurrent requests',
        evidence: 'bench/slab.test.ts p99=84ms',
        reopenIf: 'Dynamic spillover queue is added or max concurrency <= 16',
        targetAgentId: 'a1.1',
        prunedAgentIds: ['a1.1'],
        source: 'prune_branch' as const,
      },
    ]

    // 1. Cousin spawn duplicating a prior dead-end fails with DIVERSITY_VIOLATION citing dead-end ID and reopen_if
    const blocked = validateSpawnDiversity({
      run: baseRun,
      parent: { ...baseParent, id: 'a2' },
      activeAgentsInRun: 4,
      priorDeadEnds,
      children: [
        {
          hypothesis: 'Use static slab pool allocator for request buffers',
          angle: 'Preallocated slab frame cache',
        },
      ],
    })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) {
      expect(blocked.code).toBe('DIVERSITY_VIOLATION')
      expect(blocked.message).toContain('#42')
      expect(blocked.message).toContain('Dynamic spillover queue is added or max concurrency <= 16')
      expect(blocked.message).toContain('override_dead_end_id')
      expect(blocked.violations?.[0]).toMatchObject({
        kind: 'dead_end_overlap',
        deadEndId: '42',
        deadEndMessageId: 42,
        reopenIf: 'Dynamic spillover queue is added or max concurrency <= 16',
      })
    }

    // 2. Supplying matching override_dead_end_id without override_reason still fails
    const missingReason = validateSpawnDiversity({
      run: baseRun,
      parent: { ...baseParent, id: 'a2' },
      activeAgentsInRun: 4,
      priorDeadEnds,
      children: [
        {
          hypothesis: 'Use static slab pool allocator for request buffers',
          angle: 'Preallocated slab frame cache',
          override_dead_end_id: 42,
          override_reason: '   ',
        },
      ],
    })
    expect(missingReason.ok).toBe(false)
    if (!missingReason.ok) {
      expect(missingReason.code).toBe('DIVERSITY_VIOLATION')
      expect(missingReason.violations?.[0]?.overrideError).toBe('missing_reason')
      expect(missingReason.message).toContain('non-empty override_reason')
    }

    // 3. Supplying wrong override_dead_end_id fails with id_mismatch
    const wrongId = validateSpawnDiversity({
      run: baseRun,
      parent: { ...baseParent, id: 'a2' },
      activeAgentsInRun: 4,
      priorDeadEnds,
      children: [
        {
          hypothesis: 'Use static slab pool allocator for request buffers',
          angle: 'Preallocated slab frame cache',
          override_dead_end_id: 999,
          override_reason: 'Concurrency cap was lowered to 8',
        },
      ],
    })
    expect(wrongId.ok).toBe(false)
    if (!wrongId.ok) {
      expect(wrongId.code).toBe('DIVERSITY_VIOLATION')
      expect(wrongId.violations?.[0]?.overrideError).toBe('id_mismatch')
      expect(wrongId.message).toContain('#42')
    }

    // 4. Supplying matching override_dead_end_id (numeric or "#42") + non-empty override_reason succeeds
    // even when the parent also has the pruned child in existingChildren
    for (const overrideId of [42, '42', '#42']) {
      const overridden = validateSpawnDiversity({
        run: baseRun,
        parent: { ...baseParent, id: 'a1' },
        activeAgentsInRun: 4,
        existingChildren: [
          {
            id: 'a1.1',
            hypothesis: 'Use static slab pool allocator for request buffers',
            angle: 'Fixed 4KB contiguous slab ring',
            status: 'pruned',
          },
        ],
        priorDeadEnds,
        children: [
          {
            hypothesis: 'Use static slab pool allocator for request buffers',
            angle: 'Adaptive spillover slab pool with 16-request cap',
            override_dead_end_id: overrideId,
            override_reason: 'Config now caps concurrency at 16 and enables dynamic spillover',
          },
        ],
      })
      expect(overridden.ok).toBe(true)
      if (overridden.ok) {
        expect(overridden.approvedDeadEndOverrides).toEqual([
          {
            childIndex: 0,
            deadEndId: '42',
            deadEndMessageId: 42,
            targetAgentId: 'a1.1',
            reopenIf: 'Dynamic spillover queue is added or max concurrency <= 16',
            overrideReason: 'Config now caps concurrency at 16 and enables dynamic spillover',
          },
        ])
      }
    }
  })

  it('cites the latest overlapping dead-end when 2+ #dead-ends match the same hypothesis and lets its override supersede older entries while rejecting stale IDs', () => {
    const overlappingDeadEnds = [
      {
        id: '18',
        messageId: 18,
        hypothesis: 'Use static slab pool allocator for request buffers',
        rootCause: 'Worker self-reported head-of-line queueing',
        reopenIf: 'Spillover queue added',
        source: 'post_message' as const,
      },
      {
        id: '19',
        messageId: 19,
        hypothesis: 'Use static slab pool allocator for request buffers',
        angle: 'Fixed 4KB contiguous slab ring',
        rootCause: 'Parent confirmed p99=88ms regression under 64 concurrent requests',
        reopenIf: 'Dynamic spillover queue is added or max concurrency <= 16',
        targetAgentId: 'a1.1',
        prunedAgentIds: ['a1.1'],
        source: 'prune_branch' as const,
      },
      {
        id: '25',
        messageId: 25,
        hypothesis: 'Use static slab pool allocator for request buffers',
        angle: 'Adaptive spillover slab pool with 16-request cap',
        rootCause: 'Second attempt still fragmented arenas after 10m soak test',
        reopenIf: 'Per-worker arena compaction is implemented',
        targetAgentId: 'a1.2',
        prunedAgentIds: ['a1.2'],
        source: 'prune_branch' as const,
      },
    ]

    // 1. Un-overridden spawn cites the latest authoritative dead-end (#25) and its reopen_if
    const blocked = validateSpawnDiversity({
      run: baseRun,
      parent: { ...baseParent, id: 'a1' },
      activeAgentsInRun: 5,
      priorDeadEnds: overlappingDeadEnds,
      children: [
        {
          hypothesis: 'Use static slab pool allocator for request buffers',
          angle: 'Compacting per-worker slab ring',
        },
      ],
    })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) {
      expect(blocked.code).toBe('DIVERSITY_VIOLATION')
      expect(blocked.violations).toHaveLength(1)
      expect(blocked.violations?.[0]).toMatchObject({
        kind: 'dead_end_overlap',
        deadEndId: '25',
        deadEndMessageId: 25,
        reopenIf: 'Per-worker arena compaction is implemented',
      })
      expect(blocked.message).toContain('#25')
      expect(blocked.message).toContain('Per-worker arena compaction is implemented')
    }

    // 2. Stale older dead-end IDs (#18 and #19) are rejected with id_mismatch citing #25
    for (const staleId of [18, 19]) {
      const stale = validateSpawnDiversity({
        run: baseRun,
        parent: { ...baseParent, id: 'a1' },
        activeAgentsInRun: 5,
        priorDeadEnds: overlappingDeadEnds,
        children: [
          {
            hypothesis: 'Use static slab pool allocator for request buffers',
            angle: 'Compacting per-worker slab ring',
            override_dead_end_id: staleId,
            override_reason: 'Attempting to reopen with stale ID',
          },
        ],
      })
      expect(stale.ok).toBe(false)
      if (!stale.ok) {
        expect(stale.code).toBe('DIVERSITY_VIOLATION')
        expect(stale.violations?.[0]).toMatchObject({
          deadEndId: '25',
          deadEndMessageId: 25,
          overrideError: 'id_mismatch',
        })
        expect(stale.message).toContain('#25')
      }
    }

    // 3. Matching the latest dead-end (#25) supersedes #18 and #19 and skips BOTH pruned existingChildren (a1.1 & a1.2)
    const reopened = validateSpawnDiversity({
      run: baseRun,
      parent: { ...baseParent, id: 'a1' },
      activeAgentsInRun: 5,
      existingChildren: [
        {
          id: 'a1.1',
          hypothesis: 'Use static slab pool allocator for request buffers',
          angle: 'Fixed 4KB contiguous slab ring',
          status: 'pruned',
        },
        {
          id: 'a1.2',
          hypothesis: 'Use static slab pool allocator for request buffers',
          angle: 'Adaptive spillover slab pool with 16-request cap',
          status: 'pruned',
        },
      ],
      priorDeadEnds: overlappingDeadEnds,
      children: [
        {
          hypothesis: 'Use static slab pool allocator for request buffers',
          angle: 'Compacting per-worker slab ring',
          override_dead_end_id: 25,
          override_reason: 'Per-worker arena compaction landed in commit abc123',
        },
      ],
    })
    expect(reopened.ok).toBe(true)
    if (reopened.ok) {
      expect(reopened.approvedDeadEndOverrides).toEqual([
        {
          childIndex: 0,
          deadEndId: '25',
          deadEndMessageId: 25,
          targetAgentId: 'a1.2',
          reopenIf: 'Per-worker arena compaction is implemented',
          overrideReason: 'Per-worker arena compaction landed in commit abc123',
        },
      ])
    }

    // 4. An active (non-pruned) existing child with the same hypothesis is STILL blocked even with a valid dead-end override
    const blockedByActiveChild = validateSpawnDiversity({
      run: baseRun,
      parent: { ...baseParent, id: 'a1' },
      activeAgentsInRun: 6,
      existingChildren: [
        {
          id: 'a1.2',
          hypothesis: 'Use static slab pool allocator for request buffers',
          angle: 'Adaptive spillover slab pool with 16-request cap',
          status: 'pruned',
        },
        {
          id: 'a1.3',
          hypothesis: 'Use static slab pool allocator for request buffers',
          angle: 'Compacting per-worker slab ring',
          status: 'running',
        },
      ],
      priorDeadEnds: overlappingDeadEnds,
      children: [
        {
          hypothesis: 'Use static slab pool allocator for request buffers',
          angle: 'Generational compacting slab ring',
          override_dead_end_id: 25,
          override_reason: 'Per-worker arena compaction landed in commit abc123',
        },
      ],
    })
    expect(blockedByActiveChild.ok).toBe(false)
    if (!blockedByActiveChild.ok) {
      expect(blockedByActiveChild.violations?.[0]).toMatchObject({
        kind: 'existing_child_overlap',
        otherAgentId: 'a1.3',
      })
    }

    // 5. Messaged dead-ends take precedence over unmessaged pruned_agent fallbacks, and among unmessaged entries the latest wins
    const unmessagedFallback = validateSpawnDiversity({
      run: baseRun,
      parent: { ...baseParent, id: 'a2' },
      activeAgentsInRun: 4,
      priorDeadEnds: [
        {
          id: 'a1.1',
          hypothesis: 'Use static slab pool allocator for request buffers',
          reopenIf: 'Older unmessaged prune',
          targetAgentId: 'a1.1',
          prunedAgentIds: ['a1.1'],
          source: 'pruned_agent',
        },
        {
          id: 'a1.2',
          hypothesis: 'Use static slab pool allocator for request buffers',
          reopenIf: 'Newer unmessaged prune',
          targetAgentId: 'a1.2',
          prunedAgentIds: ['a1.2'],
          source: 'pruned_agent',
        },
      ],
      children: [
        {
          hypothesis: 'Use static slab pool allocator for request buffers',
          angle: 'Compacting slab ring',
          override_dead_end_id: 'a1.2',
          override_reason: 'Newer unmessaged condition met',
        },
      ],
    })
    expect(unmessagedFallback.ok).toBe(true)
  })

  it('catches paraphrased duplicate hypotheses targeting identical files/mechanisms and surfaces non-blocking warnings without false positives', () => {
    // 1. Paraphrased sibling duplicate targeting the exact same file & mechanism is rejected cleanly
    const paraphrasedSiblings = validateSpawnDiversity({
      run: baseRun,
      parent: baseParent,
      activeAgentsInRun: 3,
      children: [
        {
          hypothesis: 'Fix memory leak in src/auth/session.ts by evicting stale cache entries',
          angle: 'LRU eviction policy on sessionStore',
        },
        {
          hypothesis:
            'Resolve RAM exhaustion in src/auth/session.ts via expiring outdated cached items',
          angle: 'TTL cleanup policy on sessionStore',
        },
      ],
    })
    expect(paraphrasedSiblings.ok).toBe(false)
    if (!paraphrasedSiblings.ok) {
      expect(paraphrasedSiblings.code).toBe('DIVERSITY_VIOLATION')
      expect(paraphrasedSiblings.violations?.[0]?.matchKind).toBe('shared_target_semantic')
      expect(paraphrasedSiblings.violations?.[0]?.sharedTargets).toContain('src/auth/session.ts')
      expect(paraphrasedSiblings.message).toContain('semantic similarity')
      expect(paraphrasedSiblings.message).toContain('src/auth/session.ts')
    }

    // 2. Paraphrased duplicate of a prior #dead-ends entry is also caught
    const paraphrasedDeadEnd = validateSpawnDiversity({
      run: baseRun,
      parent: baseParent,
      activeAgentsInRun: 3,
      priorDeadEnds: [
        {
          id: '19',
          messageId: 19,
          hypothesis: 'Fix memory leak in src/auth/session.ts by evicting stale cache entries',
          angle: 'LRU eviction on sessionStore',
          reopenIf: 'Session TTL contract changes',
          source: 'post_message',
        },
      ],
      children: [
        {
          hypothesis:
            'Resolve RAM exhaustion in src/auth/session.ts by expiring outdated cached items',
          angle: 'TTL sweep on sessionStore',
        },
      ],
    })
    expect(paraphrasedDeadEnd.ok).toBe(false)
    if (!paraphrasedDeadEnd.ok) {
      expect(paraphrasedDeadEnd.code).toBe('DIVERSITY_VIOLATION')
      expect(paraphrasedDeadEnd.violations?.[0]?.kind).toBe('dead_end_overlap')
      expect(paraphrasedDeadEnd.message).toContain('#19')
    }

    // 3. Genuinely distinct mechanisms touching the same file are NOT rejected
    const distinctSameFile = validateSpawnDiversity({
      run: baseRun,
      parent: baseParent,
      activeAgentsInRun: 3,
      children: [
        {
          hypothesis: 'Rewrite src/parser.ts using SIMD AVX2 bitmask structural tape indexing',
          angle: 'Vectorized two-stage bitmask parsing',
        },
        {
          hypothesis: 'Add incremental coroutine backpressure to src/parser.ts',
          angle: 'Bounded async ring buffer with yield checkpoints',
        },
      ],
    })
    expect(distinctSameFile.ok).toBe(true)

    // 4. Borderline semantic overlap succeeds with non-blocking warnings
    const moderateOverlap = validateSpawnDiversity({
      run: baseRun,
      parent: baseParent,
      activeAgentsInRun: 3,
      children: [
        {
          hypothesis: 'Reduce query latency in database planner using covering indexes',
          angle: 'B-tree index-only scans for hot lookups',
        },
        {
          hypothesis: 'Lower query delay in database planner via materialized summaries',
          angle: 'Precomputed rollup tables for dashboard reads',
        },
      ],
    })
    expect(moderateOverlap.ok).toBe(true)
    if (moderateOverlap.ok) {
      expect(moderateOverlap.warnings?.length).toBeGreaterThan(0)
      expect(moderateOverlap.warnings?.[0]?.kind).toBe('sibling_overlap')
    }
  })

  it('exempts a falsifier child from existing_child_overlap and parent_clone against its challenged branch while still guarding duplicate falsifiers', () => {
    const challengedExplorer = {
      id: 'a1',
      hypothesis: 'Fix memory leak in src/auth/session.ts by evicting stale cache entries',
      angle: 'LRU eviction on sessionStore',
      status: 'completed' as const,
    }

    // 1. Falsifier explicitly challenging a1 cites a1's file, symbol, and claim -> allowed cleanly
    const falsifierAgainstExplorer = validateSpawnDiversity({
      run: baseRun,
      parent: { ...baseParent, id: 'a0' },
      activeAgentsInRun: 3,
      existingChildren: [challengedExplorer],
      children: [
        {
          hypothesis:
            'Falsify src/auth/session.ts cache entry eviction claim in sessionStore under concurrent refresh',
          angle: 'Adversarial race repro targeting stale entry eviction in sessionStore',
          kind: 'falsifier',
          challenge_agent_id: 'a1',
        },
      ],
    })
    expect(falsifierAgainstExplorer.ok).toBe(true)
    if (falsifierAgainstExplorer.ok) {
      expect(falsifierAgainstExplorer.warnings).toBeUndefined()
    }

    // 2. Falsifier explicitly challenging its own parent is exempt from parent_clone
    const falsifierAgainstParent = validateSpawnDiversity({
      run: baseRun,
      parent: {
        id: 'a1',
        depth: 1,
        hypothesis: 'Fix memory leak in src/auth/session.ts by evicting stale cache entries',
        angle: 'LRU eviction on sessionStore',
      },
      activeAgentsInRun: 3,
      children: [
        {
          hypothesis: 'Fix memory leak in src/auth/session.ts by evicting stale cache entries',
          angle: 'Adversarial stress repro of LRU eviction on sessionStore',
          kind: 'falsifier',
          challenge_agent_id: 'a1',
        },
      ],
    })
    expect(falsifierAgainstParent.ok).toBe(true)

    // 3. A non-falsifier child with the same overlap against a1 is STILL rejected
    const duplicateExplorer = validateSpawnDiversity({
      run: baseRun,
      parent: { ...baseParent, id: 'a0' },
      activeAgentsInRun: 3,
      existingChildren: [challengedExplorer],
      children: [
        {
          hypothesis:
            'Resolve memory leak in src/auth/session.ts by expiring stale cache entries in sessionStore',
          angle: 'TTL eviction on sessionStore',
          kind: 'explorer',
        },
      ],
    })
    expect(duplicateExplorer.ok).toBe(false)
    if (!duplicateExplorer.ok) {
      expect(duplicateExplorer.code).toBe('DIVERSITY_VIOLATION')
      expect(duplicateExplorer.violations?.[0]?.kind).toBe('existing_child_overlap')
      expect(duplicateExplorer.violations?.[0]?.otherAgentId).toBe('a1')
    }

    // 4. Two duplicate falsifiers targeting the same branch in one batch are STILL rejected as sibling_overlap
    const duplicateFalsifiers = validateSpawnDiversity({
      run: baseRun,
      parent: { ...baseParent, id: 'a0' },
      activeAgentsInRun: 3,
      existingChildren: [challengedExplorer],
      children: [
        {
          hypothesis: 'Falsify sessionStore stale entry eviction race in src/auth/session.ts',
          angle: 'Concurrent refresh race repro',
          kind: 'falsifier',
          challenge_agent_id: 'a1',
        },
        {
          hypothesis: 'Disprove sessionStore stale entry eviction race in src/auth/session.ts',
          angle: 'Parallel refresh race repro',
          kind: 'falsifier',
          challenge_agent_id: 'a1',
        },
      ],
    })
    expect(duplicateFalsifiers.ok).toBe(false)
    if (!duplicateFalsifiers.ok) {
      expect(duplicateFalsifiers.code).toBe('DIVERSITY_VIOLATION')
      expect(duplicateFalsifiers.violations?.[0]?.kind).toBe('sibling_overlap')
    }
  })
})
