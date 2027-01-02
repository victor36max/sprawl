import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildReadOnlyInspectState,
  formatElapsedLabel,
  formatRelativeAge,
  hydratePersistedDeliverableSummary,
  projectStoreChannels,
  readAgentStreamEntries,
} from '@/cli/tui-projection'
import { MIGRATIONS, resolveRunDirectory, runMigrations, SprawlStore } from '@/store/index'
import {
  BottomActionRailComponent,
  buildFallbackDiffPeekData,
  canShowBranchDiffChip,
  canShowDeliverableDiffChip,
  createExposureTheme,
  ResultFooterStripComponent,
  StreamInspectorView,
} from '@/tui/index'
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
      expect(projected.channelMessages).toHaveLength(2)
      expect(projected.channelMessages.some((m) => m.badge === 'GLOBAL')).toBe(true)
      expect(
        projected.channelMessages.some(
          (m) => m.chatKind === 'milestone' && m.storyBeat?.kind === 'dead_end_logged',
        ),
      ).toBe(true)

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
      expect(entries).toHaveLength(1)
      expect(entries[0]?.kind).toBe('output')
      expect(entries[0]?.eventKind).toBe('assistant_text')
      expect(entries[0]?.text).toBe(proseLines.join(''))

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

  it('replays structured JSONL logs (text, tool_call, tool_result, error, turn_complete) while skipping session/usage/exit metadata so inspect renders identically to live streaming', () => {
    const root = makeTempDir('sprawl-proj-structured-replay-')
    const runDir = resolveRunDirectory('run-proj-replay', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => new Date('2026-12-31T05:00:00.000Z'),
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-replay',
        prompt: 'Replay structured stream logs cleanly',
        mode: 'repo',
        workspaceMode: 'worktree',
        rootPath: root,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })

      const a1 = store.createAgent({
        id: 'a1',
        runId: run.id,
        depth: 0,
        hypothesis: 'Harness replay check',
        angle: 'Replay',
        profileName: 'claude',
        harness: 'claude',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      const hugeToolOutput = Array.from(
        { length: 80 },
        (_, i) => `export const line${String(i + 1)} = ${String(i + 1)} // ${'z'.repeat(60)}`,
      ).join('\n')

      writeFileSync(
        runDir.agentLogPath(a1.id),
        [
          JSON.stringify({
            timestamp: '2026-12-31T05:00:01.000Z',
            type: 'session',
            sessionId: 'sess-replay-123',
            raw: { event: 'init', secret_noise: 'should_never_render' },
          }),
          JSON.stringify({
            timestamp: '2026-12-31T05:00:02.000Z',
            type: 'text',
            text: 'Checking ',
          }),
          JSON.stringify({
            timestamp: '2026-12-31T05:00:02.200Z',
            type: 'text',
            text: '**the entry file** first.',
          }),
          JSON.stringify({
            timestamp: '2026-12-31T05:00:03.000Z',
            type: 'tool_call',
            toolCallId: 'toolu_1',
            toolName: 'Read',
            toolArgs: { file_path: 'src/index.ts', offset: 1, limit: 80 },
          }),
          JSON.stringify({
            timestamp: '2026-12-31T05:00:03.500Z',
            type: 'tool_result',
            toolCallId: 'toolu_1',
            toolName: 'Read',
            toolOutput: hugeToolOutput,
            isError: false,
          }),
          JSON.stringify({
            timestamp: '2026-12-31T05:00:04.000Z',
            type: 'usage',
            tokensIn: 2400,
            tokensOut: 320,
            costUsd: 0.02,
          }),
          JSON.stringify({
            timestamp: '2026-12-31T05:00:04.100Z',
            type: 'turn_complete',
            text: 'Checking **the entry file** first.',
          }),
          JSON.stringify({
            timestamp: '2026-12-31T05:00:04.200Z',
            type: 'exit',
            exitCode: 0,
          }),
        ].join('\n'),
        'utf8',
      )

      const entries = readAgentStreamEntries(runDir, [a1])
      expect(entries.map((e) => e.eventKind)).toEqual([
        'assistant_text',
        'tool_call',
        'tool_result',
        'system',
      ])
      expect(entries[0]?.text).toBe('Checking **the entry file** first.')
      expect(entries[1]).toMatchObject({
        toolCallId: 'toolu_1',
        toolName: 'Read',
        toolSummary: 'src/index.ts:L1+80',
      })
      expect(entries[2]).toMatchObject({
        toolCallId: 'toolu_1',
        toolName: 'Read',
        isError: false,
      })
      expect(entries[2]?.toolSummary).toContain('80 lines')
      expect(entries[2]?.text).not.toContain('line80')
      expect(entries[3]?.text).toBe('Turn 1 completed')

      // Render replayed state through StreamInspectorView and verify zero raw JSONL blobs
      const inspectState = buildReadOnlyInspectState(store, runDir, store.getRun(run.id)!)
      const view = new StreamInspectorView(
        inspectState,
        inspectState.agents[0],
        createExposureTheme({ color: 'none' }),
      )
      const rendered = view.render(100).map(stripTerminalSequences).join('\n')
      expect(rendered).toContain('Checking the entry file first.')
      expect(rendered).toContain('✓ Read')
      expect(rendered).toContain('src/index.ts:L1+80')
      expect(rendered).toContain('80 lines')
      expect(rendered).toContain('Turn 1 completed')
      expect(rendered).not.toContain('should_never_render')
      expect(rendered).not.toContain('"type":"session"')
      expect(rendered).not.toContain('"type":"usage"')
      expect(rendered).not.toContain('line80')
    } finally {
      store.close()
    }
  })

  it('coalesces >500 streaming text deltas before capping entries and collapses >4 KB JSON tool outputs on replay', () => {
    const root = makeTempDir('sprawl-proj-replay-coalesce-')
    const runDir = resolveRunDirectory('run-proj-coalesce', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => new Date('2026-12-31T05:10:00.000Z'),
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-coalesce',
        prompt: 'Preserve tool calls across >500-delta turns',
        mode: 'repo',
        workspaceMode: 'worktree',
        rootPath: root,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })

      const a1 = store.createAgent({
        id: 'a1',
        runId: run.id,
        depth: 0,
        hypothesis: 'Coalesced replay check',
        angle: 'Replay',
        profileName: 'claude',
        harness: 'claude',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      const largeJsonOutput = JSON.stringify({
        metrics: Array.from({ length: 240 }, (_, i) => ({
          idx: i,
          marker: `replay-json-secret-${String(i)}`,
        })),
      })

      const logLines: string[] = [
        JSON.stringify({
          timestamp: '2026-12-31T05:10:00.000Z',
          type: 'session',
          sessionId: 'sess-500',
        }),
        JSON.stringify({
          timestamp: '2026-12-31T05:10:01.000Z',
          type: 'tool_call',
          toolCallId: 'tc-early',
          toolName: 'fetch_metrics',
          toolArgs: { path: 'metrics.json' },
        }),
        JSON.stringify({
          timestamp: '2026-12-31T05:10:02.000Z',
          type: 'tool_result',
          toolCallId: 'tc-early',
          toolName: 'fetch_metrics',
          toolOutput: largeJsonOutput,
          isError: false,
        }),
        JSON.stringify({
          timestamp: '2026-12-31T05:10:03.000Z',
          type: 'turn_complete',
          text: 'Turn 1 done',
        }),
      ]

      // Emit 600 streaming text deltas in turn 2 (would overflow raw 500-line pre-slice)
      for (let i = 0; i < 600; i += 1) {
        logLines.push(
          JSON.stringify({
            timestamp: '2026-12-31T05:10:04.000Z',
            type: 'text',
            text: i === 0 ? 'Opening prose ' : i === 599 ? 'and closing prose.' : 'w ',
          }),
        )
      }

      logLines.push(
        JSON.stringify({
          timestamp: '2026-12-31T05:10:05.000Z',
          type: 'tool_call',
          toolCallId: 'tc-late',
          toolName: 'run_command',
          toolArgs: { command: 'bun test' },
        }),
        JSON.stringify({
          timestamp: '2026-12-31T05:10:06.000Z',
          type: 'tool_result',
          toolCallId: 'tc-late',
          toolName: 'run_command',
          toolOutput: 'ok\n',
          isError: false,
        }),
        JSON.stringify({
          timestamp: '2026-12-31T05:10:07.000Z',
          type: 'turn_complete',
          text: 'Turn 2 done',
        }),
      )

      writeFileSync(runDir.agentLogPath(a1.id), logLines.join('\n'), 'utf8')

      const entries = readAgentStreamEntries(runDir, [a1])
      expect(entries.map((e) => e.eventKind)).toEqual([
        'tool_call',
        'tool_result',
        'system',
        'assistant_text',
        'tool_call',
        'tool_result',
        'system',
      ])
      expect(entries[0]).toMatchObject({ toolCallId: 'tc-early', turnNumber: 1 })
      expect(entries[1]).toMatchObject({
        toolCallId: 'tc-early',
        toolOutputIsJson: true,
        turnNumber: 1,
      })
      expect(entries[2]).toMatchObject({ text: 'Turn 1 completed', turnNumber: 1 })
      expect(entries[3]).toMatchObject({ eventKind: 'assistant_text', turnNumber: 2 })
      expect(entries[3]?.text.startsWith('Opening prose ')).toBe(true)
      expect(entries[3]?.text.endsWith('and closing prose.')).toBe(true)
      expect(entries[6]).toMatchObject({ text: 'Turn 2 completed', turnNumber: 2 })

      const inspectState = buildReadOnlyInspectState(store, runDir, store.getRun(run.id)!)
      const view = new StreamInspectorView(
        inspectState,
        inspectState.agents[0],
        createExposureTheme({ color: 'none' }),
      )
      const rendered = view.render(100).map(stripTerminalSequences).join('\n')
      expect(rendered).toContain('✓ fetch_metrics')
      expect(rendered).toContain(`JSON output (${entries[1]?.toolSummary ?? ''}) · [v] expand`)
      expect(rendered).not.toContain('replay-json-secret-0')
      expect(rendered).toContain('✓ run_command')
      expect(rendered).toContain('Turn 2 completed')
    } finally {
      store.close()
    }
  })

  it('projects follow-up and proposal submission notices with clear badges in [1] Channel', () => {
    const root = makeTempDir('sprawl-proj-lifecycle-badges-')
    const runDir = resolveRunDirectory('run-proj-badges', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => new Date('2026-12-31T10:00:00.000Z'),
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-badges',
        prompt: 'Test channel lifecycle badges',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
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
        hypothesis: 'Lead',
        angle: 'Coord',
        profileName: 'agy',
        harness: 'agy',
        status: 'running',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      store.postChannelMessage({
        runId: run.id,
        channelId: channels.rootScoped.id,
        senderAgentId: null,
        senderLabel: 'human',
        body: 'why fail?',
        metadata: { kind: 'human_follow_up', targetAgentId: 'a0' },
      })
      store.postChannelMessage({
        runId: run.id,
        channelId: channels.rootScoped.id,
        senderAgentId: null,
        senderLabel: 'a0 (agy)',
        body: 'Delivered final solution prop-1.',
        metadata: { kind: 'proposal_submitted', nonWake: true, proposalId: 'prop-1' },
      })

      const projected = projectStoreChannels({
        store,
        runId: run.id,
        channels: store.getChannelsByRun(run.id),
        workerById: new Map([[a0.id, a0]]),
        leadingAgentId: null,
        nowMs: Date.parse('2026-12-31T10:01:00.000Z'),
      })

      expect(projected.channelMessages.map((m) => m.badge)).toEqual(['FOLLOW-UP', 'DELIVERABLE'])
      expect(projected.channelMessages.filter((m) => m.body === 'why fail?')).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('projects unified [1] Chat human turns, a0 replies, swarm milestones, and Deliverable cards with diffStats for live and inspect views', () => {
    const root = makeTempDir('sprawl-proj-chat-timeline-')
    const runDir = resolveRunDirectory('run-proj-chat', { cwd: root, homeDir: root })
    let tick = Date.parse('2027-01-01T11:00:00.000Z')
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => {
        tick += 60_000
        return new Date(tick)
      },
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-chat',
        prompt: 'Build unified chat timeline',
        mode: 'repo',
        workspaceMode: 'worktree',
        rootPath: root,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 3,
      })

      const a0 = store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Root lead',
        angle: 'Lead',
        profileName: 'pi-lead',
        harness: 'pi',
        status: 'sleeping',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      store.createAgent({
        id: 'a1',
        runId: run.id,
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Latency child',
        angle: 'Latency',
        profileName: 'claude',
        harness: 'claude',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      store.postChannelMessage({
        runId: run.id,
        channelId: channels.rootScoped.id,
        senderAgentId: null,
        senderLabel: 'human',
        body: 'Steer toward latency optimization',
        metadata: { kind: 'human_message', delivery: 'steered', targetAgentId: 'a0' },
      })

      store.appendEvent({
        runId: run.id,
        agentId: 'a0',
        kind: 'children_spawned',
        payload: { parentId: 'a0', childIds: ['a1', 'a2'] },
      })

      store.postChannelMessage({
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: 'a1',
        senderLabel: 'a1',
        body: 'Measured 41% p99 drop.',
      })

      store.appendEvent({
        runId: run.id,
        agentId: 'a1',
        kind: 'branch_completed',
        payload: { targetAgentId: 'a1', completedAgentIds: ['a1'], summary: null },
      })

      store.postChannelMessage({
        runId: run.id,
        channelId: channels.rootScoped.id,
        senderAgentId: a0.id,
        senderLabel: 'a0 (pi-lead)',
        body: 'Verified **a1** findings; ready to promote.',
        metadata: { kind: 'lead_reply' },
      })

      const proposal = store.createProposal({
        id: 'prop-chat-1',
        runId: run.id,
        agentId: a0.id,
        summary: 'Optimized queue batching and added regression tests.',
        artifacts: ['bench.json'],
      })
      store.recordProposalHumanDecision(proposal.id, 'accepted')
      store.setRunWinnerProposal(run.id, proposal.id)

      store.appendEvent({
        runId: run.id,
        agentId: a0.id,
        kind: 'deliverable_ready',
        payload: {
          proposalId: proposal.id,
          agentId: a0.id,
          checkpointNumber: 1,
          reportPath: '/tmp/SPRAWL_REPORT.md',
          promotionTarget: 'branch sprawl/run-proj-chat',
          diffStats: { filesChanged: 2, insertions: 45, deletions: 10, files: ['src/q.ts'] },
        },
      })

      store.postChannelMessage({
        runId: run.id,
        channelId: channels.rootScoped.id,
        senderAgentId: a0.id,
        senderLabel: 'a0 (pi-lead)',
        body: 'Optimized queue batching',
        metadata: {
          kind: 'deliverable_ready',
          proposalId: proposal.id,
          checkpointNumber: 1,
          promotionTarget: 'branch sprawl/run-proj-chat',
          reportPath: '/tmp/SPRAWL_REPORT.md',
          artifacts: ['bench.json'],
        },
      })

      store.postChannelMessage({
        runId: run.id,
        channelId: channels.rootScoped.id,
        senderAgentId: null,
        senderLabel: 'system',
        body: 'Interrupted a0',
        metadata: { kind: 'agent_interrupted', agentId: 'a0', activeChildIds: ['a2'] },
      })

      store.postChannelMessage({
        runId: run.id,
        channelId: channels.rootScoped.id,
        senderAgentId: null,
        senderLabel: 'system',
        body: 'Stopped a0 and 1 child',
        metadata: { kind: 'active_stopped', leadAgentId: 'a0', stoppedChildIds: ['a2'] },
      })

      const inspectState = buildReadOnlyInspectState(
        store,
        runDir,
        store.getRun(run.id)!,
        tick + 30_000,
      )
      expect(inspectState.readOnly).toBe(true)
      expect(inspectState.completion?.promotionTarget).toBe('branch sprawl/run-proj-chat')
      expect(inspectState.completion?.diffStats?.filesChanged).toBe(2)

      const kinds = inspectState.channelMessages.map((m) => m.chatKind)
      expect(kinds).toEqual([
        'human',
        'milestone',
        'milestone',
        'lead_reply',
        'milestone',
        'deliverable',
        'milestone',
        'milestone',
      ])
      expect(inspectState.channelMessages[0]?.deliveryStatus).toBe('steered')
      expect(inspectState.channelMessages[1]?.body).toBe('a0 fanned out a1 [claude], a2')
      expect(inspectState.channelMessages[2]?.body).toBe('Cohort settled · a1 complete')
      expect(inspectState.channelMessages[4]?.body).toBe(
        'Deliverable promoted · branch sprawl/run-proj-chat',
      )
      expect(inspectState.channelMessages[5]?.deliverable?.diffStats?.insertions).toBe(45)
      expect(inspectState.channelMessages[6]?.body).toContain('a0 interrupted by user')
      expect(inspectState.channelMessages[7]?.body).toBe('Stopped a0 + 1 child')
    } finally {
      store.close()
    }
  })

  it('populates unreadMentions on waiting (sleeping/queued) agents in buildReadOnlyInspectState while omitting them on running/terminal agents', () => {
    const root = makeTempDir('sprawl-proj-unread-mentions-')
    const runDir = resolveRunDirectory('run-proj-mentions', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => new Date('2027-01-01T12:00:00.000Z'),
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-mentions',
        prompt: 'Inspect waiting unread mentions',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
        rootPath: root,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })

      store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Lead sleeping',
        angle: 'Lead',
        profileName: 'agy',
        harness: 'agy',
        status: 'sleeping',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })
      store.createAgent({
        id: 'a1',
        runId: run.id,
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Queued peer',
        angle: 'B1',
        profileName: 'pi',
        harness: 'pi',
        status: 'queued',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })
      store.createAgent({
        id: 'a2',
        runId: run.id,
        parentId: 'a0',
        depth: 1,
        hypothesis: 'Running peer',
        angle: 'B2',
        profileName: 'claude',
        harness: 'claude',
        status: 'running',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      store.postChannelMessage({
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: 'a2',
        senderLabel: 'a2 (claude)',
        body: 'Ping @a0 and @a1 to verify cache metrics',
        metadata: { mentions: ['a0', 'a1'], wakeTargets: ['a0', 'a1'] },
      })
      store.postChannelMessage({
        runId: run.id,
        channelId: channels.rootScoped.id,
        senderAgentId: 'a2',
        senderLabel: 'a2 (claude)',
        body: 'Second ping for @a1 and @a2',
        metadata: { mentions: ['a1', 'a2'], wakeTargets: ['a1'] },
      })

      const inspectState = buildReadOnlyInspectState(store, runDir, store.getRun(run.id)!)
      expect(inspectState.readOnly).toBe(true)

      const byId = new Map(inspectState.agents.map((agent) => [agent.id, agent]))
      expect(byId.get('a0')?.unreadMentions).toBe(1)
      expect(byId.get('a1')?.unreadMentions).toBe(2)
      expect(byId.get('a2')?.unreadMentions).toBeUndefined()
    } finally {
      store.close()
    }
  })

  it('projects structured #dead-ends metadata (rootCause, evidence, reopenIf) while keeping legacy plain #dead-ends compatible', () => {
    const root = makeTempDir('sprawl-proj-dead-ends-')
    const runDir = resolveRunDirectory('run-proj-dead-ends', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => new Date('2026-12-30T11:00:00.000Z'),
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-dead-ends',
        prompt: 'Structured dead-ends projection test',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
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
        hypothesis: 'Root lead',
        angle: 'Coord',
        profileName: 'agy',
        harness: 'agy',
        status: 'running',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      const msg1 = store.postChannelMessage({
        runId: run.id,
        channelId: channels.deadEnds.id,
        senderAgentId: a0.id,
        senderLabel: 'a0 (agy)',
        body: '[Pruned Branch] a1',
        metadata: {
          type: 'branch_pruned',
          deadEnd: {
            hypothesis: 'Static slab pool allocator',
            angle: 'Fixed 4KB slab ring',
            rootCause: 'Tail queueing at 64 concurrent requests',
            evidence: 'bench/slab.test.ts p99=88ms',
            reopenIf: 'Dynamic spillover queue is added',
            targetAgentId: 'a1',
            prunedAgentIds: ['a1', 'a1.1'],
            source: 'prune_branch',
          },
        },
      })

      const msg2 = store.postChannelMessage({
        runId: run.id,
        channelId: channels.deadEnds.id,
        senderAgentId: a0.id,
        senderLabel: 'a0 (agy)',
        body: 'Bloom filter precheck fails above 1M entries',
        metadata: {
          deadEnd: {
            hypothesis: 'Bloom filter precheck fails above 1M entries',
            rootCause: '10-bit hash saturates past 12% load factor',
            evidence: 'bloom.test.ts fp=19%',
            reopenIf: 'Memory budget >= 512MB',
            source: 'post_message',
          },
        },
      })

      const msgPlainSingle = store.postChannelMessage({
        runId: run.id,
        channelId: channels.deadEnds.id,
        senderAgentId: a0.id,
        senderLabel: 'a0 (agy)',
        body: 'Static cache OOMs at 100k keys',
        metadata: {
          deadEnd: {
            hypothesis: 'Static cache OOMs at 100k keys',
            rootCause: 'Static cache OOMs at 100k keys',
            reopenIf: 'New evidence or changed constraints invalidate the recorded root cause',
            source: 'post_message',
          },
        },
      })

      const msgPlainMulti = store.postChannelMessage({
        runId: run.id,
        channelId: channels.deadEnds.id,
        senderAgentId: a0.id,
        senderLabel: 'a0 (agy)',
        body: 'Static cache OOMs at 100k keys\nTested 64MB and 128MB caps, both failed.',
        metadata: {
          deadEnd: {
            hypothesis: 'Static cache OOMs at 100k keys',
            rootCause: 'Static cache OOMs at 100k keys Tested 64MB and 128MB caps, both failed.',
            reopenIf: 'New evidence or changed constraints invalidate the recorded root cause',
            source: 'post_message',
          },
        },
      })

      store.postChannelMessage({
        runId: run.id,
        channelId: channels.deadEnds.id,
        senderAgentId: a0.id,
        senderLabel: 'a0 (agy)',
        body: 'Plain legacy dead-end note',
      })

      const projected = projectStoreChannels({
        store,
        runId: run.id,
        channels: store.getChannelsByRun(run.id),
        workerById: new Map([[a0.id, a0]]),
        leadingAgentId: null,
        nowMs: Date.parse('2026-12-30T11:05:00.000Z'),
      })

      expect(projected.deadEnds).toHaveLength(5)
      expect(projected.deadEnds[0]).toMatchObject({
        id: msg1.id,
        title: 'Static slab pool allocator',
        statusTag: `#${String(msg1.id)} · 5m ago`,
        body: 'Pruned `a1` · Angle: Fixed 4KB slab ring · 2 agents pruned',
        deadEnd: {
          hypothesis: 'Static slab pool allocator',
          rootCause: 'Tail queueing at 64 concurrent requests',
          evidence: 'bench/slab.test.ts p99=88ms',
          reopenIf: 'Dynamic spillover queue is added',
        },
      })
      expect(projected.deadEnds[1]).toMatchObject({
        id: msg2.id,
        title: 'Bloom filter precheck fails above 1M entries',
        body: '',
        deadEnd: {
          hypothesis: 'Bloom filter precheck fails above 1M entries',
          rootCause: '10-bit hash saturates past 12% load factor',
          evidence: 'bloom.test.ts fp=19%',
          reopenIf: 'Memory budget >= 512MB',
        },
      })
      // Plain post_message omitting structured fields does not duplicate title/body into Root Cause
      expect(projected.deadEnds[2]).toMatchObject({
        id: msgPlainSingle.id,
        title: 'Static cache OOMs at 100k keys',
        body: '',
        deadEnd: {
          hypothesis: 'Static cache OOMs at 100k keys',
          rootCause: '',
          reopenIf: 'New evidence or changed constraints invalidate the recorded root cause',
        },
      })
      expect(projected.deadEnds[3]).toMatchObject({
        id: msgPlainMulti.id,
        title: 'Static cache OOMs at 100k keys',
        body: 'Tested 64MB and 128MB caps, both failed.',
        deadEnd: {
          hypothesis: 'Static cache OOMs at 100k keys',
          rootCause: '',
          reopenIf: 'New evidence or changed constraints invalidate the recorded root cause',
        },
      })
      expect(projected.deadEnds[4]?.deadEnd).toBeUndefined()
      expect(projected.deadEnds[4]?.body).toBe('Plain legacy dead-end note')
    } finally {
      store.close()
    }
  })

  it('hydrates composedFrom provenance from persisted branch_cherry_picked events on [5] Result summary', () => {
    const store = SprawlStore.open(':memory:')
    try {
      const { run, channels } = store.createRun({
        id: 'run-composed-hydrate',
        prompt: 'Compose a1 + a2',
        mode: 'repo',
        workspaceMode: 'worktree',
        rootPath: '/tmp/repo',
        baseCommit: 'abc123',
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })
      const a0 = store.createAgent({
        id: 'a0',
        runId: run.id,
        parentId: null,
        depth: 0,
        hypothesis: 'Lead',
        angle: 'Compose',
        profileName: 'claude',
        harness: 'claude',
        status: 'completed',
        workspacePath: '/tmp/repo/wt/a0',
        scopedChannelId: channels.rootScoped.id,
      })
      store.appendEvent({
        runId: run.id,
        agentId: a0.id,
        kind: 'branch_cherry_picked',
        payload: { sourceAgentId: 'a1', targetAgentId: 'a0', paths: ['src/fix.ts'] },
      })
      store.appendEvent({
        runId: run.id,
        agentId: a0.id,
        kind: 'branch_cherry_picked',
        payload: { sourceAgentId: 'a2', targetAgentId: 'a0', paths: ['src/fix.test.ts'] },
      })
      // Duplicate sourceAgentId should be deduplicated cleanly
      store.appendEvent({
        runId: run.id,
        agentId: a0.id,
        kind: 'branch_cherry_picked',
        payload: { sourceAgentId: 'a1', targetAgentId: 'a0', paths: ['src/extra.ts'] },
      })

      const proposal = store.createProposal({
        runId: run.id,
        agentId: a0.id,
        summary: 'Composed verified solution from a1 and a2',
      })
      store.setRunWinnerProposal(run.id, proposal.id)
      store.updateRunStatus(run.id, 'completed')

      const refreshedRun = store.getRun(run.id)!
      const hydrated = hydratePersistedDeliverableSummary({
        store,
        run: refreshedRun,
        includeTerminalWithoutDeliverable: true,
      })
      expect(hydrated?.composedFrom).toEqual(['a1', 'a2'])
    } finally {
      store.close()
    }
  })

  it('does not leak composedFrom provenance on winnerless failed or cancelled terminal runs', () => {
    const store = SprawlStore.open(':memory:')
    try {
      const { run, channels } = store.createRun({
        id: 'run-composed-winnerless',
        prompt: 'Cancelled run after partial cherry-pick',
        mode: 'repo',
        workspaceMode: 'worktree',
        rootPath: '/tmp/repo',
        baseCommit: 'abc123',
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })
      const a0 = store.createAgent({
        id: 'a0',
        runId: run.id,
        parentId: null,
        depth: 0,
        hypothesis: 'Lead',
        angle: 'Compose',
        profileName: 'claude',
        harness: 'claude',
        status: 'cancelled',
        workspacePath: '/tmp/repo/wt/a0',
        scopedChannelId: channels.rootScoped.id,
      })
      store.appendEvent({
        runId: run.id,
        agentId: a0.id,
        kind: 'branch_cherry_picked',
        payload: { sourceAgentId: 'a1', targetAgentId: 'a0', paths: ['src/fix.ts'] },
      })
      store.updateRunStatus(run.id, 'cancelled')

      const refreshedRun = store.getRun(run.id)!
      const hydrated = hydratePersistedDeliverableSummary({
        store,
        run: refreshedRun,
        includeTerminalWithoutDeliverable: true,
      })
      expect(hydrated?.outcome).toBe('cancelled')
      expect(hydrated?.winnerAgentId).toBeUndefined()
      expect(hydrated?.composedFrom).toBeUndefined()
    } finally {
      store.close()
    }
  })

  it('projects persisted specialization and turnBudget onto AgentNodeView and handles historical v2 read-only DBs cleanly', () => {
    const root = makeTempDir('sprawl-proj-roles-')
    const runDir = resolveRunDirectory('run-proj-roles', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => new Date('2027-01-01T08:00:00.000Z'),
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-roles',
        prompt: 'Inspect specialization badges',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
        rootPath: root,
        branchFactor: 3,
        maxDepth: 2,
        maxAgents: 8,
        maxConcurrent: 3,
      })

      store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Root lead',
        angle: 'Lead',
        profileName: 'agy',
        harness: 'agy',
        status: 'sleeping',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })
      store.createAgent({
        id: 'a1',
        runId: run.id,
        parentId: 'a0',
        depth: 1,
        specialization: 'falsifier',
        turnBudget: 2,
        hypothesis: 'Repro bug',
        angle: 'Falsifier',
        profileName: 'claude',
        harness: 'claude',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })
      store.createAgent({
        id: 'a2',
        runId: run.id,
        parentId: 'a0',
        depth: 1,
        specialization: 'synthesizer',
        turnBudget: 4,
        hypothesis: 'Compose fix',
        angle: 'Synthesizer',
        profileName: 'pi',
        harness: 'pi',
        status: 'running',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      const state = buildReadOnlyInspectState(store, runDir, store.getRun(run.id)!)
      const byId = new Map(state.agents.map((a) => [a.id, a]))
      expect(byId.get('a0')?.specialization).toBeUndefined()
      expect(byId.get('a0')?.turnBudget).toBeUndefined()
      expect(byId.get('a1')?.specialization).toBe('falsifier')
      expect(byId.get('a1')?.turnBudget).toBe(2)
      expect(byId.get('a2')?.specialization).toBe('synthesizer')
      expect(byId.get('a2')?.turnBudget).toBe(4)
    } finally {
      store.close()
    }

    // Legacy v2 database (without specialization/turn_budget columns) opens read-only cleanly
    const legacyDir = makeTempDir('sprawl-proj-legacy-v2-')
    const legacyRunDir = resolveRunDirectory('run-legacy-v2', {
      cwd: legacyDir,
      homeDir: legacyDir,
    })
    legacyRunDir.ensure()
    const rawDb = new DatabaseSync(legacyRunDir.stateDbPath)
    try {
      runMigrations(rawDb, { migrations: MIGRATIONS.slice(0, 2) })
      rawDb
        .prepare(
          `INSERT INTO runs (
            id, prompt, mode, workspace_mode, root_path, base_commit, status,
            branch_factor, max_depth, max_agents, max_concurrent,
            config_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'run-legacy-v2',
          'Historical v2 run',
          'non-repo',
          'sandbox',
          legacyDir,
          null,
          'completed',
          2,
          2,
          6,
          2,
          '{}',
          '2026-12-30T00:00:00.000Z',
          '2026-12-30T00:00:00.000Z',
        )
      rawDb
        .prepare(
          `INSERT INTO agents (
            id, run_id, parent_id, depth, role, hypothesis, angle,
            profile_name, harness, model, status, cli_session_id,
            workspace_path, scoped_channel_id, turn_count, tokens_in,
            tokens_out, cost_usd, last_activity_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?)`,
        )
        .run(
          'a0',
          'run-legacy-v2',
          null,
          0,
          'worker',
          'Legacy root',
          'Legacy angle',
          'agy',
          'agy',
          null,
          'completed',
          null,
          legacyDir,
          null,
          '2026-12-30T00:00:00.000Z',
          '2026-12-30T00:00:00.000Z',
          '2026-12-30T00:00:00.000Z',
        )
    } finally {
      rawDb.close()
    }

    const roStore = SprawlStore.openForRunDir(legacyRunDir, { readOnly: true })
    try {
      const legacyRun = roStore.getRun('run-legacy-v2')!
      const legacyState = buildReadOnlyInspectState(roStore, legacyRunDir, legacyRun)
      expect(legacyState.agents).toHaveLength(1)
      expect(legacyState.agents[0]?.specialization).toBeUndefined()
      expect(legacyState.agents[0]?.turnBudget).toBeUndefined()
    } finally {
      roStore.close()
    }
  })

  it('projects findings_checkpoint with CHECKPOINT badge and branch_fold with BRANCH FOLD badge while preserving full immutable #findings history', () => {
    const root = makeTempDir('sprawl-proj-checkpoint-')
    const runDir = resolveRunDirectory('run-proj-cp', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => new Date('2027-01-01T12:00:00.000Z'),
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-cp',
        prompt: 'Project checkpoints and branch folds',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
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
        hypothesis: 'Lead',
        angle: 'Coord',
        profileName: 'agy',
        harness: 'agy',
        status: 'running',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })
      const a1 = store.createAgent({
        id: 'a1',
        runId: run.id,
        parentId: a0.id,
        depth: 1,
        hypothesis: 'Worker',
        angle: 'Explore',
        profileName: 'pi',
        harness: 'pi',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      store.postChannelMessage({
        runId: run.id,
        channelId: channels.rootScoped.id,
        senderAgentId: a1.id,
        senderLabel: 'a1 (pi)',
        body: '[Branch Fold] a1 (completed)\nSummary: Done',
        metadata: { kind: 'branch_fold', targetAgentId: a1.id },
      })

      const f1 = store.postChannelMessage({
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: a1.id,
        senderLabel: 'a1 (pi)',
        body: 'Foundational finding #1',
      })
      store.postChannelMessage({
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: a0.id,
        senderLabel: 'a0 (agy)',
        body: 'Checkpoint summarizing #1',
        metadata: {
          kind: 'findings_checkpoint',
          supersedesUpToMessageId: f1.id,
          nonWake: true,
        },
      })
      store.postChannelMessage({
        runId: run.id,
        channelId: channels.findings.id,
        senderAgentId: a1.id,
        senderLabel: 'a1 (pi)',
        body: 'Delta finding #2',
      })

      const projected = projectStoreChannels({
        store,
        runId: run.id,
        channels: store.getChannelsByRun(run.id),
        workerById: new Map([
          [a0.id, a0],
          [a1.id, a1],
        ]),
        leadingAgentId: null,
        nowMs: Date.parse('2027-01-01T12:02:00.000Z'),
      })

      expect(projected.channelMessages.find((m) => m.body.includes('[Branch Fold]'))?.badge).toBe(
        'BRANCH FOLD',
      )
      expect(projected.findings).toHaveLength(3)
      expect(projected.findings.map((f) => f.badge)).toEqual([
        'FINDING #f1',
        'CHECKPOINT',
        'FINDING #f2',
      ])
      expect(projected.findings[1]).toMatchObject({
        isCheckpoint: true,
        supersedesUpToMessageId: f1.id,
        statusTag: `through #${String(f1.id)} · 2m ago`,
      })
    } finally {
      store.close()
    }
  })

  it('aggregates run-level and per-agent token and spend telemetry in buildReadOnlyInspectState', () => {
    const root = makeTempDir('sprawl-proj-usage-')
    const runDir = resolveRunDirectory('run-proj-usage', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => new Date('2027-01-01T12:00:00.000Z'),
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-usage',
        prompt: 'Measure usage aggregation',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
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
        hypothesis: 'Lead',
        angle: 'Coord',
        profileName: 'claude',
        harness: 'claude',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })
      const a1 = store.createAgent({
        id: 'a1',
        runId: run.id,
        parentId: a0.id,
        depth: 1,
        hypothesis: 'Branch 1',
        angle: 'Angle 1',
        profileName: 'agy',
        harness: 'agy',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      store.recordAgentUsage(a0.id, { tokensIn: 100_000, tokensOut: 40_000, costUsd: 1.15 })
      store.recordAgentUsage(a1.id, { tokensIn: 20_000, tokensOut: 22_000, costUsd: 0.27 })

      const state = buildReadOnlyInspectState(store, runDir, store.getRun(run.id)!)
      expect(state.usage).toEqual({
        tokensIn: 120_000,
        tokensOut: 62_000,
        totalTokens: 182_000,
        costUsd: 1.42,
      })
      const byId = new Map(state.agents.map((a) => [a.id, a]))
      expect(byId.get('a0')).toMatchObject({
        tokensIn: 100_000,
        tokensOut: 40_000,
        totalTokens: 140_000,
        costUsd: 1.15,
      })
      expect(byId.get('a1')).toMatchObject({
        tokensIn: 20_000,
        tokensOut: 22_000,
        totalTokens: 42_000,
        costUsd: 0.27,
      })
    } finally {
      store.close()
    }
  })

  it('propagates workspaceMode=shared and suppresses [d] Diff chip in buildReadOnlyInspectState even when artifacts or diffStats exist', () => {
    const root = makeTempDir('sprawl-proj-shared-ro-')
    const runDir = resolveRunDirectory('run-proj-shared-ro', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => new Date('2027-01-01T12:30:00.000Z'),
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-shared-ro',
        prompt: 'Inspect shared run with artifacts and diffStats',
        mode: 'repo',
        workspaceMode: 'shared',
        rootPath: root,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 4,
        maxConcurrent: 2,
      })

      const a0 = store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Shared root',
        angle: 'Lead',
        profileName: 'claude',
        harness: 'claude',
        status: 'completed',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      const proposal = store.createProposal({
        id: 'prop-shared-1',
        runId: run.id,
        agentId: a0.id,
        summary: 'Shared deliverable with artifacts and diff stats',
        artifacts: ['notes/summary.md'],
      })
      store.setRunWinnerProposal(run.id, proposal.id)
      store.updateRunStatus(run.id, 'completed')
      store.appendEvent({
        runId: run.id,
        agentId: a0.id,
        kind: 'run_finished',
        payload: {
          outcome: 'accepted',
          winnerProposalId: proposal.id,
          diffStats: {
            filesChanged: 2,
            insertions: 12,
            deletions: 3,
            files: ['src/app.ts', 'src/app.test.ts'],
          },
          artifacts: ['notes/summary.md'],
        },
      })

      const inspectState = buildReadOnlyInspectState(store, runDir, store.getRun(run.id)!)
      expect(inspectState.readOnly).toBe(true)
      expect(inspectState.workspaceMode).toBe('shared')
      expect(inspectState.canInspectDiff).toBe(false)
      expect(inspectState.completion?.diffStats?.filesChanged).toBe(2)
      expect(inspectState.completion?.artifacts).toEqual(['notes/summary.md'])

      expect(canShowDeliverableDiffChip(inspectState)).toBe(false)
      expect(canShowBranchDiffChip(inspectState, inspectState.agents[0])).toBe(false)

      const fallback = buildFallbackDiffPeekData(inspectState, {
        agentId: a0.id,
        isDeliverable: true,
      })
      expect(fallback.workspaceMode).toBe('shared')
      expect(fallback.kind).toBe('shared')

      const theme = createExposureTheme({ color: 'truecolor' })
      const resultFooter = new ResultFooterStripComponent(inspectState, theme)
      const bottomRail = new BottomActionRailComponent(
        inspectState,
        inspectState.agents[0],
        theme,
        undefined,
        'nav',
      )
      for (const width of [60, 90, 140]) {
        expect(stripTerminalSequences(resultFooter.render(width)[0] ?? '')).not.toContain('Diff')
        expect(stripTerminalSequences(bottomRail.render(width)[0] ?? '')).not.toContain('Diff')
      }
    } finally {
      store.close()
    }
  })

  it('keeps user question synthetic IDs disjoint from #dead-ends story beats and does not coalesce identical beats across a Question Card', () => {
    const root = makeTempDir('sprawl-proj-q-beats-')
    const runDir = resolveRunDirectory('run-proj-q-beats', { cwd: root, homeDir: root })
    let tick = Date.parse('2027-01-02T04:00:00.000Z')
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => {
        tick += 10_000
        return new Date(tick)
      },
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-q-beats',
        prompt: 'Verify ENG-56 x ENG-57 chat projection',
        mode: 'non-repo',
        workspaceMode: 'sandbox',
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
        hypothesis: 'Lead',
        angle: 'Lead',
        profileName: 'pi',
        harness: 'pi',
        status: 'sleeping',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })
      const a1 = store.createAgent({
        id: 'a1',
        runId: run.id,
        parentId: a0.id,
        depth: 1,
        hypothesis: 'Branch 1',
        angle: 'Branch 1',
        profileName: 'claude',
        harness: 'claude',
        status: 'running',
        workspacePath: root,
        scopedChannelId: channels.rootScoped.id,
      })

      // t=1: first #dead-ends beat (gets message id=1 -> story beat synthetic id -(2_000_000 + 1))
      store.postChannelMessage({
        runId: run.id,
        channelId: channels.deadEnds.id,
        senderAgentId: a1.id,
        senderLabel: a1.id,
        body: 'In-memory cache OOMs above 1M keys',
      })

      // t=2: Lead asks a clarifying question (gets disjoint synthetic id -(5_000_000 + 1))
      store.createUserQuestion({
        runId: run.id,
        agentId: a0.id,
        question: 'Can we cap the LRU cache at 512MB?',
        options: [{ label: 'Yes, 512MB cap' }, { label: 'Spill to disk' }],
      })

      // t=3 & t=4: two consecutive identical #dead-ends beats AFTER the Question Card
      store.postChannelMessage({
        runId: run.id,
        channelId: channels.deadEnds.id,
        senderAgentId: a1.id,
        senderLabel: a1.id,
        body: 'In-memory cache OOMs above 1M keys',
      })
      store.postChannelMessage({
        runId: run.id,
        channelId: channels.deadEnds.id,
        senderAgentId: a1.id,
        senderLabel: a1.id,
        body: 'In-memory cache OOMs above 1M keys',
      })

      const inspectState = buildReadOnlyInspectState(store, runDir, store.getRun(run.id)!)
      const ids = inspectState.channelMessages.map((m) => m.id)
      // All projected IDs must be strictly unique (zero collision between -2_000_001 and -5_000_001)
      expect(new Set(ids).size).toBe(ids.length)
      expect(ids).toContain(-5_000_001)

      const kinds = inspectState.channelMessages.map((m) => m.chatKind)
      expect(kinds).toEqual(['milestone', 'user_question', 'milestone'])

      // Beat before Question Card must NOT coalesce with beats after Question Card
      expect(inspectState.channelMessages[0]?.storyBeat?.repeatCount).toBeUndefined()
      expect(inspectState.channelMessages[1]?.userQuestion?.question).toBe(
        'Can we cap the LRU cache at 512MB?',
      )
      // Consecutive identical beats after Question Card still coalesce cleanly
      expect(inspectState.channelMessages[2]?.storyBeat?.repeatCount).toBe(2)
    } finally {
      store.close()
    }
  })

  it('hydrates promotedFrom and source-branch composedFrom provenance on [5] Result and Deliverable cards', () => {
    const root = makeTempDir('sprawl-proj-promoted-')
    const runDir = resolveRunDirectory('run-proj-promoted', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir)

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-promoted',
        prompt: 'Promote Synthesizer branch directly',
        mode: 'repo',
        workspaceMode: 'worktree',
        rootPath: root,
        baseCommit: 'abc1234',
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })
      const a0 = store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Lead',
        angle: 'Lead',
        profileName: 'agy',
        harness: 'agy',
        status: 'completed',
        workspacePath: join(root, 'a0'),
        scopedChannelId: channels.rootScoped.id,
      })
      store.createAgent({
        id: 'a1',
        runId: run.id,
        parentId: a0.id,
        depth: 1,
        hypothesis: 'Branch 1',
        angle: 'Fix',
        profileName: 'claude',
        harness: 'claude',
        status: 'completed',
        workspacePath: join(root, 'a1'),
        scopedChannelId: channels.rootScoped.id,
      })
      store.createAgent({
        id: 'a2',
        runId: run.id,
        parentId: a0.id,
        depth: 1,
        specialization: 'synthesizer',
        hypothesis: 'Synthesizer',
        angle: 'Combine',
        profileName: 'codex',
        harness: 'codex',
        status: 'completed',
        workspacePath: join(root, 'a2'),
        scopedChannelId: channels.rootScoped.id,
      })
      store.appendEvent({
        runId: run.id,
        agentId: 'a2',
        kind: 'branch_cherry_picked',
        payload: { sourceAgentId: 'a1', targetAgentId: 'a2', paths: ['fix.ts'] },
      })

      const prop = store.createProposal({
        id: 'prop-promoted-a2',
        runId: run.id,
        agentId: a0.id,
        sourceAgentId: 'a2',
        summary: 'Verified Synthesizer a2 directly.',
      })
      store.setRunWinnerProposal(run.id, prop.id)
      store.updateRunStatus(run.id, 'completed')

      store.postChannelMessage({
        runId: run.id,
        channelId: channels.rootScoped.id,
        senderAgentId: a0.id,
        senderLabel: 'a0 (agy)',
        body: 'Verified Synthesizer a2 directly.',
        metadata: {
          kind: 'deliverable_ready',
          nonWake: true,
          proposalId: prop.id,
          agentId: a0.id,
          sourceAgentId: 'a2',
          promotionTarget: 'branch sprawl/run-proj-promoted',
        },
      })
      store.appendEvent({
        runId: run.id,
        agentId: a0.id,
        kind: 'deliverable_ready',
        payload: {
          proposalId: prop.id,
          agentId: a0.id,
          sourceAgentId: 'a2',
          checkpointNumber: 1,
          promotionTarget: 'branch sprawl/run-proj-promoted',
        },
      })

      const inspectState = buildReadOnlyInspectState(store, runDir, store.getRun(run.id)!)
      expect(inspectState.completion?.winnerAgentId).toBe('a0')
      expect(inspectState.completion?.promotedFrom).toBe('a2')
      expect(inspectState.completion?.composedFrom).toEqual(['a1'])

      const deliverableCardMsg = inspectState.channelMessages.find(
        (m) => m.chatKind === 'deliverable',
      )
      expect(deliverableCardMsg?.deliverable?.promotedFrom).toBe('a2')

      const promotedBeat = inspectState.channelMessages.find((m) =>
        m.storyBeat?.text.includes('Deliverable promoted'),
      )
      expect(promotedBeat?.storyBeat?.text).toContain('from a2')
    } finally {
      store.close()
    }
  })

  it('does not leak stale promotedFrom or composedFrom across follow-up waves when a newer proposal promotes a0 directly', () => {
    const root = makeTempDir('sprawl-proj-followup-reset-')
    const runDir = resolveRunDirectory('run-proj-followup-reset', { cwd: root, homeDir: root })
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => new Date('2027-01-02T05:00:00.000Z'),
    })

    try {
      const { run, channels } = store.createRun({
        id: 'run-proj-followup-reset',
        prompt: 'Follow-up wave switches from promoted child back to Lead a0',
        mode: 'repo',
        workspaceMode: 'worktree',
        rootPath: root,
        baseCommit: 'abc1234',
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })
      const a0 = store.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Lead',
        angle: 'Lead',
        profileName: 'agy',
        harness: 'agy',
        status: 'completed',
        workspacePath: join(root, 'a0'),
        scopedChannelId: channels.rootScoped.id,
      })
      store.createAgent({
        id: 'a1',
        runId: run.id,
        parentId: a0.id,
        depth: 1,
        hypothesis: 'Branch 1',
        angle: 'Fix',
        profileName: 'claude',
        harness: 'claude',
        status: 'completed',
        workspacePath: join(root, 'a1'),
        scopedChannelId: channels.rootScoped.id,
      })
      store.createAgent({
        id: 'a2',
        runId: run.id,
        parentId: a0.id,
        depth: 1,
        specialization: 'synthesizer',
        hypothesis: 'Synthesizer',
        angle: 'Combine',
        profileName: 'codex',
        harness: 'codex',
        status: 'completed',
        workspacePath: join(root, 'a2'),
        scopedChannelId: channels.rootScoped.id,
      })

      // Wave 1: promoted a2 (which had cherry-picked a1) and recorded run_finished
      store.appendEvent({
        runId: run.id,
        agentId: 'a2',
        kind: 'branch_cherry_picked',
        payload: { sourceAgentId: 'a1', targetAgentId: 'a2', paths: ['fix.ts'] },
      })
      const propWave1 = store.createProposal({
        id: 'prop-wave-1',
        runId: run.id,
        agentId: a0.id,
        sourceAgentId: 'a2',
        summary: 'Wave 1 promoted a2',
      })
      store.setRunWinnerProposal(run.id, propWave1.id)
      store.appendEvent({
        runId: run.id,
        agentId: a0.id,
        kind: 'run_finished',
        payload: {
          outcome: 'accepted',
          stopReason: 'Wave 1 finished',
          winnerProposalId: propWave1.id,
          sourceAgentId: 'a2',
          composedFrom: ['a1'],
          promotionTarget: 'branch sprawl/run-proj-followup-reset',
        },
      })

      // Wave 2 follow-up: promotes a0 directly (sourceAgentId: null, no cherry-picks into a0)
      const propWave2 = store.createProposal({
        id: 'prop-wave-2',
        runId: run.id,
        agentId: a0.id,
        summary: 'Wave 2 promoted a0 directly',
      })
      store.setRunWinnerProposal(run.id, propWave2.id)
      store.updateRunStatus(run.id, 'completed')

      // Even if a deliverable_ready chat message has stale sourceAgentId metadata,
      // the persisted proposal record (sourceAgentId: null) must be authoritative.
      store.postChannelMessage({
        runId: run.id,
        channelId: channels.rootScoped.id,
        senderAgentId: a0.id,
        senderLabel: 'a0 (agy)',
        body: 'Wave 2 promoted a0 directly',
        metadata: {
          kind: 'deliverable_ready',
          nonWake: true,
          proposalId: propWave2.id,
          agentId: a0.id,
          sourceAgentId: 'a2',
          checkpointNumber: 2,
          promotionTarget: 'branch sprawl/run-proj-followup-reset',
        },
      })
      // Unpersisted proposal ID still falls back to metadata sourceAgentId
      store.postChannelMessage({
        runId: run.id,
        channelId: channels.rootScoped.id,
        senderAgentId: a0.id,
        senderLabel: 'a0 (agy)',
        body: 'Orphaned deliverable metadata',
        metadata: {
          kind: 'deliverable_ready',
          nonWake: true,
          proposalId: 'prop-missing-record',
          agentId: a0.id,
          sourceAgentId: 'a2',
        },
      })
      store.appendEvent({
        runId: run.id,
        agentId: a0.id,
        kind: 'deliverable_ready',
        payload: {
          proposalId: propWave2.id,
          agentId: a0.id,
          checkpointNumber: 2,
          promotionTarget: 'branch sprawl/run-proj-followup-reset',
        },
      })

      const hydrated = hydratePersistedDeliverableSummary({
        store,
        run: store.getRun(run.id)!,
        runDir,
        includeTerminalWithoutDeliverable: true,
      })
      expect(hydrated).not.toBeNull()
      expect(hydrated?.winnerProposalId).toBe('prop-wave-2')
      expect(hydrated?.winnerAgentId).toBe('a0')
      expect(hydrated?.promotedFrom).toBeUndefined()
      expect(hydrated?.composedFrom).toBeUndefined()

      const inspectState = buildReadOnlyInspectState(store, runDir, store.getRun(run.id)!)
      expect(inspectState.completion?.promotedFrom).toBeUndefined()
      expect(inspectState.completion?.composedFrom).toBeUndefined()

      const wave2Card = inspectState.channelMessages.find(
        (m) => m.chatKind === 'deliverable' && m.deliverable?.proposalId === 'prop-wave-2',
      )
      expect(wave2Card).toBeDefined()
      expect(wave2Card?.deliverable?.promotedFrom).toBeUndefined()

      const missingCard = inspectState.channelMessages.find(
        (m) => m.chatKind === 'deliverable' && m.deliverable?.proposalId === 'prop-missing-record',
      )
      expect(missingCard?.deliverable?.promotedFrom).toBe('a2')
      expect(inspectState.totalNodes).toBe(3)
      expect(inspectState.liveNodes).toBe(0)
    } finally {
      store.close()
    }
  })
})
