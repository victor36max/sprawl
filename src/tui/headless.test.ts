import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  formatHeadlessEvent,
  type HeadlessEvent,
  HeadlessRenderer,
  resolveHeadlessExitCode,
} from './headless'

const SAMPLE_EVENTS: readonly HeadlessEvent[] = [
  {
    event: 'run_started',
    timestamp: '2026-12-30T10:00:00.000Z',
    runId: '8f3a',
    mode: 'repo',
    prompt: 'Optimize KV cache gather latency',
    branchFactor: 3,
    maxDepth: 3,
    maxAgents: 20,
    maxConcurrent: 6,
  },
  {
    event: 'agent_spawned',
    timestamp: '2026-12-30T10:00:01.000Z',
    runId: '8f3a',
    agentId: 'a1',
    parentId: null,
    depth: 0,
    harness: 'agy',
    profileName: 'agy-pro',
    hypothesis: 'Warp-aligned KV gather',
    angle: 'L2 cache bank alignment',
  },
  {
    event: 'message_posted',
    timestamp: '2026-12-30T10:01:00.000Z',
    runId: '8f3a',
    messageId: 1,
    channelKind: 'findings',
    channelName: '#findings',
    agentId: 'a1',
    senderLabel: 'a1',
    body: 'Eliminated bank conflicts on 128B stride\nNext step: benchmark 32k context',
  },
  {
    event: 'proposal_evaluated',
    timestamp: '2026-12-30T10:02:00.000Z',
    runId: '8f3a',
    proposalId: 'p1',
    agentId: 'a1',
    verdict: 'accepted',
    summary: 'Warp-aligned gather',
  },
  {
    event: 'run_completed',
    timestamp: '2026-12-30T10:03:00.000Z',
    runId: '8f3a',
    outcome: 'solved',
    winnerAgentId: 'a1',
    winnerProposalId: 'p1',
    promotionTarget: 'branch sprawl/8f3a',
    reportPath: '.sprawl/runs/8f3a/result/SPRAWL_REPORT.md',
    durationMs: 180000,
  },
]

describe('HeadlessRenderer (--headless NDJSON & text mode)', () => {
  it('never imports @earendil-works/pi-tui so headless mode is safe in CI and pipes', () => {
    const source = readFileSync(new URL('./headless.ts', import.meta.url), 'utf8')
    expect(source).not.toContain('@earendil-works/pi-tui')
  })

  it('emits valid single-line NDJSON for all event kinds and sets exit code 0 on completion', () => {
    const chunks: string[] = []
    const renderer = new HeadlessRenderer({
      format: 'ndjson',
      stdout: {
        write: (chunk: string | Uint8Array): boolean => {
          chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
          return true
        },
      },
    })

    for (const event of SAMPLE_EVENTS) {
      renderer.emit(event)
    }

    expect(renderer.getExitCode()).toBe(0)
    expect(renderer.getEmittedEvents()).toHaveLength(SAMPLE_EVENTS.length)

    const lines = chunks.join('').trimEnd().split('\n')
    expect(lines).toHaveLength(SAMPLE_EVENTS.length)
    for (let i = 0; i < lines.length; i++) {
      const parsed: unknown = JSON.parse(lines[i] ?? '')
      expect(parsed).toEqual(SAMPLE_EVENTS[i])
    }
  })

  it('formats human-readable timestamped single lines when format is text', () => {
    for (const event of SAMPLE_EVENTS) {
      const line = formatHeadlessEvent(event, 'text')
      expect(line.endsWith('\n')).toBe(true)
      expect(line.slice(0, -1)).not.toContain('\n')
      expect(line).toContain(`[${event.timestamp}]`)
      expect(line).toContain(event.event.toUpperCase())
    }

    const failedLine = formatHeadlessEvent(
      {
        event: 'run_failed',
        timestamp: '2026-12-30T10:04:00.000Z',
        runId: '8f3a',
        reason: 'caps_exhausted',
        message: 'Max agents reached without target score',
      },
      'text',
    )
    expect(failedLine).toContain('RUN_FAILED')
    expect(failedLine).toContain('reason=caps_exhausted')

    const promotedProposalLine = formatHeadlessEvent(
      {
        event: 'proposal_evaluated',
        timestamp: '2026-12-30T10:04:01.000Z',
        runId: '8f3a',
        proposalId: 'p-2',
        agentId: 'a0',
        sourceAgentId: 'a2',
        verdict: 'accepted',
        summary: 'Promoted a2 directly',
      },
      'text',
    )
    expect(promotedProposalLine).toContain('agent=a0 source=a2 verdict=accepted')

    const promotedCompletedLine = formatHeadlessEvent(
      {
        event: 'run_completed',
        timestamp: '2026-12-30T10:04:02.000Z',
        runId: '8f3a',
        outcome: 'accepted',
        winnerAgentId: 'a0',
        sourceAgentId: 'a2',
        winnerProposalId: 'p-2',
      },
      'text',
    )
    expect(promotedCompletedLine).toContain('winner=a0 source=a2')
  })

  it('maps outcomes to deterministic exit codes 0, 1, and 130 and handles SIGINT cleanly', () => {
    expect(resolveHeadlessExitCode('solved')).toBe(0)
    expect(resolveHeadlessExitCode('accepted')).toBe(0)
    expect(resolveHeadlessExitCode('error')).toBe(1)
    expect(resolveHeadlessExitCode('unsolved')).toBe(1)
    expect(resolveHeadlessExitCode('caps_exhausted')).toBe(1)
    expect(resolveHeadlessExitCode('interrupted')).toBe(130)

    const chunks: string[] = []
    let interrupted = 0
    const renderer = new HeadlessRenderer({
      format: 'ndjson',
      now: () => '2026-12-30T10:05:00.000Z',
      stdout: {
        write: (chunk: string | Uint8Array): boolean => {
          chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
          return true
        },
      },
      onInterrupt: () => {
        interrupted += 1
      },
    })

    const emitter = new EventEmitter()
    const detach = renderer.attachSigintHandler(emitter, '8f3a')
    emitter.emit('SIGINT')
    detach()

    expect(interrupted).toBe(1)
    expect(renderer.getExitCode()).toBe(130)
    const parsed: unknown = JSON.parse(chunks.join('').trim())
    expect(parsed).toEqual({
      event: 'run_failed',
      timestamp: '2026-12-30T10:05:00.000Z',
      runId: '8f3a',
      reason: 'interrupted',
      message: 'Interrupted by SIGINT',
    })

    // After detach, subsequent SIGINT does not fire again
    emitter.emit('SIGINT')
    expect(interrupted).toBe(1)
  })
})
