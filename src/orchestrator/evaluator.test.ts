import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { extractFalsificationVerdict, ProposalEvaluator } from '@/orchestrator/evaluator'
import { MessageRouter } from '@/orchestrator/router'
import type { OrchestratorEvent } from '@/orchestrator/types'
import { SwarmWatchdog } from '@/orchestrator/watchdog'
import { SprawlStore } from '@/store/index'
import { detectWorkspace } from '@/workspace/detect'
import { createWorkspaceManager } from '@/workspace/manager'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []
const activeEvaluators: ProposalEvaluator[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function trackEvaluator(evaluator: ProposalEvaluator): ProposalEvaluator {
  activeEvaluators.push(evaluator)
  return evaluator
}

afterEach(async () => {
  while (activeEvaluators.length > 0) {
    const evaluator = activeEvaluators.pop()
    if (evaluator !== undefined) {
      await evaluator.waitForAll()
    }
  }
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

describe('ProposalEvaluator', () => {
  it('routes depth >= 1 child proposals to #findings, defers premature a0 synthesis, honors explicit override, and accepts directly when ready', async () => {
    const root = makeTempDir('sprawl-eval-lead-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'eval-lead-1', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'eval-lead-1',
      prompt: 'Synthesize cross-domain analysis',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
    })

    const wsA0 = await wm.createRootWorkspace('a0')
    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Frame and synthesize',
      angle: 'Lead coordinator',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const wsA1 = await wm.createChildWorkspace('a0', 'a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Track 1 empirical evidence',
      angle: 'Empirical',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: wsA1.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const wsA2 = await wm.createChildWorkspace('a0', 'a2')
    store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Track 2 adversarial risks',
      angle: 'Risks',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: wsA2.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const scheduledWakes: Array<{ agentId: string; reason: string }> = []
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => scheduledWakes.push({ agentId: req.agentId, reason: req.reason }),
    })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const events: OrchestratorEvent[] = []
    const winners: Array<{ proposalId: string; outcome: string; stopReason: string }> = []
    let quiescenceChecks = 0

    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        router,
        watchdog: wd,
        callbacks: {
          emit: (ev) => events.push(ev),
          isRunActive: () => true,
          onScheduleWake: (agentId, reason) => scheduledWakes.push({ agentId, reason }),
          onRequestQuiescenceCheck: () => {
            quiescenceChecks += 1
          },
          onImmediateWinner: async (params) => {
            winners.push({
              proposalId: params.proposalId,
              outcome: params.outcome,
              stopReason: params.stopReason,
            })
          },
        },
      }),
    )

    // 1. Child a1 calls propose_solution while a0 is active -> routed to #findings + wakes a0, NO immediate win
    const childProp = store.createProposal({
      id: 'prop-child-a1',
      runId: run.id,
      agentId: a1.id,
      summary: 'Empirical metrics for slice 1.',
      artifacts: ['slice1.md'],
    })
    evaluator.triggerEvaluation(childProp)
    // Duplicate trigger is a no-op (idempotent per proposal ID)
    evaluator.triggerEvaluation(childProp)
    await evaluator.waitForAll()

    expect(evaluator.hasEvaluated(childProp.id)).toBe(true)
    expect(evaluator.inFlightCount).toBe(0)
    expect(winners).toEqual([])
    expect(quiescenceChecks).toBe(1)

    const findingsAfterA1 = store.listChannelMessages(run.id, channels.findings.id)
    expect(findingsAfterA1).toHaveLength(1)
    expect(findingsAfterA1[0]?.body).toContain('Branch Deliverable · a1')
    expect(findingsAfterA1[0]?.body).toContain('Empirical metrics for slice 1.')
    expect(findingsAfterA1[0]?.body).toContain('**Artifacts:** slice1.md')
    expect(
      store
        .listEvents(run.id, { kind: 'child_proposal_routed_to_lead' })
        .some((ev) => ev.payload['proposalId'] === childProp.id),
    ).toBe(true)
    expect(
      scheduledWakes.some((w) => w.agentId === 'a0' && w.reason === 'child_proposal_deliverable'),
    ).toBe(true)

    const a0WakeDigest = router.drainWakeDigest('a0')
    expect(a0WakeDigest.action).toBe('send_turn')
    if (a0WakeDigest.action === 'send_turn') {
      expect(a0WakeDigest.message).toContain('Still-active unreported child track(s): `a2`')
    }

    // 2. a0 submits premature synthesis while a2 is still running & unreported without noting a2 -> deferred
    const earlyLeadProp = store.createProposal({
      id: 'prop-lead-early',
      runId: run.id,
      agentId: a0.id,
      summary: 'Complete answer based only on slice 1.',
    })
    evaluator.triggerEvaluation(earlyLeadProp)
    await evaluator.waitForAll()

    expect(winners).toEqual([])
    expect(
      store
        .listEvents(run.id, { kind: 'lead_synthesis_deferred' })
        .some((ev) => ev.payload['proposalId'] === earlyLeadProp.id),
    ).toBe(true)
    const deferredDigest = router.drainWakeDigest('a0')
    expect(deferredDigest.action).toBe('send_turn')
    if (deferredDigest.action === 'send_turn') {
      expect(deferredDigest.message).toContain('deferred')
      expect(deferredDigest.message).toContain('`a2` (running)')
    }

    // 2b. Unrelated domain prose mentioning "in-progress" must NOT bypass synthesis deferral
    const unrelatedInProgressProp = store.createProposal({
      id: 'prop-lead-unrelated-in-progress',
      runId: run.id,
      agentId: a0.id,
      summary:
        'Graceful shutdown drains in-progress HTTP requests before closing listeners and waits for active connections.',
    })
    evaluator.triggerEvaluation(unrelatedInProgressProp)
    await evaluator.waitForAll()

    expect(winners).toEqual([])
    expect(
      store
        .listEvents(run.id, { kind: 'lead_synthesis_deferred' })
        .some((ev) => ev.payload['proposalId'] === unrelatedInProgressProp.id),
    ).toBe(true)
    const deferredUnrelatedDigest = router.drainWakeDigest('a0')
    expect(deferredUnrelatedDigest.action).toBe('send_turn')
    if (deferredUnrelatedDigest.action === 'send_turn') {
      expect(deferredUnrelatedDigest.message).toContain('deferred')
    }

    // 3. a0 explicitly notes still-running track a2 -> accepted directly!
    const notedLeadProp = store.createProposal({
      id: 'prop-lead-noted',
      runId: run.id,
      agentId: a0.id,
      summary:
        'Complete synthesis. Note: track a2 is still running and not required for this answer.',
      artifacts: ['final-report.md'],
    })
    evaluator.triggerEvaluation(notedLeadProp)
    await evaluator.waitForAll()

    expect(winners).toHaveLength(1)
    expect(winners[0]?.proposalId).toBe(notedLeadProp.id)
    expect(winners[0]?.outcome).toBe('accepted')
    expect(store.getProposal(notedLeadProp.id)?.humanDecision).toBe('accepted')
    expect(store.getRun(run.id)?.winnerProposalId).toBe(notedLeadProp.id)
    expect(
      events.some(
        (ev) =>
          ev.type === 'proposal_evaluated' &&
          ev.proposal.id === notedLeadProp.id &&
          ev.verdict === 'accepted',
      ),
    ).toBe(true)

    // Proposal notice posted once to #root with nonWake: true
    const notices = store
      .listChannelMessages(run.id, channels.rootScoped.id)
      .filter(
        (msg) =>
          msg.metadata?.['kind'] === 'proposal_submitted' &&
          msg.metadata?.['proposalId'] === notedLeadProp.id,
      )
    expect(notices).toHaveLength(1)
    expect(notices[0]?.metadata?.['nonWake']).toBe(true)
    expect(notices[0]?.body).toContain('Finalized solution proposal')
    expect(notices[0]?.body).toContain('Artifacts: final-report.md')

    // Calling acceptProposalDirectly again for the same proposal does NOT duplicate the channel notice
    await evaluator.acceptProposalDirectly(
      store.getRun(run.id)!,
      store.getProposal(notedLeadProp.id)!,
      store.getAgent(a0.id),
      'Explicit resume stop reason',
    )
    const noticesAfterRepeat = store
      .listChannelMessages(run.id, channels.rootScoped.id)
      .filter(
        (msg) =>
          msg.metadata?.['kind'] === 'proposal_submitted' &&
          msg.metadata?.['proposalId'] === notedLeadProp.id,
      )
    expect(noticesAfterRepeat).toHaveLength(1)
    expect(winners[1]?.stopReason).toBe('Explicit resume stop reason')
  })

  it('defers a0 synthesis when a sleeping depth-1 child has an active depth-2 descendant, and accepts once children report or settle or via general explicit phrase', async () => {
    const root = makeTempDir('sprawl-eval-depth2-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'eval-depth2', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'eval-depth2',
      prompt: 'Deep tree synthesis readiness check',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 3,
      maxAgents: 8,
      maxConcurrent: 3,
    })

    const wsA0 = await wm.createRootWorkspace('a0')
    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Root lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const wsA1 = await wm.createChildWorkspace('a0', 'a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Depth-1 coordinator sleeping on depth-2 child',
      angle: 'Angle 1',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: wsA1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const wsA11 = await wm.createChildWorkspace('a1', 'a1.1')
    store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: a1.id,
      depth: 2,
      hypothesis: 'Depth-2 worker still running',
      angle: 'Deep angle',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: wsA11.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const winners: string[] = []

    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        router,
        watchdog: wd,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async (params) => {
            winners.push(params.proposalId)
          },
        },
      }),
    )

    // Sleeping a1 has queued descendant a1.1 and neither reported -> a0 synthesis must defer
    const earlyProp = store.createProposal({
      id: 'prop-depth2-early',
      runId: run.id,
      agentId: a0.id,
      summary: 'Final answer ready.',
    })
    evaluator.triggerEvaluation(earlyProp)
    await evaluator.waitForAll()
    expect(winners).toEqual([])
    expect(router.hasPendingDirectPrompts(a0.id)).toBe(true)
    router.drainWakeDigest(a0.id)

    // General explicit running-tracks phrase overrides deferral without naming a1 explicitly
    const phraseOverrideProp = store.createProposal({
      id: 'prop-depth2-phrase',
      runId: run.id,
      agentId: a0.id,
      summary: 'Early synthesis without waiting for remaining child tracks.',
    })
    evaluator.triggerEvaluation(phraseOverrideProp)
    await evaluator.waitForAll()
    expect(winners).toEqual([phraseOverrideProp.id])

    // Once depth-2 descendant posts to #findings, a1's branch is considered reported -> normal a0 proposal accepts
    store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: 'a1.1',
      senderLabel: 'a1.1 (agy)',
      body: 'Depth-2 verified finding',
    })
    const reportedProp = store.createProposal({
      id: 'prop-depth2-reported',
      runId: run.id,
      agentId: a0.id,
      summary: 'Complete synthesis integrating depth-2 findings.',
    })
    evaluator.triggerEvaluation(reportedProp)
    await evaluator.waitForAll()
    expect(winners).toEqual([phraseOverrideProp.id, reportedProp.id])
  })

  it('accepts child proposals directly when a0 is terminal, handles missing #findings channel gracefully, and respects inactive runs', async () => {
    const root = makeTempDir('sprawl-eval-edge-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'eval-edge', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'eval-edge',
      prompt: 'Edge cases for direct acceptance',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
    })

    const wsA0 = await wm.createRootWorkspace('a0')
    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsA0.path,
      scopedChannelId: null,
    })
    const wsA1 = await wm.createChildWorkspace('a0', 'a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Child 1',
      angle: 'Angle 1',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: wsA1.path,
      scopedChannelId: null,
    })

    let runActive = false
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const winners: string[] = []
    const woken: string[] = []

    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        router,
        watchdog: wd,
        callbacks: {
          emit: () => {},
          isRunActive: () => runActive,
          onScheduleWake: (agentId) => woken.push(agentId),
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async (params) => {
            winners.push(params.proposalId)
          },
        },
      }),
    )

    // Inactive run ignores both triggerEvaluation and acceptProposalDirectly
    const inactiveProp = store.createProposal({
      id: 'prop-inactive',
      runId: run.id,
      agentId: a0.id,
      summary: 'Ignored while inactive',
    })
    evaluator.triggerEvaluation(inactiveProp)
    await evaluator.acceptProposalDirectly(run, inactiveProp, a0)
    expect(evaluator.hasEvaluated(inactiveProp.id)).toBe(false)
    expect(winners).toEqual([])

    // Activate run and remove #findings channel to test fallback routing path
    runActive = true
    store.db.prepare('DELETE FROM channels WHERE id = ?').run(channels.findings.id)

    const childPropNoFindings = store.createProposal({
      id: 'prop-child-no-findings',
      runId: run.id,
      agentId: a1.id,
      summary: 'Child deliverable without #findings channel',
    })
    evaluator.triggerEvaluation(childPropNoFindings)
    await evaluator.waitForAll()
    expect(winners).toEqual([])
    expect(woken).toContain('a0')
    expect(
      store
        .listEvents(run.id, { kind: 'child_proposal_routed_to_lead' })
        .some((ev) => ev.payload['proposalId'] === childPropNoFindings.id),
    ).toBe(true)

    // When a0 becomes terminal (failed), child proposal is accepted directly (and falls back to #root/#global for notice)
    store.transitionAgentStatus(a0.id, 'failed')
    const childAfterLeadDead = store.createProposal({
      id: 'prop-child-after-dead',
      runId: run.id,
      agentId: a1.id,
      summary: 'Fallback solution from a1 after a0 failed',
    })
    evaluator.triggerEvaluation(childAfterLeadDead)
    await evaluator.waitForAll()

    expect(winners).toEqual([childAfterLeadDead.id])
    expect(store.getProposal(childAfterLeadDead.id)?.humanDecision).toBe('accepted')
    expect(store.getRun(run.id)?.winnerProposalId).toBe(childAfterLeadDead.id)
  })

  it('extracts normalized falsification verdicts and routes falsifier deliverables to a0 as clearly labeled [Falsification Verdict: FALSIFIED | SURVIVED] findings', async () => {
    expect(extractFalsificationVerdict('[Falsification Verdict: FALSIFIED] Repro failed')).toBe(
      'FALSIFIED',
    )
    expect(extractFalsificationVerdict('[Falsification Verdict: SURVIVED] All checks passed')).toBe(
      'SURVIVED',
    )
    expect(extractFalsificationVerdict('**Verdict:** FALSIFIED\nSee repro.test.ts:14')).toBe(
      'FALSIFIED',
    )
    expect(extractFalsificationVerdict('Verdict: survived after 500 fuzz runs')).toBe('SURVIVED')
    expect(extractFalsificationVerdict('FALSIFIED: null pointer at src/foo.ts:42')).toBe(
      'FALSIFIED',
    )
    expect(
      extractFalsificationVerdict('Found a counterexample via failing repro on empty payload.'),
    ).toBe('FALSIFIED')
    expect(
      extractFalsificationVerdict('Ran bun test and boundary script; all 12 edge cases passed.'),
    ).toBe('SURVIVED')
    expect(extractFalsificationVerdict('Could not be falsified; all 42 tests passed.')).toBe(
      'SURVIVED',
    )
    expect(
      extractFalsificationVerdict('Ran 50 checks; no counterexample / no failing test found.'),
    ).toBe('SURVIVED')
    expect(
      extractFalsificationVerdict('Skipped suite due to missing fixture; no failures observed.'),
    ).toBeUndefined()
    expect(extractFalsificationVerdict('Timed out before running checks.')).toBeUndefined()
    expect(
      extractFalsificationVerdict('Looks fine to me; prose review found nothing obvious.'),
    ).toBeUndefined()

    const root = makeTempDir('sprawl-eval-falsifier-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'eval-falsifier', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'eval-falsifier',
      prompt: 'Verify authentication middleware fix',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
    })

    const wsA0 = await wm.createRootWorkspace('a0')
    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const wsA1 = await wm.createChildWorkspace('a0', 'a1')
    const falsifierFail = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      specialization: 'falsifier',
      turnBudget: 2,
      hypothesis: 'Attempt to bypass token expiration check',
      angle: 'Adversarial repro test',
      profileName: 'claude',
      harness: 'claude',
      status: 'running',
      workspacePath: wsA1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const wsA2 = await wm.createChildWorkspace('a0', 'a2')
    const falsifierPass = store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      specialization: 'falsifier',
      turnBudget: 2,
      hypothesis: 'Probe timing-safe signature verification',
      angle: 'Boundary & constant-time check',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: wsA2.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const winners: string[] = []
    const wakes: string[] = []

    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        router,
        watchdog: wd,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: (agentId) => wakes.push(agentId),
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async (params) => {
            winners.push(params.proposalId)
          },
        },
      }),
    )

    const pFalsified = store.createProposal({
      id: 'prop-fals-1',
      runId: run.id,
      agentId: falsifierFail.id,
      summary: 'Verdict: FALSIFIED — repro.test.ts failed when exp=0 on src/auth.ts:88.',
      artifacts: ['repro.test.ts'],
    })
    evaluator.triggerEvaluation(pFalsified)
    await evaluator.waitForAll()

    expect(winners).toEqual([])
    expect(wakes).toContain('a0')

    const findings1 = store.listChannelMessages(run.id, channels.findings.id)
    expect(findings1).toHaveLength(1)
    expect(findings1[0]?.body).toContain('[Falsification Verdict: FALSIFIED]')
    expect(findings1[0]?.metadata).toMatchObject({
      kind: 'child_proposal_deliverable',
      specialization: 'falsifier',
      falsificationVerdict: 'FALSIFIED',
    })
    const wake1 = router.drainWakeDigest('a0')
    expect(wake1.action).toBe('send_turn')
    if (wake1.action === 'send_turn') {
      expect(wake1.message).toContain('[Falsification Verdict: FALSIFIED]')
      expect(wake1.message).toContain('Falsifier child branch `a1`')
    }

    const pSurvived = store.createProposal({
      id: 'prop-fals-2',
      runId: run.id,
      agentId: falsifierPass.id,
      summary: '[Falsification Verdict: SURVIVED] Executed 200 boundary probes; 0 failures.',
    })
    evaluator.triggerEvaluation(pSurvived)
    await evaluator.waitForAll()

    const findings2 = store.listChannelMessages(run.id, channels.findings.id)
    expect(findings2).toHaveLength(2)
    expect(findings2[1]?.body).toContain('[Falsification Verdict: SURVIVED]')
    expect(findings2[1]?.metadata).toMatchObject({
      specialization: 'falsifier',
      falsificationVerdict: 'SURVIVED',
    })
    const routedEvents = store.listEvents(run.id, { kind: 'child_proposal_routed_to_lead' })
    expect(routedEvents.map((e) => e.payload['falsificationVerdict'])).toEqual([
      'FALSIFIED',
      'SURVIVED',
    ])
    router.drainWakeDigest('a0')

    // Inconclusive/ungrounded falsifier proposals must NOT fabricate SURVIVED
    const pInconclusive = store.createProposal({
      id: 'prop-fals-3',
      runId: run.id,
      agentId: falsifierPass.id,
      summary: 'Timed out before running checks.',
    })
    evaluator.triggerEvaluation(pInconclusive)
    await evaluator.waitForAll()

    const findings3 = store.listChannelMessages(run.id, channels.findings.id)
    expect(findings3).toHaveLength(3)
    expect(findings3[2]?.body).toContain('Unverified / Inconclusive')
    expect(findings3[2]?.body).not.toContain('[Falsification Verdict: SURVIVED]')
    expect(findings3[2]?.metadata).toMatchObject({
      specialization: 'falsifier',
    })
    expect(findings3[2]?.metadata?.['falsificationVerdict']).toBeUndefined()
    const wake3 = router.drainWakeDigest('a0')
    expect(wake3.action).toBe('send_turn')
    if (wake3.action === 'send_turn') {
      expect(wake3.message).toContain('without a grounded `[Falsification Verdict:')
      expect(wake3.message).not.toContain('[Falsification Verdict: SURVIVED]')
    }
  })

  it('treats proposal.sourceAgentId as reported during Lead synthesis readiness checks so promoting a running child is not deferred for that branch', async () => {
    const root = makeTempDir('sprawl-eval-promoted-src-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'eval-promoted-src', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'eval-promoted-src',
      prompt: 'Promote verified child directly without deferral',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
    })

    const wsA0 = await wm.createRootWorkspace('a0')
    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const wsA1 = await wm.createChildWorkspace('a0', 'a1')
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Sibling track still running',
      angle: 'Alt',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: wsA1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const wsA2 = await wm.createChildWorkspace('a0', 'a2')
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Verified fix branch',
      angle: 'Direct',
      profileName: 'codex',
      harness: 'codex',
      status: 'running',
      workspacePath: wsA2.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const winners: string[] = []

    const evaluator = trackEvaluator(
      new ProposalEvaluator({
        runId: run.id,
        store,
        router,
        watchdog: wd,
        callbacks: {
          emit: () => {},
          isRunActive: () => true,
          onScheduleWake: () => {},
          onRequestQuiescenceCheck: () => {},
          onImmediateWinner: async (params) => {
            winners.push(params.proposalId)
          },
        },
      }),
    )

    // 1. Both a1 and a2 are running & unreported. Promoting a2 treats a2 as reported,
    // so deferral only cites remaining unreported sibling a1 (not a2).
    const propWhileA1Running = store.createProposal({
      id: 'prop-src-a2-defer-a1',
      runId: run.id,
      agentId: a0.id,
      sourceAgentId: a2.id,
      summary: 'Verified direct patch ready for delivery.',
    })
    evaluator.triggerEvaluation(propWhileA1Running)
    await evaluator.waitForAll()

    expect(winners).toEqual([])
    const deferredEvents = store.listEvents(run.id, { kind: 'lead_synthesis_deferred' })
    expect(deferredEvents).toHaveLength(1)
    expect(deferredEvents[0]?.payload['activeChildIds']).toEqual([a1.id])
    router.drainWakeDigest(a0.id)

    // 2. Once a1 completes, a2 is still running & never posted to #findings, yet
    // promoting a2 via sourceAgentId bypasses deferral for a2 and accepts immediately.
    store.transitionAgentStatus(a1.id, 'completed')
    const propDirectA2 = store.createProposal({
      id: 'prop-src-a2-accept',
      runId: run.id,
      agentId: a0.id,
      sourceAgentId: a2.id,
      summary: 'Verified direct patch ready for delivery.',
    })
    evaluator.triggerEvaluation(propDirectA2)
    await evaluator.waitForAll()

    expect(winners).toEqual([propDirectA2.id])
    expect(store.getRun(run.id)?.winnerProposalId).toBe(propDirectA2.id)
    expect(store.getProposal(propDirectA2.id)?.humanDecision).toBe('accepted')
  })
})
