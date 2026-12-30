import { afterEach, describe, expect, it } from 'vitest'
import { MessageRouter, type WakeRequest } from '@/orchestrator/router'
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

    // Once a real wake-eligible message arrives, the passive #dead-ends message is included too
    store.transitionAgentStatus(a1.id, 'sleeping')
    const finding = store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: a2.id,
      senderLabel: 'a2 (pi)',
      body: 'Breakthrough: use streaming index',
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
})
