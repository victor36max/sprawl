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
        score: 41.2,
      },
      {
        id: 'a1.2',
        parentId: 'a1',
        depth: 1,
        status: 'completed',
        profileName: 'claude-sonnet',
        harness: 'claude',
        hypothesis: 'Arena-allocated statement cache',
        score: 88.5,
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
    expect(tree).toContain('├── a1.1 [pruned] (pi-default) — In-memory LRU only [score: 41.2]')
    expect(tree).toContain(
      '└── a1.2 [completed] (claude-sonnet) — Arena-allocated statement cache [score: 88.5] ★ WINNER',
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

  it('renders a complete native-Markdown SPRAWL_REPORT.md for verified repo runs and writes to disk', async () => {
    const longOutput = `${'ok '.repeat(900)}score=94.2`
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
        agentId: 'a1.2',
        profileName: 'agy-high',
        harness: 'agy',
        model: 'gemini-3-pro',
        hypothesis: 'Precompile parameterized filters and reuse typed buffers',
        angle: 'Zero-allocation hot path',
        summary:
          'Eliminated per-row allocations in filter evaluation, dropping p99 from 31ms to 7.4ms.',
        verifierMode: 'numeric',
        verifierDirection: 'max',
        verifierExitCode: 0,
        verifierScore: 94.2,
        verifierOutput: longOutput,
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
          id: 'a1',
          parentId: null,
          depth: 0,
          status: 'sleeping',
          profileName: 'agy-high',
          harness: 'agy',
          hypothesis: 'Eliminate hot-loop allocations',
        },
        {
          id: 'a1.2',
          parentId: 'a1',
          depth: 1,
          status: 'completed',
          profileName: 'agy-high',
          harness: 'agy',
          model: 'gemini-3-pro',
          hypothesis: 'Precompile parameterized filters',
          score: 94.2,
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
    expect(report).toContain('**Verifier (numeric):** exit code `0`, score `94.2` (max)')
    expect(report).toContain('... (truncated')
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

  it('renders open-ended Critic + Human Gate runs and no-winner runs cleanly', () => {
    const openEndedReport = renderSprawlReport({
      runId: 'run-research-02',
      prompt: 'Design an offline-first sync protocol.',
      mode: 'non-repo',
      rootPath: '/tmp/research',
      status: 'completed',
      startedAt: '2026-12-30T10:00:00.000Z',
      completedAt: '2026-12-30T10:01:00.000Z',
      durationMs: 60_000,
      totalAgents: 2,
      maxDepthReached: 0,
      totalTokensIn: 5_000,
      totalTokensOut: 2_000,
      totalCostUsd: 0.12,
      winner: {
        agentId: 'a1',
        profileName: 'pi-default',
        harness: 'pi',
        hypothesis: 'Hybrid CRDT + causal log',
        summary: 'Proposed a compact causal broadcast design.',
        criticVerdict: 'approved',
        criticFeedback: 'Edge cases around partition healing are addressed.',
        humanDecision: 'accepted',
        artifacts: ['/tmp/out/design.md'],
      },
      findings: [],
      deadEnds: [],
      agents: [],
    })

    expect(openEndedReport).toContain('**Adversarial Critic:** `approved`')
    expect(openEndedReport).toContain('**Human Gate:** `accepted`')
    expect(openEndedReport).toContain('### Critic Notes')
    expect(openEndedReport).toContain('### Exported Artifacts')
    expect(openEndedReport).toContain('_No findings recorded._')
    expect(openEndedReport).toContain('_No dead ends recorded._')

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
  })
})
