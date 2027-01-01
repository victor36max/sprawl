import { afterEach, describe, expect, it } from 'vitest'
import {
  normalizeEliteNiche,
  SprawlStore,
  ISO_UTC_MS_REGEX,
  StoreNotFoundError,
  StoreValidationError,
} from '@/store/index'

const openStores: SprawlStore[] = []

function makeStore(clock?: () => Date): SprawlStore {
  const store = SprawlStore.open(':memory:', clock ? { clock } : {})
  openStores.push(store)
  return store
}

function seedRunAndAgents(store: SprawlStore, runId = 'run-elites-1') {
  const { run, channels } = store.createRun({
    id: runId,
    prompt: 'Optimize ring buffer throughput',
    mode: 'repo',
    workspaceMode: 'worktree',
    rootPath: '/repo',
    baseCommit: 'abc1234',
    branchFactor: 2,
    maxDepth: 2,
    maxAgents: 8,
    maxConcurrent: 4,
  })
  const a0 = store.createAgent({
    id: `${runId}-a0`,
    runId: run.id,
    depth: 0,
    hypothesis: 'Lead coordinator',
    angle: 'Coordinate',
    profileName: 'pi',
    harness: 'pi',
    status: 'running',
    workspacePath: '/repo/wt/a0',
    scopedChannelId: channels.rootScoped.id,
  })
  const a1 = store.createAgent({
    id: `${runId}-a1`,
    runId: run.id,
    parentId: a0.id,
    depth: 1,
    hypothesis: 'Lock-free SPSC ring',
    angle: 'Atomic acquire/release cursors',
    profileName: 'claude-opus',
    harness: 'claude',
    status: 'completed',
    workspacePath: '/repo/wt/a1',
    scopedChannelId: channels.rootScoped.id,
  })
  const a2 = store.createAgent({
    id: `${runId}-a2`,
    runId: run.id,
    parentId: a0.id,
    depth: 1,
    hypothesis: 'SIMD vectorized batching',
    angle: 'AVX2 batch copy',
    profileName: 'codex-high',
    harness: 'codex',
    status: 'completed',
    workspacePath: '/repo/wt/a2',
    scopedChannelId: channels.rootScoped.id,
  })
  const a3 = store.createAgent({
    id: `${runId}-a3`,
    runId: run.id,
    parentId: a0.id,
    depth: 1,
    specialization: 'synthesizer',
    hypothesis: 'Cross over ring + SIMD batching',
    angle: 'Hybrid crossover',
    profileName: 'agy-pro',
    harness: 'agy',
    status: 'completed',
    workspacePath: '/repo/wt/a3',
    scopedChannelId: channels.rootScoped.id,
  })
  return { run, a0, a1, a2, a3 }
}

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
})

describe('store/archive-repo', () => {
  it('normalizes niche labels and validates empty or overlong values', () => {
    expect(normalizeEliteNiche('  Lock-Free-Ring  ')).toBe('lock-free-ring')
    expect(normalizeEliteNiche('SIMD   Vectorized')).toBe('simd vectorized')
    expect(() => normalizeEliteNiche('   ')).toThrow(StoreValidationError)
    expect(() => normalizeEliteNiche('x'.repeat(121))).toThrow(StoreValidationError)
  })

  it('stores distinct niches side-by-side, updates same-agent elites in place, and replaces niche occupants cleanly with lineage', () => {
    let tick = Date.parse('2027-01-01T10:00:00.000Z')
    const store = makeStore(() => {
      const current = new Date(tick)
      tick += 1_000
      return current
    })
    const { run, a1, a2, a3 } = seedRunAndAgents(store)

    // Record two distinct niches from rival harnesses
    const first = store.upsertElite({
      runId: run.id,
      agentId: a1.id,
      niche: 'Lock-Free-Ring',
      summary: 'Single-producer single-consumer ring buffer',
      evidence: '420k ops/s; all 32 unit tests pass',
      score: 420_000,
      snapshotRef: `refs/sprawl/${run.id}/${a1.id}`,
    })
    expect(first.updated).toBe(false)
    expect(first.replaced).toBeNull()
    expect(first.elite.niche).toBe('lock-free-ring')
    expect(first.elite.harness).toBe('claude')
    expect(first.elite.profileName).toBe('claude-opus')
    expect(first.elite.score).toBe(420_000)
    expect(first.elite.parentEliteIds).toEqual([])
    expect(first.elite.createdAt).toMatch(ISO_UTC_MS_REGEX)
    expect(first.elite.updatedAt).toBe(first.elite.createdAt)

    const second = store.upsertElite({
      runId: run.id,
      agentId: a2.id,
      niche: 'simd-vectorized',
      summary: 'Vectorized 8-lane batch processing',
      evidence: '390k ops/s; zero allocs in flamegraph',
      score: 390_000,
      snapshotRef: `refs/sprawl/${run.id}/${a2.id}`,
    })
    expect(second.updated).toBe(false)
    expect(second.replaced).toBeNull()

    // Both niches coexist
    const listed = store.listElites(run.id)
    expect(listed).toHaveLength(2)
    expect(listed.map((e) => e.niche)).toEqual(['simd-vectorized', 'lock-free-ring'])

    // Updating the same (run_id, niche, agent_id) preserves id & createdAt and bumps updatedAt
    const updatedSame = store.upsertElite({
      runId: run.id,
      agentId: a1.id,
      niche: 'lock-free-ring',
      summary: 'SPSC ring buffer with cache-line padding',
      evidence: '485k ops/s; verified with tsan',
      score: 485_000,
      snapshotRef: `refs/sprawl/${run.id}/${a1.id}`,
    })
    expect(updatedSame.updated).toBe(true)
    expect(updatedSame.replaced).toBeNull()
    expect(updatedSame.elite.id).toBe(first.elite.id)
    expect(updatedSame.elite.createdAt).toBe(first.elite.createdAt)
    expect(updatedSame.elite.updatedAt).not.toBe(first.elite.createdAt)
    expect(updatedSame.elite.score).toBe(485_000)

    // Replacing niche with a different crossover agent deletes prior occupant and creates a new elite ID
    const replaced = store.upsertElite({
      runId: run.id,
      agentId: a3.id,
      niche: 'lock-free-ring',
      summary: 'Hybrid padded SPSC ring with SIMD batch drain',
      evidence: '610k ops/s; all stress tests pass',
      score: 610_000,
      snapshotRef: `refs/sprawl/${run.id}/${a3.id}`,
      parentEliteIds: [first.elite.id, second.elite.id, first.elite.id],
    })
    expect(replaced.updated).toBe(false)
    expect(replaced.replaced?.id).toBe(first.elite.id)
    expect(replaced.elite.id).not.toBe(first.elite.id)
    expect(replaced.elite.agentId).toBe(a3.id)
    expect(replaced.elite.harness).toBe('agy')
    expect(replaced.elite.parentEliteIds).toEqual([first.elite.id, second.elite.id])

    // Old elite is no longer in the live table; niche now points to a3
    expect(store.getElite(first.elite.id)).toBeNull()
    expect(store.getEliteByNiche(run.id, 'LOCK-FREE-RING')?.id).toBe(replaced.elite.id)
    expect(store.listElites(run.id)).toHaveLength(2)
    expect(store.listElites(run.id, { niche: 'simd-vectorized' })).toHaveLength(1)
    expect(store.listElites(run.id, { limit: 1 })).toHaveLength(1)
    expect(store.listElites(run.id, { agentId: a3.id }).map((e) => e.id)).toEqual([
      replaced.elite.id,
    ])
    expect(
      store
        .getElitesByIds(run.id, [second.elite.id, replaced.elite.id, 'missing'])
        .map((e) => e.id),
    ).toEqual([second.elite.id, replaced.elite.id])
  })

  it('rejects invalid inputs, cross-run agent mismatches, and self-referential lineage', () => {
    const store = makeStore()
    const run1 = seedRunAndAgents(store, 'run-a')
    const run2 = seedRunAndAgents(store, 'run-b')

    expect(() =>
      store.upsertElite({
        runId: run1.run.id,
        agentId: 'missing-agent',
        niche: 'fast-path',
        summary: 'Summary',
        evidence: 'Evidence',
      }),
    ).toThrow(StoreNotFoundError)

    expect(() =>
      store.upsertElite({
        runId: run1.run.id,
        agentId: run2.a1.id,
        niche: 'fast-path',
        summary: 'Summary',
        evidence: 'Evidence',
      }),
    ).toThrow(StoreValidationError)

    expect(() =>
      store.upsertElite({
        runId: run1.run.id,
        agentId: run1.a1.id,
        niche: 'fast-path',
        summary: '   ',
        evidence: 'Evidence',
      }),
    ).toThrow(StoreValidationError)

    expect(() =>
      store.upsertElite({
        runId: run1.run.id,
        agentId: run1.a1.id,
        niche: 'fast-path',
        summary: 'Summary',
        evidence: '   ',
      }),
    ).toThrow(StoreValidationError)

    expect(() =>
      store.upsertElite({
        runId: run1.run.id,
        agentId: run1.a1.id,
        niche: 'fast-path',
        summary: 'Summary',
        evidence: 'Evidence',
        score: Number.POSITIVE_INFINITY,
      }),
    ).toThrow(StoreValidationError)

    const created = store.upsertElite({
      runId: run1.run.id,
      agentId: run1.a1.id,
      niche: 'fast-path',
      summary: 'Summary',
      evidence: 'Evidence',
    })

    expect(() =>
      store.upsertElite({
        runId: run1.run.id,
        agentId: run1.a1.id,
        niche: 'fast-path',
        summary: 'Updated',
        evidence: 'Updated evidence',
        parentEliteIds: [created.elite.id],
      }),
    ).toThrow(StoreValidationError)

    expect(() => store.listElites(run1.run.id, { limit: 0 })).toThrow(StoreValidationError)
  })

  it('resolves seeded elites for spawned children including historical fallback when superseded', () => {
    const store = makeStore()
    const { run, a0, a1, a2, a3 } = seedRunAndAgents(store)

    const e1 = store.upsertElite({
      runId: run.id,
      agentId: a1.id,
      niche: 'lock-free-ring',
      summary: 'Original lock-free ring',
      evidence: '400k ops/s',
      score: 400_000,
      snapshotRef: `refs/sprawl/${run.id}/${a1.id}`,
    })
    store.appendEvent({
      runId: run.id,
      agentId: a0.id,
      kind: 'elite_recorded',
      payload: {
        eliteId: e1.elite.id,
        agentId: e1.elite.agentId,
        niche: e1.elite.niche,
        harness: e1.elite.harness,
        profileName: e1.elite.profileName,
        summary: e1.elite.summary,
        evidence: e1.elite.evidence,
        score: e1.elite.score,
        snapshotRef: e1.elite.snapshotRef,
        parentEliteIds: [],
      },
    })

    const e2 = store.upsertElite({
      runId: run.id,
      agentId: a2.id,
      niche: 'simd-vectorized',
      summary: 'SIMD batch copy',
      evidence: '380k ops/s',
      score: 380_000,
      snapshotRef: `refs/sprawl/${run.id}/${a2.id}`,
    })

    // Record agent_spawned event with seedEliteIds for a3
    store.appendEvent({
      runId: run.id,
      agentId: a3.id,
      kind: 'agent_spawned',
      payload: {
        agentId: a3.id,
        parentId: a0.id,
        seedEliteIds: [e1.elite.id, e2.elite.id],
      },
    })

    // Supersede e1 in the 'lock-free-ring' niche before a3 launches
    store.upsertElite({
      runId: run.id,
      agentId: a2.id,
      niche: 'lock-free-ring',
      summary: 'Superseded occupant',
      evidence: '450k ops/s',
    })

    expect(store.getElite(e1.elite.id)).toBeNull()
    expect(store.hasEliteInRunHistory(run.id, e1.elite.id)).toBe(true)
    expect(store.hasEliteInRunHistory(run.id, 'elite-nonexistent')).toBe(false)

    const resolved = store.resolveSeededElitesForAgent(run.id, a3.id)
    expect(resolved.map((e) => e.id)).toEqual([e1.elite.id, e2.elite.id])
    expect(resolved[0]?.summary).toBe('Original lock-free ring')
    expect(store.getSeededEliteAgentIdsForAgent(run.id, a3.id)).toEqual([a1.id, a2.id])
  })
})
