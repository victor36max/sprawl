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

  it('does not exempt numeric best-of-sprawl leaders before targetScore or workers after Critic failure', () => {
    const store = createTestStore()

    // 1. Numeric best-of-sprawl leader (targetScore not yet reached) MUST stay watchdog-eligible
    const { run: numRun, channels: numChannels } = store.createRun({
      id: 'run-wd-numeric-leader',
      prompt: 'Maximize score',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
      verifyCmd: 'cat score.txt',
      verifyMode: 'numeric',
      verifyDirection: 'max',
      targetScore: 90,
    })
    const leader = store.createAgent({
      id: 'n1',
      runId: numRun.id,
      depth: 0,
      hypothesis: 'Leader',
      angle: 'Baseline',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/n1',
      scopedChannelId: numChannels.rootScoped.id,
    })

    let now = 1_000
    const wdNum = new SwarmWatchdog({
      store,
      runId: numRun.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultTurnBudget: 1, defaultIdleMs: 500 },
    })
    wdNum.registerAgent(leader.id)

    const leadProposal = store.createProposal({
      runId: numRun.id,
      agentId: leader.id,
      summary: 'Score 55 (below target 90)',
    })
    store.recordProposalVerifierResult(leadProposal.id, {
      exitCode: 0,
      score: 55,
      output: '55',
    })
    store.setRunWinnerProposal(numRun.id, leadProposal.id)

    // Turn-budget stall fires for numeric leader below targetScore
    const turnStall = wdNum.recordTurnCompleted(leader.id)
    expect(turnStall).not.toBeNull()
    expect(turnStall?.reason).toBe('turn_budget_exceeded')
    expect(turnStall?.action).toBe('auto_expand')

    // Idle-budget sweep also fires for numeric leader below targetScore
    wdNum.recordProgress(leader.id)
    now += 1_000
    const idleSweep = wdNum.sweep()
    expect(idleSweep.stalls).toHaveLength(1)
    expect(idleSweep.stalls[0]?.agent.id).toBe(leader.id)
    expect(idleSweep.stalls[0]?.reason).toBe('time_budget_exceeded')

    // Once targetScore IS reached, the winning numeric proposal IS exempt from stall detection
    wdNum.recordProgress(leader.id)
    const targetProposal = store.createProposal({
      runId: numRun.id,
      agentId: leader.id,
      summary: 'Score 95 (target met)',
    })
    store.recordProposalVerifierResult(targetProposal.id, {
      exitCode: 0,
      score: 95,
      output: '95',
    })
    store.setRunWinnerProposal(numRun.id, targetProposal.id)
    now += 1_000
    expect(wdNum.recordTurnCompleted(leader.id)).toBeNull()
    expect(wdNum.sweep().stalls).toEqual([])

    // 2. Open-ended mode: pending verdict with failed/cancelled Critic agent does NOT blind watchdog
    const { run: criticFailRun, channels: criticFailChannels } = store.createRun({
      id: 'run-wd-critic-fail',
      prompt: 'Open-ended design',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
    })
    const openWorker = store.createAgent({
      id: 'c1',
      runId: criticFailRun.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/c1',
      scopedChannelId: criticFailChannels.rootScoped.id,
    })
    const runningCritic = store.createAgent({
      id: 'critic-1',
      runId: criticFailRun.id,
      depth: 0,
      role: 'critic',
      hypothesis: 'Audit',
      angle: 'Refute',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/c1',
    })
    const pPending = store.createProposal({
      runId: criticFailRun.id,
      agentId: openWorker.id,
      summary: 'Proposal under Critic audit',
    })
    store.recordProposalCriticVerdict(pPending.id, {
      criticAgentId: runningCritic.id,
      verdict: 'pending',
    })

    const wdCritic = new SwarmWatchdog({
      store,
      runId: criticFailRun.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultTurnBudget: 1, defaultIdleMs: 500 },
    })
    wdCritic.registerAgent(openWorker.id)

    // While Critic is still running, worker is exempt
    now += 1_000
    expect(wdCritic.sweep().stalls).toEqual([])
    expect(wdCritic.recordTurnCompleted(openWorker.id)).toBeNull()

    // After Critic fails/times out (persistCriticFailure keeps verdict='pending' with terminal critic),
    // worker is once again eligible for stall detection
    store.transitionAgentStatus(runningCritic.id, 'failed')
    const afterCriticFailSweep = wdCritic.sweep()
    expect(afterCriticFailSweep.stalls).toHaveLength(1)
    expect(afterCriticFailSweep.stalls[0]?.agent.id).toBe(openWorker.id)
    expect(afterCriticFailSweep.stalls[0]?.reason).toBe('time_budget_exceeded')
  })

  it('preserves existing progress budgets when registerAgent() is called again on subsequent wakes', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-register-idempotent',
      prompt: 'Preserve watchdog progress across wakes',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
    })

    const worker = store.createAgent({
      id: 'w1',
      runId: run.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/w1',
      scopedChannelId: channels.rootScoped.id,
    })

    let now = 1_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultTurnBudget: 2, defaultIdleMs: 1_000 },
    })

    wd.registerAgent(worker.id)
    expect(wd.recordTurnCompleted(worker.id)).toBeNull() // turn 1 of 2

    // Subsequent wake re-registering an existing agent MUST NOT reset lastProgressMs or turnsSinceProgress
    now += 600
    wd.registerAgent(worker.id)
    now += 500 // total 1,100ms since initial start (>= defaultIdleMs 1,000ms)
    const idleSweep = wd.sweep()
    expect(idleSweep.stalls).toHaveLength(1)
    expect(idleSweep.stalls[0]?.agent.id).toBe(worker.id)
    expect(idleSweep.stalls[0]?.reason).toBe('time_budget_exceeded')

    // Re-registering again MUST NOT clear stallReported or trigger duplicate stall notifications
    now += 500
    wd.registerAgent(worker.id)
    expect(wd.sweep().stalls).toEqual([])
    expect(wd.recordTurnCompleted(worker.id)).toBeNull()
  })

  it('does not charge child execution time against a waiting parent idle budget once the last child finishes', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-parent-wait',
      prompt: 'Parent wait clock test',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 1,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 1,
    })

    const parent = store.createAgent({
      id: 'p1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Parent',
      angle: 'Coord',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: '/tmp/p1',
      scopedChannelId: channels.rootScoped.id,
    })
    const child = store.createAgent({
      id: 'p1.1',
      runId: run.id,
      parentId: parent.id,
      depth: 1,
      hypothesis: 'Child',
      angle: 'Work',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/p1.1',
      scopedChannelId: channels.rootScoped.id,
    })

    let now = 1_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultIdleMs: 1_000 },
    })

    wd.registerAgent(parent.id)
    wd.registerAgent(child.id)

    // Child runs past parent's defaultIdleMs (1,200ms); sweep refreshes parent's wait clock
    now += 1_200
    const childStallSweep = wd.sweep()
    expect(childStallSweep.stalls.map((s) => s.agent.id)).toEqual([child.id])

    // Parent prunes child immediately after waking -> parent must NOT stall 100ms later
    store.transitionAgentStatus(child.id, 'pruned')
    now += 100
    expect(wd.sweep().stalls).toEqual([])

    // If parent then sits idle for a full defaultIdleMs after child finishes, it DOES stall
    now += 1_000
    const parentStallSweep = wd.sweep()
    expect(parentStallSweep.stalls).toHaveLength(1)
    expect(parentStallSweep.stalls[0]?.agent.id).toBe(parent.id)
    expect(parentStallSweep.stalls[0]?.reason).toBe('time_budget_exceeded')
  })

  it('supports runtime updateCaps() transitions for raising, lowering, and clearing time/cost caps', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-caps-update',
      prompt: 'Dynamic cap transitions',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
    })

    const worker = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })
    store.recordAgentUsage(worker.id, { costUsd: 4.0 })

    let now = 10_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: 0,
      nowMs: () => now,
      maxTimeMs: 10_000,
      maxCostUsd: 3.0,
    })

    // Both caps initially breached -> max_time checked first
    expect(wd.checkRunCaps()?.cap).toBe('max_time')

    // Raise maxTimeMs above elapsed -> max_cost now triggers
    wd.updateCaps({ maxTimeMs: 30_000 })
    expect(wd.getMaxTimeMs()).toBe(30_000)
    expect(wd.checkRunCaps()?.cap).toBe('max_cost')

    // Raise maxCostUsd above spend -> no cap violation
    wd.updateCaps({ maxCostUsd: 10.0 })
    expect(wd.getMaxCostUsd()).toBe(10.0)
    expect(wd.checkRunCaps()).toBeNull()

    // Lower maxCostUsd below current spend -> triggers immediately
    wd.updateCaps({ maxCostUsd: 3.5 })
    expect(wd.checkRunCaps()?.cap).toBe('max_cost')

    // Clear both caps via null -> no violation even after long elapsed time
    wd.updateCaps({ maxTimeMs: null, maxCostUsd: null })
    expect(wd.getMaxTimeMs()).toBeUndefined()
    expect(wd.getMaxCostUsd()).toBeUndefined()
    now += 1_000_000
    expect(wd.checkRunCaps()).toBeNull()
  })
})
