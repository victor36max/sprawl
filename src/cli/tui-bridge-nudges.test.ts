import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  executeTuiChallengeAction,
  executeTuiFavorAction,
  executeTuiPruneAction,
  executeTuiWhiteboardAction,
  saveTuiGuardrailDefaults,
  type TuiBridgeNudgeHost,
  type TuiBridgeNudgeOrchestrator,
} from '@/cli/tui-bridge-nudges'
import type { BranchNudgeResult, SendHumanMessageResult } from '@/orchestrator/index'
import type { MessageRecord } from '@/store/index'
import type { ChannelMessageView } from '@/tui/index'

const STUB_MESSAGE: MessageRecord = {
  id: 1,
  runId: 'run-test',
  channelId: 'ch-1',
  senderAgentId: null,
  senderLabel: 'human',
  body: 'stub',
  metadata: null,
  createdAt: '2027-01-02T03:15:00.000Z',
}

const STUB_CHALLENGE_RESULT: BranchNudgeResult = {
  action: 'challenge',
  agentId: 'a2',
  delivery: 'woke',
  remainingBudget: 2,
  maxAgents: 8,
  eventId: 10,
}

const STUB_FAVOR_RESULT: BranchNudgeResult = {
  action: 'favor',
  agentId: 'a2',
  delivery: 'woke',
  remainingBudget: 2,
  maxAgents: 8,
  eventId: 11,
}

const STUB_SEND_RESULT: SendHumanMessageResult = {
  targetAgentId: 'a0',
  scope: 'agent',
  delivery: 'woke',
  message: STUB_MESSAGE,
  activeChildIds: [],
}

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

function makeHost(overrides: Partial<TuiBridgeNudgeOrchestrator> = {}) {
  const echoes: ChannelMessageView[] = []
  const notices: ChannelMessageView[] = []
  const errors: Array<{ action: string; error: unknown }> = []
  let seq = 0
  let syncs = 0

  const orchestrator: TuiBridgeNudgeOrchestrator = {
    pruneBranch: vi.fn(async () => []),
    steer: vi.fn(async () => {
      throw new Error('unexpected steer')
    }),
    ...overrides,
  }

  const host: TuiBridgeNudgeHost = {
    orchestrator,
    nowMs: () => Date.parse('2027-01-02T03:15:00.000Z'),
    pushOptimisticEcho: (msg) => {
      echoes.push(msg)
      return msg.id
    },
    removeOptimisticEcho: (echoId) => {
      const idx = echoes.findIndex((e) => e.id === echoId)
      if (idx !== -1) echoes.splice(idx, 1)
    },
    pushLocalNotice: (msg) => notices.push(msg),
    nextNoticeId: () => ++seq,
    reportActionError: (action, error) => errors.push({ action, error }),
    sync: () => {
      syncs += 1
    },
  }

  return { host, orchestrator, echoes, notices, errors, getSyncs: () => syncs }
}

describe('tui-bridge-nudges', () => {
  it('immediately echoes optimistic Prune-with-reason and empty-reason beats and reconciles on completion', async () => {
    let resolvePrune!: () => void
    const pruneBranch = vi.fn(
      () =>
        new Promise<[]>((resolve) => {
          resolvePrune = () => resolve([])
        }),
    )
    const { host, echoes, errors } = makeHost({ pruneBranch })

    const pending = executeTuiPruneAction(host, 'a1', 'conflicts with v2 API')
    expect(echoes).toHaveLength(1)
    expect(echoes[0]?.storyBeat?.text).toBe(
      'You pruned a1 — "conflicts with v2 API" (logged to #dead-ends)',
    )

    resolvePrune()
    await pending
    expect(echoes).toHaveLength(0)
    expect(errors).toEqual([])
    expect(pruneBranch).toHaveBeenCalledWith('a1', 'conflicts with v2 API', {
      humanReason: 'conflicts with v2 API',
      recordHumanNudge: true,
    })

    // Empty reason path
    const pruneEmpty = vi.fn(async () => [])
    const host2 = makeHost({ pruneBranch: pruneEmpty })
    await executeTuiPruneAction(host2.host, 'a2')
    expect(pruneEmpty).toHaveBeenCalledWith('a2', 'Pruned by user from TUI', {
      recordHumanNudge: true,
    })
  })

  it('immediately echoes Challenge (v) and Favor (f) beats, calls orchestrator methods, and surfaces errors inline', async () => {
    let resolveChallenge!: () => void
    const challengeBranch = vi.fn(
      () =>
        new Promise<BranchNudgeResult>((resolve) => {
          resolveChallenge = () => resolve(STUB_CHALLENGE_RESULT)
        }),
    )
    const favorBranch = vi.fn(async (): Promise<BranchNudgeResult> => STUB_FAVOR_RESULT)
    const { host, echoes, notices, errors } = makeHost({ challengeBranch, favorBranch })

    const chalTask = executeTuiChallengeAction(host, 'a2')
    expect(echoes).toHaveLength(1)
    expect(echoes[0]?.storyBeat?.text).toBe(
      'You challenged a2 → asking a0 for a rival-model Falsifier',
    )
    resolveChallenge()
    await chalTask
    expect(echoes).toHaveLength(0)
    expect(challengeBranch).toHaveBeenCalledWith('a2')

    await executeTuiFavorAction(host, 'a2')
    expect(favorBranch).toHaveBeenCalledWith('a2')
    expect(errors).toEqual([])

    // Error handling removes optimistic echo and pushes inline notice
    const failing = makeHost({
      challengeBranch: vi.fn(async () => {
        throw new Error('agent budget exhausted (20/20)')
      }),
      favorBranch: vi.fn(async () => {
        throw new Error('branch is pruned')
      }),
      pruneBranch: vi.fn(async () => {
        throw new Error('cannot prune')
      }),
    })
    await executeTuiChallengeAction(failing.host, 'a2')
    await executeTuiFavorAction(failing.host, 'a2')
    await executeTuiPruneAction(failing.host, 'a2', 'bad')
    expect(failing.echoes).toHaveLength(0)
    expect(failing.notices.map((n) => n.body)).toEqual([
      'Could not challenge a2: agent budget exhausted (20/20)',
      'Could not favor a2: branch is pruned',
      'Could not prune a2: cannot prune',
    ])
    expect(notices).toEqual([])
  })

  it('handles challenge/favor/whiteboard fallbacks and saves scoped guardrail defaults', async () => {
    const sendHumanMessage = vi.fn(async (): Promise<SendHumanMessageResult> => STUB_SEND_RESULT)
    const steer = vi.fn(async (): Promise<MessageRecord> => STUB_MESSAGE)

    const withSend = makeHost({ sendHumanMessage })
    await executeTuiChallengeAction(withSend.host, 'a2')
    await executeTuiFavorAction(withSend.host, 'a2')
    await executeTuiWhiteboardAction(withSend.host, 'dead_end', 'avoid X', '/dead-end avoid X')
    expect(sendHumanMessage).toHaveBeenCalledTimes(3)

    const withSteerOnly = makeHost({ steer })
    await executeTuiChallengeAction(withSteerOnly.host, 'a2')
    await executeTuiFavorAction(withSteerOnly.host, 'a2')
    await executeTuiWhiteboardAction(withSteerOnly.host, 'finding', 'found Y', '/finding found Y')
    expect(steer).toHaveBeenCalledTimes(3)

    const failWb = makeHost({
      postWhiteboardNote: vi.fn(async () => {
        throw new Error('whiteboard write failed')
      }),
    })
    await executeTuiWhiteboardAction(failWb.host, 'dead_end', 'oops', '/dead-end oops')
    expect(failWb.notices[0]?.body).toContain('Could not send to #dead-ends')

    const dir = mkdtempSync(join(tmpdir(), 'sprawl-save-defaults-'))
    tempDirs.push(dir)
    const savedPath = saveTuiGuardrailDefaults({
      scope: 'project',
      guardrails: { maxConcurrent: 4, maxAgents: 16, maxTimeMs: 300_000, maxCost: 5 },
      cwd: dir,
      homeDir: dir,
    })
    expect(readFileSync(savedPath, 'utf8')).toContain('"maxAgents": 16')
  })
})
