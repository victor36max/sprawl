import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SprawlStore } from '@/store/index'
import {
  buildCriticFormatRepairPrompt,
  buildCriticSystemPrompt,
  buildCriticUserPrompt,
  collectDeadEndMessages,
  collectWorkspaceEvidence,
  formatCriticFeedback,
  formatProposerCritiqueWakeMessage,
  parseCriticVerdict,
} from '@/verify/critic-prompt'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('critic prompt, workspace evidence, and verdict parser', () => {
  it('collects git diff in repo mode and bounded artifact previews while rejecting traversal', async () => {
    const repoDir = makeTempDir('sprawl-critic-repo-')
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@sprawl.local'], {
      cwd: repoDir,
      stdio: 'ignore',
    })
    execFileSync('git', ['config', 'user.name', 'Sprawl Test'], { cwd: repoDir, stdio: 'ignore' })

    writeFileSync(path.join(repoDir, 'app.ts'), 'export const value = 1\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
    const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
    }).trim()

    writeFileSync(path.join(repoDir, 'app.ts'), 'export const value = 42\n', 'utf8')
    writeFileSync(path.join(repoDir, 'notes.md'), '# Findings\nVerified edge cases.\n', 'utf8')
    writeFileSync(path.join(repoDir, 'binary.bin'), Buffer.from([0x00, 0x01, 0x02]))
    mkdirSync(path.join(repoDir, 'subdir'))

    const evidence = await collectWorkspaceEvidence({
      mode: 'repo',
      workspacePath: repoDir,
      baseCommit,
      artifacts: ['notes.md', 'binary.bin', 'subdir', 'missing.txt', '../escape.txt'],
    })

    expect(evidence.statusSummary).toContain('app.ts')
    expect(evidence.diff).toContain('+export const value = 42')
    expect(evidence.artifacts).toHaveLength(5)
    expect(evidence.artifacts[0]).toMatchObject({
      path: 'notes.md',
      exists: true,
    })
    expect(evidence.artifacts[0]?.preview).toContain('Verified edge cases.')
    expect(evidence.artifacts[1]).toMatchObject({
      path: 'binary.bin',
      exists: true,
      preview: null,
    })
    expect(evidence.artifacts[2]).toMatchObject({
      path: 'subdir',
      exists: true,
      preview: null,
      note: 'Directory artifact',
    })
    expect(evidence.artifacts[3]).toMatchObject({
      path: 'missing.txt',
      exists: false,
    })
    expect(evidence.artifacts[4]).toMatchObject({
      path: '../escape.txt',
      exists: false,
      note: 'Skipped: path lies outside the isolated workspace and shared directory',
    })
  })

  it('collects #dead-ends without mutating worker read watermarks and renders full critic prompt', () => {
    const dir = makeTempDir('sprawl-critic-store-')
    const store = SprawlStore.open(path.join(dir, 'state.db'))

    try {
      const { run, channels } = store.createRun({
        id: 'run-critic-prompt',
        prompt: 'Design a lock-free work queue',
        mode: 'non-repo',
        rootPath: dir,
        branchFactor: 3,
        maxDepth: 2,
        maxAgents: 10,
        maxConcurrent: 3,
      })
      const worker = store.createAgent({
        id: 'a1',
        runId: run.id,
        depth: 0,
        hypothesis: 'Ring buffer with CAS',
        angle: 'Wait-free SPSC',
        profileName: 'agy-high',
        harness: 'agy',
        workspacePath: dir,
        scopedChannelId: channels.rootScoped.id,
      })
      store.postChannelMessage({
        runId: run.id,
        channelId: channels.deadEnds.id,
        senderAgentId: null,
        senderLabel: 'a2',
        body: 'Mutex-backed list failed latency target',
      })
      const proposal = store.createProposal({
        runId: run.id,
        agentId: worker.id,
        summary: 'Implemented bounded SPSC queue with tests',
        artifacts: ['design.md'],
      })

      const deadEnds = collectDeadEndMessages(store, run.id)
      expect(deadEnds).toEqual(['[a2] Mutex-backed list failed latency target'])
      // Worker's unread watermark on #dead-ends remains 0.
      expect(store.getMessageReadWatermark(worker.id, channels.deadEnds.id)).toBe(0)

      const systemPrompt = buildCriticSystemPrompt()
      expect(systemPrompt).toContain('Adversarial Critic')
      expect(systemPrompt).toContain('"verdict": "approved" | "rejected"')

      const userPrompt = buildCriticUserPrompt({
        run,
        proposal,
        proposingAgent: worker,
        evidence: {
          diff: '+queue.push(item)',
          statusSummary: 'M queue.ts',
          artifacts: [{ path: 'design.md', exists: true, preview: 'Queue design' }],
        },
        deadEnds,
      })
      expect(userPrompt).toContain('Design a lock-free work queue')
      expect(userPrompt).toContain('Implemented bounded SPSC queue with tests')
      expect(userPrompt).toContain('+queue.push(item)')
      expect(userPrompt).toContain('Queue design')
      expect(userPrompt).toContain('Mutex-backed list failed latency target')
      expect(buildCriticFormatRepairPrompt('bad json')).toContain('bad json')
    } finally {
      store.close()
    }
  })

  it('parses direct, fenced, and prose-embedded Critic verdicts and validates rejection critiques', () => {
    const direct = parseCriticVerdict(
      JSON.stringify({
        verdict: 'approved',
        critique: 'All invariants hold.',
        issues: [],
        strengths: ['Covers boundary cases'],
        confidence: 0.92,
      }),
    )
    expect(direct).toEqual({
      ok: true,
      value: {
        verdict: 'approved',
        critique: 'All invariants hold.',
        issues: [],
        strengths: ['Covers boundary cases'],
        confidence: 0.92,
      },
    })

    const fenced = parseCriticVerdict(
      [
        'Let me inspect the diff carefully.',
        '```json',
        '{"verdict": "REJECTED", "feedback": "Race condition on empty queue", "issues": ["Unchecked wraparound"], "confidence": 1.5}',
        '```',
      ].join('\n'),
    )
    expect(fenced).toEqual({
      ok: true,
      value: {
        verdict: 'rejected',
        critique: 'Race condition on empty queue',
        issues: ['Unchecked wraparound'],
        strengths: [],
        confidence: 1,
      },
    })

    const embedded = parseCriticVerdict(
      'Analysis complete. Final object: {"verdict":"rejected","issues":["Missing retry backoff"]}',
    )
    expect(embedded).toEqual({
      ok: true,
      value: {
        verdict: 'rejected',
        critique: 'Missing retry backoff',
        issues: ['Missing retry backoff'],
        strengths: [],
        confidence: null,
      },
    })

    expect(parseCriticVerdict('')).toMatchObject({ ok: false })
    expect(parseCriticVerdict('Looks good to me!')).toMatchObject({ ok: false })
    expect(parseCriticVerdict('{"verdict": "maybe", "critique": "unsure"}')).toMatchObject({
      ok: false,
    })
    expect(parseCriticVerdict('{"verdict": "rejected", "critique": "   "}')).toMatchObject({
      ok: false,
    })

    if (fenced.ok) {
      const formatted = formatCriticFeedback(fenced.value)
      expect(formatted).toContain('Race condition on empty queue')
      expect(formatted).toContain('- Unchecked wraparound')

      const wake = formatProposerCritiqueWakeMessage(
        {
          id: 'p1',
          runId: 'r1',
          agentId: 'a1',
          summary: 'sum',
          artifacts: [],
          verifierExitCode: null,
          verifierScore: null,
          verifierOutput: null,
          criticAgentId: 'c1',
          criticVerdict: 'rejected',
          criticFeedback: formatted,
          humanDecision: null,
          createdAt: '2026-12-30T10:00:00.000Z',
          updatedAt: '2026-12-30T10:00:00.000Z',
        },
        {
          id: 'c1',
          runId: 'r1',
          parentId: null,
          depth: 0,
          role: 'critic',
          hypothesis: 'critique',
          angle: 'refutation',
          profileName: 'pi-default',
          harness: 'pi',
          model: null,
          status: 'completed',
          cliSessionId: null,
          workspacePath: '/tmp',
          scopedChannelId: null,
          turnCount: 1,
          tokensIn: 0,
          tokensOut: 0,
          costUsd: 0,
          lastActivityAt: '2026-12-30T10:00:00.000Z',
          createdAt: '2026-12-30T10:00:00.000Z',
          updatedAt: '2026-12-30T10:00:00.000Z',
        },
        fenced.value,
      )
      expect(wake).toContain('REJECTED proposal p1')
      expect(wake).toContain('pi-default/pi')
    }
  })
})
