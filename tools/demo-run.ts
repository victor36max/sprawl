// bun tools/demo-run.ts in a PTY (q exits), or --transcript for reading order.
// All activity and token counts are illustrative. No orchestrator or CLI drivers run.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ProcessTerminal, stripTerminalSequences } from '@earendil-works/pi-tui'
import { runCli } from '@/cli'
import { buildReadOnlyInspectState } from '@/cli/tui-projection'
import type { AutoDetectHarnessKind } from '@/config'
import {
  mergeAddressingMetadata,
  resolveMessageAddressing,
  resolveRunDirectory,
  SprawlStore,
  type AgentSpecialization,
  type AgentStatus,
} from '@/store'
import { ExposureRecordTui, type ExposureState } from '@/tui'
import { buildTreeRows, formatCompactTokenCount, formatCompactUsageTelemetry } from '@/tui/types'

const now = Date.parse('2026-10-23T10:06:42.000Z')
const elapsedSeconds = 402
const question = 'Why did one checkout charge order 42 twice during regional failover?'

async function loadDemo(homeDir: string): Promise<ExposureState> {
  const dir = resolveRunDirectory('demo-order-42', { homeDir, scope: 'home' })
  let age = elapsedSeconds
  using store = SprawlStore.openForRunDir(dir, { clock: () => new Date(now - age * 1000) })
  const { run, channels } = store.createRun({
    id: dir.runId,
    mode: 'repo',
    rootPath: homeDir,
    prompt: question,
    branchFactor: 3,
    maxConcurrent: 8,
    maxAgents: 16,
    maxDepth: 4,
  })

  function agent(
    id: string,
    harness: AutoDetectHarnessKind,
    hypothesis: string,
    status: AgentStatus,
    secondsAgo: number,
    tokens: number,
    specialization: AgentSpecialization | null = 'explorer',
  ) {
    const path = id.split('.')
    const parentId = path.length > 1 ? path.slice(0, -1).join('.') : id === 'a0' ? null : 'a0'
    age = elapsedSeconds
    store.createAgent({
      id,
      runId: run.id,
      parentId,
      depth: parentId === null ? 0 : path.length,
      hypothesis,
      angle: hypothesis,
      harness,
      profileName: harness,
      workspacePath: dir.worktreePath(id),
      specialization,
      status,
    })
    age = secondsAgo
    const tokensOut = Math.round(tokens / 9)
    store.recordAgentUsage(id, { tokensIn: tokens - tokensOut, tokensOut })
  }

  agent('a0', 'agy', 'Lead', 'running', 1, 36490, null)
  agent('a1', 'codex', 'Checkout', 'completed', 192, 11780)
  agent('a1.1', 'pi', 'Clicks', 'completed', 231, 3992)
  agent('a1.2', 'agy', 'API', 'completed', 217, 5875)
  agent('a2', 'claude', 'Worker', 'sleeping', 16, 25600)
  agent('a2.1', 'grok', 'Crash', 'running', 6, 11498)
  agent('a2.1.1', 'pi', 'ACK', 'completed', 76, 2964)
  agent('a2.2', 'codex', 'Queue', 'running', 3, 7034)
  agent('a3', 'grok', 'Failover', 'sleeping', 13, 20809)
  agent('a3.1', 'pi', 'Keys', 'running', 5, 14551)
  agent('a3.2', 'agy', 'Lag', 'completed', 88, 8051)
  agent('a4', 'pi', 'Race', 'running', 8, 16791, 'falsifier')
  agent('a5', 'opencode', 'ID', 'running', 2, 7981, 'synthesizer')

  const runAgents = store.listAgents(run.id)
  function finding(secondsAgo: number, id: string, to: string[], body: string) {
    age = secondsAgo
    const sender = store.getAgent(id)
    assert(sender)
    const addressing = resolveMessageAddressing({ sender, runAgents, to, body })
    store.postChannelMessage({
      runId: run.id,
      channelId: channels.findings.id,
      senderAgentId: id,
      senderLabel: id,
      metadata: mergeAddressingMetadata(null, addressing),
      body,
    })
  }

  finding(198, 'a1', ['a2', 'a3'], 'One POST /checkout. One job. Why was order 42 charged twice?')
  finding(154, 'a2', ['a4'], 'I added a paid flag. Replaying job 7 now skips the second charge.')
  finding(
    104,
    'a3',
    ['a4'],
    'US failed over to EU. Job 7 sent two keys to the bank, us-7 and eu-7.',
  )
  finding(
    48,
    'a4',
    ['a2', 'a5'],
    'I killed the US worker after the charge but before it saved your flag. EU replayed job 7, saw unpaid and charged again.',
  )
  finding(21, 'a5', ['lead'], 'Both regions now use payment ID pay_42 as the idempotency key.')
  finding(3, 'a0', ['all'], 'I reran the crash at failover. Both calls returned ch_18. One charge.')

  age = 0
  for (const agentId of ['a2', 'a3']) {
    store.readMessages({ agentId, channelId: channels.findings.id, advanceWatermark: true })
  }
  const snapshot = buildReadOnlyInspectState(
    store,
    dir,
    store.updateRunStatus(run.id, 'running'),
    now,
  )
  // The command-line inspector and dashboard must see the same stored exchange.
  const inspected = await runCli(['inspect', run.id, '--channel', 'findings'], {
    cwd: homeDir,
    homeDir,
  })
  assert.equal(inspected.exitCode, 0, inspected.stderr)
  for (const message of snapshot.findings) assert(inspected.stdout.includes(message.body))

  // Inspection normally disables interaction and sets Active to zero. Show the live snapshot.
  return {
    ...snapshot,
    readOnly: false,
    activeSlots: runAgents.filter((a) => a.status === 'running').length,
  }
}

function transcript(state: ExposureState): string {
  const lines = [
    'Sprawl - simulated checkout investigation',
    question,
    '',
    `${state.activeSlots} active, ${state.liveNodes} live Agents, depth ${state.currentDepth}, ${formatCompactUsageTelemetry(state.usage)}, ${state.elapsedLabel} elapsed`,
    '',
    'Agent Tree',
  ]
  for (const { agent } of buildTreeRows(state.agents)) {
    const role = agent.specialization ? ` (${agent.specialization})` : ''
    const parent = agent.parentId ? `, branch of ${agent.parentId}` : ''
    const tokens = formatCompactTokenCount(agent.totalTokens ?? 0)
    lines.push(
      `${agent.id} [${agent.harness}] ${agent.hypothesis}${role}${parent}, ${agent.status}, ${tokens} tokens`,
    )
  }
  lines.push('', '#findings')
  for (const message of state.findings) {
    const to = message.mentions?.map((id) => `@${id}`).join(', ')
    lines.push(
      '',
      `${message.badge} - ${message.senderLabel} (${message.harness}) to ${to} - ${message.ageLabel}`,
      message.body,
    )
  }
  return lines.join('\n') + '\n'
}

function checkFrame(app: ExposureRecordTui) {
  const lines = app.tui.getScreenLines().map(stripTerminalSequences)
  const state = app.getState()
  for (const agent of state.agents) {
    const row = lines.find((line) => line.includes(` ${agent.id} `))
    assert(
      row?.includes(`${agent.hypothesis} [${agent.harness}]`),
      `Missing or clipped ${agent.id}`,
    )
  }

  // Check wrapped text on the real screen, including the final line of the last reply.
  const first = lines.find((line) => line.includes('FINDING #f1'))
  assert(first, 'No findings visible')
  const start = first.indexOf('FINDING #f1')
  const text = lines
    .map((line) => line.slice(start))
    .join(' ')
    .replace(/\s+/g, ' ')
  for (const message of state.findings) {
    assert(
      message.badge && text.includes(message.badge) && text.includes(message.body),
      message.body,
    )
  }
}

function show(state: ExposureState) {
  const app = new ExposureRecordTui({
    state,
    terminal: new ProcessTerminal(),
    initialTab: 'findings',
    initialNarrowPane: 'findings',
    nowMs: () => now,
    reducedMotion: true,
    themeOptions: { mode: 'dark' },
    deferShutdownSummary: true,
  })
  app.toggleShowFinishedAgents()
  app.focusNav()
  try {
    app.start()
    const ready = process.env['SPRAWL_DEMO_READY']
    if (ready) {
      checkFrame(app)
      writeFileSync(ready, '', { flag: 'wx' })
    }
  } catch (error) {
    app.stop(false)
    throw error
  }
}

const args = process.argv.slice(2)
if (args.length > 1 || (args.length === 1 && args[0] !== '--transcript')) {
  throw new Error('Usage: bun tools/demo-run.ts [--transcript]')
}
if (!args.length && !(process.stdin.isTTY && process.stdout.isTTY)) {
  throw new Error('Use a terminal to view the dashboard or pass --transcript for plain text.')
}

const home = mkdtempSync(join(import.meta.dirname, '../node_modules/.demo-'))
const state = await loadDemo(home).finally(() => rmSync(home, { recursive: true, force: true }))
if (args.length) process.stdout.write(transcript(state))
else show(state)
