import { describe, expect, it } from 'vitest'
import {
  buildRunAddressingContext,
  extractMessageWakeTargeting,
  findMentionMatchesInText,
  isAgentSubscribedToChannel,
  mergeAddressingMetadata,
  parseMentionsFromBody,
  resolveMessageAddressing,
  shouldChannelMessageWakeAgent,
} from '@/store/mentions'
import type { AgentRecord, ChannelRecord, MessageRecord } from '@/store/types'

function makeAgent(overrides: Partial<AgentRecord> & Pick<AgentRecord, 'id'>): AgentRecord {
  return {
    runId: 'run-1',
    parentId: null,
    depth: 0,
    role: 'worker',
    specialization: null,
    turnBudget: null,
    hypothesis: 'H',
    angle: 'A',
    profileName: 'pi',
    harness: 'pi',
    model: null,
    status: 'sleeping',
    cliSessionId: null,
    workspacePath: '/tmp/ws',
    scopedChannelId: 'ch-root',
    turnCount: 0,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    lastActivityAt: '2027-01-01T00:00:00.000Z',
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('store/mentions', () => {
  it('parses @agentId, @all, @parent, @lead tokens while ignoring emails, scoped packages, and unknown decorators', () => {
    const known = new Set(['a0', 'a1', 'a2.1', 'worker-custom'])
    const text =
      'Hey @a2.1, check with @worker-custom and @all! Ignore foo@a1.com, @earendil-works/pi-tui, and @deprecated. Also ping (@parent) and @lead.'
    const matches = findMentionMatchesInText(text, known)
    expect(matches.map((m) => m.token)).toEqual(['a2.1', 'worker-custom', 'all', 'parent', 'lead'])
    expect(matches.map((m) => m.raw)).toEqual([
      '@a2.1',
      '@worker-custom',
      '@all',
      '@parent',
      '@lead',
    ])

    // Fallback mode without knownAgentIds matches canonical sprawl IDs and keywords only
    expect(parseMentionsFromBody('Ping @a2.1, @a1-c1, @all, @unknown-pkg and @foo/bar.')).toEqual([
      'a2.1',
      'a1-c1',
      'all',
    ])
  })

  it('resolves explicit to, inline @mentions, parent/lead/all aliases, and merges metadata cleanly', () => {
    const a0 = makeAgent({ id: 'a0', depth: 0, parentId: null })
    const a1 = makeAgent({ id: 'a1', depth: 1, parentId: 'a0' })
    const a11 = makeAgent({ id: 'a1.1', depth: 2, parentId: 'a1', status: 'running' })
    const a21 = makeAgent({ id: 'a2.1', depth: 2, parentId: 'a2' })
    const pruned = makeAgent({ id: 'a3', depth: 1, parentId: 'a0', status: 'pruned' })
    const runAgents = [a0, a1, a11, a21, pruned]

    const resolved = resolveMessageAddressing({
      body: 'Sharing benchmark with @a2.1 and @parent (ignoring self @a1.1).',
      to: ['lead', '@a3'],
      sender: a11,
      runAgents,
    })

    expect(resolved).toEqual({
      mentions: ['lead', 'a3', 'a2.1', 'parent', 'a1.1'],
      wakeTargets: ['a0', 'a2.1', 'a1'],
      wakeAll: false,
    })

    const merged = mergeAddressingMetadata({ step: 2 }, resolved)
    expect(merged).toEqual({
      step: 2,
      mentions: ['lead', 'a3', 'a2.1', 'parent', 'a1.1'],
      wakeTargets: ['a0', 'a2.1', 'a1'],
    })

    // Plain message with no addressing and no base metadata stays null
    const empty = resolveMessageAddressing({
      body: 'Ordinary finding with no mentions.',
      sender: a11,
      runAgents,
    })
    expect(mergeAddressingMetadata(null, empty)).toBeNull()

    // @all sets wakeAll: true
    const broadcast = resolveMessageAddressing({
      body: 'Broadcast @all please check new invariant',
      sender: a11,
      runAgents,
    })
    expect(broadcast.wakeAll).toBe(true)
    expect(broadcast.mentions).toEqual(['all'])
    expect(broadcast.wakeTargets).toEqual([])
    expect(mergeAddressingMetadata(undefined, broadcast)).toEqual({
      mentions: ['all'],
      wakeAll: true,
    })
  })

  it('applies anti-storm #findings rules, cross-branch scoped mentions, #dead-ends suppression, and nonWake suppression', () => {
    const a0 = makeAgent({ id: 'a0', depth: 0, parentId: null, scopedChannelId: 'ch-root' })
    const a1 = makeAgent({ id: 'a1', depth: 1, parentId: 'a0', scopedChannelId: 'ch-root' })
    const a2 = makeAgent({ id: 'a2', depth: 1, parentId: 'a0', scopedChannelId: 'ch-root' })
    const a11 = makeAgent({ id: 'a1.1', depth: 2, parentId: 'a1', scopedChannelId: 'ch-a1' })
    const a12 = makeAgent({ id: 'a1.2', depth: 2, parentId: 'a1', scopedChannelId: 'ch-a1' })
    const a21 = makeAgent({ id: 'a2.1', depth: 2, parentId: 'a2', scopedChannelId: 'ch-a2' })

    const findingsCh: ChannelRecord = {
      id: 'ch-findings',
      runId: 'run-1',
      kind: 'findings',
      name: '#findings',
      ownerAgentId: null,
      createdAt: '2027-01-01T00:00:00.000Z',
    }
    const deadEndsCh: ChannelRecord = {
      id: 'ch-dead',
      runId: 'run-1',
      kind: 'dead_ends',
      name: '#dead-ends',
      ownerAgentId: null,
      createdAt: '2027-01-01T00:00:00.000Z',
    }
    const rootCh: ChannelRecord = {
      id: 'ch-root',
      runId: 'run-1',
      kind: 'scoped',
      name: '#root',
      ownerAgentId: 'a0',
      createdAt: '2027-01-01T00:00:00.000Z',
    }
    const globalCh: ChannelRecord = {
      id: 'ch-global',
      runId: 'run-1',
      kind: 'global',
      name: '#global',
      ownerAgentId: null,
      createdAt: '2027-01-01T00:00:00.000Z',
    }

    const baseMsg: MessageRecord = {
      id: 1,
      runId: 'run-1',
      channelId: findingsCh.id,
      senderAgentId: a11.id,
      senderLabel: 'a1.1 (pi)',
      body: 'Measured 2.4x speedup on shard scan',
      metadata: null,
      createdAt: '2027-01-01T00:00:00.000Z',
    }

    // Plain #findings from a1.1 wakes ONLY parent (a1) + a0; NOT sibling a1.2, uncle a2, or cousin a2.1
    expect(
      shouldChannelMessageWakeAgent({
        candidate: a0,
        channel: findingsCh,
        message: baseMsg,
        sender: a11,
      }),
    ).toBe(true)
    expect(
      shouldChannelMessageWakeAgent({
        candidate: a1,
        channel: findingsCh,
        message: baseMsg,
        sender: a11,
      }),
    ).toBe(true)
    expect(
      shouldChannelMessageWakeAgent({
        candidate: a11,
        channel: findingsCh,
        message: baseMsg,
        sender: a11,
      }),
    ).toBe(false)
    expect(
      shouldChannelMessageWakeAgent({
        candidate: a12,
        channel: findingsCh,
        message: baseMsg,
        sender: a11,
      }),
    ).toBe(false)
    expect(
      shouldChannelMessageWakeAgent({
        candidate: a2,
        channel: findingsCh,
        message: baseMsg,
        sender: a11,
      }),
    ).toBe(false)
    expect(
      shouldChannelMessageWakeAgent({
        candidate: a21,
        channel: findingsCh,
        message: baseMsg,
        sender: a11,
      }),
    ).toBe(false)

    // Explicit mention of @a2.1 on #findings wakes a0, a1, and a2.1 only
    const targetedMsg: MessageRecord = {
      ...baseMsg,
      body: 'Hey @a2.1 verify schema match',
      metadata: { mentions: ['a2.1'], wakeTargets: ['a2.1'] },
    }
    expect(
      shouldChannelMessageWakeAgent({
        candidate: a21,
        channel: findingsCh,
        message: targetedMsg,
        sender: a11,
      }),
    ).toBe(true)
    expect(
      shouldChannelMessageWakeAgent({
        candidate: a12,
        channel: findingsCh,
        message: targetedMsg,
        sender: a11,
      }),
    ).toBe(false)

    // @all / wakeAll on #findings wakes everyone except sender
    const allMsg: MessageRecord = {
      ...baseMsg,
      body: '@all stop using old parser',
      metadata: { mentions: ['all'], wakeAll: true },
    }
    expect(
      shouldChannelMessageWakeAgent({
        candidate: a12,
        channel: findingsCh,
        message: allMsg,
        sender: a11,
      }),
    ).toBe(true)
    expect(
      shouldChannelMessageWakeAgent({
        candidate: a21,
        channel: findingsCh,
        message: allMsg,
        sender: a11,
      }),
    ).toBe(true)

    // Cross-branch @a2.1 on #root wakes a2.1 even though a2.1 is not subscribed to #root
    expect(isAgentSubscribedToChannel(a21, rootCh)).toBe(false)
    const rootTargetedMsg: MessageRecord = {
      ...targetedMsg,
      channelId: rootCh.id,
      senderAgentId: a1.id,
    }
    expect(
      shouldChannelMessageWakeAgent({
        candidate: a21,
        channel: rootCh,
        message: rootTargetedMsg,
        sender: a1,
      }),
    ).toBe(true)

    // #dead-ends and nonWake: true never wake even when @a2.1 is mentioned
    expect(
      shouldChannelMessageWakeAgent({
        candidate: a21,
        channel: deadEndsCh,
        message: targetedMsg,
        sender: a11,
      }),
    ).toBe(false)
    expect(
      shouldChannelMessageWakeAgent({
        candidate: a0,
        channel: findingsCh,
        message: { ...targetedMsg, metadata: { ...targetedMsg.metadata, nonWake: true } },
        sender: a11,
      }),
    ).toBe(false)

    // #global wakes all non-sender workers
    expect(
      shouldChannelMessageWakeAgent({
        candidate: a21,
        channel: globalCh,
        message: baseMsg,
        sender: a11,
      }),
    ).toBe(true)

    // Fallback extraction directly from body when metadata is null
    const extracted = extractMessageWakeTargeting(
      { body: 'Ping @a2.1 and @parent', metadata: null },
      a11,
    )
    expect(extracted.wakeAll).toBe(false)
    expect([...extracted.wakeTargets].toSorted()).toEqual(['a1', 'a2.1'])

    // Unified lead resolution supports custom leadAgentId and excludes self-mentions
    const customLeadExtracted = extractMessageWakeTargeting(
      { body: 'Ping @lead', metadata: null },
      a11,
      undefined,
      'custom-lead',
    )
    expect([...customLeadExtracted.wakeTargets]).toEqual(['custom-lead'])

    const selfLeadExtracted = extractMessageWakeTargeting(
      { body: 'Note @lead', metadata: null },
      a0,
      undefined,
      'a0',
    )
    expect([...selfLeadExtracted.wakeTargets]).toEqual([])

    // buildRunAddressingContext bundles agentById, knownAgentIds, and leadAgentId
    const ctx = buildRunAddressingContext([a0, a1, a11, a21])
    expect(ctx.leadAgentId).toBe('a0')
    expect(ctx.agentById.get('a2.1')).toBe(a21)
    expect(ctx.knownAgentIds.has('a1.1')).toBe(true)

    // nonWake, human_follow_up, and single-agent human_steer ignore prose @mentions
    expect(
      extractMessageWakeTargeting(
        { body: 'Check @a2.1 and @all', metadata: { kind: 'human_follow_up', nonWake: true } },
        null,
        ctx.knownAgentIds,
        ctx.leadAgentId,
      ),
    ).toEqual({ wakeTargets: new Set(), wakeAll: false })

    expect(
      extractMessageWakeTargeting(
        { body: 'Legacy follow-up referencing @a2.1', metadata: { kind: 'human_follow_up' } },
        null,
        ctx.knownAgentIds,
        ctx.leadAgentId,
      ),
    ).toEqual({ wakeTargets: new Set(), wakeAll: false })

    const singleSteer = extractMessageWakeTargeting(
      {
        body: 'Coordinate with @a2.1 and @all on the interface',
        metadata: { kind: 'human_steer', scope: 'agent', targetAgentId: 'a1' },
      },
      null,
      ctx.knownAgentIds,
      ctx.leadAgentId,
    )
    expect(singleSteer.wakeAll).toBe(false)
    expect([...singleSteer.wakeTargets]).toEqual(['a1'])
  })
})
