import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
import {
  coalesceKeyframes,
  createPathSanitizer,
  formatHistoricalTranscript,
  loadHistoricalRunReplay,
  resolveHistoricalRunSource,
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
})

describe('coalesceKeyframes', () => {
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

    const frames = coalesceKeyframes(candidates, { maxFrames: 12, durationSeconds: 20 })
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

    // Milestones should hold longer than activity ticks
    const tickDurations = frames.filter((f) => f.kind === 'activity_tick').map((f) => f.durationMs)
    const milestoneDurations = frames
      .filter((f) => f.kind === 'dead_end' || f.kind === 'falsifier')
      .map((f) => f.durationMs)
    expect(Math.min(...milestoneDurations)).toBeGreaterThan(Math.max(...tickDurations))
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

    // Default home-path sanitization hides /Users/alice and /home/bob everywhere
    const finalTranscript = formatHistoricalTranscript(plan, plan.frames.at(-1)!.state)
    expect(finalTranscript).not.toContain('/Users/alice')
    expect(finalTranscript).not.toContain('/home/bob')
    expect(finalTranscript).toContain('~/code/acme-secret-repo')
    expect(finalTranscript).toContain('[5] Result')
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
})
