import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CliDriver, HarnessKind } from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import { markStoreEventHandled, reconcileStoreEvents } from '@/orchestrator/recovery'
import { createOrchestratorSubsystems, finalizeHaltedRunState } from '@/orchestrator/subsystems'
import type { OrchestratorEvent } from '@/orchestrator/types'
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

function makeConfig(): ResolvedRunConfig {
  const profiles = {
    agy: { name: 'agy', harness: 'agy' as const },
    pi: { name: 'pi', harness: 'pi' as const },
  }
  return {
    branchFactor: 2,
    maxDepth: 2,
    maxAgents: 8,
    maxConcurrent: 2,
    workspaceMode: 'auto',
    theme: 'auto',
    sandbox: false,
    headless: true,
    profiles,
    pool: {
      source: 'config',
      profiles: [profiles.agy, profiles.pi],
      allProfiles: profiles,
    },
    sources: {},
  }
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

describe('orchestrator/subsystems', () => {
  it('wires MCP tool service, router, watchdog, evaluator, and runner callbacks coherently', async () => {
    const root = makeTempDir('sprawl-subsys-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'subsys-1', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'subsys-1',
      prompt: 'Test subsystem wiring',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
    })

    const wsA0 = await wm.createRootWorkspace('a0')
    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Frame problem',
      angle: 'Root lead',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const events: OrchestratorEvent[] = []
    const launched: string[] = []
    const woken: string[] = []
    let quiescenceChecks = 0

    const subsystems = createOrchestratorSubsystems({
      run,
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>(),
      config: makeConfig(),
      options: {
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>(),
        config: makeConfig(),
      },
      signal: new AbortController().signal,
      startedAtMs: 0,
      nowMs: () => 1_000,
      emit: (event) => events.push(event),
      isRunActive: () => true,
      isAgentExpanding: () => false,
      scheduleAgentWake: (agentId) => woken.push(agentId),
      requestQuiescenceCheck: () => {
        quiescenceChecks += 1
      },
      triggerImmediateResolution: async () => {},
      markStoreEventHandled: () => {},
      pendingSpawnSourceByParent: new Map(),
      notifiedAllChildrenDoneParents: new Set(['a0']),
      scheduleAgentLaunch: (agentId) => launched.push(agentId),
      terminateAndCleanupPrunedAgents: async () => {},
      stopCompletedAgents: async () => {},
      clearCompletedAgentState: () => {},
      reconcileOutOfProcessEvents: async () => {},
      checkAndHandleRunCaps: async () => false,
      handleWatchdogStall: async () => {},
      handleAgentFailed: async () => {},
    })

    await subsystems.mcpServer.start()
    try {
      expect(subsystems.mcpServer.isListening).toBe(true)

      await subsystems.toolService.postMessage(
        { runId: run.id, agentId: 'a0' },
        { channel: 'findings', body: 'Verified baseline finding' },
      )
      expect(events.some((ev) => ev.type === 'message_posted')).toBe(true)

      const spawned = await subsystems.toolService.spawnChildren(
        { runId: run.id, agentId: 'a0' },
        {
          children: [
            {
              hypothesis: 'Investigate lock-free ring buffer throughput',
              angle: 'Zero-copy concurrent queue mechanics',
            },
          ],
        },
      )
      expect(spawned.children).toHaveLength(1)
      expect(launched).toEqual(['a1'])
      expect(events.some((ev) => ev.type === 'children_spawned')).toBe(true)

      await subsystems.toolService.pruneBranch(
        { runId: run.id, agentId: 'a0' },
        { child_agent_id: 'a1', reason: 'Superseded' },
      )
      expect(events.some((ev) => ev.type === 'branch_pruned')).toBe(true)
      expect(quiescenceChecks).toBeGreaterThan(0)
    } finally {
      await subsystems.mcpServer.close()
    }
  })

  it('forwards capability-tagged pool profiles, emits crossVendor on agent_spawned, and deduplicates agent_spawned + children_spawned events before WAL reconciliation', async () => {
    const root = makeTempDir('sprawl-subsys-cross-vendor-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'subsys-cv', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'subsys-cv',
      prompt: 'Test capability routing, crossVendor forwarding, and event dedup',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 3,
    })

    const profiles = {
      'agy-lead': { name: 'agy-lead', harness: 'agy' as const, capabilities: ['deep-reasoning'] },
      'codex-edit': { name: 'codex-edit', harness: 'codex' as const, capabilities: ['repo-edit'] },
      'claude-falsifier': {
        name: 'claude-falsifier',
        harness: 'claude' as const,
        capabilities: ['falsifier'],
      },
    }
    const taggedConfig: ResolvedRunConfig = {
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 3,
      workspaceMode: 'auto',
      theme: 'auto',
      sandbox: false,
      headless: true,
      profiles,
      pool: {
        source: 'config',
        profiles: [profiles['agy-lead'], profiles['codex-edit'], profiles['claude-falsifier']],
        allProfiles: profiles,
      },
      sources: {},
    }

    const wsA0 = await wm.createRootWorkspace('a0')
    store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Frame problem',
      angle: 'Root lead',
      profileName: 'agy-lead',
      harness: 'agy',
      status: 'running',
      workspacePath: wsA0.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const events: OrchestratorEvent[] = []
    const launched: string[] = []
    const handledEventIds = new Set<number>()
    const markedKinds: string[] = []
    const lastProcessedEventId = 0

    const subsystems = createOrchestratorSubsystems({
      run,
      store,
      workspaceManager: wm,
      drivers: new Map<HarnessKind, CliDriver>(),
      config: taggedConfig,
      options: {
        store,
        workspaceManager: wm,
        drivers: new Map<HarnessKind, CliDriver>(),
        config: taggedConfig,
      },
      signal: new AbortController().signal,
      startedAtMs: 0,
      nowMs: () => 1_000,
      emit: (event) => events.push(event),
      isRunActive: () => true,
      isAgentExpanding: () => false,
      scheduleAgentWake: () => {},
      requestQuiescenceCheck: () => {},
      triggerImmediateResolution: async () => {},
      markStoreEventHandled: (kind, matches) => {
        markedKinds.push(kind)
        markStoreEventHandled({
          store,
          runId: run.id,
          lastProcessedEventId,
          handledEventIds,
          kind,
          matches,
        })
      },
      pendingSpawnSourceByParent: new Map(),
      notifiedAllChildrenDoneParents: new Set(),
      scheduleAgentLaunch: (agentId) => launched.push(agentId),
      terminateAndCleanupPrunedAgents: async () => {},
      stopCompletedAgents: async () => {},
      clearCompletedAgentState: () => {},
      reconcileOutOfProcessEvents: async () => {},
      checkAndHandleRunCaps: async () => false,
      handleWatchdogStall: async () => {},
      handleAgentFailed: async () => {},
    })

    // 1. Spawn Explorer using capability routing (repo-edit -> codex-edit)
    const explorerSpawn = await subsystems.toolService.spawnChildren(
      { runId: run.id, agentId: 'a0' },
      {
        children: [
          {
            hypothesis: 'Fix race in src/auth/refresh.ts via atomic CAS on refreshTokenStore',
            angle: 'Monotonic token version check',
            capability: 'repo-edit',
          },
        ],
      },
    )
    const explorer = explorerSpawn.children[0]!
    expect(explorer.profileName).toBe('codex-edit')
    expect(explorer.harness).toBe('codex')

    // 2. Spawn Falsifier challenging codex-edit -> auto-routed cross-vendor to claude-falsifier
    const falsifierSpawn = await subsystems.toolService.spawnChildren(
      { runId: run.id, agentId: 'a0' },
      {
        children: [
          {
            hypothesis: 'Falsify refreshTokenStore CAS race in src/auth/refresh.ts',
            angle: 'Concurrent 64-worker refresh stress test',
            kind: 'falsifier',
            challenge_agent_id: explorer.id,
            capability: 'falsifier',
          },
        ],
      },
    )
    const falsifier = falsifierSpawn.children[0]!
    expect(falsifier.profileName).toBe('claude-falsifier')
    expect(falsifier.harness).toBe('claude')

    const spawnedEvents = events.filter(
      (ev): ev is Extract<OrchestratorEvent, { type: 'agent_spawned' }> =>
        ev.type === 'agent_spawned',
    )
    expect(spawnedEvents.map((ev) => ({ id: ev.agent.id, crossVendor: ev.crossVendor }))).toEqual([
      { id: explorer.id, crossVendor: true },
      { id: falsifier.id, crossVendor: true },
    ])
    expect(markedKinds).toContain('children_spawned')
    expect(markedKinds).toContain('agent_spawned')

    // Every persisted children_spawned and agent_spawned event is already marked handled
    const persistedSpawnEvents = store
      .listEvents(run.id)
      .filter((ev) => ev.kind === 'children_spawned' || ev.kind === 'agent_spawned')
    expect(persistedSpawnEvents.length).toBeGreaterThanOrEqual(4)
    for (const ev of persistedSpawnEvents) {
      expect(handledEventIds.has(ev.id)).toBe(true)
    }

    // Running WAL reconciliation afterward must NOT double-emit agent_spawned or double-launch
    const countBeforeReconcile = events.length
    const launchesBeforeReconcile = [...launched]
    await reconcileStoreEvents({
      runId: run.id,
      store,
      workspaceManager: wm,
      router: subsystems.router,
      watchdog: subsystems.watchdog,
      evaluator: subsystems.evaluator,
      handledEventIds,
      lastProcessedEventId,
      emit: (ev) => events.push(ev),
      scheduleLaunch: (id) => launched.push(id),
      terminatePruned: async () => {},
    })

    expect(events).toHaveLength(countBeforeReconcile)
    expect(launched).toEqual(launchesBeforeReconcile)
  })

  it('explicitly injects SPRAWL_HEADLESS=0 for interactive runs (overriding inherited SPRAWL_HEADLESS=1) and SPRAWL_HEADLESS=1 for headless runs', async () => {
    for (const headless of [false, true]) {
      const root = makeTempDir(`sprawl-subsys-env-${String(headless)}-`)
      const detection = await detectWorkspace(root)
      const runId = `subsys-env-${String(headless)}`
      const wm = createWorkspaceManager({ runId, detection })
      await wm.init()
      const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
      openStores.push(store)

      const { run, channels } = store.createRun({
        id: runId,
        prompt: 'Verify SPRAWL_HEADLESS runner env propagation',
        mode: 'non-repo',
        rootPath: root,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 4,
        maxConcurrent: 2,
      })
      const wsA0 = await wm.createRootWorkspace('a0')
      store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Lead',
        angle: 'Lead',
        profileName: 'agy',
        harness: 'agy',
        status: 'queued',
        workspacePath: wsA0.path,
        scopedChannelId: channels.rootScoped.id,
      })

      const capturedEnvs: Array<Readonly<Record<string, string>> | undefined> = []
      const stubDriver: CliDriver = {
        kind: 'agy',
        checkAvailable: async () => ({ available: true }),
        start: async (startOptions) => {
          capturedEnvs.push(startOptions.env)
          return {
            sessionId: 'sess-env',
            pid: undefined,
            sendTurn: async () => {},
            events: async function* () {
              yield {
                type: 'exit',
                exitCode: 0,
                signal: null,
                timestamp: new Date().toISOString(),
              }
            },
            stop: async () => {},
          }
        },
      }
      const drivers = new Map<HarnessKind, CliDriver>([['agy', stubDriver]])
      const cfg: ResolvedRunConfig = { ...makeConfig(), headless }
      const subsystems = createOrchestratorSubsystems({
        run,
        store,
        workspaceManager: wm,
        drivers,
        config: cfg,
        options: {
          store,
          workspaceManager: wm,
          drivers,
          config: cfg,
          env: { SPRAWL_HEADLESS: '1', CUSTOM_FLAG: 'preserve' },
        },
        signal: new AbortController().signal,
        startedAtMs: 0,
        nowMs: () => 1_000,
        emit: () => {},
        isRunActive: () => true,
        isAgentExpanding: () => false,
        scheduleAgentWake: () => {},
        requestQuiescenceCheck: () => {},
        triggerImmediateResolution: async () => {},
        markStoreEventHandled: () => {},
        pendingSpawnSourceByParent: new Map(),
        notifiedAllChildrenDoneParents: new Set(),
        scheduleAgentLaunch: () => {},
        terminateAndCleanupPrunedAgents: async () => {},
        stopCompletedAgents: async () => {},
        clearCompletedAgentState: () => {},
        reconcileOutOfProcessEvents: async () => {},
        checkAndHandleRunCaps: async () => false,
        handleWatchdogStall: async () => {},
        handleAgentFailed: async () => {},
      })

      await subsystems.mcpServer.start()
      try {
        subsystems.semaphore.tryAcquire('a0')
        const started = await subsystems.runner.startOrWakeAgent('a0', {
          resumed: false,
          isWake: false,
        })
        expect(started).toBe(true)
        await subsystems.runner.stopAll()
        expect(capturedEnvs).toHaveLength(1)
        expect(capturedEnvs[0]?.['SPRAWL_HEADLESS']).toBe(headless ? '1' : '0')
        expect(capturedEnvs[0]?.['CUSTOM_FLAG']).toBe('preserve')
      } finally {
        await subsystems.runner.stopAll()
        await subsystems.mcpServer.close()
      }
    }
  })

  it('transitions winningProposal.sourceAgentId to completed alongside excludeAgentId in finalizeHaltedRunState while cancelling remaining non-terminal agents', async () => {
    const root = makeTempDir('sprawl-subsys-halt-')
    const detection = await detectWorkspace(root)
    const wm = createWorkspaceManager({ runId: 'subsys-halt', detection })
    await wm.init()
    const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'subsys-halt',
      prompt: 'Finalize halted run with promoted source branch',
      mode: 'non-repo',
      rootPath: root,
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
    })

    const wsA0 = await wm.createRootWorkspace('a0')
    const wsA1 = await wm.createChildWorkspace('a0', 'a1')
    const wsA2 = await wm.createChildWorkspace('a0', 'a2')
    const wsA3 = await wm.createChildWorkspace('a0', 'a3')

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
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Running non-winner',
      angle: 'Alt 1',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: wsA1.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Promoted sleeping source',
      angle: 'Winner source',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: wsA2.path,
      scopedChannelId: channels.rootScoped.id,
    })
    const a3 = store.createAgent({
      id: 'a3',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Queued non-winner',
      angle: 'Alt 2',
      profileName: 'agy',
      harness: 'agy',
      status: 'queued',
      workspacePath: wsA3.path,
      scopedChannelId: channels.rootScoped.id,
    })

    const prop = store.createProposal({
      id: 'prop-halt-src-a2',
      runId: run.id,
      agentId: a0.id,
      sourceAgentId: a2.id,
      summary: 'Promote a2 directly',
    })
    store.createUserQuestion({
      id: 'q-open-halt',
      runId: run.id,
      agentId: a0.id,
      question: 'Pending question before halt?',
      options: [{ label: 'Yes' }, { label: 'No' }],
    })

    const watchdog = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
    const events: OrchestratorEvent[] = []

    finalizeHaltedRunState({
      runId: run.id,
      store,
      watchdog,
      runStatus: 'completed',
      excludeAgentId: a0.id,
      winnerProposalId: prop.id,
      emit: (ev) => events.push(ev),
    })

    expect(store.getAgent(a0.id)?.status).toBe('completed')
    expect(store.getAgent(a2.id)?.status).toBe('completed')
    expect(store.getAgent(a1.id)?.status).toBe('cancelled')
    expect(store.getAgent(a3.id)?.status).toBe('cancelled')
    expect(store.getRun(run.id)?.winnerProposalId).toBe(prop.id)
    expect(store.getRun(run.id)?.status).toBe('completed')
    expect(store.getPendingUserQuestion(run.id)).toBeNull()

    const statusChanges = events
      .filter(
        (ev): ev is Extract<OrchestratorEvent, { type: 'agent_status_changed' }> =>
          ev.type === 'agent_status_changed',
      )
      .map((ev) => ({ agentId: ev.agent.id, to: ev.agent.status }))
    expect(statusChanges).toContainEqual({ agentId: a0.id, to: 'completed' })
    expect(statusChanges).toContainEqual({ agentId: a2.id, to: 'completed' })
    expect(statusChanges).toContainEqual({ agentId: a1.id, to: 'cancelled' })
    expect(statusChanges).toContainEqual({ agentId: a3.id, to: 'cancelled' })
  })
})
