import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isTrivialDirectQaPrompt, LeadSoloGrindTracker } from '@/orchestrator/solo-grind'
import { LEAD_COORDINATOR_AGENT_ID, SprawlStore } from '@/store/index'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []

function createFixture(options?: {
  readonly maxAgents?: number
  readonly maxDepth?: number
  readonly maxConcurrent?: number
}): { readonly store: SprawlStore; readonly runId: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sprawl-solo-grind-'))
  tempDirs.push(dir)
  const store = SprawlStore.open(join(dir, 'state.db'))
  openStores.push(store)
  const { run, channels } = store.createRun({
    id: 'run-solo',
    prompt: 'Build and benchmark a lock-free queue with full test coverage',
    mode: 'repo',
    rootPath: dir,
    branchFactor: 3,
    maxDepth: options?.maxDepth ?? 3,
    maxAgents: options?.maxAgents ?? 10,
    maxConcurrent: options?.maxConcurrent ?? 6,
  })
  store.createAgent({
    id: LEAD_COORDINATOR_AGENT_ID,
    runId: run.id,
    depth: 0,
    hypothesis: 'Lead',
    angle: 'Coordinate',
    profileName: 'agy',
    harness: 'agy',
    status: 'running',
    workspacePath: dir,
    scopedChannelId: channels.rootScoped.id,
  })
  return { store, runId: run.id }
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

describe('orchestrator/solo-grind', () => {
  it('classifies trivial direct Q&A follow-ups vs multi-step work directives accurately', () => {
    // Purely informational questions, status checks, summaries, and acknowledgments
    expect(isTrivialDirectQaPrompt('why fail?')).toBe(true)
    expect(isTrivialDirectQaPrompt('why did the build fail?')).toBe(true)
    expect(isTrivialDirectQaPrompt('did the tests pass?')).toBe(true)
    expect(isTrivialDirectQaPrompt('what did a1 find?')).toBe(true)
    expect(isTrivialDirectQaPrompt('what did a1 fix?')).toBe(true)
    expect(isTrivialDirectQaPrompt('what did a1 change?')).toBe(true)
    expect(isTrivialDirectQaPrompt('what did a1 build and test?')).toBe(true)
    expect(isTrivialDirectQaPrompt('what did a1 build, test, and verify?')).toBe(true)
    expect(isTrivialDirectQaPrompt('Summarize the key findings')).toBe(true)
    expect(isTrivialDirectQaPrompt('summarize the test results')).toBe(true)
    expect(isTrivialDirectQaPrompt('Explain how the cache works')).toBe(true)
    expect(isTrivialDirectQaPrompt('explain the benchmark numbers')).toBe(true)
    expect(isTrivialDirectQaPrompt('explain the build and test results')).toBe(true)
    expect(isTrivialDirectQaPrompt('can you explain why the build failed?')).toBe(true)
    expect(isTrivialDirectQaPrompt('could you summarize the changes?')).toBe(true)
    expect(isTrivialDirectQaPrompt('please explain the test failure')).toBe(true)
    expect(isTrivialDirectQaPrompt('status?')).toBe(true)
    expect(isTrivialDirectQaPrompt('build status?')).toBe(true)
    expect(isTrivialDirectQaPrompt('test results?')).toBe(true)
    expect(isTrivialDirectQaPrompt('thanks, looks good')).toBe(true)

    // Imperative, polite-action, progressive, and conjoined work directives
    expect(isTrivialDirectQaPrompt('')).toBe(false)
    expect(isTrivialDirectQaPrompt('implement option B and add unit tests')).toBe(false)
    expect(isTrivialDirectQaPrompt('can you fix the race condition in router.ts?')).toBe(false)
    expect(isTrivialDirectQaPrompt('could you implement option B?')).toBe(false)
    expect(isTrivialDirectQaPrompt('would you please update the tests?')).toBe(false)
    expect(isTrivialDirectQaPrompt('please update the parser')).toBe(false)
    expect(isTrivialDirectQaPrompt('build two prototypes and benchmark latency')).toBe(false)
    expect(isTrivialDirectQaPrompt('refactor the parser and verify all cases')).toBe(false)
    expect(
      isTrivialDirectQaPrompt('now implement the lock-free ring buffer and benchmark it'),
    ).toBe(false)
    expect(isTrivialDirectQaPrompt('keep implementing the benchmark suite and edge cases')).toBe(
      false,
    )
    expect(isTrivialDirectQaPrompt('why did the build fail? please fix it')).toBe(false)
    expect(isTrivialDirectQaPrompt('did the tests pass? if not, fix them')).toBe(false)
    expect(isTrivialDirectQaPrompt('thanks, now update the docs')).toBe(false)
    expect(isTrivialDirectQaPrompt('summarize the test results and fix the failing ones')).toBe(
      false,
    )
    expect(isTrivialDirectQaPrompt("let's benchmark both approaches")).toBe(false)
    expect(isTrivialDirectQaPrompt('go ahead and merge the patch')).toBe(false)
    expect(isTrivialDirectQaPrompt(`${'a'.repeat(250)}?`)).toBe(false)
  })

  it('triggers advisory delegation nudge on threshold, rate-limits subsequent turns, and resets when children spawn or proposals submit', () => {
    const { store, runId } = createFixture({ maxAgents: 10, maxDepth: 3, maxConcurrent: 6 })
    let now = 1_000
    const tracker = new LeadSoloGrindTracker({
      store,
      runId,
      nowMs: () => now,
    })

    // Turn 1 solo (short): below turn threshold (2) and duration threshold (120s)
    tracker.recordLeadTurnStarted()
    now += 5_000
    expect(
      tracker.recordLeadTurnCompleted({
        hadError: false,
        spawnedInTurn: false,
        proposedInTurn: false,
        hasPendingUserQuestion: false,
      }),
    ).toBe(false)
    expect(tracker.consumePendingNudge()).toBeNull()
    expect(tracker.getSnapshot().consecutiveSoloTurns).toBe(1)

    // Turn 2 solo: crosses threshold -> arms advisory nudge
    tracker.recordLeadTurnStarted()
    now += 5_000
    expect(
      tracker.recordLeadTurnCompleted({
        hadError: false,
        spawnedInTurn: false,
        proposedInTurn: false,
        hasPendingUserQuestion: false,
      }),
    ).toBe(true)

    const nudge1 = tracker.consumePendingNudge()
    expect(nudge1).not.toBeNull()
    expect(nudge1).toContain('Delegation Check: 0/6 worker slots are active')
    expect(nudge1).toContain('9 agent budget left')
    expect(nudge1).toContain('depth 3')
    expect(nudge1).toContain('spawn_children')
    expect(nudge1).toContain('propose_solution({ summary, source_agent_id })')
    // Consuming once clears pendingNudge
    expect(tracker.consumePendingNudge()).toBeNull()

    // Turn 3 solo: rate-limited (cooldownTurns = 2, only 1 turn since last nudge at turn 2)
    tracker.recordLeadTurnStarted()
    now += 5_000
    expect(
      tracker.recordLeadTurnCompleted({
        hadError: false,
        spawnedInTurn: false,
        proposedInTurn: false,
        hasPendingUserQuestion: false,
      }),
    ).toBe(false)
    expect(tracker.consumePendingNudge()).toBeNull()

    // Turn 4 solo: cooldown satisfied (4 - 2 = 2) -> arms again
    tracker.recordLeadTurnStarted()
    now += 5_000
    expect(
      tracker.recordLeadTurnCompleted({
        hadError: false,
        spawnedInTurn: false,
        proposedInTurn: false,
        hasPendingUserQuestion: false,
      }),
    ).toBe(true)
    const nudge2 = tracker.consumePendingNudge()
    expect(nudge2).toContain('4 consecutive solo Lead turn(s)')

    // Spawning children resets the streak completely
    expect(
      tracker.recordLeadTurnCompleted({
        hadError: false,
        spawnedInTurn: true,
        proposedInTurn: false,
        hasPendingUserQuestion: false,
      }),
    ).toBe(false)
    expect(tracker.getSnapshot()).toEqual({
      consecutiveSoloTurns: 0,
      cumulativeSoloActiveMs: 0,
      lastNudgedSoloTurn: null,
      pendingNudge: false,
      suppressedForTrivialQa: false,
    })

    // Submitting a proposal also resets any solo streak
    tracker.recordLeadTurnCompleted({
      hadError: false,
      spawnedInTurn: false,
      proposedInTurn: false,
      hasPendingUserQuestion: false,
    })
    expect(tracker.getSnapshot().consecutiveSoloTurns).toBe(1)
    tracker.recordLeadTurnCompleted({
      hadError: false,
      spawnedInTurn: false,
      proposedInTurn: true,
      hasPendingUserQuestion: false,
    })
    expect(tracker.getSnapshot().consecutiveSoloTurns).toBe(0)
  })

  it('triggers on cumulative solo active duration threshold even on a single long turn', () => {
    const { store, runId } = createFixture()
    let now = 10_000
    const tracker = new LeadSoloGrindTracker({
      store,
      runId,
      config: { turnThreshold: 3, durationThresholdMs: 60_000, cooldownTurns: 2 },
      nowMs: () => now,
    })

    tracker.recordLeadTurnStarted()
    now += 65_000
    expect(
      tracker.recordLeadTurnCompleted({
        hadError: false,
        spawnedInTurn: false,
        proposedInTurn: false,
        hasPendingUserQuestion: false,
      }),
    ).toBe(true)
    const nudge = tracker.consumePendingNudge()
    expect(nudge).toContain('Delegation Check: 0/6 worker slots are active')
  })

  it('stays completely silent when maxAgents < 2, remainingAgentBudget < 2, maxDepth < 1, or children are active', () => {
    // 1. maxDepth < 1
    const zeroDepth = createFixture({ maxDepth: 0, maxAgents: 10 })
    const zeroDepthTracker = new LeadSoloGrindTracker({
      store: zeroDepth.store,
      runId: zeroDepth.runId,
    })
    for (let i = 0; i < 4; i += 1) {
      expect(
        zeroDepthTracker.recordLeadTurnCompleted({
          hadError: false,
          spawnedInTurn: false,
          proposedInTurn: false,
          hasPendingUserQuestion: false,
        }),
      ).toBe(false)
    }
    expect(zeroDepthTracker.consumePendingNudge()).toBeNull()

    // 2. maxAgents < 2
    const soloMaxAgents = createFixture({ maxDepth: 3, maxAgents: 1 })
    const soloMaxTracker = new LeadSoloGrindTracker({
      store: soloMaxAgents.store,
      runId: soloMaxAgents.runId,
    })
    for (let i = 0; i < 4; i += 1) {
      expect(
        soloMaxTracker.recordLeadTurnCompleted({
          hadError: false,
          spawnedInTurn: false,
          proposedInTurn: false,
          hasPendingUserQuestion: false,
        }),
      ).toBe(false)
    }
    expect(soloMaxTracker.consumePendingNudge()).toBeNull()

    // 3. remainingAgentBudget < 2 (maxAgents = 2 with a0 already created -> 1 remaining)
    const lowBudget = createFixture({ maxDepth: 3, maxAgents: 2 })
    const lowBudgetTracker = new LeadSoloGrindTracker({
      store: lowBudget.store,
      runId: lowBudget.runId,
    })
    for (let i = 0; i < 4; i += 1) {
      expect(
        lowBudgetTracker.recordLeadTurnCompleted({
          hadError: false,
          spawnedInTurn: false,
          proposedInTurn: false,
          hasPendingUserQuestion: false,
        }),
      ).toBe(false)
    }
    expect(lowBudgetTracker.consumePendingNudge()).toBeNull()

    // 4. Active child present -> resets and stays silent until child reaches terminal status
    const withChild = createFixture({ maxDepth: 3, maxAgents: 10 })
    const childTracker = new LeadSoloGrindTracker({
      store: withChild.store,
      runId: withChild.runId,
    })
    // Arm a nudge before spawning
    childTracker.recordLeadTurnCompleted({
      hadError: false,
      spawnedInTurn: false,
      proposedInTurn: false,
      hasPendingUserQuestion: false,
    })
    expect(
      childTracker.recordLeadTurnCompleted({
        hadError: false,
        spawnedInTurn: false,
        proposedInTurn: false,
        hasPendingUserQuestion: false,
      }),
    ).toBe(true)

    // Spawn an active child before nudge is consumed -> consumePendingNudge resets and returns null!
    withChild.store.createAgent({
      id: 'a1',
      runId: withChild.runId,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'Child 1',
      angle: 'Build',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/a1',
    })
    expect(childTracker.consumePendingNudge()).toBeNull()
    expect(childTracker.getSnapshot().consecutiveSoloTurns).toBe(0)

    // Further Lead turns while a1 is still running do not increment solo count
    childTracker.recordLeadTurnStarted()
    expect(
      childTracker.recordLeadTurnCompleted({
        hadError: false,
        spawnedInTurn: false,
        proposedInTurn: false,
        hasPendingUserQuestion: false,
      }),
    ).toBe(false)
    expect(childTracker.getSnapshot().consecutiveSoloTurns).toBe(0)

    // Once a1 completes, solo tracking resumes cleanly from 0
    withChild.store.transitionAgentStatus('a1', 'completed')
    expect(
      childTracker.recordLeadTurnCompleted({
        hadError: false,
        spawnedInTurn: false,
        proposedInTurn: false,
        hasPendingUserQuestion: false,
      }),
    ).toBe(false)
    expect(
      childTracker.recordLeadTurnCompleted({
        hadError: false,
        spawnedInTurn: false,
        proposedInTurn: false,
        hasPendingUserQuestion: false,
      }),
    ).toBe(true)
    // Completed a1 freed its slot (10 - 1 live a0 = 9 agent budget left)
    expect(childTracker.consumePendingNudge()).toContain('9 agent budget left')
  })

  it('suppresses nudges on trivial direct Q&A follow-ups, errors, and pending user questions, and resumes on non-trivial redirects', () => {
    const { store, runId } = createFixture()
    const tracker = new LeadSoloGrindTracker({ store, runId })

    // Errors and pending user questions do not count as solo-grind turns
    expect(
      tracker.recordLeadTurnCompleted({
        hadError: true,
        spawnedInTurn: false,
        proposedInTurn: false,
        hasPendingUserQuestion: false,
      }),
    ).toBe(false)
    expect(
      tracker.recordLeadTurnCompleted({
        hadError: false,
        spawnedInTurn: false,
        proposedInTurn: false,
        hasPendingUserQuestion: true,
      }),
    ).toBe(false)
    expect(tracker.getSnapshot().consecutiveSoloTurns).toBe(0)

    // Trivial Q&A suppresses solo-grind nudges
    tracker.recordHumanMessage('why did a1 fail?')
    expect(tracker.getSnapshot().suppressedForTrivialQa).toBe(true)
    for (let i = 0; i < 3; i += 1) {
      expect(
        tracker.recordLeadTurnCompleted({
          hadError: false,
          spawnedInTurn: false,
          proposedInTurn: false,
          hasPendingUserQuestion: false,
        }),
      ).toBe(false)
    }
    expect(tracker.consumePendingNudge()).toBeNull()

    // Non-trivial follow-up re-enables solo-grind tracking
    tracker.recordHumanMessage('now implement the lock-free ring buffer and benchmark it')
    expect(tracker.getSnapshot().suppressedForTrivialQa).toBe(false)
    tracker.recordLeadTurnCompleted({
      hadError: false,
      spawnedInTurn: false,
      proposedInTurn: false,
      hasPendingUserQuestion: false,
    })
    expect(
      tracker.recordLeadTurnCompleted({
        hadError: false,
        spawnedInTurn: false,
        proposedInTurn: false,
        hasPendingUserQuestion: false,
      }),
    ).toBe(true)
    expect(tracker.consumePendingNudge()).toContain('Delegation Check:')
  })

  it('clears trivial Q&A suppression on reset() so mid-cohort status checks do not silence post-cohort nudges', () => {
    const { store, runId } = createFixture({ maxDepth: 3, maxAgents: 10 })
    const tracker = new LeadSoloGrindTracker({ store, runId })

    // Active Cohort 1 child is running
    store.createAgent({
      id: 'a1',
      runId,
      parentId: LEAD_COORDINATOR_AGENT_ID,
      depth: 1,
      hypothesis: 'Cohort 1 child',
      angle: 'Research',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: '/tmp/a1',
    })

    // User asks a quick mid-cohort status question
    tracker.recordHumanMessage('status?')
    expect(tracker.getSnapshot().suppressedForTrivialQa).toBe(true)

    // Lead completes a turn while a1 is active (or explicit reset() on spawn/proposal) -> clears suppression
    tracker.recordLeadTurnStarted()
    expect(tracker.getSnapshot().suppressedForTrivialQa).toBe(false)
    expect(
      tracker.recordLeadTurnCompleted({
        hadError: false,
        spawnedInTurn: false,
        proposedInTurn: false,
        hasPendingUserQuestion: false,
      }),
    ).toBe(false)

    // Cohort 1 finishes; Lead now grinds solo for 2 turns -> nudge MUST fire!
    store.transitionAgentStatus('a1', 'completed')
    expect(
      tracker.recordLeadTurnCompleted({
        hadError: false,
        spawnedInTurn: false,
        proposedInTurn: false,
        hasPendingUserQuestion: false,
      }),
    ).toBe(false)
    expect(
      tracker.recordLeadTurnCompleted({
        hadError: false,
        spawnedInTurn: false,
        proposedInTurn: false,
        hasPendingUserQuestion: false,
      }),
    ).toBe(true)
    expect(tracker.consumePendingNudge()).toContain('Delegation Check:')

    // Direct reset() also clears suppressedForTrivialQa (e.g., on proposal or spawn)
    tracker.recordHumanMessage('thanks')
    expect(tracker.getSnapshot().suppressedForTrivialQa).toBe(true)
    tracker.reset()
    expect(tracker.getSnapshot().suppressedForTrivialQa).toBe(false)
  })
})
