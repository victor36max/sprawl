import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AsyncEventQueue,
  createAgyDriver,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
  type CliDriver,
  type HarnessKind,
  type HarnessProfile,
} from '@/adapters/index'
import { createRunDirectory, SprawlStore } from '@/store/index'
import { runAdversarialCritic } from '@/verify/critic'
import { VerifyConfigError } from '@/verify/types'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const AGY_PROFILE: HarnessProfile = {
  name: 'agy-high',
  harness: 'agy',
  model: 'gemini-3-pro',
  effort: 'high',
}

const PI_PROFILE: HarnessProfile = {
  name: 'pi-default',
  harness: 'pi',
  model: 'claude-sonnet',
  thinking: 'high',
}

interface RecordedStartCall {
  readonly options: AgentStartOptions
  readonly profile: HarnessProfile
  readonly sentTurns: string[]
  stopCount: number
}

function createScriptedDriver(
  kind: HarnessKind,
  handler: (params: {
    readonly call: RecordedStartCall
    readonly queue: AsyncEventQueue<AgentTurnEvent>
    readonly onTurn: (fn: (message: string) => void) => void
  }) => void,
): { readonly driver: CliDriver; readonly calls: RecordedStartCall[] } {
  const calls: RecordedStartCall[] = []

  const driver: CliDriver = {
    kind,
    async checkAvailable() {
      return { available: true, version: 'fake 1.0.0' }
    },
    async start(options, profile): Promise<AgentSessionHandle> {
      const queue = new AsyncEventQueue<AgentTurnEvent>()
      const sentTurns: string[] = []
      const call: RecordedStartCall = {
        options,
        profile,
        sentTurns,
        stopCount: 0,
      }
      calls.push(call)

      let turnListener: ((message: string) => void) | undefined
      handler({
        call,
        queue,
        onTurn: (fn) => {
          turnListener = fn
        },
      })

      return {
        pid: undefined,
        sessionId: 'fake-session',
        async sendTurn(message: string): Promise<void> {
          sentTurns.push(message)
          turnListener?.(message)
        },
        events(): AsyncIterable<AgentTurnEvent> {
          return queue
        },
        async stop(): Promise<void> {
          call.stopCount += 1
          queue.close()
        },
      }
    },
  }

  return { driver, calls }
}

function setupOpenEndedRun(dir: string) {
  const runDir = createRunDirectory('run-open', { baseDir: dir })
  const store = SprawlStore.openForRunDir(runDir)
  openStores.push(store)

  const { run, channels } = store.createRun({
    id: 'run-open',
    prompt: 'Design an idempotent webhook delivery pipeline',
    mode: 'non-repo',
    rootPath: dir,
    branchFactor: 3,
    maxDepth: 2,
    maxAgents: 10,
    maxConcurrent: 3,
  })

  const workspace = runDir.sandboxPath('w1')
  const worker = store.createAgent({
    id: 'w1',
    runId: run.id,
    depth: 0,
    hypothesis: 'Outbox table with exponential backoff',
    angle: 'Transactional durability',
    profileName: AGY_PROFILE.name,
    harness: AGY_PROFILE.harness,
    model: AGY_PROFILE.model ?? null,
    workspacePath: workspace,
    scopedChannelId: channels.rootScoped.id,
  })

  store.postChannelMessage({
    runId: run.id,
    channelId: channels.deadEnds.id,
    senderAgentId: null,
    senderLabel: 'w2',
    body: 'In-memory retry queue drops events across restarts',
  })

  return { store, runDir, run, channels, worker, workspace }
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

describe('Adversarial Critic runner', () => {
  it('runs reject -> revise -> approve loop with profile diversification, fresh context, #dead-ends, and DB persistence', async () => {
    const dir = makeTempDir('sprawl-critic-loop-')
    const { store, run, worker } = setupOpenEndedRun(dir)

    const agyStub = createScriptedDriver('agy', () => {
      throw new Error('agy driver should not be picked when pi-default diversifies from agy worker')
    })

    let piInvocation = 0
    const piStub = createScriptedDriver('pi', ({ queue }) => {
      piInvocation += 1
      const current = piInvocation
      queueMicrotask(() => {
        queue.push({ type: 'session', sessionId: `pi-sess-${String(current)}` })
        queue.push({ type: 'usage', tokensIn: 1200, tokensOut: 350, costUsd: 0.04 })
        if (current === 1) {
          queue.push({
            type: 'text',
            text: '```json\n{"verdict":"rejected","critique":"Missing deduplication key TTL and replay window","issues":["No idempotency key expiration","Missing dead-letter policy"],"confidence":0.88}\n```',
          })
        } else {
          queue.push({
            type: 'text',
            text: JSON.stringify({
              verdict: 'approved',
              critique: 'Deduplication TTL, replay window, and DLQ are thoroughly specified.',
              issues: [],
              strengths: ['Addresses restart durability', 'Avoids in-memory dead end'],
              confidence: 0.95,
            }),
          })
        }
        queue.push({ type: 'turn_complete' })
      })
    })

    const drivers = new Map<HarnessKind, CliDriver>([
      ['agy', agyStub.driver],
      ['pi', piStub.driver],
    ])

    const p1 = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Draft 1: transactional outbox without DLQ',
    })

    const rejectedIds: string[] = []
    const approvedIds: string[] = []

    const rejectRes = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: p1.id,
      drivers,
      pool: [AGY_PROFILE, PI_PROFILE],
      diff: '+create table webhook_outbox(...)',
      onRejected: (res) => {
        rejectedIds.push(res.proposal.id)
      },
    })

    expect(rejectRes.outcome).toBe('rejected')
    expect(rejectRes.verdict).toBe('rejected')
    expect(rejectRes.selectedProfile).toEqual(PI_PROFILE)
    expect(rejectRes.diversified).toBe(true)
    expect(rejectRes.selectionReason).toBe('different_harness')
    expect(rejectRes.advanceToHumanGate).toBe(false)
    expect(rejectRes.wakeProposer).toBe(true)
    expect(rejectRes.proposerFeedback).toContain('Missing deduplication key TTL')
    expect(rejectRes.criticAgent.role).toBe('critic')
    expect(rejectRes.criticAgent.status).toBe('completed')
    expect(rejectRes.criticAgent.cliSessionId).toBe('pi-sess-1')
    expect(rejectRes.criticAgent.tokensIn).toBe(1200)
    expect(rejectRes.criticAgent.tokensOut).toBe(350)
    expect(rejectRes.criticAgent.turnCount).toBe(1)
    expect(rejectRes.proposal.criticAgentId).toBe(rejectRes.criticAgent.id)
    expect(rejectRes.proposal.criticVerdict).toBe('rejected')
    expect(rejectRes.proposal.criticFeedback).toContain('No idempotency key expiration')
    expect(rejectRes.proposal.humanDecision).toBeNull()
    expect(rejectedIds).toEqual([p1.id])

    // Fresh context & full evidence passed to Critic.
    const firstCall = piStub.calls[0]!
    expect(firstCall.options.resumeSessionId).toBeUndefined()
    expect(firstCall.options.initialPrompt).toContain(run.prompt)
    expect(firstCall.options.initialPrompt).toContain('Draft 1: transactional outbox without DLQ')
    expect(firstCall.options.initialPrompt).toContain('+create table webhook_outbox(...)')
    expect(firstCall.options.initialPrompt).toContain(
      'In-memory retry queue drops events across restarts',
    )
    expect(firstCall.stopCount).toBe(1)

    // Worker revises proposal and submits p2 -> fresh Critic approves and advances to Human Gate.
    const p2 = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Draft 2: transactional outbox + 24h idempotency TTL + DLQ',
    })

    const approveRes = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: p2.id,
      drivers,
      pool: [AGY_PROFILE, PI_PROFILE],
      onApproved: (res) => {
        approvedIds.push(res.proposal.id)
      },
    })

    expect(approveRes.outcome).toBe('approved')
    expect(approveRes.verdict).toBe('approved')
    expect(approveRes.advanceToHumanGate).toBe(true)
    expect(approveRes.wakeProposer).toBe(false)
    expect(approveRes.proposerFeedback).toBeNull()
    expect(approveRes.proposal.criticVerdict).toBe('approved')
    expect(approveRes.proposal.humanDecision).toBe('pending')
    expect(approveRes.criticAgent.id).not.toBe(rejectRes.criticAgent.id)
    expect(approvedIds).toEqual([p2.id])
    expect(agyStub.calls).toHaveLength(0)
  })

  it('honors explicit criticProfile and recovers from non-JSON prose via format-repair turn', async () => {
    const dir = makeTempDir('sprawl-critic-repair-')
    const { store, run, worker } = setupOpenEndedRun(dir)

    const agyStub = createScriptedDriver('agy', ({ queue, onTurn }) => {
      onTurn(() => {
        queueMicrotask(() => {
          queue.push({
            type: 'text',
            text: '{"verdict":"approved","critique":"Repaired JSON verdict.","issues":[],"strengths":["Solid"]}',
          })
          queue.push({ type: 'turn_complete' })
        })
      })
      queueMicrotask(() => {
        queue.push({ type: 'text', text: 'I reviewed the proposal and everything looks fine!' })
        queue.push({ type: 'turn_complete' })
      })
    })

    const drivers = new Map<HarnessKind, CliDriver>([['agy', agyStub.driver]])
    const proposal = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Complete proposal',
    })

    const result = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: proposal.id,
      drivers,
      pool: [AGY_PROFILE, PI_PROFILE],
      criticProfile: 'agy-high',
      maxFormatRetries: 1,
    })

    expect(result.outcome).toBe('approved')
    expect(result.selectedProfile).toEqual(AGY_PROFILE)
    expect(result.selectionReason).toBe('explicit_critic_profile')
    expect(result.criticAgent.turnCount).toBe(2)
    expect(agyStub.calls[0]?.sentTurns).toHaveLength(1)
    expect(agyStub.calls[0]?.sentTurns[0]).toContain('could not be parsed')
  })

  it('handles timeout, cancellation, driver crash, and start errors safely without ever falsely approving', async () => {
    const dir = makeTempDir('sprawl-critic-failures-')
    const { store, run, worker } = setupOpenEndedRun(dir)

    // 1. Timeout on hanging driver
    const hangingDriver = createScriptedDriver('pi', () => {
      // Intentionally emits nothing until stop()
    })
    const pTimeout = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Timeout test',
    })
    const timeoutRes = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: pTimeout.id,
      drivers: new Map([['pi', hangingDriver.driver]]),
      pool: [PI_PROFILE],
      timeoutMs: 80,
    })
    expect(timeoutRes.outcome).toBe('timed_out')
    expect(timeoutRes.verdict).toBe('pending')
    expect(timeoutRes.advanceToHumanGate).toBe(false)
    expect(timeoutRes.criticAgent.status).toBe('failed')
    expect(hangingDriver.calls[0]?.stopCount).toBe(1)

    // 2. Pre-aborted signal
    const preAborted = new AbortController()
    preAborted.abort()
    const pAbort = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Abort test',
    })
    const abortRes = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: pAbort.id,
      drivers: new Map([['pi', hangingDriver.driver]]),
      pool: [PI_PROFILE],
      signal: preAborted.signal,
    })
    expect(abortRes.outcome).toBe('cancelled')
    expect(abortRes.criticAgent.status).toBe('cancelled')
    expect(hangingDriver.calls).toHaveLength(1)

    // 3. Driver crash / exit before verdict
    const crashDriver = createScriptedDriver('pi', ({ queue }) => {
      queueMicrotask(() => {
        queue.push({ type: 'error', text: 'CLI segfaulted' })
        queue.push({ type: 'exit', exitCode: 139 })
      })
    })
    const pCrash = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Crash test',
    })
    const crashRes = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: pCrash.id,
      drivers: new Map([['pi', crashDriver.driver]]),
      pool: [PI_PROFILE],
    })
    expect(crashRes.outcome).toBe('error')
    expect(crashRes.verdict).toBe('pending')
    expect(crashRes.error).toContain('CLI segfaulted')
    expect(crashRes.criticAgent.status).toBe('failed')

    // 4. Driver start() throws
    const startFailDriver: CliDriver = {
      kind: 'pi',
      async checkAvailable() {
        return { available: false }
      },
      async start() {
        throw new Error('spawn ENOENT')
      },
    }
    const pStartFail = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Start fail test',
    })
    const startFailRes = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: pStartFail.id,
      drivers: new Map([['pi', startFailDriver]]),
      pool: [PI_PROFILE],
    })
    expect(startFailRes.outcome).toBe('error')
    expect(startFailRes.error).toContain('spawn ENOENT')
    expect(startFailRes.criticAgent.status).toBe('failed')

    // 5. Validation errors
    await expect(
      runAdversarialCritic({
        store,
        runId: 'missing',
        proposalId: pCrash.id,
        drivers: new Map([['pi', crashDriver.driver]]),
        pool: [PI_PROFILE],
      }),
    ).rejects.toThrow(VerifyConfigError)
  })

  it('immediately stops and cancels when aborted mid-startup while driver.start() is in-flight', async () => {
    const dir = makeTempDir('sprawl-critic-abort-race-')
    const { store, run, worker } = setupOpenEndedRun(dir)

    const controller = new AbortController()
    let stopCount = 0
    let resolveStart: ((handle: AgentSessionHandle) => void) | undefined
    let startCalled!: () => void
    const startEntered = new Promise<void>((resolve) => {
      startCalled = resolve
    })

    const slowStartDriver: CliDriver = {
      kind: 'pi',
      async checkAvailable() {
        return { available: true }
      },
      async start(): Promise<AgentSessionHandle> {
        startCalled()
        return new Promise<AgentSessionHandle>((resolve) => {
          resolveStart = resolve
        })
      },
    }

    const proposal = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Mid-startup abort candidate',
    })

    const criticPromise = runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: proposal.id,
      drivers: new Map([['pi', slowStartDriver]]),
      pool: [PI_PROFILE],
      timeoutMs: 10_000,
      signal: controller.signal,
    })

    await startEntered
    // Abort BEFORE driver.start() resolves, then resolve with a hanging session handle.
    controller.abort()
    const queue = new AsyncEventQueue<AgentTurnEvent>()
    resolveStart?.({
      pid: undefined,
      sessionId: 'late-session',
      async sendTurn() {},
      events: () => queue,
      async stop() {
        stopCount += 1
        queue.close()
      },
    })

    const result = await criticPromise
    expect(result.outcome).toBe('cancelled')
    expect(result.verdict).toBe('pending')
    expect(result.criticAgent.status).toBe('cancelled')
    expect(stopCount).toBe(1)
  })

  it('supports turn_complete event.text fallback and honors injected store clock', async () => {
    const dir = makeTempDir('sprawl-critic-fallback-clock-')
    const fixedTime = '2026-12-30T12:34:56.789Z'
    const runDir = createRunDirectory('run-clock', { baseDir: dir })
    const store = SprawlStore.openForRunDir(runDir, {
      clock: () => new Date(fixedTime),
    })
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'run-clock',
      prompt: 'Verify clock and fallback text',
      mode: 'non-repo',
      rootPath: dir,
      branchFactor: 2,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    const worker = store.createAgent({
      id: 'w-clock',
      runId: run.id,
      depth: 0,
      hypothesis: 'H',
      angle: 'A',
      profileName: AGY_PROFILE.name,
      harness: AGY_PROFILE.harness,
      workspacePath: runDir.sandboxPath('w-clock'),
      scopedChannelId: channels.rootScoped.id,
    })
    const proposal = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Clocked proposal',
    })

    const piStub = createScriptedDriver('pi', ({ queue }) => {
      queueMicrotask(() => {
        queue.push({
          type: 'turn_complete',
          text: '{"verdict":"approved","critique":"Approved via turn_complete text fallback.","issues":[]}',
        })
      })
    })

    const result = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: proposal.id,
      drivers: new Map([['pi', piStub.driver]]),
      pool: [AGY_PROFILE, PI_PROFILE],
    })

    expect(result.outcome).toBe('approved')
    expect(result.criticAgent.updatedAt).toBe(fixedTime)
    expect(result.proposal.updatedAt).toBe(fixedTime)
    const events = store.listEvents(run.id, { kind: 'proposal_evaluated' })
    expect(events[0]?.createdAt).toBe(fixedTime)
  })

  it('integrates end-to-end with real AgyDriver against a deterministic fake agy CLI script without mutating global config', async () => {
    const dir = makeTempDir('sprawl-critic-agy-e2e-')
    const { store, runDir, run, worker } = setupOpenEndedRun(dir)

    // Switch proposing worker to pi so Critic diversifies onto real AgyDriver.
    const piWorker = store.createAgent({
      id: 'w-pi',
      runId: run.id,
      depth: 0,
      hypothesis: 'Worker on pi',
      angle: 'Event sourcing',
      profileName: PI_PROFILE.name,
      harness: PI_PROFILE.harness,
      workspacePath: runDir.sandboxPath('w-pi'),
    })

    const fakeAgyPath = path.join(dir, 'fake-agy')
    writeFileSync(
      fakeAgyPath,
      `#!${process.execPath}
process.stdin.setEncoding('utf8')
let buf = ''
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-critic-conv-1', init: { cwd: process.cwd() } }))
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    const verdict = JSON.stringify({
      verdict: 'rejected',
      critique: 'Missing replay protection against duplicate delivery IDs.',
      issues: ['No unique constraint on delivery_id'],
      strengths: ['Clear state transitions'],
      confidence: 0.91
    })
    console.log(JSON.stringify({
      event: 'step_update',
      step_update: { conversation_id: 'agy-critic-conv-1', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: verdict }
    }))
    console.log(JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'agy-critic-conv-1',
        status: 'SUCCESS',
        response: verdict,
        usage: { input_tokens: 450, output_tokens: 95, total_tokens: 545 }
      }
    }))
  }
})
`,
      'utf8',
    )
    chmodSync(fakeAgyPath, 0o755)

    const agyDriver = createAgyDriver({ command: fakeAgyPath })
    const piUnused = createScriptedDriver('pi', () => {})
    const drivers = new Map<HarnessKind, CliDriver>([
      ['agy', agyDriver],
      ['pi', piUnused.driver],
    ])

    const proposal = store.createProposal({
      runId: run.id,
      agentId: piWorker.id,
      summary: 'Event-sourced webhook delivery spec',
    })

    // Ensure workspace exists for fake-agy cwd.
    const workspaceDir = makeTempDir('sprawl-critic-agy-ws-')

    const result = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: proposal.id,
      drivers,
      pool: [AGY_PROFILE, PI_PROFILE],
      workspacePath: workspaceDir,
      runDir: runDir.runDir,
      timeoutMs: 10_000,
    })

    expect(result.outcome).toBe('rejected')
    expect(result.selectedProfile).toEqual(AGY_PROFILE)
    expect(result.diversified).toBe(true)
    expect(result.criticAgent.cliSessionId).toBe('agy-critic-conv-1')
    expect(result.criticAgent.tokensIn).toBe(450)
    expect(result.criticAgent.tokensOut).toBe(95)
    expect(result.proposal.criticVerdict).toBe('rejected')
    expect(result.proposal.criticFeedback).toContain('No unique constraint on delivery_id')
    expect(worker.id).toBe('w1')
  })

  it('preserves driver error when error is followed by turn_complete and exits without sending a format-repair turn', async () => {
    const dir = makeTempDir('sprawl-critic-driver-turn-error-')
    const { store, runDir, run, worker } = setupOpenEndedRun(dir)

    // 1. Scripted driver emitting error -> turn_complete (matching AgyDriver / PiDriver contract)
    const failingPi = createScriptedDriver('pi', ({ queue }) => {
      queueMicrotask(() => {
        queue.push({ type: 'error', text: 'Provider returned HTTP 429 rate_limit_exceeded' })
        queue.push({ type: 'turn_complete' })
      })
    })
    const p1 = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Proposal hitting provider turn error',
    })

    const scriptedRes = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: p1.id,
      drivers: new Map([['pi', failingPi.driver]]),
      pool: [PI_PROFILE],
      maxFormatRetries: 2,
    })

    expect(scriptedRes.outcome).toBe('error')
    expect(scriptedRes.verdict).toBe('pending')
    expect(scriptedRes.error).toBe('Provider returned HTTP 429 rate_limit_exceeded')
    expect(scriptedRes.proposal.criticFeedback).toBe(
      'Provider returned HTTP 429 rate_limit_exceeded',
    )
    expect(scriptedRes.criticAgent.status).toBe('failed')
    expect(scriptedRes.criticAgent.turnCount).toBe(1)
    expect(failingPi.calls[0]?.sentTurns).toEqual([])

    // 2. Format-repair turn 1 -> turn 2 emits error + turn_complete: preserves turn 2 error without sending a third turn
    const repairThenErrorPi = createScriptedDriver('pi', ({ queue, onTurn }) => {
      onTurn(() => {
        queueMicrotask(() => {
          queue.push({ type: 'error', text: 'Upstream backend disconnected on repair turn' })
          queue.push({ type: 'turn_complete' })
        })
      })
      queueMicrotask(() => {
        queue.push({ type: 'text', text: 'Looks promising overall, needs minor tweaks.' })
        queue.push({ type: 'turn_complete' })
      })
    })
    const p2 = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Proposal failing on format-repair turn',
    })

    const repairFailRes = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: p2.id,
      drivers: new Map([['pi', repairThenErrorPi.driver]]),
      pool: [PI_PROFILE],
      maxFormatRetries: 3,
    })

    expect(repairFailRes.outcome).toBe('error')
    expect(repairFailRes.verdict).toBe('pending')
    expect(repairFailRes.error).toBe('Upstream backend disconnected on repair turn')
    expect(repairFailRes.criticAgent.status).toBe('failed')
    expect(repairFailRes.criticAgent.turnCount).toBe(2)
    expect(repairThenErrorPi.calls[0]?.sentTurns).toHaveLength(1)

    // 3. End-to-end with real AgyDriver emitting status: 'ERROR' (emits error + turn_complete)
    const turnsLogPath = path.join(dir, 'agy-error-turns.log')
    const fakeAgyErrorPath = path.join(dir, 'fake-agy-error')
    writeFileSync(
      fakeAgyErrorPath,
      `#!${process.execPath}
const fs = require('node:fs')
process.stdin.setEncoding('utf8')
let buf = ''
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-err-conv-1', init: { cwd: process.cwd() } }))
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    fs.appendFileSync(${JSON.stringify(turnsLogPath)}, line + '\\n', 'utf8')
    console.log(JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'agy-err-conv-1',
        status: 'ERROR',
        error: 'Upstream agy provider quota exhausted',
        response: ''
      }
    }))
  }
})
`,
      'utf8',
    )
    chmodSync(fakeAgyErrorPath, 0o755)

    const agyErrorDriver = createAgyDriver({ command: fakeAgyErrorPath })
    const workspaceDir = makeTempDir('sprawl-critic-agy-err-ws-')
    const p3 = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Proposal hitting real AgyDriver ERROR result',
    })

    const agyErrRes = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: p3.id,
      drivers: new Map([['agy', agyErrorDriver]]),
      pool: [AGY_PROFILE],
      workspacePath: workspaceDir,
      runDir: runDir.runDir,
      maxFormatRetries: 2,
      timeoutMs: 10_000,
    })

    expect(agyErrRes.outcome).toBe('error')
    expect(agyErrRes.verdict).toBe('pending')
    expect(agyErrRes.error).toBe('Upstream agy provider quota exhausted')
    expect(agyErrRes.criticAgent.status).toBe('failed')
    expect(agyErrRes.criticAgent.turnCount).toBe(1)
    // Verify fake-agy received only the initial prompt and no format-repair turn.
    const loggedTurns = readFileSync(turnsLogPath, 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.length > 0)
    expect(loggedTurns).toHaveLength(1)
  })

  it('automatically fails over from HTML WAF/provider errors to healthy pool profiles (including fresh-context proposing profile) and logs sanitized critic_failover events', async () => {
    const dir = makeTempDir('sprawl-critic-failover-')
    const { store, run, worker } = setupOpenEndedRun(dir)

    const bloatedWafHtml = [
      '403 Forbidden: <!DOCTYPE html><html><head><title>Unable to load site</title>',
      `<style>${'.cf{display:block;color:#111;}\n'.repeat(600)}</style></head>`,
      '<body><svg><path d="M0 0 L10 10"/></svg><h1>Unable to load site</h1>',
      '<p>Access restricted in your region.</p><span>Ray ID: aabbccddeeff0011</span></body></html>',
    ].join('\n')
    expect(bloatedWafHtml.length).toBeGreaterThan(15_000)

    const piBlocked = createScriptedDriver('pi', ({ queue }) => {
      queueMicrotask(() => {
        queue.push({ type: 'error', text: bloatedWafHtml })
        queue.push({ type: 'usage', tokensIn: 0, tokensOut: 0, costUsd: 0 })
        queue.push({ type: 'turn_complete' })
      })
    })

    const codexStartFail: CliDriver = {
      kind: 'codex',
      async checkAvailable() {
        return { available: true }
      },
      async start() {
        throw new Error('HTTP 401 Unauthorized: invalid_api_key')
      },
    }

    const agyHealthy = createScriptedDriver('agy', ({ queue }) => {
      queueMicrotask(() => {
        queue.push({ type: 'session', sessionId: 'agy-fresh-critic-1' })
        queue.push({ type: 'usage', tokensIn: 800, tokensOut: 140, costUsd: 0.02 })
        queue.push({
          type: 'text',
          text: JSON.stringify({
            verdict: 'approved',
            critique: 'Verified independently in fresh context after provider failover.',
            issues: [],
            strengths: ['Complete evidence'],
            confidence: 0.92,
          }),
        })
        queue.push({ type: 'turn_complete' })
      })
    })

    const CODEX_PROFILE: HarnessProfile = { name: 'codex-default', harness: 'codex', model: 'o3' }
    const drivers = new Map<HarnessKind, CliDriver>([
      ['pi', piBlocked.driver],
      ['codex', codexStartFail],
      ['agy', agyHealthy.driver],
    ])

    const failedProfiles: string[] = []
    const succeededProfiles: string[] = []
    const proposal = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Complete proposal requiring critic failover',
    })

    const result = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: proposal.id,
      drivers,
      pool: [AGY_PROFILE, PI_PROFILE, CODEX_PROFILE],
      onProfileFailure: (profile) => failedProfiles.push(profile.name),
      onProfileSuccess: (profile) => succeededProfiles.push(profile.name),
    })

    expect(result.outcome).toBe('approved')
    expect(result.advanceToHumanGate).toBe(true)
    expect(result.selectedProfile).toEqual(AGY_PROFILE)
    expect(result.selectionReason).toBe('fallback_same_profile')
    expect(result.proposal.criticVerdict).toBe('approved')
    expect(result.proposal.humanDecision).toBe('pending')
    expect(result.failoverAttempts).toHaveLength(2)
    expect(result.failoverAttempts?.[0]?.failedProfile.name).toBe('pi-default')
    expect(result.failoverAttempts?.[0]?.nextProfile.name).toBe('codex-default')
    expect(result.failoverAttempts?.[0]?.reason).toContain('Unable to load site')
    expect(result.failoverAttempts?.[0]?.reason).toContain('Ray ID: aabbccddeeff0011')
    expect(result.failoverAttempts?.[0]?.reason).not.toContain('<svg>')
    expect(result.failoverAttempts?.[0]?.reason).not.toContain('<style>')
    expect(result.failoverAttempts?.[1]?.failedProfile.name).toBe('codex-default')
    expect(result.failoverAttempts?.[1]?.nextProfile.name).toBe('agy-high')

    // Proposing agent's harness fallback MUST run in a completely fresh context (no resumeSessionId)
    expect(agyHealthy.calls).toHaveLength(1)
    expect(agyHealthy.calls[0]?.options.resumeSessionId).toBeUndefined()
    expect(failedProfiles).toEqual(['pi-default', 'codex-default'])
    expect(succeededProfiles).toEqual(['agy-high'])

    // Verify clean critic_failover events logged in SQLite store
    const failoverEvents = store.listEvents(run.id, { kind: 'critic_failover' })
    expect(failoverEvents).toHaveLength(2)
    expect(failoverEvents[0]?.payload).toMatchObject({
      proposalId: proposal.id,
      failedProfileName: 'pi-default',
      nextProfileName: 'codex-default',
      attempt: 1,
      totalCandidates: 3,
    })
    expect(String(failoverEvents[0]?.payload['reason'])).not.toContain('<style>')
    expect(String(failoverEvents[0]?.payload['reason'])).toContain('Unable to load site')
  })

  it('does not trigger failover on valid non-HTML format errors and sanitizes HTML errors when all profiles fail', async () => {
    const dir = makeTempDir('sprawl-critic-no-failover-format-')
    const { store, run, worker } = setupOpenEndedRun(dir)

    const piBadJson = createScriptedDriver('pi', ({ queue }) => {
      queueMicrotask(() => {
        queue.push({ type: 'usage', tokensIn: 300, tokensOut: 45, costUsd: 0.01 })
        queue.push({ type: 'text', text: 'Looks solid overall without json formatting.' })
        queue.push({ type: 'turn_complete' })
      })
    })
    const agyUnused = createScriptedDriver('agy', () => {
      throw new Error('agy must not be called on non-infrastructure format error')
    })

    const p1 = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Format error proposal',
    })
    const formatRes = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: p1.id,
      drivers: new Map<HarnessKind, CliDriver>([
        ['pi', piBadJson.driver],
        ['agy', agyUnused.driver],
      ]),
      pool: [AGY_PROFILE, PI_PROFILE],
      maxFormatRetries: 0,
    })
    expect(formatRes.outcome).toBe('error')
    expect(agyUnused.calls).toHaveLength(0)

    // When all candidates fail with bloated HTML, final persisted error is sanitized
    const htmlErr = `503 <!DOCTYPE html><html><head><title>Service Unavailable</title><style>${'a{b:c}'.repeat(2000)}</style></head><body><svg/><h1>Service Unavailable</h1></body></html>`
    const piHtml = createScriptedDriver('pi', ({ queue }) => {
      queueMicrotask(() => {
        queue.push({ type: 'error', text: htmlErr })
        queue.push({ type: 'turn_complete' })
      })
    })
    const p2 = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'All candidates HTML error',
    })
    const allFailRes = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: p2.id,
      drivers: new Map<HarnessKind, CliDriver>([['pi', piHtml.driver]]),
      pool: [PI_PROFILE],
    })
    expect(allFailRes.outcome).toBe('error')
    expect(allFailRes.error).toContain('Service Unavailable')
    expect(allFailRes.error).not.toContain('<style>')
    expect(allFailRes.error).not.toContain('<svg')
    expect(allFailRes.proposal.criticFeedback).not.toContain('<style>')
  })

  it('does not poison a healthy profile or fail over on one-shot exit(0) non-JSON prose, while failing over on non-HTML 0-token fatal provider errors in text', async () => {
    const dir = makeTempDir('sprawl-critic-oneshot-and-text-fatal-')
    const { store, run, worker } = setupOpenEndedRun(dir)

    // 1. One-shot Critic emits multi-token non-JSON prose + exit(0) without turn_complete -> format error only (no failover, no onProfileFailure)
    const piOneShotProse = createScriptedDriver('pi', ({ queue }) => {
      queueMicrotask(() => {
        queue.push({ type: 'usage', tokensIn: 400, tokensOut: 60, costUsd: 0.01 })
        queue.push({
          type: 'text',
          text: 'The proposal looks well-structured, though I forgot to emit JSON.',
        })
        queue.push({ type: 'exit', exitCode: 0 })
        queue.close()
      })
    })
    const agyMustNotRun = createScriptedDriver('agy', () => {
      throw new Error('agy must not be called on one-shot exit(0) non-JSON prose')
    })

    const failedProfiles1: string[] = []
    const p1 = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'One-shot exit(0) prose format error proposal',
    })
    const oneShotRes = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: p1.id,
      drivers: new Map<HarnessKind, CliDriver>([
        ['pi', piOneShotProse.driver],
        ['agy', agyMustNotRun.driver],
      ]),
      pool: [AGY_PROFILE, PI_PROFILE],
      onProfileFailure: (profile) => failedProfiles1.push(profile.name),
    })

    expect(oneShotRes.outcome).toBe('error')
    expect(agyMustNotRun.calls).toHaveLength(0)
    expect(failedProfiles1).toEqual([])
    expect(store.listEvents(run.id, { kind: 'critic_failover' })).toHaveLength(0)

    // 2. Non-HTML 0-token fatal provider error emitted via text + turn_complete (no error event) triggers immediate failover without wasting format retries
    const piTextFatal = createScriptedDriver('pi', ({ queue }) => {
      queueMicrotask(() => {
        queue.push({ type: 'usage', tokensIn: 0, tokensOut: 0, costUsd: 0 })
        queue.push({ type: 'text', text: 'HTTP 403 Forbidden: unsupported region' })
        queue.push({ type: 'turn_complete' })
      })
    })
    const agyHealthy = createScriptedDriver('agy', ({ queue }) => {
      queueMicrotask(() => {
        queue.push({ type: 'usage', tokensIn: 500, tokensOut: 90, costUsd: 0.01 })
        queue.push({
          type: 'text',
          text: JSON.stringify({
            verdict: 'approved',
            critique: 'Approved after failover from non-HTML 0-token text provider error.',
            issues: [],
            strengths: ['Sound reasoning'],
            confidence: 0.9,
          }),
        })
        queue.push({ type: 'turn_complete' })
      })
    })

    const failedProfiles2: string[] = []
    const succeededProfiles2: string[] = []
    const p2 = store.createProposal({
      runId: run.id,
      agentId: worker.id,
      summary: 'Non-HTML 0-token text fatal error proposal',
    })
    const textFatalRes = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: p2.id,
      drivers: new Map<HarnessKind, CliDriver>([
        ['pi', piTextFatal.driver],
        ['agy', agyHealthy.driver],
      ]),
      pool: [AGY_PROFILE, PI_PROFILE],
      maxFormatRetries: 2,
      onProfileFailure: (profile) => failedProfiles2.push(profile.name),
      onProfileSuccess: (profile) => succeededProfiles2.push(profile.name),
    })

    expect(textFatalRes.outcome).toBe('approved')
    expect(textFatalRes.advanceToHumanGate).toBe(true)
    expect(textFatalRes.selectedProfile).toEqual(AGY_PROFILE)
    expect(piTextFatal.calls[0]?.sentTurns).toEqual([])
    expect(failedProfiles2).toEqual(['pi-default'])
    expect(succeededProfiles2).toEqual(['agy-high'])
    expect(textFatalRes.failoverAttempts).toHaveLength(1)
    expect(textFatalRes.failoverAttempts?.[0]?.reason).toContain(
      'HTTP 403 Forbidden: unsupported region',
    )
  })

  it('auto-resolves active follow-up context from follow_up_started events and passes follow-up-scoped prompts to Critic', async () => {
    const dir = makeTempDir('sprawl-critic-followup-run-')
    const store = SprawlStore.open(path.join(dir, 'state.db'))
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'run-critic-followup-auto',
      prompt: 'Redesign all 22 assets from scratch',
      mode: 'non-repo',
      rootPath: dir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
    })
    const lead = store.createAgent({
      id: 'a0',
      runId: run.id,
      depth: 0,
      hypothesis: 'Root coordinator',
      angle: 'Lead',
      profileName: AGY_PROFILE.name,
      harness: AGY_PROFILE.harness,
      workspacePath: dir,
      scopedChannelId: channels.rootScoped.id,
    })
    store.appendEvent({
      runId: run.id,
      agentId: lead.id,
      kind: 'follow_up_started',
      payload: {
        message: 'why fail?',
        previousStatus: 'failed',
        previousWinnerProposalId: null,
      },
    })

    const proposal = store.createProposal({
      runId: run.id,
      agentId: lead.id,
      summary: 'The run failed because the watchdog killed a0 at turn 9.',
    })

    const piCritic = createScriptedDriver('pi', ({ queue }) => {
      queueMicrotask(() => {
        queue.push({
          type: 'text',
          text: JSON.stringify({
            verdict: 'approved',
            critique: 'Accurately explains why the prior run failed.',
            issues: [],
            strengths: ['Directly answers the follow-up question'],
            confidence: 0.95,
          }),
        })
        queue.push({ type: 'turn_complete' })
      })
    })

    const res = await runAdversarialCritic({
      store,
      runId: run.id,
      proposalId: proposal.id,
      drivers: new Map<HarnessKind, CliDriver>([
        ['pi', piCritic.driver],
        ['agy', piCritic.driver],
      ]),
      pool: [AGY_PROFILE, PI_PROFILE],
    })

    expect(res.outcome).toBe('approved')
    expect(res.advanceToHumanGate).toBe(true)
    const call = piCritic.calls[0]
    expect(call?.options.systemPrompt).toContain('Active Follow-Up Request')
    expect(call?.options.systemPrompt).toContain('DO NOT reject')
    expect(call?.options.initialPrompt).toContain('## Active Follow-Up Request (Primary Objective)')
    expect(call?.options.initialPrompt).toContain('why fail?')
    expect(call?.options.initialPrompt).toContain('## Background Context: Original Run Prompt')
    expect(call?.options.initialPrompt).toContain('Redesign all 22 assets from scratch')
    expect(call?.options.initialPrompt).toContain('Prior Run Status: failed')
  })
})
