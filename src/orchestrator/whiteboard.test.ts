import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateSpawnDiversity } from '@/mcp/diversity'
import { MessageRouter } from '@/orchestrator/router'
import type { OrchestratorEvent } from '@/orchestrator/types'
import { SwarmWatchdog } from '@/orchestrator/watchdog'
import {
  deliverHumanWhiteboardNote,
  HUMAN_TREE_NUDGE_EVENT_KIND,
  HUMAN_WHITEBOARD_NOTE_EVENT_KIND,
  parseWhiteboardSlashCommand,
  recordHumanTreeNudge,
} from '@/orchestrator/whiteboard'
import {
  collectRunPriorDeadEnds,
  DEFAULT_CHANNEL_NAMES,
  parseDeadEndMetadata,
  resolveRunDirectory,
  SprawlStore,
} from '@/store/index'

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

describe('whiteboard orchestration (/dead-end, /finding, tree nudges)', () => {
  it('parses /dead-end and /finding slash commands cleanly while ignoring normal text', () => {
    expect(parseWhiteboardSlashCommand('/dead-end Avoid recursive mutex locks')).toEqual({
      kind: 'dead_end',
      body: 'Avoid recursive mutex locks',
    })
    expect(parseWhiteboardSlashCommand('  /FINDING   p99 drops 40% with batching  ')).toEqual({
      kind: 'finding',
      body: 'p99 drops 40% with batching',
    })
    expect(parseWhiteboardSlashCommand('/dead-end   ')).toBeNull()
    expect(parseWhiteboardSlashCommand('@a1 check logs')).toBeNull()
    expect(parseWhiteboardSlashCommand('regular message')).toBeNull()
  })

  it('persists /dead-end authored by you (source=human), enforces cross-tree repeat guard, and steers/wakes a0 + active branches', async () => {
    const root = makeTempDir('sprawl-wb-dead-end-')
    const runDir = resolveRunDirectory('run-wb-de', { cwd: root, homeDir: root })
    let tick = Date.parse('2027-01-02T01:00:00.000Z')
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => {
        tick += 1_000
        return new Date(tick)
      },
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-wb-de',
        prompt: 'Eliminate lock contention in ring buffer',
        mode: 'repo',
        workspaceMode: 'worktree',
        rootPath: root,
        branchFactor: 3,
        maxDepth: 2,
        maxAgents: 8,
        maxConcurrent: 4,
      })

      store.createAgent({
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
      store.createAgent({
        id: 'a1',
        runId: run.id,
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Lock-free ring',
        angle: 'Atomics',
        profileName: 'claude',
        harness: 'claude',
        status: 'running',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })
      store.createAgent({
        id: 'a2',
        runId: run.id,
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Batched flush',
        angle: 'Queueing',
        profileName: 'codex',
        harness: 'codex',
        status: 'running',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      const woken: string[] = []
      const launched: string[] = []
      const steeredCalls: Array<{ agentId: string; prompt: string }> = []
      const events: OrchestratorEvent[] = []
      let leadWaitingCleared = false

      const router = new MessageRouter({
        store,
        runId: run.id,
        onWakeAgent: (req) => woken.push(req.agentId),
      })
      router.markTurnStarted('a1')
      router.markTurnStarted('a2')

      const watchdog = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })

      const result = await deliverHumanWhiteboardNote({
        runId: run.id,
        store,
        router,
        watchdog,
        continuousMode: true,
        kind: 'dead_end',
        body: 'Global spinlock rewrite stalls readers under burst load',
        emit: (e) => events.push(e),
        steerAgent: async (agentId, prompt) => {
          steeredCalls.push({ agentId, prompt })
          // a1 supports live steer; a2 falls back to queued turn-boundary prompt
          return agentId === 'a1'
        },
        clearLeadWaitingHuman: () => {
          leadWaitingCleared = true
        },
        scheduleWake: (agentId) => woken.push(`wake:${agentId}`),
        scheduleLaunch: (agentId) => launched.push(agentId),
      })

      expect(leadWaitingCleared).toBe(true)
      expect(result.kind).toBe('dead_end')
      expect(result.channelName).toBe(DEFAULT_CHANNEL_NAMES.deadEnds)
      expect(result.message.senderAgentId).toBeNull()
      expect(result.message.senderLabel).toBe('you')
      expect(result.steeredAgentIds).toEqual(['a1'])
      expect(result.queuedAgentIds).toEqual(['a2'])
      expect(result.wokenAgentIds).toEqual(['a0'])
      expect(woken).toContain('wake:a0')
      expect(router.hasPendingDirectPrompts('a0')).toBe(true)
      expect(router.hasPendingDirectPrompts('a2')).toBe(true)
      expect(launched).toEqual([])
      expect(
        steeredCalls.some((c) => c.agentId === 'a1' && c.prompt.includes('HARD CONSTRAINT')),
      ).toBe(true)

      const parsedDeadEnd = parseDeadEndMetadata(result.message)
      expect(parsedDeadEnd.source).toBe('human')
      expect(parsedDeadEnd.rootCause).toBe(
        'Global spinlock rewrite stalls readers under burst load',
      )

      // Cross-tree #dead-ends repeat guard automatically rejects spawning that approach
      const deadEndMessages = store.listChannelMessages(run.id, channels.deadEnds.id)
      const priorDeadEnds = collectRunPriorDeadEnds({ deadEndMessages })
      const validation = validateSpawnDiversity({
        run,
        parent: store.getAgent('a0')!,
        activeAgentsInRun: 3,
        existingChildren: [],
        priorDeadEnds,
        children: [
          {
            hypothesis: 'Global spinlock rewrite stalls readers under burst load',
            angle: 'Try global spinlock queue',
          },
        ],
      })
      expect(validation.ok).toBe(false)
      if (!validation.ok) {
        expect(validation.violations?.some((v) => v.kind === 'dead_end_overlap')).toBe(true)
      }

      // Structured event persisted for [1] Chat story rail
      const wbEvents = store.listEvents(run.id, { kind: HUMAN_WHITEBOARD_NOTE_EVENT_KIND })
      expect(wbEvents).toHaveLength(1)
      expect(wbEvents[0]?.payload['noteKind']).toBe('dead_end')
      expect(events.some((e) => e.type === 'message_posted' && e.channelKind === 'dead_ends')).toBe(
        true,
      )
    } finally {
      store.close()
    }
  })

  it('persists /finding authored by you, wakes completed continuous a0 + queued children, and records tree nudges', async () => {
    const root = makeTempDir('sprawl-wb-finding-')
    const runDir = resolveRunDirectory('run-wb-find', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir)

    try {
      const { run, channels } = store.createRun({
        id: 'run-wb-find',
        prompt: 'Audit memory allocator',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
        rootPath: root,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 3,
      })

      store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Lead',
        angle: 'Lead',
        profileName: 'pi',
        harness: 'pi',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })
      store.createAgent({
        id: 'a1',
        runId: run.id,
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Track 1',
        angle: 'Angle 1',
        profileName: 'claude',
        harness: 'claude',
        status: 'queued',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      const woken: string[] = []
      const launched: string[] = []
      const events: OrchestratorEvent[] = []
      const router = new MessageRouter({
        store,
        runId: run.id,
        onWakeAgent: (req) => woken.push(req.agentId),
      })
      const watchdog = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })

      const res = await deliverHumanWhiteboardNote({
        runId: run.id,
        store,
        router,
        watchdog,
        continuousMode: true,
        kind: 'finding',
        body: 'Heap profile shows 80% allocations in JSON parser',
        emit: (e) => events.push(e),
        steerAgent: async () => false,
        clearLeadWaitingHuman: () => {},
        scheduleWake: (id) => woken.push(`wake:${id}`),
        scheduleLaunch: (id) => launched.push(id),
      })

      expect(res.kind).toBe('finding')
      expect(res.channelName).toBe(DEFAULT_CHANNEL_NAMES.findings)
      expect(res.message.senderAgentId).toBeNull()
      expect(res.message.senderLabel).toBe('you')
      expect(store.getAgent('a0')?.status).toBe('sleeping')
      expect(woken).toContain('wake:a0')
      expect(launched).toEqual(['a1'])
      // Watermark advanced on #findings to prevent duplicate unread delivery
      expect(store.getMessageReadWatermark('a0', channels.findings.id)).toBe(res.message.id)
      expect(store.getMessageReadWatermark('a1', channels.findings.id)).toBe(res.message.id)

      // Reusable ENG-58 tree nudge event helper
      const nudgeEvent = recordHumanTreeNudge({
        store,
        runId: run.id,
        payload: { action: 'verify', agentId: 'a1', detail: 'run repro benchmark' },
      })
      expect(nudgeEvent.kind).toBe(HUMAN_TREE_NUDGE_EVENT_KIND)
      expect(nudgeEvent.payload).toMatchObject({
        action: 'verify',
        agentId: 'a1',
        detail: 'run repro benchmark',
      })
    } finally {
      store.close()
    }
  })

  it('rejects empty whiteboard note bodies cleanly', async () => {
    const root = makeTempDir('sprawl-wb-empty-')
    const runDir = resolveRunDirectory('run-wb-empty', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir)
    try {
      const { run } = store.createRun({
        id: 'run-wb-empty',
        prompt: 'Empty check',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
        rootPath: root,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 4,
        maxConcurrent: 2,
      })
      const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
      const watchdog = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
      await expect(
        deliverHumanWhiteboardNote({
          runId: run.id,
          store,
          router,
          watchdog,
          continuousMode: false,
          kind: 'dead_end',
          body: '   ',
          emit: () => {},
          steerAgent: async () => false,
          clearLeadWaitingHuman: () => {},
          scheduleWake: () => {},
          scheduleLaunch: () => {},
        }),
      ).rejects.toThrow(/non-empty/i)
    } finally {
      store.close()
    }
  })

  it('dismisses an open pending user_question and wakes a0 when user posts /dead-end or /finding', async () => {
    const root = makeTempDir('sprawl-wb-question-')
    const runDir = resolveRunDirectory('run-wb-question', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir)
    try {
      const { run, channels } = store.createRun({
        id: 'run-wb-question',
        prompt: 'Whiteboard while question pending',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
        rootPath: root,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 4,
        maxConcurrent: 2,
      })
      const lead = store.createAgent({
        id: 'a0',
        runId: run.id,
        parentId: null,
        depth: 0,
        role: 'worker',
        harness: 'pi',
        profileName: 'pi',
        hypothesis: 'Lead',
        angle: 'lead',
        scopedChannelId: channels.rootScoped.id,
        workspacePath: root,
      })
      store.transitionAgentStatus(lead.id, 'running')
      store.transitionAgentStatus(lead.id, 'sleeping')
      const { question } = store.createUserQuestion({
        runId: run.id,
        agentId: lead.id,
        question: 'Use Redis or SQLite?',
      })
      const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
      const watchdog = new SwarmWatchdog({ store, runId: run.id, startedAtMs: 0 })
      watchdog.setAwaitingHuman('a0', true)
      expect(watchdog.hasPendingUserQuestion()).toBe(true)

      const events: OrchestratorEvent[] = []
      const woken: string[] = []
      let clearedWaiting = false

      await deliverHumanWhiteboardNote({
        runId: run.id,
        store,
        router,
        watchdog,
        continuousMode: true,
        kind: 'dead_end',
        body: 'Do not use Redis — no external services allowed',
        emit: (e) => events.push(e),
        steerAgent: async () => false,
        clearLeadWaitingHuman: () => {
          clearedWaiting = true
        },
        scheduleWake: (id) => woken.push(id),
        scheduleLaunch: () => {},
      })

      expect(store.getUserQuestion(question.id)?.status).toBe('dismissed')
      expect(store.getPendingUserQuestion(run.id)).toBeNull()
      expect(watchdog.hasPendingUserQuestion()).toBe(false)
      expect(clearedWaiting).toBe(true)
      expect(events.some((e) => e.type === 'user_question_resolved')).toBe(true)
      expect(woken).toEqual(['a0'])
    } finally {
      store.close()
    }
  })
})
