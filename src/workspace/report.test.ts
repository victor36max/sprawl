import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  formatDuration,
  renderAgentTree,
  renderSprawlReport,
  writeSprawlReport,
} from '@/workspace/report'
import type { ReportAgentNode, SprawlReportInput } from '@/workspace/types'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('SPRAWL_REPORT.md renderer', () => {
  it('formats durations across millisecond, second, minute, and hour ranges', () => {
    expect(formatDuration(420)).toBe('420ms')
    expect(formatDuration(12_340)).toBe('12.3s')
    expect(formatDuration(125_000)).toBe('2m 5s')
    expect(formatDuration(3_723_000)).toBe('1h 2m 3s')
  })

  it('renders multi-depth ASCII agent trees, winner markers, orphan fallback, and cycle safety', () => {
    const agents: ReportAgentNode[] = [
      {
        id: 'a1',
        parentId: null,
        depth: 0,
        status: 'sleeping',
        profileName: 'agy-high',
        harness: 'agy',
        model: 'gemini-pro',
        hypothesis: 'Cache hot query plans',
      },
      {
        id: 'a1.1',
        parentId: 'a1',
        depth: 1,
        status: 'pruned',
        profileName: 'pi-default',
        harness: 'pi',
        hypothesis: 'In-memory LRU only',
      },
      {
        id: 'a1.2',
        parentId: 'a1',
        depth: 1,
        status: 'completed',
        profileName: 'claude-sonnet',
        harness: 'claude',
        hypothesis: 'Arena-allocated statement cache',
      },
      {
        id: 'a2',
        parentId: null,
        depth: 0,
        status: 'failed',
        profileName: 'codex-default',
        harness: 'codex',
        hypothesis: 'Rewrite parser in SIMD',
      },
      {
        id: 'orphan-1',
        parentId: 'missing-parent',
        depth: 1,
        status: 'completed',
        profileName: 'pi-default',
        harness: 'pi',
        hypothesis: 'Recovered orphan branch',
      },
    ]

    const tree = renderAgentTree(agents, 'a1.2')
    expect(tree).toContain('a1 [sleeping] (agy-high/gemini-pro) — Cache hot query plans')
    expect(tree).toContain('├── a1.1 [pruned] (pi-default) — In-memory LRU only')
    expect(tree).toContain(
      '└── a1.2 [completed] (claude-sonnet) — Arena-allocated statement cache ★ WINNER',
    )
    expect(tree).toContain('a2 [failed] (codex-default) — Rewrite parser in SIMD')
    expect(tree).toContain('orphan-1 [completed] (pi-default) — Recovered orphan branch')

    // Empty agent list
    expect(renderAgentTree([])).toBe('(no agents spawned)')

    // Synthetic cycle should never infinite-loop and still render both nodes
    const cyclic: ReportAgentNode[] = [
      {
        id: 'c1',
        parentId: 'c2',
        depth: 0,
        status: 'failed',
        profileName: 'p1',
        harness: 'pi',
        hypothesis: 'Cycle A',
      },
      {
        id: 'c2',
        parentId: 'c1',
        depth: 1,
        status: 'failed',
        profileName: 'p2',
        harness: 'agy',
        hypothesis: 'Cycle B',
      },
    ]
    const cyclicTree = renderAgentTree(cyclic)
    expect(cyclicTree).toContain('c1')
    expect(cyclicTree).toContain('c2')
  })

  it('renders a complete native-Markdown SPRAWL_REPORT.md for repo runs and writes to disk', async () => {
    const input: SprawlReportInput = {
      runId: 'run-perf-01',
      prompt: 'Reduce p99 query latency below 10ms without regressing correctness.',
      mode: 'repo',
      rootPath: '/workspace/app',
      status: 'completed',
      baseCommit: '0123456789abcdef',
      startedAt: '2026-12-30T10:00:00.000Z',
      completedAt: '2026-12-30T10:15:30.000Z',
      totalAgents: 4,
      maxDepthReached: 1,
      totalTokensIn: 120_500,
      totalTokensOut: 34_200,
      totalCostUsd: 2.3456,
      winner: {
        agentId: 'a0',
        profileName: 'agy-high',
        harness: 'agy',
        model: 'gemini-3-pro',
        hypothesis: 'Precompile parameterized filters and reuse typed buffers',
        angle: 'Zero-allocation hot path',
        summary:
          'Eliminated per-row allocations in filter evaluation, dropping p99 from 31ms to 7.4ms.',
        promotionTarget: 'branch `sprawl/run-perf-01` (deadbeef1234)',
      },
      findings: [
        {
          senderLabel: 'a1',
          agentId: 'a1',
          body: 'Flamegraph shows 64% CPU spent in regex recompilation.',
          createdAt: '2026-12-30T10:04:00.000Z',
        },
      ],
      deadEnds: [
        {
          senderLabel: 'a2',
          agentId: 'a2',
          body: 'Worker-thread sharding added 4ms IPC overhead per query.',
        },
      ],
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          status: 'completed',
          profileName: 'agy-high',
          harness: 'agy',
          model: 'gemini-3-pro',
          hypothesis: 'Lead orchestrator',
        },
        {
          id: 'a1',
          parentId: 'a0',
          depth: 1,
          status: 'completed',
          profileName: 'agy-high',
          harness: 'agy',
          hypothesis: 'Precompile parameterized filters',
        },
      ],
    }

    const report = renderSprawlReport(input)
    expect(report).toContain('# SPRAWL Report — `run-perf-01`')
    expect(report).toContain('## Run Summary')
    expect(report).toContain('| Base Commit | `0123456789abcdef` |')
    expect(report).toContain('| Duration | 15m 30s |')
    expect(report).toContain('120,500 / 34,200 / 154,700')
    expect(report).toContain('$2.3456')
    expect(report).toContain('## Winning Solution')
    expect(report).toContain('branch `sprawl/run-perf-01` (deadbeef1234)')
    expect(report).toContain('## Key Findings (`#findings`)')
    expect(report).toContain('Flamegraph shows 64% CPU')
    expect(report).toContain('## Dead Ends & Pruned Branches (`#dead-ends`)')
    expect(report).toContain('Worker-thread sharding added 4ms')
    expect(report).toContain('## Agent Tree Overview')
    expect(report).toContain('★ WINNER')

    const tempDir = await mkdtemp(join(tmpdir(), 'sprawl-report-test-'))
    tempDirs.push(tempDir)
    const reportPath = join(tempDir, 'nested', 'SPRAWL_REPORT.md')
    await writeSprawlReport(reportPath, input)
    expect(await readFile(reportPath, 'utf8')).toBe(report)
  })

  it('renders non-repo artifact exports and no-winner runs cleanly', () => {
    const nonRepoReport = renderSprawlReport({
      runId: 'run-research-02',
      prompt: 'Design an offline-first sync protocol.',
      mode: 'non-repo',
      rootPath: '/tmp/research',
      status: 'completed',
      startedAt: '2026-12-30T10:00:00.000Z',
      completedAt: '2026-12-30T10:01:00.000Z',
      durationMs: 60_000,
      totalAgents: 2,
      maxDepthReached: 1,
      totalTokensIn: 5_000,
      totalTokensOut: 2_000,
      totalCostUsd: 0.12,
      winner: {
        agentId: 'a0',
        profileName: 'pi-default',
        harness: 'pi',
        hypothesis: 'Hybrid CRDT + causal log',
        summary: 'Proposed a compact causal broadcast design.',
        artifacts: ['/tmp/out/design.md'],
        composedFrom: ['a1', 'a2'],
      },
      findings: [],
      deadEnds: [],
      agents: [],
    })

    expect(nonRepoReport).toContain('**Branch Provenance:** Composed: a1 + a2')
    expect(nonRepoReport).toContain('### Exported Artifacts')
    expect(nonRepoReport).toContain('/tmp/out/design.md')
    expect(nonRepoReport).toContain('_No findings recorded._')
    expect(nonRepoReport).toContain('_No dead ends recorded._')

    const noWinnerReport = renderSprawlReport({
      runId: 'run-empty',
      prompt: 'Unsolved run',
      mode: 'non-repo',
      rootPath: '/tmp/research',
      status: 'failed',
      startedAt: 'invalid',
      completedAt: 'invalid',
      totalAgents: 0,
      maxDepthReached: 0,
      totalTokensIn: 0,
      totalTokensOut: 0,
      totalCostUsd: 0,
      winner: null,
      findings: [],
      deadEnds: [],
      agents: [],
    })

    expect(noWinnerReport).toContain('_No winning solution was selected before the run ended._')
    expect(noWinnerReport).toContain('| Duration | 0ms |')
    expect(noWinnerReport).not.toContain('## Elite Archive')
  })

  it('includes an Elite Archive table in SPRAWL_REPORT.md when elites exist and omits it when empty', () => {
    const baseInput: SprawlReportInput = {
      runId: 'run-elites-report',
      prompt: 'Optimize ring buffer throughput',
      mode: 'repo',
      workspaceMode: 'worktree',
      rootPath: '/workspace/app',
      status: 'completed',
      baseCommit: '0123456789abcdef',
      startedAt: '2027-01-01T10:00:00.000Z',
      completedAt: '2027-01-01T10:05:00.000Z',
      totalAgents: 3,
      maxDepthReached: 1,
      totalTokensIn: 10_000,
      totalTokensOut: 4_000,
      totalCostUsd: 0.45,
      winner: null,
      findings: [],
      deadEnds: [],
      agents: [],
    }

    expect(renderSprawlReport({ ...baseInput, elites: [] })).not.toContain('## Elite Archive')

    const withElites = renderSprawlReport({
      ...baseInput,
      elites: [
        {
          id: 'elite-aaaaaaaa',
          niche: 'lock-free-ring',
          agentId: 'a1',
          harness: 'claude',
          profileName: 'claude-opus',
          summary: 'Cache-padded ring | zero locks',
          evidence: '420k ops/s; 18/18 tests pass',
          score: 420_000,
          snapshotRef: 'refs/sprawl/run-elites-report/a1',
          parentEliteIds: [],
        },
        {
          id: 'elite-bbbbbbbb',
          niche: 'hybrid-simd-ring',
          agentId: 'a3',
          harness: 'agy',
          profileName: 'agy-pro',
          summary: 'Crossover ring + SIMD drain',
          evidence: '640k ops/s; stress pass',
          score: null,
          snapshotRef: 'refs/sprawl/run-elites-report/a3',
          parentEliteIds: ['elite-aaaaaaaa', 'elite-cccccccc'],
        },
      ],
    })

    expect(withElites).toContain('## Elite Archive')
    expect(withElites).toContain(
      '| Niche | Elite ID | Branch | Profile | Score | Lineage | Snapshot | Summary | Evidence |',
    )
    expect(withElites).toContain(
      '| `lock-free-ring` | `elite-aaaaaaaa` | `a1` | claude-opus (claude) | `420000` | — | `refs/sprawl/run-elites-report/a1` | Cache-padded ring \\| zero locks | 420k ops/s; 18/18 tests pass |',
    )
    expect(withElites).toContain(
      '| `hybrid-simd-ring` | `elite-bbbbbbbb` | `a3` | agy-pro (agy) | — | `elite-aaaaaaaa` + `elite-cccccccc` | `refs/sprawl/run-elites-report/a3` | Crossover ring + SIMD drain | 640k ops/s; stress pass |',
    )
  })

  it('renders Promoted from provenance (standalone and combined with Composed) and marks promoted branch in Agent Tree', () => {
    const baseAgents = [
      {
        id: 'a0',
        parentId: null,
        depth: 0,
        status: 'completed',
        profileName: 'agy',
        harness: 'agy',
        hypothesis: 'Lead',
      },
      {
        id: 'a1',
        parentId: 'a0',
        depth: 1,
        status: 'completed',
        profileName: 'claude',
        harness: 'claude',
        hypothesis: 'Explorer fix',
      },
      {
        id: 'a2',
        parentId: 'a0',
        depth: 1,
        status: 'completed',
        profileName: 'codex',
        harness: 'codex',
        hypothesis: 'Synthesizer branch',
      },
    ]

    const promotedOnly = renderSprawlReport({
      runId: 'run-promoted',
      prompt: 'Fix race',
      mode: 'repo',
      workspaceMode: 'worktree',
      rootPath: '/repo',
      status: 'completed',
      startedAt: '2027-01-01T10:00:00.000Z',
      completedAt: '2027-01-01T10:02:00.000Z',
      totalAgents: 3,
      maxDepthReached: 1,
      totalTokensIn: 100,
      totalTokensOut: 50,
      totalCostUsd: 0.01,
      winner: {
        agentId: 'a0',
        profileName: 'agy',
        harness: 'agy',
        hypothesis: 'Lead',
        summary: 'Verified a2 directly.',
        promotedFrom: 'a2',
      },
      findings: [],
      deadEnds: [],
      agents: baseAgents,
    })
    expect(promotedOnly).toContain('- **Branch Provenance:** Promoted from: a2')
    expect(promotedOnly).toContain('a2 [completed] (codex) — Synthesizer branch ★ WINNER')

    const combined = renderSprawlReport({
      runId: 'run-promoted-composed',
      prompt: 'Fix race',
      mode: 'repo',
      workspaceMode: 'worktree',
      rootPath: '/repo',
      status: 'completed',
      startedAt: '2027-01-01T10:00:00.000Z',
      completedAt: '2027-01-01T10:02:00.000Z',
      totalAgents: 3,
      maxDepthReached: 1,
      totalTokensIn: 100,
      totalTokensOut: 50,
      totalCostUsd: 0.01,
      winner: {
        agentId: 'a0',
        profileName: 'agy',
        harness: 'agy',
        hypothesis: 'Lead',
        summary: 'Verified Synthesizer a2.',
        promotedFrom: 'a2',
        composedFrom: ['a1', 'a3'],
      },
      findings: [],
      deadEnds: [],
      agents: baseAgents,
    })
    expect(combined).toContain('- **Branch Provenance:** Promoted from: a2 · Composed: a1 + a3')
  })
})
