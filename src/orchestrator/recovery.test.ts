import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CliDriver, HarnessKind } from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import { ProposalEvaluator } from '@/orchestrator/evaluator'
import {
  bootstrapRootCohort,
  initializeNewRunRecord,
  initializeResumedRunRecord,
  reconcileStoreEvents,
  recoverResumedRunState,
} from '@/orchestrator/recovery'
import { MessageRouter } from '@/orchestrator/router'
import { ConcurrencySemaphore } from '@/orchestrator/semaphore'
import { OrchestratorError } from '@/orchestrator/types'
import { SwarmWatchdog } from '@/orchestrator/watchdog'
import { SprawlStore } from '@/store/index'
import { detectWorkspace } from '@/workspace/detect'
import { createWorkspaceManager } from '@/workspace/manager'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const CONFIG: ResolvedRunConfig = {
  branchFactor: 2,
  maxDepth: 2,
  maxAgents: 10,
  maxConcurrent: 2,
  verifyMode: 'pass-fail',
  direction: 'max',
  sandbox: false,
  headless: false,
  profiles: {
    agy: { name: 'agy', harness: 'agy' },
    pi: { name: 'pi', harness: 'pi' },
  },
  pool: {
    source: 'config',
    profiles: [
      { name: 'agy', harness: 'agy' },
      { name: 'pi', harness: 'pi' },
    ],
    allProfiles: {
      agy: { name: 'agy', harness: 'agy' },
      pi: { name: 'pi', harness: 'pi' },
    },
  },
  sources: {},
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

describe('orchestrator/recovery', () => {
  it('initializes new runs, resets orphaned running agents on resume, reconnects workspaces, and reconciles out-of-process sprawl-ctl events', async () => {
    const root = makeTempDir('sprawl-rec-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'rec-1', detection })
    await wm.init()

    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    expect(() =>
      initializeNewRunRecord({
        store,
        workspaceManager: wm,
        config: CONFIG,
        prompt: '   ',
        runId: 'rec-1',
      }),
    ).toThrow(OrchestratorError)

    const run = initializeNewRunRecord({
      store,
      workspaceManager: wm,
      config: CONFIG,
      prompt: 'Build cache',
      runId: 'rec-1',
    })

    const launched: string[] = []
    await bootstrapRootCohort({
      store,
      workspaceManager: wm,
      config: CONFIG,
      run,
      emit: () => {},
      scheduleLaunch: (id) => launched.push(id),
    })
    expect(launched).toEqual(['a1', 'a2'])

    // Simulate crash while a1 was running and a2 was sleeping with an approved pending human gate
    store.transitionAgentStatus('a1', 'running')
    store.updateAgentSession('a1', 'sess-a1')
    store.transitionAgentStatus('a2', 'running')
    store.transitionAgentStatus('a2', 'sleeping')
    const p = store.createProposal({ runId: run.id, agentId: 'a2', summary: 'Ready for review' })
    const critic = store.createAgent({
      id: 'critic-1',
      runId: run.id,
      depth: 0,
      role: 'critic',
      hypothesis: 'Audit',
      angle: 'Refute',
      profileName: 'pi',
      harness: 'pi',
      status: 'completed',
      workspacePath: store.getAgent('a2')!.workspacePath,
    })
    store.recordProposalCriticVerdict(p.id, { criticAgentId: critic.id, verdict: 'approved' })
    store.recordProposalHumanDecision(p.id, 'pending')
    store.updateRunStatus(run.id, 'paused_human')

    // Resume on a fresh WorkspaceManager (simulating a brand-new process)
    const wm2 = createWorkspaceManager({ runId: 'rec-1', detection })
    await wm2.init()

    const { run: resumedRun, lastProcessedEventId } = initializeResumedRunRecord({
      store,
      workspaceManager: wm2,
      runId: 'rec-1',
    })
    expect(store.getAgent('a1')?.status).toBe('queued')
    expect(store.getAgent('a1')?.cliSessionId).toBe('sess-a1')

    const sem = new ConcurrencySemaphore(2)
    const woken: string[] = []
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => woken.push(req.agentId),
    })
    const wd = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const evaluator = new ProposalEvaluator({
      runId: run.id,
      store,
      workspaceManager: wm2,
      drivers: new Map<HarnessKind, CliDriver>(),
      config: CONFIG,
      semaphore: sem,
      router,
      watchdog: wd,
      signal: new AbortController().signal,
      autoApproveHumanGate: false,
      callbacks: {
        emit: () => {},
        getMcpEndpointUrl: () => '',
        isRunActive: () => true,
        onScheduleWake: (id) => woken.push(id),
        onRequestQuiescenceCheck: () => {},
        onImmediateWinner: async () => {},
      },
    })

    const resumedLaunches: string[] = []
    await recoverResumedRunState({
      store,
      workspaceManager: wm2,
      config: CONFIG,
      run: resumedRun,
      router,
      evaluator,
      autoApproveHumanGate: false,
      emit: () => {},
      scheduleLaunch: (id) => resumedLaunches.push(id),
      scheduleWake: (id) => woken.push(id),
    })

    expect(resumedLaunches).toEqual(['a1'])
    expect(wm2.getAgentWorkspace('a1')?.path).toBeTruthy()
    expect(evaluator.getPendingHumanGate()?.proposal.id).toBe(p.id)
    expect(sem.isPaused).toBe(true)

    // Out-of-process sprawl-ctl event reconciliation picks up external child spawns & messages
    const childChannel = store.createScopedChannelForParent(run.id, 'a1')
    const extChild = store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: 'a1',
      depth: 1,
      hypothesis: 'External child',
      angle: 'CLI fallback',
      profileName: 'pi',
      harness: 'pi',
      status: 'queued',
      workspacePath: join(wm2.directories.sandboxesDir, 'a1.1'),
      scopedChannelId: childChannel.id,
    })
    store.appendEvent({
      runId: run.id,
      agentId: 'a1',
      kind: 'children_spawned',
      payload: { childIds: [extChild.id] },
    })

    const findingsCh = store.getChannelByName(run.id, '#findings')!
    const extMsg = store.postChannelMessage({
      runId: run.id,
      channelId: findingsCh.id,
      senderAgentId: 'a1',
      senderLabel: 'a1',
      body: 'External sprawl-ctl finding',
    })
    store.appendEvent({
      runId: run.id,
      agentId: 'a1',
      kind: 'message_posted',
      payload: { channelId: findingsCh.id, messageId: extMsg.id },
    })

    const reconciledLaunches: string[] = []
    const nextEventId = await reconcileStoreEvents({
      runId: run.id,
      store,
      workspaceManager: wm2,
      router,
      watchdog: wd,
      evaluator,
      handledEventIds: new Set<number>(),
      lastProcessedEventId,
      scheduleLaunch: (id) => reconciledLaunches.push(id),
      terminatePruned: async () => {},
    })

    expect(nextEventId).toBeGreaterThan(lastProcessedEventId)
    expect(reconciledLaunches).toEqual(['a1.1'])
    expect(woken).toContain('a2')
  })
})
