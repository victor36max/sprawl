import { describe, expect, it } from 'vitest'
import {
  dismissOpenUserQuestions,
  formatUserQuestionAnswerPrompt,
  resolveUserQuestionAnswerText,
} from '@/orchestrator/user-question'
import type { OrchestratorEvent } from '@/orchestrator/types'
import { SprawlStore } from '@/store/index'

describe('orchestrator user-question helpers', () => {
  it('resolves numeric choice replies to the matching option label and preserves free-text replies', () => {
    const question = {
      options: [
        { label: 'Keep backwards compat', description: 'Preserve v1' },
        { label: 'Breaking v2 cleanup' },
      ],
    }

    expect(resolveUserQuestionAnswerText(question, '1')).toEqual({
      answerText: 'Keep backwards compat',
      selectedOptionIndex: 1,
      selectedOptionLabel: 'Keep backwards compat',
    })
    expect(resolveUserQuestionAnswerText(question, '2')).toEqual({
      answerText: 'Breaking v2 cleanup',
      selectedOptionIndex: 2,
      selectedOptionLabel: 'Breaking v2 cleanup',
    })
    expect(resolveUserQuestionAnswerText(question, '3')).toEqual({
      answerText: '3',
    })
    expect(resolveUserQuestionAnswerText(question, '  Keep v1 only for CLI  ')).toEqual({
      answerText: 'Keep v1 only for CLI',
    })
    expect(resolveUserQuestionAnswerText({ options: null }, '1')).toEqual({
      answerText: '1',
    })
  })

  it('formats explicit Q&A resume prompts with optional context and active children', () => {
    const prompt = formatUserQuestionAnswerPrompt({
      question: {
        id: 'q-1234',
        runId: 'run-1',
        agentId: 'a0',
        question: 'Which database driver?',
        context: 'SQLite is bundled; Postgres requires setup.',
        options: [{ label: 'SQLite' }, { label: 'Postgres' }],
        status: 'answered',
        answer: 'SQLite',
        createdAt: '2027-01-02T00:00:00.000Z',
        answeredAt: '2027-01-02T00:01:00.000Z',
      },
      answer: 'SQLite',
      selectedOptionIndex: 1,
      activeChildren: [
        {
          id: 'a1',
          status: 'running',
          depth: 1,
          profileName: 'codex',
          hypothesis: 'Benchmark storage',
        },
      ],
    })

    expect(prompt).toContain('User Answer to Your Question (`q-1234`)')
    expect(prompt).toContain('Which database driver?')
    expect(prompt).toContain('SQLite is bundled')
    expect(prompt).toContain('**User Choice (#1):** SQLite')
    expect(prompt).toContain('Currently Active Child Specialists (1)')
    expect(prompt).toContain('`a1`')
  })

  it('dismisses pending questions cleanly and emits user_question_resolved events', () => {
    const store = SprawlStore.open(':memory:')
    try {
      const { run, channels } = store.createRun({
        id: 'run-dismiss',
        prompt: 'Test dismiss',
        mode: 'repo',
        rootPath: '/tmp/repo',
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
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
        status: 'sleeping',
        workspacePath: '/tmp/repo/a0',
        scopedChannelId: channels.rootScoped.id,
      })
      const created = store.createUserQuestion({
        runId: run.id,
        agentId: 'a0',
        question: 'Confirm scope?',
      })
      const emitted: OrchestratorEvent[] = []

      const dismissed = dismissOpenUserQuestions({
        runId: run.id,
        store,
        reason: 'interrupted_by_user',
        emit: (ev) => emitted.push(ev),
      })

      expect(dismissed.map((q) => q.id)).toEqual([created.question.id])
      expect(dismissed[0]?.status).toBe('dismissed')
      expect(emitted).toHaveLength(1)
      expect(emitted[0]?.type).toBe('user_question_resolved')
      expect(store.getPendingUserQuestion(run.id)).toBeNull()
    } finally {
      store.close()
    }
  })
})
