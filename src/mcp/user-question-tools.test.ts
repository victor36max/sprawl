import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_HEADLESS_ASSUMPTION,
  executeAskUser,
  McpToolError,
  WAITING_FOR_USER_MESSAGE,
  type UserQuestionRequestedEvent,
} from '@/mcp/index'
import { SprawlStore } from '@/store/index'

function createFixture(headless = false): { readonly store: SprawlStore; readonly runId: string } {
  const store = SprawlStore.open(':memory:')
  const { run, channels } = store.createRun({
    id: 'run-ask-1',
    prompt: 'Design CLI plugin API',
    mode: 'repo',
    rootPath: '/tmp/repo',
    branchFactor: 3,
    maxDepth: 2,
    maxAgents: 10,
    maxConcurrent: 3,
    config: { headless },
  })
  store.createAgent({
    id: 'a0',
    runId: run.id,
    parentId: null,
    depth: 0,
    role: 'worker',
    hypothesis: 'Lead',
    angle: 'Lead',
    profileName: 'p1',
    harness: 'pi',
    status: 'running',
    workspacePath: '/tmp/repo/a0',
    scopedChannelId: channels.rootScoped.id,
  })
  store.createAgent({
    id: 'a1',
    runId: run.id,
    parentId: 'a0',
    depth: 1,
    role: 'worker',
    hypothesis: 'Child',
    angle: 'Child',
    profileName: 'p2',
    harness: 'codex',
    status: 'running',
    workspacePath: '/tmp/repo/a1',
    scopedChannelId: channels.rootScoped.id,
  })
  return { store, runId: run.id }
}

describe('ask_user tool execution', () => {
  it('persists pending question in interactive mode, returns waiting_for_user, and supersedes older pending questions', async () => {
    const { store, runId } = createFixture(false)
    const events: UserQuestionRequestedEvent[] = []
    try {
      const first = await executeAskUser({
        store,
        callbacks: {
          onUserQuestionRequested: (ev) => {
            events.push(ev)
          },
        },
        context: { runId, agentId: 'a0' },
        rawInput: {
          question: 'Should we preserve backwards compatibility with v1 config?',
          context: 'Dropping v1 removes 400 lines of migration glue.',
          options: [
            { label: 'Keep v1 compat', description: 'Non-breaking' },
            { label: 'Drop v1', description: 'Cleaner API' },
          ],
        },
      })

      expect(first.status).toBe('waiting_for_user')
      if (first.status !== 'waiting_for_user') {
        throw new Error('Expected waiting_for_user')
      }
      expect(first.message).toBe(WAITING_FOR_USER_MESSAGE)
      expect(store.getPendingUserQuestion(runId)?.id).toBe(first.question_id)
      expect(events).toHaveLength(1)
      expect(events[0]?.autoProceeded).toBe(false)

      const second = await executeAskUser({
        store,
        callbacks: {
          onUserQuestionRequested: (ev) => {
            events.push(ev)
          },
        },
        context: { runId, agentId: 'a0' },
        rawInput: {
          question: 'Confirm target Node version?',
        },
      })

      expect(second.status).toBe('waiting_for_user')
      if (second.status !== 'waiting_for_user') {
        throw new Error('Expected waiting_for_user')
      }
      expect(second.superseded_question_ids).toEqual([first.question_id])
      expect(store.getUserQuestion(first.question_id)?.status).toBe('dismissed')
      expect(store.getPendingUserQuestion(runId)?.id).toBe(second.question_id)
    } finally {
      store.close()
    }
  })

  it('auto-proceeds immediately in headless mode and records user_question_requested event', async () => {
    const { store, runId } = createFixture(true)
    const onRequested = vi.fn()
    try {
      const withCustomDefault = await executeAskUser({
        store,
        callbacks: { onUserQuestionRequested: onRequested },
        context: { runId, agentId: 'a0' },
        rawInput: {
          question: 'Use ESM or dual CJS/ESM output?',
          options: [{ label: 'ESM only' }, { label: 'Dual' }],
          default_if_headless: 'Use ESM only to match package.json type=module.',
        },
      })

      expect(withCustomDefault).toEqual({
        status: 'headless_auto_proceed',
        question_id: expect.any(String),
        assumption: 'Use ESM only to match package.json type=module.',
      })
      expect(store.getPendingUserQuestion(runId)).toBeNull()
      const persisted = store.getUserQuestion(withCustomDefault.question_id)
      expect(persisted?.status).toBe('auto_proceeded')
      expect(persisted?.answer).toBe('Use ESM only to match package.json type=module.')
      expect(onRequested).toHaveBeenCalledTimes(1)
      expect(onRequested.mock.calls[0]?.[0]?.autoProceeded).toBe(true)

      const withFallbackDefault = await executeAskUser({
        store,
        callbacks: {},
        context: { runId, agentId: 'a0' },
        rawInput: { question: 'Which formatter preset?' },
      })
      expect(withFallbackDefault.status).toBe('headless_auto_proceed')
      if (withFallbackDefault.status === 'headless_auto_proceed') {
        expect(withFallbackDefault.assumption).toBe(DEFAULT_HEADLESS_ASSUMPTION)
      }
    } finally {
      store.close()
    }
  })

  it('rejects child agents with ROLE_PERMISSION_DENIED, terminal agents with AGENT_NOT_ACTIVE, and invalid options', async () => {
    const { store, runId } = createFixture(false)
    try {
      await expect(
        executeAskUser({
          store,
          callbacks: {},
          context: { runId, agentId: 'a1' },
          rawInput: { question: 'Can child ask user?' },
        }),
      ).rejects.toMatchObject({
        code: 'ROLE_PERMISSION_DENIED',
        message: expect.stringContaining('#root'),
      })

      store.transitionAgentStatus('a0', 'completed')
      await expect(
        executeAskUser({
          store,
          callbacks: {},
          context: { runId, agentId: 'a0' },
          rawInput: { question: 'Terminal lead?' },
        }),
      ).rejects.toMatchObject({ code: 'AGENT_NOT_ACTIVE' })

      await expect(
        executeAskUser({
          store,
          callbacks: {},
          context: { runId, agentId: 'a0' },
          rawInput: { question: 'Too few options', options: [{ label: 'Only one' }] },
        }),
      ).rejects.toBeInstanceOf(McpToolError)
    } finally {
      store.close()
    }
  })
})
