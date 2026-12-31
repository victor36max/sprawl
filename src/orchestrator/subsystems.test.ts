import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CliDriver, HarnessKind } from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import { createOrchestratorSubsystems } from '@/orchestrator/subsystems'
import type { OrchestratorEvent } from '@/orchestrator/types'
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
    leadFraming: true,
    maxDepth: 2,
    maxAgents: 8,
    maxConcurrent: 2,
    verifyMode: 'pass-fail',
    direction: 'max',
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
})
