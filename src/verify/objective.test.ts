import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_CHANNEL_NAMES, SprawlStore } from '@/store/index'
import {
  buildVerifierShellInvocation,
  executeVerifierCommand,
  runObjectiveVerifier,
} from '@/verify/objective'
import { VerifyConfigError } from '@/verify/types'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForFile(filePath: string, timeoutMs = 2_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const text = readFileSync(filePath, 'utf8').trim()
      if (text.length > 0) {
        return text
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Timed out waiting for file: ${filePath}`)
}

function createTestRun(options: {
  readonly dir: string
  readonly verifyCmd: string | null
  readonly verifyMode?: 'pass-fail' | 'numeric' | null
  readonly verifyDirection?: 'max' | 'min' | null
  readonly targetScore?: number | null
}) {
  const store = SprawlStore.open(path.join(options.dir, 'state.db'))
  openStores.push(store)

  const { run, channels } = store.createRun({
    id: `run-${path.basename(options.dir)}`,
    prompt: 'Optimize solver',
    mode: 'repo',
    rootPath: options.dir,
    branchFactor: 3,
    maxDepth: 2,
    maxAgents: 10,
    maxConcurrent: 3,
    verifyCmd: options.verifyCmd,
    verifyMode: options.verifyMode ?? null,
    verifyDirection: options.verifyDirection ?? null,
    targetScore: options.targetScore ?? null,
  })

  return { store, run, channels }
}

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('buildVerifierShellInvocation', () => {
  it('uses ComSpec with outer quotes and windowsVerbatimArguments on win32 and /bin/sh on POSIX', () => {
    expect(
      buildVerifierShellInvocation(
        'bun test --filter "my test"',
        { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        'win32',
      ),
    ).toEqual({
      shell: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', '"bun test --filter "my test""'],
      windowsVerbatimArguments: true,
    })

    expect(buildVerifierShellInvocation('echo ok', {}, 'win32')).toEqual({
      shell: 'cmd.exe',
      args: ['/d', '/s', '/c', '"echo ok"'],
      windowsVerbatimArguments: true,
    })

    expect(buildVerifierShellInvocation('echo ok', {}, 'darwin')).toEqual({
      shell: '/bin/sh',
      args: ['-c', 'echo ok'],
    })
  })
})

describe('objective verifier runner', () => {
  it('runs pass-fail lifecycle: fail wakes proposing branch with truncated output, subsequent pass signals instant winner cancellation', async () => {
    const dir = makeTempDir('sprawl-verify-pf-')
    const workspace = makeTempDir('sprawl-ws-pf-')
    const { store, run, channels } = createTestRun({
      dir,
      verifyCmd: `node -e "const fs = require('node:fs'); if (!fs.existsSync('solution.ok')) { console.error('ASSERT_FAIL: missing solution.ok ' + 'x'.repeat(600)); process.exit(2); } console.log('ALL TESTS PASSED');"`,
      verifyMode: 'pass-fail',
    })

    const worker = store.createAgent({
      id: 'w1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Fix parser bug',
      angle: 'Direct AST patch',
      profileName: 'agy-high',
      harness: 'agy',
      workspacePath: workspace,
      scopedChannelId: channels.rootScoped.id,
    })

    const p1 = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Attempt 1 before writing solution.ok',
    })

    const failures: string[] = []
    const wins: string[] = []

    const failResult = await runObjectiveVerifier({
      store,
      runId: run.id,
      proposalId: p1.id,
      proposerFeedbackMaxChars: 420,
      onFailure: (res) => {
        failures.push(res.proposal.id)
      },
      onInstantWin: (res) => {
        wins.push(res.proposal.id)
      },
    })

    expect(failResult.mode).toBe('pass-fail')
    expect(failResult.outcome).toBe('failed')
    expect(failResult.passed).toBe(false)
    expect(failResult.shouldCancelOthers).toBe(false)
    expect(failResult.wakeProposer).toBe(true)
    expect(failResult.proposerFeedback).toContain('ASSERT_FAIL')
    expect(failResult.proposerFeedback?.length).toBeLessThanOrEqual(420)
    expect(failResult.proposal.verifierExitCode).toBe(2)
    expect(failResult.proposal.verifierOutput).toContain('ASSERT_FAIL')
    expect(store.getRun(run.id)?.winnerProposalId).toBeNull()
    expect(failures).toEqual([p1.id])
    expect(wins).toEqual([])

    // Proposing branch iterates and creates solution.ok inside its isolated workspace.
    writeFileSync(path.join(workspace, 'solution.ok'), 'fixed\n', 'utf8')
    const p2 = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Attempt 2 with fix verified',
    })

    const passResult = await runObjectiveVerifier({
      store,
      runId: run.id,
      proposalId: p2.id,
      onInstantWin: (res) => {
        wins.push(res.proposal.id)
      },
    })

    expect(passResult.outcome).toBe('passed')
    expect(passResult.passed).toBe(true)
    expect(passResult.shouldCancelOthers).toBe(true)
    expect(passResult.wakeProposer).toBe(false)
    expect(passResult.proposerFeedback).toBeNull()
    expect(passResult.proposal.verifierExitCode).toBe(0)
    expect(passResult.proposal.verifierOutput).toContain('ALL TESTS PASSED')
    expect(store.getRun(run.id)?.winnerProposalId).toBe(p2.id)
    expect(wins).toEqual([p2.id])

    const events = store.listEvents(run.id, { kind: 'proposal_evaluated' })
    expect(events).toHaveLength(2)
    expect(events[1]?.payload).toMatchObject({
      proposalId: p2.id,
      mode: 'pass-fail',
      outcome: 'passed',
      claimedWinner: true,
      winnerProposalId: p2.id,
      shouldCancelOthers: true,
    })
  })

  it('prevents a second concurrent passing pass-fail proposal from overwriting the existing winner', async () => {
    const dir = makeTempDir('sprawl-verify-pf-race-')
    const ws1 = makeTempDir('sprawl-ws-pf-race-1-')
    const ws2 = makeTempDir('sprawl-ws-pf-race-2-')
    const fixedTime = '2026-12-30T15:00:00.000Z'
    const store = SprawlStore.open(path.join(dir, 'state.db'), {
      clock: () => new Date(fixedTime),
    })
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'run-pf-race',
      prompt: 'Race two passing branches',
      mode: 'repo',
      rootPath: dir,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
      verifyCmd: `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('PASS'), Number(process.env.DELAY_MS || 0))"`,
      verifyMode: 'pass-fail',
    })

    const w1 = store.createAgent({
      id: 'w1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Branch 1',
      angle: 'Fast path',
      profileName: 'agy-high',
      harness: 'agy',
      workspacePath: ws1,
      scopedChannelId: channels.rootScoped.id,
    })
    const w2 = store.createAgent({
      id: 'w2',
      runId: run.id,
      depth: 0,
      hypothesis: 'Branch 2',
      angle: 'Slightly slower path',
      profileName: 'pi-default',
      harness: 'pi',
      workspacePath: ws2,
      scopedChannelId: channels.rootScoped.id,
    })

    const p1 = store.createProposal({ runId: run.id, agentId: w1.id, summary: 'First pass' })
    const p2 = store.createProposal({ runId: run.id, agentId: w2.id, summary: 'Second pass' })

    const instantWins: string[] = []
    const [r1, r2] = await Promise.all([
      runObjectiveVerifier({
        store,
        runId: run.id,
        proposalId: p1.id,
        env: { DELAY_MS: '10' },
        onInstantWin: (res) => {
          instantWins.push(res.proposal.id)
        },
      }),
      runObjectiveVerifier({
        store,
        runId: run.id,
        proposalId: p2.id,
        env: { DELAY_MS: '150' },
        onInstantWin: (res) => {
          instantWins.push(res.proposal.id)
        },
      }),
    ])

    expect(r1.outcome).toBe('passed')
    expect(r1.passed).toBe(true)
    expect(r1.isNewBest).toBe(true)
    expect(r1.shouldCancelOthers).toBe(true)
    expect(r1.bestProposal?.id).toBe(p1.id)

    expect(r2.outcome).toBe('passed')
    expect(r2.passed).toBe(true)
    expect(r2.isNewBest).toBe(false)
    expect(r2.shouldCancelOthers).toBe(false)
    expect(r2.bestProposal?.id).toBe(p1.id)
    expect(r2.proposal.verifierExitCode).toBe(0)

    expect(store.getRun(run.id)?.winnerProposalId).toBe(p1.id)
    expect(instantWins).toEqual([p1.id])
    expect(r1.proposal.updatedAt).toBe(fixedTime)
    expect(store.listEvents(run.id, { kind: 'proposal_evaluated' })[0]?.createdAt).toBe(fixedTime)
  })

  it('tracks numeric max best-of-sprawl leaderboard, broadcasts #global on new best, and triggers instant cancellation on target-score hit', async () => {
    const dir = makeTempDir('sprawl-verify-num-max-')
    const ws1 = makeTempDir('sprawl-ws-a-')
    const ws2 = makeTempDir('sprawl-ws-b-')
    const ws3 = makeTempDir('sprawl-ws-c-')
    const ws4 = makeTempDir('sprawl-ws-d-')

    writeFileSync(path.join(ws1, 'score.txt'), 'warmup log\n40.5\n', 'utf8')
    writeFileSync(
      path.join(ws2, 'score.txt'),
      '{"score": 35.0, "metrics": {"throughput": 350}}\n',
      'utf8',
    )
    writeFileSync(
      path.join(ws3, 'score.txt'),
      'bench line 1\n{"score": 55.25, "metrics": {"throughput": 552.5}}\n',
      'utf8',
    )
    writeFileSync(
      path.join(ws4, 'score.txt'),
      '{"score": 60.0, "metrics": {"throughput": 600}}\n',
      'utf8',
    )

    const { store, run, channels } = createTestRun({
      dir,
      verifyCmd: 'cat score.txt',
      verifyMode: 'numeric',
      verifyDirection: 'max',
      targetScore: 60,
    })

    const agents = [ws1, ws2, ws3, ws4].map((ws, idx) =>
      store.createAgent({
        id: `a${String(idx + 1)}`,
        runId: run.id,
        depth: 0,
        hypothesis: `Hypothesis ${String(idx + 1)}`,
        angle: `Angle ${String(idx + 1)}`,
        profileName: 'agy-high',
        harness: 'agy',
        workspacePath: ws,
        scopedChannelId: channels.rootScoped.id,
      }),
    )

    const newBestScores: number[] = []
    const instantWins: string[] = []

    const p1 = store.createProposal({
      runId: run.id,
      agentId: agents[0]!.id,
      summary: 'Baseline SIMD pass',
    })
    const r1 = await runObjectiveVerifier({
      store,
      runId: run.id,
      proposalId: p1.id,
      onNewBest: (res) => {
        if (res.score !== null) newBestScores.push(res.score)
      },
    })
    expect(r1.outcome).toBe('scored')
    expect(r1.passed).toBe(true)
    expect(r1.score).toBe(40.5)
    expect(r1.isNewBest).toBe(true)
    expect(r1.previousBestScore).toBeNull()
    expect(r1.targetScoreReached).toBe(false)
    expect(r1.shouldCancelOthers).toBe(false)
    expect(r1.globalAnnouncementMessageId).not.toBeNull()
    expect(store.getRun(run.id)?.winnerProposalId).toBe(p1.id)

    // Lower candidate does not displace winner or broadcast #global.
    const p2 = store.createProposal({
      runId: run.id,
      agentId: agents[1]!.id,
      summary: 'Unrolled loop',
    })
    const r2 = await runObjectiveVerifier({
      store,
      runId: run.id,
      proposalId: p2.id,
      onNewBest: (res) => {
        if (res.score !== null) newBestScores.push(res.score)
      },
    })
    expect(r2.outcome).toBe('scored')
    expect(r2.score).toBe(35)
    expect(r2.metrics).toEqual({ throughput: 350 })
    expect(r2.isNewBest).toBe(false)
    expect(r2.previousBestScore).toBe(40.5)
    expect(r2.globalAnnouncementMessageId).toBeNull()
    expect(store.getRun(run.id)?.winnerProposalId).toBe(p1.id)
    expect(r2.leaderboard.map((e) => [e.rank, e.proposalId, e.score, e.isWinner])).toEqual([
      [1, p1.id, 40.5, true],
      [2, p2.id, 35, false],
    ])

    // Higher candidate beats current best, updates winner, broadcasts #global, keeps sprawling.
    const p3 = store.createProposal({
      runId: run.id,
      agentId: agents[2]!.id,
      summary: 'Cache-blocked kernel',
    })
    const r3 = await runObjectiveVerifier({
      store,
      runId: run.id,
      proposalId: p3.id,
      onNewBest: (res) => {
        if (res.score !== null) newBestScores.push(res.score)
      },
    })
    expect(r3.isNewBest).toBe(true)
    expect(r3.previousBestScore).toBe(40.5)
    expect(r3.shouldCancelOthers).toBe(false)
    expect(store.getRun(run.id)?.winnerProposalId).toBe(p3.id)

    // Candidate hits target-score=60 -> triggers instant winner cancellation.
    const p4 = store.createProposal({
      runId: run.id,
      agentId: agents[3]!.id,
      summary: 'Zero-copy fused pipeline',
    })
    const r4 = await runObjectiveVerifier({
      store,
      runId: run.id,
      proposalId: p4.id,
      onNewBest: (res) => {
        if (res.score !== null) newBestScores.push(res.score)
      },
      onInstantWin: (res) => {
        instantWins.push(res.proposal.id)
      },
    })
    expect(r4.outcome).toBe('target_reached')
    expect(r4.isNewBest).toBe(true)
    expect(r4.targetScoreReached).toBe(true)
    expect(r4.shouldCancelOthers).toBe(true)
    expect(store.getRun(run.id)?.winnerProposalId).toBe(p4.id)
    expect(newBestScores).toEqual([40.5, 55.25, 60])
    expect(instantWins).toEqual([p4.id])
    expect(r4.leaderboard.map((e) => [e.rank, e.agentId, e.score, e.isWinner])).toEqual([
      [1, 'a4', 60, true],
      [2, 'a3', 55.25, false],
      [3, 'a1', 40.5, false],
      [4, 'a2', 35, false],
    ])

    // Verify #global announcements and score_improved events.
    const globalChannel = store.getChannelByName(run.id, DEFAULT_CHANNEL_NAMES.global)
    expect(globalChannel).not.toBeNull()
    const globalMsgs = store.readMessages({
      agentId: agents[0]!.id,
      channelId: globalChannel!.id,
      unreadOnly: false,
      advanceWatermark: false,
    })
    expect(globalMsgs.messages).toHaveLength(3)
    expect(globalMsgs.messages[2]?.body).toContain('TARGET SCORE 60 REACHED')
    expect(store.listEvents(run.id, { kind: 'score_improved' })).toHaveLength(3)
  })

  it('tracks numeric min direction (lower is better) and triggers target-score hit', async () => {
    const dir = makeTempDir('sprawl-verify-num-min-')
    const ws = makeTempDir('sprawl-ws-min-')
    const { store, run, channels } = createTestRun({
      dir,
      verifyCmd: 'cat latency.txt',
      verifyMode: 'numeric',
      verifyDirection: 'min',
      targetScore: 50,
    })

    const worker = store.createAgent({
      id: 'w-min',
      runId: run.id,
      depth: 0,
      hypothesis: 'Reduce tail latency',
      angle: 'Batching',
      profileName: 'pi-default',
      harness: 'pi',
      workspacePath: ws,
      scopedChannelId: channels.rootScoped.id,
    })

    writeFileSync(path.join(ws, 'latency.txt'), '120.4\n', 'utf8')
    const p1 = store.createProposal({ runId: run.id, agentId: worker.id, summary: 'v1' })
    const r1 = await runObjectiveVerifier({ store, runId: run.id, proposalId: p1.id })
    expect(r1.isNewBest).toBe(true)
    expect(r1.targetScoreReached).toBe(false)

    writeFileSync(path.join(ws, 'latency.txt'), '140.0\n', 'utf8')
    const p2 = store.createProposal({ runId: run.id, agentId: worker.id, summary: 'v2 worse' })
    const r2 = await runObjectiveVerifier({ store, runId: run.id, proposalId: p2.id })
    expect(r2.isNewBest).toBe(false)
    expect(store.getRun(run.id)?.winnerProposalId).toBe(p1.id)

    writeFileSync(path.join(ws, 'latency.txt'), '49.9\n', 'utf8')
    const p3 = store.createProposal({ runId: run.id, agentId: worker.id, summary: 'v3 fast' })
    const r3 = await runObjectiveVerifier({ store, runId: run.id, proposalId: p3.id })
    expect(r3.isNewBest).toBe(true)
    expect(r3.targetScoreReached).toBe(true)
    expect(r3.shouldCancelOthers).toBe(true)
    expect(store.getRun(run.id)?.winnerProposalId).toBe(p3.id)
    expect(r3.leaderboard.map((e) => e.score)).toEqual([49.9, 120.4, 140])
  })

  it('triggers onInstantWin only once when concurrent numeric proposals both reach target-score', async () => {
    const dir = makeTempDir('sprawl-verify-num-target-race-')
    const ws1 = makeTempDir('sprawl-ws-num-race-1-')
    const ws2 = makeTempDir('sprawl-ws-num-race-2-')
    const ws3 = makeTempDir('sprawl-ws-num-race-3-')

    const { store, run, channels } = createTestRun({
      dir,
      verifyCmd: `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log(process.env.SCORE), Number(process.env.DELAY_MS || 0))"`,
      verifyMode: 'numeric',
      verifyDirection: 'max',
      targetScore: 60,
    })

    const w1 = store.createAgent({
      id: 'w1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Branch 1',
      angle: 'Fast high score',
      profileName: 'agy-high',
      harness: 'agy',
      workspacePath: ws1,
      scopedChannelId: channels.rootScoped.id,
    })
    const w2 = store.createAgent({
      id: 'w2',
      runId: run.id,
      depth: 0,
      hypothesis: 'Branch 2',
      angle: 'Slower target-reaching score',
      profileName: 'pi-default',
      harness: 'pi',
      workspacePath: ws2,
      scopedChannelId: channels.rootScoped.id,
    })
    const w3 = store.createAgent({
      id: 'w3',
      runId: run.id,
      depth: 0,
      hypothesis: 'Branch 3',
      angle: 'Even higher late score',
      profileName: 'agy-high',
      harness: 'agy',
      workspacePath: ws3,
      scopedChannelId: channels.rootScoped.id,
    })

    const p1 = store.createProposal({ runId: run.id, agentId: w1.id, summary: 'Hits 65 first' })
    const p2 = store.createProposal({ runId: run.id, agentId: w2.id, summary: 'Hits 62 second' })
    const p3 = store.createProposal({ runId: run.id, agentId: w3.id, summary: 'Hits 68 later' })

    const instantWins: string[] = []
    const newBests: string[] = []

    const [r1, r2] = await Promise.all([
      runObjectiveVerifier({
        store,
        runId: run.id,
        proposalId: p1.id,
        env: { SCORE: '65', DELAY_MS: '10' },
        onNewBest: (res) => {
          newBests.push(res.proposal.id)
        },
        onInstantWin: (res) => {
          instantWins.push(res.proposal.id)
        },
      }),
      runObjectiveVerifier({
        store,
        runId: run.id,
        proposalId: p2.id,
        env: { SCORE: '62', DELAY_MS: '150' },
        onNewBest: (res) => {
          newBests.push(res.proposal.id)
        },
        onInstantWin: (res) => {
          instantWins.push(res.proposal.id)
        },
      }),
    ])

    expect(r1.outcome).toBe('target_reached')
    expect(r1.isNewBest).toBe(true)
    expect(r1.targetScoreReached).toBe(true)
    expect(r1.shouldCancelOthers).toBe(true)
    expect(r1.bestProposal?.id).toBe(p1.id)

    expect(r2.outcome).toBe('target_reached')
    expect(r2.isNewBest).toBe(false)
    expect(r2.targetScoreReached).toBe(true)
    expect(r2.shouldCancelOthers).toBe(false)
    expect(r2.bestProposal?.id).toBe(p1.id)
    expect(instantWins).toEqual([p1.id])
    expect(newBests).toEqual([p1.id])
    expect(store.getRun(run.id)?.winnerProposalId).toBe(p1.id)

    // Even if a strictly higher target-reaching proposal finishes later, winner updates to p3
    // while instant cancellation does not fire a second time.
    const r3 = await runObjectiveVerifier({
      store,
      runId: run.id,
      proposalId: p3.id,
      env: { SCORE: '68', DELAY_MS: '0' },
      onNewBest: (res) => {
        newBests.push(res.proposal.id)
      },
      onInstantWin: (res) => {
        instantWins.push(res.proposal.id)
      },
    })

    expect(r3.outcome).toBe('target_reached')
    expect(r3.isNewBest).toBe(true)
    expect(r3.targetScoreReached).toBe(true)
    expect(r3.shouldCancelOthers).toBe(false)
    expect(r3.bestProposal?.id).toBe(p3.id)
    expect(store.getRun(run.id)?.winnerProposalId).toBe(p3.id)
    expect(instantWins).toEqual([p1.id])
    expect(newBests).toEqual([p1.id, p3.id])

    const evalEvents = store.listEvents(run.id, { kind: 'proposal_evaluated' })
    expect(evalEvents).toHaveLength(3)
    expect(evalEvents[0]?.payload).toMatchObject({
      proposalId: p1.id,
      targetScoreReached: true,
      shouldCancelOthers: true,
    })
    expect(evalEvents[1]?.payload).toMatchObject({
      proposalId: p2.id,
      targetScoreReached: true,
      shouldCancelOthers: false,
    })
    expect(evalEvents[2]?.payload).toMatchObject({
      proposalId: p3.id,
      targetScoreReached: true,
      shouldCancelOthers: false,
    })
  })

  it('handles malformed numeric output and non-zero numeric exits without corrupting the leaderboard, while preserving final score under large stdout', async () => {
    const dir = makeTempDir('sprawl-verify-malformed-')
    const ws = makeTempDir('sprawl-ws-malformed-')
    const { store, run, channels } = createTestRun({
      dir,
      verifyCmd: 'cat out.txt',
      verifyMode: 'numeric',
      verifyDirection: 'max',
    })

    const worker = store.createAgent({
      id: 'w1',
      runId: run.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy-high',
      harness: 'agy',
      workspacePath: ws,
      scopedChannelId: channels.rootScoped.id,
    })

    // First valid candidate establishes winner.
    writeFileSync(path.join(ws, 'out.txt'), `${'noisy-log-line\n'.repeat(1500)}77.5\n`, 'utf8')
    const pValid = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Valid noisy output',
    })
    const validRes = await runObjectiveVerifier({
      store,
      runId: run.id,
      proposalId: pValid.id,
      maxCaptureBytes: 2048,
      maxOutputChars: 512,
    })
    expect(validRes.passed).toBe(true)
    expect(validRes.score).toBe(77.5)
    expect(validRes.proposal.verifierOutput?.length).toBeLessThanOrEqual(512)

    // Malformed output exiting 0 must fail cleanly without replacing winner.
    writeFileSync(path.join(ws, 'out.txt'), 'not a number at all\n', 'utf8')
    const pMalformed = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Malformed output',
    })
    const malformedRes = await runObjectiveVerifier({
      store,
      runId: run.id,
      proposalId: pMalformed.id,
    })
    expect(malformedRes.outcome).toBe('invalid_output')
    expect(malformedRes.passed).toBe(false)
    expect(malformedRes.score).toBeNull()
    expect(malformedRes.parseError).toContain('Unable to parse numeric verifier score')
    expect(malformedRes.wakeProposer).toBe(true)
    expect(malformedRes.proposerFeedback).toContain('could not be parsed')
    expect(malformedRes.proposal.verifierExitCode).toBe(0)
    expect(malformedRes.proposal.verifierScore).toBeNull()
    expect(store.getRun(run.id)?.winnerProposalId).toBe(pValid.id)
    expect(malformedRes.leaderboard).toHaveLength(1)

    // Non-zero exit in numeric mode ignores stdout score.
    const pNonZero = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Crash with bogus score',
    })
    const crashRes = await runObjectiveVerifier({
      store,
      runId: run.id,
      proposalId: pNonZero.id,
      verifyCmd: 'echo 9999 && exit 3',
    })
    expect(crashRes.outcome).toBe('failed')
    expect(crashRes.passed).toBe(false)
    expect(crashRes.score).toBeNull()
    expect(crashRes.proposal.verifierExitCode).toBe(3)
    expect(store.getRun(run.id)?.winnerProposalId).toBe(pValid.id)
    expect(crashRes.leaderboard).toHaveLength(1)
  })

  it('kills timed-out verifiers and stubborn SIGTERM-ignoring grandchildren with zero orphaned processes', async () => {
    const dir = makeTempDir('sprawl-verify-timeout-')
    const ws = makeTempDir('sprawl-ws-timeout-')
    const grandchildPidFile = path.join(ws, 'grandchild.pid')

    // Helper script spawns a stubborn grandchild that ignores SIGTERM and records its PID.
    const stubbornScript = path.join(ws, 'stubborn.mjs')
    writeFileSync(
      stubbornScript,
      `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'

if (process.argv[2] === 'grandchild') {
  process.on('SIGTERM', () => {})
  writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid), 'utf8')
  setInterval(() => {}, 1000)
} else {
  process.on('SIGTERM', () => {})
  spawn(process.execPath, [${JSON.stringify(stubbornScript)}, 'grandchild'], { stdio: 'ignore' })
  setInterval(() => {}, 1000)
}
`,
      'utf8',
    )

    const { store, run, channels } = createTestRun({
      dir,
      verifyCmd: `${JSON.stringify(process.execPath)} ${JSON.stringify(stubbornScript)}`,
      verifyMode: 'pass-fail',
    })

    const worker = store.createAgent({
      id: 'w-timeout',
      runId: run.id,
      depth: 0,
      hypothesis: 'Infinite loop bug',
      angle: 'Recursive search',
      profileName: 'agy-high',
      harness: 'agy',
      workspacePath: ws,
      scopedChannelId: channels.rootScoped.id,
    })
    const proposal = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Hangs in verifier',
    })

    const verifyPromise = runObjectiveVerifier({
      store,
      runId: run.id,
      proposalId: proposal.id,
      timeoutMs: 350,
      stopGraceMs: 120,
    })

    const grandchildPidText = await waitForFile(grandchildPidFile, 2_000)
    const grandchildPid = Number(grandchildPidText)
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true)

    const result = await verifyPromise

    expect(result.outcome).toBe('timed_out')
    expect(result.passed).toBe(false)
    expect(result.commandResult.timedOut).toBe(true)
    expect(result.proposal.verifierExitCode).toBe(124)
    expect(result.proposal.verifierOutput).toContain('timed out')
    expect(result.wakeProposer).toBe(true)
    expect(result.shouldCancelOthers).toBe(false)
    expect(isPidAlive(grandchildPid)).toBe(false)
  })

  it('aborts in-flight and pre-aborted verifiers cleanly and validates config inputs', async () => {
    const ws = makeTempDir('sprawl-ws-abort-')

    const preAborted = new AbortController()
    preAborted.abort()
    const preRes = await executeVerifierCommand({
      command: 'echo should-not-run',
      workspacePath: ws,
      signal: preAborted.signal,
    })
    expect(preRes.aborted).toBe(true)
    expect(preRes.stdout).toBe('')

    const controller = new AbortController()
    setTimeout(() => controller.abort(), 120)
    const midRes = await executeVerifierCommand({
      command: `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000)"`,
      workspacePath: ws,
      timeoutMs: 5_000,
      stopGraceMs: 100,
      signal: controller.signal,
    })
    expect(midRes.aborted).toBe(true)

    await expect(executeVerifierCommand({ command: '   ', workspacePath: ws })).rejects.toThrow(
      VerifyConfigError,
    )
    await expect(
      executeVerifierCommand({ command: 'echo ok', workspacePath: ws, timeoutMs: 0 }),
    ).rejects.toThrow(VerifyConfigError)

    const dir = makeTempDir('sprawl-verify-cfg-')
    const { store, run, channels } = createTestRun({ dir, verifyCmd: null })
    const worker = store.createAgent({
      id: 'w1',
      runId: run.id,
      depth: 0,
      hypothesis: 'H',
      angle: 'A',
      profileName: 'agy-high',
      harness: 'agy',
      workspacePath: ws,
      scopedChannelId: channels.rootScoped.id,
    })
    const proposal = store.createProposal({ runId: run.id, agentId: worker.id, summary: 'S' })

    await expect(
      runObjectiveVerifier({ store, runId: 'missing-run', proposalId: proposal.id }),
    ).rejects.toThrow(VerifyConfigError)
    await expect(
      runObjectiveVerifier({ store, runId: run.id, proposalId: 'missing-proposal' }),
    ).rejects.toThrow(VerifyConfigError)
    await expect(
      runObjectiveVerifier({ store, runId: run.id, proposalId: proposal.id }),
    ).rejects.toThrow(VerifyConfigError)
  })
})
