import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildChatErrorNoticeMessage,
  buildOptimisticHumanEchoMessage,
  projectStoryBeatMessages,
} from '@/cli/tui-story-beats'
import { HUMAN_WHITEBOARD_NOTE_EVENT_KIND, recordHumanTreeNudge } from '@/orchestrator/whiteboard'
import {
  buildHumanDeadEndMetadata,
  buildPostedDeadEndMetadata,
  mergeDeadEndMetadata,
  resolveRunDirectory,
  SprawlStore,
  type AgentRecord,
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

describe('projectStoryBeatMessages', () => {
  it('projects all 6 high-signal turning points cleanly, deduplicates human whiteboard notes, and attaches click targets', () => {
    const root = makeTempDir('sprawl-story-beats-')
    const runDir = resolveRunDirectory('run-story-6', { cwd: root, homeDir: root })
    let tick = Date.parse('2027-01-02T02:00:00.000Z')
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => {
        tick += 10_000
        return new Date(tick)
      },
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-story-6',
        prompt: 'Optimize query engine',
        mode: 'repo',
        workspaceMode: 'worktree',
        rootPath: root,
        branchFactor: 3,
        maxDepth: 2,
        maxAgents: 10,
        maxConcurrent: 4,
      })

      const a0 = store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Lead',
        angle: 'Lead',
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
        hypothesis: 'Columnar scan',
        angle: 'SIMD',
        profileName: 'claude-pro',
        harness: 'claude',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })
      const a2 = store.createAgent({
        id: 'a2',
        runId: run.id,
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Hash join cache',
        angle: 'Memory layout',
        profileName: 'codex-high',
        harness: 'codex',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })
      const a3 = store.createAgent({
        id: 'a3',
        runId: run.id,
        parentId: 'a0',
        depth: 1,
        specialization: 'falsifier',
        hypothesis: 'Break columnar scan',
        angle: 'Adversarial repro',
        profileName: 'pi-fast',
        harness: 'pi',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      // 1. Cohort spawned
      store.appendEvent({
        runId: run.id,
        agentId: 'a0',
        kind: 'children_spawned',
        payload: { parentId: 'a0', childIds: ['a1', 'a2'] },
      })

      // 2. Agent #dead-ends logged
      store.postChannelMessage({
        runId: run.id,
        channelId: channels.deadEnds.id,
        senderAgentId: 'a2',
        senderLabel: 'a2',
        body: 'B-tree index bloats RAM above 4GB',
        metadata: mergeDeadEndMetadata(
          null,
          buildPostedDeadEndMetadata({ body: 'B-tree index bloats RAM above 4GB' }),
        ),
      })

      // 3. Falsifier dispatched + structured verdict returned
      store.appendEvent({
        runId: run.id,
        agentId: 'a3',
        kind: 'agent_spawned',
        payload: {
          agentId: 'a3',
          parentId: 'a0',
          harness: 'pi',
          specialization: 'falsifier',
          challengeAgentId: 'a1',
        },
      })
      store.appendEvent({
        runId: run.id,
        agentId: 'a0',
        kind: 'children_spawned',
        payload: { parentId: 'a0', childIds: ['a3'] },
      })
      store.postChannelMessage({
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: 'a3',
        senderLabel: 'a3',
        body: '[Falsification Verdict: SURVIVED] All 140 fuzz queries matched baseline.',
        metadata: {
          specialization: 'falsifier',
          falsificationVerdict: 'SURVIVED',
          falsification: { verdict: 'SURVIVED', repro_command: 'bun test' },
        },
      })

      // 4. Human whiteboard note (/dead-end + /finding) and tree nudge (v)
      const humanDeadEndMsg = store.postChannelMessage({
        runId: run.id,
        channelId: channels.deadEnds.id,
        senderAgentId: null,
        senderLabel: 'you',
        body: 'Do not introduce native C++ addons',
        metadata: mergeDeadEndMetadata(
          { kind: 'human_dead_end', source: 'human' },
          buildHumanDeadEndMetadata('Do not introduce native C++ addons'),
        ),
      })
      store.appendEvent({
        runId: run.id,
        agentId: null,
        kind: HUMAN_WHITEBOARD_NOTE_EVENT_KIND,
        payload: {
          noteKind: 'dead_end',
          messageId: humanDeadEndMsg.id,
          body: 'Do not introduce native C++ addons',
        },
      })
      const humanFindingMsg = store.postChannelMessage({
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: null,
        senderLabel: 'you',
        body: 'Benchmark dataset is already sorted by timestamp',
        metadata: { kind: 'human_finding', source: 'human' },
      })
      store.appendEvent({
        runId: run.id,
        agentId: null,
        kind: HUMAN_WHITEBOARD_NOTE_EVENT_KIND,
        payload: {
          noteKind: 'finding',
          messageId: humanFindingMsg.id,
          body: 'Benchmark dataset is already sorted by timestamp',
        },
      })
      recordHumanTreeNudge({
        store,
        runId: run.id,
        payload: { action: 'focus', agentId: 'a1' },
      })
      recordHumanTreeNudge({
        store,
        runId: run.id,
        payload: { action: 'challenge', agentId: 'a2' },
      })
      const prunedDeadEndMsg = store.postChannelMessage({
        runId: run.id,
        channelId: channels.deadEnds.id,
        senderAgentId: null,
        senderLabel: 'you',
        body: 'conflicts with v2 API',
        metadata: mergeDeadEndMetadata(
          { kind: 'human_dead_end', source: 'human' },
          buildHumanDeadEndMetadata('conflicts with v2 API'),
        ),
      })
      recordHumanTreeNudge({
        store,
        runId: run.id,
        payload: {
          action: 'prune',
          agentId: 'a2',
          detail: 'conflicts with v2 API',
          loggedToDeadEnds: true,
          deadEndMessageId: prunedDeadEndMsg.id,
        },
      })

      // 5. Elite archived & Composed cherry-pick
      store.appendEvent({
        runId: run.id,
        agentId: 'a0',
        kind: 'elite_recorded',
        payload: { eliteId: 'el-1', agentId: 'a1', niche: 'simd-scan', score: 98.4 },
      })
      store.appendEvent({
        runId: run.id,
        agentId: 'a0',
        kind: 'branch_cherry_picked',
        payload: {
          sourceAgentId: 'a1',
          targetAgentId: 'a0',
          paths: ['src/scan.ts', 'src/scan.test.ts'],
        },
      })

      // 6. Cohort settlement + Deliverable promoted
      store.appendEvent({
        runId: run.id,
        agentId: 'a1',
        kind: 'branch_completed',
        payload: { targetAgentId: 'a1', parentAgentId: 'a0', completedAgentIds: ['a1'] },
      })
      store.appendEvent({
        runId: run.id,
        agentId: 'a2',
        kind: 'branch_completed',
        payload: { targetAgentId: 'a2', parentAgentId: 'a0', completedAgentIds: ['a2'] },
      })
      store.appendEvent({
        runId: run.id,
        agentId: 'a0',
        kind: 'deliverable_ready',
        payload: {
          proposalId: 'prop-1',
          agentId: 'a0',
          checkpointNumber: 1,
          promotionTarget: 'branch sprawl/run-story-6',
        },
      })

      const workerById = new Map<string, AgentRecord>([
        [a0.id, a0],
        [a1.id, a1],
        [a2.id, a2],
        [a3.id, a3],
      ])
      const beats = projectStoryBeatMessages({
        store,
        runId: run.id,
        workerById,
        rawFindingMessages: store.listChannelMessages(run.id, channels.findings.id),
        rawDeadEndMessages: store.listChannelMessages(run.id, channels.deadEnds.id),
        nowMs: tick + 5_000,
      })

      const texts = beats.map((b) => b.storyBeat?.text ?? b.body)
      expect(texts).toContain('a0 fanned out a1 [claude], a2 [codex]')
      expect(texts).toContain('a2 logged #dead-ends · B-tree index bloats RAM above 4GB')
      expect(texts).toContain('a0 dispatched falsifier a3 [pi] vs a1')
      expect(texts).toContain('a3 falsifier · SURVIVED · All 140 fuzz queries matched baseline.')
      expect(texts).toContain('you logged #dead-ends · Do not introduce native C++ addons')
      expect(texts).toContain(
        'you posted #findings · Benchmark dataset is already sorted by timestamp',
      )
      expect(texts).toContain('You favored a1 → asking a0 to build on or archive this direction')
      expect(texts).toContain('You challenged a2 → asking a0 for a rival-model Falsifier')
      expect(texts).toContain('You pruned a2 — "conflicts with v2 API" (logged to #dead-ends)')
      // Deduplicates linked prune #dead-ends message so no duplicate human_whiteboard beat appears
      expect(texts.filter((t) => t.includes('conflicts with v2 API'))).toHaveLength(1)
      expect(texts).toContain('Elite archived · a1 [simd-scan] · 98.4')
      expect(texts).toContain('Composed · a0 ← a1 (2 files)')
      expect(texts).toContain('Cohort settled · a1, a2 complete')
      expect(texts).toContain('Deliverable promoted · branch sprawl/run-story-6')

      // Zero duplicate human dead-end beat
      expect(texts.filter((t) => t.includes('Do not introduce native C++ addons'))).toHaveLength(1)

      // Click targets route accurately
      const deadEndBeat = beats.find((b) => b.body.includes('B-tree index'))
      expect(deadEndBeat?.storyBeat?.target).toEqual({
        kind: 'tab',
        tab: 'dead-ends',
        agentId: 'a2',
      })
      const verdictBeat = beats.find((b) => b.body.includes('SURVIVED'))
      expect(verdictBeat?.storyBeat?.target).toEqual({
        kind: 'tab',
        tab: 'findings',
        agentId: 'a3',
      })
      const resultBeat = beats.find((b) => b.body.includes('Deliverable promoted'))
      expect(resultBeat?.storyBeat?.target).toEqual({ kind: 'tab', tab: 'result' })
    } finally {
      store.close()
    }
  })

  it('builds optimistic echoes for whiteboard commands and standard human messages', () => {
    const deadEndEcho = buildOptimisticHumanEchoMessage({
      id: 900_000_001,
      targetAgentId: null,
      message: 'Rule out polling loop',
      command: 'dead_end',
      deliveryStatus: 'sent',
      isoNow: '2027-01-02T02:00:00.000Z',
      clockTime: '02:00',
    })
    expect(deadEndEcho.chatKind).toBe('milestone')
    expect(deadEndEcho.storyBeat?.text).toBe('you logged #dead-ends · Rule out polling loop')

    const msgEcho = buildOptimisticHumanEchoMessage({
      id: 900_000_002,
      targetAgentId: 'a0',
      message: 'Focus on p99',
      deliveryStatus: 'queued',
      isoNow: '2027-01-02T02:00:05.000Z',
      clockTime: '02:00',
    })
    expect(msgEcho.chatKind).toBe('human')
    expect(msgEcho.targetAgentId).toBe('a0')
    expect(msgEcho.deliveryStatus).toBe('queued')
  })

  it('extracts falsifier verdicts from complete_branch payload.falsification without emitting spurious Cohort settled beats', () => {
    const root = makeTempDir('sprawl-story-falsifier-')
    const runDir = resolveRunDirectory('run-story-falsifier', { cwd: root, homeDir: root })
    let tick = Date.parse('2027-01-02T03:00:00.000Z')
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => {
        tick += 5_000
        return new Date(tick)
      },
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-story-falsifier',
        prompt: 'Verify parser edge cases',
        mode: 'repo',
        workspaceMode: 'worktree',
        rootPath: root,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 8,
        maxConcurrent: 3,
      })

      const a0 = store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Lead',
        angle: 'Lead',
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
        specialization: 'falsifier',
        hypothesis: 'Falsify parser UTF-8 boundary',
        angle: 'Adversarial fuzz',
        profileName: 'claude-pro',
        harness: 'claude',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })
      const a2 = store.createAgent({
        id: 'a2',
        runId: run.id,
        parentId: 'a0',
        depth: 1,
        specialization: 'falsifier',
        hypothesis: 'Falsify streaming buffer',
        angle: 'Adversarial stream',
        profileName: 'codex-high',
        harness: 'codex',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      store.appendEvent({
        runId: run.id,
        agentId: 'a0',
        kind: 'children_spawned',
        payload: { parentId: 'a0', childIds: ['a1', 'a2'] },
      })

      // Real complete_branch shape: payload.falsification (NO falsificationVerdict), publish: false
      store.appendEvent({
        runId: run.id,
        agentId: 'a1',
        kind: 'branch_completed',
        payload: {
          callerAgentId: 'a1',
          parentAgentId: 'a0',
          targetAgentId: 'a1',
          completedAgentIds: ['a1'],
          summary: '[Falsification Verdict: FALSIFIED] Truncated surrogate pair panics decoder.',
          falsification: {
            verdict: 'FALSIFIED',
            repro_command: 'bun test parser.test.ts',
            evidence: 'RangeError at decode.ts:42',
          },
        },
      })

      // Falsifier completed with no verdict at all (ungrounded): must NOT emit Cohort settled
      store.appendEvent({
        runId: run.id,
        agentId: 'a2',
        kind: 'branch_completed',
        payload: {
          callerAgentId: 'a2',
          parentAgentId: 'a0',
          targetAgentId: 'a2',
          completedAgentIds: ['a2'],
          summary: 'Timed out before running fuzz harness.',
        },
      })

      // Duplicate #findings publish for a1 must still deduplicate to a single verdict beat
      store.postChannelMessage({
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: 'a1',
        senderLabel: 'a1',
        body: '[Falsification Verdict: FALSIFIED] Truncated surrogate pair panics decoder.',
        metadata: {
          specialization: 'falsifier',
          falsification: { verdict: 'FALSIFIED' },
        },
      })

      const workerById = new Map<string, AgentRecord>([
        [a0.id, a0],
        [a1.id, a1],
        [a2.id, a2],
      ])
      const beats = projectStoryBeatMessages({
        store,
        runId: run.id,
        workerById,
        rawFindingMessages: store.listChannelMessages(run.id, channels.findings.id),
        rawDeadEndMessages: store.listChannelMessages(run.id, channels.deadEnds.id),
        nowMs: tick + 5_000,
      })

      const texts = beats.map((b) => b.storyBeat?.text ?? b.body)
      expect(
        texts.filter((t) =>
          t.includes('a1 falsifier · FALSIFIED · Truncated surrogate pair panics decoder.'),
        ),
      ).toHaveLength(1)
      expect(texts.some((t) => t.includes('Cohort settled'))).toBe(false)
    } finally {
      store.close()
    }
  })

  it('formats chat error notices with exact #dead-ends, #findings, #global, and agent targets', () => {
    const base = {
      id: 950_000_001,
      error: new Error('Run no longer active'),
      isoNow: '2027-01-02T03:00:00.000Z',
      clockTime: '03:00',
    }
    const deadEndErr = buildChatErrorNoticeMessage({
      ...base,
      targetAgentId: null,
      command: 'dead_end',
    })
    expect(deadEndErr.channelKind).toBe('dead_ends')
    expect(deadEndErr.body).toContain('Could not send to #dead-ends:')

    const findingErr = buildChatErrorNoticeMessage({
      ...base,
      targetAgentId: null,
      command: 'finding',
    })
    expect(findingErr.channelKind).toBe('findings')
    expect(findingErr.body).toContain('Could not send to #findings:')

    const globalErr = buildChatErrorNoticeMessage({ ...base, targetAgentId: null })
    expect(globalErr.channelKind).toBe('global')
    expect(globalErr.body).toContain('Could not send to #global:')

    const leadErr = buildChatErrorNoticeMessage({ ...base, targetAgentId: 'a0' })
    expect(leadErr.channelKind).toBe('scoped')
    expect(leadErr.body).toContain('Could not send to a0:')

    const childErr = buildChatErrorNoticeMessage({ ...base, targetAgentId: 'a2' })
    expect(childErr.body).toContain('Could not send to @a2:')
  })
})
