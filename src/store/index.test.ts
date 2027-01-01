import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_BUSY_TIMEOUT_MS, SprawlStore, createRunDirectory } from '@/store/index'

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sprawl-store-e2e-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('SprawlStore stateful end-to-end lifecycle & cross-process WAL concurrency', () => {
  it('runs a full spawn -> communicate -> propose -> crash -> resume recovery lifecycle on disk', () => {
    const baseDir = makeTempDir()
    const runDir = createRunDirectory('run-e2e-1', { baseDir })

    const store = SprawlStore.openForRunDir(runDir)
    let rootChannelId: string
    let findingsChannelId: string
    let childChannelId: string

    try {
      expect(store.isOpen).toBe(true)
      expect(runDir.hasStateDb()).toBe(true)
      expect(store.getSchemaVersion()).toBe(4)
      expect(store.getAppliedMigrations()).toHaveLength(4)
      expect(store.getPragmas()).toEqual({
        journalMode: 'wal',
        foreignKeys: true,
        busyTimeout: DEFAULT_BUSY_TIMEOUT_MS,
      })

      const { run, channels } = store.createRun({
        id: 'run-e2e-1',
        prompt: 'Cut cold start by 50%',
        mode: 'repo',
        rootPath: '/repo',
        baseCommit: 'abc1234',
        branchFactor: 2,
        maxDepth: 3,
        maxAgents: 12,
        maxConcurrent: 4,
        verifyCmd: 'bun run bench',
        verifyMode: 'numeric',
        verifyDirection: 'min',
      })

      rootChannelId = channels.rootScoped.id
      findingsChannelId = channels.findings.id

      const a1 = store.createAgent({
        id: 'a1',
        runId: run.id,
        depth: 0,
        hypothesis: 'Lazy load modules',
        angle: 'Import graph',
        profileName: 'agy-high',
        harness: 'agy',
        workspacePath: runDir.worktreePath('a1'),
        scopedChannelId: rootChannelId,
      })
      const a2 = store.createAgent({
        id: 'a2',
        runId: run.id,
        depth: 0,
        hypothesis: 'Precompile bytecode cache',
        angle: 'Bundler',
        profileName: 'pi-default',
        harness: 'pi',
        workspacePath: runDir.worktreePath('a2'),
        scopedChannelId: rootChannelId,
      })

      store.transitionAgentStatus(a1.id, 'running', { cliSessionId: 'agy-sess-1' })
      store.transitionAgentStatus(a2.id, 'running', { cliSessionId: 'pi-sess-2' })

      // a1 spawns children inside a transaction and sleeps
      const childCohort = store.transaction(() => {
        const ch = store.createScopedChannelForParent(run.id, a1.id)
        const c1 = store.createAgent({
          id: 'a1.1',
          runId: run.id,
          parentId: a1.id,
          depth: 1,
          hypothesis: 'Defer CLI help imports',
          angle: 'Dynamic import',
          profileName: 'pi-default',
          harness: 'pi',
          workspacePath: runDir.worktreePath('a1.1'),
          scopedChannelId: ch.id,
        })
        const c2 = store.createAgent({
          id: 'a1.2',
          runId: run.id,
          parentId: a1.id,
          depth: 1,
          hypothesis: 'Split config parser',
          angle: 'Tree shaking',
          profileName: 'agy-high',
          harness: 'agy',
          workspacePath: runDir.worktreePath('a1.2'),
          scopedChannelId: ch.id,
        })
        store.transitionAgentStatus(a1.id, 'sleeping')
        return { ch, c1, c2 }
      })

      childChannelId = childCohort.ch.id
      store.transitionAgentStatus('a1.1', 'running', { cliSessionId: 'pi-sess-1-1' })
      store.recordAgentUsage('a1.1', { turns: 3, tokensIn: 2400, tokensOut: 600, costUsd: 0.08 })

      store.postChannelMessage({
        runId: run.id,
        channelId: findingsChannelId,
        senderAgentId: 'a1.1',
        senderLabel: 'a1.1',
        body: 'Removed top-level yaml load (-18ms)',
      })

      const proposal = store.createProposal({
        id: 'prop-1',
        runId: run.id,
        agentId: 'a1.1',
        summary: 'Deferred optional parser imports',
        artifacts: ['result/winner.patch'],
      })
      store.recordProposalVerifierResult(proposal.id, {
        exitCode: 0,
        score: 21.4,
        output: '21.4\n',
      })
      store.setRunWinnerProposal(run.id, proposal.id)

      store.appendEvent({
        runId: run.id,
        agentId: 'a1.1',
        kind: 'proposal_verified',
        payload: { proposalId: proposal.id, score: 21.4 },
      })
    } finally {
      // Simulate process shutdown/crash
      store[Symbol.dispose]()
      expect(store.isOpen).toBe(false)
    }

    // Reopen from disk as `sprawl resume run-e2e-1`
    const resumed = SprawlStore.openForRunDir(runDir)
    try {
      expect(resumed.getRun('run-e2e-1')?.winnerProposalId).toBe('prop-1')
      expect(resumed.getBestVerifiedProposal('run-e2e-1', 'min')?.id).toBe('prop-1')
      expect(resumed.getAgentDescendants('a1').map((a) => a.id)).toEqual(['a1.1', 'a1.2'])
      expect(resumed.getAgentAncestors('a1.1').map((a) => a.id)).toEqual(['a1'])
      expect(resumed.getAgentChildren('a1').map((a) => a.id)).toEqual(['a1.1', 'a1.2'])
      expect(resumed.isAgentDescendant('a1', 'a1.2')).toBe(true)

      // a2 and a1.1 were 'running' before crash; a1 was 'sleeping', a1.2 was 'queued'
      const recovery = resumed.resetOrphanedRunningAgents('run-e2e-1')
      expect(recovery.resetAgentIds).toEqual(['a2', 'a1.1'])
      expect(resumed.getAgent('a2')?.status).toBe('queued')
      expect(resumed.getAgent('a2')?.cliSessionId).toBe('pi-sess-2')
      expect(resumed.getAgent('a1.1')?.status).toBe('queued')
      expect(resumed.getAgent('a1.1')?.cliSessionId).toBe('pi-sess-1-1')
      expect(resumed.getAgent('a1')?.status).toBe('sleeping')
      expect(resumed.getAgent('a1.2')?.status).toBe('queued')

      // Unread message from a1.1 in #findings survived restart and is delivered once to a1
      expect(resumed.countUnreadMessages('a1')).toBe(1)
      const delivered = resumed.readMessages({ agentId: 'a1' })
      expect(delivered.messages).toHaveLength(1)
      expect(delivered.messages[0]?.body).toContain('-18ms')
      expect(resumed.readMessages({ agentId: 'a1' }).messages).toEqual([])
      expect(resumed.getChannel(childChannelId)?.ownerAgentId).toBe('a1')

      // Complete run cleanly
      const done = resumed.updateRunStatus('run-e2e-1', 'completed')
      expect(done.status).toBe('completed')
      expect(resumed.listRuns({ status: 'completed' }).map((r) => r.id)).toEqual(['run-e2e-1'])
      expect(resumed.listProposals('run-e2e-1')).toHaveLength(1)
      expect(resumed.listEvents('run-e2e-1').map((e) => e.kind)).toEqual([
        'proposal_verified',
        'orphaned_agents_reset',
      ])
    } finally {
      resumed.close()
    }
  })

  it('handles concurrent cross-process WAL writes via busy_timeout without SQLITE_BUSY or double-delivery', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'concurrent.db')
    const store = SprawlStore.open(dbPath)

    try {
      const { run, channels } = store.createRun({
        id: 'run-concurrent',
        prompt: 'Concurrent WAL test',
        mode: 'non-repo',
        rootPath: dir,
        branchFactor: 2,
        maxDepth: 1,
        maxAgents: 4,
        maxConcurrent: 2,
      })

      const readerAgent = store.createAgent({
        id: 'reader',
        runId: run.id,
        depth: 0,
        hypothesis: 'Read all messages',
        angle: 'Consumer',
        profileName: 'agy-high',
        harness: 'agy',
        workspacePath: join(dir, 'reader'),
        scopedChannelId: channels.rootScoped.id,
      })

      // Spawn a separate Node process writing 25 messages under WAL while parent also writes 25
      const childScript = `
        import { DatabaseSync } from 'node:sqlite';
        const [dbPath, runId, channelId] = process.argv.slice(1);
        const db = new DatabaseSync(dbPath);
        db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
        const stmt = db.prepare(
          'INSERT INTO messages (run_id, channel_id, sender_agent_id, sender_label, body, metadata_json, created_at) VALUES (?, ?, NULL, ?, ?, NULL, ?)'
        );
        for (let i = 0; i < 25; i++) {
          db.exec('BEGIN IMMEDIATE');
          stmt.run(runId, channelId, 'child-proc', 'child-' + i, new Date().toISOString());
          db.exec('COMMIT');
        }
        db.close();
      `

      const childPromise = execFileAsync(
        process.execPath,
        ['--input-type=module', '-e', childScript, dbPath, run.id, channels.findings.id],
        { timeout: 10000 },
      )

      for (let i = 0; i < 25; i++) {
        store.postChannelMessage({
          runId: run.id,
          channelId: channels.findings.id,
          senderLabel: 'parent-proc',
          body: `parent-${String(i)}`,
        })
      }

      await childPromise

      // Drain unread messages in pages of 7 and verify every single one of the 50 messages is delivered exactly once
      const seenIds = new Set<number>()
      const seenBodies: string[] = []
      while (true) {
        const batch = store.readMessages({
          agentId: readerAgent.id,
          channelId: channels.findings.id,
          unreadOnly: true,
          limit: 7,
        })
        if (batch.messages.length === 0) {
          break
        }
        for (const msg of batch.messages) {
          expect(seenIds.has(msg.id)).toBe(false)
          seenIds.add(msg.id)
          seenBodies.push(msg.body)
        }
      }

      expect(seenIds.size).toBe(50)
      expect(seenBodies.filter((b) => b.startsWith('child-'))).toHaveLength(25)
      expect(seenBodies.filter((b) => b.startsWith('parent-'))).toHaveLength(25)
      expect(store.countUnreadMessages(readerAgent.id)).toBe(0)
    } finally {
      store.close()
    }
  })
})
