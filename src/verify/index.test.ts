import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AsyncEventQueue,
  type AgentSessionHandle,
  type AgentTurnEvent,
  type CliDriver,
  type HarnessKind,
  type HarnessProfile,
} from '@/adapters/index'
import { SprawlStore } from '@/store/index'
import { evaluateProposal, VerifyConfigError } from '@/verify/index'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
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

describe('verify index evaluateProposal dispatcher', () => {
  it('routes objective runs to runObjectiveVerifier and open-ended runs to runAdversarialCritic', async () => {
    const dir = makeTempDir('sprawl-verify-index-')
    const ws = makeTempDir('sprawl-verify-index-ws-')
    const store = SprawlStore.open(path.join(dir, 'state.db'))
    openStores.push(store)

    // 1. Objective run
    const objRun = store.createRun({
      id: 'run-obj',
      prompt: 'Fix bug',
      mode: 'repo',
      rootPath: ws,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
      verifyCmd: 'echo ok',
      verifyMode: 'pass-fail',
    }).run
    const objWorker = store.createAgent({
      id: 'w-obj',
      runId: objRun.id,
      depth: 0,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy-high',
      harness: 'agy',
      workspacePath: ws,
    })
    const objProposal = store.createProposal({
      runId: objRun.id,
      agentId: objWorker.id,
      summary: 'Fixed bug',
    })

    const objOut = await evaluateProposal({
      store,
      runId: objRun.id,
      proposalId: objProposal.id,
    })
    expect(objOut.kind).toBe('objective')
    if (objOut.kind === 'objective') {
      expect(objOut.result.passed).toBe(true)
      expect(objOut.result.shouldCancelOthers).toBe(true)
    }

    // 2. Open-ended run
    const openRun = store.createRun({
      id: 'run-open',
      prompt: 'Design architecture',
      mode: 'non-repo',
      rootPath: ws,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    }).run
    const openWorker = store.createAgent({
      id: 'w-open',
      runId: openRun.id,
      depth: 0,
      hypothesis: 'H2',
      angle: 'A2',
      profileName: 'agy-high',
      harness: 'agy',
      workspacePath: ws,
    })
    const openProposal = store.createProposal({
      runId: openRun.id,
      agentId: openWorker.id,
      summary: 'Architecture memo',
    })

    const fakePiDriver: CliDriver = {
      kind: 'pi',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        const queue = new AsyncEventQueue<AgentTurnEvent>()
        queueMicrotask(() => {
          queue.push({
            type: 'text',
            text: '{"verdict":"approved","critique":"Sound design.","issues":[]}',
          })
          queue.push({ type: 'turn_complete' })
        })
        return {
          pid: undefined,
          sessionId: 'pi-1',
          async sendTurn() {},
          events: () => queue,
          async stop() {
            queue.close()
          },
        }
      },
    }

    const pool: HarnessProfile[] = [
      { name: 'agy-high', harness: 'agy' },
      { name: 'pi-default', harness: 'pi' },
    ]
    const drivers = new Map<HarnessKind, CliDriver>([['pi', fakePiDriver]])

    const openOut = await evaluateProposal({
      store,
      runId: openRun.id,
      proposalId: openProposal.id,
      critic: { drivers, pool },
    })
    expect(openOut.kind).toBe('critic')
    if (openOut.kind === 'critic') {
      expect(openOut.result.verdict).toBe('approved')
      expect(openOut.result.advanceToHumanGate).toBe(true)
    }

    // 3. Error cases
    await expect(
      evaluateProposal({
        store,
        runId: openRun.id,
        proposalId: openProposal.id,
      }),
    ).rejects.toThrow(VerifyConfigError)

    await expect(
      evaluateProposal({
        store,
        runId: 'missing-run',
        proposalId: openProposal.id,
      }),
    ).rejects.toThrow(VerifyConfigError)
  })
})
