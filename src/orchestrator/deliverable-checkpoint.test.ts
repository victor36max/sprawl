import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  describePromotionTarget,
  publishDeliverableCheckpoint,
} from '@/orchestrator/deliverable-checkpoint'
import { MessageRouter } from '@/orchestrator/router'
import type { LeadWaitingHumanReason, OrchestratorEvent } from '@/orchestrator/types'
import { SwarmWatchdog } from '@/orchestrator/watchdog'
import { LEAD_COORDINATOR_AGENT_ID, SprawlStore } from '@/store/index'
import { createWorkspaceManager, detectWorkspace } from '@/workspace/index'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('deliverable-checkpoint', () => {
  it('describes repo branch, repo patch, result-only, shared, and non-repo export promotion targets', () => {
    const diffStats = {
      baseCommit: 'abc',
      headCommit: 'def',
      hasChanges: true,
      filesChanged: 1,
      insertions: 2,
      deletions: 0,
      changedFiles: ['a.ts'],
    }
    expect(describePromotionTarget(null)).toBeUndefined()
    expect(
      describePromotionTarget({
        mode: 'repo',
        strategy: 'branch',
        baseCommit: 'abc',
        winningCommit: 'def',
        branchName: 'sprawl/run-1',
        patchApplied: false,
        patchPath: '/tmp/winner.patch',
        reportPath: '/tmp/SPRAWL_REPORT.md',
        exportedReportPath: null,
        diffStats,
      }),
    ).toBe('branch sprawl/run-1')
    expect(
      describePromotionTarget({
        mode: 'repo',
        strategy: 'patch',
        baseCommit: 'abc',
        winningCommit: 'def',
        branchName: null,
        patchApplied: false,
        patchPath: '/tmp/winner.patch',
        reportPath: '/tmp/SPRAWL_REPORT.md',
        exportedReportPath: null,
        diffStats,
      }),
    ).toBe('patch /tmp/winner.patch')
    expect(
      describePromotionTarget({
        mode: 'repo',
        strategy: 'result-only',
        baseCommit: 'abc',
        winningCommit: 'def',
        branchName: null,
        patchApplied: false,
        patchPath: '/tmp/winner.patch',
        reportPath: '/tmp/SPRAWL_REPORT.md',
        exportedReportPath: null,
        diffStats,
      }),
    ).toBe('result /tmp/winner.patch')
    expect(
      describePromotionTarget({
        mode: 'shared',
        outputDir: '/tmp/project',
        reportPath: '/tmp/SPRAWL_REPORT.md',
        resultReportPath: '/tmp/result/SPRAWL_REPORT.md',
        exportedArtifacts: [],
      }),
    ).toBe('in-place (/tmp/project)')
    expect(
      describePromotionTarget({
        mode: 'non-repo',
        outputDir: '/tmp/export',
        reportPath: '/tmp/export/SPRAWL_REPORT.md',
        resultReportPath: '/tmp/result/SPRAWL_REPORT.md',
        exportedArtifacts: [],
      }),
    ).toBe('export /tmp/export')
  })

  it('publishes a deliverable checkpoint, dismisses any open user question, and transitions a0 to deliverable_ready', async () => {
    const projectDir = makeTempDir('sprawl-deliverable-cp-')
    const store = SprawlStore.open(join(projectDir, 'state.db'))
    try {
      const detection = await detectWorkspace(projectDir)
      const workspaceManager = createWorkspaceManager({
        runId: 'run-cp-1',
        detection,
      })
      await workspaceManager.init()

      const { run } = store.createRun({
        id: 'run-cp-1',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
        prompt: 'Produce output artifact',
        rootPath: projectDir,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })
      const leadWs = await workspaceManager.createRootWorkspace(LEAD_COORDINATOR_AGENT_ID)
      writeFileSync(join(leadWs.path, 'result.txt'), 'verified solution\n', 'utf8')

      const rootChannel = store.getChannelByName(run.id, '#root')
      const lead = store.createAgent({
        id: LEAD_COORDINATOR_AGENT_ID,
        runId: run.id,
        parentId: null,
        depth: 0,
        role: 'worker',
        harness: 'pi',
        profileName: 'pi',
        hypothesis: 'Solve directly',
        angle: 'lead',
        scopedChannelId: rootChannel?.id ?? null,
        workspacePath: leadWs.path,
      })
      store.transitionAgentStatus(lead.id, 'running')
      const { question: pendingQuestion } = store.createUserQuestion({
        runId: run.id,
        agentId: lead.id,
        question: 'Prefer JSON or text?',
      })
      const proposal = store.createProposal({
        runId: run.id,
        agentId: lead.id,
        summary: 'Delivered result.txt',
        artifacts: ['result.txt'],
      })

      const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
      const watchdog = new SwarmWatchdog({
        store,
        runId: run.id,
        startedAtMs: 0,
        continuousMode: true,
      })
      const events: OrchestratorEvent[] = []
      const waitingReasons: LeadWaitingHumanReason[] = []

      const res = await publishDeliverableCheckpoint({
        runId: run.id,
        store,
        workspaceManager,
        router,
        watchdog,
        run,
        proposal,
        agent: lead,
        checkpointNumber: 1,
        promotionStrategy: 'branch',
        outputDir: join(projectDir, 'out'),
        overwritePromotion: false,
        startedAtMs: 0,
        nowMs: () => 5_000,
        emit: (event) => events.push(event),
        scheduleWake: () => {},
        setLeadWaitingHuman: (reason) => waitingReasons.push(reason),
      })

      expect(res.ok).toBe(true)
      expect(store.getRun(run.id)?.winnerProposalId).toBe(proposal.id)
      expect(store.getUserQuestion(pendingQuestion.id)?.status).toBe('dismissed')
      expect(waitingReasons).toEqual(['deliverable_ready'])
      expect(events.some((e) => e.type === 'deliverable_ready')).toBe(true)
      expect(events.some((e) => e.type === 'user_question_resolved')).toBe(true)
    } finally {
      store.close()
    }
  })

  it('preserves previous winner and notifies a0 when deliverable promotion fails', async () => {
    const projectDir = makeTempDir('sprawl-deliverable-fail-')
    const store = SprawlStore.open(join(projectDir, 'state.db'))
    try {
      const detection = await detectWorkspace(projectDir)
      const workspaceManager = createWorkspaceManager({
        runId: 'run-cp-fail',
        detection,
      })
      await workspaceManager.init()

      const { run } = store.createRun({
        id: 'run-cp-fail',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
        prompt: 'Produce output artifact',
        rootPath: projectDir,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })
      const leadWs = await workspaceManager.createRootWorkspace(LEAD_COORDINATOR_AGENT_ID)
      const rootChannel = store.getChannelByName(run.id, '#root')
      const lead = store.createAgent({
        id: LEAD_COORDINATOR_AGENT_ID,
        runId: run.id,
        parentId: null,
        depth: 0,
        role: 'worker',
        harness: 'pi',
        profileName: 'pi',
        hypothesis: 'Solve directly',
        angle: 'lead',
        scopedChannelId: rootChannel?.id ?? null,
        workspacePath: leadWs.path,
      })
      store.transitionAgentStatus(lead.id, 'running')
      store.transitionAgentStatus(lead.id, 'sleeping')
      const proposal = store.createProposal({
        runId: run.id,
        agentId: lead.id,
        summary: 'Missing artifact',
        artifacts: ['does-not-exist.txt'],
      })

      const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
      const watchdog = new SwarmWatchdog({
        store,
        runId: run.id,
        startedAtMs: 0,
        continuousMode: true,
      })
      const events: OrchestratorEvent[] = []
      const wakes: string[] = []

      const res = await publishDeliverableCheckpoint({
        runId: run.id,
        store,
        workspaceManager,
        router,
        watchdog,
        run,
        proposal,
        agent: lead,
        checkpointNumber: 1,
        promotionStrategy: 'branch',
        outputDir: join(projectDir, 'out'),
        overwritePromotion: false,
        startedAtMs: 0,
        nowMs: () => 5_000,
        emit: (event) => events.push(event),
        scheduleWake: (agentId) => wakes.push(agentId),
        setLeadWaitingHuman: () => {},
      })

      expect(res.ok).toBe(false)
      expect(store.getRun(run.id)?.winnerProposalId).toBeNull()
      expect(events.some((e) => e.type === 'deliverable_failed')).toBe(true)
      expect(wakes).toEqual([LEAD_COORDINATOR_AGENT_ID])
    } finally {
      store.close()
    }
  })

  it('promotes a verified child sandbox directly via sourceAgentId in continuous deliverable checkpoint', async () => {
    const projectDir = makeTempDir('sprawl-checkpoint-src-')
    const detection = await detectWorkspace(projectDir)
    const workspaceManager = createWorkspaceManager({ runId: 'run-cp-src', detection })
    await workspaceManager.init()
    const leadWs = await workspaceManager.createRootWorkspace(LEAD_COORDINATOR_AGENT_ID)
    const childWs = await workspaceManager.createChildWorkspace(LEAD_COORDINATOR_AGENT_ID, 'a2')
    writeFileSync(join(childWs.path, 'deliverable.md'), '# Child Deliverable\nVerified.\n', 'utf8')

    const store = SprawlStore.open(join(workspaceManager.directories.runDir, 'state.db'))
    try {
      const { run } = store.createRun({
        id: 'run-cp-src',
        prompt: 'Deliver verified child artifact',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
        rootPath: projectDir,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })
      const rootChannel = store.getChannelByName(run.id, '#root')
      const lead = store.createAgent({
        id: LEAD_COORDINATOR_AGENT_ID,
        runId: run.id,
        depth: 0,
        role: 'worker',
        harness: 'pi',
        profileName: 'pi',
        hypothesis: 'Lead',
        angle: 'lead',
        scopedChannelId: rootChannel?.id ?? null,
        workspacePath: leadWs.path,
      })
      store.createAgent({
        id: 'a2',
        runId: run.id,
        parentId: lead.id,
        depth: 1,
        role: 'worker',
        harness: 'codex',
        profileName: 'codex',
        hypothesis: 'Child solution',
        angle: 'Direct',
        status: 'completed',
        scopedChannelId: rootChannel?.id ?? null,
        workspacePath: childWs.path,
      })
      store.transitionAgentStatus(lead.id, 'running')
      const proposal = store.createProposal({
        runId: run.id,
        agentId: lead.id,
        sourceAgentId: 'a2',
        summary: 'Promoted a2 deliverable directly',
        artifacts: ['deliverable.md'],
      })

      const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
      const watchdog = new SwarmWatchdog({
        store,
        runId: run.id,
        startedAtMs: 0,
        continuousMode: true,
      })
      const events: OrchestratorEvent[] = []
      const outputDir = join(projectDir, 'out-src')

      const res = await publishDeliverableCheckpoint({
        runId: run.id,
        store,
        workspaceManager,
        router,
        watchdog,
        run,
        proposal,
        agent: lead,
        checkpointNumber: 1,
        promotionStrategy: 'branch',
        outputDir,
        overwritePromotion: false,
        startedAtMs: 0,
        nowMs: () => 5_000,
        emit: (event) => events.push(event),
        scheduleWake: () => {},
        setLeadWaitingHuman: () => {},
      })

      expect(res.ok).toBe(true)
      const deliverableEvents = store.listEvents(run.id, { kind: 'deliverable_ready' })
      expect(deliverableEvents[0]?.payload).toMatchObject({
        proposalId: proposal.id,
        agentId: lead.id,
        sourceAgentId: 'a2',
      })
      const chatMessages = store.listChannelMessages(run.id, rootChannel!.id)
      const cardMsg = chatMessages.find((m) => m.metadata?.['kind'] === 'deliverable_ready')
      expect(cardMsg?.body).toContain('Promoted from: a2')
      expect(cardMsg?.metadata).toMatchObject({ sourceAgentId: 'a2' })
    } finally {
      store.close()
    }
  })
})
