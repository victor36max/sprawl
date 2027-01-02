import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AsyncEventQueue,
  type AgentSessionHandle,
  type AgentTurnEvent,
  type CliDriver,
  type HarnessKind,
} from '@/adapters/driver'
import { runCli } from '@/cli'
import { generateRunId, mergeResumedRunConfig } from '@/cli/runner'
import type { TuiOrchestratorBridge } from '@/cli/tui-bridge'
import type { ResolvedRunConfig } from '@/config/index'
import type { OrchestratorEvent, SwarmOrchestrator } from '@/orchestrator/index'
import { resolveRunDirectory, SprawlStore, type RunRecord } from '@/store/index'
import { VirtualTerminal } from '@/tui/index'
import { hasLiveActiveRuns, writeUpdateState } from '@/updater/index'
import { createFakeNodeCliSync } from '../../tools/test-fake-cli'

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

const WIN_CTL_SNIPPET = `
import { existsSync as _ctlExistsSync, readFileSync as _ctlReadFileSync } from 'node:fs'
import { join as _ctlJoin } from 'node:path'
function execSprawlCtl(args, opts = {}) {
  if (process.platform !== 'win32') {
    return execFileSync('sprawl-ctl', args, { env: process.env, ...opts })
  }
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH'
  const dirs = String(process.env[pathKey] || '').split(';').map((d) => d.trim().replace(/^"+|"+$/g, '')).filter(Boolean)
  let shimPath = null
  for (const dir of dirs) {
    const candidate = _ctlJoin(dir, 'sprawl-ctl.cmd')
    if (_ctlExistsSync(candidate)) {
      shimPath = candidate
      break
    }
  }
  if (!shimPath) {
    throw new Error('sprawl-ctl.cmd not found on PATH')
  }
  const lines = _ctlReadFileSync(shimPath, 'utf8').split(/\\r?\\n/).map((l) => l.trim()).filter(Boolean)
  const cmdLine = (lines[lines.length - 1] || '').replace(/^call\\s+/i, '').replace(/\\s+%\\*$/, '')
  const tokens = [...cmdLine.matchAll(/"((?:""|[^"])*)"/g)].map((m) => m[1].replace(/""/g, '"'))
  if (tokens.length === 0) {
    throw new Error('Unable to parse sprawl-ctl.cmd: ' + cmdLine)
  }
  return execFileSync(tokens[0], [...tokens.slice(1), ...args], { env: process.env, ...opts })
}
`

function writeExecutableScript(filePath: string, content: string): string {
  return createFakeNodeCliSync(dirname(filePath), basename(filePath), content)
}

function writeProjectConfig(projectDir: string, config: Record<string, unknown>): void {
  mkdirSync(join(projectDir, '.sprawl'), { recursive: true })
  writeFileSync(join(projectDir, '.sprawl', 'config.json'), JSON.stringify(config, null, 2), 'utf8')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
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
      maxDepth: 3,
      maxAgents: 20,
      maxConcurrent: 6,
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
      maxConcurrent: 8,
      headless: true,
    })
    expect(merged.maxConcurrent).toBe(8)
    expect(merged.maxAgents).toBe(12)
    expect(merged.sandbox).toBe(true)
    expect(merged.headless).toBe(true)
    expect(merged.output).toBe('./out')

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
  it('completes Scenario 1: git repo lead-first workflow with worktrees, #findings cross-pollination, recursive expansion, direct a0 verification, branch promotion, and SPRAWL_REPORT.md', async () => {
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

    const agentScriptPath = writeExecutableScript(
      join(scriptsDir, 'fake-opt-agent.mjs'),
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
${WIN_CTL_SNIPPET}
const prompt = readFileSync(0, 'utf8')
const agentId = process.env.SPRAWL_AGENT_ID || ''
const workspace = process.env.SPRAWL_WORKSPACE_PATH || process.cwd()

function ctl(args) {
  return execSprawlCtl(args, { encoding: 'utf8' })
}

if (agentId === 'a0') {
  if (!existsSync(join(workspace, '.a0-spawned'))) {
    writeFileSync(join(workspace, 'prefetch.txt'), 'inherited-from-a0\\n', 'utf8')
    writeFileSync(join(workspace, '.a0-spawned'), '1', 'utf8')
    ctl([
      'spawn-children',
      '--children',
      JSON.stringify([
        {
          hypothesis: 'Vectorized prefetch optimization',
          angle: 'vectorized-prefetch',
        },
        {
          hypothesis: 'SIMD unrolling compounding vectorized prefetch',
          angle: 'simd-loop-unrolling',
        },
      ]),
    ])
    console.log(JSON.stringify({ type: 'text', text: 'Spawned specialist tracks.' }))
  } else if (!existsSync(join(workspace, '.a0-proposed'))) {
    const msgs = ctl(['read-messages', '--all', '--json'])
    if (msgs.includes('Vectorized prefetch') && msgs.includes('Cache-tiled accumulator')) {
      // Lead a0 verifies specialist results directly and delivers final solution
      writeFileSync(join(workspace, 'algorithm.js'), 'export const score = 98\\n', 'utf8')
      writeFileSync(join(workspace, '.a0-proposed'), '1', 'utf8')
      const benchOut = execFileSync(process.execPath, ['score.js'], { cwd: workspace, encoding: 'utf8' }).trim()
      ctl([
        'post-message',
        '--channel',
        'findings',
        '--body',
        'Lead a0 verified integrated SIMD prefetch solution: ' + benchOut,
      ])
      ctl([
        'propose-solution',
        '--summary',
        'SIMD unrolled prefetch solution verified at score 98',
      ])
      console.log(JSON.stringify({ type: 'usage', tokensIn: 500, tokensOut: 200, costUsd: 0.008 }))
      console.log(JSON.stringify({ type: 'text', text: 'Delivered final verified solution.' }))
    }
  }
} else if (agentId === 'a1') {
  if (!existsSync(join(workspace, 'prefetch.txt'))) {
    console.error('Expected parent worktree snapshot file prefetch.txt to exist')
    process.exit(1)
  }
  writeFileSync(join(workspace, 'algorithm.js'), 'export const score = 65\\n', 'utf8')
  ctl([
    'post-message',
    '--channel',
    'findings',
    '--body',
    'Vectorized prefetch raised score from 40 to 65; SIMD unrolling can reach 98.',
  ])
  ctl([
    'complete-branch',
    '--summary',
    'Vectorized prefetch reached score 65',
  ])
  console.log(JSON.stringify({ type: 'usage', tokensIn: 300, tokensOut: 120, costUsd: 0.005 }))
} else if (agentId === 'a2') {
  ctl([
    'post-message',
    '--channel',
    'dead-ends',
    '--body',
    'Cache-tiled accumulator overflowed L1 cache on small batches.',
  ])
  ctl([
    'complete-branch',
    '--summary',
    'Confirmed SIMD unrolling beats cache tiling (score 98)',
  ])
  console.log(JSON.stringify({ type: 'text', text: 'Recorded dead-end and completed branch.' }))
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
    expect(eventKinds[eventKinds.length - 1]).toBe('run_completed')

    const completed = ndjsonEvents[ndjsonEvents.length - 1]!
    expect(completed['outcome']).toBe('accepted')
    expect(completed['winnerAgentId']).toBe('a0')
    expect(completed['promotionTarget']).toBe(`branch sprawl/${runId}`)

    // Original user working tree MUST remain completely untouched (still baseline score 40).
    expect(readFileSync(join(repoDir, 'algorithm.js'), 'utf8')).toContain('score = 40')

    // Promoted branch contains the winning code AND inherited worktree artifact.
    const branchAlgorithm = execFileSync('git', ['show', `sprawl/${runId}:algorithm.js`], {
      cwd: repoDir,
      encoding: 'utf8',
    })
    expect(branchAlgorithm).toContain('score = 98')

    const branchPrefetch = execFileSync('git', ['show', `sprawl/${runId}:prefetch.txt`], {
      cwd: repoDir,
      encoding: 'utf8',
    })
    expect(branchPrefetch).toContain('inherited-from-a0')

    // Verify winner.patch and SPRAWL_REPORT.md exist with required sections.
    const resultDir = join(repoDir, '.sprawl', 'runs', runId, 'result')
    expect(existsSync(join(resultDir, 'winner.patch'))).toBe(true)
    const reportText = readFileSync(join(resultDir, 'SPRAWL_REPORT.md'), 'utf8')
    expect(reportText).toContain('## Run Summary')
    expect(reportText).toContain('## Winning Solution')
    expect(reportText).toContain('`a0`')
    expect(reportText).toContain('Vectorized prefetch')
    expect(reportText).toContain('## Agent Tree Overview')

    // Verify `sprawl status` and `sprawl inspect` against persisted SQLite state.
    const statusRes = await runCli(['status', runId, '--json'], { cwd: repoDir, homeDir })
    expect(statusRes.exitCode).toBe(0)
    const statusJson = z
      .object({
        run: z.object({ status: z.string() }),
        winnerProposal: z.object({ agentId: z.string(), summary: z.string() }),
      })
      .parse(JSON.parse(statusRes.stdout))
    expect(statusJson.run.status).toBe('completed')
    expect(statusJson.winnerProposal.agentId).toBe('a0')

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

  it('completes Scenario 2: repo-less open-ended research with sandboxes, shared artifacts, lead-first synthesis directly into [5] Result via ExposureRecordTui, and clean artifact export', async () => {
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

    const workerScriptPath = writeExecutableScript(
      join(scriptsDir, 'fake-research-worker.mjs'),
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
${WIN_CTL_SNIPPET}
const agentId = process.env.SPRAWL_AGENT_ID || ''
const workspace = process.env.SPRAWL_WORKSPACE_PATH || process.cwd()
const sharedDir = process.env.SPRAWL_SHARED_DIR || ''

function ctl(args) {
  return execSprawlCtl(args, { encoding: 'utf8' })
}

if (agentId === 'a0') {
  if (!existsSync(join(workspace, 'brief-input.txt'))) {
    console.error('Seeded brief-input.txt missing in sandbox')
    process.exit(1)
  }

  const stageFile = join(workspace, '.stage')
  const stage = existsSync(stageFile) ? Number(readFileSync(stageFile, 'utf8').trim()) : 0

  if (stage === 0) {
    mkdirSync(sharedDir, { recursive: true })
    writeFileSync(join(sharedDir, 'notes.md'), '# Shared Benchmarks\\n- p99 hit latency: 11ms\\n', 'utf8')
    writeFileSync(stageFile, '1', 'utf8')
    ctl([
      'spawn-children',
      '--children',
      JSON.stringify([
        { hypothesis: 'Regional PoP SWR analysis', angle: 'swr-latency' },
        { hypothesis: 'Static global TTL invalidation check', angle: 'static-ttl' },
      ]),
    ])
  } else if (stage === 1) {
    const msgs = ctl(['read-messages', '--all', '--json'])
    if (
      msgs.includes('Regional PoP hit ratio') &&
      msgs.includes('Static global TTL invalidation')
    ) {
      const sharedNotes = readFileSync(join(sharedDir, 'notes.md'), 'utf8')
      writeFileSync(
        join(workspace, 'final-analysis.md'),
        '# Final Edge Caching Architecture\\n## Executive Summary\\nAdopt SWR + coalescing.\\n## Risk Analysis\\nHandles origin failover.\\n' + sharedNotes,
        'utf8',
      )
      writeFileSync(stageFile, '2', 'utf8')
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
        'Final lead synthesis with risk analysis and executive summary',
        '--artifacts',
        'final-analysis.md',
        'shared/notes.md',
      ])
    }
  }
} else if (agentId === 'a1') {
  ctl([
    'post-message',
    '--channel',
    'findings',
    '--body',
    'Regional PoP hit ratio reaches 92% with stale-while-revalidate.',
  ])
  ctl(['complete-branch', '--summary', 'SWR hit ratio benchmarked at 92%'])
} else if (agentId === 'a2') {
  ctl([
    'post-message',
    '--channel',
    'dead-ends',
    '--body',
    'Static global TTL invalidation causes cross-region cache stampedes.',
  ])
  ctl(['complete-branch', '--summary', 'Refuted static global TTL approach'])
}
`,
    )

    writeProjectConfig(workDir, {
      defaultPool: ['worker-research'],
      profiles: {
        'worker-research': { harness: 'shell', command: workerScriptPath },
      },
    })

    const terminal = new VirtualTerminal({ columns: 120, rows: 30 })
    let tuiBridgeRef: TuiOrchestratorBridge | undefined
    let resultScreenText = ''

    const runId = 'run-e2e-research'
    const result = await runCli(
      [
        'run',
        'Research multi-region edge caching trade-offs',
        '-n',
        '2',
        '--max-depth',
        '2',
        '--max-agents',
        '8',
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
        onTuiCreated: (bridge) => {
          tuiBridgeRef = bridge
        },
        onOrchestratorCreated: (orchestrator: SwarmOrchestrator) => {
          orchestrator.onEvent((event: OrchestratorEvent) => {
            if (event.type === 'deliverable_ready') {
              setTimeout(() => {
                if (tuiBridgeRef !== undefined) {
                  // Delivering a new result auto-switches straight to [5] Result once
                  expect(tuiBridgeRef.app.getActiveTab()).toBe('result')
                  resultScreenText = tuiBridgeRef.app
                    .renderFrame(120, 30)
                    .map(stripTerminalSequences)
                    .join('\n')
                  // Manual switch back to [1] Chat shows the inline Deliverable card & shortcut
                  terminal.sendInput('\x1b1')
                  expect(tuiBridgeRef.app.getActiveTab()).toBe('channel')
                  const chatScreen = tuiBridgeRef.app
                    .renderFrame(120, 30)
                    .map(stripTerminalSequences)
                    .join('\n')
                  expect(chatScreen).toContain('DELIVERABLE')
                  expect(chatScreen).toContain('[5] Open in Result')
                  terminal.sendInput('\x1b5')
                }
                terminal.sendInput('\t')
                terminal.sendInput('q')
              }, 25)
            }
          })
        },
      },
    )

    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    expect(resultScreenText).toContain('RESULT · COMPLETE')
    expect(resultScreenText).toContain('Final lead synthesis')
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
    expect(reportText).toContain('`a0`')
    expect(reportText).toContain('Static global TTL invalidation')

    // Original source directory was never polluted with exported artifacts.
    expect(existsSync(join(workDir, 'final-analysis.md'))).toBe(false)
    expect(existsSync(join(workDir, 'SPRAWL_REPORT.md'))).toBe(false)

    const statusRes = await runCli(['status', runId, '--json'], { cwd: workDir, homeDir })
    expect(statusRes.exitCode).toBe(0)
    const statusJson = z
      .object({
        run: z.object({ status: z.string(), winnerProposalId: z.string().nullable() }),
        proposals: z.array(
          z.object({
            agentId: z.string(),
            humanDecision: z.string().nullable(),
          }),
        ),
      })
      .parse(JSON.parse(statusRes.stdout))
    expect(statusJson.run.winnerProposalId).not.toBeNull()
    expect(
      statusJson.proposals.some((p) => p.agentId === 'a0' && p.humanDecision === 'accepted'),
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
    const agentScript = writeExecutableScript(
      join(scriptsDir, 'fake-resumable.mjs'),
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
${WIN_CTL_SNIPPET}
const workspace = process.env.SPRAWL_WORKSPACE_PATH || process.cwd()
const agentId = process.env.SPRAWL_AGENT_ID || ''

if (!existsSync(${JSON.stringify(markerFile)})) {
  // Wait briefly until paused by user on first run.
  await new Promise((resolve) => setTimeout(resolve, 15_000))
  process.exit(0)
}

if (agentId === 'a0') {
  writeFileSync(join(workspace, 'answer.txt'), 'resumed-ok\\n', 'utf8')
  execSprawlCtl(['propose-solution', '--summary', 'Solved after resume', '--artifacts', 'answer.txt'])
}
`,
    )

    writeProjectConfig(workDir, {
      defaultPool: ['worker-a'],
      profiles: {
        'worker-a': { harness: 'shell', command: agentScript },
      },
    })

    const runId = 'run-e2e-resume'
    const terminal = new VirtualTerminal({ columns: 100, rows: 24 })
    let sentQuit = false

    const firstResult = await runCli(
      ['run', 'Pause and resume test', '-n', '1', '--max-depth', '1', '--output', outputDir],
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
                terminal.sendInput('\t')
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
    const agentScript = writeExecutableScript(
      join(scriptsDir, 'fake-cap-resumable.mjs'),
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
${WIN_CTL_SNIPPET}
const agentId = process.env.SPRAWL_AGENT_ID || ''

if (!existsSync(${JSON.stringify(markerFile)})) {
  await new Promise((resolve) => setTimeout(resolve, 15_000))
  process.exit(0)
}

if (agentId === 'a0') {
  execSprawlCtl(['propose-solution', '--summary', 'Solved after cap clear + resume'])
}
`,
    )

    // Persist maxTime & maxCost on disk in .sprawl/config.json
    writeProjectConfig(workDir, {
      maxTime: '60m',
      maxCost: 25,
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
                // Switch to Nav mode via Tab, open in-run 'c' Settings overlay, clear Max time (index 2) & Max cost (index 3) via "none"
                terminal.sendInput('\t')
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
          if (event.type === 'deliverable_ready') {
            setTimeout(() => {
              resumeTerminal.sendInput('\t')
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
      expect(persistedRun?.winnerProposalId).not.toBeNull()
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

    const patchAgent = writeExecutableScript(
      join(scriptsDir, 'patch-agent.mjs'),
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
${WIN_CTL_SNIPPET}
const workspace = process.env.SPRAWL_WORKSPACE_PATH || process.cwd()
writeFileSync(join(workspace, 'target.txt'), 'after-patch\\n', 'utf8')
execSprawlCtl(['propose-solution', '--summary', 'Updated target.txt'])
`,
    )
    writeProjectConfig(repoDir, {
      defaultPool: ['patch-worker'],
      profiles: { 'patch-worker': { harness: 'shell', command: patchAgent } },
    })

    const patchRes = await runCli(
      ['run', 'Patch target.txt', '-n', '1', '--max-depth', '1', '--headless'],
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
    const slowAgent = writeExecutableScript(
      join(scriptsDir, 'slow-agent.mjs'),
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

  it('tolerates legacy config keys (leadFraming, criticProfile, verify*) in .sprawl/config.json during headless execution', async () => {
    const tempRoot = makeTempDir('sprawl-e2e-legacy-cfg-')
    const homeDir = join(tempRoot, 'home')
    const workDir = join(tempRoot, 'work')
    const scriptsDir = join(tempRoot, 'scripts')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    mkdirSync(scriptsDir, { recursive: true })

    const workerScript = writeExecutableScript(
      join(scriptsDir, 'legacy-worker.mjs'),
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
${WIN_CTL_SNIPPET}
execSprawlCtl(['propose-solution', '--summary', 'Completed with legacy config keys tolerated'])
`,
    )

    writeProjectConfig(workDir, {
      leadFraming: false,
      criticProfile: 'old-critic',
      verify: 'npm test',
      verifyMode: 'numeric',
      direction: 'min',
      targetScore: 10,
      defaultPool: ['worker-legacy'],
      profiles: { 'worker-legacy': { harness: 'shell', command: workerScript } },
    })

    const res = await runCli(['run', 'Run with legacy config', '-n', '1', '--headless'], {
      cwd: workDir,
      homeDir,
      runIdFactory: () => 'run-legacy-cfg',
      stopGraceMs: 250,
    })

    expect(res.exitCode).toBe(0)
    expect(res.stderr).toBe('')
    expect(res.stdout).toContain('"event":"run_completed"')
    expect(res.stdout).toContain('"winnerAgentId":"a0"')
  }, 30_000)

  it('persists sprawl resume CLI overrides to SQLite runs so resumed limits take effect at runtime', async () => {
    const tempRoot = makeTempDir('sprawl-e2e-resume-overrides-')
    const homeDir = join(tempRoot, 'home')
    const workDir = join(tempRoot, 'work')
    const scriptsDir = join(tempRoot, 'scripts')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    mkdirSync(scriptsDir, { recursive: true })

    const resumeFlag = join(tempRoot, 'resume-go.flag')

    const workerScript = writeExecutableScript(
      join(scriptsDir, 'resumable-limits.mjs'),
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
${WIN_CTL_SNIPPET}
if (!existsSync(${JSON.stringify(resumeFlag)})) {
  await new Promise((resolve) => setTimeout(resolve, 15_000))
  process.exit(0)
}

execSprawlCtl(['propose-solution', '--summary', 'Completed with updated limits'])
`,
    )

    writeProjectConfig(workDir, {
      defaultPool: ['worker-lim'],
      profiles: { 'worker-lim': { harness: 'shell', command: workerScript } },
    })

    const runId = 'run-resume-overrides'
    const terminal = new VirtualTerminal({ columns: 100, rows: 24 })
    let sentQuit = false

    const first = await runCli(
      [
        'run',
        'Resume limit override test',
        '-n',
        '1',
        '--max-depth',
        '1',
        '--max-agents',
        '2',
        '--max-concurrent',
        '1',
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
                terminal.sendInput('\t')
                terminal.sendInput('q')
              }, 20)
            }
          })
        },
      },
    )

    expect(first.exitCode).toBe(0)
    expect(first.stdout).toContain(`SPRAWL PAUSED · ${runId}`)

    writeFileSync(resumeFlag, '1\n', 'utf8')
    let snapshotMaxConcurrent = 0
    let snapshotMaxAgents = 0
    let snapshotMaxDepth = 0

    const resumed = await runCli(
      [
        'resume',
        runId,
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
    expect(finalEvent['event']).toBe('run_completed')
    expect(finalEvent['outcome']).toBe('accepted')

    const statusRes = await runCli(['status', runId, '--json'], { cwd: workDir, homeDir })
    expect(statusRes.exitCode).toBe(0)
    const statusJson = z
      .object({
        run: z.object({
          status: z.string(),
          maxConcurrent: z.number(),
          maxAgents: z.number(),
          maxDepth: z.number(),
        }),
      })
      .parse(JSON.parse(statusRes.stdout))
    expect(statusJson.run.status).toBe('completed')
    expect(statusJson.run.maxConcurrent).toBe(3)
    expect(statusJson.run.maxAgents).toBe(8)
    expect(statusJson.run.maxDepth).toBe(3)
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
    writeFileSync(
      workerScript,
      `import { writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
${WIN_CTL_SNIPPET}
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

execSprawlCtl([
  'propose-solution',
  '--summary', 'Completed shared-mode analysis and in-place update',
  '--artifacts', notePath,
  '--json',
], { stdio: 'inherit' })
console.log('shared-mode worker finished')
`,
      'utf8',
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
        '--workspace-mode',
        'shared',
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
    expect(captured.sharedDir).toContain(join('.sprawl', 'runs', runId, 'shared', 'a0'))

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
    expect(readFileSync(join(repoDir, 'in-place-fix.txt'), 'utf8')).toBe('written by a0\n')

    // Verify SPRAWL_REPORT.md + exported artifact written cleanly
    const exportedReport = join(outputDir, 'SPRAWL_REPORT.md')
    expect(existsSync(exportedReport)).toBe(true)
    expect(readFileSync(exportedReport, 'utf8')).toContain('| Workspace Mode | `shared` |')
    expect(readFileSync(join(outputDir, 'shared', 'a0', 'findings-report.md'), 'utf8')).toContain(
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
          maxDepth: 2,
          maxAgents: 8,
          maxConcurrent: 2,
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

    const agentScript = writeExecutableScript(
      join(scriptsDir, 'fake-followup-agent.mjs'),
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
${WIN_CTL_SNIPPET}
const prompt = readFileSync(0, 'utf8')
function ctl(args) {
  return execSprawlCtl(args, { encoding: 'utf8' })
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

    // 1. Continuous interactive TUI stays open after Deliverable 1 -> user types directly in Composer -> Deliverable 2 arrives without restarting the run -> Tab + q exits cleanly
    const runId = 'run-e2e-followup'
    const terminal = new VirtualTerminal({ columns: 120, rows: 30 })
    let deliverableCount = 0
    let bridgeRef: TuiOrchestratorBridge | undefined

    const interactiveRes = await runCli(
      ['run', 'Explain caching strategy', '-n', '2', '--max-depth', '2', '--max-agents', '4'],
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
            if (event.type !== 'deliverable_ready') {
              return
            }
            deliverableCount += 1
            const checkpoint = deliverableCount
            setTimeout(() => {
              if (checkpoint === 1) {
                const screen = bridgeRef?.app
                  .renderFrame(120, 30)
                  .map(stripTerminalSequences)
                  .join('\n')
                expect(screen).toContain('DELIVERABLE')
                expect(screen).toContain('To: a0 ▾')
                // Composer is already focused: type follow-up directly and press Enter
                for (const ch of 'in-tui second turn') {
                  terminal.sendInput(ch)
                }
                terminal.sendInput('\r')
              } else {
                terminal.sendInput('\t')
                terminal.sendInput('q')
              }
            }, 25)
          })
        },
      },
    )

    expect(interactiveRes.exitCode).toBe(0)
    expect(deliverableCount).toBe(2)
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
    const agentScript = writeExecutableScript(
      join(scriptsDir, 'fake-override-agent.mjs'),
      `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
${WIN_CTL_SNIPPET}
appendFileSync(
  ${JSON.stringify(captureLogPath)},
  JSON.stringify({
    agentId: process.env.SPRAWL_AGENT_ID || '',
    model: process.env.SPRAWL_MODEL || null,
    effort: process.env.SPRAWL_EFFORT || null,
  }) + '\\n',
  'utf8',
)
execSprawlCtl(['propose-solution', '--summary', 'Recorded model & effort overrides'])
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

  it('registers active run PID during execution and gracefully pauses + relaunches sprawl resume <run-id> on U reload', async () => {
    const root = makeTempDir('sprawl-runner-reload-')
    const workDir = join(root, 'workspace')
    const homeDir = join(root, 'home')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    writeUpdateState(
      {
        last_checked_at: new Date().toISOString(),
        latest_version: '9.9.9',
        staged_version: '9.9.9',
        channel: 'standalone',
        last_error: null,
      },
      homeDir,
    )

    const relaunchCalls: Array<readonly string[]> = []
    let activeDuringRun = false
    const term = new VirtualTerminal({ columns: 120, rows: 30 })

    const liveDriver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true, version: '1.0.0' }
      },
      async start(options) {
        activeDuringRun = hasLiveActiveRuns({ homeDir })
        const queue = new AsyncEventQueue<AgentTurnEvent>()
        const sessionId = options.resumeSessionId ?? `sess-${options.agentId}`
        const handle: AgentSessionHandle = {
          pid: undefined,
          get sessionId() {
            return sessionId
          },
          events: () => queue,
          sendTurn: async () => {},
          stop: async () => {
            queue.close()
          },
        }
        return handle
      },
    }
    const fakeDrivers = new Map<HarnessKind, CliDriver>([['agy', liveDriver]])

    const runId = 'run-reload-live-1'
    const res = await runCli(['run', 'Verify U reload during live run'], {
      cwd: workDir,
      homeDir,
      terminal: term,
      isInteractiveTty: true,
      env: { SPRAWL_NO_AUTO_UPDATE: '1' },
      updateChannelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      detectAvailable: () => ['agy'],
      drivers: fakeDrivers,
      runIdFactory: () => runId,
      watchdog: { intervalMs: 50 },
      stopGraceMs: 100,
      relaunchExecutable: async (args, opts) => {
        expect(hasLiveActiveRuns({ homeDir })).toBe(false)
        expect(opts?.channelInfo).toEqual({
          channel: 'standalone',
          binaryPath: '/usr/local/bin/sprawl',
        })
        relaunchCalls.push(args)
        return 7
      },
      onOrchestratorCreated: (orchestrator) => {
        orchestrator.onEvent((event) => {
          if (event.type === 'agent_spawned' && event.agent.id === 'a0') {
            setTimeout(() => {
              term.sendInput('\t') // composer -> nav
              term.sendInput('U') // trigger reload
            }, 30)
          }
        })
      },
    })

    expect(activeDuringRun).toBe(true)
    expect(hasLiveActiveRuns({ homeDir })).toBe(false)
    expect(relaunchCalls).toEqual([['resume', runId]])
    expect(res.exitCode).toBe(7)

    // Verify SQLite WAL was flushed cleanly and run remains resumable by `sprawl resume <run-id>`
    const runDir = resolveRunDirectory(runId, { cwd: workDir, homeDir })
    const store = SprawlStore.openForRunDir(runDir, { readOnly: true })
    try {
      const persisted = store.getRun(runId)
      expect(persisted?.status).toBe('running')
    } finally {
      store.close()
    }
  }, 15_000)

  it('relaunches sprawl resume <run-id> cleanly on U reload from a completed run in post-completion TUI', async () => {
    const root = makeTempDir('sprawl-runner-post-reload-')
    const workDir = join(root, 'workspace')
    const homeDir = join(root, 'home')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    writeUpdateState(
      {
        last_checked_at: new Date().toISOString(),
        latest_version: '9.9.9',
        staged_version: '9.9.9',
        channel: 'npm',
        last_error: null,
      },
      homeDir,
    )

    const relaunchCalls: Array<readonly string[]> = []
    const term = new VirtualTerminal({ columns: 120, rows: 30 })

    const completingDriver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true, version: '1.0.0' }
      },
      async start(options) {
        const queue = new AsyncEventQueue<AgentTurnEvent>()
        const sessionId = options.resumeSessionId ?? `sess-${options.agentId}`
        const handle: AgentSessionHandle = {
          pid: undefined,
          get sessionId() {
            return sessionId
          },
          events: () => queue,
          sendTurn: async () => {},
          stop: async () => {
            queue.close()
          },
        }
        queueMicrotask(() => {
          queue.push({ type: 'text', text: 'Completed post-reload test' })
          queue.push({ type: 'turn_complete', sessionId })
        })
        return handle
      },
    }
    const fakeDrivers = new Map<HarnessKind, CliDriver>([['agy', completingDriver]])
    const runId = 'run-reload-post-1'

    const res = await runCli(['run', 'Verify post-completion U reload'], {
      cwd: workDir,
      homeDir,
      terminal: term,
      isInteractiveTty: true,
      env: { SPRAWL_NO_AUTO_UPDATE: '1' },
      updateChannelInfo: { channel: 'npm' },
      detectAvailable: () => ['agy'],
      drivers: fakeDrivers,
      runIdFactory: () => runId,
      watchdog: { intervalMs: 50 },
      stopGraceMs: 100,
      relaunchExecutable: async (args) => {
        expect(hasLiveActiveRuns({ homeDir })).toBe(false)
        relaunchCalls.push(args)
        return 0
      },
      onOrchestratorCreated: (orchestrator) => {
        orchestrator.onEvent((event) => {
          if (event.type === 'lead_waiting_human') {
            setTimeout(() => {
              term.sendInput('\t') // composer -> nav
              term.sendInput('U') // trigger reload
            }, 30)
          }
        })
      },
    })

    expect(relaunchCalls).toEqual([['resume', runId]])
    expect(res.exitCode).toBe(0)
    expect(hasLiveActiveRuns({ homeDir })).toBe(false)

    // Verify enterPostCompletion releases active-runs while idle and supports U reload
    const postTerm = new VirtualTerminal({ columns: 120, rows: 30 })
    const postRelaunchCalls: Array<readonly string[]> = []
    let activeWhileIdleInPostCompletion = true
    const failingDriver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true, version: '1.0.0' }
      },
      async start(options) {
        const queue = new AsyncEventQueue<AgentTurnEvent>()
        const sessionId = options.resumeSessionId ?? `sess-${options.agentId}`
        const handle: AgentSessionHandle = {
          pid: undefined,
          get sessionId() {
            return sessionId
          },
          events: () => queue,
          sendTurn: async () => {},
          stop: async () => {
            queue.close()
          },
        }
        queueMicrotask(() => {
          queue.push({ type: 'error', text: 'simulated failure', isError: true })
          queue.push({ type: 'exit', exitCode: 1 })
          queue.close()
        })
        return handle
      },
    }
    const postRunId = 'run-reload-post-idle-2'
    const postRes = await runCli(['run', 'Verify idle post-completion active-runs release'], {
      cwd: workDir,
      homeDir,
      terminal: postTerm,
      isInteractiveTty: true,
      env: { SPRAWL_NO_AUTO_UPDATE: '1' },
      updateChannelInfo: { channel: 'npm' },
      detectAvailable: () => ['agy'],
      drivers: new Map<HarnessKind, CliDriver>([['agy', failingDriver]]),
      runIdFactory: () => postRunId,
      watchdog: { intervalMs: 50 },
      stopGraceMs: 100,
      relaunchExecutable: async (args) => {
        postRelaunchCalls.push(args)
        return 0
      },
      onOrchestratorCreated: (orchestrator) => {
        orchestrator.onEvent((event) => {
          if (event.type === 'run_finished') {
            setTimeout(() => {
              activeWhileIdleInPostCompletion = hasLiveActiveRuns({ homeDir })
              postTerm.sendInput('\t')
              postTerm.sendInput('U')
            }, 40)
          }
        })
      },
    })

    expect(activeWhileIdleInPostCompletion).toBe(false)
    expect(postRelaunchCalls).toEqual([['resume', postRunId]])
    expect(postRes.exitCode).toBe(0)
    expect(hasLiveActiveRuns({ homeDir })).toBe(false)

    // End-to-end U reload on a completed run: relaunchExecutable invokes real runCli(['resume', id])
    // and hydrates post-completion cleanly without INVALID_STATE (exit 0 on quit).
    const completedRunId = 'run-reload-completed-e2e'
    const completedDir = resolveRunDirectory(completedRunId, { cwd: workDir, homeDir })
    const completedStore = SprawlStore.openForRunDir(completedDir)
    const createdCompleted = completedStore.createRun({
      id: completedRunId,
      prompt: 'Completed run for U reload E2E',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: workDir,
      baseCommit: null,
      status: 'running',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
      verifyCmd: null,
      verifyMode: null,
      verifyDirection: null,
      targetScore: null,
      config: { workspaceMode: 'sandbox' },
    })
    const completedLead = completedStore.createAgent({
      id: 'a0',
      runId: createdCompleted.run.id,
      parentId: null,
      depth: 0,
      role: 'worker',
      hypothesis: 'Root lead',
      angle: 'Coordinate',
      profileName: 'agy-default',
      harness: 'agy',
      model: null,
      status: 'completed',
      workspacePath: completedDir.runDir,
      scopedChannelId: createdCompleted.channels.rootScoped.id,
    })
    const completedProposal = completedStore.createProposal({
      id: 'prop-completed-e2e',
      runId: createdCompleted.run.id,
      agentId: completedLead.id,
      summary: 'Implemented fix cleanly',
      artifacts: [],
    })
    completedStore.setRunWinnerProposal(createdCompleted.run.id, completedProposal.id)
    completedStore.updateRunStatus(createdCompleted.run.id, 'completed')
    completedStore.appendEvent({
      runId: createdCompleted.run.id,
      agentId: completedLead.id,
      kind: 'run_finished',
      payload: {
        outcome: 'solved',
        stopReason: 'Solution accepted',
        winnerProposalId: completedProposal.id,
        reportPath: completedDir.resultFilePath('SPRAWL_REPORT.md'),
        durationMs: 12_345,
        promotionTarget: 'exported /tmp/out',
      },
    })
    completedStore.close()

    const reloadTerm1 = new VirtualTerminal({ columns: 120, rows: 30 })
    const reloadTerm2 = new VirtualTerminal({ columns: 120, rows: 30 })
    let reloadedPostCompletionActive = false
    let reloadedStderr = ''
    const completedReloadRes = await runCli(['resume', completedRunId], {
      cwd: workDir,
      homeDir,
      terminal: reloadTerm1,
      isInteractiveTty: true,
      env: { SPRAWL_NO_AUTO_UPDATE: '1' },
      updateChannelInfo: { channel: 'npm' },
      detectAvailable: () => ['agy'],
      drivers: fakeDrivers,
      relaunchExecutable: async (args) => {
        expect(args).toEqual(['resume', completedRunId])
        expect(hasLiveActiveRuns({ homeDir })).toBe(false)
        const childRes = await runCli(args, {
          cwd: workDir,
          homeDir,
          terminal: reloadTerm2,
          isInteractiveTty: true,
          env: { SPRAWL_NO_AUTO_UPDATE: '1' },
          updateChannelInfo: { channel: 'npm' },
          detectAvailable: () => ['agy'],
          drivers: fakeDrivers,
          onTuiCreated: (bridge) => {
            setTimeout(() => {
              reloadedPostCompletionActive = bridge.isPostCompletionActive()
              reloadTerm2.sendInput('\t')
              reloadTerm2.sendInput('q')
            }, 40)
          },
        })
        reloadedStderr = childRes.stderr
        return childRes.exitCode
      },
      onTuiCreated: (bridge) => {
        setTimeout(() => {
          expect(bridge.isPostCompletionActive()).toBe(true)
          expect(hasLiveActiveRuns({ homeDir })).toBe(false)
          reloadTerm1.sendInput('\t')
          reloadTerm1.sendInput('U')
        }, 40)
      },
    })

    expect(completedReloadRes.exitCode).toBe(0)
    expect(completedReloadRes.stderr).toBe('')
    expect(reloadedPostCompletionActive).toBe(true)
    expect(reloadedStderr).toBe('')
    expect(hasLiveActiveRuns({ homeDir })).toBe(false)

    // Failed terminal run also reopens cleanly in interactive post-completion without INVALID_STATE
    const failedReloadTerm = new VirtualTerminal({ columns: 120, rows: 30 })
    let failedPostCompletionActive = false
    const failedReloadRes = await runCli(['resume', postRunId], {
      cwd: workDir,
      homeDir,
      terminal: failedReloadTerm,
      isInteractiveTty: true,
      env: { SPRAWL_NO_AUTO_UPDATE: '1' },
      updateChannelInfo: { channel: 'npm' },
      detectAvailable: () => ['agy'],
      drivers: new Map<HarnessKind, CliDriver>([['agy', failingDriver]]),
      onTuiCreated: (bridge) => {
        setTimeout(() => {
          failedPostCompletionActive = bridge.isPostCompletionActive()
          failedReloadTerm.sendInput('\t')
          failedReloadTerm.sendInput('q')
        }, 40)
      },
    })
    expect(failedPostCompletionActive).toBe(true)
    expect(failedReloadRes.stderr).not.toContain('INVALID_STATE')
    expect(failedReloadRes.stderr).toBe('')

    // Headless `sprawl resume <terminal-run-id>` still rejects with INVALID_STATE
    const headlessTerminalRes = await runCli(['resume', completedRunId, '--headless'], {
      cwd: workDir,
      homeDir,
      env: { SPRAWL_NO_AUTO_UPDATE: '1' },
      detectAvailable: () => ['agy'],
      drivers: fakeDrivers,
    })
    expect(headlessTerminalRes.exitCode).not.toBe(0)
    expect(headlessTerminalRes.stderr).toContain('already in terminal status')
  }, 15_000)
})
