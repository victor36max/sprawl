// bun tools/demo-run.ts [--scenario NAME] [--frame ID | --play] in a PTY (q exits).
// All activity and token counts are illustrative. No orchestrator or CLI drivers run.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { ProcessTerminal, stripTerminalSequences, type Terminal } from '@earendil-works/pi-tui'
import { runCli } from '@/cli'
import { buildReadOnlyInspectState } from '@/cli/tui-projection'
import {
  mergeAddressingMetadata,
  resolveMessageAddressing,
  resolveRunDirectory,
  SprawlStore,
} from '@/store'
import { ExposureRecordTui, type ExposureState } from '@/tui'
import { buildTreeRows, formatCompactTokenCount, formatCompactUsageTelemetry } from '@/tui/types'
import { scenarios, type Scenario, type DemoEvent } from './demo/catalog'

const runStart = Date.parse('2026-10-23T10:00:00.000Z')

interface Snapshot {
  readonly id: string
  readonly durationMs: number
  readonly now: number
  readonly state: ExposureState
}

// Replay only up to the requested frame. Playback uses the same snapshots as capture.
export async function loadDemo(scenario: Scenario, frameId?: string): Promise<Snapshot[]> {
  // The capture parent can clean up the database if this process is killed mid-replay.
  const base = process.env['SPRAWL_DEMO_TMPDIR'] ?? join(import.meta.dirname, '../node_modules')
  const home = mkdtempSync(join(base, '.demo-'))
  try {
    return await replay(home, scenario, frameId)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

async function replay(homeDir: string, scenario: Scenario, frameId?: string): Promise<Snapshot[]> {
  const dir = resolveRunDirectory(scenario.runId, { homeDir, scope: 'home' })
  let now = runStart
  using store = SprawlStore.openForRunDir(dir, { clock: () => new Date(now) })
  const { run, channels } = store.createRun({
    id: dir.runId,
    mode: 'repo',
    rootPath: homeDir,
    prompt: scenario.question,
    branchFactor: 3,
    maxConcurrent: 8,
    maxAgents: 16,
    maxDepth: 4,
  })

  function apply(event: DemoEvent) {
    const { id } = event
    if (event.kind === 'spawn') {
      const path = id.split('.')
      const parentId = path.length > 1 ? path.slice(0, -1).join('.') : id === 'a0' ? null : 'a0'
      store.createAgent({
        id,
        runId: run.id,
        parentId,
        depth: parentId === null ? 0 : path.length,
        hypothesis: event.hypothesis,
        angle: event.hypothesis,
        harness: event.harness,
        profileName: event.harness,
        workspacePath: dir.worktreePath(id),
        specialization: event.specialization,
        status: 'running',
      })
      return
    }

    const sender = store.getAgent(id)
    assert(sender, `Unknown agent ${id}`)
    if (event.kind === 'work') {
      if (sender.status !== event.status) store.transitionAgentStatus(id, event.status)
      const out = Math.round(event.tokens / 9)
      store.recordAgentUsage(id, {
        tokensIn: event.tokens - out - sender.tokensIn,
        tokensOut: out - sender.tokensOut,
      })
      return
    }

    const { to, body } = event
    const runAgents = store.listAgents(run.id)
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

  const snapshots: Snapshot[] = []
  for (const frame of scenario.frames) {
    for (const event of frame.events) {
      now = runStart + event.at * 1000
      apply(event)
    }
    now = runStart + frame.elapsedSeconds * 1000
    const runAgents = store.listAgents(run.id)
    for (const agent of runAgents) {
      if (agent.status === 'sleeping') {
        store.readMessages({
          agentId: agent.id,
          channelId: channels.findings.id,
          advanceWatermark: true,
        })
      }
    }
    const snapshot = buildReadOnlyInspectState(
      store,
      dir,
      store.updateRunStatus(run.id, 'running'),
      now,
    )
    // Inspection normally disables interaction and sets Active to zero. Show the live snapshot.
    snapshots.push({
      id: frame.id,
      durationMs: frame.durationMs,
      now,
      state: {
        ...snapshot,
        readOnly: false,
        activeSlots: runAgents.filter((a) => a.status === 'running').length,
      },
    })
    if (frame.id === frameId) break
  }

  const last = snapshots.at(-1)
  assert(last && (!frameId || last.id === frameId), `Unknown frame ${frameId} in ${scenario.id}`)
  // The command-line inspector and dashboard must see the same stored exchange.
  const inspected = await runCli(['inspect', run.id, '--channel', 'findings'], {
    cwd: homeDir,
    homeDir,
  })
  assert.equal(inspected.exitCode, 0, inspected.stderr)
  for (const message of last.state.findings) assert(inspected.stdout.includes(message.body))
  return snapshots
}

export function transcript(scenario: Scenario, state: ExposureState): string {
  const lines = [
    `Sprawl - simulated ${scenario.title.toLowerCase()}`,
    scenario.question,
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

export function checkFrame(app: ExposureRecordTui) {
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

export function show(
  frames: readonly Snapshot[],
  terminal: Terminal,
  play: boolean,
  ready?: string,
) {
  const first = play ? frames[0] : frames.at(-1)
  assert(first)
  let now = first.now
  let timer: NodeJS.Timeout | undefined
  const app = new ExposureRecordTui({
    state: first.state,
    terminal,
    initialTab: 'findings',
    initialNarrowPane: 'findings',
    nowMs: () => now,
    reducedMotion: true,
    themeOptions: { mode: 'dark' },
    deferShutdownSummary: true,
    actions: { onPauseOrQuit: () => clearTimeout(timer) },
  })

  function advance(index: number) {
    const frame = frames[index]
    if (!frame) {
      app.stop(false)
      return
    }
    now = frame.now
    app.updateState(frame.state)
    if (!app.isShowingFinishedAgents()) app.toggleShowFinishedAgents()
    timer = setTimeout(advance, frame.durationMs, index + 1)
  }

  app.toggleShowFinishedAgents()
  app.focusNav()
  try {
    app.start()
    if (ready) {
      checkFrame(app)
      writeFileSync(ready, '', { flag: 'wx' })
    }
    if (play) timer = setTimeout(advance, first.durationMs, 1)
    return app
  } catch (error) {
    app.stop(false)
    throw error
  }
}

export function parseDemoArgs(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      scenario: { type: 'string', default: 'checkout' },
      frame: { type: 'string' },
      transcript: { type: 'boolean' },
      play: { type: 'boolean' },
    },
  })
  const scenario = scenarios.find(({ id }) => id === values.scenario)
  if (!scenario) throw new Error(`Unknown scenario ${values.scenario}`)
  if (values.frame !== undefined && !scenario.frames.some(({ id }) => id === values.frame)) {
    throw new Error(`Unknown frame ${values.frame} in ${scenario.id}`)
  }
  if (values.play && (values.frame || values.transcript)) {
    throw new Error('--play cannot be combined with --frame or --transcript')
  }
  return { ...values, scenario }
}

if (import.meta.main) {
  const options = parseDemoArgs(process.argv.slice(2))
  if (!options.transcript && !(process.stdin.isTTY && process.stdout.isTTY)) {
    throw new Error('Use a terminal to view the dashboard or pass --transcript for plain text.')
  }

  const frames = await loadDemo(options.scenario, options.frame)
  if (options.transcript) {
    const selected = frames.at(-1)
    assert(selected)
    process.stdout.write(transcript(options.scenario, selected.state))
  } else {
    show(frames, new ProcessTerminal(), options.play === true, process.env['SPRAWL_DEMO_READY'])
  }
}
