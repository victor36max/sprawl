import { afterEach, describe, expect, it } from 'vitest'
import { SwarmWatchdog } from '@/orchestrator/watchdog'
import { SprawlStore } from '@/store/index'

const openStores: SprawlStore[] = []

function createTestStore(): SprawlStore {
  const store = SprawlStore.open(':memory:')
  openStores.push(store)
  return store
}

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
})

describe('SwarmWatchdog', () => {
  it('detects turn-budget stalls, ignores duplicate #findings, and resets on novel #findings', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-1',
      prompt: 'test',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 4,
    })

    const root = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Root H1',
      angle: 'Angle 1',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })

    let now = 1_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: {
        defaultTurnBudget: 3,
        turnBudgetByDepth: { 0: 2 },
        defaultIdleMs: 5_000,
      },
    })

    wd.registerAgent(root.id)
    expect(wd.recordTurnCompleted(root.id)).toBeNull() // turn 1

    // Novel finding resets counter
    expect(wd.recordFindingPosted(root.id, 'Found bottleneck in parser loop')).toBe(true)
    // Duplicate finding (normalized) does NOT reset counter
    expect(wd.recordFindingPosted(root.id, 'found bottleneck in parser loop!')).toBe(false)

    expect(wd.recordTurnCompleted(root.id)).toBeNull() // turn 1 after progress
    const stall = wd.recordTurnCompleted(root.id) // turn 2 -> hits depth 0 budget 2
    expect(stall).not.toBeNull()
    expect(stall?.reason).toBe('turn_budget_exceeded')
    expect(stall?.action).toBe('auto_expand')
  })

  it('wakes parent when child stalls, marks exhausted when caps hit, and checks time/cost caps', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-2',
      prompt: 'test',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 3,
      maxConcurrent: 4,
    })

    const parent = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Parent',
      angle: 'P-Angle',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })
    const child = store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: parent.id,
      depth: 1,
      hypothesis: 'Child',
      angle: 'C-Angle',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/a1.1',
      scopedChannelId: channels.rootScoped.id,
    })

    let now = 10_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      maxTimeMs: 60_000,
      maxCostUsd: 5.0,
      config: { defaultIdleMs: 1_000 },
    })

    wd.registerAgent(parent.id)
    wd.registerAgent(child.id)

    // Clean exit stall for child -> wakes sleeping parent
    const cleanStall = wd.evaluateCleanExit(child.id)
    expect(cleanStall?.reason).toBe('clean_exit_unresolved')
    expect(cleanStall?.action).toBe('wake_parent')
    expect(cleanStall?.parentAgentId).toBe(parent.id)

    // Idle sweep when child becomes terminal and parent has caps exhausted (total=2, +2 > maxAgents=3)
    store.transitionAgentStatus(child.id, 'completed')
    now += 2_000
    const sweep = wd.sweep()
    expect(sweep.capViolation).toBeNull()
    expect(sweep.stalls).toHaveLength(1)
    expect(sweep.stalls[0]?.agent.id).toBe(parent.id)
    expect(sweep.stalls[0]?.action).toBe('mark_exhausted')

    // Cost cap violation
    store.recordAgentUsage(parent.id, { costUsd: 5.25 })
    const costSweep = wd.sweep()
    expect(costSweep.capViolation?.cap).toBe('max_cost')

    // Time cap violation
    now += 70_000
    const timeCap = wd.checkRunCaps()
    expect(timeCap?.cap).toBe('max_time')
  })

  it('does not let unread #dead-ends messages suppress clean-exit stall detection', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-dead-ends',
      prompt: 'test',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
    })

    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })

    // Post an unread #dead-ends message from orchestrator (e.g. from pruning another branch)
    store.postChannelMessage({
      runId: run.id,
      channelId: channels.deadEnds.id,
      senderAgentId: null,
      senderLabel: 'orchestrator',
      body: '[Pruned Branch] a2',
    })

    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const stall = wd.evaluateCleanExit(a1.id)
    expect(stall).not.toBeNull()
    expect(stall?.reason).toBe('clean_exit_unresolved')
    expect(stall?.action).toBe('auto_expand')
  })

  it('skips workers with open or winning proposals during sweep() and turn-budget checks', () => {
    const store = createTestStore()
    const { run: objRun, channels: objChannels } = store.createRun({
      id: 'run-wd-open-obj',
      prompt: 'Objective test',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
      verifyCmd: 'echo ok',
      verifyMode: 'pass-fail',
    })

    const objWorker = store.createAgent({
      id: 'a1',
      runId: objRun.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: '/tmp/a1',
      scopedChannelId: objChannels.rootScoped.id,
    })

    let now = 1_000
    const wdObj = new SwarmWatchdog({
      store,
      runId: objRun.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultTurnBudget: 1, defaultIdleMs: 500 },
    })
    wdObj.registerAgent(objWorker.id)

    // Open objective proposal (verifierExitCode === null) suppresses sweep and turn stall
    const pObj = store.createProposal({
      runId: objRun.id,
      agentId: objWorker.id,
      summary: 'Awaiting slow verifier',
    })
    now += 2_000
    expect(wdObj.sweep().stalls).toEqual([])
    expect(wdObj.recordTurnCompleted(objWorker.id)).toBeNull()

    // Once verifier fails (exitCode = 1), sweep detects the stall normally
    store.recordProposalVerifierResult(pObj.id, { exitCode: 1, output: 'failed' })
    const afterFailSweep = wdObj.sweep()
    expect(afterFailSweep.stalls).toHaveLength(1)
    expect(afterFailSweep.stalls[0]?.agent.id).toBe(objWorker.id)
    expect(afterFailSweep.stalls[0]?.reason).toBe('time_budget_exceeded')

    // Open-ended mode: pending Critic or approved/pending Human Gate suppresses sweep()
    const { run: openRun, channels: openChannels } = store.createRun({
      id: 'run-wd-open-critic',
      prompt: 'Open-ended test',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
    })
    const openWorker = store.createAgent({
      id: 'b1',
      runId: openRun.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: '/tmp/b1',
      scopedChannelId: openChannels.rootScoped.id,
    })
    const wdOpen = new SwarmWatchdog({
      store,
      runId: openRun.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultIdleMs: 500 },
    })
    wdOpen.registerAgent(openWorker.id)

    const pOpen = store.createProposal({
      runId: openRun.id,
      agentId: openWorker.id,
      summary: 'Awaiting Critic audit',
    })
    now += 2_000
    expect(wdOpen.sweep().stalls).toEqual([])

    const openCritic = store.createAgent({
      id: 'critic-open',
      runId: openRun.id,
      depth: 0,
      role: 'critic',
      hypothesis: 'Audit',
      angle: 'Refute',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: '/tmp/b1',
    })
    store.recordProposalCriticVerdict(pOpen.id, {
      criticAgentId: openCritic.id,
      verdict: 'rejected',
    })
    const afterRejectSweep = wdOpen.sweep()
    expect(afterRejectSweep.stalls).toHaveLength(1)
    expect(afterRejectSweep.stalls[0]?.agent.id).toBe(openWorker.id)
  })
})
