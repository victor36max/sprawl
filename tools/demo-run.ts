// bun tools/demo-run.ts [--scenario NAME | --from-run TARGET] [--frame ID | --play] in a PTY (q exits).
// All activity and token counts are illustrative in scripted mode. No orchestrator or CLI drivers run.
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
import { ExposureRecordTui, type ExposureState, type InspectorTab } from '@/tui'
import { buildTreeRows, formatCompactTokenCount, formatCompactUsageTelemetry } from '@/tui/types'
import { scenarios, type Scenario, type DemoEvent } from './demo/catalog'
import {
  DEFAULT_REPLAY_DURATION_SECONDS,
  DEFAULT_REPLAY_MAX_FRAMES,
  DEFAULT_REPLAY_THEME,
  formatHistoricalTranscript,
  isReplayTabOption,
  isReplayThemeOption,
  loadHistoricalRunReplay,
  REPLAY_TAB_OPTIONS,
  REPLAY_THEME_OPTIONS,
  type ReplayTabOption,
  type ReplayThemeOption,
} from './demo/from-run'

const runStart = Date.parse('2026-10-23T10:00:00.000Z')

export interface Snapshot {
  readonly id: string
  readonly durationMs: number
  readonly now: number
  readonly state: ExposureState
  readonly tab?: InspectorTab
}

export interface ShowDemoOptions {
  readonly truecolor?: boolean
  readonly historical?: boolean
  readonly theme?: ReplayThemeOption
  readonly showFinished?: boolean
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

export function checkHistoricalFrame(app: ExposureRecordTui) {
  const lines = app.tui.getScreenLines().map(stripTerminalSequences)
  assert(
    lines.some((line) => line.trim().length > 0),
    'Empty rendered screen',
  )
  assert(
    lines.some((line) => line.includes('SPRAWL')),
    'Missing Sprawl masthead on rendered screen',
  )
  assert((lines.at(-1) ?? '').trim().length > 0, 'Missing bottom action rail on rendered screen')
}

// Both interactive playback and offline capture drive the same dashboard.
export function createDemoPlayer(
  first: Snapshot,
  terminal: Terminal,
  options?: ShowDemoOptions,
  onPauseOrQuit?: () => void,
) {
  const historical = options?.historical === true
  const forceShowFinished = historical ? options?.showFinished === true : true
  const themeMode: ReplayThemeOption = options?.theme ?? DEFAULT_REPLAY_THEME
  const initialTab: InspectorTab = first.tab ?? 'findings'
  let now = first.now
  const app = new ExposureRecordTui({
    state: first.state,
    terminal,
    initialTab,
    initialNarrowPane: initialTab,
    nowMs: () => now,
    reducedMotion: true,
    themeOptions: {
      mode: themeMode,
      ...(options?.truecolor ? { color: 'truecolor' as const } : {}),
    },
    deferShutdownSummary: true,
    actions: onPauseOrQuit ? { onPauseOrQuit } : {},
  })

  function update(frame: Snapshot) {
    now = frame.now
    app.updateState(frame.state)
    if (frame.tab !== undefined) {
      if (app.getActiveTab() !== frame.tab) {
        app.selectPane(frame.tab)
      }
      if (frame.tab === 'result') {
        app.scrollInspectorToStart()
      }
    }
    if (forceShowFinished && !app.isShowingFinishedAgents()) {
      app.toggleShowFinishedAgents()
    }
  }

  if (forceShowFinished && !app.isShowingFinishedAgents()) {
    app.toggleShowFinishedAgents()
  }
  if (initialTab === 'result') {
    app.scrollInspectorToStart()
  }
  app.focusNav()
  return { app, update }
}

export function show(
  frames: readonly Snapshot[],
  terminal: Terminal,
  play: boolean,
  ready?: string,
  options?: ShowDemoOptions,
) {
  const first = play ? frames[0] : frames.at(-1)
  assert(first)
  const historical = options?.historical === true
  let timer: NodeJS.Timeout | undefined
  const { app, update } = createDemoPlayer(first, terminal, options, () => clearTimeout(timer))

  function advance(index: number) {
    const frame = frames[index]
    if (!frame) {
      app.stop(false)
      return
    }
    update(frame)
    timer = setTimeout(advance, frame.durationMs, index + 1)
  }

  try {
    app.start()
    if (ready) {
      if (historical) {
        checkHistoricalFrame(app)
      } else {
        checkFrame(app)
      }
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
      scenario: { type: 'string' },
      'from-run': { type: 'string' },
      frame: { type: 'string' },
      transcript: { type: 'boolean' },
      play: { type: 'boolean' },
      duration: { type: 'string' },
      'max-frames': { type: 'string' },
      tab: { type: 'string' },
      theme: { type: 'string' },
      redact: { type: 'boolean' },
      'show-finished': { type: 'boolean' },
    },
  })

  if (values.play && (values.frame || values.transcript)) {
    throw new Error('--play cannot be combined with --frame or --transcript')
  }

  const themeRaw = values.theme ?? DEFAULT_REPLAY_THEME
  if (!isReplayThemeOption(themeRaw)) {
    throw new Error(`Expected --theme ${REPLAY_THEME_OPTIONS.join(' or ')}`)
  }
  const theme: ReplayThemeOption = themeRaw

  if (values['from-run'] !== undefined) {
    if (values.scenario !== undefined) {
      throw new Error('--from-run cannot be combined with --scenario')
    }
    const fromRun = values['from-run'].trim()
    if (!fromRun) {
      throw new Error('Expected a run ID, directory, or state.db path for --from-run')
    }
    const durationSeconds =
      values.duration !== undefined ? Number(values.duration) : DEFAULT_REPLAY_DURATION_SECONDS
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
      throw new Error('Expected a positive number for --duration')
    }
    const maxFrames =
      values['max-frames'] !== undefined ? Number(values['max-frames']) : DEFAULT_REPLAY_MAX_FRAMES
    if (!Number.isInteger(maxFrames) || maxFrames < 1) {
      throw new Error('Expected a positive integer for --max-frames')
    }
    let tab: ReplayTabOption | undefined
    if (values.tab !== undefined) {
      if (!isReplayTabOption(values.tab)) {
        throw new Error(`Expected --tab ${REPLAY_TAB_OPTIONS.join(', ')}`)
      }
      tab = values.tab
    }
    return {
      mode: 'from-run' as const,
      fromRun,
      durationSeconds,
      maxFrames,
      ...(tab !== undefined ? { tab } : {}),
      theme,
      redact: values.redact === true,
      showFinished: values['show-finished'] === true,
      frame: values.frame,
      transcript: values.transcript,
      play: values.play,
    }
  }

  if (
    values.duration !== undefined ||
    values['max-frames'] !== undefined ||
    values.tab !== undefined ||
    values.redact === true ||
    values['show-finished'] === true
  ) {
    throw new Error(
      '--duration, --max-frames, --tab, --redact, and --show-finished require --from-run',
    )
  }

  const scenarioName = values.scenario ?? 'checkout'
  const scenario = scenarios.find(({ id }) => id === scenarioName)
  if (!scenario) throw new Error(`Unknown scenario ${scenarioName}`)
  if (values.frame !== undefined && !scenario.frames.some(({ id }) => id === values.frame)) {
    throw new Error(`Unknown frame ${values.frame} in ${scenario.id}`)
  }
  return {
    mode: 'scenario' as const,
    scenario,
    frame: values.frame,
    transcript: values.transcript,
    play: values.play,
    theme,
  }
}

if (import.meta.main) {
  const options = parseDemoArgs(process.argv.slice(2))
  if (!options.transcript && !(process.stdin.isTTY && process.stdout.isTTY)) {
    throw new Error('Use a terminal to view the dashboard or pass --transcript for plain text.')
  }

  if (options.mode === 'from-run') {
    const originHome = process.env['SPRAWL_DEMO_ORIGIN_HOME']
    const replayPlan = loadHistoricalRunReplay({
      fromRun: options.fromRun,
      durationSeconds: options.durationSeconds,
      maxFrames: options.maxFrames,
      ...(options.tab !== undefined ? { tab: options.tab } : {}),
      redact: options.redact,
      ...(options.frame !== undefined ? { frameId: options.frame } : {}),
      ...(originHome !== undefined ? { homeDir: originHome } : {}),
    })
    if (options.transcript) {
      const selected = replayPlan.frames.at(-1)
      assert(selected)
      process.stdout.write(formatHistoricalTranscript(replayPlan, selected.state))
    } else {
      show(
        replayPlan.frames,
        new ProcessTerminal(),
        options.play === true,
        process.env['SPRAWL_DEMO_READY'],
        {
          historical: true,
          theme: options.theme,
          showFinished: options.showFinished,
        },
      )
    }
  } else {
    const frames = await loadDemo(options.scenario, options.frame)
    if (options.transcript) {
      const selected = frames.at(-1)
      assert(selected)
      process.stdout.write(transcript(options.scenario, selected.state))
    } else {
      show(frames, new ProcessTerminal(), options.play === true, process.env['SPRAWL_DEMO_READY'], {
        theme: options.theme,
      })
    }
  }
}
