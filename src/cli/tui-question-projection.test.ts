import { describe, expect, it } from 'vitest'
import { projectStoreUserQuestions } from '@/cli/tui-question-projection'
import { SprawlStore, type AgentRecord } from '@/store/index'

describe('TUI user-question projection', () => {
  it('projects pending and answered user questions into Chat messages and pendingQuestion state', () => {
    const store = SprawlStore.open(':memory:')
    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-q',
        prompt: 'Test projection',
        mode: 'repo',
        rootPath: '/tmp/repo',
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })
      const lead = store.createAgent({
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
      const q1 = store.createUserQuestion({
        runId: run.id,
        agentId: 'a0',
        question: 'First question?',
        options: [{ label: 'Option A' }, { label: 'Option B' }],
      })
      store.answerUserQuestion(q1.question.id, 'Option A')
      const q2 = store.createUserQuestion({
        runId: run.id,
        agentId: 'a0',
        question: 'Second question?',
        context: 'Extra context',
      })

      const workerById = new Map<string, AgentRecord>([['a0', lead]])
      const projected = projectStoreUserQuestions({
        store,
        runId: run.id,
        workerById,
        nowMs: Date.now(),
      })

      expect(projected.questionMessages).toHaveLength(2)
      expect(projected.questionMessages[0]?.id).toBe(-5_000_001)
      expect(projected.questionMessages[1]?.id).toBe(-5_000_002)
      expect(projected.questionMessages[0]?.chatKind).toBe('user_question')
      expect(projected.questionMessages[0]?.userQuestion?.status).toBe('answered')
      expect(projected.questionMessages[0]?.userQuestion?.answer).toBe('Option A')
      expect(projected.questionMessages[1]?.userQuestion?.status).toBe('pending')
      expect(projected.questionMessages[1]?.userQuestion?.context).toBe('Extra context')
      expect(projected.pendingQuestion?.id).toBe(q2.question.id)
    } finally {
      store.close()
    }
  })
})
