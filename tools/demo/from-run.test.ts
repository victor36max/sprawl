import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createRunDirectory,
  mergeAddressingMetadata,
  resolveMessageAddressing,
  SprawlStore,
  type RunDirectory,
} from '@/store/index'
import type { ExposureState } from '@/tui/index'
import { WINNER_PATCH_FILENAME } from '@/workspace/index'
import {
  buildFastForwardKeyframes,
  createPathSanitizer,
  formatHistoricalTranscript,
  loadHistoricalRunReplay,
  resolveHistoricalRunSource,
  sanitizeExposureState,
  sanitizeRunFilename,
  type TimelineCandidate,
} from './from-run'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

interface FixtureRunOptions {
  readonly runId?: string
  readonly baseDir: string
  readonly scope?: 'project' | 'home'
  readonly rootPath?: string
  readonly includeLogs?: boolean
  readonly corruptLogLine?: boolean
  readonly includeDeliverable?: boolean
}

function createFixtureHistoricalRun(options: FixtureRunOptions): {
  readonly runDir: RunDirectory
  readonly runId: string
  readonly rootPath: string
} {
  const runId = options.runId ?? 'hist-run-01'
  const rootPath = options.rootPath ?? '/Users/alice/code/acme-secret-repo'
  const runDir = createRunDirectory(
    runId,
    options.scope === 'home'
      ? { homeDir: options.baseDir, scope: 'home' }
      : { cwd: options.baseDir, projectRoot: options.baseDir, scope: 'project' },
  )

  const baseMs = Date.parse('2026-11-15T09:00:00.000Z')
  let clockMs = baseMs
  const setSec = (sec: number): void => {
    clockMs = baseMs + sec * 1000
  }

  using store = SprawlStore.openForRunDir(runDir, { clock: () => new Date(clockMs) })
  const { run, channels } = store.createRun({
    id: runId,
    mode: 'repo',
    rootPath,
    prompt: `Fix race condition in ${rootPath}/src/checkout.ts reported by /home/bob/repro.sh`,
    branchFactor: 3,
    maxConcurrent: 4,
    maxAgents: 12,
    maxDepth: 3,
  })

  // t=0s: Lead spawns
  const a0 = store.createAgent({
    id: 'a0',
    runId: run.id,
    parentId: null,
    depth: 0,
    hypothesis: `Coordinate fix in ${rootPath}`,
    angle: 'Lead',
    harness: 'agy',
    profileName: 'agy-pro',
    workspacePath: runDir.worktreePath('a0'),
    status: 'running',
  })
  store.appendEvent({
    runId: run.id,
    agentId: a0.id,
    kind: 'agent_spawned',
    payload: { agentId: 'a0', harness: 'agy' },
  })

  // t=10s: Cohort spawned (a1 explorer, a2 falsifier, a3 synthesizer)
  setSec(10)
  const a1 = store.createAgent({
    id: 'a1',
    runId: run.id,
    parentId: 'a0',
    depth: 1,
    hypothesis: `Trace webhook retry in ${rootPath}/src/pay.ts`,
    angle: 'Webhook trace',
    harness: 'codex',
    profileName: 'codex',
    workspacePath: runDir.worktreePath('a1'),
    specialization: 'explorer',
    status: 'running',
  })
  const a2 = store.createAgent({
    id: 'a2',
    runId: run.id,
    parentId: 'a0',
    depth: 1,
    hypothesis: 'Attempt to break idempotency key fix',
    angle: 'Adversarial failover check',
    harness: 'claude',
    profileName: 'claude',
    workspacePath: runDir.worktreePath('a2'),
    specialization: 'falsifier',
    status: 'running',
  })
  store.appendEvent({
    runId: run.id,
    agentId: 'a0',
    kind: 'children_spawned',
    payload: { parentId: 'a0', childIds: ['a1', 'a2'] },
  })

  // t=25s: Agent asks user a question
  setSec(25)
  const { question } = store.createUserQuestion({
    runId: run.id,
    agentId: 'a0',
    question: `Should we migrate legacy keys under ${rootPath}/db?`,
    options: [
      { label: 'Keep backward compatible', description: 'Support old + new key format' },
      { label: 'Hard cutover' },
    ],
  })
  store.appendEvent({
    runId: run.id,
    agentId: 'a0',
    kind: 'user_question_requested',
    payload: { questionId: question.id },
  })

  // t=40s: User answers question
  setSec(40)
  store.answerUserQuestion(question.id, 'Keep backward compatible')
  store.appendEvent({
    runId: run.id,
    agentId: 'a0',
    kind: 'user_question_resolved',
    payload: { questionId: question.id },
  })

  // t=55s: a1 logs a dead end
  setSec(55)
  store.postChannelMessage({
    runId: run.id,
    channelId: channels.deadEnds.id,
    senderAgentId: 'a1',
    senderLabel: 'a1',
    body: `In-memory mutex under ${rootPath}/src/lock.ts fails across regions`,
    metadata: {
      source: 'post_message',
      hypothesis: 'In-memory mutex prevents double charge',
      rootCause: `Process-local mutex in ${rootPath}/src/lock.ts does not synchronize EU failover`,
      reopenIf: 'Single-region deployment only',
    },
  })

  // t=70s: a1 posts a finding
  setSec(70)
  const runAgents = store.listAgents(run.id)
  const addressing = resolveMessageAddressing({
    sender: a1,
    runAgents,
    to: ['a2', 'a0'],
    body: `Deterministic key pay_order_id verified against /Users/alice/tmp/trace.log`,
  })
  store.postChannelMessage({
    runId: run.id,
    channelId: channels.findings.id,
    senderAgentId: 'a1',
    senderLabel: 'a1',
    metadata: mergeAddressingMetadata(null, addressing),
    body: `Deterministic key pay_order_id verified against /Users/alice/tmp/trace.log`,
  })

  // t=90s: a1 completes + elite archived
  setSec(90)
  store.transitionAgentStatus('a1', 'completed')
  store.appendEvent({
    runId: run.id,
    agentId: 'a1',
    kind: 'branch_completed',
    payload: { targetAgentId: 'a1', parentAgentId: 'a0', summary: 'Implemented pay_order_id key' },
  })
  store.upsertElite({
    runId: run.id,
    agentId: 'a1',
    niche: 'idempotency-key',
    harness: 'codex',
    profileName: 'codex',
    summary: 'Deterministic payment key',
    evidence: '100/100 chaos replay passes',
    score: 99,
  })
  store.appendEvent({
    runId: run.id,
    agentId: 'a1',
    kind: 'elite_recorded',
    payload: { agentId: 'a1', niche: 'idempotency-key', score: 99 },
  })

  // t=110s: a2 falsifier returns SURVIVED verdict & completes
  setSec(110)
  store.postChannelMessage({
    runId: run.id,
    channelId: channels.findings.id,
    senderAgentId: 'a2',
    senderLabel: 'a2',
    metadata: { specialization: 'falsifier', falsificationVerdict: 'SURVIVED' },
    body: '[Falsification Verdict: SURVIVED] Killed US worker mid-charge; EU replay returned same charge ID.',
  })
  store.transitionAgentStatus('a2', 'completed')
  store.appendEvent({
    runId: run.id,
    agentId: 'a2',
    kind: 'branch_completed',
    payload: {
      targetAgentId: 'a2',
      parentAgentId: 'a0',
      falsificationVerdict: 'SURVIVED',
      summary: '[Falsification Verdict: SURVIVED] Failover replay deduplicated cleanly',
    },
  })

  // t=125s: a0 cherry-picks from a1 (Composed)
  setSec(125)
  store.appendEvent({
    runId: run.id,
    agentId: 'a0',
    kind: 'branch_cherry_picked',
    payload: { targetAgentId: 'a0', sourceAgentId: 'a1', paths: ['src/checkout.ts'] },
  })

  // Record final SQLite usage totals
  store.recordAgentUsage(a0.id, { tokensIn: 12_000, tokensOut: 3_000, costUsd: 0.18 })
  store.recordAgentUsage(a1.id, { tokensIn: 9_000, tokensOut: 2_100, costUsd: 0.12 })
  store.recordAgentUsage(a2.id, { tokensIn: 6_500, tokensOut: 1_500, costUsd: 0.09 })

  // t=140s: deliverable ready & run completed
  setSec(140)
  if (options.includeDeliverable !== false) {
    const proposal = store.createProposal({
      runId: run.id,
      agentId: 'a0',
      sourceAgentId: 'a1',
      summary: `Unified idempotency key in ${rootPath}/src/checkout.ts verified under failover.`,
      artifacts: [`${rootPath}/src/checkout.ts`],
    })
    store.setRunWinnerProposal(run.id, proposal.id)
    store.appendEvent({
      runId: run.id,
      agentId: 'a0',
      kind: 'deliverable_ready',
      payload: {
        proposalId: proposal.id,
        agentId: 'a0',
        sourceAgentId: 'a1',
        promotionTarget: `branch sprawl/${run.id}`,
        reportPath: `${runDir.resultDir}/SPRAWL_REPORT.md`,
      },
    })
    store.transitionAgentStatus('a0', 'completed')
    store.updateRunStatus(run.id, 'completed')
    store.appendEvent({
      runId: run.id,
      agentId: 'a0',
      kind: 'run_finished',
      payload: { stopReason: 'deliverable_promoted' },
    })
  } else {
    store.updateRunStatus(run.id, 'running')
  }

  if (options.includeLogs !== false) {
    const iso = (sec: number): string => new Date(baseMs + sec * 1000).toISOString()
    const a0Log = [
      JSON.stringify({ timestamp: iso(1), type: 'session', sessionId: 's-a0' }),
      JSON.stringify({
        timestamp: iso(5),
        type: 'text',
        text: `Inspecting ${rootPath}/src/checkout.ts`,
      }),
      JSON.stringify({
        timestamp: iso(8),
        type: 'usage',
        tokensIn: 3_000,
        tokensOut: 600,
        costUsd: 0.04,
      }),
      JSON.stringify({ timestamp: iso(15), type: 'turn_complete' }),
      JSON.stringify({
        timestamp: iso(45),
        type: 'tool_call',
        toolName: 'read_file',
        toolSummary: `${rootPath}/src/pay.ts`,
        toolArgs: {
          Path: `${rootPath}/src/pay.ts`,
          extra: ['/home/bob/repro.sh'],
        },
      }),
      JSON.stringify({
        timestamp: iso(60),
        type: 'usage',
        tokensIn: 4_000,
        tokensOut: 1_000,
        costUsd: 0.06,
      }),
      JSON.stringify({ timestamp: iso(80), type: 'turn_complete' }),
      JSON.stringify({
        timestamp: iso(120),
        type: 'usage',
        tokensIn: 5_000,
        tokensOut: 1_400,
        costUsd: 0.08,
      }),
    ]
    if (options.corruptLogLine) {
      a0Log.splice(2, 0, '{truncated-json-line')
    }
    writeFileSync(runDir.agentLogPath('a0'), `${a0Log.join('\n')}\n`, 'utf8')

    const a1Log = [
      JSON.stringify({ timestamp: iso(12), type: 'session', sessionId: 's-a1' }),
      JSON.stringify({
        timestamp: iso(30),
        type: 'usage',
        tokensIn: 4_000,
        tokensOut: 900,
        costUsd: 0.05,
      }),
      JSON.stringify({ timestamp: iso(50), type: 'turn_complete' }),
      JSON.stringify({ timestamp: iso(65), type: 'text', text: 'Testing deterministic key' }),
      JSON.stringify({
        timestamp: iso(85),
        type: 'usage',
        tokensIn: 5_000,
        tokensOut: 1_200,
        costUsd: 0.07,
      }),
      JSON.stringify({ timestamp: iso(89), type: 'turn_complete' }),
    ]
    writeFileSync(runDir.agentLogPath('a1'), `${a1Log.join('\n')}\n`, 'utf8')
  }

  return { runDir, runId, rootPath }
}

describe('resolveHistoricalRunSource', () => {
  it('resolves explicit state.db, explicit run dir, project .sprawl/runs/<id>, and ~/.sprawl/runs/<id>', () => {
    const projectDir = makeTempDir('sprawl-proj-')
    const homeDir = makeTempDir('sprawl-home-')
    const projRun = createFixtureHistoricalRun({
      runId: 'proj-run-1',
      baseDir: projectDir,
      scope: 'project',
    })
    const homeRun = createFixtureHistoricalRun({
      runId: 'home-run-2',
      baseDir: homeDir,
      scope: 'home',
    })

    expect(resolveHistoricalRunSource(projRun.runDir.stateDbPath).stateDbPath).toBe(
      projRun.runDir.stateDbPath,
    )
    expect(resolveHistoricalRunSource(projRun.runDir.runDir).stateDbPath).toBe(
      projRun.runDir.stateDbPath,
    )
    expect(resolveHistoricalRunSource('proj-run-1', { cwd: projectDir, homeDir }).stateDbPath).toBe(
      projRun.runDir.stateDbPath,
    )
    expect(resolveHistoricalRunSource('home-run-2', { cwd: projectDir, homeDir }).stateDbPath).toBe(
      homeRun.runDir.stateDbPath,
    )
    expect(() =>
      resolveHistoricalRunSource('does-not-exist', { cwd: projectDir, homeDir }),
    ).toThrow(/Could not find historical run/)
  })

  it('falls through to .sprawl/runs/<id> for bare run IDs when a same-named directory without state.db exists in cwd', () => {
    const projectDir = makeTempDir('sprawl-bare-shadow-')
    const homeDir = makeTempDir('sprawl-bare-shadow-home-')
    const projRun = createFixtureHistoricalRun({
      runId: 'shadowed-run',
      baseDir: projectDir,
      scope: 'project',
    })
    const homeRun = createFixtureHistoricalRun({
      runId: 'home-shadowed-run',
      baseDir: homeDir,
      scope: 'home',
    })

    // Unrelated directories in cwd with the exact same names as the run IDs (no state.db inside)
    mkdirSync(join(projectDir, 'shadowed-run'), { recursive: true })
    mkdirSync(join(projectDir, 'home-shadowed-run'), { recursive: true })

    expect(
      resolveHistoricalRunSource('shadowed-run', { cwd: projectDir, homeDir }).stateDbPath,
    ).toBe(projRun.runDir.stateDbPath)
    expect(
      resolveHistoricalRunSource('home-shadowed-run', { cwd: projectDir, homeDir }).stateDbPath,
    ).toBe(homeRun.runDir.stateDbPath)

    // Explicit relative paths must still fail fast with a clear missing state.db error
    expect(() =>
      resolveHistoricalRunSource('./shadowed-run', { cwd: projectDir, homeDir }),
    ).toThrow(/does not contain state\.db/)
  })
})

describe('createPathSanitizer & sanitizeRunFilename', () => {
  it('always sanitizes home paths to ~ and applies stricter redaction under --redact', () => {
    const sample =
      'Edited /Users/alice/code/secret-app/src/pay.ts, /home/bob/scripts/run.sh, and /var/folders/xx/tmp/a.log'

    const defaultSanitizer = createPathSanitizer({
      homeDir: '/Users/alice',
      rootPath: '/Users/alice/code/secret-app',
      redact: false,
    })
    const defaultOut = defaultSanitizer(sample)
    expect(defaultOut).toContain('~/code/secret-app/src/pay.ts')
    expect(defaultOut).toContain('~/scripts/run.sh')
    expect(defaultOut).not.toContain('/Users/alice')
    expect(defaultOut).not.toContain('/home/bob')

    const redactedSanitizer = createPathSanitizer({
      homeDir: '/Users/alice',
      rootPath: '/Users/alice/code/secret-app',
      redact: true,
    })
    const redactedOut = redactedSanitizer(sample)
    expect(redactedOut).toContain('<repo>/src/pay.ts')
    expect(redactedOut).toContain('~/scripts/run.sh')
    expect(redactedOut).toContain('<path>')
    expect(redactedOut).not.toContain('secret-app')
    expect(redactedOut).not.toContain('/Users/alice')
    expect(redactedOut).not.toContain('/home/bob')
  })

  it('sanitizes run IDs into safe filenames', () => {
    expect(sanitizeRunFilename('run_2026-11-15.abc')).toBe('run_2026-11-15.abc')
    expect(sanitizeRunFilename('../weird/run id: 42!')).toBe('weird-run-id-42')
    expect(sanitizeRunFilename('...')).toBe('run')
  })

  it('recursively sanitizes stream entry toolArgs, completion resumeCommand, and Windows nested runDirPath', () => {
    const sanitize = createPathSanitizer({
      homeDir: '/Users/alice',
      rootPath: '/Users/alice/code/secret-app',
      redact: true,
    })

    const rawState: ExposureState = {
      runId: 'r-sanitize',
      mode: 'repo',
      status: 'completed',
      branchFactor: 2,
      activeSlots: 0,
      maxConcurrent: 2,
      totalNodes: 1,
      maxAgents: 4,
      currentDepth: 0,
      maxDepth: 2,
      elapsedLabel: '10s',
      agents: [],
      channelMessages: [],
      findings: [],
      deadEnds: [],
      streamEntries: [
        {
          id: 's1',
          agentId: 'a0',
          timestamp: '09:00:01',
          kind: 'tool',
          eventKind: 'tool_call',
          text: 'read_file /Users/alice/code/secret-app/src/a.ts',
          toolName: 'read_file',
          toolArgs: {
            Path: '/Users/alice/code/secret-app/src/a.ts',
            nested: {
              env: ['/home/bob/.env', '/Users/alice/code/secret-app/config.json'],
              count: 3,
              ok: true,
              empty: null,
            },
          },
        },
      ],
      completion: {
        outcome: 'completed',
        resumeCommand: 'sprawl resume /Users/alice/code/secret-app/.sprawl/runs/r-sanitize',
      },
    }

    const sanitized = sanitizeExposureState(rawState, sanitize)
    expect(sanitized.streamEntries[0]?.toolArgs).toEqual({
      Path: '<repo>/src/a.ts',
      nested: {
        env: ['~/.env', '<repo>/config.json'],
        count: 3,
        ok: true,
        empty: null,
      },
    })
    expect(sanitized.completion?.resumeCommand).toBe('sprawl resume <repo>/.sprawl/runs/r-sanitize')

    const winSanitize = createPathSanitizer({
      homeDir: '/Users/alice',
      rootPath: 'C:\\Users\\alice\\secret-repo',
      runDirPath: 'C:\\Users\\alice\\secret-repo\\.sprawl\\runs\\r1',
      redact: true,
    })
    const winOut = winSanitize('C:\\Users\\alice\\secret-repo\\.sprawl\\runs\\r1\\result')
    expect(winOut).toBe('<repo>\\.sprawl\\runs\\r1\\result')
    expect(winOut).not.toContain('secret-repo')
    expect(winOut).not.toContain('<run-dir>')
  })
})

describe('buildFastForwardKeyframes', () => {
  it('honors --max-frames, retains structural milestones, and scales durations in 50ms multiples', () => {
    const base = Date.parse('2026-11-15T10:00:00.000Z')
    const candidates: TimelineCandidate[] = [
      { timestampMs: base, kind: 'opening', priority: 100 },
      { timestampMs: base + 10_000, kind: 'cohort_spawn', priority: 90 },
      { timestampMs: base + 30_000, kind: 'dead_end', priority: 88 },
      { timestampMs: base + 60_000, kind: 'falsifier', priority: 88 },
      { timestampMs: base + 90_000, kind: 'user_interaction', priority: 86 },
      { timestampMs: base + 120_000, kind: 'elite_or_composed', priority: 85 },
      { timestampMs: base + 180_000, kind: 'final_result', priority: 100 },
    ]
    // Add 40 intermediate JSONL ticks
    for (let i = 1; i <= 40; i += 1) {
      candidates.push({
        timestampMs: base + i * 4_200,
        kind: 'activity_tick',
        priority: 40,
      })
    }

    const frames = buildFastForwardKeyframes(candidates, {
      runStartMs: base,
      runEndMs: base + 180_000,
      maxFrames: 12,
      durationSeconds: 20,
    })
    expect(frames.length).toBeLessThanOrEqual(12)
    expect(frames.length).toBe(12)

    const kinds = new Set(frames.map((f) => f.kind))
    expect(kinds.has('opening')).toBe(true)
    expect(kinds.has('cohort_spawn')).toBe(true)
    expect(kinds.has('dead_end')).toBe(true)
    expect(kinds.has('falsifier')).toBe(true)
    expect(kinds.has('user_interaction')).toBe(true)
    expect(kinds.has('elite_or_composed')).toBe(true)
    expect(kinds.has('final_result')).toBe(true)
    expect(kinds.has('activity_tick')).toBe(true)

    for (const frame of frames) {
      expect(frame.durationMs % 50).toBe(0)
      expect(frame.durationMs).toBeGreaterThanOrEqual(50)
    }
    const totalMs = frames.reduce((sum, f) => sum + f.durationMs, 0)
    expect(totalMs).toBe(20_000)

    const closing = frames.at(-1)
    expect(closing?.kind).toBe('final_result')
    expect(closing?.durationMs).toBeGreaterThanOrEqual(3_000)
    expect(closing?.durationMs).toBeLessThanOrEqual(4_000)

    const body = frames.slice(0, -1).map((f) => f.durationMs)
    expect(Math.max(...body) - Math.min(...body)).toBeLessThanOrEqual(50)
  })

  it('keeps a steady clock through dense activity and labels the milestones crossed', () => {
    const base = Date.parse('2026-11-15T10:30:00.000Z')
    const candidates: TimelineCandidate[] = [{ timestampMs: base, kind: 'opening', priority: 100 }]

    // Emit activity ticks every second for 15 seconds,
    // interleaved with structural milestones at 3s, 6s, 9s, 12s, and 14s.
    for (let sec = 1; sec <= 15; sec += 1) {
      candidates.push({
        timestampMs: base + sec * 1_000,
        kind: 'activity_tick',
        priority: 40,
      })
    }
    candidates.push(
      { timestampMs: base + 3_000, kind: 'cohort_spawn', priority: 90 },
      { timestampMs: base + 6_000, kind: 'dead_end', priority: 88 },
      { timestampMs: base + 9_000, kind: 'falsifier', priority: 88 },
      { timestampMs: base + 12_000, kind: 'user_interaction', priority: 86 },
      { timestampMs: base + 14_000, kind: 'elite_or_composed', priority: 85 },
      { timestampMs: base + 16_000, kind: 'final_result', priority: 100 },
    )

    const frames = buildFastForwardKeyframes(candidates, {
      runStartMs: base,
      runEndMs: base + 16_000,
      maxFrames: 20,
      durationSeconds: 20,
    })
    const kinds = frames.map((f) => f.kind)

    expect(frames).toHaveLength(20)
    frames.forEach((frame, i) => {
      expect(frame.timestampMs - base).toBeCloseTo((16_000 * i) / 19, -1)
    })
    expect(kinds).toContain('opening')
    expect(kinds).toContain('cohort_spawn')
    expect(kinds).toContain('dead_end')
    expect(kinds).toContain('falsifier')
    expect(kinds).toContain('user_interaction')
    expect(kinds).toContain('elite_or_composed')
    expect(kinds).toContain('activity_tick')
    expect(kinds.at(-1)).toBe('final_result')
  })

  it.each([
    { maxFrames: 1, durationSeconds: 30, end: 10_000, expected: [30_000] },
    { maxFrames: 600, durationSeconds: 0.12, end: 10_000, expected: [50, 50] },
    { maxFrames: 600, durationSeconds: 30, end: 0, expected: [30_000] },
    { maxFrames: 3, durationSeconds: 8, end: 10_000, expected: [2_500, 2_500, 3_000] },
  ])(
    'preserves the final state and duration with $maxFrames frames over $durationSeconds seconds',
    ({ maxFrames, durationSeconds, end, expected }) => {
      const frames = buildFastForwardKeyframes([], {
        runStartMs: 0,
        runEndMs: end,
        maxFrames,
        durationSeconds,
      })
      expect(frames.map((f) => f.durationMs)).toEqual(expected)
      expect(frames.at(-1)).toMatchObject({ kind: 'final_result', timestampMs: end })
    },
  )

  it('shows a checkpoint even when work resumes one millisecond later', () => {
    const frames = buildFastForwardKeyframes(
      [
        { timestampMs: 100_000, kind: 'deliverable', priority: 95 },
        { timestampMs: 100_001, kind: 'user_interaction', priority: 86 },
      ],
      { runStartMs: 0, runEndMs: 200_000, durationSeconds: 30, maxFrames: 600 },
    )
    expect(frames.filter((f) => f.timestampMs === 100_000).length).toBeGreaterThanOrEqual(5)
  })

  it('builds continuous 20fps fast-forward frames with smooth idle-gap compression', () => {
    const base = Date.parse('2027-01-02T10:00:00.000Z')
    const candidates: TimelineCandidate[] = [
      { timestampMs: base, kind: 'opening', priority: 100 },
      { timestampMs: base + 10_000, kind: 'cohort_spawn', priority: 90 },
      { timestampMs: base + 60_000, kind: 'deliverable', priority: 95 },
      // 15-minute human-away idle gap
      { timestampMs: base + 960_000, kind: 'user_interaction', priority: 86 },
      { timestampMs: base + 975_000, kind: 'cohort_spawn', priority: 90 },
      { timestampMs: base + 1_020_000, kind: 'deliverable', priority: 95 },
      { timestampMs: base + 1_020_000, kind: 'final_result', priority: 100 },
    ]

    const frames = buildFastForwardKeyframes(candidates, {
      runStartMs: base,
      runEndMs: base + 1_020_000,
      durationSeconds: 30,
      maxFrames: 600,
    })

    // 27s active body at 20 fps (540 × 50ms) + 1 closing hold frame (3000ms) = 541 frames
    expect(frames.length).toBe(541)
    expect(frames.reduce((sum, f) => sum + f.durationMs, 0)).toBe(30_000)
    expect(frames[0]?.timestampMs).toBe(base)
    expect(frames.at(-1)?.timestampMs).toBe(base + 1_020_000)
    expect(frames.at(-1)?.durationMs).toBe(3_000)
    for (let i = 0; i < frames.length - 1; i += 1) {
      expect(frames[i]?.durationMs).toBe(50)
      expect(frames[i + 1]!.timestampMs).toBeGreaterThanOrEqual(frames[i]!.timestampMs)
    }

    // Idle 15-minute gap (88% of wall clock) should occupy far less than half of active video frames
    const idleFrames = frames.filter(
      (f) => f.timestampMs > base + 60_000 && f.timestampMs < base + 960_000,
    )
    expect(idleFrames.length).toBeLessThan(260)
  })
})

describe('loadHistoricalRunReplay', () => {
  it('reconstructs SQLite + JSONL climbing tokens, running<->sleeping transitions, calm camera, and never mutates source files', () => {
    const projectDir = makeTempDir('sprawl-replay-proj-')
    const { runDir, runId } = createFixtureHistoricalRun({
      runId: 'checkout-replay-1',
      baseDir: projectDir,
      includeLogs: true,
      corruptLogLine: true,
    })

    // Snapshot source directory contents and stats before replay
    const filesBefore = readdirSync(runDir.runDir).toSorted()
    const dbBytesBefore = readFileSync(runDir.stateDbPath)
    const dbMtimeBefore = statSync(runDir.stateDbPath).mtimeMs
    const logsBefore = readdirSync(runDir.logsDir).toSorted()

    const plan = loadHistoricalRunReplay({
      fromRun: runId,
      cwd: projectDir,
      homeDir: '/Users/alice',
      durationSeconds: 24,
      maxFrames: 25,
    })

    // Source files must be 100% untouched
    expect(readdirSync(runDir.runDir).toSorted()).toEqual(filesBefore)
    expect(readFileSync(runDir.stateDbPath).equals(dbBytesBefore)).toBe(true)
    expect(statSync(runDir.stateDbPath).mtimeMs).toBe(dbMtimeBefore)
    expect(readdirSync(runDir.logsDir).toSorted()).toEqual(logsBefore)

    expect(plan.source.runId).toBe(runId)
    expect(plan.frames.length).toBeGreaterThanOrEqual(6)
    expect(plan.frames.length).toBeLessThanOrEqual(25)

    // Total duration lands on 24s in 50ms multiples
    const totalMs = plan.frames.reduce((sum, f) => sum + f.durationMs, 0)
    expect(totalMs).toBe(24_000)
    for (const frame of plan.frames) {
      expect(frame.durationMs % 50).toBe(0)
      expect(frame.state.readOnly).toBe(false)
      expect(frame.state.activeSlots).toBeLessThanOrEqual(frame.state.maxConcurrent)
    }

    // Climbing token usage across the run
    const tokenSeries = plan.frames.map((f) => f.state.usage?.totalTokens ?? 0)
    expect(tokenSeries[0]).toBeLessThan(tokenSeries.at(-1) ?? 0)
    expect(tokenSeries.at(-1)).toBe(34_100)
    for (let i = 1; i < tokenSeries.length; i += 1) {
      expect(tokenSeries[i]).toBeGreaterThanOrEqual(tokenSeries[i - 1] ?? 0)
    }

    // Observed running <-> sleeping transitions from JSONL logs on a0
    const a0Statuses = new Set(
      plan.frames
        .map((f) => f.state.agents.find((a) => a.id === 'a0')?.status)
        .filter((s): s is NonNullable<typeof s> => s !== undefined),
    )
    expect(a0Statuses.has('running')).toBe(true)
    expect(a0Statuses.has('sleeping')).toBe(true)
    expect(a0Statuses.has('completed')).toBe(true)

    // User question transitions from pending -> answered mid-run
    expect(plan.frames.some((f) => f.state.pendingQuestion?.status === 'pending')).toBe(true)
    expect(plan.frames.at(-1)?.state.pendingQuestion).toBeUndefined()

    // Calm camera: [1] Chat during active frames -> [5] Result when a0 delivers
    expect(plan.frames[0]?.tab).toBe('channel')
    expect(plan.frames.at(-1)?.tab).toBe('result')
    expect(plan.frames.at(-1)?.state.completion?.winnerAgentId).toBe('a0')

    // Default home-path sanitization hides /Users/alice and /home/bob everywhere (including toolArgs)
    const finalState = plan.frames.at(-1)!.state
    const toolCallEntry = finalState.streamEntries.find((e) => e.eventKind === 'tool_call')
    expect(toolCallEntry?.toolArgs).toEqual({
      Path: '~/code/acme-secret-repo/src/pay.ts',
      extra: ['~/repro.sh'],
    })
    const finalTranscript = formatHistoricalTranscript(plan, finalState)
    expect(finalTranscript).not.toContain('/Users/alice')
    expect(finalTranscript).not.toContain('/home/bob')
    expect(finalTranscript).toContain('~/code/acme-secret-repo')
    expect(finalTranscript).toContain('[5] Result')
    expect(finalTranscript).toContain('Deliverable: a0 [agy]')
    expect(finalTranscript).not.toContain('Winner:')
  })

  it('degrades gracefully without logs/*.jsonl and supports --tab and --redact', () => {
    const projectDir = makeTempDir('sprawl-nologs-')
    const { runDir } = createFixtureHistoricalRun({
      runId: 'no-logs-run',
      baseDir: projectDir,
      includeLogs: false,
    })

    // Remove logs dir completely to ensure missing logs work cleanly
    rmSync(runDir.logsDir, { recursive: true, force: true })

    const plan = loadHistoricalRunReplay({
      fromRun: runDir.runDir,
      homeDir: '/Users/alice',
      tab: 'findings',
      redact: true,
      durationSeconds: 15,
      maxFrames: 10,
    })

    expect(plan.frames.length).toBeGreaterThanOrEqual(4)
    expect(plan.frames.length).toBeLessThanOrEqual(10)
    expect(plan.frames.every((f) => f.tab === 'findings')).toBe(true)

    // Usage still climbs via linear interpolation and lands on exact SQLite totals
    const firstTokens = plan.frames[0]?.state.usage?.totalTokens ?? 0
    const finalTokens = plan.frames.at(-1)?.state.usage?.totalTokens ?? 0
    expect(firstTokens).toBeLessThan(finalTokens)
    expect(finalTokens).toBe(34_100)

    // --redact removes repo name & home paths from prompt, state, and transcript
    const text = formatHistoricalTranscript(plan, plan.frames.at(-1)!.state)
    expect(text).not.toContain('acme-secret-repo')
    expect(text).not.toContain('/Users/alice')
    expect(text).not.toContain('/home/bob')
    expect(text).toContain('<repo>')
  })

  it('keeps camera on chat when --tab chat is forced or when no deliverable exists', () => {
    const projectDir = makeTempDir('sprawl-nodeliv-')
    const { runDir } = createFixtureHistoricalRun({
      runId: 'in-progress-run',
      baseDir: projectDir,
      includeDeliverable: false,
    })

    const noDelivPlan = loadHistoricalRunReplay({
      fromRun: runDir.stateDbPath,
      homeDir: '/Users/alice',
    })
    expect(noDelivPlan.frames.every((f) => f.tab === 'channel')).toBe(true)

    // Explicit --tab chat keeps even completed deliverable runs on [1] Chat
    const completedRun = createFixtureHistoricalRun({
      runId: 'completed-chat-tab',
      baseDir: projectDir,
      includeDeliverable: true,
    })
    const chatTabPlan = loadHistoricalRunReplay({
      fromRun: completedRun.runDir.runDir,
      tab: 'chat',
      homeDir: '/Users/alice',
    })
    expect(chatTabPlan.frames.every((f) => f.tab === 'channel')).toBe(true)
  })

  it.each([
    'follow_up_started',
    'human_message_woke',
    'human_message_queued',
    'human_message_steered',
    'children_spawned',
    'agent_spawned',
  ] as const)('returns to Chat on %s and shows the latest checkpoint at the end', (kind) => {
    const projectDir = makeTempDir('sprawl-followup-')
    const runId = 'follow-up-camera-run'
    const runDir = createRunDirectory(runId, {
      cwd: projectDir,
      projectRoot: projectDir,
      scope: 'project',
    })

    const baseMs = Date.parse('2026-11-15T11:00:00.000Z')
    let clockMs = baseMs
    const setSec = (sec: number): void => {
      clockMs = baseMs + sec * 1000
    }

    using store = SprawlStore.openForRunDir(runDir, { clock: () => new Date(clockMs) })
    const { run, channels } = store.createRun({
      id: runId,
      mode: 'repo',
      rootPath: '/Users/alice/code/follow-up-app',
      prompt: 'Fix auth token refresh race',
      branchFactor: 2,
      maxConcurrent: 2,
      maxAgents: 6,
      maxDepth: 2,
    })
    store.createAgent({
      id: 'a0',
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead auth fix',
      angle: 'Lead',
      harness: 'agy',
      profileName: 'agy-pro',
      workspacePath: runDir.worktreePath('a0'),
      status: 'running',
    })

    // Wave 1 deliverable at t=20s
    setSec(20)
    const p1 = store.createProposal({
      runId: run.id,
      agentId: 'a0',
      summary: 'Wave 1 deliverable summary',
    })
    store.setRunWinnerProposal(run.id, p1.id)
    store.appendEvent({
      runId: run.id,
      agentId: 'a0',
      kind: 'deliverable_ready',
      payload: { proposalId: p1.id, agentId: 'a0' },
    })

    // Follow-up starts at t=50s and continues active work at t=80s
    setSec(50)
    store.setRunWinnerProposal(run.id, null)
    store.appendEvent({
      runId: run.id,
      agentId: 'a0',
      kind,
      payload:
        kind === 'agent_spawned'
          ? { agentId: 'a1' }
          : kind === 'children_spawned'
            ? { childIds: ['a1'] }
            : { message: 'Also add regression tests' },
    })
    store.postChannelMessage({
      runId: run.id,
      channelId: channels.global.id,
      senderAgentId: null,
      senderLabel: 'user',
      body: 'Also add regression tests',
      metadata: { kind: 'human_follow_up', targetAgentId: 'a0' },
    })

    setSec(80)
    store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: 'a0',
      senderLabel: 'a0',
      body: 'Added token refresh regression suite',
    })

    // Wave 2 deliverable at t=110s and run completion at t=120s
    setSec(110)
    const p2 = store.createProposal({
      runId: run.id,
      agentId: 'a0',
      summary: 'Wave 2 deliverable with regression tests',
    })
    // A cancelled Run can have a delivered checkpoint without a stored winner.
    const outcome = kind === 'human_message_woke' ? 'cancelled' : 'completed'
    if (outcome === 'completed') store.setRunWinnerProposal(run.id, p2.id)
    store.appendEvent({
      runId: run.id,
      agentId: 'a0',
      kind: 'deliverable_ready',
      payload: { proposalId: p2.id, agentId: 'a0' },
    })
    setSec(120)
    store.transitionAgentStatus('a0', outcome)
    store.updateRunStatus(run.id, outcome)
    store.appendEvent({
      runId: run.id,
      agentId: 'a0',
      kind: 'run_finished',
      payload: {
        outcome,
        stopReason: outcome === 'completed' ? 'deliverable_promoted' : 'Interrupted by SIGINT',
      },
    })

    const plan = loadHistoricalRunReplay({
      fromRun: runDir.runDir,
      homeDir: '/Users/alice',
      maxFrames: 20,
    })

    const wave1DeliverableFrame = plan.frames.find(
      (f) => f.now >= baseMs + 20_000 && f.now < baseMs + 50_000,
    )
    expect(wave1DeliverableFrame?.tab).toBe('result')
    expect(wave1DeliverableFrame?.state.completion?.winnerProposalId).toBe(p1.id)

    const followUpWorkFrames = plan.frames.filter(
      (f) => f.now >= baseMs + 50_000 && f.now < baseMs + 110_000,
    )
    expect(followUpWorkFrames.length).toBeGreaterThanOrEqual(2)
    for (const frame of followUpWorkFrames) {
      expect(frame.tab).toBe('channel')
      expect(frame.state.completion).toBeUndefined()
    }

    const finalFrame = plan.frames.at(-1)
    expect(finalFrame?.tab).toBe('result')
    expect(finalFrame?.state.status).toBe(outcome)
    expect(finalFrame?.state.completion?.winnerProposalId).toBe(p2.id)
    expect(finalFrame?.state.completion?.winnerSummary).toContain('Wave 2')
  })

  it('transitions folded descendant agents to completed mid-replay via branch_completed completedAgentIds', () => {
    const projectDir = makeTempDir('sprawl-subtree-fold-')
    const runId = 'subtree-fold-run'
    const runDir = createRunDirectory(runId, {
      cwd: projectDir,
      projectRoot: projectDir,
      scope: 'project',
    })

    const baseMs = Date.parse('2026-11-15T12:00:00.000Z')
    let clockMs = baseMs
    const setSec = (sec: number): void => {
      clockMs = baseMs + sec * 1000
    }

    using store = SprawlStore.openForRunDir(runDir, { clock: () => new Date(clockMs) })
    const { run, channels } = store.createRun({
      id: runId,
      mode: 'repo',
      rootPath: '/Users/alice/code/fold-app',
      prompt: 'Investigate subtree fold',
      branchFactor: 2,
      maxConcurrent: 2,
      maxAgents: 6,
      maxDepth: 3,
    })

    store.createAgent({
      id: 'a0',
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      harness: 'agy',
      profileName: 'agy-pro',
      workspacePath: runDir.worktreePath('a0'),
      status: 'running',
    })

    setSec(10)
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Parent explorer',
      angle: 'Parent',
      harness: 'codex',
      profileName: 'codex',
      workspacePath: runDir.worktreePath('a1'),
      status: 'running',
    })
    store.appendEvent({
      runId: run.id,
      agentId: 'a0',
      kind: 'children_spawned',
      payload: { parentId: 'a0', childIds: ['a1'] },
    })

    setSec(20)
    store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: 'a1',
      depth: 2,
      hypothesis: 'Child explorer',
      angle: 'Child',
      harness: 'claude',
      profileName: 'claude',
      workspacePath: runDir.worktreePath('a1.1'),
      status: 'running',
    })
    store.appendEvent({
      runId: run.id,
      agentId: 'a1',
      kind: 'children_spawned',
      payload: { parentId: 'a1', childIds: ['a1.1'] },
    })

    // Fold subtree (a1 + a1.1) at t=50s
    setSec(50)
    store.transitionAgentStatus('a1', 'completed')
    store.transitionAgentStatus('a1.1', 'completed')
    store.appendEvent({
      runId: run.id,
      agentId: 'a1',
      kind: 'branch_completed',
      payload: {
        targetAgentId: 'a1',
        parentAgentId: 'a0',
        completedAgentIds: ['a1', 'a1.1'],
        summary: 'Subtree completed',
      },
    })

    // Later activity at t=90s before run finishes at t=120s
    setSec(90)
    store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: 'a0',
      senderLabel: 'a0',
      body: 'Synthesizing folded subtree results',
    })

    setSec(120)
    // Late usage reconciliation updates a1.1.updated_at to t=120s, so only branch_completed.completedAgentIds
    // places a1.1's transition at t=50s.
    store.recordAgentUsage('a1.1', { tokensIn: 1_200, tokensOut: 300, costUsd: 0.02 })
    store.transitionAgentStatus('a0', 'completed')
    store.updateRunStatus(run.id, 'completed')

    const plan = loadHistoricalRunReplay({
      fromRun: runDir.runDir,
      homeDir: '/Users/alice',
      maxFrames: 20,
    })

    const midReplayAfterFold = plan.frames.find(
      (f) => f.now >= baseMs + 90_000 && f.now < baseMs + 120_000,
    )
    expect(midReplayAfterFold).toBeDefined()
    expect(midReplayAfterFold?.state.agents.find((a) => a.id === 'a1')?.status).toBe('completed')
    expect(midReplayAfterFold?.state.agents.find((a) => a.id === 'a1.1')?.status).toBe('completed')
  })

  it('prefers patch promotionTarget when winner.patch exists and no promotionTarget was persisted in events', () => {
    const projectDir = makeTempDir('sprawl-patch-promo-')
    const runId = 'patch-promo-run'
    const runDir = createRunDirectory(runId, {
      cwd: projectDir,
      projectRoot: projectDir,
      scope: 'project',
    })

    const baseMs = Date.parse('2026-11-15T13:00:00.000Z')
    let clockMs = baseMs
    const setSec = (sec: number): void => {
      clockMs = baseMs + sec * 1000
    }

    using store = SprawlStore.openForRunDir(runDir, { clock: () => new Date(clockMs) })
    const { run } = store.createRun({
      id: runId,
      mode: 'repo',
      workspaceMode: 'worktree',
      rootPath: '/Users/alice/code/patch-app',
      prompt: 'Produce patch deliverable',
      branchFactor: 2,
      maxConcurrent: 2,
      maxAgents: 6,
      maxDepth: 2,
    })
    store.createAgent({
      id: 'a0',
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead patch',
      angle: 'Lead',
      harness: 'agy',
      profileName: 'agy-pro',
      workspacePath: runDir.worktreePath('a0'),
      status: 'running',
    })

    setSec(30)
    const proposal = store.createProposal({
      runId: run.id,
      agentId: 'a0',
      summary: 'Delivered as patch file',
    })
    store.setRunWinnerProposal(run.id, proposal.id)
    // Intentionally omit promotionTarget in deliverable_ready payload
    store.appendEvent({
      runId: run.id,
      agentId: 'a0',
      kind: 'deliverable_ready',
      payload: { proposalId: proposal.id, agentId: 'a0' },
    })
    store.transitionAgentStatus('a0', 'completed')
    store.updateRunStatus(run.id, 'completed')

    // Write winner.patch in resultDir
    mkdirSync(runDir.resultDir, { recursive: true })
    writeFileSync(join(runDir.resultDir, WINNER_PATCH_FILENAME), 'diff --git a/a b/a\n', 'utf8')

    const plan = loadHistoricalRunReplay({
      fromRun: runDir.runDir,
      homeDir: '/Users/alice',
    })
    const finalCompletion = plan.frames.at(-1)?.state.completion
    expect(finalCompletion?.promotionTarget).toMatch(/^patch .*winner\.patch$/)
    expect(finalCompletion?.promotionTarget).not.toBe(`branch sprawl/${runId}`)

    // Also verify --redact sanitizes the patch path cleanly
    const redactedPlan = loadHistoricalRunReplay({
      fromRun: runDir.runDir,
      homeDir: '/Users/alice',
      redact: true,
    })
    expect(redactedPlan.frames.at(-1)?.state.completion?.promotionTarget).toBe(
      `patch ${join('<run-dir>', 'result', WINNER_PATCH_FILENAME)}`,
    )

    // When promotionTarget IS persisted in deliverable_ready, it takes precedence over winner.patch
    const persistedRunDir = createRunDirectory('persisted-promo-run', {
      cwd: projectDir,
      projectRoot: projectDir,
      scope: 'project',
    })
    using persistedStore = SprawlStore.openForRunDir(persistedRunDir, {
      clock: () => new Date(clockMs),
    })
    const { run: pRun } = persistedStore.createRun({
      id: 'persisted-promo-run',
      mode: 'repo',
      workspaceMode: 'worktree',
      rootPath: '/Users/alice/code/patch-app',
      prompt: 'Produce persisted branch deliverable',
      branchFactor: 2,
      maxConcurrent: 2,
      maxAgents: 6,
      maxDepth: 2,
    })
    persistedStore.createAgent({
      id: 'a0',
      runId: pRun.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead branch',
      angle: 'Lead',
      harness: 'agy',
      profileName: 'agy-pro',
      workspacePath: persistedRunDir.worktreePath('a0'),
      status: 'running',
    })
    const pProp = persistedStore.createProposal({
      runId: pRun.id,
      agentId: 'a0',
      summary: 'Delivered on branch',
    })
    persistedStore.setRunWinnerProposal(pRun.id, pProp.id)
    persistedStore.appendEvent({
      runId: pRun.id,
      agentId: 'a0',
      kind: 'deliverable_ready',
      payload: {
        proposalId: pProp.id,
        agentId: 'a0',
        promotionTarget: `branch sprawl/${pRun.id}`,
      },
    })
    persistedStore.transitionAgentStatus('a0', 'completed')
    persistedStore.updateRunStatus(pRun.id, 'completed')
    mkdirSync(persistedRunDir.resultDir, { recursive: true })
    writeFileSync(
      join(persistedRunDir.resultDir, WINNER_PATCH_FILENAME),
      'diff --git a/a b/a\n',
      'utf8',
    )

    const persistedPlan = loadHistoricalRunReplay({
      fromRun: persistedRunDir.runDir,
      homeDir: '/Users/alice',
    })
    expect(persistedPlan.frames.at(-1)?.state.completion?.promotionTarget).toBe(
      `branch sprawl/${pRun.id}`,
    )
  })

  it('loads read-only (0444) historical state.db and WAL/SHM sidecar files without SQLITE_READONLY', () => {
    const projectDir = makeTempDir('sprawl-readonly-db-')
    const { runDir, runId } = createFixtureHistoricalRun({
      runId: 'readonly-source-run',
      baseDir: projectDir,
      includeLogs: false,
    })

    // Also snapshot state.db + -wal/-shm sidecars to cover read-only sidecars.
    // On POSIX we snapshot a live WAL-mode store to also verify uncheckpointed WAL recovery;
    // on Windows we avoid copying open SQLite byte-range-locked files and stage empty sidecars.
    const walSnapshotDir = makeTempDir('sprawl-readonly-wal-')
    const walRunDir = join(walSnapshotDir, 'readonly-wal-run')
    mkdirSync(walRunDir, { recursive: true })
    const walDbDest = join(walRunDir, 'state.db')
    const walFilesToRestore: string[] = [runDir.stateDbPath, walDbDest]
    let expectWalFinding = false

    if (process.platform === 'win32') {
      copyFileSync(runDir.stateDbPath, walDbDest)
      for (const suffix of ['-wal', '-shm']) {
        const destSidecar = `${walDbDest}${suffix}`
        writeFileSync(destSidecar, '')
        walFilesToRestore.push(destSidecar)
      }
    } else {
      using liveStore = SprawlStore.openForRunDir(runDir)
      const channels = liveStore.getChannelsByRun(runId)
      const findings = channels.find((c) => c.kind === 'findings')
      if (findings) {
        liveStore.postChannelMessage({
          runId,
          channelId: findings.id,
          senderAgentId: 'a0',
          senderLabel: 'a0',
          body: 'WAL-resident finding from uncheckpointed snapshot',
        })
        expectWalFinding = true
      }
      copyFileSync(runDir.stateDbPath, walDbDest)
      for (const suffix of ['-wal', '-shm']) {
        const srcSidecar = `${runDir.stateDbPath}${suffix}`
        if (existsSync(srcSidecar)) {
          const destSidecar = `${walDbDest}${suffix}`
          copyFileSync(srcSidecar, destSidecar)
          walFilesToRestore.push(destSidecar)
        }
      }
    }

    try {
      for (const filePath of walFilesToRestore) {
        chmodSync(filePath, 0o444)
      }

      const plan = loadHistoricalRunReplay({
        fromRun: runDir.runDir,
        homeDir: '/Users/alice',
      })
      expect(plan.source.runId).toBe(runId)
      expect(plan.frames.length).toBeGreaterThanOrEqual(4)

      const walPlan = loadHistoricalRunReplay({
        fromRun: walRunDir,
        homeDir: '/Users/alice',
      })
      expect(walPlan.source.runId).toBe(runId)
      if (expectWalFinding) {
        expect(
          walPlan.frames
            .at(-1)
            ?.state.findings.some((f) =>
              f.body.includes('WAL-resident finding from uncheckpointed snapshot'),
            ),
        ).toBe(true)
      }

      if (process.platform !== 'win32') {
        for (const filePath of walFilesToRestore) {
          expect(statSync(filePath).mode & 0o222).toBe(0)
        }
      }
    } finally {
      for (const filePath of walFilesToRestore) {
        if (existsSync(filePath)) {
          chmodSync(filePath, 0o644)
        }
      }
    }
  })
})
