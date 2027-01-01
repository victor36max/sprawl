import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { executeForgetFact, executeListMemory, executeRememberFact } from '@/mcp/memory-tools'
import { SprawlToolService } from '@/mcp/tool-service'
import { McpToolError } from '@/mcp/types'
import { LEAD_COORDINATOR_AGENT_ID, SprawlStore } from '@/store/index'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []

function makeFixture(): {
  readonly dir: string
  readonly store: SprawlStore
  readonly service: SprawlToolService
  readonly runId: string
  readonly a0Id: string
  readonly a1Id: string
} {
  const dir = mkdtempSync(join(tmpdir(), 'sprawl-mcp-memory-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'engine.ts'), 'export const engine = 1\n', 'utf8')

  const store = SprawlStore.open(join(dir, 'state.db'))
  openStores.push(store)

  const { run, channels } = store.createRun({
    id: 'run-mem-1',
    prompt: 'Test project memory MCP tools',
    mode: 'repo',
    workspaceMode: 'worktree',
    rootPath: dir,
    baseCommit: '1111111222222233333333444444445555555566',
    branchFactor: 2,
    maxDepth: 2,
    maxAgents: 8,
    maxConcurrent: 4,
    config: {},
  })

  const a0 = store.createAgent({
    id: LEAD_COORDINATOR_AGENT_ID,
    runId: run.id,
    depth: 0,
    hypothesis: 'Lead framing',
    angle: 'Lead angle',
    profileName: 'pi',
    harness: 'pi',
    status: 'running',
    workspacePath: join(dir, 'wt-a0'),
    scopedChannelId: channels.rootScoped.id,
  })

  const a1 = store.createAgent({
    id: 'a1',
    runId: run.id,
    parentId: a0.id,
    depth: 1,
    hypothesis: 'Child hypothesis',
    angle: 'Child angle',
    profileName: 'agy',
    harness: 'agy',
    status: 'running',
    workspacePath: join(dir, 'wt-a1'),
    scopedChannelId: channels.rootScoped.id,
  })

  const service = new SprawlToolService({ store })
  return { dir, store, service, runId: run.id, a0Id: a0.id, a1Id: a1.id }
}

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('mcp/memory-tools', () => {
  it('gates remember_fact and forget_fact exclusively to Lead a0', () => {
    const { dir, service, runId, a0Id, a1Id } = makeFixture()

    expect(() =>
      service.rememberFact(
        { runId, agentId: a1Id },
        { kind: 'invariant', summary: 'Child attempting to write memory' },
      ),
    ).toThrow(McpToolError)

    try {
      service.rememberFact(
        { runId, agentId: a1Id },
        { kind: 'invariant', summary: 'Child attempting to write memory' },
      )
    } catch (error) {
      if (!(error instanceof McpToolError)) {
        throw error
      }
      expect(error.code).toBe('ROLE_PERMISSION_DENIED')
    }

    // Opt-in invariant: rejected child call must NOT create .sprawl/memory.*
    expect(existsSync(join(dir, '.sprawl', 'memory.json'))).toBe(false)
    expect(existsSync(join(dir, '.sprawl', 'memory.md'))).toBe(false)

    // Lead a0 succeeds
    const remembered = service.rememberFact(
      { runId, agentId: a0Id },
      {
        kind: 'invariant',
        summary: 'Use node:sqlite exclusively across Bun and Node',
        evidence: 'AGENTS.md engineering standards',
        paths: ['src/engine.ts'],
      },
    )
    expect(remembered.entry.kind).toBe('invariant')
    expect(existsSync(join(dir, '.sprawl', 'memory.json'))).toBe(true)
    expect(existsSync(join(dir, '.sprawl', 'memory.md'))).toBe(true)

    // Child cannot forget facts either
    try {
      service.forgetFact({ runId, agentId: a1Id }, { id: remembered.entry.id })
      expect.unreachable('child should not be allowed to call forget_fact')
    } catch (error) {
      if (!(error instanceof McpToolError)) {
        throw error
      }
      expect(error.code).toBe('ROLE_PERMISSION_DENIED')
    }
  })

  it('persists dead_end with baseCommit + fileHashes, expires on file change, lists, and forgets', () => {
    const { dir, store, service, runId, a0Id, a1Id } = makeFixture()

    // Empty list before any memory saved does not create files
    const emptyList = service.listMemory({ runId, agentId: a1Id })
    expect(emptyList.exists).toBe(false)
    expect(emptyList.entries).toEqual([])
    expect(existsSync(join(dir, '.sprawl', 'memory.json'))).toBe(false)

    const saved = service.rememberFact(
      { runId, agentId: a0Id },
      {
        kind: 'dead_end',
        summary: 'Rewrite engine loop using shared array mutex',
        root_cause: 'Deadlocks under single-threaded worker wakeups',
        evidence: 'Stress test hung after 12 iterations',
        reopen_if: 'Engine moves to multi-threaded worker pool',
        paths: ['src/engine.ts'],
      },
    )
    expect(saved.entry.kind).toBe('dead_end')
    if (saved.entry.kind === 'dead_end') {
      expect(saved.entry.baseCommit).toBe('1111111222222233333333444444445555555566')
      expect(saved.entry.fileHashes?.['src/engine.ts']).toMatch(/^[a-f0-9]{64}$/)
    }

    // Events logged to SQLite
    const events = store.listEvents(runId)
    expect(events.some((e) => e.kind === 'memory_fact_remembered')).toBe(true)

    // Modify referenced file -> listMemory auto-expires the dead end
    writeFileSync(join(dir, 'src', 'engine.ts'), 'export const engine = 2\n', 'utf8')

    const activeOnly = service.listMemory({ runId, agentId: a0Id })
    expect(activeOnly.exists).toBe(true)
    expect(activeOnly.newlyExpiredIds).toEqual([saved.entry.id])
    expect(activeOnly.entries).toEqual([])
    expect(activeOnly.expiredCount).toBe(1)

    const withExpired = service.listMemory({ runId, agentId: a0Id }, { include_expired: true })
    expect(withExpired.entries).toHaveLength(1)
    expect(withExpired.entries[0]?.kind === 'dead_end' && withExpired.entries[0].status).toBe(
      'expired',
    )

    // Forget removes the entry and logs memory_fact_forgotten
    const forgotten = service.forgetFact({ runId, agentId: a0Id }, { id: saved.entry.id })
    expect(forgotten.removed.id).toBe(saved.entry.id)
    expect(forgotten.totalEntries).toBe(0)
    expect(readFileSync(join(dir, '.sprawl', 'memory.md'), 'utf8')).toContain('_None recorded._')
    expect(store.listEvents(runId).some((e) => e.kind === 'memory_fact_forgotten')).toBe(true)
  })

  it('validates terminal agents, unknown ids, and invalid invariant fields', () => {
    const { store, runId, a0Id } = makeFixture()

    expect(() =>
      executeRememberFact({
        store,
        context: { runId, agentId: a0Id },
        rawInput: {
          kind: 'invariant',
          summary: 'Bad invariant',
          root_cause: 'Not valid on invariant',
        },
      }),
    ).toThrow(McpToolError)

    expect(() =>
      executeForgetFact({
        store,
        context: { runId, agentId: a0Id },
        rawInput: { id: 'inv-missing' },
      }),
    ).toThrow(McpToolError)

    store.transitionAgentStatus(a0Id, 'completed')
    try {
      executeRememberFact({
        store,
        context: { runId, agentId: a0Id },
        rawInput: { kind: 'invariant', summary: 'Should fail when terminal' },
      })
      expect.unreachable('terminal agent must not mutate memory')
    } catch (error) {
      if (!(error instanceof McpToolError)) {
        throw error
      }
      expect(error.code).toBe('AGENT_NOT_ACTIVE')
    }

    // Read-only listMemory still works cleanly
    const listed = executeListMemory({
      store,
      context: { runId, agentId: a0Id },
    })
    expect(listed.exists).toBe(false)
  })
})
