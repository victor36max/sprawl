import { describe, expect, it } from 'vitest'
import { createAgent } from '@/store/agent-repo'
import {
  advanceMessageReadWatermark,
  countUnreadMentionsForAgents,
  countUnreadMessages,
  createScopedChannelForParent,
  getChannelByName,
  getChannelsByRun,
  getMessageReadWatermark,
  getSubscribedChannelsForAgent,
  listChannelMessages,
  listUnreadChannelMessages,
  listUnreadCrossBranchMentions,
  markChannelMessagesFolded,
  postMessage,
  readMessages,
  setChannelOwner,
} from '@/store/channel-message-repo'
import { openDatabase } from '@/store/database'
import {
  findLatestFindingsCheckpoint,
  selectFindingsForPromptContext,
} from '@/store/findings-checkpoint'
import { createRunWithDefaultChannels } from '@/store/run-repo'
import { DEFAULT_CHANNEL_NAMES, StoreNotFoundError, StoreValidationError } from '@/store/types'

function setupRunWithCohort() {
  const db = openDatabase(':memory:')
  let ms = 0
  const clock = () => new Date(Date.UTC(2026, 11, 30, 15, 0, 0, (ms += 10)))

  const { run, channels } = createRunWithDefaultChannels(
    db,
    {
      id: 'run-msg',
      prompt: 'Message board test',
      mode: 'non-repo',
      rootPath: '/work',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 4,
    },
    clock,
  )

  const parent = createAgent(
    db,
    {
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy-high',
      harness: 'agy',
      workspacePath: '/sb/a1',
      scopedChannelId: channels.rootScoped.id,
    },
    clock,
  )

  const sibling = createAgent(
    db,
    {
      id: 'a2',
      runId: run.id,
      depth: 0,
      hypothesis: 'H2',
      angle: 'A2',
      profileName: 'pi-default',
      harness: 'pi',
      workspacePath: '/sb/a2',
      scopedChannelId: channels.rootScoped.id,
    },
    clock,
  )

  const childChannel = createScopedChannelForParent(db, run.id, parent.id, undefined, clock)
  const child = createAgent(
    db,
    {
      id: 'a1.1',
      runId: run.id,
      parentId: parent.id,
      depth: 1,
      hypothesis: 'H1.1',
      angle: 'A1.1',
      profileName: 'pi-default',
      harness: 'pi',
      workspacePath: '/sb/a1.1',
      scopedChannelId: childChannel.id,
    },
    clock,
  )

  return { db, clock, run, channels, parent, sibling, child, childChannel }
}

describe('channel and message repository: subscriptions and atomic watermarks', () => {
  it('routes scoped + parent-children + global channels cleanly without leaking unrelated cohorts', () => {
    const { db, run, channels, parent, sibling, child, childChannel } = setupRunWithCohort()
    try {
      expect(getChannelByName(db, run.id, DEFAULT_CHANNEL_NAMES.findings)?.id).toBe(
        channels.findings.id,
      )
      expect(getChannelsByRun(db, run.id, 'scoped')).toHaveLength(2)

      // Parent subscribes to rootScoped + its own childChannel + 3 globals = 5
      expect(
        getSubscribedChannelsForAgent(db, parent.id)
          .map((c) => c.id)
          .toSorted(),
      ).toEqual(
        [
          channels.findings.id,
          channels.deadEnds.id,
          channels.global.id,
          channels.rootScoped.id,
          childChannel.id,
        ].toSorted(),
      )

      // Sibling does NOT subscribe to parent's childChannel = 4
      expect(
        getSubscribedChannelsForAgent(db, sibling.id)
          .map((c) => c.id)
          .toSorted(),
      ).toEqual(
        [
          channels.findings.id,
          channels.deadEnds.id,
          channels.global.id,
          channels.rootScoped.id,
        ].toSorted(),
      )

      // Child subscribes to childChannel + 3 globals (NOT rootScoped) = 4
      expect(
        getSubscribedChannelsForAgent(db, child.id)
          .map((c) => c.id)
          .toSorted(),
      ).toEqual(
        [
          channels.findings.id,
          channels.deadEnds.id,
          channels.global.id,
          childChannel.id,
        ].toSorted(),
      )
    } finally {
      db.close()
    }
  })

  it('delivers unread messages atomically without double-delivery or skipping earlier unread posts', () => {
    const { db, clock, run, channels, parent, sibling, child, childChannel } = setupRunWithCohort()
    try {
      // Parent posts m1 on #findings (parent is caught up -> watermark advances immediately to m1)
      const m1 = postMessage(
        db,
        {
          runId: run.id,
          channelId: channels.findings.id,
          senderAgentId: parent.id,
          senderLabel: 'a1',
          body: 'Found bottleneck in parser',
          metadata: { latencyMs: 42 },
        },
        clock,
      )
      expect(m1.metadata).toEqual({ latencyMs: 42 })
      expect(getMessageReadWatermark(db, parent.id, channels.findings.id)).toBe(m1.id)
      expect(countUnreadMessages(db, parent.id)).toBe(0)
      expect(countUnreadMessages(db, sibling.id)).toBe(1)

      // Sibling posts m2 on #findings BEFORE reading m1:
      // sibling's watermark must NOT jump past m1, or sibling would miss m1!
      const m2 = postMessage(
        db,
        {
          runId: run.id,
          channelId: channels.findings.id,
          senderAgentId: sibling.id,
          senderLabel: 'a2',
          body: 'Testing arena allocator',
        },
        clock,
      )
      expect(getMessageReadWatermark(db, sibling.id, channels.findings.id)).toBe(0)
      expect(countUnreadMessages(db, sibling.id)).toBe(1)

      // Human posts m3 on #global (senderAgentId = null)
      const m3 = postMessage(
        db,
        {
          runId: run.id,
          channelId: channels.global.id,
          senderLabel: 'human',
          body: 'Prioritize memory footprint',
        },
        clock,
      )

      // Child posts m4 in childChannel (only visible to parent, not sibling)
      const m4 = postMessage(
        db,
        {
          runId: run.id,
          channelId: childChannel.id,
          senderAgentId: child.id,
          senderLabel: 'a1.1',
          body: 'Need clarification on target benchmark',
        },
        clock,
      )

      // Sibling reads unread messages with limit=1 pagination across channels
      const page1 = readMessages(db, { agentId: sibling.id, unreadOnly: true, limit: 1 })
      expect(page1.messages.map((m) => m.id)).toEqual([m1.id])
      expect(page1.watermarks[channels.findings.id]).toBe(m1.id)
      expect(page1.watermarks[channels.global.id]).toBe(0)

      // Next unread read returns m3 (skipping sibling's own m2) and advances findings watermark past m2
      const page2 = readMessages(db, { agentId: sibling.id, unreadOnly: true, limit: 5 })
      expect(page2.messages.map((m) => m.id)).toEqual([m3.id])
      expect(page2.watermarks[channels.findings.id]).toBe(m2.id)
      expect(page2.watermarks[channels.global.id]).toBe(m3.id)

      // Subsequent unread read returns empty (zero double-delivery)
      const page3 = readMessages(db, { agentId: sibling.id, unreadOnly: true })
      expect(page3.messages).toEqual([])
      expect(countUnreadMessages(db, sibling.id)).toBe(0)

      // Full history read (unreadOnly: false) returns m1 + m2 on #findings without losing watermarks
      const history = readMessages(db, {
        agentId: sibling.id,
        channelId: channels.findings.id,
        unreadOnly: false,
      })
      expect(history.messages.map((m) => m.id)).toEqual([m1.id, m2.id])

      // Parent receives m2 (#findings), m3 (#global), and m4 (childChannel), not its own m1
      const parentRead = readMessages(db, { agentId: parent.id })
      expect(parentRead.messages.map((m) => m.id)).toEqual([m2.id, m3.id, m4.id])
      expect(readMessages(db, { agentId: parent.id }).messages).toEqual([])

      // Watermarks are strictly monotonic and never regress
      const wm = advanceMessageReadWatermark(db, parent.id, channels.findings.id, 0)
      expect(wm.lastReadMessageId).toBe(m2.id)

      // listChannelMessages returns full ordered history with parsed metadata and run scoping
      const allFindings = listChannelMessages(db, run.id, channels.findings.id)
      expect(allFindings.map((m) => m.id)).toEqual([m1.id, m2.id])
      expect(allFindings[0]?.metadata).toEqual({ latencyMs: 42 })
      expect(listChannelMessages(db, 'other-run', channels.findings.id)).toEqual([])
      expect(listChannelMessages(db, run.id, channels.deadEnds.id)).toEqual([])
    } finally {
      db.close()
    }
  })

  it('validates message/channel inputs and cross-run isolation', () => {
    const { db, run, channels, parent } = setupRunWithCohort()
    try {
      expect(() =>
        postMessage(db, {
          runId: run.id,
          channelId: channels.findings.id,
          senderLabel: ' ',
          body: 'hi',
        }),
      ).toThrow(StoreValidationError)

      expect(() =>
        postMessage(db, {
          runId: run.id,
          channelId: channels.findings.id,
          senderLabel: 'a1',
          body: '',
        }),
      ).toThrow(StoreValidationError)

      expect(() =>
        postMessage(db, {
          runId: run.id,
          channelId: 'missing-channel',
          senderLabel: 'a1',
          body: 'hi',
        }),
      ).toThrow(StoreNotFoundError)

      expect(() => readMessages(db, { agentId: parent.id, limit: 0 })).toThrow(StoreValidationError)
      expect(() => advanceMessageReadWatermark(db, parent.id, channels.findings.id, -5)).toThrow(
        StoreValidationError,
      )

      // setChannelOwner assigns & clears owner and validates missing/cross-run targets
      expect(channels.rootScoped.ownerAgentId).toBeNull()
      const owned = setChannelOwner(db, channels.rootScoped.id, parent.id)
      expect(owned.ownerAgentId).toBe(parent.id)
      const cleared = setChannelOwner(db, channels.rootScoped.id, null)
      expect(cleared.ownerAgentId).toBeNull()
      expect(() => setChannelOwner(db, 'missing-channel', parent.id)).toThrow(StoreNotFoundError)
      expect(() => setChannelOwner(db, channels.rootScoped.id, 'missing-agent')).toThrow(
        StoreNotFoundError,
      )
    } finally {
      db.close()
    }
  })

  it('lists unread subscribed messages without advancing watermarks and counts unread explicit mentions across channels', () => {
    const { db, run, channels, parent, sibling, child } = setupRunWithCohort()
    try {
      const m1 = postMessage(db, {
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: parent.id,
        senderLabel: 'a1',
        body: 'Ping @a2 on #findings',
        metadata: { mentions: [sibling.id], wakeTargets: [sibling.id] },
      })
      postMessage(db, {
        runId: run.id,
        channelId: channels.deadEnds.id,
        senderAgentId: parent.id,
        senderLabel: 'a1',
        body: 'Dead end @a2 should not count',
        metadata: { mentions: [sibling.id], wakeTargets: [sibling.id] },
      })
      postMessage(db, {
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: parent.id,
        senderLabel: 'a1',
        body: 'Informational notice for @a2',
        metadata: { mentions: [sibling.id], wakeTargets: [sibling.id], nonWake: true },
      })
      const mCross = postMessage(db, {
        runId: run.id,
        channelId: channels.rootScoped.id,
        senderAgentId: sibling.id,
        senderLabel: 'a2',
        body: 'Cross-branch ping @a1.1',
        metadata: { mentions: [child.id], wakeTargets: [child.id] },
      })

      const unread = listUnreadChannelMessages(db, sibling.id, {
        excludeDeadEnds: true,
        excludeNonWake: true,
      })
      expect(unread.map((entry) => entry.message.id)).toEqual([m1.id])
      // Watermark was NOT advanced by listUnreadChannelMessages
      expect(getMessageReadWatermark(db, sibling.id, channels.findings.id)).toBe(0)

      const counts = countUnreadMentionsForAgents(db, run.id, [sibling.id, child.id, parent.id])
      expect(counts.get(sibling.id)).toBe(1)
      expect(counts.get(child.id)).toBe(1)
      expect(counts.get(parent.id)).toBeUndefined()

      // listUnreadCrossBranchMentions supports both run-wide and agentId-filtered scans
      const allCross = listUnreadCrossBranchMentions(db, run.id)
      expect(allCross.map((entry) => `${entry.targetAgentId}:${String(entry.message.id)}`)).toEqual(
        [`${child.id}:${String(mCross.id)}`],
      )
      expect(listUnreadCrossBranchMentions(db, run.id, { agentId: child.id })).toHaveLength(1)
      expect(listUnreadCrossBranchMentions(db, run.id, { agentId: sibling.id })).toEqual([])

      // human_follow_up (nonWake) and single-agent human_steer mentioning @a1.1 in prose never create
      // phantom unread badges or cross-branch wake entries for a1.1
      postMessage(db, {
        runId: run.id,
        channelId: channels.rootScoped.id,
        senderAgentId: null,
        senderLabel: 'human',
        body: 'Follow-up referencing @a1.1 in prose',
        metadata: { kind: 'human_follow_up', targetAgentId: parent.id, nonWake: true },
      })
      postMessage(db, {
        runId: run.id,
        channelId: channels.rootScoped.id,
        senderAgentId: null,
        senderLabel: 'human',
        body: 'Private steer for a1 mentioning @a1.1 in prose',
        metadata: {
          kind: 'human_steer',
          scope: 'agent',
          targetAgentId: parent.id,
          wakeTargets: [parent.id],
        },
      })
      const countsWithHumanMsgs = countUnreadMentionsForAgents(db, run.id, [
        sibling.id,
        child.id,
        parent.id,
      ])
      expect(countsWithHumanMsgs.get(child.id)).toBe(1) // still only mCross
      expect(countsWithHumanMsgs.get(parent.id)).toBe(1) // single-agent human_steer targeting parent
      expect(listUnreadCrossBranchMentions(db, run.id, { agentId: child.id })).toHaveLength(1)

      // Reading messages clears sibling's unread mention; advancing bridged watermark clears child's
      readMessages(db, { agentId: sibling.id, unreadOnly: true })
      readMessages(db, { agentId: parent.id, unreadOnly: true })
      advanceMessageReadWatermark(db, child.id, channels.rootScoped.id, mCross.id)
      const afterCounts = countUnreadMentionsForAgents(db, run.id, [
        sibling.id,
        child.id,
        parent.id,
      ])
      expect(afterCounts.size).toBe(0)
      expect(listUnreadCrossBranchMentions(db, run.id)).toEqual([])
    } finally {
      db.close()
    }
  })

  it('marks raw chatter as folded while preserving immutable history and queries latest findings_checkpoint + delta', () => {
    const db = openDatabase(':memory:')
    try {
      const { run, channels } = createRunWithDefaultChannels(db, {
        id: 'run-fold-cp-repo',
        prompt: 'Test folding and checkpoints in SQLite',
        mode: 'non-repo',
        rootPath: '/tmp/repo',
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 3,
      })

      const a0 = createAgent(db, {
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Lead',
        angle: 'Coord',
        profileName: 'agy',
        harness: 'agy',
        status: 'sleeping',
        workspacePath: '/tmp/a0',
        scopedChannelId: channels.rootScoped.id,
      })
      setChannelOwner(db, channels.rootScoped.id, a0.id)

      const a1 = createAgent(db, {
        id: 'a1',
        runId: run.id,
        parentId: a0.id,
        depth: 1,
        hypothesis: 'Worker 1',
        angle: 'Angle 1',
        profileName: 'pi',
        harness: 'pi',
        status: 'running',
        workspacePath: '/tmp/a1',
        scopedChannelId: channels.rootScoped.id,
      })

      const rawMsg = postMessage(db, {
        runId: run.id,
        channelId: channels.rootScoped.id,
        senderAgentId: a1.id,
        senderLabel: 'a1 (pi)',
        body: 'Intermediate debug chatter',
        metadata: { tag: 'wip' },
      })
      const foldMsg = postMessage(db, {
        runId: run.id,
        channelId: channels.rootScoped.id,
        senderAgentId: a1.id,
        senderLabel: 'a1 (pi)',
        body: '[Branch Fold] a1 (completed)',
        metadata: { kind: 'branch_fold', targetAgentId: a1.id },
      })

      const foldedIds = markChannelMessagesFolded(db, {
        runId: run.id,
        foldedChildId: a1.id,
        foldedByMessageId: foldMsg.id,
        channelIds: [channels.rootScoped.id],
        senderAgentIds: [a1.id],
        beforeMessageId: foldMsg.id,
      })
      expect(foldedIds).toEqual([rawMsg.id])

      // Immutable history stays intact with preserved existing metadata
      const allScoped = listChannelMessages(db, run.id, channels.rootScoped.id)
      expect(allScoped).toHaveLength(2)
      expect(allScoped[0]?.metadata).toEqual({
        tag: 'wip',
        foldedChildId: a1.id,
        foldedByMessageId: foldMsg.id,
      })
      expect(allScoped[1]?.metadata?.['foldedChildId']).toBeUndefined()

      // excludeFolded filters folded chatter out of unread wake scans
      const unreadWithoutFolded = listUnreadChannelMessages(db, a0.id, { excludeFolded: true })
      expect(unreadWithoutFolded.map((entry) => entry.message.id)).toEqual([foldMsg.id])

      // Findings checkpoint queries
      const f1 = postMessage(db, {
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: a1.id,
        senderLabel: 'a1 (pi)',
        body: 'Early breakthrough #1',
      })
      const f2 = postMessage(db, {
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: a1.id,
        senderLabel: 'a1 (pi)',
        body: 'Early breakthrough #2',
      })
      const cp = postMessage(db, {
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: a0.id,
        senderLabel: 'a0 (agy)',
        body: 'Checkpoint covering #1 and #2',
        metadata: {
          kind: 'findings_checkpoint',
          supersedesUpToMessageId: f2.id,
          nonWake: true,
        },
      })
      const f3 = postMessage(db, {
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: a1.id,
        senderLabel: 'a1 (pi)',
        body: 'Post-checkpoint finding #3',
      })

      const allFindings = listChannelMessages(db, run.id, channels.findings.id)
      expect(findLatestFindingsCheckpoint(allFindings)?.id).toBe(cp.id)
      const compacted = selectFindingsForPromptContext(allFindings)
      expect(compacted.checkpoint?.id).toBe(cp.id)
      expect(compacted.deltaFindings.map((m) => m.id)).toEqual([f3.id])
      expect(allFindings.map((m) => m.id)).toEqual([f1.id, f2.id, cp.id, f3.id])
    } finally {
      db.close()
    }
  })
})
