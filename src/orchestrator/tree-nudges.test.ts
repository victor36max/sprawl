import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateSpawnDiversity } from '@/mcp/diversity'
import { MessageRouter } from '@/orchestrator/router'
import {
  deliverLeadBranchNudge,
  formatChallengeBranchDirectivePrompt,
  formatFavorBranchDirectivePrompt,
  pruneBranchWithHumanReason,
} from '@/orchestrator/tree-nudges'
import type { OrchestratorEvent } from '@/orchestrator/types'
import { SwarmWatchdog } from '@/orchestrator/watchdog'
import {
  HUMAN_TREE_NUDGE_EVENT_KIND,
  HUMAN_WHITEBOARD_NOTE_EVENT_KIND,
} from '@/orchestrator/whiteboard'
import {
  collectRunPriorDeadEnds,
  parseDeadEndMetadata,
  resolveRunDirectory,
  SprawlStore,
} from '@/store/index'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (openStores.length > 0) {
    const store = openStores.pop()
    if (store?.isOpen) {
      store.close()
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

function setupSwarm(runId: string, maxAgents = 8) {
  const root = makeTempDir(`sprawl-nudge-${runId}-`)
  const runDir = resolveRunDirectory(runId, { cwd: root, homeDir: root })
  let tick = Date.parse('2027-01-02T03:00:00.000Z')
  const store = SprawlStore.openForRunDir(runDir, {
    clock: () => {
      tick += 1_000
      return new Date(tick)
    },
  })
  openStores.push(store)

  const { run, channels } = store.createRun({
    id: runId,
    prompt: 'Design zero-downtime v2 API migration',
    mode: 'repo',
    workspaceMode: 'worktree',
    rootPath: root,
    branchFactor: 3,
    maxDepth: 2,
    maxAgents,
    maxConcurrent: 4,
  })

  const a0 = store.createAgent({
    id: 'a0',
    runId: run.id,
    depth: 0,
    hypothesis: 'Lead orchestrator',
    angle: 'Coordinate',
    profileName: 'pi-lead',
    harness: 'pi',
    status: 'sleeping',
    workspacePath: root,
    scopedChannelId: channels.rootScoped.id,
  })
  const a1 = store.createAgent({
    id: 'a1',
    runId: run.id,
    parentId: 'a0',
    depth: 1,
    hypothesis: 'Replace REST endpoints with custom binary socket protocol',
    angle: 'Custom framing over raw TCP',
    profileName: 'claude-fast',
    harness: 'claude',
    status: 'running',
    workspacePath: root,
    scopedChannelId: channels.rootScoped.id,
  })
  const a2 = store.createAgent({
    id: 'a2',
    runId: run.id,
    parentId: 'a0',
    depth: 1,
    hypothesis: 'Dual-write shadow router with versioned response envelopes',
    angle: 'Incremental canary rollout',
    profileName: 'codex-main',
    harness: 'codex',
    status: 'running',
    workspacePath: root,
    scopedChannelId: channels.rootScoped.id,
  })

  return { root, store, run, channels, a0, a1, a2 }
}

describe('orchestrator tree-nudges (prune-with-reason, challenge, favor)', () => {
  it('prunes with a human reason, logs #dead-ends authored by you, steers/wakes a0 + siblings, enforces cross-tree repeat guard, and records a single nudge event', async () => {
    const { store, run, channels, a0, a1 } = setupSwarm('prune-reason')
    const a1Child = store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: 'a1',
      depth: 2,
      hypothesis: 'Protobuf framing inside custom binary socket',
      angle: 'Zero-copy codec',
      profileName: 'opencode',
      harness: 'opencode',
      status: 'queued',
      workspacePath: '/tmp/a1.1',
      scopedChannelId: channels.rootScoped.id,
    })

    const woken: string[] = []
    const steered: Array<{ agentId: string; prompt: string }> = []
    const terminated: string[] = []
    const events: OrchestratorEvent[] = []
    let quiescence = 0
    let leadWaitingCleared = false

    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => woken.push(req.agentId),
    })
    router.markTurnStarted('a2')
    const watchdog = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })

    const pruned = await pruneBranchWithHumanReason({
      runId: run.id,
      store,
      router,
      watchdog,
      continuousMode: true,
      agentId: a1.id,
      reason: 'conflicts with v2 API',
      options: { humanReason: 'conflicts with v2 API', recordHumanNudge: true },
      emit: (e) => events.push(e),
      terminateAndCleanup: async (ids) => {
        terminated.push(...ids)
      },
      requestQuiescenceCheck: () => {
        quiescence += 1
      },
      steerAgent: async (agentId, prompt) => {
        steered.push({ agentId, prompt })
        return agentId === 'a2'
      },
      clearLeadWaitingHuman: () => {
        leadWaitingCleared = true
      },
      scheduleWake: (id) => woken.push(`wake:${id}`),
      scheduleLaunch: () => {},
    })

    expect(pruned.map((a) => a.id)).toEqual([a1.id, a1Child.id])
    expect(terminated).toEqual([a1.id, a1Child.id])
    expect(quiescence).toBe(1)
    expect(leadWaitingCleared).toBe(true)
    expect(store.getAgent('a1')?.status).toBe('pruned')
    expect(store.getAgent('a1.1')?.status).toBe('pruned')

    // #dead-ends has ONE human-authored entry (`you`, source='human')
    const deadEnds = store.listChannelMessages(run.id, channels.deadEnds.id)
    expect(deadEnds).toHaveLength(1)
    const deadEndMsg = deadEnds[0]!
    expect(deadEndMsg.senderAgentId).toBeNull()
    expect(deadEndMsg.senderLabel).toBe('you')
    expect(deadEndMsg.body).toBe('conflicts with v2 API')
    const parsed = parseDeadEndMetadata(deadEndMsg)
    expect(parsed.source).toBe('human')
    expect(parsed.rootCause).toBe('conflicts with v2 API')
    expect(parsed.prunedAgentIds).toEqual(['a1', 'a1.1'])

    // Sibling a2 was live-steered with HARD CONSTRAINT; Lead a0 was woken
    expect(steered.some((s) => s.agentId === 'a2' && s.prompt.includes('HARD CONSTRAINT'))).toBe(
      true,
    )
    expect(woken).toContain('wake:a0')
    expect(router.hasPendingDirectPrompts('a0')).toBe(true)

    // Cross-tree diversity guard blocks BOTH the human reason AND the pruned branch's hypothesis!
    const priorDeadEnds = collectRunPriorDeadEnds({
      deadEndMessages: deadEnds,
      prunedAgents: store.listAgents(run.id).filter((a) => a.status === 'pruned'),
    })
    const reasonRepeat = validateSpawnDiversity({
      run,
      parent: a0,
      activeAgentsInRun: 4,
      existingChildren: [],
      priorDeadEnds,
      children: [{ hypothesis: 'conflicts with v2 API', angle: 'Force incompatible schema' }],
    })
    expect(reasonRepeat.ok).toBe(false)

    const branchRepeat = validateSpawnDiversity({
      run,
      parent: a0,
      activeAgentsInRun: 4,
      existingChildren: [],
      priorDeadEnds,
      children: [
        {
          hypothesis: 'Replace REST endpoints with custom binary socket protocol',
          angle: 'Raw TCP binary framing',
        },
      ],
    })
    expect(branchRepeat.ok).toBe(false)

    // Only ONE human_tree_nudge event (no duplicate human_whiteboard_note event)
    expect(store.listEvents(run.id, { kind: HUMAN_WHITEBOARD_NOTE_EVENT_KIND })).toHaveLength(0)
    const nudges = store.listEvents(run.id, { kind: HUMAN_TREE_NUDGE_EVENT_KIND })
    expect(nudges).toHaveLength(1)
    expect(nudges[0]?.payload).toMatchObject({
      action: 'prune',
      agentId: 'a1',
      detail: 'conflicts with v2 API',
      loggedToDeadEnds: true,
      deadEndMessageId: deadEndMsg.id,
    })

    // Idempotent when called a second time on already-pruned branch
    const repeatPrune = await pruneBranchWithHumanReason({
      runId: run.id,
      store,
      router,
      watchdog,
      continuousMode: true,
      agentId: a1.id,
      reason: 'duplicate reason',
      options: { humanReason: 'duplicate reason', recordHumanNudge: true },
      emit: () => {},
      terminateAndCleanup: async () => {},
      requestQuiescenceCheck: () => {},
      steerAgent: async () => false,
      clearLeadWaitingHuman: () => {},
      scheduleWake: () => {},
      scheduleLaunch: () => {},
    })
    expect(repeatPrune).toEqual([])
    expect(store.listChannelMessages(run.id, channels.deadEnds.id)).toHaveLength(1)
    expect(store.listEvents(run.id, { kind: HUMAN_TREE_NUDGE_EVENT_KIND })).toHaveLength(1)
  })

  it('prunes with empty reason cleanly and emits concise human_tree_nudge with deadEndMessageId', async () => {
    const { store, run, channels, a1 } = setupSwarm('prune-empty')
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const watchdog = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })

    const pruned = await pruneBranchWithHumanReason({
      runId: run.id,
      store,
      router,
      watchdog,
      continuousMode: true,
      agentId: a1.id,
      reason: 'Pruned by user from TUI',
      options: { recordHumanNudge: true },
      emit: () => {},
      terminateAndCleanup: async () => {},
      requestQuiescenceCheck: () => {},
      steerAgent: async () => false,
      clearLeadWaitingHuman: () => {},
      scheduleWake: () => {},
      scheduleLaunch: () => {},
    })

    expect(pruned.map((a) => a.id)).toEqual(['a1'])
    const deadEnds = store.listChannelMessages(run.id, channels.deadEnds.id)
    expect(deadEnds).toHaveLength(1)
    expect(deadEnds[0]?.senderLabel).toBe('orchestrator')
    const nudges = store.listEvents(run.id, { kind: HUMAN_TREE_NUDGE_EVENT_KIND })
    expect(nudges).toHaveLength(1)
    expect(nudges[0]?.payload).toMatchObject({
      action: 'prune',
      agentId: 'a1',
      loggedToDeadEnds: false,
      deadEndMessageId: deadEnds[0]?.id,
    })
  })

  it('delivers structured Challenge (v) and Favor (f) directives to a0 (waking sleeping, steering busy, reactivating completed continuous a0) and enforces gating + budget caps', async () => {
    const { store, run, a2 } = setupSwarm('challenge-favor', 4)
    const woken: string[] = []
    const steeredPrompts: string[] = []
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => woken.push(req.agentId),
    })
    const watchdog = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })

    // 1. Challenge a2 while a0 is sleeping -> wakes a0 with falsifier directive
    const chalRes = await deliverLeadBranchNudge({
      runId: run.id,
      store,
      router,
      watchdog,
      continuousMode: true,
      action: 'challenge',
      agentId: a2.id,
      emit: () => {},
      steerAgent: async (_id, prompt) => {
        steeredPrompts.push(prompt)
        return true
      },
      clearLeadWaitingHuman: () => {},
      scheduleWake: (id) => woken.push(`wake:${id}`),
      scheduleLaunch: () => {},
    })
    expect(chalRes.action).toBe('challenge')
    expect(chalRes.agentId).toBe('a2')
    expect(chalRes.delivery).toBe('woke')
    expect(chalRes.remainingBudget).toBe(1)
    expect(woken).toContain('wake:a0')
    const wakeDecision = router.drainWakeDigest('a0')
    expect(wakeDecision.action).toBe('send_turn')
    if (wakeDecision.action === 'send_turn') {
      expect(wakeDecision.message).toContain('kind: "falsifier"')
      expect(wakeDecision.message).toContain('challenge_agent_id: "a2"')
    }

    // 2. Favor completed branch while a0 is busy -> live-steers a0
    store.transitionAgentStatus('a2', 'completed')
    store.transitionAgentStatus('a0', 'running')
    router.markTurnStarted('a0')
    const favRes = await deliverLeadBranchNudge({
      runId: run.id,
      store,
      router,
      watchdog,
      continuousMode: true,
      action: 'favor',
      agentId: 'a2',
      emit: () => {},
      steerAgent: async (_id, prompt) => {
        steeredPrompts.push(prompt)
        return true
      },
      clearLeadWaitingHuman: () => {},
      scheduleWake: () => {},
      scheduleLaunch: () => {},
    })
    expect(favRes.delivery).toBe('steered')
    expect(steeredPrompts[0]).toContain('FAVOR a2')
    expect(steeredPrompts[0]).toContain('record_elite')
    expect(steeredPrompts[0]).toContain('cherry_pick_branch')

    // 3. Budget exhaustion: a2 completed (freed its slot), so adding a3 makes 3/4 live (Challenge still succeeds!),
    //    then adding a4 fills all 4/4 live slots -> Challenge rejects with CAP_EXHAUSTED, Favor still succeeds!
    store.createAgent({
      id: 'a3',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      specialization: 'falsifier',
      hypothesis: 'Falsify a2',
      angle: 'Adversarial repro',
      profileName: 'claude-fast',
      harness: 'claude',
      status: 'running',
      workspacePath: '/tmp/a3',
      scopedChannelId: null,
    })

    const chalAfterComplete = await deliverLeadBranchNudge({
      runId: run.id,
      store,
      router,
      watchdog,
      continuousMode: true,
      action: 'challenge',
      agentId: 'a2',
      emit: () => {},
      steerAgent: async () => true,
      clearLeadWaitingHuman: () => {},
      scheduleWake: () => {},
      scheduleLaunch: () => {},
    })
    expect(chalAfterComplete.remainingBudget).toBe(1)

    store.createAgent({
      id: 'a4',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Fourth live branch',
      angle: 'Saturate live slots',
      profileName: 'pi-default',
      harness: 'pi',
      status: 'queued',
      workspacePath: '/tmp/a4',
      scopedChannelId: null,
    })

    await expect(
      deliverLeadBranchNudge({
        runId: run.id,
        store,
        router,
        watchdog,
        continuousMode: true,
        action: 'challenge',
        agentId: 'a2',
        emit: () => {},
        steerAgent: async () => true,
        clearLeadWaitingHuman: () => {},
        scheduleWake: () => {},
        scheduleLaunch: () => {},
      }),
    ).rejects.toMatchObject({ code: 'CAP_EXHAUSTED' })

    // Reactivate completed a0 in continuous mode for Favor even when live slots (a0 + a1 + a3 + a4 = 4/4) are full
    router.markTurnEnded('a0')
    store.transitionAgentStatus('a0', 'completed')
    const favAtCap = await deliverLeadBranchNudge({
      runId: run.id,
      store,
      router,
      watchdog,
      continuousMode: true,
      action: 'favor',
      agentId: 'a2',
      emit: () => {},
      steerAgent: async () => false,
      clearLeadWaitingHuman: () => {},
      scheduleWake: (id) => woken.push(`wake2:${id}`),
      scheduleLaunch: () => {},
    })
    expect(favAtCap.remainingBudget).toBe(0)
    expect(store.getAgent('a0')?.status).toBe('sleeping')
    expect(woken).toContain('wake2:a0')

    // Pruning queued a4 frees a live slot and immediately re-enables Challenge
    store.transitionAgentStatus('a4', 'pruned')
    const chalUnblocked = await deliverLeadBranchNudge({
      runId: run.id,
      store,
      router,
      watchdog,
      continuousMode: true,
      action: 'challenge',
      agentId: 'a2',
      emit: () => {},
      steerAgent: async () => false,
      clearLeadWaitingHuman: () => {},
      scheduleWake: () => {},
      scheduleLaunch: () => {},
    })
    expect(chalUnblocked.remainingBudget).toBe(1)

    // 4. Rejects a0, falsifier branch a3, and pruned branch a1
    store.transitionAgentStatus('a1', 'pruned')
    for (const [action, targetId] of [
      ['challenge', 'a0'],
      ['favor', 'a0'],
      ['challenge', 'a3'],
      ['favor', 'a3'],
      ['favor', 'a1'],
    ] as const) {
      await expect(
        deliverLeadBranchNudge({
          runId: run.id,
          store,
          router,
          watchdog,
          continuousMode: true,
          action,
          agentId: targetId,
          emit: () => {},
          steerAgent: async () => false,
          clearLeadWaitingHuman: () => {},
          scheduleWake: () => {},
          scheduleLaunch: () => {},
        }),
      ).rejects.toMatchObject({ code: 'INVALID_STATE' })
    }

    // Prompt formatters include target context and budget
    const chalText = formatChallengeBranchDirectivePrompt({
      target: a2,
      remainingBudget: 3,
      maxAgents: 8,
    })
    expect(chalText).toContain('CHALLENGE a2')
    expect(chalText).toContain('3 of 8')
    const favText = formatFavorBranchDirectivePrompt({
      target: a2,
      remainingBudget: 0,
      maxAgents: 8,
    })
    expect(favText).toContain('FAVOR a2')
    expect(favText).toContain('inspect_branch')
  })

  it('rejects Challenge and Favor with INVALID_STATE when !continuousMode and Lead a0 is completed without queueing or persisting a false beat', async () => {
    const { store, run, a2 } = setupSwarm('non-continuous-completed', 6)
    store.transitionAgentStatus('a0', 'completed')

    const woken: string[] = []
    let leadWaitingCleared = false
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => woken.push(req.agentId),
    })
    const watchdog = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })

    for (const action of ['challenge', 'favor'] as const) {
      await expect(
        deliverLeadBranchNudge({
          runId: run.id,
          store,
          router,
          watchdog,
          continuousMode: false,
          action,
          agentId: a2.id,
          emit: () => {},
          steerAgent: async () => true,
          clearLeadWaitingHuman: () => {
            leadWaitingCleared = true
          },
          scheduleWake: (id) => woken.push(`wake:${id}`),
          scheduleLaunch: (id) => woken.push(`launch:${id}`),
        }),
      ).rejects.toMatchObject({
        code: 'INVALID_STATE',
        message: 'Cannot steer Lead "a0" in terminal status "completed"',
      })
    }

    expect(store.getAgent('a0')?.status).toBe('completed')
    expect(router.hasPendingDirectPrompts('a0')).toBe(false)
    expect(woken).toEqual([])
    expect(leadWaitingCleared).toBe(false)
    expect(store.listEvents(run.id, { kind: HUMAN_TREE_NUDGE_EVENT_KIND })).toHaveLength(0)
  })

  it('uses canonical Glossary "Lead" term when a0 is missing', async () => {
    const root = makeTempDir('sprawl-nudge-missing-lead-')
    const runDir = resolveRunDirectory('missing-lead', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir)
    openStores.push(store)

    const { run } = store.createRun({
      id: 'missing-lead',
      prompt: 'Check missing lead error copy',
      mode: 'repo',
      workspaceMode: 'worktree',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
      maxConcurrent: 2,
    })
    store.createAgent({
      id: 'a2',
      runId: run.id,
      depth: 1,
      hypothesis: 'Orphan candidate',
      angle: 'Check copy',
      profileName: 'codex-main',
      harness: 'codex',
      status: 'running',
      workspacePath: root,
      scopedChannelId: null,
    })

    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const watchdog = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })

    await expect(
      deliverLeadBranchNudge({
        runId: run.id,
        store,
        router,
        watchdog,
        continuousMode: true,
        action: 'favor',
        agentId: 'a2',
        emit: () => {},
        steerAgent: async () => false,
        clearLeadWaitingHuman: () => {},
        scheduleWake: () => {},
        scheduleLaunch: () => {},
      }),
    ).rejects.toMatchObject({
      code: 'AGENT_NOT_FOUND',
      message: 'Lead "a0" not found in run "missing-lead"',
    })
  })

  it('dismisses an open pending ask_user question when a human challenges or favors a branch', async () => {
    const { store, run, a0, a2 } = setupSwarm('nudge-dismiss-q', 6)
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const watchdog = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const { question: pending } = store.createUserQuestion({
      id: 'q-nudge-dismiss',
      runId: run.id,
      agentId: a0.id,
      question: 'Which approach should I prioritize?',
    })
    watchdog.setAwaitingHuman(a0.id, true)

    const emitted: OrchestratorEvent[] = []
    let leadWaitingCleared = false
    const woken: string[] = []

    const res = await deliverLeadBranchNudge({
      runId: run.id,
      store,
      router,
      watchdog,
      continuousMode: true,
      action: 'favor',
      agentId: a2.id,
      emit: (event) => emitted.push(event),
      steerAgent: async () => false,
      clearLeadWaitingHuman: () => {
        leadWaitingCleared = true
      },
      scheduleWake: (id) => woken.push(id),
      scheduleLaunch: () => {},
    })

    expect(res.delivery).toBe('woke')
    expect(leadWaitingCleared).toBe(true)
    expect(woken).toEqual([a0.id])
    expect(store.getUserQuestion(pending.id)?.status).toBe('dismissed')
    expect(watchdog.hasPendingUserQuestion()).toBe(false)
    expect(emitted.some((e) => e.type === 'user_question_resolved')).toBe(true)
  })
})
