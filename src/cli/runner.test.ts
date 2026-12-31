import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { runCli } from '@/cli'
import { generateRunId, mergeResumedRunConfig } from '@/cli/runner'
import type { TuiOrchestratorBridge } from '@/cli/tui-bridge'
import type { ResolvedRunConfig } from '@/config/index'
import type { OrchestratorEvent, SwarmOrchestrator } from '@/orchestrator/index'
import { resolveRunDirectory, SprawlStore, type RunRecord } from '@/store/index'
import { VirtualTerminal } from '@/tui/index'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(repoDir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@sprawl.local'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Sprawl Test'], { cwd: repoDir })
}

function writeExecutableScript(filePath: string, content: string): void {
  writeFileSync(filePath, content, 'utf8')
  chmodSync(filePath, 0o755)
}

function writeProjectConfig(projectDir: string, config: Record<string, unknown>): void {
  mkdirSync(join(projectDir, '.sprawl'), { recursive: true })
  writeFileSync(join(projectDir, '.sprawl', 'config.json'), JSON.stringify(config, null, 2), 'utf8')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('CLI runner helpers', () => {
  it('generates safe run IDs and merges resumed run config with CLI overrides', () => {
    const id = generateRunId(new Date('2026-12-30T14:05:09.000Z'))
    expect(id).toMatch(/^run-20261230-140509-[0-9a-f]{4}$/)

    const existingRun: RunRecord = {
      id: 'run-prev',
      prompt: 'Tune parser',
      mode: 'repo',
      workspaceMode: 'worktree',
      rootPath: '/tmp/repo',
      baseCommit: 'abc123',
      status: 'running',
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 12,
      maxConcurrent: 4,
      verifyCmd: 'node score.js',
      verifyMode: 'numeric',
      verifyDirection: 'max',
      targetScore: 90,
      winnerProposalId: null,
      config: { sandbox: true, output: './out' },
      createdAt: '2026-12-30T10:00:00.000Z',
      updatedAt: '2026-12-30T10:00:00.000Z',
    }

    const baseConfig: ResolvedRunConfig = {
      branchFactor: 3,
      leadFraming: true,
      maxDepth: 3,
      maxAgents: 20,
      maxConcurrent: 6,
      verifyMode: 'pass-fail',
      direction: 'max',
      workspaceMode: 'auto',
      theme: 'auto',
      sandbox: false,
      headless: false,
      profiles: {},
      pool: {
        source: 'auto-detect',
        profiles: [{ name: 'shell-a', harness: 'shell', command: 'echo' }],
        allProfiles: { 'shell-a': { name: 'shell-a', harness: 'shell', command: 'echo' } },
      },
      sources: {},
    }

    const merged = mergeResumedRunConfig(existingRun, baseConfig, {
      targetScore: 95,
      headless: true,
    })
    expect(merged.verify).toBe('node score.js')
    expect(merged.verifyMode).toBe('numeric')
    expect(merged.targetScore).toBe(95)
    expect(merged.maxConcurrent).toBe(4)
    expect(merged.sandbox).toBe(true)
    expect(merged.headless).toBe(true)
    expect(merged.output).toBe('./out')

    // Switching verifyMode from numeric to pass-fail clears stale persisted targetScore
    const switchedToPassFail = mergeResumedRunConfig(existingRun, baseConfig, {
      verifyMode: 'pass-fail',
    })
    expect(switchedToPassFail.verifyMode).toBe('pass-fail')
    expect(switchedToPassFail.targetScore).toBeUndefined()

    // Explicit null sentinels in persisted run.config keep cleared maxTimeMs/maxCost cleared instead of falling back to disk config
    const clearedCapsRun: RunRecord = {
      ...existingRun,
      config: { sandbox: true, maxTimeMs: null, maxCost: null },
    }
    const baseConfigWithCaps: ResolvedRunConfig = {
      ...baseConfig,
      maxTimeMs: 3_600_000,
      maxCost: 25,
    }
    const resumedCleared = mergeResumedRunConfig(clearedCapsRun, baseConfigWithCaps, {})
    expect(resumedCleared.maxTimeMs).toBeUndefined()
    expect(resumedCleared.maxCost).toBeUndefined()

    // Explicit CLI overrides still supersede persisted null sentinels
    const resumedOverridden = mergeResumedRunConfig(clearedCapsRun, baseConfigWithCaps, {
      maxTimeMs: 900_000,
      maxCost: 10,
    })
    expect(resumedOverridden.maxTimeMs).toBe(900_000)
    expect(resumedOverridden.maxCost).toBe(10)
  })
})

describe('v1 E2E acceptance suite', () => {
  it('completes Scenario 1: git repo numeric optimization with worktrees, #findings cross-pollination, recursive expansion, branch promotion, and SPRAWL_REPORT.md', async () => {
    const tempRoot = makeTempDir('sprawl-e2e-repo-')
    const homeDir = join(tempRoot, 'home')
    const repoDir = join(tempRoot, 'repo')
    const scriptsDir = join(tempRoot, 'scripts')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(scriptsDir, { recursive: true })

    initGitRepo(repoDir)
    writeFileSync(join(repoDir, 'algorithm.js'), 'export const score = 40\n', 'utf8')
    writeFileSync(
      join(repoDir, 'score.js'),
      `import { score } from './algorithm.js'\nconsole.log(JSON.stringify({ score }))\n`,
      'utf8',
    )
    writeFileSync(join(repoDir, 'package.json'), '{"type":"module"}\n', 'utf8')
    writeFileSync(join(repoDir, '.gitignore'), '.sprawl/\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'initial baseline'], { cwd: repoDir })

    const agentScriptPath = join(scriptsDir, 'fake-opt-agent.mjs')
    writeExecutableScript(
      agentScriptPath,
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const prompt = readFileSync(0, 'utf8')
const agentId = process.env.SPRAWL_AGENT_ID || ''
const workspace = process.env.SPRAWL_WORKSPACE_PATH || process.cwd()

function ctl(args) {
  return execFileSync('sprawl-ctl', args, { encoding: 'utf8', env: process.env })
}

if (agentId === 'a1') {
  if (!existsSync(join(workspace, '.a1-done'))) {
    writeFileSync(join(workspace, 'algorithm.js'), 'export const score = 65\\n', 'utf8')
    writeFileSync(join(workspace, '.a1-done'), '1', 'utf8')
    ctl([
      'post-message',
      '--channel',
      'findings',
      '--body',
      'Vectorized prefetch raised score from 40 to 65; SIMD unrolling can reach 98.',
    ])
    ctl([
      'propose-solution',
      '--summary',
      'Vectorized prefetch optimization (score 65)',
    ])
    console.log(JSON.stringify({ type: 'usage', tokensIn: 300, tokensOut: 120, costUsd: 0.005 }))
    console.log(JSON.stringify({ type: 'text', text: 'Posted #findings and submitted score 65.' }))
  }
} else if (agentId === 'a2') {
  if (!existsSync(join(workspace, '.a2-expanded'))) {
    let readyToExpand =
      prompt.includes('Vectorized prefetch') && prompt.includes('New best score: 65')
    const deadline = Date.now() + 15_000
    while (!readyToExpand && Date.now() < deadline) {
      const allMessagesRaw = ctl(['read-messages', '--all', '--json'])
      if (
        allMessagesRaw.includes('Vectorized prefetch') &&
        allMessagesRaw.includes('New best score: 65')
      ) {
        readyToExpand = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 120))
    }
    if (readyToExpand) {
      writeFileSync(join(workspace, 'prefetch.txt'), 'inherited-from-a2\\n', 'utf8')
      writeFileSync(join(workspace, '.a2-expanded'), '1', 'utf8')
      ctl([
        'spawn-children',
        '--children',
        JSON.stringify([
          {
            hypothesis: 'SIMD unrolled inner loop compounding vectorized prefetch',
            angle: 'simd-loop-unrolling',
          },
          {
            hypothesis: 'Cache-tiled memory accumulator layout',
            angle: 'cache-tiling',
          },
        ]),
      ])
      console.log(JSON.stringify({ type: 'text', text: 'Expanded into specialist children after reading #findings.' }))
    } else {
      console.log(JSON.stringify({ type: 'text', text: 'Waiting for #findings breakthrough.' }))
    }
  } else {
    console.log(JSON.stringify({ type: 'text', text: 'Waiting for #findings breakthrough.' }))
  }
} else if (agentId === 'a2.1') {
  if (!existsSync(join(workspace, 'prefetch.txt'))) {
    console.error('Expected parent worktree snapshot file prefetch.txt to exist')
    process.exit(1)
  }
  writeFileSync(join(workspace, 'algorithm.js'), 'export const score = 98\\n', 'utf8')
  ctl([
    'post-message',
    '--channel',
    'findings',
    '--body',
    'SIMD unrolled loop combined with prefetch achieved score 98.',
  ])
  ctl([
    'propose-solution',
    '--summary',
    'SIMD unrolled prefetch solution achieving score 98',
  ])
  console.log(JSON.stringify({ type: 'usage', tokensIn: 500, tokensOut: 200, costUsd: 0.008 }))
  console.log(JSON.stringify({ type: 'text', text: 'Proposed winning score 98.' }))
} else if (agentId === 'a2.2') {
  ctl([
    'post-message',
    '--channel',
    'dead-ends',
    '--body',
    'Cache-tiled accumulator overflowed L1 cache on small batches.',
  ])
  console.log(JSON.stringify({ type: 'text', text: 'Recorded dead-end.' }))
}
`,
    )

    writeProjectConfig(repoDir, {
      defaultPool: ['worker-fast', 'worker-deep'],
      profiles: {
        'worker-fast': { harness: 'shell', command: agentScriptPath },
        'worker-deep': { harness: 'shell', command: agentScriptPath },
      },
    })

    const runId = 'run-e2e-repo'
    const result = await runCli(
      [
        'run',
        'Optimize algorithm.js throughput to >= 95',
        '-n',
        '2',
        '--max-depth',
        '2',
        '--max-agents',
        '6',
        '--max-concurrent',
        '3',
        '--verify',
        `"${process.execPath}" score.js`,
        '--verify-mode',
        'numeric',
        '--direction',
        'max',
        '--target-score',
        '95',
        '--headless',
      ],
      {
        cwd: repoDir,
        homeDir,
        runIdFactory: () => runId,
        watchdog: { intervalMs: 100 },
      },
    )

    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)

    const ndjsonEvents = result.stdout
      .trim()
      .split('\n')
      .map((line) => z.record(z.string(), z.unknown()).parse(JSON.parse(line)))

    const eventKinds = ndjsonEvents.map((e) => e['event'])
    expect(eventKinds).toContain('run_started')
    expect(eventKinds).toContain('agent_spawned')
    expect(eventKinds).toContain('message_posted')
    expect(eventKinds).toContain('proposal_evaluated')
    expect(eventKinds).toContain('score_improved')
    expect(eventKinds[eventKinds.length - 1]).toBe('run_completed')

    const scoreEvents = ndjsonEvents.filter((e) => e['event'] === 'score_improved')
    expect(scoreEvents.map((e) => e['score'])).toEqual([65, 98])

    const completed = ndjsonEvents[ndjsonEvents.length - 1]!
    expect(completed['outcome']).toBe('solved')
    expect(completed['winnerAgentId']).toBe('a2.1')
    expect(completed['score']).toBe(98)
    expect(completed['promotionTarget']).toBe(`branch sprawl/${runId}`)

    // Original user working tree MUST remain completely untouched (still baseline score 40).
    expect(readFileSync(join(repoDir, 'algorithm.js'), 'utf8')).toContain('score = 40')

    // Promoted branch contains the winning code AND inherited parent snapshot artifact.
    const branchAlgorithm = execFileSync('git', ['show', `sprawl/${runId}:algorithm.js`], {
      cwd: repoDir,
      encoding: 'utf8',
    })
    expect(branchAlgorithm).toContain('score = 98')

    const branchPrefetch = execFileSync('git', ['show', `sprawl/${runId}:prefetch.txt`], {
      cwd: repoDir,
      encoding: 'utf8',
    })
    expect(branchPrefetch).toContain('inherited-from-a2')

    // Verify winner.patch and SPRAWL_REPORT.md exist with required sections.
    const resultDir = join(repoDir, '.sprawl', 'runs', runId, 'result')
    expect(existsSync(join(resultDir, 'winner.patch'))).toBe(true)
    const reportText = readFileSync(join(resultDir, 'SPRAWL_REPORT.md'), 'utf8')
    expect(reportText).toContain('## Run Summary')
    expect(reportText).toContain('## Winning Solution')
    expect(reportText).toContain('`a2.1`')
    expect(reportText).toContain('score `98`')
    expect(reportText).toContain('Vectorized prefetch')
    expect(reportText).toContain('## Agent Tree Overview')

    // Verify `sprawl status` and `sprawl inspect` against persisted SQLite state.
    const statusRes = await runCli(['status', runId, '--json'], { cwd: repoDir, homeDir })
    expect(statusRes.exitCode).toBe(0)
    const statusJson = z
      .object({
        run: z.object({ status: z.string(), bestScore: z.number().nullable() }),
        winnerProposal: z.object({ agentId: z.string(), verifierScore: z.number().nullable() }),
      })
      .parse(JSON.parse(statusRes.stdout))
    expect(statusJson.run.status).toBe('completed')
    expect(statusJson.run.bestScore).toBe(98)
    expect(statusJson.winnerProposal.agentId).toBe('a2.1')
    expect(statusJson.winnerProposal.verifierScore).toBe(98)

    const inspectRes = await runCli(['inspect', runId, '--channel', 'findings', '--json'], {
      cwd: repoDir,
      homeDir,
    })
    expect(inspectRes.exitCode).toBe(0)
    const inspectJson = z
      .object({ messages: z.array(z.object({ body: z.string() })) })
      .parse(JSON.parse(inspectRes.stdout))
    expect(inspectJson.messages.some((m) => m.body.includes('Vectorized prefetch'))).toBe(true)
  }, 30_000)

  it('completes Scenario 2: repo-less open-ended research with sandboxes, shared artifacts, Adversarial Critic rejection -> fix -> approval, Human Gate [s]teer -> [e]xpand -> [a]ccept via ExposureRecordTui, and clean artifact export', async () => {
    const tempRoot = makeTempDir('sprawl-e2e-nonrepo-')
    const homeDir = join(tempRoot, 'home')
    const workDir = join(tempRoot, 'research')
    const outputDir = join(tempRoot, 'exported-output')
    const scriptsDir = join(tempRoot, 'scripts')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    mkdirSync(scriptsDir, { recursive: true })

    writeFileSync(
      join(workDir, 'brief-input.txt'),
      'Analyze multi-region edge caching trade-offs.\n',
      'utf8',
    )

    const workerScriptPath = join(scriptsDir, 'fake-research-worker.mjs')
    writeExecutableScript(
      workerScriptPath,
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const prompt = readFileSync(0, 'utf8')
const agentId = process.env.SPRAWL_AGENT_ID || ''
const workspace = process.env.SPRAWL_WORKSPACE_PATH || process.cwd()
const sharedDir = process.env.SPRAWL_SHARED_DIR || ''

function ctl(args) {
  return execFileSync('sprawl-ctl', args, { encoding: 'utf8', env: process.env })
}

if (agentId === 'a1') {
  if (!existsSync(join(workspace, 'brief-input.txt'))) {
    console.error('Seeded brief-input.txt missing in sandbox')
    process.exit(1)
  }

  const stageFile = join(workspace, '.stage')
  const stage = existsSync(stageFile) ? Number(readFileSync(stageFile, 'utf8').trim()) : 0

  if (stage === 0) {
    mkdirSync(sharedDir, { recursive: true })
    writeFileSync(join(sharedDir, 'notes.md'), '# Shared Benchmarks\\n- p99 hit latency: 11ms\\n', 'utf8')
    writeFileSync(join(workspace, 'draft.md'), '# Edge Caching Draft v1\\nInitial findings only.\\n', 'utf8')
    writeFileSync(stageFile, '1', 'utf8')
    ctl([
      'post-message',
      '--channel',
      'findings',
      '--body',
      'Regional PoP hit ratio reaches 92% with stale-while-revalidate.',
    ])
    ctl([
      'propose-solution',
      '--summary',
      'Initial edge caching draft v1',
      '--artifacts',
      'draft.md',
    ])
  } else if (stage === 1 && prompt.includes('Missing risk analysis')) {
    writeFileSync(
      join(workspace, 'draft.md'),
      '# Edge Caching Draft v2\\n## Risk Analysis\\nMitigates thundering herd via request coalescing.\\n',
      'utf8',
    )
    writeFileSync(stageFile, '2', 'utf8')
    ctl([
      'propose-solution',
      '--summary',
      'Edge caching report v2 with risk analysis',
      '--artifacts',
      'draft.md',
    ])
  } else if (stage === 2 && prompt.includes('Include executive summary')) {
    writeFileSync(
      join(workspace, 'draft.md'),
      '# Edge Caching Draft v3\\n## Executive Summary\\nAdopt SWR + request coalescing.\\n## Risk Analysis\\nMitigates thundering herd.\\n',
      'utf8',
    )
    writeFileSync(stageFile, '3', 'utf8')
    ctl([
      'propose-solution',
      '--summary',
      'Edge caching report v3 with risk analysis and executive summary',
      '--artifacts',
      'draft.md',
    ])
  }
} else if (agentId === 'a2') {
  if (!existsSync(join(workspace, '.a2-done'))) {
    writeFileSync(join(workspace, '.a2-done'), '1', 'utf8')
    ctl([
      'post-message',
      '--channel',
      'dead-ends',
      '--body',
      'Static global TTL invalidation causes cross-region cache stampedes.',
    ])
  }
} else if (agentId === 'a1.1') {
  if (!existsSync(join(workspace, 'draft.md'))) {
    console.error('Expected child sandbox to inherit draft.md from a1')
    process.exit(1)
  }
  const sharedNotes = readFileSync(join(sharedDir, 'notes.md'), 'utf8')
  writeFileSync(
    join(workspace, 'final-analysis.md'),
    '# Final Edge Caching Architecture\\n## Executive Summary\\nAdopt SWR + coalescing.\\n## Risk Analysis\\nHandles origin failover.\\n' + sharedNotes,
    'utf8',
  )
  ctl([
    'post-message',
    '--channel',
    'findings',
    '--body',
    'Final synthesis combines regional failover and shared benchmarks.',
  ])
  ctl([
    'propose-solution',
    '--summary',
    'Final specialist synthesis with risk analysis and executive summary',
    '--artifacts',
    'final-analysis.md',
    'shared/notes.md',
  ])
} else {
  console.log(JSON.stringify({ type: 'text', text: 'Sibling specialist idling.' }))
}
`,
    )

    const criticScriptPath = join(scriptsDir, 'fake-critic.mjs')
    writeExecutableScript(
      criticScriptPath,
      `#!${process.execPath}
import { readFileSync } from 'node:fs'

const prompt = readFileSync(0, 'utf8')
const hasRisk = prompt.toLowerCase().includes('risk analysis')

if (!hasRisk) {
  console.log(JSON.stringify({
    verdict: 'rejected',
    feedback: 'Missing risk analysis section and failure modes for origin stampedes.',
  }))
} else {
  console.log(JSON.stringify({
    verdict: 'approved',
    feedback: 'Verified risk analysis, shared benchmark evidence, and concrete trade-offs.',
  }))
}
`,
    )

    writeProjectConfig(workDir, {
      defaultPool: ['worker-research'],
      criticProfile: 'critic-review',
      profiles: {
        'worker-research': { harness: 'shell', command: workerScriptPath },
        'critic-review': { harness: 'shell', command: criticScriptPath },
      },
    })

    const terminal = new VirtualTerminal({ columns: 120, rows: 30 })
    const gateActionsSeen: string[] = []
    let gateCount = 0
    let tuiBridgeRef: TuiOrchestratorBridge | undefined

    const runId = 'run-e2e-research'
    const result = await runCli(
      [
        'run',
        'Research multi-region edge caching trade-offs',
        '--no-lead',
        '-n',
        '2',
        '--max-depth',
        '2',
        '--max-agents',
        '16',
        '--max-concurrent',
        '3',
        '--output',
        outputDir,
      ],
      {
        cwd: workDir,
        homeDir,
        terminal,
        themeOptions: { color: 'none' },
        runIdFactory: () => runId,
        watchdog: { intervalMs: 100 },
        synthesizeChildren: () => [
          {
            hypothesis: 'Deep regional failover synthesis with shared benchmarks',
            angle: 'failover-synthesis',
          },
          {
            hypothesis: 'Cost modeling for multi-tier PoP egress',
            angle: 'cost-modeling',
          },
        ],
        onTuiCreated: (bridge) => {
          tuiBridgeRef = bridge
        },
        onOrchestratorCreated: (orchestrator: SwarmOrchestrator) => {
          orchestrator.onEvent((event: OrchestratorEvent) => {
            if (event.type === 'run_finished') {
              setTimeout(() => {
                terminal.sendInput('q')
              }, 25)
              return
            }
            if (event.type !== 'human_gate_opened') {
              return
            }
            gateCount += 1
            const currentGate = gateCount
            setTimeout(() => {
              const bridge = tuiBridgeRef
              if (bridge === undefined) {
                return
              }
              const frame = bridge.app.renderFrame(120, 30).map(stripTerminalSequences).join('\n')
              expect(frame).toContain('FILTER · GATE')

              if (currentGate === 1) {
                // Gate 1 (a1 v2): [s] Steer via inline Steer dock
                gateActionsSeen.push(`steer:${event.gate.agent.id}`)
                terminal.sendInput('s')
                for (const ch of 'Include executive summary') {
                  terminal.sendInput(ch)
                }
                terminal.sendInput('\r')
              } else if (currentGate === 2) {
                // Gate 2 (a1 v3): [e] Expand into specialist children
                gateActionsSeen.push(`expand:${event.gate.agent.id}`)
                terminal.sendInput('e')
              } else if (currentGate === 3) {
                // Gate 3 (a1.1 synthesis): [a] Open overlay -> [a] Accept & Promote
                gateActionsSeen.push(`accept:${event.gate.agent.id}`)
                terminal.sendInput('a')
                expect(bridge.app.isGateOverlayOpen()).toBe(true)
                terminal.sendInput('a')
              }
            }, 25)
          })
        },
      },
    )

    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    expect(gateActionsSeen).toEqual(['steer:a1', 'expand:a1', 'accept:a1.1'])
    expect(result.stdout).toContain(`SPRAWL COMPLETE · ${runId}`)

    // Verify exported artifacts + SPRAWL_REPORT.md in --output directory.
    expect(existsSync(join(outputDir, 'final-analysis.md'))).toBe(true)
    expect(existsSync(join(outputDir, 'shared', 'notes.md'))).toBe(true)
    expect(existsSync(join(outputDir, 'SPRAWL_REPORT.md'))).toBe(true)

    const exportedFinal = readFileSync(join(outputDir, 'final-analysis.md'), 'utf8')
    expect(exportedFinal).toContain('Executive Summary')
    expect(exportedFinal).toContain('Risk Analysis')
    expect(exportedFinal).toContain('p99 hit latency: 11ms')

    const reportText = readFileSync(join(outputDir, 'SPRAWL_REPORT.md'), 'utf8')
    expect(reportText).toContain('`a1.1`')
    expect(reportText).toContain('`approved`')
    expect(reportText).toContain('`accepted`')
    expect(reportText).toContain('Static global TTL invalidation')

    // Original source directory was never polluted with exported artifacts.
    expect(existsSync(join(workDir, 'final-analysis.md'))).toBe(false)
    expect(existsSync(join(workDir, 'SPRAWL_REPORT.md'))).toBe(false)

    // Verify persisted status/inspect show Critic rejection -> steer -> expand -> accept trail.
    const statusRes = await runCli(['status', runId, '--json'], { cwd: workDir, homeDir })
    expect(statusRes.exitCode).toBe(0)
    const statusJson = z
      .object({
        run: z.object({ status: z.string() }),
        proposals: z.array(
          z.object({
            agentId: z.string(),
            criticVerdict: z.string().nullable(),
            humanDecision: z.string().nullable(),
          }),
        ),
      })
      .parse(JSON.parse(statusRes.stdout))
    expect(statusJson.run.status).toBe('completed')
    expect(statusJson.proposals.some((p) => p.criticVerdict === 'rejected')).toBe(true)
    expect(statusJson.proposals.some((p) => p.humanDecision === 'steered')).toBe(true)
    expect(statusJson.proposals.some((p) => p.humanDecision === 'expanded')).toBe(true)
    expect(
      statusJson.proposals.some((p) => p.agentId === 'a1.1' && p.humanDecision === 'accepted'),
    ).toBe(true)
  }, 30_000)

  it('pauses cleanly via ExposureRecordTui q and resumes to completion via sprawl resume', async () => {
    const tempRoot = makeTempDir('sprawl-e2e-resume-')
    const homeDir = join(tempRoot, 'home')
    const workDir = join(tempRoot, 'work')
    const outputDir = join(tempRoot, 'out')
    const scriptsDir = join(tempRoot, 'scripts')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    mkdirSync(scriptsDir, { recursive: true })

    const markerFile = join(tempRoot, 'resume-ready.flag')
    const agentScript = join(scriptsDir, 'fake-resumable.mjs')
    writeExecutableScript(
      agentScript,
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const workspace = process.env.SPRAWL_WORKSPACE_PATH || process.cwd()
const agentId = process.env.SPRAWL_AGENT_ID || ''

if (!existsSync(${JSON.stringify(markerFile)})) {
  // Wait briefly until paused by user on first run.
  await new Promise((resolve) => setTimeout(resolve, 15_000))
  process.exit(0)
}

if (agentId === 'a1') {
  writeFileSync(join(workspace, 'answer.txt'), 'resumed-ok\\n', 'utf8')
  execFileSync(
    'sprawl-ctl',
    ['propose-solution', '--summary', 'Solved after resume', '--artifacts', 'answer.txt'],
    { env: process.env },
  )
}
`,
    )

    const criticScript = join(scriptsDir, 'fake-critic-ok.mjs')
    writeExecutableScript(
      criticScript,
      `#!${process.execPath}
console.log(JSON.stringify({ verdict: 'approved', feedback: 'Approved after resume.' }))
`,
    )

    writeProjectConfig(workDir, {
      defaultPool: ['worker-a'],
      criticProfile: 'critic-a',
      profiles: {
        'worker-a': { harness: 'shell', command: agentScript },
        'critic-a': { harness: 'shell', command: criticScript },
      },
    })

    const runId = 'run-e2e-resume'
    const terminal = new VirtualTerminal({ columns: 100, rows: 24 })
    let sentQuit = false

    const firstResult = await runCli(
      [
        'run',
        'Pause and resume test',
        '--no-lead',
        '-n',
        '1',
        '--max-depth',
        '1',
        '--output',
        outputDir,
      ],
      {
        cwd: workDir,
        homeDir,
        terminal,
        themeOptions: { color: 'none' },
        runIdFactory: () => runId,
        stopGraceMs: 250,
        onOrchestratorCreated: (orchestrator) => {
          orchestrator.onEvent((event) => {
            if (
              !sentQuit &&
              event.type === 'agent_status_changed' &&
              event.agent.status === 'running'
            ) {
              sentQuit = true
              setTimeout(() => {
                terminal.sendInput('q')
              }, 20)
            }
          })
        },
      },
    )

    expect(firstResult.exitCode).toBe(0)
    expect(firstResult.stdout).toContain(`sprawl resume ${runId}`)

    // Now allow the agent to finish and resume in --headless mode.
    writeFileSync(markerFile, 'go\n', 'utf8')
    const resumedResult = await runCli(['resume', runId, '--headless', '--format', 'text'], {
      cwd: workDir,
      homeDir,
      stopGraceMs: 250,
    })

    expect(resumedResult.exitCode).toBe(0)
    expect(resumedResult.stdout).toContain('RUN_COMPLETED')
    expect(existsSync(join(outputDir, 'answer.txt'))).toBe(true)
    expect(existsSync(join(outputDir, 'SPRAWL_REPORT.md'))).toBe(true)
  }, 30_000)

  it('keeps maxTime and maxCost cleared across pause and sprawl resume even when caps remain in .sprawl/config.json', async () => {
    const tempRoot = makeTempDir('sprawl-e2e-clear-caps-resume-')
    const homeDir = join(tempRoot, 'home')
    const workDir = join(tempRoot, 'work')
    const scriptsDir = join(tempRoot, 'scripts')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    mkdirSync(scriptsDir, { recursive: true })

    const markerFile = join(tempRoot, 'resume-ready.flag')
    const agentScript = join(scriptsDir, 'fake-cap-resumable.mjs')
    writeExecutableScript(
      agentScript,
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

const agentId = process.env.SPRAWL_AGENT_ID || ''

if (!existsSync(${JSON.stringify(markerFile)})) {
  await new Promise((resolve) => setTimeout(resolve, 15_000))
  process.exit(0)
}

if (agentId === 'a1') {
  execFileSync('sprawl-ctl', ['propose-solution', '--summary', 'Solved after cap clear + resume'], {
    env: process.env,
  })
}
`,
    )

    const passScript = join(workDir, 'pass.js')
    writeFileSync(passScript, 'process.exit(0)\n', 'utf8')

    // Persist maxTime & maxCost on disk in .sprawl/config.json
    writeProjectConfig(workDir, {
      maxTime: '60m',
      maxCost: 25,
      verify: `"${process.execPath}" "${passScript}"`,
      verifyMode: 'pass-fail',
      defaultPool: ['worker-a'],
      profiles: {
        'worker-a': { harness: 'shell', command: agentScript },
      },
    })

    const runId = 'run-clear-caps-resume'
    const terminal = new VirtualTerminal({ columns: 120, rows: 30 })
    let sentClearAndPause = false

    const firstResult = await runCli(
      ['run', 'Clear caps in-run and resume', '-n', '1', '--max-depth', '1'],
      {
        cwd: workDir,
        homeDir,
        terminal,
        themeOptions: { color: 'none' },
        runIdFactory: () => runId,
        stopGraceMs: 250,
        onOrchestratorCreated: (orchestrator) => {
          orchestrator.onEvent((event) => {
            if (
              !sentClearAndPause &&
              event.type === 'agent_status_changed' &&
              event.agent.status === 'running'
            ) {
              sentClearAndPause = true
              setTimeout(() => {
                // Open in-run 'c' Settings overlay, clear Max time (index 2) & Max cost (index 3) via "none"
                terminal.sendInput('c')
                terminal.sendInput('\u001b[B')
                terminal.sendInput('\u001b[B')
                terminal.sendInput('\r')
                terminal.sendInput('\u0015')
                for (const ch of 'none') {
                  terminal.sendInput(ch)
                }
                terminal.sendInput('\r')

                terminal.sendInput('\u001b[B')
                terminal.sendInput('\r')
                terminal.sendInput('\u0015')
                for (const ch of 'none') {
                  terminal.sendInput(ch)
                }
                terminal.sendInput('\r')

                // Close overlay (without Ctrl+S so disk config.json still keeps maxTime: 60m & maxCost: 25) and pause run
                terminal.sendInput('\u001b')
                terminal.sendInput('q')
              }, 20)
            }
          })
        },
      },
    )

    expect(firstResult.exitCode).toBe(0)
    expect(firstResult.stdout).toContain(`sprawl resume ${runId}`)

    // Resume via TUI and verify live settings state & persisted run.config keep maxTimeMs/maxCost cleared (not resurrected from disk!)
    const resumeTerminal = new VirtualTerminal({ columns: 120, rows: 30 })
    let resumedBridge: TuiOrchestratorBridge | undefined
    let observedResumedSettings: { maxTimeMs?: number; maxCost?: number } | undefined

    writeFileSync(markerFile, 'go\n', 'utf8')
    const resumedResult = await runCli(['resume', runId], {
      cwd: workDir,
      homeDir,
      terminal: resumeTerminal,
      themeOptions: { color: 'none' },
      stopGraceMs: 250,
      onTuiCreated: (bridge) => {
        resumedBridge = bridge
      },
      onOrchestratorCreated: (orchestrator) => {
        orchestrator.onEvent((event) => {
          if (event.type === 'run_started' && resumedBridge !== undefined) {
            const settings = resumedBridge.app.getState().settings
            observedResumedSettings = {
              ...(settings?.maxTimeMs !== undefined ? { maxTimeMs: settings.maxTimeMs } : {}),
              ...(settings?.maxCost !== undefined ? { maxCost: settings.maxCost } : {}),
            }
          }
          if (event.type === 'run_finished') {
            setTimeout(() => {
              resumeTerminal.sendInput('q')
            }, 25)
          }
        })
      },
    })

    expect(resumedResult.exitCode).toBe(0)
    expect(resumedResult.stdout).toContain(`SPRAWL COMPLETE · ${runId}`)
    expect(observedResumedSettings).toEqual({})

    const persistedStore = SprawlStore.openForRunDir(
      resolveRunDirectory(runId, { cwd: workDir, homeDir }),
      { readOnly: true },
    )
    try {
      const persistedRun = persistedStore.getRun(runId)
      expect(persistedRun?.status).toBe('completed')
      expect(persistedRun?.config['maxTimeMs']).toBeNull()
      expect(persistedRun?.config['maxCost']).toBeNull()
    } finally {
      persistedStore.close()
    }
  }, 30_000)

  it('supports repo patch promotion, headless SIGINT (exit 130), and clean error reporting for unborn repos and missing resume runs', async () => {
    const tempRoot = makeTempDir('sprawl-e2e-edge-')
    const homeDir = join(tempRoot, 'home')
    const repoDir = join(tempRoot, 'repo')
    const unbornDir = join(tempRoot, 'unborn')
    const sigintDir = join(tempRoot, 'sigint-work')
    const scriptsDir = join(tempRoot, 'scripts')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(unbornDir, { recursive: true })
    mkdirSync(sigintDir, { recursive: true })
    mkdirSync(scriptsDir, { recursive: true })

    // 1. Unborn git repo fails cleanly with exit code 1
    initGitRepo(unbornDir)
    writeProjectConfig(unbornDir, {
      defaultPool: ['dummy'],
      profiles: { dummy: { harness: 'shell', command: 'true' } },
    })
    const unbornRes = await runCli(['run', 'Unborn test', '--headless'], {
      cwd: unbornDir,
      homeDir,
    })
    expect(unbornRes.exitCode).toBe(1)
    expect(unbornRes.stderr).toContain('unborn HEAD')

    // 2. Missing resume run ID fails cleanly with exit code 1
    const missingResume = await runCli(['resume', 'run-does-not-exist', '--headless'], {
      cwd: unbornDir,
      homeDir,
    })
    expect(missingResume.exitCode).toBe(1)
    expect(missingResume.stderr).toContain('not found')

    // 3. Repo patch promotion applies winning diff to working tree after verifier passes
    initGitRepo(repoDir)
    writeFileSync(join(repoDir, 'target.txt'), 'before\n', 'utf8')
    writeFileSync(join(repoDir, '.gitignore'), '.sprawl/\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'base'], { cwd: repoDir })

    const patchAgent = join(scriptsDir, 'patch-agent.mjs')
    writeExecutableScript(
      patchAgent,
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const workspace = process.env.SPRAWL_WORKSPACE_PATH || process.cwd()
writeFileSync(join(workspace, 'target.txt'), 'after-patch\\n', 'utf8')
execFileSync('sprawl-ctl', ['propose-solution', '--summary', 'Updated target.txt'], { env: process.env })
`,
    )
    writeProjectConfig(repoDir, {
      defaultPool: ['patch-worker'],
      profiles: { 'patch-worker': { harness: 'shell', command: patchAgent } },
    })

    const patchRes = await runCli(
      [
        'run',
        'Patch target.txt',
        '-n',
        '1',
        '--max-depth',
        '1',
        '--verify',
        `"${process.execPath}" -e "const fs=require('node:fs'); if(!fs.readFileSync('target.txt','utf8').includes('after-patch')) process.exit(1)"`,
        '--headless',
      ],
      {
        cwd: repoDir,
        homeDir,
        runIdFactory: () => 'run-patch-promote',
        promotionStrategy: 'patch',
      },
    )
    expect(patchRes.exitCode).toBe(0)
    expect(readFileSync(join(repoDir, 'target.txt'), 'utf8')).toBe('after-patch\n')

    // 4. Headless SIGINT returns deterministic exit code 130 with clean teardown
    const slowAgent = join(scriptsDir, 'slow-agent.mjs')
    writeExecutableScript(
      slowAgent,
      `#!${process.execPath}
await new Promise((resolve) => setTimeout(resolve, 15_000))
`,
    )
    writeProjectConfig(sigintDir, {
      defaultPool: ['slow'],
      profiles: { slow: { harness: 'shell', command: slowAgent } },
    })

    const sigintListeners = new Set<() => void>()
    const signalTarget = {
      on(_event: 'SIGINT', listener: () => void) {
        sigintListeners.add(listener)
      },
      off(_event: 'SIGINT', listener: () => void) {
        sigintListeners.delete(listener)
      },
    }

    let firedSigint = false
    const sigintRes = await runCli(['run', 'Wait for interrupt', '-n', '1', '--headless'], {
      cwd: sigintDir,
      homeDir,
      signalTarget,
      stopGraceMs: 250,
      runIdFactory: () => 'run-sigint',
      onOrchestratorCreated: (orchestrator) => {
        orchestrator.onEvent((event) => {
          if (
            !firedSigint &&
            event.type === 'agent_status_changed' &&
            event.agent.status === 'running'
          ) {
            firedSigint = true
            setTimeout(() => {
              for (const listener of sigintListeners) {
                listener()
              }
            }, 20)
          }
        })
      },
    })

    expect(sigintRes.exitCode).toBe(130)
    expect(sigintListeners.size).toBe(0)
    const sigintEvents = sigintRes.stdout
      .trim()
      .split('\n')
      .map((line) => z.record(z.string(), z.unknown()).parse(JSON.parse(line)))
    expect(
      sigintEvents.some((e) => e['event'] === 'run_failed' && e['reason'] === 'interrupted'),
    ).toBe(true)
  }, 30_000)

  it('promotes current best with exit code 0 and deferred completion banner on numeric-mode q and Ctrl-C', async () => {
    const tempRoot = makeTempDir('sprawl-e2e-num-quit-')
    const homeDir = join(tempRoot, 'home')
    const scriptsDir = join(tempRoot, 'scripts')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(scriptsDir, { recursive: true })

    const workerScript = join(scriptsDir, 'numeric-best-wait.mjs')
    writeExecutableScript(
      workerScript,
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const workspace = process.env.SPRAWL_WORKSPACE_PATH || process.cwd()
writeFileSync(join(workspace, 'algorithm.js'), 'export const score = 74\\n', 'utf8')
execFileSync(
  'sprawl-ctl',
  ['propose-solution', '--summary', 'Improved score to 74'],
  { env: process.env },
)
// Keep running so user can interrupt with q or Ctrl-C
await new Promise((resolve) => setTimeout(resolve, 15_000))
`,
    )

    for (const { label, key, runId } of [
      { label: 'user_quit', key: 'q', runId: 'run-num-q' },
      { label: 'sigint', key: '\u0003', runId: 'run-num-ctrlc' },
    ]) {
      const repoDir = join(tempRoot, `repo-${label}`)
      mkdirSync(repoDir, { recursive: true })
      initGitRepo(repoDir)
      writeFileSync(join(repoDir, 'algorithm.js'), 'export const score = 40\n', 'utf8')
      writeFileSync(
        join(repoDir, 'score.js'),
        `import { score } from './algorithm.js'\nconsole.log(JSON.stringify({ score }))\n`,
        'utf8',
      )
      writeFileSync(join(repoDir, 'package.json'), '{"type":"module"}\n', 'utf8')
      writeFileSync(join(repoDir, '.gitignore'), '.sprawl/\n', 'utf8')
      execFileSync('git', ['add', '.'], { cwd: repoDir })
      execFileSync('git', ['commit', '-m', 'baseline'], { cwd: repoDir })

      writeProjectConfig(repoDir, {
        defaultPool: ['worker-num'],
        profiles: { 'worker-num': { harness: 'shell', command: workerScript } },
      })

      const terminal = new VirtualTerminal({ columns: 120, rows: 28 })
      let sentKey = false

      const res = await runCli(
        [
          'run',
          'Optimize algorithm.js to >= 95',
          '-n',
          '1',
          '--no-lead',
          '--max-depth',
          '1',
          '--verify',
          `"${process.execPath}" score.js`,
          '--verify-mode',
          'numeric',
          '--direction',
          'max',
          '--target-score',
          '95',
        ],
        {
          cwd: repoDir,
          homeDir,
          terminal,
          themeOptions: { color: 'none' },
          runIdFactory: () => runId,
          stopGraceMs: 250,
          onOrchestratorCreated: (orchestrator) => {
            orchestrator.onEvent((event) => {
              if (!sentKey && event.type === 'score_improved') {
                sentKey = true
                setTimeout(() => {
                  terminal.sendInput(key)
                }, 25)
              }
              if (key === 'a' && event.type === 'run_finished') {
                setTimeout(() => {
                  terminal.sendInput('q')
                }, 25)
              }
            })
          },
        },
      )

      expect(res.exitCode).toBe(0)
      expect(res.stderr).toBe('')
      expect(res.stdout).toContain(`SPRAWL COMPLETE · ${runId} (winner: a1)`)
      expect(res.stdout).toContain(`Promoted: branch sprawl/${runId}`)
      expect(res.stdout).not.toContain(`Run ${runId} paused. Resume with:`)

      const promotedCode = execFileSync('git', ['show', `sprawl/${runId}:algorithm.js`], {
        cwd: repoDir,
        encoding: 'utf8',
      })
      expect(promotedCode).toContain('score = 74')
      expect(
        existsSync(join(repoDir, '.sprawl', 'runs', runId, 'result', 'SPRAWL_REPORT.md')),
      ).toBe(true)
    }
  }, 30_000)

  it('persists sprawl resume CLI overrides to SQLite runs so resumed limits and targetScore take effect at runtime', async () => {
    const tempRoot = makeTempDir('sprawl-e2e-resume-overrides-')
    const homeDir = join(tempRoot, 'home')
    const workDir = join(tempRoot, 'work')
    const scriptsDir = join(tempRoot, 'scripts')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    mkdirSync(scriptsDir, { recursive: true })

    writeFileSync(join(workDir, 'score.txt'), '40\n', 'utf8')
    const resumeFlag = join(tempRoot, 'resume-go.flag')

    const workerScript = join(scriptsDir, 'resumable-numeric.mjs')
    writeExecutableScript(
      workerScript,
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const workspace = process.env.SPRAWL_WORKSPACE_PATH || process.cwd()

if (!existsSync(${JSON.stringify(resumeFlag)})) {
  await new Promise((resolve) => setTimeout(resolve, 15_000))
  process.exit(0)
}

writeFileSync(join(workspace, 'score.txt'), '65\\n', 'utf8')
execFileSync('sprawl-ctl', ['propose-solution', '--summary', 'Reached score 65'], {
  env: process.env,
})
`,
    )

    writeProjectConfig(workDir, {
      defaultPool: ['worker-num'],
      profiles: { 'worker-num': { harness: 'shell', command: workerScript } },
    })

    const runId = 'run-resume-overrides'
    const terminal = new VirtualTerminal({ columns: 100, rows: 24 })
    let sentQuit = false

    // Start numeric run with high target-score (95) and tight limits, then pause before any candidate is verified
    const first = await runCli(
      [
        'run',
        'Numeric resume override test',
        '-n',
        '1',
        '--max-depth',
        '1',
        '--max-agents',
        '2',
        '--max-concurrent',
        '1',
        '--verify',
        `"${process.execPath}" -e "const fs=require('node:fs'); console.log(JSON.stringify({score:Number(fs.readFileSync('score.txt','utf8').trim())}))"`,
        '--verify-mode',
        'numeric',
        '--direction',
        'max',
        '--target-score',
        '95',
      ],
      {
        cwd: workDir,
        homeDir,
        terminal,
        themeOptions: { color: 'none' },
        runIdFactory: () => runId,
        stopGraceMs: 250,
        onOrchestratorCreated: (orchestrator) => {
          orchestrator.onEvent((event) => {
            if (
              !sentQuit &&
              event.type === 'agent_status_changed' &&
              event.agent.status === 'running'
            ) {
              sentQuit = true
              setTimeout(() => {
                terminal.sendInput('q')
              }, 20)
            }
          })
        },
      },
    )

    expect(first.exitCode).toBe(0)
    expect(first.stdout).toContain(`SPRAWL PAUSED · ${runId}`)

    // Resume with lowered --target-score 60 and expanded limits; verify runtime snapshot & SQLite reflect overrides
    writeFileSync(resumeFlag, '1\n', 'utf8')
    let snapshotMaxConcurrent = 0
    let snapshotMaxAgents = 0
    let snapshotMaxDepth = 0

    const resumed = await runCli(
      [
        'resume',
        runId,
        '--target-score',
        '60',
        '--max-concurrent',
        '3',
        '--max-agents',
        '8',
        '--max-depth',
        '3',
        '--headless',
      ],
      {
        cwd: workDir,
        homeDir,
        stopGraceMs: 250,
        onOrchestratorCreated: (orchestrator) => {
          orchestrator.onEvent((event) => {
            if (event.type === 'run_started') {
              const snap = orchestrator.getSnapshot()
              snapshotMaxConcurrent = snap.maxConcurrent
              snapshotMaxAgents = snap.maxAgents
              snapshotMaxDepth = snap.maxDepth
            }
          })
        },
      },
    )

    expect(resumed.exitCode).toBe(0)
    expect(snapshotMaxConcurrent).toBe(3)
    expect(snapshotMaxAgents).toBe(8)
    expect(snapshotMaxDepth).toBe(3)

    const ndjson = resumed.stdout
      .trim()
      .split('\n')
      .map((line) => z.record(z.string(), z.unknown()).parse(JSON.parse(line)))
    const finalEvent = ndjson[ndjson.length - 1]!
    // Score 65 immediately satisfies the overridden target_score=60 as 'solved'
    expect(finalEvent['event']).toBe('run_completed')
    expect(finalEvent['outcome']).toBe('solved')
    expect(finalEvent['score']).toBe(65)

    // Persisted SQLite state via `sprawl status --json` reflects the updated limits and targetScore
    const statusRes = await runCli(['status', runId, '--json'], { cwd: workDir, homeDir })
    expect(statusRes.exitCode).toBe(0)
    const statusJson = z
      .object({
        run: z.object({
          status: z.string(),
          maxConcurrent: z.number(),
          maxAgents: z.number(),
          maxDepth: z.number(),
          targetScore: z.number().nullable(),
        }),
      })
      .parse(JSON.parse(statusRes.stdout))
    expect(statusJson.run.status).toBe('completed')
    expect(statusJson.run.maxConcurrent).toBe(3)
    expect(statusJson.run.maxAgents).toBe(8)
    expect(statusJson.run.maxDepth).toBe(3)
    expect(statusJson.run.targetScore).toBe(60)
  }, 30_000)

  it('executes end-to-end --workspace-mode shared on an unborn-HEAD repo, preserves in-place files, and supports resume', async () => {
    const tempRoot = makeTempDir('sprawl-cli-shared-e2e-')
    const repoDir = join(tempRoot, 'unborn-repo')
    const homeDir = join(tempRoot, 'home')
    const scriptDir = join(tempRoot, 'scripts')
    const outputDir = join(tempRoot, 'shared-export')
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(scriptDir, { recursive: true })

    // Unborn-HEAD git repo with untracked .env and uncommitted WIP file
    initGitRepo(repoDir)
    writeFileSync(join(repoDir, '.env'), 'LOCAL_TOKEN=keep-intact\n', 'utf8')
    writeFileSync(join(repoDir, 'wip.txt'), 'uncommitted work\n', 'utf8')

    const workerScript = join(scriptDir, 'shared-worker.mjs')
    const promptCapturePath = join(tempRoot, 'captured-prompt.txt')
    writeExecutableScript(
      workerScript,
      `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const agentId = process.env.SPRAWL_AGENT_ID
const sharedDir = process.env.SPRAWL_AGENT_SHARED_DIR
const sysPrompt = process.env.SPRAWL_SYSTEM_PROMPT || ''
writeFileSync(${JSON.stringify(promptCapturePath)}, JSON.stringify({
  cwd: process.cwd(),
  sharedDir,
  rootSharedDir: process.env.SPRAWL_SHARED_DIR,
  sysPrompt,
}))

const notePath = join(sharedDir, 'findings-report.md')
writeFileSync(notePath, '# Findings\\nUnborn HEAD repo analyzed in shared mode.\\n', 'utf8')
writeFileSync(join(process.cwd(), 'in-place-fix.txt'), 'written by ' + agentId + '\\n', 'utf8')

execFileSync('sprawl-ctl', [
  'propose-solution',
  '--summary', 'Completed shared-mode analysis and in-place update',
  '--artifacts', notePath,
  '--json',
], { stdio: 'inherit' })
console.log('shared-mode worker finished')
`,
    )

    writeProjectConfig(repoDir, {
      defaultPool: ['shell-shared'],
      profiles: {
        'shell-shared': {
          harness: 'shell',
          command: 'node',
          extraArgs: [workerScript],
        },
      },
    })

    // 1. Default auto mode on unborn-HEAD repo fails cleanly with --workspace-mode shared hint
    const autoFail = await runCli(['run', 'Analyze unborn repo', '-n', '1', '--headless'], {
      cwd: repoDir,
      homeDir,
    })
    expect(autoFail.exitCode).toBe(1)
    expect(autoFail.stderr).toContain('--workspace-mode shared')

    // 2. Explicit --workspace-mode worktree outside git fails cleanly
    const plainDir = join(tempRoot, 'plain-dir')
    mkdirSync(plainDir, { recursive: true })
    writeProjectConfig(plainDir, {
      defaultPool: ['shell-shared'],
      profiles: {
        'shell-shared': {
          harness: 'shell',
          command: 'node',
          extraArgs: [workerScript],
        },
      },
    })
    const worktreeOutsideFail = await runCli(
      ['run', 'Require worktree', '-n', '1', '--workspace-mode', 'worktree', '--headless'],
      { cwd: plainDir, homeDir },
    )
    expect(worktreeOutsideFail.exitCode).toBe(1)
    expect(worktreeOutsideFail.stderr).toContain('requires a git repository')

    // 3. Explicit --workspace-mode shared succeeds end-to-end on the unborn-HEAD repo
    const runId = 'run-shared-unborn-e2e'
    const sharedRes = await runCli(
      [
        'run',
        'Analyze unborn repo in shared mode',
        '-n',
        '1',
        '--no-lead',
        '--workspace-mode',
        'shared',
        '--verify',
        'node -e "process.exit(0)"',
        '--output',
        outputDir,
        '--headless',
      ],
      {
        cwd: repoDir,
        homeDir,
        runIdFactory: () => runId,
        stopGraceMs: 250,
      },
    )

    expect(sharedRes.exitCode).toBe(0)

    // Verify captured agent environment and system prompt notice
    const captured = z
      .object({
        cwd: z.string(),
        sharedDir: z.string(),
        rootSharedDir: z.string(),
        sysPrompt: z.string(),
      })
      .parse(JSON.parse(readFileSync(promptCapturePath, 'utf8')))
    expect(captured.sysPrompt).toContain('SHARED WORKING DIRECTORY NOTICE')
    expect(captured.sysPrompt).toContain('$SPRAWL_AGENT_SHARED_DIR')
    expect(captured.sharedDir).toContain(join('.sprawl', 'runs', runId, 'shared', 'a1'))

    // Verify zero worktrees created and in-place files/.env/WIP are 100% preserved
    const worktreesDir = join(repoDir, '.sprawl', 'runs', runId, 'worktrees')
    expect(existsSync(worktreesDir) ? readdirSync(worktreesDir) : []).toEqual([])
    const gitWorktreeLines = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoDir,
      encoding: 'utf8',
    })
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
    expect(gitWorktreeLines).toHaveLength(1)
    expect(readFileSync(join(repoDir, '.env'), 'utf8')).toBe('LOCAL_TOKEN=keep-intact\n')
    expect(readFileSync(join(repoDir, 'wip.txt'), 'utf8')).toBe('uncommitted work\n')
    expect(readFileSync(join(repoDir, 'in-place-fix.txt'), 'utf8')).toBe('written by a1\n')

    // Verify SPRAWL_REPORT.md + exported artifact written cleanly
    const exportedReport = join(outputDir, 'SPRAWL_REPORT.md')
    expect(existsSync(exportedReport)).toBe(true)
    expect(readFileSync(exportedReport, 'utf8')).toContain('| Workspace Mode | `shared` |')
    expect(readFileSync(join(outputDir, 'shared', 'a1', 'findings-report.md'), 'utf8')).toContain(
      'Unborn HEAD repo analyzed in shared mode.',
    )

    // Verify persisted workspaceMode via sprawl status --json
    const statusRes = await runCli(['status', runId, '--json'], { cwd: repoDir, homeDir })
    expect(statusRes.exitCode).toBe(0)
    const statusJson = z
      .object({
        run: z.object({
          id: z.string(),
          mode: z.string(),
          workspaceMode: z.string(),
          status: z.string(),
        }),
      })
      .parse(JSON.parse(statusRes.stdout))
    expect(statusJson.run.mode).toBe('repo')
    expect(statusJson.run.workspaceMode).toBe('shared')
    expect(statusJson.run.status).toBe('completed')

    // 4. Rejects conflicting --workspace-mode on resume via mergeResumedRunConfig
    expect(() =>
      mergeResumedRunConfig(
        {
          id: 'run-shared-prev',
          prompt: 'Shared prompt',
          mode: 'repo',
          workspaceMode: 'shared',
          rootPath: repoDir,
          baseCommit: null,
          status: 'running',
          branchFactor: 2,
          maxDepth: 2,
          maxAgents: 8,
          maxConcurrent: 2,
          verifyCmd: null,
          verifyMode: null,
          verifyDirection: null,
          targetScore: null,
          winnerProposalId: null,
          config: {},
          createdAt: '2026-12-30T10:00:00.000Z',
          updatedAt: '2026-12-30T10:00:00.000Z',
        },
        {
          branchFactor: 2,
          leadFraming: true,
          maxDepth: 2,
          maxAgents: 8,
          maxConcurrent: 2,
          verifyMode: 'pass-fail',
          direction: 'max',
          workspaceMode: 'auto',
          theme: 'auto',
          sandbox: false,
          headless: true,
          profiles: {},
          pool: {
            source: 'config',
            profiles: [{ name: 'shell-shared', harness: 'shell', command: 'echo' }],
            allProfiles: {
              'shell-shared': { name: 'shell-shared', harness: 'shell', command: 'echo' },
            },
          },
          sources: {},
        },
        { workspaceMode: 'worktree' },
      ),
    ).toThrow(/Cannot change workspace mode when resuming/)
  }, 30_000)

  it('supports interactive in-TUI post-completion follow-up loop, sprawl follow-up --headless --add-agents, and sprawl resume --follow-up --headless', async () => {
    const tempRoot = makeTempDir('sprawl-e2e-followup-')
    const homeDir = join(tempRoot, 'home')
    const workDir = join(tempRoot, 'work')
    const scriptsDir = join(tempRoot, 'scripts')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    mkdirSync(scriptsDir, { recursive: true })

    const passScript = join(workDir, 'pass.js')
    writeFileSync(passScript, 'process.exit(0)\n', 'utf8')

    const agentScript = join(scriptsDir, 'fake-followup-agent.mjs')
    writeExecutableScript(
      agentScript,
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const prompt = readFileSync(0, 'utf8')
function ctl(args) {
  return execFileSync('sprawl-ctl', args, { encoding: 'utf8', env: process.env })
}

if (prompt.includes('headless cli follow-up')) {
  ctl(['post-message', '--channel', 'findings', '--body', 'Headless follow-up finding verified.'])
  ctl(['propose-solution', '--summary', 'Headless CLI follow-up answer'])
} else if (prompt.includes('resume flag follow-up')) {
  ctl(['propose-solution', '--summary', 'Resume --follow-up answer'])
} else if (prompt.includes('in-tui second turn')) {
  ctl(['post-message', '--channel', 'findings', '--body', 'In-TUI follow-up insight added.'])
  ctl(['propose-solution', '--summary', 'Updated in-TUI follow-up answer'])
} else {
  ctl(['post-message', '--channel', 'findings', '--body', 'Initial wave 1 finding.'])
  ctl(['propose-solution', '--summary', 'Initial wave 1 answer'])
}
console.log(JSON.stringify({ type: 'text', text: 'Done turn.' }))
`,
    )

    writeProjectConfig(workDir, {
      defaultPool: ['worker-a'],
      profiles: { 'worker-a': { harness: 'shell', command: agentScript } },
    })

    // 1. Interactive TUI stays open after Wave 1 completion -> user presses [f] -> follow-up completes -> user presses [q]
    const runId = 'run-e2e-followup'
    const terminal = new VirtualTerminal({ columns: 120, rows: 30 })
    let finishedWaves = 0
    let bridgeRef: TuiOrchestratorBridge | undefined

    const interactiveRes = await runCli(
      [
        'run',
        'Explain caching strategy',
        '-n',
        '2',
        '--max-depth',
        '2',
        '--max-agents',
        '4',
        '--verify',
        `"${process.execPath}" "${passScript}"`,
        '--verify-mode',
        'pass-fail',
      ],
      {
        cwd: workDir,
        homeDir,
        terminal,
        themeOptions: { color: 'none' },
        runIdFactory: () => runId,
        stopGraceMs: 250,
        onTuiCreated: (bridge) => {
          bridgeRef = bridge
        },
        onOrchestratorCreated: (orchestrator) => {
          orchestrator.onEvent((event) => {
            if (event.type !== 'run_finished') {
              return
            }
            finishedWaves += 1
            const wave = finishedWaves
            setTimeout(() => {
              if (wave === 1) {
                const screen = bridgeRef?.app
                  .renderFrame(120, 30)
                  .map(stripTerminalSequences)
                  .join('\n')
                expect(screen).toContain('Follow up a0')
                terminal.sendInput('f')
                for (const ch of 'in-tui second turn') {
                  terminal.sendInput(ch)
                }
                terminal.sendInput('\r')
              } else {
                terminal.sendInput('q')
              }
            }, 25)
          })
        },
      },
    )

    expect(interactiveRes.exitCode).toBe(0)
    expect(finishedWaves).toBe(2)
    expect(interactiveRes.stdout).toContain(`SPRAWL COMPLETE · ${runId}`)
    expect(interactiveRes.stdout).toContain('Updated in-TUI follow-up answer')

    // 2. CLI `sprawl follow-up <run-id> "<prompt>" --headless --add-agents 3` exits immediately with code 0
    const headlessFollowUp = await runCli(
      ['follow-up', runId, 'headless cli follow-up', '--headless', '--add-agents', '3'],
      { cwd: workDir, homeDir, stopGraceMs: 250 },
    )
    expect(headlessFollowUp.exitCode).toBe(0)
    expect(headlessFollowUp.stdout).toContain('"event":"run_completed"')

    const storeAfter = SprawlStore.openForRunDir(
      resolveRunDirectory(runId, { cwd: workDir, homeDir }),
      { readOnly: true },
    )
    try {
      expect(storeAfter.getRun(runId)?.maxAgents).toBe(7)
    } finally {
      storeAfter.close()
    }

    // 3. CLI `sprawl resume <run-id> --follow-up "<prompt>" --headless` reopens completed run cleanly
    const resumeFollowUp = await runCli(
      ['resume', runId, '--follow-up', 'resume flag follow-up', '--headless', '--format', 'text'],
      { cwd: workDir, homeDir, stopGraceMs: 250 },
    )
    expect(resumeFollowUp.exitCode).toBe(0)
    expect(resumeFollowUp.stdout).toContain('RUN_COMPLETED')
  }, 30_000)

  it('applies --model, --thinking, and --effort overrides on sprawl resume and sprawl follow-up without mutating config files', async () => {
    const tempRoot = makeTempDir('sprawl-e2e-model-override-resume-')
    const homeDir = join(tempRoot, 'home')
    const workDir = join(tempRoot, 'work')
    const scriptsDir = join(tempRoot, 'scripts')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    mkdirSync(scriptsDir, { recursive: true })

    const passScript = join(workDir, 'pass.js')
    writeFileSync(passScript, 'process.exit(0)\n', 'utf8')

    const captureLogPath = join(tempRoot, 'env-captures.jsonl')
    const agentScript = join(scriptsDir, 'fake-override-agent.mjs')
    writeExecutableScript(
      agentScript,
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'

appendFileSync(
  ${JSON.stringify(captureLogPath)},
  JSON.stringify({
    agentId: process.env.SPRAWL_AGENT_ID || '',
    model: process.env.SPRAWL_MODEL || null,
    effort: process.env.SPRAWL_EFFORT || null,
  }) + '\\n',
  'utf8',
)
execFileSync(
  'sprawl-ctl',
  ['propose-solution', '--summary', 'Recorded model & effort overrides'],
  { env: process.env },
)
console.log(JSON.stringify({ type: 'text', text: 'Done.' }))
`,
    )

    writeProjectConfig(workDir, {
      defaultPool: ['worker-a'],
      profiles: {
        'worker-a': {
          harness: 'shell',
          command: agentScript,
          model: 'config-base-model',
          effort: 'low',
        },
      },
    })
    const configPath = join(workDir, '.sprawl', 'config.json')
    const configBefore = readFileSync(configPath, 'utf8')

    const runId = 'run-e2e-override-resume'
    const initialRun = await runCli(
      [
        'run',
        'Initial wave with config defaults',
        '-n',
        '1',
        '--max-depth',
        '1',
        '--max-agents',
        '6',
        '--verify',
        `"${process.execPath}" "${passScript}"`,
        '--headless',
      ],
      { cwd: workDir, homeDir, runIdFactory: () => runId, stopGraceMs: 250 },
    )
    expect(initialRun.exitCode).toBe(0)

    // 1. `sprawl follow-up` with --model and --thinking overrides
    const followUpRes = await runCli(
      [
        'follow-up',
        runId,
        'Follow-up wave with thinking override',
        '--model',
        'worker-a=override-followup-model',
        '--thinking',
        'worker-a=high',
        '--headless',
      ],
      { cwd: workDir, homeDir, stopGraceMs: 250 },
    )
    expect(followUpRes.exitCode).toBe(0)

    // 2. `sprawl resume --follow-up` with --model and --effort alias overrides
    const resumeRes = await runCli(
      [
        'resume',
        runId,
        '--follow-up',
        'Resume wave with effort override',
        '--model',
        'worker-a=override-resume-model',
        '--effort',
        'worker-a=max',
        '--headless',
      ],
      { cwd: workDir, homeDir, stopGraceMs: 250 },
    )
    expect(resumeRes.exitCode).toBe(0)

    const captures = readFileSync(captureLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) =>
        z
          .object({
            agentId: z.string(),
            model: z.string().nullable(),
            effort: z.string().nullable(),
          })
          .parse(JSON.parse(line)),
      )

    expect(captures).toContainEqual(
      expect.objectContaining({ model: 'config-base-model', effort: 'low' }),
    )
    expect(captures).toContainEqual(
      expect.objectContaining({ model: 'override-followup-model', effort: 'high' }),
    )
    expect(captures).toContainEqual(
      expect.objectContaining({ model: 'override-resume-model', effort: 'max' }),
    )

    // Config file on disk was never mutated by CLI overrides
    expect(readFileSync(configPath, 'utf8')).toBe(configBefore)
  }, 30_000)
})
