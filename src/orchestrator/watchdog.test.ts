import { afterEach, describe, expect, it } from 'vitest'
import { countWakeEligibleUnreadMessages } from '@/orchestrator/router'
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

    // Idle sweep when child becomes terminal and remainingBudget=1 (< branchFactor=2) still allows auto_expand
    store.transitionAgentStatus(child.id, 'completed')
    now += 2_000
    const partialBudgetSweep = wd.sweep()
    expect(partialBudgetSweep.capViolation).toBeNull()
    expect(partialBudgetSweep.stalls).toHaveLength(1)
    expect(partialBudgetSweep.stalls[0]?.agent.id).toBe(parent.id)
    expect(partialBudgetSweep.stalls[0]?.action).toBe('auto_expand')

    // Completed agents free their live slots, so adding a completed a2 still allows auto_expand
    store.createAgent({
      id: 'a2',
      runId: run.id,
      depth: 0,
      hypothesis: 'Second root',
      angle: 'Second angle',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: '/tmp/a2',
      scopedChannelId: channels.rootScoped.id,
    })
    wd.recordProgress(parent.id)
    now += 2_000
    const completedDoesNotBlockSweep = wd.sweep()
    expect(completedDoesNotBlockSweep.capViolation).toBeNull()
    expect(completedDoesNotBlockSweep.stalls).toHaveLength(1)
    expect(completedDoesNotBlockSweep.stalls[0]?.action).toBe('auto_expand')

    // When remainingBudget is 0 (live non-terminal agents === maxAgents = 3), parent is marked exhausted
    store.createAgent({
      id: 'a3',
      runId: run.id,
      depth: 0,
      hypothesis: 'Third live root',
      angle: 'Third live angle',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/a3',
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a4',
      runId: run.id,
      depth: 0,
      hypothesis: 'Fourth live root',
      angle: 'Fourth live angle',
      profileName: 'codex',
      harness: 'codex',
      status: 'queued',
      workspacePath: '/tmp/a4',
      scopedChannelId: channels.rootScoped.id,
    })
    wd.recordProgress(parent.id)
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

    // Open proposal (humanDecision === null) suppresses sweep and turn stall
    const pObj = store.createProposal({
      runId: objRun.id,
      agentId: objWorker.id,
      summary: 'Awaiting evaluation',
    })
    now += 2_000
    expect(wdObj.sweep().stalls).toEqual([])
    expect(wdObj.recordTurnCompleted(objWorker.id)).toBeNull()

    // Once proposal is closed (humanDecision = 'rejected'), wait clock was refreshed during the
    // open proposal so an immediate sweep does NOT false-stall, and a full fresh idleBudget (500ms) DOES stall.
    store.recordProposalHumanDecision(pObj.id, 'rejected')
    expect(wdObj.sweep().stalls).toEqual([])
    now += 500
    const afterFailSweep = wdObj.sweep()
    expect(afterFailSweep.stalls).toHaveLength(1)
    expect(afterFailSweep.stalls[0]?.agent.id).toBe(objWorker.id)
    expect(afterFailSweep.stalls[0]?.reason).toBe('time_budget_exceeded')

    // Accepted proposal remains exempt; steered proposal closes exemption
    const { run: openRun, channels: openChannels } = store.createRun({
      id: 'run-wd-open-decision',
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
      summary: 'Final proposal',
    })
    store.recordProposalHumanDecision(pOpen.id, 'accepted')
    store.setRunWinnerProposal(openRun.id, pOpen.id)
    now += 2_000
    expect(wdOpen.sweep().stalls).toEqual([])

    store.recordProposalHumanDecision(pOpen.id, 'steered')
    expect(wdOpen.sweep().stalls).toEqual([])
    now += 500
    const afterRejectSweep = wdOpen.sweep()
    expect(afterRejectSweep.stalls).toHaveLength(1)
    expect(afterRejectSweep.stalls[0]?.agent.id).toBe(openWorker.id)
  })

  it('does not exempt ignored, deferred, or closed proposals from turn-budget or idle stall checks', () => {
    const store = createTestStore()

    const { run: numRun, channels: numChannels } = store.createRun({
      id: 'run-wd-ignored-proposal',
      prompt: 'Follow-up ignored proposal test',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
    })
    const worker = store.createAgent({
      id: 'n1',
      runId: numRun.id,
      depth: 0,
      hypothesis: 'Worker',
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
    wdNum.registerAgent(worker.id)

    const prevWaveProposal = store.createProposal({
      runId: numRun.id,
      agentId: worker.id,
      summary: 'Prior wave accepted proposal',
    })
    store.recordProposalHumanDecision(prevWaveProposal.id, 'accepted')
    // Ignoring prior-wave proposal on follow-up re-enables stall checks for the worker
    wdNum.ignoreProposals([prevWaveProposal.id])

    const turnStall = wdNum.recordTurnCompleted(worker.id)
    expect(turnStall).not.toBeNull()
    expect(turnStall?.reason).toBe('turn_budget_exceeded')
    expect(turnStall?.action).toBe('auto_expand')

    wdNum.recordProgress(worker.id)
    now += 1_000
    const idleSweep = wdNum.sweep()
    expect(idleSweep.stalls).toHaveLength(1)
    expect(idleSweep.stalls[0]?.agent.id).toBe(worker.id)
    expect(idleSweep.stalls[0]?.reason).toBe('time_budget_exceeded')

    // A new open proposal (not ignored) IS exempt from stall detection
    wdNum.recordProgress(worker.id)
    const freshProposal = store.createProposal({
      runId: numRun.id,
      agentId: worker.id,
      summary: 'Fresh active proposal',
    })
    now += 1_000
    expect(wdNum.recordTurnCompleted(worker.id)).toBeNull()
    expect(wdNum.sweep().stalls).toEqual([])
    expect(wdNum.hasOpenProposalForAgent(worker.id)).toBe(true)

    // Closing freshProposal re-enables stall detection after a fresh idleBudget
    store.recordProposalHumanDecision(freshProposal.id, 'expanded')
    expect(wdNum.hasOpenProposalForAgent(worker.id)).toBe(false)
    expect(wdNum.sweep().stalls).toEqual([])
    now += 500
    const afterCloseSweep = wdNum.sweep()
    expect(afterCloseSweep.stalls).toHaveLength(1)
    expect(afterCloseSweep.stalls[0]?.agent.id).toBe(worker.id)
    expect(afterCloseSweep.stalls[0]?.reason).toBe('time_budget_exceeded')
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

  it('does not falsely stall actively working running workers past 180s while still catching silent hangs, sleeping idle workers, and turn-budget exhaustion', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-activity-heartbeats',
      prompt: 'Deep research and coding task',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 4,
    })

    const activeWorker = store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Active deep turn',
      angle: 'Empirical analysis',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })
    const hungWorker = store.createAgent({
      id: 'a2',
      runId: run.id,
      depth: 0,
      hypothesis: 'Hung worker',
      angle: 'Silent hang',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/a2',
      scopedChannelId: channels.rootScoped.id,
    })
    const sleepingWorker = store.createAgent({
      id: 'a3',
      runId: run.id,
      depth: 0,
      hypothesis: 'Post-turn sleeping worker',
      angle: 'Idle between turns',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/a3',
      scopedChannelId: channels.rootScoped.id,
    })

    let now = 1_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultTurnBudget: 2, defaultIdleMs: 180_000 },
    })
    wd.registerAgent(activeWorker.id)
    wd.registerAgent(hungWorker.id)
    wd.registerAgent(sleepingWorker.id)

    // Simulate a 4-minute active turn (240s > 180s) with periodic heartbeats on a1 and a3,
    // while a2 emits zero events at all.
    for (let step = 0; step < 4; step += 1) {
      now += 60_000
      wd.recordActivity(activeWorker.id)
      if (step < 2) {
        wd.recordActivity(sleepingWorker.id)
      } else if (step === 2) {
        // a3 finishes turn without progress/proposal/children and transitions to sleeping
        store.transitionAgentStatus(sleepingWorker.id, 'sleeping')
      }
      const sweep = wd.sweep()
      expect(sweep.stalls.some((s) => s.agent.id === activeWorker.id)).toBe(false)
      if (step === 2) {
        // At 180s elapsed: a2 (zero activity for 180s) and a3 (sleeping past 180s without progress) stall!
        const stalledIds = sweep.stalls.map((s) => s.agent.id).toSorted()
        expect(stalledIds).toEqual([hungWorker.id, sleepingWorker.id])
        expect(sweep.stalls.every((s) => s.reason === 'time_budget_exceeded')).toBe(true)
      }
    }

    // Activity heartbeats MUST NOT defeat the multi-turn progress budget across completed turns
    expect(wd.recordTurnCompleted(activeWorker.id)).toBeNull() // turn 1 of 2
    wd.recordActivity(activeWorker.id)
    const turnStall = wd.recordTurnCompleted(activeWorker.id) // turn 2 of 2 -> stalled
    expect(turnStall).not.toBeNull()
    expect(turnStall?.reason).toBe('turn_budget_exceeded')
    expect(turnStall?.action).toBe('auto_expand')
  })

  it('resets progress and activity timers on recordProposalSubmitted and does not stall while awaiting Critic or Human Gate', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-proposal-timer',
      prompt: 'Open-ended proposal workflow',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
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

    let now = 1_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultTurnBudget: 2, defaultIdleMs: 180_000 },
    })
    wd.registerAgent(worker.id)

    // Worker works actively for 175s, then submits propose_solution
    now += 175_000
    wd.recordProposalSubmitted(worker.id)
    const proposal = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Evidence-backed synthesis',
    })
    store.transitionAgentStatus(worker.id, 'sleeping')

    // Critic starts and runs for 200s (> 180s) -> worker must NOT stall
    const critic = store.createAgent({
      id: 'critic-1',
      runId: run.id,
      depth: 0,
      role: 'critic',
      hypothesis: 'Audit',
      angle: 'Refute',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/a1',
    })
    store.recordProposalCriticVerdict(proposal.id, {
      criticAgentId: critic.id,
      verdict: 'pending',
    })
    now += 200_000
    expect(wd.sweep().stalls).toEqual([])

    // Critic approves and Human Gate waits another 300s -> worker must NOT stall
    store.transitionAgentStatus(critic.id, 'completed')
    store.recordProposalCriticVerdict(proposal.id, {
      criticAgentId: critic.id,
      verdict: 'approved',
    })
    now += 300_000
    expect(wd.sweep().stalls).toEqual([])

    // Second proposal submitted at current `now`, closed 10s later -> does NOT stall immediately
    // because recordProposalSubmitted reset the idle progress timer
    const proposal2 = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Second proposal',
    })
    wd.recordProposalSubmitted(worker.id)
    store.recordProposalHumanDecision(proposal.id, 'steered')
    now += 10_000
    store.recordProposalHumanDecision(proposal2.id, 'rejected')
    expect(wd.sweep().stalls).toEqual([])

    // After a full fresh 180s sleeping without further progress, stall IS detected
    now += 180_000
    const postRejectSweep = wd.sweep()
    expect(postRejectSweep.stalls).toHaveLength(1)
    expect(postRejectSweep.stalls[0]?.agent.id).toBe(worker.id)
    expect(postRejectSweep.stalls[0]?.reason).toBe('time_budget_exceeded')
  })

  it('refreshes wait clock during open proposals so rejecting a proposal after > idleBudget does not immediately false-stall while preserving turnsSinceProgress', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-long-critic-reject',
      prompt: 'Long Critic rejection wait-clock test',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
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

    let now = 1_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultTurnBudget: 2, defaultIdleMs: 180_000 },
    })
    wd.registerAgent(worker.id)

    // Turn 1 completes (turnsSinceProgress = 1 of 2), submits proposal, and worker sleeps
    wd.recordProposalSubmitted(worker.id)
    const proposal = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Candidate v1',
    })
    expect(wd.recordTurnCompleted(worker.id)).toBeNull()
    store.transitionAgentStatus(worker.id, 'sleeping')

    const critic = store.createAgent({
      id: 'critic-slow',
      runId: run.id,
      depth: 0,
      role: 'critic',
      hypothesis: 'Audit',
      angle: 'Refute',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/a1',
    })
    store.recordProposalCriticVerdict(proposal.id, {
      criticAgentId: critic.id,
      verdict: 'pending',
    })

    // Proposal stays open for 210s (> 180s idleBudget) with periodic watchdog sweeps refreshing wait clock
    now += 100_000
    expect(wd.sweep().stalls).toEqual([])
    now += 100_000
    expect(wd.sweep().stalls).toEqual([])

    // Closing the SAME proposal 10s later (total 210s > 180s since submission) while worker is still sleeping
    now += 10_000
    store.recordProposalHumanDecision(proposal.id, 'rejected')

    // Immediate sweep after closing MUST NOT false-stall the sleeping proposer
    expect(wd.sweep().stalls).toEqual([])

    // turnsSinceProgress (1) was preserved across open-proposal wait-clock refreshes:
    // completing turn 2 without progress hits turnBudget (2) -> turn_budget_exceeded!
    const turnBudgetStall = wd.recordTurnCompleted(worker.id)
    expect(turnBudgetStall?.reason).toBe('turn_budget_exceeded')
    expect(turnBudgetStall?.agent.id).toBe(worker.id)

    // Verify full fresh idleBudget post-close sleep DOES stall when stallReported is clear
    const worker2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      depth: 0,
      hypothesis: 'H2',
      angle: 'A2',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a2',
      scopedChannelId: channels.rootScoped.id,
    })
    wd.registerAgent(worker2.id)
    wd.recordProposalSubmitted(worker2.id)
    const p2 = store.createProposal({ runId: run.id, agentId: worker2.id, summary: 'Candidate v2' })

    now += 200_000
    expect(wd.sweep().stalls).toEqual([])
    store.recordProposalHumanDecision(p2.id, 'rejected')

    // 10s after rejection -> not stalled
    now += 10_000
    expect(wd.sweep().stalls).toEqual([])
    // Full 180s after last wait-clock refresh -> stalled
    now += 170_000
    const postRejectSleepStall = wd.sweep()
    expect(postRejectSleepStall.stalls.map((s) => s.agent.id)).toEqual([worker2.id])
    expect(postRejectSleepStall.stalls[0]?.reason).toBe('time_budget_exceeded')
  })

  it('enforces a0 framing turn budget guardrail until children are spawned, while respecting open proposals', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-a0-guardrail',
      prompt: 'Frame and fan out',
      mode: 'non-repo',
      rootPath: '/tmp/wd-a0',
      branchFactor: 4,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 4,
    })

    const lead = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Frame the problem space and fan out bespoke specialist hypotheses',
      angle: 'Root framing coordinator',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/a0',
      scopedChannelId: channels.rootScoped.id,
    })

    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: 1_000,
      nowMs: () => 1_000,
      config: {
        defaultTurnBudget: 8,
        leadFramingTurnBudget: 2,
      },
    })

    wd.registerAgent(lead.id)
    expect(wd.isUnexpandedLeadCoordinator(lead)).toBe(true)

    // Turn 1 without spawning: still within framing budget (even if a0 posts a finding)
    expect(wd.recordTurnCompleted(lead.id)).toBeNull()
    wd.recordFindingPosted(lead.id, 'Initial workspace observation')

    // Turn 2 without spawning or proposing -> triggers watchdog auto_expand guardrail
    const stall = wd.recordTurnCompleted(lead.id)
    expect(stall).not.toBeNull()
    expect(stall?.reason).toBe('turn_budget_exceeded')
    expect(stall?.action).toBe('auto_expand')

    // Once a0 spawns a child, it is no longer an unexpanded lead coordinator and uses normal turn budget
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: lead.id,
      depth: 1,
      hypothesis: 'First bespoke track',
      angle: 'Specialized angle',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })
    wd.recordProgress(lead.id)
    expect(wd.isUnexpandedLeadCoordinator(lead)).toBe(false)
    expect(wd.recordTurnCompleted(lead.id)).toBeNull()
    expect(wd.recordTurnCompleted(lead.id)).toBeNull()
  })

  it('defers clean-exiting unexpanded a0 to lead_framing_nudge while preventing 0-turn or repeated clean-exit loops', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-a0-clean-exit',
      prompt: 'Clean-exiting a0 framing budget test',
      mode: 'non-repo',
      rootPath: '/tmp/wd-a0-clean',
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 3,
    })

    const lead = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Frame the problem space and fan out bespoke specialist hypotheses',
      angle: 'Root framing coordinator',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/a0',
      scopedChannelId: channels.rootScoped.id,
    })

    // 1. Broken driver exits cleanly with 0 turns -> must NOT defer or nudge (avoids infinite loop)
    const wdZero = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: 1_000,
      nowMs: () => 1_000,
      config: { defaultTurnBudget: 8, leadFramingTurnBudget: 2 },
    })
    wdZero.registerAgent(lead.id)
    store.transitionAgentStatus(lead.id, 'sleeping')
    expect(wdZero.consumeLeadFramingNudge(lead.id)).toBeNull()
    const zeroTurnStall = wdZero.evaluateCleanExit(lead.id)
    expect(zeroTurnStall).not.toBeNull()
    expect(zeroTurnStall?.reason).toBe('clean_exit_unresolved')
    expect(zeroTurnStall?.action).toBe('auto_expand')

    // 2. Clean-exiting driver finishes Turn 1 (0 < framingTurns < 2):
    //    evaluateCleanExit defers (returns null), then consumeLeadFramingNudge issues turn-2 nudge.
    //    If Turn 2 then exits cleanly without turn_complete, evaluateCleanExit stops deferring.
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: 1_000,
      nowMs: () => 1_000,
      config: { defaultTurnBudget: 8, leadFramingTurnBudget: 2 },
    })
    wd.registerAgent(lead.id)
    store.transitionAgentStatus(lead.id, 'running')
    store.recordAgentUsage(lead.id, { turns: 1 })
    expect(wd.recordTurnCompleted(lead.id)).toBeNull()
    store.transitionAgentStatus(lead.id, 'sleeping')

    expect(wd.evaluateCleanExit(lead.id)).toBeNull()
    expect(wd.consumeLeadFramingNudge(lead.id)).toEqual({ turnsUsed: 1, budget: 2 })
    // Second nudge attempt without a completed turn is rejected, and clean exit now stalls -> auto_expand
    expect(wd.consumeLeadFramingNudge(lead.id)).toBeNull()
    const postNudgeCleanStall = wd.evaluateCleanExit(lead.id)
    expect(postNudgeCleanStall).not.toBeNull()
    expect(postNudgeCleanStall?.reason).toBe('clean_exit_unresolved')
    expect(postNudgeCleanStall?.action).toBe('auto_expand')
  })

  it('exempts delivered sleeping lead-framing children while a0 runs or evaluates with Critic, while preserving genuine stall and deadlock detection', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-fidgetry-exemption',
      prompt: 'Reproduce fidgetry leadFraming 5-child synthesis',
      mode: 'non-repo',
      rootPath: '/tmp/wd-fidgetry',
      branchFactor: 5,
      maxDepth: 2,
      maxAgents: 12,
      maxConcurrent: 6,
      config: { leadFraming: true },
    })

    const lead = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Frame problem and synthesize',
      angle: 'Root lead coordinator',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/a0',
      scopedChannelId: channels.rootScoped.id,
    })

    const childIds = ['a1', 'a2', 'a3', 'a4', 'a5'] as const
    for (const id of childIds) {
      store.createAgent({
        id,
        runId: run.id,
        parentId: lead.id,
        depth: 1,
        hypothesis: `Specialist track ${id}`,
        angle: `Angle ${id}`,
        profileName: 'pi',
        harness: 'pi',
        status: 'sleeping',
        workspacePath: `/tmp/${id}`,
        scopedChannelId: channels.rootScoped.id,
      })
    }

    // Extra child a6 that delivers NOTHING (0 #findings, no routed deliverable)
    const silentChild = store.createAgent({
      id: 'a6',
      runId: run.id,
      parentId: lead.id,
      depth: 1,
      hypothesis: 'Silent track a6',
      angle: 'Angle a6',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a6',
      scopedChannelId: channels.rootScoped.id,
    })

    // a1..a4 post substantive findings to #findings; a5 has a child proposal routed to a0
    for (const id of ['a1', 'a2', 'a3', 'a4'] as const) {
      store.postChannelMessage({
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: id,
        senderLabel: `${id} (pi)`,
        body: `Verified findings from ${id}: measured exact tolerances.`,
        markReadForSender: true,
      })
    }
    const routedProp = store.createProposal({
      runId: run.id,
      agentId: 'a5',
      summary: 'Specialist track a5 deliverable',
    })
    store.appendEvent({
      runId: run.id,
      agentId: 'a5',
      kind: 'child_proposal_routed_to_lead',
      payload: {
        proposalId: routedProp.id,
        agentId: 'a5',
        leadAgentId: lead.id,
      },
    })

    let now = 10_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultIdleMs: 180_000 },
    })
    wd.registerAgent(lead.id)
    for (const id of [...childIds, silentChild.id]) {
      wd.registerAgent(id)
    }

    // Advance silentChild's watermark so it has zero unread messages when testing clean-exit stall
    store.readMessages({ agentId: silentChild.id, unreadOnly: true })

    // Clean exit on delivered child while a0 is active does NOT falsely trigger clean_exit_unresolved
    expect(wd.evaluateCleanExit('a1')).toBeNull()
    expect(wd.evaluateCleanExit('a5')).toBeNull()
    // Clean exit on silent child that delivered nothing STILL triggers clean_exit_unresolved
    const silentCleanStall = wd.evaluateCleanExit(silentChild.id)
    expect(silentCleanStall?.reason).toBe('clean_exit_unresolved')
    expect(silentCleanStall?.action).toBe('wake_parent')
    wd.recordProgress(silentChild.id)

    // Phase 1: a0 actively runs for 240s (> 180s depth-1 idle budget) synthesizing
    for (let step = 0; step < 4; step += 1) {
      now += 60_000
      wd.recordActivity(lead.id)
      const sweep = wd.sweep()
      for (const id of childIds) {
        expect(sweep.stalls.some((s) => s.agent.id === id)).toBe(false)
      }
      if (step === 2) {
        // At 180s, silent child a6 (0 findings, no routed deliverable) STILL stalls!
        expect(sweep.stalls.map((s) => s.agent.id)).toEqual([silentChild.id])
        expect(sweep.stalls[0]?.reason).toBe('time_budget_exceeded')
      }
    }

    // Retire silentChild so we can verify Critic evaluation and deadlock phases cleanly
    store.transitionAgentStatus(silentChild.id, 'completed')

    // Phase 2: a0 goes sleeping while its proposal is under active Critic evaluation for > 180s
    store.transitionAgentStatus(lead.id, 'sleeping')
    const leadProposal = store.createProposal({
      runId: run.id,
      agentId: lead.id,
      summary: 'Final lead synthesis',
    })
    const critic = store.createAgent({
      id: 'critic-fidgetry',
      runId: run.id,
      depth: 0,
      role: 'critic',
      hypothesis: 'Audit',
      angle: 'Refute',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/a0',
    })
    store.recordProposalCriticVerdict(leadProposal.id, {
      criticAgentId: critic.id,
      verdict: 'pending',
    })

    now += 240_000
    expect(wd.sweep().stalls).toEqual([])

    // Phase 3: Mid-turn silent hang on a running child (even if it previously posted #findings)
    // MUST still trigger time_budget_exceeded
    store.transitionAgentStatus('a1', 'running')
    wd.recordActivity('a1')
    now += 180_000
    const runningHangSweep = wd.sweep()
    expect(runningHangSweep.stalls.map((s) => s.agent.id)).toEqual(['a1'])
    expect(runningHangSweep.stalls[0]?.detail).toContain('emitted no activity')
    store.transitionAgentStatus('a1', 'completed')

    // Phase 4: Deadlock — lead proposal is closed/deferred, a0 stays sleeping with no open proposal,
    // and delivered children a2..a5 sit sleeping for >= 180s -> MUST trigger time_budget_exceeded!
    store.recordProposalHumanDecision(leadProposal.id, 'rejected')

    // Immediately after Critic ends, wait clocks were refreshed so no instant false stall
    expect(wd.sweep().stalls).toEqual([])

    // After a full 180s of mutual idleness (deadlock), a2..a5 (including routed-proposal a5!) stall
    now += 180_000
    const deadlockSweep = wd.sweep()
    expect(deadlockSweep.stalls.map((s) => s.agent.id).toSorted()).toEqual(['a2', 'a3', 'a4', 'a5'])
    expect(deadlockSweep.stalls.every((s) => s.reason === 'time_budget_exceeded')).toBe(true)
    expect(deadlockSweep.stalls.every((s) => s.action === 'wake_parent')).toBe(true)
  })

  it('breaks mutual exemption deadlock when running a0 hangs silently mid-turn while delivered children sleep', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-hung-running-a0',
      prompt: 'Detect mid-turn silent hang on running a0 even with sleeping children',
      mode: 'non-repo',
      rootPath: '/tmp/wd-hung-a0',
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 4,
      config: { leadFraming: true },
    })

    const lead = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Frame problem and synthesize',
      angle: 'Root lead coordinator',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/a0',
      scopedChannelId: channels.rootScoped.id,
    })

    const childIds = ['a1', 'a2'] as const
    for (const id of childIds) {
      store.createAgent({
        id,
        runId: run.id,
        parentId: lead.id,
        depth: 1,
        hypothesis: `Track ${id}`,
        angle: `Angle ${id}`,
        profileName: 'pi',
        harness: 'pi',
        status: 'sleeping',
        workspacePath: `/tmp/${id}`,
        scopedChannelId: channels.rootScoped.id,
      })
      store.postChannelMessage({
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: id,
        senderLabel: `${id} (pi)`,
        body: `Verified deliverable from ${id}`,
        markReadForSender: true,
      })
    }

    let now = 10_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultIdleMs: 180_000 },
    })
    wd.registerAgent(lead.id)
    for (const id of childIds) {
      wd.registerAgent(id)
    }

    // While a0 emits activity heartbeats, neither a0 nor delivered children stall
    now += 60_000
    wd.recordActivity(lead.id)
    expect(wd.sweep().stalls).toEqual([])

    // Now a0 hangs silently mid-turn (zero activity) across intermediate sweeps
    now += 120_000
    expect(wd.sweep().stalls).toEqual([]) // 120s < 180s

    // At 180s of silence on running a0: a0 MUST stall despite sleeping children, and a0's
    // hung/stalled state must stop refreshing delivered children's wait clocks!
    now += 60_000
    const hangSweep = wd.sweep()
    expect(hangSweep.stalls.map((s) => s.agent.id)).toEqual(['a0'])
    expect(hangSweep.stalls[0]?.reason).toBe('time_budget_exceeded')
    expect(hangSweep.stalls[0]?.detail).toContain('emitted no activity')

    // Because a0 is now stallReported, delivered sleeping children are NO LONGER exempted;
    // once their wait clock reaches 180s from the last active sweep (120s ago -> +120s more), they stall too
    now += 120_000
    const childFollowupSweep = wd.sweep()
    expect(childFollowupSweep.stalls.map((s) => s.agent.id).toSorted()).toEqual(['a1', 'a2'])
    expect(childFollowupSweep.stalls.every((s) => s.reason === 'time_budget_exceeded')).toBe(true)
  })

  it('excludes lead_synthesis_deferred proposals from hasOpenProposal so deadlock detection stays active for a0 and delivered children', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-deferred-synthesis',
      prompt: 'Verify lead_synthesis_deferred does not permanently suppress stall detection',
      mode: 'non-repo',
      rootPath: '/tmp/wd-deferred',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 3,
      config: { leadFraming: true },
    })

    const lead = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Frame problem and synthesize',
      angle: 'Root lead coordinator',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: '/tmp/a0',
      scopedChannelId: channels.rootScoped.id,
    })

    const child = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: lead.id,
      depth: 1,
      hypothesis: 'Specialist track 1',
      angle: 'Empirical',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })

    store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: child.id,
      senderLabel: 'a1 (pi)',
      body: 'Delivered specialist finding from a1',
      markReadForSender: true,
    })

    // Simulate ProposalEvaluator deferring premature a0 synthesis: proposal stays criticVerdict === null
    const deferredProposal = store.createProposal({
      runId: run.id,
      agentId: lead.id,
      summary: 'Premature synthesis before sibling tracks finished',
    })
    store.appendEvent({
      runId: run.id,
      agentId: lead.id,
      kind: 'lead_synthesis_deferred',
      payload: {
        proposalId: deferredProposal.id,
        leadAgentId: lead.id,
        activeChildIds: [child.id],
      },
    })

    let now = 5_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultIdleMs: 180_000 },
    })
    wd.registerAgent(lead.id)
    wd.registerAgent(child.id)

    // Both a0 and a1 sit sleeping for >= 180s -> deferred synthesis MUST NOT treat a0 as active
    now += 180_000
    const childDeadlockSweep = wd.sweep()
    expect(childDeadlockSweep.stalls.map((s) => s.agent.id)).toEqual([child.id])
    expect(childDeadlockSweep.stalls[0]?.reason).toBe('time_budget_exceeded')
    expect(childDeadlockSweep.stalls[0]?.action).toBe('wake_parent')

    // Once a1 becomes terminal (completed), sleeping a0 with only the deferred proposal MUST also stall
    store.transitionAgentStatus(child.id, 'completed')
    wd.refreshWaitClock(lead.id)
    now += 180_000
    const leadDeadlockSweep = wd.sweep()
    expect(leadDeadlockSweep.stalls.map((s) => s.agent.id)).toEqual([lead.id])
    expect(leadDeadlockSweep.stalls[0]?.reason).toBe('time_budget_exceeded')
  })

  it('treats a running coordinator with an active open proposal as active even before sweep refreshes its wait clock', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-running-open-proposal',
      prompt: 'Verify running coordinator with open proposal keeps delivered child exempt',
      mode: 'non-repo',
      rootPath: '/tmp/wd-running-open-proposal',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 3,
      config: { leadFraming: true },
    })

    const lead = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Frame problem and synthesize',
      angle: 'Root lead coordinator',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/a0',
      scopedChannelId: channels.rootScoped.id,
    })

    const child = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: lead.id,
      depth: 1,
      hypothesis: 'Specialist track 1',
      angle: 'Empirical',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })

    store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: child.id,
      senderLabel: 'a1 (pi)',
      body: 'Delivered specialist finding from a1',
      markReadForSender: true,
    })

    // Lead submitted a genuine open proposal awaiting Critic evaluation while still running.
    store.createProposal({
      runId: run.id,
      agentId: lead.id,
      summary: 'Final lead synthesis awaiting Critic',
    })

    let now = 5_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultIdleMs: 180_000 },
    })
    wd.registerAgent(lead.id)
    wd.registerAgent(child.id)

    // Advance past a0's depth-0 idle budget WITHOUT calling sweep() first so a0's tracker
    // lastActivityMs is stale while a0's open proposal is still under Critic review.
    now += 200_000
    expect(wd.evaluateCleanExit(child.id)).toBeNull()
    expect(wd.sweep().stalls).toEqual([])
  })

  it('refreshes depth-0 lead a0 turn budget during multi-cohort coordination and bounded Critic revisions while preserving safety ceiling for spinning agents', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-a0-multicohort',
      prompt: 'Multi-cohort lead coordination without premature turn_budget_exceeded',
      mode: 'non-repo',
      rootPath: '/tmp/wd-a0-multi',
      branchFactor: 5,
      maxDepth: 2,
      maxAgents: 15,
      maxConcurrent: 6,
      config: { leadFraming: true },
    })

    const lead = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Frame problem and synthesize',
      angle: 'Root lead coordinator',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/a0',
      scopedChannelId: channels.rootScoped.id,
    })

    let now = 10_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: {
        defaultTurnBudget: 8,
        defaultIdleMs: 180_000,
      },
    })
    wd.registerAgent(lead.id)

    // Cohort 1: a0 spawns a1..a5
    const cohort1Ids = ['a1', 'a2', 'a3', 'a4', 'a5'] as const
    for (const id of cohort1Ids) {
      store.createAgent({
        id,
        runId: run.id,
        parentId: lead.id,
        depth: 1,
        hypothesis: `Cohort 1 track ${id}`,
        angle: `Angle ${id}`,
        profileName: 'pi',
        harness: 'pi',
        status: 'running',
        workspacePath: `/tmp/${id}`,
        scopedChannelId: channels.rootScoped.id,
      })
    }
    wd.recordProgress(lead.id)

    // While Cohort 1 is executing, a0 runs 10 coordination turns -> must NOT burn turnsSinceProgress
    for (let turn = 0; turn < 10; turn += 1) {
      now += 5_000
      expect(wd.recordTurnCompleted(lead.id)).toBeNull()
    }

    // Children deliver novel #findings and complete/prune -> refreshes a0 coordinator progress
    expect(wd.recordFindingPosted('a1', 'Cohort 1 novel geometry tolerance measurement')).toBe(true)
    for (const id of cohort1Ids) {
      store.transitionAgentStatus(id, id === 'a5' ? 'pruned' : 'completed')
      wd.recordCoordinatorProgress(lead.id)
    }

    // a0 takes 4 synthesis turns after all Cohort 1 children finish -> well within fresh budget 8
    for (let turn = 0; turn < 4; turn += 1) {
      expect(wd.recordTurnCompleted(lead.id)).toBeNull()
    }

    // a0 spawns Cohort 2 (a6..a11) -> resets turnsSinceProgress
    const cohort2Ids = ['a6', 'a7', 'a8', 'a9', 'a10', 'a11'] as const
    for (const id of cohort2Ids) {
      store.createAgent({
        id,
        runId: run.id,
        parentId: lead.id,
        depth: 1,
        hypothesis: `Cohort 2 track ${id}`,
        angle: `Angle ${id}`,
        profileName: 'pi',
        harness: 'pi',
        status: 'running',
        workspacePath: `/tmp/${id}`,
        scopedChannelId: channels.rootScoped.id,
      })
    }
    wd.recordProgress(lead.id)

    // 6 more turns while Cohort 2 executes -> still zero stalls
    for (let turn = 0; turn < 6; turn += 1) {
      expect(wd.recordTurnCompleted(lead.id)).toBeNull()
    }

    // Cohort 2 finishes -> a0 gets fresh synthesis turns
    for (const id of cohort2Ids) {
      store.transitionAgentStatus(id, 'completed')
      wd.recordCoordinatorProgress(lead.id)
    }
    for (let turn = 0; turn < 5; turn += 1) {
      expect(wd.recordTurnCompleted(lead.id)).toBeNull()
    }

    // Genuinely spinning depth-0 a0 with zero executing children, zero spawns, zero findings,
    // and zero proposals STILL trips turn_budget_exceeded at budget 8
    wd.recordProgress(lead.id)
    for (let turn = 1; turn <= 7; turn += 1) {
      expect(wd.recordTurnCompleted(lead.id)).toBeNull()
    }
    const spinningStall = wd.recordTurnCompleted(lead.id)
    expect(spinningStall).not.toBeNull()
    expect(spinningStall?.reason).toBe('turn_budget_exceeded')
    expect(spinningStall?.agent.id).toBe(lead.id)

    // Non-lead worker also trips turn_budget_exceeded at budget 8
    const nonLead = store.createAgent({
      id: 'a12',
      runId: run.id,
      depth: 0,
      hypothesis: 'Standalone worker',
      angle: 'Worker angle',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/a12',
      scopedChannelId: channels.rootScoped.id,
    })
    wd.registerAgent(nonLead.id)
    for (let turn = 1; turn <= 7; turn += 1) {
      expect(wd.recordTurnCompleted(nonLead.id)).toBeNull()
    }
    expect(wd.recordTurnCompleted(nonLead.id)?.reason).toBe('turn_budget_exceeded')
  })

  it('disables lead framing guardrail when maxDepth < 1 or maxAgents < 2 (solo a0 mode)', () => {
    for (const caps of [
      { id: 'run-wd-solo-depth0', maxDepth: 0, maxAgents: 4 },
      { id: 'run-wd-solo-agents1', maxDepth: 2, maxAgents: 1 },
    ]) {
      const store = createTestStore()
      const { run, channels } = store.createRun({
        id: caps.id,
        prompt: 'Solo lead execution',
        mode: 'non-repo',
        rootPath: `/tmp/${caps.id}`,
        branchFactor: 2,
        maxDepth: caps.maxDepth,
        maxAgents: caps.maxAgents,
        maxConcurrent: 2,
      })
      const lead = store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Lead solo',
        angle: 'Solo',
        profileName: 'agy',
        harness: 'agy',
        status: 'running',
        workspacePath: `/tmp/${caps.id}/a0`,
        scopedChannelId: channels.rootScoped.id,
      })
      const wd = new SwarmWatchdog({
        store,
        runId: run.id,
        startedAtMs: 0,
        config: { defaultTurnBudget: 6, leadFramingTurnBudget: 2 },
      })
      wd.registerAgent(lead.id)

      expect(wd.isUnexpandedLeadCoordinator(lead)).toBe(false)
      // Must NOT stall at leadFramingTurnBudget (2); uses normal defaultTurnBudget (6)
      for (let turn = 1; turn <= 5; turn += 1) {
        expect(wd.recordTurnCompleted(lead.id)).toBeNull()
      }
      const stall = wd.recordTurnCompleted(lead.id)
      expect(stall?.reason).toBe('turn_budget_exceeded')
      expect(stall?.action).toBe('mark_exhausted')
    }
  })

  it('does not burn parent turnsSinceProgress while depth-2+ descendants are running or queued even when direct depth-1 children are sleeping', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-depth2-descendants',
      prompt: 'Recursive depth-2 subtree coordination',
      mode: 'non-repo',
      rootPath: '/tmp/wd-depth2',
      branchFactor: 2,
      maxDepth: 3,
      maxAgents: 10,
      maxConcurrent: 4,
      config: { leadFraming: true },
    })

    const lead = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Root lead',
      angle: 'Coord',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/a0',
      scopedChannelId: channels.rootScoped.id,
    })

    const depth1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: lead.id,
      depth: 1,
      hypothesis: 'Mid-level parent',
      angle: 'Sub-coord',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })

    const depth2 = store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: depth1.id,
      depth: 2,
      hypothesis: 'Leaf specialist',
      angle: 'Deep work',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/a1.1',
      scopedChannelId: channels.rootScoped.id,
    })

    let now = 1_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultTurnBudget: 3, defaultIdleMs: 180_000 },
    })
    wd.registerAgent(lead.id)

    // Direct child a1 is sleeping, but depth-2 descendant a1.1 is running:
    // completing turns past budget (3) must NOT trigger turn_budget_exceeded on a0.
    for (let turn = 0; turn < 5; turn += 1) {
      now += 1_000
      expect(wd.recordTurnCompleted(lead.id)).toBeNull()
    }

    // Also holds when depth-2 descendant is queued awaiting a concurrency slot.
    store.transitionAgentStatus(depth2.id, 'queued', { force: true })
    for (let turn = 0; turn < 4; turn += 1) {
      now += 1_000
      expect(wd.recordTurnCompleted(lead.id)).toBeNull()
    }

    // Once depth-2 descendant finishes (leaving zero executing descendants), spinning on a0
    // burns turnsSinceProgress and trips turn_budget_exceeded at budget 3.
    store.transitionAgentStatus(depth2.id, 'completed', { force: true })
    expect(wd.recordTurnCompleted(lead.id)).toBeNull()
    expect(wd.recordTurnCompleted(lead.id)).toBeNull()
    const stall = wd.recordTurnCompleted(lead.id)
    expect(stall).not.toBeNull()
    expect(stall?.reason).toBe('turn_budget_exceeded')
    expect(stall?.agent.id).toBe(lead.id)
  })

  it('distinguishes actively streaming workers from genuinely idle sleeping workers across brief status transitions and isAgentInTurn', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-wd-sleeping-live-guard',
      prompt: 'Guard actively streaming worker from false sat sleeping stall',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 4,
    })

    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead coordinator',
      angle: 'Frame and fan out',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/a0',
      scopedChannelId: channels.rootScoped.id,
    })
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Child 1',
      angle: 'Angle 1',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })
    expect(a1.status).toBe('completed')

    // Case 1: isAgentInTurn returns true while DB briefly shows sleeping -> treated as live turn
    let now = 1_000
    let inTurn = true
    const wdWithTurn = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultIdleMs: 180_000 },
      isAgentInTurn: (id) => id === a0.id && inTurn,
    })
    wdWithTurn.registerAgent(a0.id)
    store.transitionAgentStatus(a0.id, 'sleeping')

    for (let step = 0; step < 4; step += 1) {
      now += 60_000
      wdWithTurn.recordActivity(a0.id)
      expect(wdWithTurn.sweep().stalls).toEqual([])
    }

    // If a live-turn worker truly hangs silently for >= 180s, it IS still stalled
    now += 180_000
    const hungLiveSweep = wdWithTurn.sweep()
    expect(hungLiveSweep.stalls).toHaveLength(1)
    expect(hungLiveSweep.stalls[0]?.reason).toBe('time_budget_exceeded')
    expect(hungLiveSweep.stalls[0]?.detail).toContain('emitted no activity')

    // Case 2: Standalone watchdog without isAgentInTurn still respects live activity heartbeats
    // recorded while status transiently read `sleeping`, and stalls once activity stops or turn settles.
    let now2 = 1_000
    const wdStandalone = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now2,
      nowMs: () => now2,
      config: { defaultIdleMs: 180_000 },
    })
    wdStandalone.registerAgent(a0.id)
    expect(wdStandalone.hasOpenProposalForAgent(a0.id)).toBe(false)

    // 240s elapses past lastProgressMs while live tool calls arrive on a transiently sleeping row
    for (let step = 0; step < 4; step += 1) {
      now2 += 60_000
      wdStandalone.recordActivity(a0.id)
      expect(wdStandalone.sweep().stalls).toEqual([])
    }

    // Once activity actually stops for a full 180s, sat sleeping DOES trigger
    now2 += 180_000
    const trulyIdleSweep = wdStandalone.sweep()
    expect(trulyIdleSweep.stalls).toHaveLength(1)
    expect(trulyIdleSweep.stalls[0]?.reason).toBe('time_budget_exceeded')
    expect(trulyIdleSweep.stalls[0]?.detail).toContain('sat sleeping')

    // And when a turn settles cleanly via recordTurnCompleted, sleeping activity guard clears
    inTurn = false
    wdStandalone.recordProgress(a0.id)
    now2 += 120_000
    wdStandalone.recordActivity(a0.id)
    now2 += 60_000
    wdStandalone.recordTurnCompleted(a0.id)
    const settledSweep = wdStandalone.sweep()
    expect(settledSweep.stalls).toHaveLength(1)
    expect(settledSweep.stalls[0]?.reason).toBe('time_budget_exceeded')
    expect(settledSweep.stalls[0]?.detail).toContain('sat sleeping')
  })

  it('treats legacy Critic-rejected and verifier-failed proposals as closed in hasOpenProposal, evaluateCleanExit, and sweep', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'wd-legacy-proposals',
      prompt: 'Historical run with legacy verifier and critic outcomes',
      mode: 'non-repo',
      rootPath: '/tmp/wd-legacy-proposals',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead coordinator',
      angle: 'Lead',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a0',
      scopedChannelId: channels.rootScoped.id,
    })
    store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Completed child',
      angle: 'Child',
      profileName: 'agy',
      harness: 'agy',
      status: 'completed',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })

    // 1. Legacy Critic-rejected proposal (humanDecision still null) -> closed
    const legacyCritic = store.createAgent({
      id: 'critic-1',
      runId: run.id,
      depth: 0,
      role: 'critic',
      hypothesis: 'Audit',
      angle: 'Refute',
      profileName: 'agy',
      harness: 'agy',
      status: 'completed',
      workspacePath: '/tmp/a0',
    })
    const criticRejected = store.createProposal({
      runId: run.id,
      agentId: a0.id,
      summary: 'Rejected by legacy Critic',
    })
    store.recordProposalCriticVerdict(criticRejected.id, {
      criticAgentId: legacyCritic.id,
      verdict: 'rejected',
    })

    // 2. Legacy failed verifier proposal (verifierExitCode !== 0, humanDecision null) -> closed
    const verifierFailed = store.createProposal({
      runId: run.id,
      agentId: a0.id,
      summary: 'Failed legacy --verify command',
    })
    store.recordProposalVerifierResult(verifierFailed.id, {
      exitCode: 2,
      output: 'Verifier exited 2\n',
    })

    let now = 1_000
    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultIdleMs: 60_000 },
    })
    wd.registerAgent(a0.id)

    expect(wd.hasOpenProposalForAgent(a0.id)).toBe(false)

    // Watchdog sweep is NOT suppressed by closed legacy proposals
    now += 65_000
    const sweepResult = wd.sweep()
    expect(sweepResult.stalls).toHaveLength(1)
    expect(sweepResult.stalls[0]?.agent.id).toBe(a0.id)
    expect(sweepResult.stalls[0]?.reason).toBe('time_budget_exceeded')

    // evaluateCleanExit is also NOT suppressed by closed legacy proposals
    const wdClean = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: 0,
      nowMs: () => 0,
    })
    wdClean.registerAgent(a0.id)
    const cleanDecision = wdClean.evaluateCleanExit(a0.id)
    expect(cleanDecision).not.toBeNull()
    expect(cleanDecision?.reason).toBe('clean_exit_unresolved')

    // 3. A genuinely open proposal (no rejection, no failed verifier) IS still open
    store.createProposal({
      runId: run.id,
      agentId: a0.id,
      summary: 'Fresh active proposal',
    })
    expect(wdClean.hasOpenProposalForAgent(a0.id)).toBe(true)
  })

  it('treats prior-wave accepted/follow-up proposals and intermediate legacy numeric proposals as closed without explicit ignoreProposals', () => {
    const store = createTestStore()

    // Case 1: Prior-wave accepted proposal + pre-follow-up proposal after winnerProposalId cleared
    const { run: fuRun, channels: fuChannels } = store.createRun({
      id: 'wd-prior-wave-closed',
      prompt: 'Follow-up wave after completed run',
      mode: 'non-repo',
      rootPath: '/tmp/wd-prior-wave-closed',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    const fuLead = store.createAgent({
      id: 'a0',
      runId: fuRun.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a0',
      scopedChannelId: fuChannels.rootScoped.id,
    })
    const priorDraft = store.createProposal({
      id: 'p-prior-draft',
      runId: fuRun.id,
      agentId: fuLead.id,
      summary: 'Prior wave draft',
    })
    store.appendEvent({
      runId: fuRun.id,
      agentId: fuLead.id,
      kind: 'solution_proposed',
      payload: { proposalId: priorDraft.id, agentId: fuLead.id },
    })
    const priorAccepted = store.createProposal({
      id: 'p-prior-accepted',
      runId: fuRun.id,
      agentId: fuLead.id,
      summary: 'Prior wave accepted winner',
    })
    store.recordProposalHumanDecision(priorAccepted.id, 'accepted')
    // Follow-up cleared run.winnerProposalId and logged follow_up_started (even without existingProposalIds)
    store.setRunWinnerProposal(fuRun.id, null)
    store.appendEvent({
      runId: fuRun.id,
      agentId: fuLead.id,
      kind: 'follow_up_started',
      payload: {
        message: 'Refine result',
        previousStatus: 'completed',
        previousWinnerProposalId: priorAccepted.id,
      },
    })

    const wdFu = new SwarmWatchdog({ store, runId: fuRun.id, startedAtMs: 0 })
    expect(wdFu.hasOpenProposalForAgent(fuLead.id)).toBe(false)

    // A fresh proposal submitted AFTER follow_up_started IS open
    const wave2Proposal = store.createProposal({
      id: 'p-wave2-fresh',
      runId: fuRun.id,
      agentId: fuLead.id,
      summary: 'Fresh Wave 2 proposal',
    })
    store.appendEvent({
      runId: fuRun.id,
      agentId: fuLead.id,
      kind: 'solution_proposed',
      payload: { proposalId: wave2Proposal.id, agentId: fuLead.id },
    })
    expect(wdFu.hasOpenProposalForAgent(fuLead.id)).toBe(true)

    // Case 2: Unaccepted intermediate legacy numeric --verify proposal (exitCode 0, score != null, humanDecision null)
    const { run: numRun, channels: numChannels } = store.createRun({
      id: 'wd-legacy-numeric-closed',
      prompt: 'Legacy numeric run',
      mode: 'non-repo',
      rootPath: '/tmp/wd-legacy-numeric-closed',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
      verifyCmd: 'node bench.mjs',
      verifyMode: 'numeric',
      verifyDirection: 'max',
      targetScore: 100,
    })
    const numLead = store.createAgent({
      id: 'a0-num',
      runId: numRun.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a0-num',
      scopedChannelId: numChannels.rootScoped.id,
    })
    const intermediateNumeric = store.createProposal({
      runId: numRun.id,
      agentId: numLead.id,
      summary: 'Sub-target numeric attempt',
    })
    store.recordProposalVerifierResult(intermediateNumeric.id, {
      exitCode: 0,
      score: 72,
      output: 'score=72\n',
    })
    store.setRunWinnerProposal(numRun.id, intermediateNumeric.id)

    let now = 1_000
    const wdNum = new SwarmWatchdog({
      store,
      runId: numRun.id,
      startedAtMs: now,
      nowMs: () => now,
      config: { defaultIdleMs: 60_000 },
    })
    wdNum.registerAgent(numLead.id)

    expect(wdNum.hasOpenProposalForAgent(numLead.id)).toBe(false)
    now += 65_000
    const numericSweep = wdNum.sweep()
    expect(numericSweep.stalls).toHaveLength(1)
    expect(numericSweep.stalls[0]?.agent.id).toBe(numLead.id)
    expect(numericSweep.stalls[0]?.reason).toBe('time_budget_exceeded')
  })

  it('recognizes unread cross-branch scoped mentions in evaluateCleanExit and isCoordinatorActive', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'wd-cross-branch-mentions',
      prompt: 'Cross-branch watchdog awareness',
      mode: 'non-repo',
      rootPath: '/tmp/wd-cross-branch',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 4,
    })

    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: '/tmp/a0',
      scopedChannelId: channels.rootScoped.id,
    })
    store.setChannelOwner(channels.rootScoped.id, a0.id)

    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Branch 1',
      angle: 'B1',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Branch 2',
      angle: 'B2',
      profileName: 'claude',
      harness: 'claude',
      status: 'completed',
      workspacePath: '/tmp/a2',
      scopedChannelId: channels.rootScoped.id,
    })
    const chA1 = store.createScopedChannelForParent(run.id, a1.id)
    const chA2 = store.createScopedChannelForParent(run.id, a2.id)

    const a11 = store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: a1.id,
      depth: 2,
      hypothesis: 'Sub 1.1',
      angle: 'S1.1',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a1.1',
      scopedChannelId: chA1.id,
    })
    const a21 = store.createAgent({
      id: 'a2.1',
      runId: run.id,
      parentId: a2.id,
      depth: 2,
      hypothesis: 'Sub 2.1',
      angle: 'S2.1',
      profileName: 'codex',
      harness: 'codex',
      status: 'sleeping',
      workspacePath: '/tmp/a2.1',
      scopedChannelId: chA2.id,
    })

    // Mark a1.1 as having delivered findings earlier (so it relies on a0 being active)
    const finding = store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: a11.id,
      senderLabel: 'a1.1 (pi)',
      body: 'Verified benchmark findings',
    })
    store.advanceMessageReadWatermark(a0.id, channels.findings.id, finding.id)
    store.advanceMessageReadWatermark(a21.id, channels.findings.id, finding.id)

    // Cross-branch scoped mention on #cohort-a1 targeting both unsubscribed a2.1 and unsubscribed a0
    const crossMsg = store.postChannelMessage({
      runId: run.id,
      channelId: chA1.id,
      senderAgentId: a11.id,
      senderLabel: 'a1.1 (pi)',
      body: 'Need @a2.1 and @a0 to inspect cohort-a1 result',
      metadata: { mentions: ['a2.1', 'a0'], wakeTargets: ['a2.1', 'a0'] },
    })

    expect(countWakeEligibleUnreadMessages(store, a21.id)).toBe(1)
    expect(countWakeEligibleUnreadMessages(store, a0.id)).toBe(1)

    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: 0,
      nowMs: () => 5_000,
    })
    wd.registerAgent(a0.id)
    wd.registerAgent(a11.id)
    wd.registerAgent(a21.id)

    // 1. evaluateCleanExit must NOT stall a2.1 while it has a pending cross-branch mention
    expect(wd.evaluateCleanExit(a21.id)).toBeNull()

    // 2. evaluateCleanExit must NOT stall delivered child a1.1 while sleeping coordinator a0 has a pending cross-branch mention
    expect(wd.evaluateCleanExit(a11.id)).toBeNull()

    // 3. Once watermarks are consumed, both clean exits DO trigger stall detection
    store.advanceMessageReadWatermark(a21.id, chA1.id, crossMsg.id)
    store.advanceMessageReadWatermark(a0.id, chA1.id, crossMsg.id)
    expect(countWakeEligibleUnreadMessages(store, a21.id)).toBe(0)
    expect(countWakeEligibleUnreadMessages(store, a0.id)).toBe(0)

    const a21Stall = wd.evaluateCleanExit(a21.id)
    expect(a21Stall?.reason).toBe('clean_exit_unresolved')
    expect(a21Stall?.agent.id).toBe(a21.id)

    const a11Stall = wd.evaluateCleanExit(a11.id)
    expect(a11Stall?.reason).toBe('clean_exit_unresolved')
    expect(a11Stall?.agent.id).toBe(a11.id)
  })

  it('honors per-agent turn_budget (max_turns) overrides before depth defaults, enforces across resume, and prevents falsifier auto-expansion', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'wd-turn-budget-overrides',
      prompt: 'Enforce per-child turn_budget overrides',
      mode: 'non-repo',
      rootPath: '/tmp/wd-turn-budget',
      branchFactor: 2,
      maxDepth: 3,
      maxAgents: 10,
      maxConcurrent: 4,
    })

    const lead = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Root lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: '/tmp/a0',
      scopedChannelId: channels.rootScoped.id,
    })

    // Tight override: depth-1 default is 4, falsifier has turnBudget = 2
    const tightFalsifier = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: lead.id,
      depth: 1,
      specialization: 'falsifier',
      turnBudget: 2,
      hypothesis: 'Repro bug in 2 turns',
      angle: 'Falsifier',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })

    // Looser override: depth-1 default is 4, explorer has turnBudget = 6
    const looseExplorer = store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: lead.id,
      depth: 1,
      specialization: 'explorer',
      turnBudget: 6,
      hypothesis: 'Deep multi-step exploration',
      angle: 'Explorer',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/a2',
      scopedChannelId: channels.rootScoped.id,
    })

    // Null override: falls back to depth-1 default (4)
    const defaultChild = store.createAgent({
      id: 'a3',
      runId: run.id,
      parentId: lead.id,
      depth: 1,
      specialization: 'explorer',
      hypothesis: 'Default depth budget child',
      angle: 'Default',
      profileName: 'codex',
      harness: 'codex',
      status: 'running',
      workspacePath: '/tmp/a3',
      scopedChannelId: channels.rootScoped.id,
    })

    const wd = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: 0,
      config: { defaultTurnBudget: 8, turnBudgetByDepth: { 1: 4 } },
    })

    expect(wd.getTurnBudgetForAgent(tightFalsifier)).toBe(2)
    expect(wd.getTurnBudgetForAgent(looseExplorer)).toBe(6)
    expect(wd.getTurnBudgetForAgent(defaultChild)).toBe(4)

    // 1. Tight override triggers at turn 2 even if an intermediate finding was posted on turn 1
    expect(wd.recordTurnCompleted(tightFalsifier.id)).toBeNull()
    wd.recordFindingPosted(tightFalsifier.id, 'Intermediate partial check before turn 2')
    const tightStall = wd.recordTurnCompleted(tightFalsifier.id)
    expect(tightStall).not.toBeNull()
    expect(tightStall?.reason).toBe('turn_budget_exceeded')
    expect(tightStall?.action).toBe('wake_parent')
    expect(tightStall?.parentAgentId).toBe(lead.id)
    expect(tightStall?.detail).toContain('per-agent turn budget of 2')

    // 2. Looser override (6) does NOT stall at depth-1 default (4) or turn 5, stalls at turn 6
    for (let turn = 1; turn <= 5; turn += 1) {
      expect(wd.recordTurnCompleted(looseExplorer.id)).toBeNull()
    }
    const looseStall = wd.recordTurnCompleted(looseExplorer.id)
    expect(looseStall?.reason).toBe('turn_budget_exceeded')
    expect(looseStall?.detail).toContain('per-agent turn budget of 6')

    // 3. Default child (turnBudget === null) falls back to depth-1 budget (4)
    for (let turn = 1; turn <= 3; turn += 1) {
      expect(wd.recordTurnCompleted(defaultChild.id)).toBeNull()
    }
    expect(wd.recordTurnCompleted(defaultChild.id)?.reason).toBe('turn_budget_exceeded')

    // 4. Persisted turnCount is honored across resume on a fresh SwarmWatchdog instance,
    // and when parent a0 is terminal, a falsifier marks exhausted instead of auto-expanding!
    store.transitionAgentStatus(lead.id, 'failed')
    const resumedFalsifier = store.createAgent({
      id: 'a4',
      runId: run.id,
      parentId: lead.id,
      depth: 1,
      specialization: 'falsifier',
      turnBudget: 3,
      hypothesis: 'Resumed falsifier with 2 prior persisted turns',
      angle: 'Falsifier resume check',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: '/tmp/a4',
      scopedChannelId: channels.rootScoped.id,
    })
    store.recordAgentUsage(resumedFalsifier.id, { turns: 3 })

    const wdAfterResume = new SwarmWatchdog({
      store,
      runId: run.id,
      startedAtMs: 0,
      config: { defaultTurnBudget: 8, turnBudgetByDepth: { 1: 8 } },
    })
    const resumeStall = wdAfterResume.recordTurnCompleted(resumedFalsifier.id)
    expect(resumeStall).not.toBeNull()
    expect(resumeStall?.reason).toBe('turn_budget_exceeded')
    expect(resumeStall?.action).toBe('mark_exhausted')
  })
})
