import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildReadOnlyInspectState,
  buildScoreTrajectoryFromStore,
  collectBestScoreByAgent,
  formatElapsedLabel,
  formatRelativeAge,
  projectStoreChannels,
  readAgentStreamEntries,
} from '@/cli/tui-projection'
import { resolveRunDirectory, SprawlStore } from '@/store/index'
import { WINNER_PATCH_FILENAME } from '@/workspace/index'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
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

describe('cli/tui-projection', () => {
  it('formats elapsed labels and relative ages cleanly', () => {
    expect(formatElapsedLabel(0)).toBe('0m 00s')
    expect(formatElapsedLabel(95_000)).toBe('1m 35s')
    expect(formatElapsedLabel(3_720_000)).toBe('1h 02m')

    const now = Date.parse('2026-12-30T12:00:00.000Z')
    expect(formatRelativeAge('invalid-date', now)).toBe('0s')
    expect(formatRelativeAge('2026-12-30T11:59:15.000Z', now)).toBe('45s')
    expect(formatRelativeAge('2026-12-30T11:45:00.000Z', now)).toBe('15m')
    expect(formatRelativeAge('2026-12-30T09:00:00.000Z', now)).toBe('3h')
  })

  it('projects numeric score trajectory, channel messages, and read-only inspect state from store and JSONL logs', () => {
    const root = makeTempDir('sprawl-proj-')
    const runDir = resolveRunDirectory('run-proj-1', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => new Date('2026-12-30T11:00:00.000Z'),
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-1',
        prompt: 'Optimize cache hit rate',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
        rootPath: root,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 8,
        maxConcurrent: 2,
        verifyCmd: 'echo 1',
        verifyMode: 'numeric',
        verifyDirection: 'max',
      })

      const a1 = store.createAgent({
        id: 'a1',
        runId: run.id,
        depth: 0,
        hypothesis: 'LRU cache',
        angle: 'Baseline',
        profileName: 'agy',
        harness: 'agy',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      const p1 = store.createProposal({
        id: 'p1',
        runId: run.id,
        agentId: a1.id,
        summary: 'First pass',
      })
      store.recordProposalVerifierResult(p1.id, { exitCode: 0, output: '50', score: 50 })

      const p2 = store.createProposal({
        id: 'p2',
        runId: run.id,
        agentId: a1.id,
        summary: 'Second pass',
      })
      store.recordProposalVerifierResult(p2.id, { exitCode: 0, output: '75', score: 75 })

      store.postChannelMessage({
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: a1.id,
        senderLabel: a1.id,
        body: 'Segmented cache improved hit ratio by 50%',
      })
      store.postChannelMessage({
        runId: run.id,
        channelId: channels.deadEnds.id,
        senderAgentId: a1.id,
        senderLabel: a1.id,
        body: 'Lock-free ring regressed tail latency',
      })
      store.postChannelMessage({
        runId: run.id,
        channelId: channels.global.id,
        senderAgentId: null,
        senderLabel: 'user',
        body: 'Focus on memory footprint',
      })

      writeFileSync(
        runDir.agentLogPath(a1.id),
        [
          JSON.stringify({
            timestamp: '2026-12-30T11:01:02.000Z',
            kind: 'tool_call',
            text: 'read_file cache.ts',
          }),
          JSON.stringify({
            timestamp: '2026-12-30T11:01:05.000Z',
            kind: 'error',
            message: 'minor retry',
          }),
          'plain text log line',
        ].join('\n'),
        'utf8',
      )

      const proposals = store.listProposals(run.id)
      const trajectory = buildScoreTrajectoryFromStore(run, proposals)
      expect(trajectory).toHaveLength(2)
      expect(trajectory[0]?.score).toBe(50)
      expect(trajectory[1]?.score).toBe(75)

      const bestScores = collectBestScoreByAgent(proposals, 'max')
      expect(bestScores.get('a1')).toBe(75)

      const projected = projectStoreChannels({
        store,
        runId: run.id,
        channels: store.getChannelsByRun(run.id),
        workerById: new Map([[a1.id, a1]]),
        leadingAgentId: a1.id,
        nowMs: Date.parse('2026-12-30T11:05:00.000Z'),
      })
      expect(projected.findings).toHaveLength(1)
      expect(projected.findings[0]?.highlighted).toBe(true)
      expect(projected.deadEnds).toHaveLength(1)
      expect(projected.deadEnds[0]?.isConflict).toBe(true)
      expect(projected.channelMessages).toHaveLength(1)
      expect(projected.channelMessages[0]?.badge).toBe('GLOBAL')

      const logs = readAgentStreamEntries(runDir, [a1])
      expect(logs.map((entry) => entry.kind)).toEqual(['tool', 'error', 'output'])
      expect(logs[0]?.timestamp).toBe('11:01:02')

      const state = buildReadOnlyInspectState(
        store,
        runDir,
        store.getRun(run.id)!,
        Date.parse('2026-12-30T11:05:00.000Z'),
      )
      expect(state.readOnly).toBe(true)
      expect(state.verifyMode).toBe('numeric')
      expect(state.agents[0]?.isLeading).toBe(true)
      expect(state.scoreTrajectory).toHaveLength(2)
      expect(state.findings).toHaveLength(1)
      expect(state.streamEntries).toHaveLength(3)
    } finally {
      store.close()
    }
  })

  it('sanitizes HTML error payloads in text and raw agent log lines while preserving fenced HTML and tool outputs', () => {
    const root = makeTempDir('sprawl-proj-html-')
    const runDir = resolveRunDirectory('run-proj-html', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => new Date('2026-12-30T11:00:00.000Z'),
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-html',
        prompt: 'Inspect sanitized HTML stream entries',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
        rootPath: root,
        branchFactor: 2,
        maxDepth: 1,
        maxAgents: 4,
        maxConcurrent: 2,
      })

      const a1 = store.createAgent({
        id: 'a1',
        runId: run.id,
        depth: 0,
        hypothesis: 'H1',
        angle: 'A1',
        profileName: 'pi',
        harness: 'pi',
        status: 'failed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      const htmlWafPayload = [
        '<!DOCTYPE html><html><head><title>Unable to load site</title>',
        '<style>body { display: none; }</style></head>',
        '<body><svg viewBox="0 0 24 24"><path d="M0 0 L24 24"/></svg>',
        '<h1>Unable to load site</h1>',
        '<p>Access blocked by Cloudflare WAF. Ray ID: abcdef1234567890</p></body></html>',
      ].join(' ')
      const fencedHtmlSnippet =
        'HTML example:\n```html\n<!DOCTYPE html><html><body>Hello</body></html>\n```'
      const toolHtmlOutput = '<!DOCTYPE html><html><body>Fetched page content</body></html>'
      const rawHtmlLine =
        '<!DOCTYPE html><html><head><title>502 Bad Gateway</title><style>.x{color:red}</style></head><body><h1>502 Bad Gateway</h1></body></html>'

      writeFileSync(
        runDir.agentLogPath(a1.id),
        [
          JSON.stringify({
            timestamp: '2026-12-30T11:02:01.000Z',
            type: 'text',
            text: htmlWafPayload,
          }),
          JSON.stringify({
            timestamp: '2026-12-30T11:02:02.000Z',
            type: 'text',
            text: fencedHtmlSnippet,
          }),
          JSON.stringify({
            timestamp: '2026-12-30T11:02:03.000Z',
            type: 'tool_result',
            text: toolHtmlOutput,
          }),
          rawHtmlLine,
        ].join('\n'),
        'utf8',
      )

      const entries = readAgentStreamEntries(runDir, [a1])
      expect(entries).toHaveLength(4)

      expect(entries[0]?.kind).toBe('error')
      expect(entries[0]?.timestamp).toBe('11:02:01')
      expect(entries[0]?.text).toContain('Unable to load site')
      expect(entries[0]?.text).toContain('Ray ID: abcdef1234567890')
      expect(entries[0]?.text).not.toContain('<style>')
      expect(entries[0]?.text).not.toContain('<svg>')
      expect(entries[0]?.text).not.toContain('<!DOCTYPE')

      expect(entries[1]?.kind).toBe('output')
      expect(entries[1]?.text).toContain('```html')
      expect(entries[1]?.text).toContain('<body>Hello</body>')

      expect(entries[2]?.kind).toBe('tool')
      expect(entries[2]?.text).toBe(toolHtmlOutput)

      expect(entries[3]?.kind).toBe('error')
      expect(entries[3]?.text).toContain('502 Bad Gateway')
      expect(entries[3]?.text).not.toContain('<style>')
      expect(entries[3]?.text).not.toContain('<!DOCTYPE')
    } finally {
      store.close()
    }
  })

  it('preserves normal prose log lines mentioning HTML/SVG tags as output without corrupting them to errors', () => {
    const root = makeTempDir('sprawl-proj-prose-tags-')
    const runDir = resolveRunDirectory('run-proj-prose-tags', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => new Date('2026-12-30T11:00:00.000Z'),
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-prose-tags',
        prompt: 'Inspect prose mentioning HTML tags',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
        rootPath: root,
        branchFactor: 2,
        maxDepth: 1,
        maxAgents: 4,
        maxConcurrent: 2,
      })

      const a1 = store.createAgent({
        id: 'a1',
        runId: run.id,
        depth: 0,
        hypothesis: 'H1',
        angle: 'A1',
        profileName: 'agy',
        harness: 'agy',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      const proseLines = [
        'I will fix the <svg> icon alignment in the sidebar.',
        'Check the <head> and <title> tags, and move inline <style> and <script> blocks out of <body>.',
        'Make sure <html> has lang="en" and insert the analytics tag before </body>.',
      ]

      writeFileSync(
        runDir.agentLogPath(a1.id),
        proseLines
          .map((text, idx) =>
            JSON.stringify({
              timestamp: `2026-12-30T11:03:0${String(idx + 1)}.000Z`,
              type: 'text',
              text,
            }),
          )
          .join('\n'),
        'utf8',
      )

      const entries = readAgentStreamEntries(runDir, [a1])
      expect(entries).toHaveLength(3)
      for (let i = 0; i < proseLines.length; i += 1) {
        expect(entries[i]?.kind).toBe('output')
        expect(entries[i]?.text).toBe(proseLines[i])
      }

      const state = buildReadOnlyInspectState(store, runDir, run)
      expect(state.agents[0]?.scopedChannelId).toBe(channels.rootScoped.id)
      expect(state.agents[0]?.scopedChannelName).toBe('#root')
    } finally {
      store.close()
    }
  })

  it('builds rich CompletionSummaryView for completed runs so read-only sprawl inspect auto-focuses [5] Result', () => {
    const root = makeTempDir('sprawl-proj-complete-')
    const runDir = resolveRunDirectory('run-proj-complete', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => new Date('2026-12-31T05:00:00.000Z'),
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-complete',
        prompt: 'Synthesize final architecture recommendation',
        mode: 'repo',
        workspaceMode: 'worktree',
        rootPath: root,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })

      const a0 = store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Root synthesis lead',
        angle: 'Synthesis',
        profileName: 'claude-lead',
        harness: 'claude',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      const critic = store.createAgent({
        id: 'critic-1',
        runId: run.id,
        depth: 0,
        role: 'critic',
        hypothesis: 'Adversarial critic',
        angle: 'Verification',
        profileName: 'pi',
        harness: 'pi',
        status: 'completed',
        workspacePath: root,
      })

      const winner = store.createProposal({
        id: 'prop-win',
        runId: run.id,
        agentId: a0.id,
        summary: '# Synthesized Answer\n\nAll specialist findings integrated cleanly.',
        artifacts: ['docs/architecture.md'],
      })
      store.recordProposalCriticVerdict(winner.id, {
        criticAgentId: critic.id,
        verdict: 'approved',
        feedback: 'Complete and verified.',
      })
      store.recordProposalHumanDecision(winner.id, 'accepted')
      store.setRunWinnerProposal(run.id, winner.id)
      store.updateRunStatus(run.id, 'completed')
      store.appendEvent({
        runId: run.id,
        agentId: a0.id,
        kind: 'run_finished',
        payload: {
          outcome: 'accepted',
          stopReason: 'Human accepted proposal prop-win from agent a0',
          winnerProposalId: winner.id,
          reportPath: runDir.resultFilePath('SPRAWL_REPORT.md'),
          promotionTarget: 'branch sprawl/run-proj-complete',
          diffStats: {
            filesChanged: 2,
            insertions: 64,
            deletions: 8,
            files: ['src/a.ts', 'src/b.ts'],
          },
        },
      })

      const state = buildReadOnlyInspectState(
        store,
        runDir,
        store.getRun(run.id)!,
        Date.parse('2026-12-31T05:05:00.000Z'),
      )
      expect(state.readOnly).toBe(true)
      expect(state.status).toBe('completed')
      expect(state.completion).toMatchObject({
        outcome: 'completed',
        winnerAgentId: 'a0',
        winnerHarness: 'claude',
        winnerProfile: 'claude-lead',
        winnerProposalId: 'prop-win',
        winnerSummary: '# Synthesized Answer\n\nAll specialist findings integrated cleanly.',
        criticVerdict: 'approved',
        criticFeedback: 'Complete and verified.',
        promotionTarget: 'branch sprawl/run-proj-complete',
        reportPath: runDir.resultFilePath('SPRAWL_REPORT.md'),
        artifacts: ['docs/architecture.md'],
        diffStats: {
          filesChanged: 2,
          insertions: 64,
          deletions: 8,
          files: ['src/a.ts', 'src/b.ts'],
        },
      })
    } finally {
      store.close()
    }
  })

  it('infers winner.patch promotion target on read-only inspect when run_finished omits promotionTarget', () => {
    const root = makeTempDir('sprawl-proj-patch-fallback-')
    const runDir = resolveRunDirectory('run-proj-patch', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => new Date('2026-12-31T05:00:00.000Z'),
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-patch',
        prompt: 'Promote via squash patch without persisted promotionTarget',
        mode: 'repo',
        workspaceMode: 'worktree',
        rootPath: root,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })

      const a0 = store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Root synthesis lead',
        angle: 'Synthesis',
        profileName: 'claude-lead',
        harness: 'claude',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      const winner = store.createProposal({
        id: 'prop-patch-win',
        runId: run.id,
        agentId: a0.id,
        summary: 'Final patch solution.',
      })
      store.setRunWinnerProposal(run.id, winner.id)
      store.updateRunStatus(run.id, 'completed')
      store.appendEvent({
        runId: run.id,
        agentId: a0.id,
        kind: 'run_finished',
        payload: {
          outcome: 'accepted',
          stopReason: 'Human accepted proposal prop-patch-win',
          winnerProposalId: winner.id,
        },
      })

      // Without winner.patch on disk, worktree repo runs fall back to branch sprawl/<run-id>
      const branchState = buildReadOnlyInspectState(store, runDir, store.getRun(run.id)!)
      expect(branchState.completion?.promotionTarget).toBe('branch sprawl/run-proj-patch')

      // Once winner.patch exists in result/, inspect infers the patch path instead of branch
      const expectedPatchPath = runDir.resultFilePath(WINNER_PATCH_FILENAME)
      writeFileSync(expectedPatchPath, 'diff --git a/a.ts b/a.ts\n', 'utf8')
      const patchState = buildReadOnlyInspectState(store, runDir, store.getRun(run.id)!)
      expect(patchState.completion?.promotionTarget).toBe(`patch ${expectedPatchPath}`)
    } finally {
      store.close()
    }
  })
})
