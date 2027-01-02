import { afterEach, describe, expect, it } from 'vitest'
import { SprawlToolService } from '@/mcp/tool-service'
import {
  countWakeEligibleUnreadMessages,
  MessageRouter,
  wakeParentIfAllChildrenTerminal,
  type WakeRequest,
} from '@/orchestrator/router'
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

describe('MessageRouter', () => {
  it('never interrupts mid-turn, batches unread + direct prompts at turn boundary, and advances watermarks', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-router-1',
      prompt: 'test',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 4,
    })

    const a1 = store.createAgent({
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
    const a2 = store.createAgent({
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

    const wakes: WakeRequest[] = []
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => wakes.push(req),
    })

    // a1 is mid-turn; posting to #findings wakes sleeping a2 but NOT mid-turn a1
    router.markTurnStarted(a1.id)
    const finding = store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: a2.id,
      senderLabel: 'a2 (pi)',
      body: 'Breakthrough discovery X',
    })
    const woken = router.routeMessagePosted({
      channel: channels.findings,
      message: finding,
      senderAgentId: a2.id,
    })
    expect(woken).toEqual([])
    expect(wakes).toHaveLength(0)

    // Enqueue direct prompt for mid-turn a1 -> queued, does not interrupt
    router.enqueueDirectPrompt(a1.id, 'Verifier output snippet')
    expect(wakes).toHaveLength(0)
    expect(router.hasPendingWork(a1.id)).toBe(true)

    // Turn completes for a1 -> returns send_turn digest containing BOTH direct prompt and #findings
    const decision1 = router.onTurnComplete(a1.id)
    expect(decision1.action).toBe('send_turn')
    if (decision1.action === 'send_turn') {
      expect(decision1.message).toContain('Breakthrough discovery X')
      expect(decision1.message).toContain('Verifier output snippet')
      expect(decision1.unreadMessages).toHaveLength(1)
    }

    // Second turn completes with no new messages -> sleep (no duplicate delivery)
    router.markTurnStarted(a1.id)
    const decision2 = router.onTurnComplete(a1.id)
    expect(decision2.action).toBe('sleep')
  })

  it('wakes sleeping parent on child scoped channel & #findings, ignores #dead-ends, and yields slot on spawn_children', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-router-2',
      prompt: 'test',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 2,
    })

    const parent = store.createAgent({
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
    const childChannel = store.createScopedChannelForParent(run.id, parent.id)
    const child = store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: parent.id,
      depth: 1,
      hypothesis: 'CH1',
      angle: 'CA1',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/a1.1',
      scopedChannelId: childChannel.id,
    })

    const wakes: WakeRequest[] = []
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => wakes.push(req),
    })

    // Parent spawned children mid-turn -> must yield slot (sleep) at turn_complete even if unread exists
    router.markTurnStarted(parent.id)
    router.markSpawnedChildrenInTurn(parent.id)
    store.transitionAgentStatus(parent.id, 'sleeping')
    const question = store.postChannelMessage({
      runId: run.id,
      channelId: childChannel.id,
      senderAgentId: child.id,
      senderLabel: 'a1.1 (pi)',
      body: 'Need clarification on cache key',
    })
    expect(router.onTurnComplete(parent.id).action).toBe('sleep')

    // #dead-ends should NOT wake sleeping parent
    const deadEnd = store.postChannelMessage({
      runId: run.id,
      channelId: channels.deadEnds.id,
      senderAgentId: child.id,
      senderLabel: 'a1.1 (pi)',
      body: 'Approach Z failed',
    })
    expect(
      router.routeMessagePosted({
        channel: channels.deadEnds,
        message: deadEnd,
        senderAgentId: child.id,
      }),
    ).toEqual([])

    // Child question on scoped parent-children channel DOES wake sleeping parent
    const woken = router.routeMessagePosted({
      channel: childChannel,
      message: question,
      senderAgentId: child.id,
    })
    expect(woken).toEqual([parent.id])
    expect(wakes[0]?.agentId).toBe(parent.id)

    // Requeue helper restores turn digest at front on warm sendTurn failure
    router.requeueTurnMessage(parent.id, 'Recovered digest')
    const drained = router.drainWakeDigest(parent.id)
    expect(drained.action).toBe('send_turn')
    if (drained.action === 'send_turn') {
      expect(drained.message).toContain('Recovered digest')
      expect(drained.message).toContain('Need clarification on cache key')
    }
  })

  it('excludes #dead-ends from hasPendingWork and onTurnComplete while still delivering them passively on next real wake', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-router-dead-ends',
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
      status: 'running',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })
    const a2 = store.createAgent({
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

    const wakes: WakeRequest[] = []
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => wakes.push(req),
    })

    router.markTurnStarted(a1.id)
    store.postChannelMessage({
      runId: run.id,
      channelId: channels.deadEnds.id,
      senderAgentId: a2.id,
      senderLabel: 'a2 (pi)',
      body: 'Dead end: brute force OOMs',
    })

    // Unread #dead-ends alone must NOT count as pending wake work or trigger an extra turn
    expect(router.hasPendingWork(a1.id)).toBe(false)
    expect(router.onTurnComplete(a1.id)).toEqual({ action: 'sleep' })
    expect(wakes).toHaveLength(0)

    // Once a real wake-eligible message arrives (explicit @a1 on #findings), the passive #dead-ends message is included too
    store.transitionAgentStatus(a1.id, 'sleeping')
    const finding = store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: a2.id,
      senderLabel: 'a2 (pi)',
      body: '@a1 Breakthrough: use streaming index',
    })
    router.routeMessagePosted({
      channel: channels.findings,
      message: finding,
      senderAgentId: a2.id,
    })
    expect(wakes).toHaveLength(1)
    expect(router.hasPendingWork(a1.id)).toBe(true)

    const digest = router.drainWakeDigest(a1.id)
    expect(digest.action).toBe('send_turn')
    if (digest.action === 'send_turn') {
      expect(digest.message).toContain('Breakthrough: use streaming index')
      expect(digest.message).toContain('Dead end: brute force OOMs')
    }
  })

  it('excludes nonWake informational lifecycle notices from wake counts and unread digests while delivering real messages', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-router-nonwake',
      prompt: 'test nonWake notices',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
    })

    const a0 = store.createAgent({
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
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Child',
      angle: 'Sub',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })

    const wakes: WakeRequest[] = []
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => wakes.push(req),
    })

    // Informational proposal/Critic lifecycle notices marked nonWake: true must not trigger pending work
    // and routeMessagePosted must skip them without waking sleeping workers.
    const proposalNotice = store.postChannelMessage({
      runId: run.id,
      channelId: channels.rootScoped.id,
      senderAgentId: null,
      senderLabel: 'a0 (agy)',
      body: 'Submitted proposal prop-1 for Adversarial Critic review.',
      metadata: { kind: 'proposal_submitted', nonWake: true, proposalId: 'prop-1' },
    })
    const criticNotice = store.postChannelMessage({
      runId: run.id,
      channelId: channels.rootScoped.id,
      senderAgentId: null,
      senderLabel: 'critic (pi)',
      body: 'Critic requested revisions on prop-1.',
      metadata: { kind: 'critic_rejected', nonWake: true, proposalId: 'prop-1' },
    })
    const globalNotice = store.postChannelMessage({
      runId: run.id,
      channelId: channels.global.id,
      senderAgentId: null,
      senderLabel: 'critic (pi)',
      body: 'Informational global lifecycle notice.',
      metadata: { kind: 'critic_approved', nonWake: true, proposalId: 'prop-1' },
    })

    expect(
      router.routeMessagePosted({
        channel: channels.rootScoped,
        message: proposalNotice,
        senderAgentId: null,
      }),
    ).toEqual([])
    expect(
      router.routeMessagePosted({
        channel: channels.rootScoped,
        message: criticNotice,
        senderAgentId: null,
      }),
    ).toEqual([])
    expect(
      router.routeMessagePosted({
        channel: channels.global,
        message: globalNotice,
        senderAgentId: null,
      }),
    ).toEqual([])
    expect(wakes).toHaveLength(0)

    expect(router.hasPendingWork(a0.id)).toBe(false)
    expect(router.hasPendingWork(a1.id)).toBe(false)
    expect(router.drainWakeDigest(a1.id)).toEqual({ action: 'sleep' })

    // When a real direct prompt arrives for a0, watermarks advance past nonWake notices and
    // nonWake notices are omitted from the unread digest so a0 is not spammed with duplicates
    router.enqueueDirectPrompt(a0.id, 'Detailed Critic feedback for a0', {
      reason: 'critic_rejected',
      priority: 18,
    })
    expect(wakes).toHaveLength(1)
    expect(router.hasPendingWork(a0.id)).toBe(true)

    const digest = router.drainWakeDigest(a0.id)
    expect(digest.action).toBe('send_turn')
    if (digest.action === 'send_turn') {
      expect(digest.directPrompts).toEqual(['Detailed Critic feedback for a0'])
      expect(digest.unreadMessages).toEqual([])
      expect(digest.message).toContain('Detailed Critic feedback for a0')
      expect(digest.message).not.toContain('Submitted proposal prop-1')
    }
    expect(router.hasPendingWork(a0.id)).toBe(false)
  })

  it('enforces selective #findings anti-storm routing, targeted cross-branch wakeups, passive reads, and 100% tool-service parity', async () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-router-antistorm',
      prompt: 'Multi-branch selective wakeups',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 10,
      maxConcurrent: 6,
    })

    const a0 = store.createAgent({
      id: 'a0',
      runId: run.id,
      parentId: null,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Coord',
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
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Branch 1',
      angle: 'Angle 1',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })
    const a2 = store.createAgent({
      id: 'a2',
      runId: run.id,
      parentId: 'a0',
      depth: 1,
      hypothesis: 'Branch 2',
      angle: 'Angle 2',
      profileName: 'claude',
      harness: 'claude',
      status: 'sleeping',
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
      angle: 'SubA 1.1',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/a1.1',
      scopedChannelId: chA1.id,
    })
    const a12 = store.createAgent({
      id: 'a1.2',
      runId: run.id,
      parentId: a1.id,
      depth: 2,
      hypothesis: 'Sub 1.2',
      angle: 'SubA 1.2',
      profileName: 'codex',
      harness: 'codex',
      status: 'sleeping',
      workspacePath: '/tmp/a1.2',
      scopedChannelId: chA1.id,
    })
    const a21 = store.createAgent({
      id: 'a2.1',
      runId: run.id,
      parentId: a2.id,
      depth: 2,
      hypothesis: 'Sub 2.1',
      angle: 'SubA 2.1',
      profileName: 'agy',
      harness: 'agy',
      status: 'sleeping',
      workspacePath: '/tmp/a2.1',
      scopedChannelId: chA2.id,
    })
    const a22 = store.createAgent({
      id: 'a2.2',
      runId: run.id,
      parentId: a2.id,
      depth: 2,
      hypothesis: 'Sub 2.2',
      angle: 'SubA 2.2',
      profileName: 'claude',
      harness: 'claude',
      status: 'sleeping',
      workspacePath: '/tmp/a2.2',
      scopedChannelId: chA2.id,
    })

    const wakes: WakeRequest[] = []
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: (req) => wakes.push(req),
    })
    const service = new SprawlToolService({ store })

    // 1. Untargeted #findings from a1.1 wakes ONLY parent (a1) + a0; unrelated sleeping sibling/cousins stay asleep
    const plainRes = await service.postMessage(
      { runId: run.id, agentId: a11.id },
      { channel: 'findings', body: 'Measured 38% reduction in L2 cache misses' },
    )
    const plainWoken = router.routeMessagePosted({
      channel: channels.findings,
      message: plainRes.message,
      senderAgentId: a11.id,
    })
    expect(plainRes.wakeCandidateAgentIds.toSorted()).toEqual(['a0', 'a1'])
    expect(plainWoken.toSorted()).toEqual(plainRes.wakeCandidateAgentIds.toSorted())
    expect(countWakeEligibleUnreadMessages(store, a0.id)).toBe(1)
    expect(countWakeEligibleUnreadMessages(store, a1.id)).toBe(1)
    expect(countWakeEligibleUnreadMessages(store, a12.id)).toBe(0)
    expect(countWakeEligibleUnreadMessages(store, a2.id)).toBe(0)
    expect(countWakeEligibleUnreadMessages(store, a21.id)).toBe(0)
    expect(countWakeEligibleUnreadMessages(store, a22.id)).toBe(0)
    expect(router.hasPendingWork(a21.id)).toBe(false)
    expect(router.drainWakeDigest(a21.id)).toEqual({ action: 'sleep' })

    // 2. Explicit to: ['a2.1'] on #findings wakes a0 + parent a1 + targeted cousin a2.1 without waking a1.2, a2, a2.2
    const targetedRes = await service.postMessage(
      { runId: run.id, agentId: a11.id },
      {
        channel: 'findings',
        to: ['a2.1'],
        body: 'Can you verify this layout matches your decoder?',
      },
    )
    expect(targetedRes.message.metadata).toEqual({
      mentions: ['a2.1'],
      wakeTargets: ['a2.1'],
    })
    const targetedWoken = router.routeMessagePosted({
      channel: channels.findings,
      message: targetedRes.message,
      senderAgentId: a11.id,
    })
    expect(targetedRes.wakeCandidateAgentIds.toSorted()).toEqual(['a0', 'a1', 'a2.1'])
    expect(targetedWoken.toSorted()).toEqual(targetedRes.wakeCandidateAgentIds.toSorted())
    expect(countWakeEligibleUnreadMessages(store, a21.id)).toBe(1)
    expect(countWakeEligibleUnreadMessages(store, a22.id)).toBe(0)

    // When a2.1 drains its wake digest, it ALSO receives the earlier passive #findings message!
    const a21Digest = router.drainWakeDigest(a21.id)
    expect(a21Digest.action).toBe('send_turn')
    if (a21Digest.action === 'send_turn') {
      expect(a21Digest.message).toContain('Measured 38% reduction in L2 cache misses')
      expect(a21Digest.message).toContain('Can you verify this layout matches your decoder?')
    }
    expect(countWakeEligibleUnreadMessages(store, a21.id)).toBe(0)

    // 3. Cross-branch @a2.1 on scoped #cohort-a1 (unsubscribed by a2.1) bridges via enqueueDirectPrompt
    const crossRes = await service.postMessage(
      { runId: run.id, agentId: a11.id },
      {
        channel: 'scoped',
        body: 'Quick cross-branch check with @a2.1 on framing header',
      },
    )
    const crossWoken = router.routeMessagePosted({
      channel: chA1,
      message: crossRes.message,
      senderAgentId: a11.id,
    })
    // Wakes subscribed cohort members (a1, a1.2) + bridged unsubscribed target a2.1 (NOT a0, a2, a2.2)
    expect(crossRes.wakeCandidateAgentIds.toSorted()).toEqual(['a1', 'a1.2', 'a2.1'])
    expect(crossWoken.toSorted()).toEqual(crossRes.wakeCandidateAgentIds.toSorted())
    expect(router.hasPendingDirectPrompts(a21.id)).toBe(true)

    // Replaying routeMessagePosted is idempotent (does not duplicate bridged prompt)
    expect(
      router.routeMessagePosted({
        channel: chA1,
        message: crossRes.message,
        senderAgentId: a11.id,
      }),
    ).toEqual(['a1', 'a1.2'])

    const bridgedDigest = router.drainWakeDigest(a21.id)
    expect(bridgedDigest.action).toBe('send_turn')
    if (bridgedDigest.action === 'send_turn') {
      expect(bridgedDigest.directPrompts).toHaveLength(1)
      expect(bridgedDigest.directPrompts[0]).toContain('#cohort-a1')
      expect(bridgedDigest.directPrompts[0]).toContain('framing header')
    }
    // Watermark on #cohort-a1 was advanced for a2.1 upon consuming bridged prompt
    expect(store.getMessageReadWatermark(a21.id, chA1.id)).toBe(crossRes.message.id)

    // 4. @all / to: ['all'] on #findings broadcasts wakeups to all sleeping workers
    const broadcastRes = await service.postMessage(
      { runId: run.id, agentId: a11.id },
      { channel: 'findings', body: '@all switch to v2 protocol header immediately' },
    )
    expect(broadcastRes.message.metadata).toEqual({
      mentions: ['all'],
      wakeAll: true,
    })
    const broadcastWoken = router.routeMessagePosted({
      channel: channels.findings,
      message: broadcastRes.message,
      senderAgentId: a11.id,
    })
    expect(broadcastRes.wakeCandidateAgentIds.toSorted()).toEqual([
      'a0',
      'a1',
      'a1.2',
      'a2',
      'a2.1',
      'a2.2',
    ])
    expect(broadcastWoken.toSorted()).toEqual(broadcastRes.wakeCandidateAgentIds.toSorted())

    // 5. #dead-ends with @a2.1 still never wakes anyone
    const deadRes = await service.postMessage(
      { runId: run.id, agentId: a11.id },
      { channel: 'dead-ends', to: ['a2.1'], body: '@a2.1 approach X failed' },
    )
    expect(deadRes.wakeCandidateAgentIds).toEqual([])
    expect(
      router.routeMessagePosted({
        channel: channels.deadEnds,
        message: deadRes.message,
        senderAgentId: a11.id,
      }),
    ).toEqual([])
    expect(router.shouldChannelWakeAgent(a21, channels.deadEnds, deadRes.message)).toBe(false)
  })

  it('advances SQLite watermarks for dropped bridged cross-branch mentions on clearPendingDirectPrompts so interrupts leave no phantom @ badges', async () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-router-interrupt-bridge',
      prompt: 'Interrupt cleanup for bridged cross-branch mentions',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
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
      status: 'running',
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
      status: 'sleeping',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })
    const chA1 = store.createScopedChannelForParent(run.id, a1.id)
    const a11 = store.createAgent({
      id: 'a1.1',
      runId: run.id,
      parentId: a1.id,
      depth: 2,
      hypothesis: 'Sub 1.1',
      angle: 'S1.1',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/a1.1',
      scopedChannelId: chA1.id,
    })

    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    router.markTurnStarted(a0.id)

    // a1.1 mentions @lead on #cohort-a1 (a0 is not subscribed to #cohort-a1)
    const msg = store.postChannelMessage({
      runId: run.id,
      channelId: chA1.id,
      senderAgentId: a11.id,
      senderLabel: 'a1.1 (pi)',
      body: '@lead check invariant in cohort-a1',
      metadata: { mentions: ['lead'], wakeTargets: ['a0'] },
    })
    router.routeMessagePosted({ channel: chA1, message: msg, senderAgentId: a11.id })

    expect(router.hasPendingDirectPrompts(a0.id)).toBe(true)
    expect(store.countUnreadMentionsForAgents(run.id, [a0.id]).get(a0.id)).toBe(1)

    // User interrupts a0 -> clearPendingDirectPrompts discards bridged prompt AND clears watermark
    router.clearPendingDirectPrompts(a0.id)

    expect(router.hasPendingDirectPrompts(a0.id)).toBe(false)
    expect(store.getMessageReadWatermark(a0.id, chA1.id)).toBe(msg.id)
    expect(store.countUnreadMentionsForAgents(run.id, [a0.id]).get(a0.id)).toBeUndefined()

    // Re-hydrating on a fresh router does not resurrect the interrupted prompt
    const freshRouter = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    expect(freshRouter.rehydrateUnreadCrossBranchMentions()).toEqual([])
  })

  it('includes unread cross-branch scoped mentions in countWakeEligibleUnreadMessages and delivers unbridged SQLite mentions on turn boundary', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-router-cross-unread-count',
      prompt: 'Cross-branch unread count & delivery',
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
      status: 'sleeping',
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
      status: 'sleeping',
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
      status: 'running',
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

    // Post directly to #cohort-a1 (simulating sprawl-ctl write before routeMessagePosted)
    const crossMsg = store.postChannelMessage({
      runId: run.id,
      channelId: chA1.id,
      senderAgentId: a11.id,
      senderLabel: 'a1.1 (pi)',
      body: 'Need @a2.1 and @lead to cross-check hash seed',
      metadata: { mentions: ['a2.1', 'lead'], wakeTargets: ['a2.1', 'a0'] },
    })

    // Both unsubscribed targets see the unread cross-branch mention via countWakeEligibleUnreadMessages
    expect(countWakeEligibleUnreadMessages(store, a21.id)).toBe(1)
    expect(countWakeEligibleUnreadMessages(store, a0.id)).toBe(1)
    expect(countWakeEligibleUnreadMessages(store, a2.id)).toBe(0)

    // Even without routeMessagePosted, router.hasPendingWork & drainWakeDigest bridge, deliver, and watermark cleanly
    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    expect(router.hasPendingWork(a21.id)).toBe(true)
    const digest = router.drainWakeDigest(a21.id)
    expect(digest.action).toBe('send_turn')
    if (digest.action === 'send_turn') {
      expect(digest.directPrompts).toHaveLength(1)
      expect(digest.directPrompts[0]).toContain('cross-check hash seed')
    }
    expect(store.getMessageReadWatermark(a21.id, chA1.id)).toBe(crossMsg.id)
    expect(countWakeEligibleUnreadMessages(store, a21.id)).toBe(0)
    expect(router.hasPendingWork(a21.id)).toBe(false)
  })

  it('excludes folded chatter from wake digests and appends subtle compaction hint for a0 when #findings crosses threshold', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-router-fold-and-hint',
      prompt: 'Folded digest filtering & compaction hint',
      mode: 'non-repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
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
      hypothesis: 'Worker 1',
      angle: 'W1',
      profileName: 'pi',
      harness: 'pi',
      status: 'running',
      workspacePath: '/tmp/a1',
      scopedChannelId: channels.rootScoped.id,
    })

    // Folded raw chatter should not trigger wakeups or appear in a0's wake digest
    const rawMsg = store.postChannelMessage({
      runId: run.id,
      channelId: channels.rootScoped.id,
      senderAgentId: a1.id,
      senderLabel: 'a1 (pi)',
      body: 'Noisy raw intermediate log line',
      metadata: { foldedChildId: 'a1' },
    })
    expect(countWakeEligibleUnreadMessages(store, a0.id)).toBe(0)
    expect(rawMsg.metadata?.['foldedChildId']).toBe('a1')

    // Post 13 findings to cross the compaction entry threshold (> 12)
    let lastFindingId = 0
    for (let i = 1; i <= 13; i += 1) {
      const posted = store.postChannelMessage({
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: a1.id,
        senderLabel: 'a1 (pi)',
        body: `Verified finding #${String(i)}`,
      })
      lastFindingId = posted.id
    }

    const router = new MessageRouter({ store, runId: run.id, onWakeAgent: () => {} })
    const digest = router.drainWakeDigest(a0.id)
    expect(digest.action).toBe('send_turn')
    if (digest.action === 'send_turn') {
      expect(digest.message).not.toContain('Noisy raw intermediate log line')
      expect(digest.message).toContain('Compaction hint:')
      expect(digest.message).toContain(`supersedesUpToMessageId: ${String(lastFindingId)}`)
    }
  })

  it('prompts Cohort 2 vs Verify & Deliver on all-children-completed wake when budget >= 2, and injects Lead-only delegation nudges', () => {
    const store = createTestStore()
    const { run, channels } = store.createRun({
      id: 'run-router-eng60',
      prompt: 'Multi-phase build',
      mode: 'repo',
      rootPath: '/tmp/test',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 6,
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
    const a1 = store.createAgent({
      id: 'a1',
      runId: run.id,
      parentId: a0.id,
      depth: 1,
      hypothesis: 'Research',
      angle: 'Diagnose',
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
      hypothesis: 'Worker',
      angle: 'Build',
      profileName: 'pi',
      harness: 'pi',
      status: 'sleeping',
      workspacePath: '/tmp/a2',
      scopedChannelId: channels.rootScoped.id,
    })

    let nudgeConsumedCount = 0
    const router = new MessageRouter({
      store,
      runId: run.id,
      onWakeAgent: () => {},
      consumeLeadDelegationNudge: () => {
        nudgeConsumedCount += 1
        return 'Delegation Check: 0/4 worker slots are active.'
      },
    })

    // Non-lead child a2 never triggers consumeLeadDelegationNudge
    router.enqueueDirectPrompt(a2.id, 'Child steering message')
    const childDigest = router.drainWakeDigest(a2.id)
    expect(childDigest.action).toBe('send_turn')
    if (childDigest.action === 'send_turn') {
      expect(childDigest.message).not.toContain('Delegation Check:')
    }
    expect(nudgeConsumedCount).toBe(0)

    // Complete a2 so all children under a0 are terminal (only a0 live -> remaining budget = 6 - 1 = 5 >= 2)
    store.transitionAgentStatus(a2.id, 'completed')
    const notified = new Set<string>()
    expect(
      wakeParentIfAllChildrenTerminal({
        store,
        router,
        parent: a0,
        notifiedAllChildrenDoneParents: notified,
      }),
    ).toBe(true)

    const leadDigest = router.drainWakeDigest(a0.id)
    expect(leadDigest.action).toBe('send_turn')
    if (leadDigest.action === 'send_turn') {
      expect(leadDigest.message).toContain(`All child branches under \`${a0.id}\` have finished`)
      expect(leadDigest.message).toContain('5 agent budget remaining')
      expect(leadDigest.message).toContain('Next Cohort (Build / Compete / Falsify / Synthesize)')
      expect(leadDigest.message).toContain('propose_solution({ summary, source_agent_id })')
      expect(leadDigest.message).toContain('Delegation Check: 0/4 worker slots are active.')
    }
    expect(nudgeConsumedCount).toBe(1)

    // When remaining live budget drops < 2 (maxAgents = 2 with 1 live agent a0 -> 1 left), skip Cohort 2 push
    store.updateRunConfig(run.id, { maxAgents: 2 })
    notified.clear()
    expect(
      wakeParentIfAllChildrenTerminal({
        store,
        router,
        parent: a0,
        notifiedAllChildrenDoneParents: notified,
      }),
    ).toBe(true)
    const lowBudgetDigest = router.drainWakeDigest(a0.id)
    expect(lowBudgetDigest.action).toBe('send_turn')
    if (lowBudgetDigest.action === 'send_turn') {
      expect(lowBudgetDigest.message).not.toContain(
        'Next Cohort (Build / Compete / Falsify / Synthesize)',
      )
      expect(lowBudgetDigest.message).toContain('propose_solution({ summary, source_agent_id })')
    }
    expect(a1.id).toBe('a1')
  })
})
