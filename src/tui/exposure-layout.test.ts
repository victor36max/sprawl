import { describe, expect, it } from 'vitest'
import {
  NavigationFocusTarget,
  reconcileExposureResultTabState,
  resolveDeliveredResultKey,
  resolveDiffPeekRequest,
  resolveNavigationUpdateForState,
  resolvePendingQuestionBellTransition,
  resolveStoryBeatNavigation,
  routeExposureGlobalKey,
  routeExposureNavKey,
} from './exposure-layout'
import type { ExposureState, NarrowPane } from './types'

function makeState(overrides: Partial<ExposureState> = {}): ExposureState {
  return {
    runId: 'run-layout',
    mode: 'repo',
    status: 'running',
    branchFactor: 2,
    activeSlots: 1,
    maxConcurrent: 4,
    totalNodes: 1,
    maxAgents: 8,
    currentDepth: 0,
    maxDepth: 2,
    elapsedLabel: '00m 10s',
    agents: [],
    channelMessages: [],
    findings: [],
    deadEnds: [],
    streamEntries: [],
    ...overrides,
  }
}

describe('exposure-layout key routers', () => {
  it('routes Ctrl+C and Alt+0..5 globally unless blocked by modal', () => {
    const panes: NarrowPane[] = []
    let sigints = 0
    const state = makeState({
      completion: { outcome: 'completed', resumeCommand: 'sprawl resume run-layout' },
    })

    expect(
      routeExposureGlobalKey('\x03', {
        state,
        isModalBlocking: true,
        onSigint: () => {
          sigints += 1
        },
        onSelectPane: (p) => panes.push(p),
      }),
    ).toEqual({ consume: true })
    expect(sigints).toBe(1)

    // Alt+1..5 ignored while modal blocks
    expect(
      routeExposureGlobalKey('\x1b1', {
        state,
        isModalBlocking: true,
        onSigint: () => {},
        onSelectPane: (p) => panes.push(p),
      }),
    ).toBeUndefined()

    // Alt+1..5 switch tabs when unblocked
    for (const seq of ['\x1b1', '\x1b2', '\x1b3', '\x1b4', '\x1b5', '\x1b0']) {
      expect(
        routeExposureGlobalKey(seq, {
          state,
          isModalBlocking: false,
          onSigint: () => {},
          onSelectPane: (p) => panes.push(p),
        }),
      ).toEqual({ consume: true })
    }
    expect(panes).toEqual(['channel', 'findings', 'dead-ends', 'stream', 'result', 'tree'])
  })

  it('routes Nav mode keys cleanly including Tab->composer, Enter->composer, j/k, 1-5, and action hotkeys', () => {
    const log: string[] = []
    const state = makeState({
      completion: { outcome: 'completed', resumeCommand: 'sprawl resume run-layout' },
    })

    const dispatch = (key: string, composerVisible = true, streamVisible = true, s = state) => {
      routeExposureNavKey(key, {
        state: s,
        isComposerVisible: composerVisible,
        isStreamVisible: streamVisible,
        onMoveSelection: (d) => log.push(`move:${String(d)}`),
        onFocusComposer: () => log.push('composer'),
        onCyclePane: (d) => log.push(`cycle:${String(d)}`),
        onEscape: () => log.push('esc'),
        onSelectPane: (p) => log.push(`pane:${p}`),
        onPrune: () => log.push('prune'),
        onChallenge: () => log.push('challenge'),
        onFavor: () => log.push('favor'),
        onExpand: () => log.push('expand'),
        onInspectDiff: () => log.push('diff'),
        onConfig: () => log.push('config'),
        onToggleFinished: () => log.push('toggle-finished'),
        onToggleStreamVerbose: () => log.push('verbose'),
        onReturnToLauncher: () => log.push('launcher'),
        onQuit: () => log.push('quit'),
      })
    }

    dispatch('j')
    dispatch('k')
    dispatch('\t', true)
    dispatch('\t', false)
    dispatch('\x1b[Z')
    dispatch('\r', true)
    dispatch('\x1b')
    dispatch('1')
    dispatch('5')
    dispatch('i', true)
    dispatch('p')
    dispatch('x')
    dispatch('d')
    dispatch('c')
    dispatch('h')
    dispatch('v')
    dispatch('v', true, false)
    dispatch('f', true, false)
    dispatch('f', true, false, makeState({ status: 'completed' }))
    dispatch('n')
    dispatch('q')

    expect(log).toEqual([
      'move:1',
      'move:-1',
      'composer',
      'cycle:1',
      'cycle:-1',
      'composer',
      'esc',
      'pane:channel',
      'pane:result',
      'composer',
      'prune',
      'expand',
      'diff',
      'config',
      'toggle-finished',
      'verbose',
      'challenge',
      'favor',
      'composer',
      'launcher',
      'quit',
    ])

    const seen: string[] = []
    const target = new NavigationFocusTarget((k) => seen.push(k))
    target.handleInput('j')
    expect(seen).toEqual(['j'])
    expect(target.render(80)).toEqual([])
  })

  it('keys resolveDeliveredResultKey deterministically on winnerProposalId alone so channelMessages updates never re-trigger auto-switch', () => {
    const completion = {
      outcome: 'completed' as const,
      winnerAgentId: 'a0',
      winnerProposalId: 'prop-stable-1',
      winnerSummary: 'Initial verified solution',
      resumeCommand: 'sprawl resume run-layout',
    }
    const initial = makeState({
      completion,
      channelMessages: [],
    })

    const withDeliverableCard = makeState({
      completion,
      channelMessages: [
        {
          id: 42,
          channelKind: 'scoped',
          agentId: 'a0',
          senderLabel: 'a0',
          body: 'Delivered solution',
          createdAt: '2027-01-02T03:10:00.000Z',
          deliverable: {
            proposalId: 'prop-stable-1',
            checkpointNumber: 1,
            summary: 'Initial verified solution',
          },
        },
      ],
    })

    const withFollowUpProposal = makeState({
      completion: {
        outcome: 'completed',
        winnerAgentId: 'a0',
        winnerProposalId: 'prop-stable-2',
        winnerSummary: 'Follow-up refined solution',
        resumeCommand: 'sprawl resume run-layout',
      },
      channelMessages: withDeliverableCard.channelMessages,
    })

    expect(resolveDeliveredResultKey(initial)).toBe('proposal:prop-stable-1')
    expect(resolveDeliveredResultKey(withDeliverableCard)).toBe('proposal:prop-stable-1')
    expect(resolveDeliveredResultKey(withFollowUpProposal)).toBe('proposal:prop-stable-2')

    // Fallback when winnerProposalId is absent still distinguishes summary changes
    const fallbackKey = resolveDeliveredResultKey(
      makeState({
        completion: {
          outcome: 'completed',
          winnerAgentId: 'a0',
          winnerSummary: 'Fallback summary',
          resumeCommand: 'sprawl resume run-layout',
        },
      }),
    )
    expect(fallbackKey).toContain('Fallback summary')
  })

  it('reconcileExposureResultTabState suppresses auto-switch to [5] Result while an active pending question needs input', () => {
    const deliverableState = makeState({
      status: 'running',
      completion: {
        outcome: 'completed',
        winnerAgentId: 'a0',
        winnerProposalId: 'prop-1',
        winnerSummary: 'Checkpoint 1 ready',
        resumeCommand: 'sprawl resume run-layout',
      },
      pendingQuestion: {
        id: 'q-active',
        agentId: 'a0',
        question: 'Choose migration strategy?',
        status: 'pending',
        createdAt: '2027-01-02T03:00:00.000Z',
      },
    })

    // While pending question is active, stay on [1] Chat rather than hiding the Question Card behind [5] Result
    const suppressed = reconcileExposureResultTabState({
      nextState: deliverableState,
      activeTab: 'channel',
      narrowPane: 'channel',
      lastAutoSwitchedResultKey: undefined,
    })
    expect(suppressed.activeTab).toBe('channel')
    expect(suppressed.narrowPane).toBe('channel')
    expect(suppressed.autoSwitchedToResult).toBe(false)
    expect(suppressed.lastAutoSwitchedResultKey).toBe('proposal:prop-1')

    // Answering the question does NOT spuriously jump to the already-seen checkpoint
    const afterAnswered = reconcileExposureResultTabState({
      nextState: { ...deliverableState, pendingQuestion: null },
      activeTab: suppressed.activeTab,
      narrowPane: suppressed.narrowPane,
      lastAutoSwitchedResultKey: suppressed.lastAutoSwitchedResultKey,
    })
    expect(afterAnswered.activeTab).toBe('channel')
    expect(afterAnswered.autoSwitchedToResult).toBe(false)

    // A brand-new follow-up deliverable with no pending question DOES auto-switch to [5] Result
    const nextDeliverable = reconcileExposureResultTabState({
      nextState: {
        ...deliverableState,
        pendingQuestion: null,
        completion: {
          ...deliverableState.completion!,
          winnerProposalId: 'prop-2',
        },
      },
      activeTab: afterAnswered.activeTab,
      narrowPane: afterAnswered.narrowPane,
      lastAutoSwitchedResultKey: afterAnswered.lastAutoSwitchedResultKey,
    })
    expect(nextDeliverable.activeTab).toBe('result')
    expect(nextDeliverable.narrowPane).toBe('result')
    expect(nextDeliverable.autoSwitchedToResult).toBe(true)

    // Verify bell transition & story beat navigation helpers
    expect(
      resolvePendingQuestionBellTransition({
        state: deliverableState,
        started: true,
        stopped: false,
        lastBellQuestionId: null,
      }),
    ).toEqual({ nextBellQuestionId: 'q-active', shouldRingBell: true })
    expect(
      resolveStoryBeatNavigation(
        makeState({
          agents: [
            {
              id: 'a1',
              parentId: 'a0',
              depth: 1,
              hypothesis: 'Check',
              harness: 'pi',
              status: 'running',
              ageLabel: '1s',
            },
          ],
        }),
        { kind: 'agent', agentId: 'a1' },
      ),
    ).toEqual({ agentId: 'a1', tab: 'stream' })
  })

  it('resolves Diff Peek (d) on [5] Result against promotedFrom source branch when present', () => {
    const state = makeState({
      status: 'completed',
      completion: {
        outcome: 'completed',
        winnerAgentId: 'a0',
        promotedFrom: 'a2',
        winnerProposalId: 'prop-src-1',
        winnerSummary: 'Promoted verified branch a2 directly.',
        resumeCommand: 'sprawl resume run-layout',
      },
    })

    // Default [5] Result diff peek targets promoted source branch a2, not a0
    expect(
      resolveDiffPeekRequest({
        state,
        selectedAgentId: 'a0',
        isResultActive: true,
        selectionMovedOnResult: false,
      }),
    ).toEqual({ agentId: 'a2', isDeliverable: true })

    // Prefer deliverable chip also targets promoted source branch a2
    expect(
      resolveDiffPeekRequest({
        state,
        selectedAgentId: 'a1',
        isResultActive: false,
        selectionMovedOnResult: false,
        preferDeliverable: true,
      }),
    ).toEqual({ agentId: 'a2', isDeliverable: true })

    // Explicit selection moved to a1 on [5] Result still inspects a1 without marking deliverable
    expect(
      resolveDiffPeekRequest({
        state,
        selectedAgentId: 'a1',
        isResultActive: true,
        selectionMovedOnResult: true,
      }),
    ).toEqual({ agentId: 'a1' })

    // Selecting a2 explicitly on [5] Result marks it as the deliverable
    expect(
      resolveDiffPeekRequest({
        state,
        selectedAgentId: 'a2',
        isResultActive: true,
        selectionMovedOnResult: true,
      }),
    ).toEqual({ agentId: 'a2', isDeliverable: true })
  })

  it('resolveNavigationUpdateForState moves selection off a finished child branch that auto-hides', () => {
    const nextState = makeState({
      status: 'running',
      agents: [
        {
          id: 'a0',
          parentId: null,
          depth: 0,
          hypothesis: 'Lead',
          harness: 'claude',
          status: 'sleeping',
          ageLabel: '2m',
        },
        {
          id: 'a1',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Finished selected branch',
          harness: 'pi',
          status: 'completed',
          ageLabel: '1m',
        },
        {
          id: 'a2',
          parentId: 'a0',
          depth: 1,
          hypothesis: 'Live sibling',
          harness: 'agy',
          status: 'running',
          ageLabel: '1m',
        },
      ],
    })
    const collapsedUpdate = resolveNavigationUpdateForState({
      nextState,
      selectedAgentId: 'a1',
      activeTab: 'channel',
      narrowPane: 'channel',
      lastAutoSwitchedResultKey: undefined,
      showFinished: false,
    })
    expect(collapsedUpdate.selectedAgentId).toBe('a2')

    const expandedUpdate = resolveNavigationUpdateForState({
      nextState,
      selectedAgentId: 'a1',
      activeTab: 'channel',
      narrowPane: 'channel',
      lastAutoSwitchedResultKey: undefined,
      showFinished: true,
    })
    expect(expandedUpdate.selectedAgentId).toBe('a1')
  })
})
