import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs'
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
  resolveActiveFollowUpContext,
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

    writeFileSync(path.join(repoDir, '.gitignore'), 'ignored.log\n', 'utf8')
    writeFileSync(path.join(repoDir, 'app.ts'), 'export const value = 1\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
    const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
    }).trim()

    writeFileSync(path.join(repoDir, 'app.ts'), 'export const value = 42\n', 'utf8')
    writeFileSync(path.join(repoDir, 'notes.md'), '# Findings\nVerified edge cases.\n', 'utf8')
    writeFileSync(path.join(repoDir, 'new-module.ts'), 'export const created = true\n', 'utf8')
    writeFileSync(path.join(repoDir, 'ignored.log'), 'should be excluded by gitignore\n', 'utf8')
    writeFileSync(path.join(repoDir, 'binary.bin'), Buffer.from([0x00, 0x01, 0x02]))
    mkdirSync(path.join(repoDir, 'subdir'))

    const evidence = await collectWorkspaceEvidence({
      mode: 'repo',
      workspacePath: repoDir,
      baseCommit,
      artifacts: ['notes.md', 'binary.bin', 'subdir', 'missing.txt', '../escape.txt'],
    })

    // Line 1 of `git status --short` must preserve its leading space for unstaged edits.
    expect(evidence.statusSummary?.split('\n')[0]).toBe(' M app.ts')
    expect(evidence.diff).toContain('+export const value = 42')
    expect(evidence.untrackedFiles?.map((entry) => entry.path)).toContain('new-module.ts')
    expect(evidence.untrackedFiles?.map((entry) => entry.path)).not.toContain('ignored.log')
    const untrackedModule = evidence.untrackedFiles?.find((entry) => entry.path === 'new-module.ts')
    expect(untrackedModule?.exists).toBe(true)
    expect(untrackedModule?.preview).toContain('export const created = true')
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

  it('blocks symlink escapes outside workspace/shared roots while permitting symlinks inside allowed roots and handles unborn repos', async () => {
    const repoDir = makeTempDir('sprawl-critic-unborn-')
    const sharedDir = makeTempDir('sprawl-critic-shared-')
    const outsideDir = makeTempDir('sprawl-critic-outside-')

    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
    writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET_CREDENTIAL\n', 'utf8')
    writeFileSync(path.join(sharedDir, 'shared-note.md'), 'Shared evidence OK\n', 'utf8')
    writeFileSync(path.join(repoDir, 'fresh.ts'), 'export const unborn = 1\n', 'utf8')

    symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(repoDir, 'escape-link.txt'))
    symlinkSync(path.join(sharedDir, 'shared-note.md'), path.join(repoDir, 'shared-link.md'))

    const evidence = await collectWorkspaceEvidence({
      mode: 'repo',
      workspacePath: repoDir,
      sharedDir,
      artifacts: ['escape-link.txt', 'shared-link.md'],
    })

    expect(evidence.statusSummary).toContain('?? fresh.ts')
    expect(evidence.artifacts[0]).toMatchObject({
      path: 'escape-link.txt',
      exists: false,
      preview: null,
      note: 'Skipped: path resolves outside the isolated workspace and shared directory',
    })
    expect(evidence.artifacts[1]).toMatchObject({
      path: 'shared-link.md',
      exists: true,
    })
    expect(evidence.artifacts[1]?.preview).toContain('Shared evidence OK')

    // Untracked symlink escaping the repo must also be blocked (never leaking secret content).
    const untrackedEscape = evidence.untrackedFiles?.find(
      (entry) => entry.path === 'escape-link.txt',
    )
    expect(untrackedEscape).toMatchObject({
      exists: false,
      preview: null,
    })
    const untrackedFresh = evidence.untrackedFiles?.find((entry) => entry.path === 'fresh.ts')
    expect(untrackedFresh?.preview).toContain('export const unborn = 1')

    // Prompt renders untracked workspace files when there is no tracked diff yet.
    const store = SprawlStore.open(path.join(makeTempDir('sprawl-critic-unborn-db-'), 'state.db'))
    try {
      const { run } = store.createRun({
        id: 'run-unborn',
        prompt: 'Create fresh module',
        mode: 'repo',
        rootPath: repoDir,
        branchFactor: 2,
        maxDepth: 1,
        maxAgents: 4,
        maxConcurrent: 2,
      })
      const worker = store.createAgent({
        id: 'w1',
        runId: run.id,
        depth: 0,
        hypothesis: 'H1',
        angle: 'A1',
        profileName: 'agy-high',
        harness: 'agy',
        workspacePath: repoDir,
      })
      const proposal = store.createProposal({
        runId: run.id,
        agentId: worker.id,
        summary: 'Added fresh.ts',
      })
      const prompt = buildCriticUserPrompt({
        run,
        proposal,
        proposingAgent: worker,
        evidence,
        deadEnds: [],
      })
      expect(prompt).toContain('## Untracked Workspace Files')
      expect(prompt).toContain('export const unborn = 1')
      expect(prompt).not.toContain('TOP_SECRET_CREDENTIAL')
      expect(prompt).not.toContain('No git diff or declared artifact files were provided')
    } finally {
      store.close()
    }
  })

  it('excludes .sprawl/config.json from Critic git status, diff, and untracked files even without .gitignore', async () => {
    const repoDir = makeTempDir('sprawl-critic-exclude-sprawl-')
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
    writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 1\n', 'utf8')
    execFileSync('git', ['add', 'app.ts'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

    mkdirSync(path.join(repoDir, '.sprawl'), { recursive: true })
    writeFileSync(path.join(repoDir, '.sprawl', 'config.json'), '{"branchFactor":5}\n', 'utf8')

    const evidenceOnlyConfig = await collectWorkspaceEvidence({
      mode: 'repo',
      workspacePath: repoDir,
      artifacts: [],
    })
    expect(evidenceOnlyConfig.statusSummary).toBeNull()
    expect(evidenceOnlyConfig.diff).toBeNull()
    expect(evidenceOnlyConfig.untrackedFiles).toEqual([])

    writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 2\n', 'utf8')
    const evidenceWithEdit = await collectWorkspaceEvidence({
      mode: 'repo',
      workspacePath: repoDir,
      artifacts: [],
    })
    expect(evidenceWithEdit.statusSummary).toContain('app.ts')
    expect(evidenceWithEdit.statusSummary).not.toContain('.sprawl')
    expect(evidenceWithEdit.diff).toContain('export const v = 2')
    expect(evidenceWithEdit.diff).not.toContain('.sprawl')
    expect(evidenceWithEdit.untrackedFiles).toEqual([])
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

    // Unmatched double quotes in prose preceding raw JSON must not break extraction.
    const withOddProseQuotes = parseCriticVerdict(
      'Found syntax error: missing closing " on line 14 (e.g. echo "unterminated).\n' +
        '{"verdict":"rejected","critique":"Parser crashes on unmatched \\" quote","issues":["Handle unterminated string literal"]}',
    )
    expect(withOddProseQuotes).toEqual({
      ok: true,
      value: {
        verdict: 'rejected',
        critique: 'Parser crashes on unmatched " quote',
        issues: ['Handle unterminated string literal'],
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

  it('scopes Critic system and user prompts to active follow-ups (Q&A and scope-narrowing) and resolves follow-up context from store', () => {
    const dir = makeTempDir('sprawl-critic-followup-')
    const store = SprawlStore.open(path.join(dir, 'state.db'))

    try {
      const { run, channels } = store.createRun({
        id: 'run-critic-followup',
        prompt: 'Redesign all 22 3D models and re-render every asset',
        mode: 'repo',
        rootPath: dir,
        branchFactor: 3,
        maxDepth: 2,
        maxAgents: 12,
        maxConcurrent: 3,
      })
      const lead = store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Frame and coordinate',
        angle: 'Root lead',
        profileName: 'agy-high',
        harness: 'agy',
        workspacePath: dir,
        scopedChannelId: channels.rootScoped.id,
      })

      // Non-follow-up run resolves null
      expect(resolveActiveFollowUpContext(store, run)).toBeNull()

      // Q&A follow-up after a failed run (no diff / artifacts expected)
      const qaProposal = store.createProposal({
        runId: run.id,
        agentId: lead.id,
        summary:
          'The previous run failed because depth-0 lead a0 exceeded its 8-turn budget while coordinating cohort 2.',
      })

      const followUpSystem = buildCriticSystemPrompt({ isFollowUp: true })
      expect(followUpSystem).toContain('Active Follow-Up Request')
      expect(followUpSystem).toContain('DO NOT reject')
      expect(followUpSystem).toContain('why fail?')

      const qaUserPrompt = buildCriticUserPrompt({
        run,
        proposal: qaProposal,
        proposingAgent: lead,
        evidence: { diff: null, statusSummary: null, artifacts: [] },
        deadEnds: [],
        followUp: {
          message: 'why fail?',
          previousStatus: 'failed',
          previousWinnerProposalId: null,
          previousWinnerSummary: null,
        },
      })
      expect(qaUserPrompt).toContain('## Active Follow-Up Request (Primary Objective)')
      expect(qaUserPrompt).toContain('why fail?')
      expect(qaUserPrompt).toContain('Do NOT reject')
      expect(qaUserPrompt).toContain('## Background Context: Original Run Prompt')
      expect(qaUserPrompt).toContain('Redesign all 22 3D models')
      expect(qaUserPrompt).toContain('Prior Run Status: failed')
      expect(qaUserPrompt).toContain(
        'For direct Q&A, diagnostic, status, or explanation follow-ups',
      )
      expect(qaUserPrompt.indexOf('Active Follow-Up Request')).toBeLessThan(
        qaUserPrompt.indexOf('Background Context: Original Run Prompt'),
      )

      // Persisted activeFollowUp in run.config resolves cleanly
      const priorWinner = store.createProposal({
        runId: run.id,
        agentId: lead.id,
        summary: 'Completed 20 of 22 models cleanly.',
      })
      store.updateRunConfig(run.id, {
        config: {
          ...run.config,
          activeFollowUp: {
            message: 'why fail?',
            previousStatus: 'failed',
            previousWinnerProposalId: null,
            previousWinnerSummary: null,
          },
        },
      })
      expect(resolveActiveFollowUpContext(store, store.getRun(run.id)!)).toEqual({
        message: 'why fail?',
        previousStatus: 'failed',
        previousWinnerProposalId: null,
        previousWinnerSummary: null,
      })

      // Scope-narrowing follow-up via follow_up_started event takes precedence as latest follow-up
      store.appendEvent({
        runId: run.id,
        agentId: lead.id,
        kind: 'follow_up_started',
        payload: {
          message: 'just fix model #7 seam alignment',
          previousStatus: 'completed',
          previousWinnerProposalId: priorWinner.id,
        },
      })
      const resolvedNarrowed = resolveActiveFollowUpContext(store, store.getRun(run.id)!)
      expect(resolvedNarrowed).toEqual({
        message: 'just fix model #7 seam alignment',
        previousStatus: 'completed',
        previousWinnerProposalId: priorWinner.id,
        previousWinnerSummary: 'Completed 20 of 22 models cleanly.',
      })

      const narrowedPrompt = buildCriticUserPrompt({
        run,
        proposal: store.createProposal({
          runId: run.id,
          agentId: lead.id,
          summary: 'Fixed seam alignment on model #7 only.',
        }),
        proposingAgent: lead,
        evidence: {
          diff: '+aligned seam on model 7',
          statusSummary: ' M model7.scad',
          artifacts: [],
        },
        deadEnds: [],
        followUp: resolvedNarrowed,
      })
      expect(narrowedPrompt).toContain('just fix model #7 seam alignment')
      expect(narrowedPrompt).toContain('Prior Run Status: completed')
      expect(narrowedPrompt).toContain(`Prior Winner Proposal ID: ${priorWinner.id}`)
      expect(narrowedPrompt).toContain('Completed 20 of 22 models cleanly.')
    } finally {
      store.close()
    }
  })

  it('prevents cross-wave metadata leakage and resolves crash-window persisted follow-up context cleanly', () => {
    const dir = makeTempDir('sprawl-critic-cross-wave-')
    const store = SprawlStore.open(path.join(dir, 'state.db'))
    try {
      const { run } = store.createRun({
        id: 'run-critic-cross-wave',
        prompt: 'Build and verify all widgets',
        mode: 'non-repo',
        rootPath: dir,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })

      const lead = store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Root lead',
        angle: 'Coordination',
        profileName: 'agy-high',
        harness: 'agy',
        status: 'running',
        workspacePath: dir,
      })

      const wave1Winner = store.createProposal({
        runId: run.id,
        agentId: lead.id,
        summary: 'Wave 1 delivered all base widgets.',
      })

      // Wave 1 persisted activeFollowUp with a winner
      store.updateRunConfig(run.id, {
        config: {
          ...run.config,
          activeFollowUp: {
            message: 'polish widget #1',
            previousStatus: 'completed',
            previousWinnerProposalId: wave1Winner.id,
            previousWinnerSummary: wave1Winner.summary,
          },
        },
      })

      // 1. Wave 2 follow_up_started after failure (previousWinnerProposalId: null) must NOT
      //    leak Wave 1's previousWinnerProposalId or summary from stale run.config.activeFollowUp.
      const wave2Event = store.appendEvent({
        runId: run.id,
        agentId: lead.id,
        kind: 'follow_up_started',
        payload: {
          message: 'why fail?',
          previousStatus: 'failed',
          previousWinnerProposalId: null,
          previousWinnerSummary: null,
        },
      })
      expect(resolveActiveFollowUpContext(store, store.getRun(run.id)!)).toEqual({
        message: 'why fail?',
        previousStatus: 'failed',
        previousWinnerProposalId: null,
        previousWinnerSummary: null,
      })

      // 2. Even if a newer wave event omits previousStatus / previousWinnerProposalId keys,
      //    fields from a different persisted wave must never leak across waves.
      const wave3Event = store.appendEvent({
        runId: run.id,
        agentId: lead.id,
        kind: 'follow_up_started',
        payload: {
          message: 'summarize current status',
        },
      })
      expect(wave3Event.id).toBeGreaterThan(wave2Event.id)
      expect(resolveActiveFollowUpContext(store, store.getRun(run.id)!)).toEqual({
        message: 'summarize current status',
        previousStatus: null,
        previousWinnerProposalId: null,
        previousWinnerSummary: null,
      })

      // 3. Crash window: initializeFollowUpRunRecord writes Wave 4 to run.config.activeFollowUp
      //    with afterEventId = wave3Event.id, then crashes before activateFollowUpLeadAndDeliver
      //    appends Wave 4's follow_up_started event. Persisted Wave 4 MUST win over stale Wave 3.
      store.updateRunConfig(run.id, {
        config: {
          ...run.config,
          activeFollowUp: {
            message: 'fix regression in widget #3',
            previousStatus: 'failed',
            previousWinnerProposalId: null,
            previousWinnerSummary: null,
            afterEventId: wave3Event.id,
          },
        },
      })
      expect(resolveActiveFollowUpContext(store, store.getRun(run.id)!)).toEqual({
        message: 'fix regression in widget #3',
        previousStatus: 'failed',
        previousWinnerProposalId: null,
        previousWinnerSummary: null,
      })

      // 4. Once Wave 4 activates and appends its follow_up_started event (id > afterEventId),
      //    the new event resolves cleanly.
      store.appendEvent({
        runId: run.id,
        agentId: lead.id,
        kind: 'follow_up_started',
        payload: {
          message: 'fix regression in widget #3',
          previousStatus: 'failed',
          previousWinnerProposalId: null,
          previousWinnerSummary: null,
        },
      })
      expect(resolveActiveFollowUpContext(store, store.getRun(run.id)!)).toEqual({
        message: 'fix regression in widget #3',
        previousStatus: 'failed',
        previousWinnerProposalId: null,
        previousWinnerSummary: null,
      })
    } finally {
      store.close()
    }
  })
})
