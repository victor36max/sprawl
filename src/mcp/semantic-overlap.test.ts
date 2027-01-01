import { describe, expect, it } from 'vitest'
import {
  assessSemanticPairOverlap,
  canonicalizeSemanticToken,
  extractKeyTargets,
  stemSemanticToken,
  tokenizeForSemanticSimilarity,
} from '@/mcp/semantic-overlap'

describe('mcp/semantic-overlap', () => {
  it('stems morphology and canonicalizes engineering synonyms deterministically', () => {
    expect(stemSemanticToken('caching')).toBe('cach')
    expect(stemSemanticToken('cache')).toBe('cach')
    expect(stemSemanticToken('allocations')).toBe('allocat')
    expect(stemSemanticToken('allocated')).toBe('allocat')
    expect(stemSemanticToken('evicting')).toBe('evict')
    expect(stemSemanticToken('evicted')).toBe('evict')
    expect(stemSemanticToken('running')).toBe('run')

    expect(canonicalizeSemanticToken('RAM')).toBe('memory')
    expect(canonicalizeSemanticToken('memory')).toBe('memory')
    expect(canonicalizeSemanticToken('resolve')).toBe('fix')
    expect(canonicalizeSemanticToken('repair')).toBe('fix')
    expect(canonicalizeSemanticToken('expiring')).toBe('evict')
    expect(canonicalizeSemanticToken('evicting')).toBe('evict')
    expect(canonicalizeSemanticToken('outdated')).toBe('stale')
    expect(canonicalizeSemanticToken('cached')).toBe('cache')
  })

  it('extracts file paths, backticked identifiers, camelCase/PascalCase, and snake_case targets', () => {
    const targets = extractKeyTargets(
      'Fix leak in ./src/auth/session.ts inside `sessionStore` via SessionManager and max_entries check',
    )
    expect(targets.has('src/auth/session.ts')).toBe(true)
    expect(targets.has('sessionstore')).toBe(true)
    expect(targets.has('sessionmanager')).toBe(true)
    expect(targets.has('max_entries')).toBe(true)
  })

  it('tokenizes text with optional file path stripping for mechanism comparison', () => {
    const withPath = tokenizeForSemanticSimilarity(
      'Rewrite src/parser.ts using SIMD AVX2 structural scanning',
    )
    expect(withPath.has('src')).toBe(true)
    expect(withPath.has('simd')).toBe(true)

    const withoutPath = tokenizeForSemanticSimilarity(
      'Rewrite src/parser.ts using SIMD AVX2 structural scanning',
      { excludeFilePaths: true },
    )
    expect(withoutPath.has('src')).toBe(false)
    expect(withoutPath.has('simd')).toBe(true)
    expect(withoutPath.has('avx2')).toBe(true)
  })

  it('rejects paraphrased duplicate hypotheses targeting identical files and mechanisms', () => {
    const assessment = assessSemanticPairOverlap(
      {
        hypothesis: 'Fix memory leak in src/auth/session.ts by evicting stale cache entries',
        angle: 'LRU eviction on sessionStore',
      },
      {
        hypothesis:
          'Resolve RAM exhaustion in src/auth/session.ts via expiring outdated cached items',
        angle: 'TTL cleanup on sessionStore',
      },
    )

    expect(assessment).not.toBeNull()
    expect(assessment?.level).toBe('reject')
    expect(assessment?.matchKind).toBe('shared_target_semantic')
    expect(assessment?.sharedTargets).toContain('src/auth/session.ts')
    expect(assessment?.sharedTargets).toContain('sessionstore')
  })

  it('rejects paraphrased duplicates even when no file path is mentioned', () => {
    const assessment = assessSemanticPairOverlap(
      {
        hypothesis: 'Fix memory leak by evicting stale cached entries',
        angle: 'Bound heap growth with LRU sweep',
      },
      {
        hypothesis: 'Resolve RAM exhaustion by expiring outdated memoized items',
        angle: 'Shrink heap bloat via TTL purge',
      },
    )

    expect(assessment).not.toBeNull()
    expect(assessment?.level).toBe('reject')
    expect(assessment?.matchKind).toBe('semantic')
  })

  it('avoids false positives for genuinely distinct mechanisms touching the same file', () => {
    const assessment = assessSemanticPairOverlap(
      {
        hypothesis: 'Rewrite src/parser.ts using SIMD AVX2 bitmask structural tape indexing',
        angle: 'Vectorized two-stage bitmask parsing',
      },
      {
        hypothesis: 'Add incremental coroutine backpressure to src/parser.ts',
        angle: 'Bounded async ring buffer with yield checkpoints',
      },
    )

    expect(assessment).toBeNull()
  })

  it('excludes shared multi-word camelCase, PascalCase, and snake_case identifiers from mechanism similarity so distinct approaches on the same symbol do not falsely warn or reject', () => {
    const camelCaseDistinct = assessSemanticPairOverlap(
      {
        hypothesis: 'Speed up validateSpawnDiversity with radix prefix trie',
        angle: 'Precomputed bitset index',
      },
      {
        hypothesis: 'Harden validateSpawnDiversity with deadline watchdog',
        angle: 'Abortable timeout guard',
      },
    )
    expect(camelCaseDistinct).toBeNull()

    const pascalAndBacktickDistinct = assessSemanticPairOverlap(
      {
        hypothesis: 'Memoize `ReconcileStoreEvents` via bounded LRU table',
        angle: 'Per-run hash lookup',
      },
      {
        hypothesis: 'Shard ReconcileStoreEvents across worker lanes',
        angle: 'Consistent ring partitioning',
      },
    )
    expect(pascalAndBacktickDistinct).toBeNull()

    const snakeCaseDistinct = assessSemanticPairOverlap(
      {
        hypothesis: 'Compress build_pruned_dead_end_metadata with zstd frames',
        angle: 'Binary payload framing',
      },
      {
        hypothesis: 'Sign build_pruned_dead_end_metadata with ed25519 digests',
        angle: 'Cryptographic provenance proof',
      },
    )
    expect(snakeCaseDistinct).toBeNull()

    // Genuine paraphrased duplicates targeting the same multi-word symbol are still rejected
    const sameSymbolParaphrase = assessSemanticPairOverlap(
      {
        hypothesis: 'Fix memory leak in validateSpawnDiversity by evicting stale cache entries',
        angle: 'LRU sweep',
      },
      {
        hypothesis:
          'Resolve RAM exhaustion in validateSpawnDiversity via expiring old cached items',
        angle: 'TTL purge',
      },
    )
    expect(sameSymbolParaphrase?.level).toBe('reject')
    expect(sameSymbolParaphrase?.matchKind).toBe('shared_target_semantic')
    expect(sameSymbolParaphrase?.sharedTargets).toContain('validatespawndiversity')
  })

  it('emits a non-blocking warning for moderate semantic overlap below the rejection threshold', () => {
    const assessment = assessSemanticPairOverlap(
      {
        hypothesis: 'Reduce query latency in database planner using covering indexes',
        angle: 'B-tree index-only scans for hot lookups',
      },
      {
        hypothesis: 'Lower query delay in database planner via materialized summaries',
        angle: 'Precomputed rollup tables for dashboard reads',
      },
    )

    expect(assessment).not.toBeNull()
    expect(assessment?.level).toBe('warn')
  })
})
