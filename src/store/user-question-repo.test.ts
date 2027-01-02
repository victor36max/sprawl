import { describe, expect, it } from 'vitest'
import {
  answerUserQuestion,
  createUserQuestion,
  dismissPendingUserQuestions,
  dismissUserQuestion,
  getPendingUserQuestion,
  getUserQuestion,
  listUserQuestionsByRun,
  SprawlStore,
  StoreNotFoundError,
  StoreValidationError,
} from '@/store/index'

function createFixtureStore(): { readonly store: SprawlStore; readonly runId: string } {
  let tick = 0
  const clock = () => {
    tick += 1000
    return new Date(Date.parse('2027-01-02T00:00:00.000Z') + tick)
  }
  const store = SprawlStore.open(':memory:', { clock })
  const { run, channels } = store.createRun({
    id: 'run-q-1',
    prompt: 'Clarify API contract',
    mode: 'repo',
    rootPath: '/tmp/repo',
    branchFactor: 3,
    maxDepth: 2,
    maxAgents: 10,
    maxConcurrent: 3,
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
  return { store, runId: run.id }
}

describe('user_questions store repository', () => {
  it('persists, retrieves, lists, and answers pending user questions with ISO-8601 timestamps', () => {
    const { store, runId } = createFixtureStore()
    try {
      const created = store.createUserQuestion({
        runId,
        agentId: 'a0',
        question: 'Which auth scheme should we target?',
        context: 'Both OAuth2 and API keys exist in the repo.',
        options: [
          { label: 'OAuth2', description: 'Use existing PKCE flow' },
          { label: 'API Keys' },
        ],
      })

      expect(created.dismissedPreviousIds).toEqual([])
      expect(created.question.status).toBe('pending')
      expect(created.question.answer).toBeNull()
      expect(created.question.answeredAt).toBeNull()
      expect(created.question.options).toEqual([
        { label: 'OAuth2', description: 'Use existing PKCE flow' },
        { label: 'API Keys' },
      ])

      expect(getPendingUserQuestion(store.db, runId)?.id).toBe(created.question.id)
      expect(getUserQuestion(store.db, created.question.id)?.question).toBe(
        'Which auth scheme should we target?',
      )

      const answered = store.answerUserQuestion(created.question.id, 'OAuth2')
      expect(answered.status).toBe('answered')
      expect(answered.answer).toBe('OAuth2')
      expect(answered.answeredAt).not.toBeNull()
      expect(store.getPendingUserQuestion(runId)).toBeNull()

      expect(() => answerUserQuestion(store.db, created.question.id, 'Again')).toThrow(
        StoreValidationError,
      )
      expect(() => answerUserQuestion(store.db, 'missing', 'Yes')).toThrow(StoreNotFoundError)
      expect(() => answerUserQuestion(store.db, created.question.id, '   ')).toThrow(
        StoreValidationError,
      )
    } finally {
      store.close()
    }
  })

  it('supersedes prior pending questions atomically so at most one pending question exists', () => {
    const { store, runId } = createFixtureStore()
    try {
      const first = createUserQuestion(store.db, {
        runId,
        agentId: 'a0',
        question: 'First question?',
      })
      const second = createUserQuestion(store.db, {
        runId,
        agentId: 'a0',
        question: 'Second question?',
      })

      expect(second.dismissedPreviousIds).toEqual([first.question.id])
      const reloadedFirst = store.getUserQuestion(first.question.id)
      expect(reloadedFirst?.status).toBe('dismissed')
      expect(reloadedFirst?.answeredAt).not.toBeNull()

      expect(store.getPendingUserQuestion(runId)?.id).toBe(second.question.id)

      const dismissed = dismissPendingUserQuestions(store.db, runId)
      expect(dismissed.map((item) => item.id)).toEqual([second.question.id])
      expect(dismissed[0]?.status).toBe('dismissed')
      expect(store.getPendingUserQuestion(runId)).toBeNull()
      expect(dismissPendingUserQuestions(store.db, runId)).toEqual([])
    } finally {
      store.close()
    }
  })

  it('supports auto_proceeded questions, filtering, limits, and idempotent dismiss', () => {
    const { store, runId } = createFixtureStore()
    try {
      const auto = store.createUserQuestion({
        runId,
        agentId: 'a0',
        question: 'Use PostgreSQL or SQLite?',
        status: 'auto_proceeded',
        answer: 'Proceed with SQLite',
      })
      expect(auto.question.status).toBe('auto_proceeded')
      expect(auto.question.answer).toBe('Proceed with SQLite')
      expect(auto.question.answeredAt).not.toBeNull()

      const pending = store.createUserQuestion({
        runId,
        agentId: 'a0',
        question: 'Include migration rollback?',
      })

      expect(
        listUserQuestionsByRun(store.db, runId, { status: ['pending', 'auto_proceeded'] }),
      ).toHaveLength(2)
      expect(listUserQuestionsByRun(store.db, runId, { status: [] })).toEqual([])
      expect(listUserQuestionsByRun(store.db, runId, { agentId: 'a0', limit: 1 })).toHaveLength(1)
      expect(() => listUserQuestionsByRun(store.db, runId, { limit: 0 })).toThrow(
        StoreValidationError,
      )

      const dismissed = dismissUserQuestion(store.db, pending.question.id)
      expect(dismissed?.status).toBe('dismissed')
      // Idempotent second dismiss
      expect(dismissUserQuestion(store.db, pending.question.id)?.status).toBe('dismissed')
      expect(dismissUserQuestion(store.db, 'q-missing')).toBeNull()

      const pendingForHeadless = store.createUserQuestion({
        runId,
        agentId: 'a0',
        question: 'Choose retry backoff?',
      })
      const autoProceeded = store.autoProceedUserQuestion(
        pendingForHeadless.question.id,
        '  Use exponential backoff  ',
      )
      expect(autoProceeded.status).toBe('auto_proceeded')
      expect(autoProceeded.answer).toBe('Use exponential backoff')
      expect(autoProceeded.answeredAt).not.toBeNull()
      expect(store.getPendingUserQuestion(runId)).toBeNull()
      expect(() =>
        store.autoProceedUserQuestion(pendingForHeadless.question.id, 'Duplicate'),
      ).toThrow(StoreValidationError)
      expect(() => store.autoProceedUserQuestion('q-missing', 'Assumption')).toThrow()
    } finally {
      store.close()
    }
  })
})
