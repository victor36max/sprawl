import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AsyncEventQueue,
  type AgentSessionHandle,
  type AgentTurnEvent,
  type CliDriver,
  type HarnessKind,
} from '@/adapters/driver'
import {
  buildResolvedConfigFromLaunchAction,
  executeLauncherCommand,
  listRecentRuns,
} from '@/cli/launcher'
import { runCli } from '@/cli'
import { loadLauncherConfigDraft, loadRunConfig } from '@/config/index'
import { runCtl } from '@/ctl'
import { resolveRunDirectory, SprawlStore } from '@/store/index'
import {
  createLauncherDraft,
  isResumableRunStatus,
  validateLauncherDraft,
  VirtualTerminal,
} from '@/tui/index'
import { resolveOtaStatePath, writeCliOtaState } from '@/updater/index'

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

function createCompletingDriver(): CliDriver {
  return {
    kind: 'agy',
    async checkAvailable() {
      return { available: true }
    },
    async start(options) {
      const queue = new AsyncEventQueue<AgentTurnEvent>()
      const sessionId = options.resumeSessionId ?? `sess-${options.agentId}`

      const runTurn = async (): Promise<void> => {
        if (options.runDir) {
          await runCtl(['propose-solution', '--summary', 'Verified launcher solution'], {
            env: {
              SPRAWL_DB_PATH: join(options.runDir, 'state.db'),
              SPRAWL_RUN_ID: options.runId,
              SPRAWL_AGENT_ID: options.agentId,
            },
          })
        }
        queue.push({ type: 'text', text: 'Completed launcher task' })
        queue.push({ type: 'turn_complete', sessionId })
      }

      const handle: AgentSessionHandle = {
        pid: undefined,
        get sessionId() {
          return sessionId
        },
        events: () => queue,
        sendTurn: async () => {
          await runTurn()
        },
        stop: async () => {
          queue.close()
        },
      }
      queueMicrotask(() => {
        void runTurn()
      })
      return handle
    },
  }
}

describe('cli/launcher', () => {
  it('discovers recent runs across project and home directories sorted by updatedAt', () => {
    const root = makeTempDir('sprawl-recent-')
    const projectDir = join(root, 'project')
    const homeDir = join(root, 'home')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    const runDir1 = resolveRunDirectory('run-20261230-older', { cwd: projectDir, homeDir })
    const store1 = SprawlStore.openForRunDir(runDir1, {
      clock: () => new Date('2026-12-30T10:00:00.000Z'),
    })
    store1.createRun({
      id: 'run-20261230-older',
      prompt: 'Older numeric run',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: projectDir,
      branchFactor: 2,
      maxDepth: 3,
      maxAgents: 10,
      maxConcurrent: 2,
      verifyCmd: 'echo 1',
      verifyMode: 'numeric',
      verifyDirection: 'max',
    })
    store1.createAgent({
      id: 'a1',
      runId: 'run-20261230-older',
      depth: 1,
      hypothesis: 'H1',
      angle: 'A1',
      profileName: 'agy',
      harness: 'agy',
      status: 'completed',
      workspacePath: projectDir,
    })
    const prop = store1.createProposal({
      id: 'p1',
      runId: 'run-20261230-older',
      agentId: 'a1',
      summary: 'Done',
    })
    store1.recordProposalVerifierResult(prop.id, { exitCode: 0, output: '88.5', score: 88.5 })
    store1.updateRunStatus('run-20261230-older', 'completed')
    store1.close()

    const runDir2 = resolveRunDirectory('run-20261230-newer', {
      cwd: projectDir,
      homeDir,
      scope: 'home',
    })
    const store2 = SprawlStore.openForRunDir(runDir2, {
      clock: () => new Date('2026-12-30T11:55:00.000Z'),
    })
    store2.createRun({
      id: 'run-20261230-newer',
      prompt: 'Newer paused run',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: projectDir,
      branchFactor: 3,
      maxDepth: 2,
      maxAgents: 15,
      maxConcurrent: 4,
    })
    store2.updateRunStatus('run-20261230-newer', 'paused_human')
    store2.close()

    const runs = listRecentRuns({
      cwd: projectDir,
      homeDir,
      nowMs: () => Date.parse('2026-12-30T12:00:00.000Z'),
    })

    expect(runs).toHaveLength(2)
    expect(runs[0]?.id).toBe('run-20261230-newer')
    expect(runs[0]?.status).toBe('paused_human')
    expect(runs[0]?.ageLabel).toBe('5m')

    expect(runs[1]?.id).toBe('run-20261230-older')
    expect(runs[1]?.status).toBe('completed')
    expect(runs[1]?.maxDepthReached).toBe(1)
    expect(runs[1]?.ageLabel).toBe('2h')
  })

  it('auto-saves config on change, inspects a completed run read-only, and launches a run in-place on VirtualTerminal', async () => {
    const root = makeTempDir('sprawl-launcher-e2e-')
    const projectDir = join(root, 'project')
    const homeDir = join(root, 'home')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    // Create a completed run with findings and agent logs to test read-only Inspect
    const runDir = resolveRunDirectory('run-inspect-1', { cwd: projectDir, homeDir })
    const store = SprawlStore.openForRunDir(runDir)
    const created = store.createRun({
      id: 'run-inspect-1',
      prompt: 'Inspectable completed run',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: projectDir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 2,
    })
    store.createAgent({
      id: 'a1',
      runId: 'run-inspect-1',
      depth: 0,
      hypothesis: 'Completed branch',
      angle: 'Analysis',
      profileName: 'agy',
      harness: 'agy',
      status: 'completed',
      workspacePath: projectDir,
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.postChannelMessage({
      runId: 'run-inspect-1',
      channelId: created.channels.findings.id,
      senderAgentId: 'a1',
      senderLabel: 'a1',
      body: 'Found optimal cache layout',
    })
    writeFileSync(
      runDir.agentLogPath('a1'),
      `${JSON.stringify({ timestamp: '2026-12-30T11:00:00.000Z', kind: 'text', text: 'Log output line' })}\n`,
      'utf8',
    )
    store.updateRunStatus('run-inspect-1', 'completed')
    store.close()

    // 1. Test Auto-Save on config edit (no Ctrl+S) -> Switch to Recent Runs -> Inspect -> return -> Quit
    const term1 = new VirtualTerminal({ columns: 140, rows: 34 })
    let launcherCount = 0
    let inspectedScreen = ''

    const res1 = await executeLauncherCommand({
      cwd: projectDir,
      homeDir,
      terminal: term1,
      themeOptions: { color: 'none' },
      detectAvailable: () => ['agy', 'pi'],
      onLauncherCreated: () => {
        launcherCount += 1
        if (launcherCount === 1) {
          queueMicrotask(() => {
            // Edit a setting (Tab -> Max depth down x1 -> Space cycles 3 -> 4) -> auto-persists without Ctrl+S
            term1.sendInput('\t')
            term1.sendInput('\u001b[B')
            term1.sendInput(' ')
            // Switch to Recent Runs via Alt+2 and press 'i' to inspect
            term1.sendInput('\u001b2')
            term1.sendInput('i')
          })
        } else {
          queueMicrotask(() => {
            // Returned to launcher after inspect -> quit via Ctrl+C
            term1.sendInput('\u0003')
          })
        }
      },
      onInspectTuiCreated: (app) => {
        queueMicrotask(() => {
          app.tui.renderNow()
          inspectedScreen = stripTerminalSequences(app.tui.getScreenLines().join('\n'))
          term1.sendInput('q')
        })
      },
    })

    expect(res1.exitCode).toBe(0)
    expect(launcherCount).toBe(2)
    expect(inspectedScreen).toContain('run-inspect-1')
    expect(inspectedScreen).toContain('Found optimal cache layout')
    expect(existsSync(join(projectDir, '.sprawl', 'config.json'))).toBe(true)

    const reloaded = loadRunConfig({
      cwd: projectDir,
      homeDir,
      detectAvailable: () => [],
    })
    expect(reloaded.pool.profiles.map((p) => p.name)).toEqual(['agy', 'pi'])
    expect(reloaded.maxDepth).toBe(4)

    // 2. Test Launching a Run from Launcher via Ctrl+R -> transitions in-place into ExposureRecordTui
    const term2 = new VirtualTerminal({ columns: 140, rows: 34 })
    const driver = createCompletingDriver()
    const drivers = new Map<HarnessKind, CliDriver>([
      ['agy', driver],
      ['pi', driver],
    ])

    writeFileSync(
      join(projectDir, '.sprawl', 'config.json'),
      JSON.stringify({
        branchFactor: 1,
        maxDepth: 1,
        maxAgents: 4,
        maxConcurrent: 2,
        defaultPool: ['agy'],
      }),
      'utf8',
    )

    const launchRes = await executeLauncherCommand({
      cwd: projectDir,
      homeDir,
      terminal: term2,
      themeOptions: { color: 'none' },
      detectAvailable: () => ['agy'],
      drivers,
      watchdog: { intervalMs: 25 },
      runIdFactory: () => 'run-from-launcher',
      onLauncherCreated: () => {
        queueMicrotask(() => {
          term2.clearWrites()
          for (const ch of 'Launch from TUI') {
            term2.sendInput(ch)
          }
          term2.sendInput('\u0012') // Ctrl+R
        })
      },
      onOrchestratorCreated: (orchestrator) => {
        orchestrator.onEvent((event) => {
          if (event.type === 'deliverable_ready') {
            setTimeout(() => {
              term2.sendInput('\t')
              term2.sendInput('q')
            }, 15)
          }
        })
      },
    })

    expect(launchRes.exitCode).toBe(0)
    expect(launchRes.runId).toBe('run-from-launcher')
    expect(launchRes.stdout).toContain('SPRAWL COMPLETE · run-from-launcher')

    // 3. Test Resuming a paused run from Recent Runs via Enter
    const pausedRunDir = resolveRunDirectory('run-paused-resume', { cwd: projectDir, homeDir })
    const pausedStore = SprawlStore.openForRunDir(pausedRunDir)
    pausedStore.createRun({
      id: 'run-paused-resume',
      prompt: 'Resume me from launcher',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: projectDir,
      branchFactor: 1,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    pausedStore.updateRunStatus('run-paused-resume', 'paused_human')
    pausedStore.close()

    const term3 = new VirtualTerminal({ columns: 140, rows: 34 })
    const resumeRes = await executeLauncherCommand({
      cwd: projectDir,
      homeDir,
      terminal: term3,
      initialTab: 'recent-runs',
      themeOptions: { color: 'none' },
      detectAvailable: () => ['agy'],
      drivers,
      watchdog: { intervalMs: 25 },
      onLauncherCreated: () => {
        queueMicrotask(() => {
          // Select first run (newest = run-paused-resume) and press Enter to resume
          term3.sendInput('\r')
        })
      },
      onOrchestratorCreated: (orchestrator) => {
        orchestrator.onEvent((event) => {
          if (event.type === 'deliverable_ready') {
            setTimeout(() => {
              term3.sendInput('\t')
              term3.sendInput('q')
            }, 15)
          }
        })
      },
    })

    expect(resumeRes.exitCode).toBe(0)
    expect(resumeRes.runId).toBe('run-paused-resume')
    expect(resumeRes.stdout).toContain('SPRAWL COMPLETE · run-paused-resume')
  })

  it('respects cleared maxTime and maxCost from Launcher even when persisted in config.json and tolerates legacy keys', () => {
    const root = makeTempDir('sprawl-launcher-clear-')
    const projectDir = join(root, 'project')
    const homeDir = join(root, 'home')
    mkdirSync(join(projectDir, '.sprawl'), { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    // Persist optional fields in project config (including legacy removed keys)
    writeFileSync(
      join(projectDir, '.sprawl', 'config.json'),
      JSON.stringify({
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 10,
        maxConcurrent: 4,
        leadFraming: false,
        verify: './bench.sh',
        verifyMode: 'numeric',
        direction: 'max',
        targetScore: 95,
        maxTime: '30m',
        maxCost: 12,
        defaultPool: ['agy', 'pi'],
        criticProfile: 'pi',
      }),
      'utf8',
    )

    const configDraft = loadLauncherConfigDraft({
      cwd: projectDir,
      homeDir,
      detectAvailable: () => ['agy', 'pi'],
    })
    const initialDraft = createLauncherDraft(configDraft)
    expect(initialDraft.maxTimeRaw).toBe('30m')
    expect(initialDraft.maxCostRaw).toBe('12')

    // User clears maxTime/maxCost and customizes agy effort
    const validated = validateLauncherDraft(
      {
        ...initialDraft,
        prompt: 'Open-ended design without caps',
        maxTimeRaw: '',
        maxCostRaw: '',
        profiles: {
          ...initialDraft.profiles,
          agy: { name: 'agy', harness: 'agy', effort: 'high' },
        },
      },
      { requirePrompt: true },
    )
    expect(validated.ok).toBe(true)
    if (!validated.ok) {
      return
    }

    const resolved = buildResolvedConfigFromLaunchAction(
      {
        kind: 'launch',
        prompt: validated.prompt,
        overrides: validated.overrides,
        configFile: validated.configFile,
        profiles: validated.profiles,
      },
      configDraft,
      () => ['agy', 'pi'],
    )

    expect(resolved.maxTimeMs).toBeUndefined()
    expect(resolved.maxCost).toBeUndefined()
    expect(resolved.profiles['agy']?.effort).toBe('high')
    expect(resolved.pool.profiles.find((p) => p.name === 'agy')?.effort).toBe('high')
  })

  it('preserves non-launcher keys (output, headless) while deleting cleared optional launcher keys and stripping legacy keys on auto-save', async () => {
    const root = makeTempDir('sprawl-launcher-save-merge-')
    const projectDir = join(root, 'project')
    const homeDir = join(root, 'home')
    mkdirSync(join(projectDir, '.sprawl'), { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    const configPath = join(projectDir, '.sprawl', 'config.json')
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          branchFactor: 3,
          maxDepth: 2,
          maxAgents: 12,
          maxConcurrent: 4,
          leadFraming: false,
          verify: './bench.sh',
          verifyMode: 'numeric',
          direction: 'min',
          targetScore: 42,
          maxTime: '30m',
          maxCost: 15,
          criticProfile: 'pi',
          defaultPool: ['agy', 'pi'],
          profiles: {
            agy: { harness: 'agy', model: 'legacy-model' },
          },
          output: './custom-out',
          headless: true,
        },
        null,
        2,
      ),
      'utf8',
    )

    const terminal = new VirtualTerminal({ columns: 140, rows: 34 })
    const res = await executeLauncherCommand({
      cwd: projectDir,
      homeDir,
      terminal,
      themeOptions: { color: 'none' },
      detectAvailable: () => ['agy', 'pi'],
      discoverModels: async () => [],
      onLauncherCreated: () => {
        queueMicrotask(() => {
          // Tab to settings pane
          terminal.sendInput('\t')
          // Index 6: Harness pool -> open, edit agy (index 0), pick (CLI default) to clear model, exit
          for (let i = 0; i < 6; i += 1) {
            terminal.sendInput('\u001b[B')
          }
          terminal.sendInput('\r')
          terminal.sendInput('e')
          terminal.sendInput('\r') // open model picker (cursor starts on current 'legacy-model' at index 2)
          terminal.sendInput('\u001b[A') // (custom model…)
          terminal.sendInput('\u001b[A') // (CLI default)
          terminal.sendInput('\r') // select (CLI default) -> clears model
          terminal.sendInput('\u001b') // back to harness pool list
          terminal.sendInput('\u001b') // exit harness pool submenu
          // Index 7: Max time -> clear
          terminal.sendInput('\u001b[B')
          terminal.sendInput('\r')
          terminal.sendInput('\u0015')
          terminal.sendInput('\r')
          // Index 8: Max cost -> clear (auto-saves automatically without Ctrl+S)
          terminal.sendInput('\u001b[B')
          terminal.sendInput('\r')
          terminal.sendInput('\u0015')
          terminal.sendInput('\r')
          // Quit (Ctrl+C)
          terminal.sendInput('\u0003')
        })
      },
    })

    expect(res.exitCode).toBe(0)
    const rawSaved = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(readFileSync(configPath, 'utf8')))
    expect(rawSaved['output']).toBe('./custom-out')
    expect(rawSaved['headless']).toBe(true)
    expect(rawSaved['leadFraming']).toBeUndefined()
    expect(rawSaved['verify']).toBeUndefined()
    expect(rawSaved['verifyMode']).toBeUndefined()
    expect(rawSaved['direction']).toBeUndefined()
    expect(rawSaved['targetScore']).toBeUndefined()
    expect(rawSaved['maxTime']).toBeUndefined()
    expect(rawSaved['maxCost']).toBeUndefined()
    expect(rawSaved['criticProfile']).toBeUndefined()
    expect(rawSaved['profiles']).toBeUndefined()

    const reloaded = loadRunConfig({
      cwd: projectDir,
      homeDir,
      detectAvailable: () => ['agy', 'pi'],
    })
    expect(reloaded.output).toBe('./custom-out')
    expect(reloaded.headless).toBe(true)
    expect(reloaded.maxTimeMs).toBeUndefined()
    expect(reloaded.maxCost).toBeUndefined()
    expect(reloaded.profiles['agy']).toBeUndefined()
  })

  it('opens inline [f] follow-up on a completed run in Recent Runs and resumes directly with a0', async () => {
    const root = makeTempDir('sprawl-launcher-followup-')
    const projectDir = join(root, 'project')
    const homeDir = join(root, 'home')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    const runDir = resolveRunDirectory('run-completed-followup', { cwd: projectDir, homeDir })
    const store = SprawlStore.openForRunDir(runDir)
    const created = store.createRun({
      id: 'run-completed-followup',
      prompt: 'Initial completed task',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: projectDir,
      branchFactor: 1,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    store.createAgent({
      id: 'a0',
      runId: created.run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Coord',
      profileName: 'agy',
      harness: 'agy',
      status: 'completed',
      cliSessionId: 'sess-launcher-a0',
      workspacePath: join(runDir.runDir, 'sandboxes', 'a0'),
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.updateRunStatus(created.run.id, 'completed')
    store.close()

    const driver = createCompletingDriver()
    const drivers = new Map<HarnessKind, CliDriver>([['agy', driver]])
    const term = new VirtualTerminal({ columns: 140, rows: 34 })

    const result = await executeLauncherCommand({
      cwd: projectDir,
      homeDir,
      terminal: term,
      initialTab: 'recent-runs',
      themeOptions: { color: 'none' },
      detectAvailable: () => ['agy'],
      drivers,
      watchdog: { intervalMs: 25 },
      onLauncherCreated: () => {
        queueMicrotask(() => {
          term.sendInput('f')
          for (const ch of 'add cost sensitivity table') {
            term.sendInput(ch)
          }
          term.sendInput('\r')
        })
      },
      onOrchestratorCreated: (orchestrator) => {
        orchestrator.onEvent((event) => {
          if (event.type === 'deliverable_ready') {
            setTimeout(() => {
              term.sendInput('\t')
              term.sendInput('q')
            }, 25)
          }
        })
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.runId).toBe('run-completed-followup')
    expect(result.stdout).toContain('SPRAWL COMPLETE · run-completed-followup')
  })

  it('adds a second agy profile via VirtualTerminal, picks a discovered model, sets thinking level, and auto-persists without Ctrl+S', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sprawl-launcher-multi-'))
    tempDirs.push(root)
    const projectDir = join(root, 'project')
    const homeDir = join(root, 'home')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    const term = new VirtualTerminal({ columns: 140, rows: 34 })
    const result = await executeLauncherCommand({
      cwd: projectDir,
      homeDir,
      terminal: term,
      themeOptions: { color: 'none' },
      detectAvailable: () => ['agy', 'pi'],
      discoverModels: async (harness) =>
        harness === 'agy'
          ? [
              { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
              { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
            ]
          : [],
      onLauncherCreated: () => {
        setTimeout(() => {
          // Tab to settings -> move to Harness pool (down x6) -> Enter
          term.sendInput('\t')
          for (let i = 0; i < 6; i += 1) {
            term.sendInput('\u001b[B')
          }
          term.sendInput('\r')
          // Add second agy profile: 'a' -> 'agy-opus' -> Enter
          term.sendInput('a')
          for (const ch of 'agy-opus') {
            term.sendInput(ch)
          }
          term.sendInput('\r')
          // Open profile configurator -> wait for async discovery -> pick model -> cycle thinking
          term.sendInput('e')
          setTimeout(() => {
            term.sendInput('\r') // Model Picker
            for (const ch of 'opus') {
              term.sendInput(ch)
            }
            term.sendInput('\r') // select claude-opus-5-5-high
            term.sendInput('\t') // Thinking row
            term.sendInput('\u001b[D') // Left wraps from default -> max
            term.sendInput('\u001b') // back to pool list
            term.sendInput('\u001b') // close HarnessPoolSubmenu (auto-persists immediately!)
            term.sendInput('\u0003') // Ctrl+C Quit
          }, 25)
        }, 10)
      },
    })

    expect(result.exitCode).toBe(0)
    const reloaded = loadRunConfig({
      cwd: projectDir,
      homeDir,
      detectAvailable: () => ['agy', 'pi'],
    })
    expect(reloaded.pool.profiles.map((p) => p.name)).toEqual(['agy', 'pi', 'agy-opus'])
    expect(reloaded.profiles['agy-opus']).toEqual({
      name: 'agy-opus',
      harness: 'agy',
      model: 'claude-opus-5-5-high',
      effort: 'max',
    })
  })

  it('passes --theme override through runCli to Launcher and auto-persists Theme toggles globally to ~/.sprawl/config.json without creating project config', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sprawl-launcher-theme-'))
    tempDirs.push(root)
    const projectDir = join(root, 'project')
    const otherProjectDir = join(root, 'other-project')
    const homeDir = join(root, 'home')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(otherProjectDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    const term = new VirtualTerminal({ columns: 140, rows: 34 })
    let seenAppearance: string | undefined
    let seenPreference: string | undefined
    const res = await runCli(['--theme', 'light'], {
      cwd: projectDir,
      homeDir,
      terminal: term,
      themeOptions: { color: 'truecolor', disableTerminalColorQuery: true },
      detectAvailable: () => ['agy'],
      onLauncherCreated: (launcher) => {
        seenAppearance = launcher.getThemeAppearance()
        seenPreference = launcher.getThemePreference()
        setTimeout(() => {
          // Tab to settings -> move down x10 to Theme -> toggle light -> auto -> dark (auto-saves globally!)
          term.sendInput('\t')
          for (let i = 0; i < 10; i += 1) {
            term.sendInput('\u001b[B')
          }
          term.sendInput(' ') // light -> auto
          term.sendInput(' ') // auto -> dark
          term.sendInput('\u0003') // Ctrl+C Quit (no Ctrl+S needed)
        }, 10)
      },
    })

    expect(res.exitCode).toBe(0)
    expect(seenAppearance).toBe('light')
    expect(seenPreference).toBe('light')
    // Project .sprawl/config.json was NOT created by toggling theme
    expect(existsSync(join(projectDir, '.sprawl', 'config.json'))).toBe(false)
    // Global ~/.sprawl/config.json stores theme: 'dark' and applies across directories
    const globalRaw = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(readFileSync(join(homeDir, '.sprawl', 'config.json'), 'utf8')))
    expect(globalRaw['theme']).toBe('dark')
    const savedInOtherDir = loadRunConfig({
      cwd: otherProjectDir,
      homeDir,
      detectAvailable: () => ['agy'],
    })
    expect(savedInOtherDir.theme).toBe('dark')
  })

  it('returns to Launcher after completion ([n]), preserves live theme changes, lists finished run in Recent Runs, launches a second run, and maintains clean terminal/listener hygiene', async () => {
    const root = makeTempDir('sprawl-launcher-loop-post-')
    const projectDir = join(root, 'project')
    const homeDir = join(root, 'home')
    mkdirSync(join(projectDir, '.sprawl'), { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    writeFileSync(
      join(projectDir, '.sprawl', 'config.json'),
      JSON.stringify({
        branchFactor: 1,
        maxDepth: 1,
        maxAgents: 4,
        maxConcurrent: 2,
        defaultPool: ['agy'],
      }),
      'utf8',
    )

    const driver = createCompletingDriver()
    const drivers = new Map<HarnessKind, CliDriver>([['agy', driver]])
    const term = new VirtualTerminal({ columns: 140, rows: 34 })

    let startCalls = 0
    let stopCalls = 0
    const origStart = term.start.bind(term)
    const origStop = term.stop.bind(term)
    term.start = (onInput, onResize) => {
      startCalls += 1
      origStart(onInput, onResize)
    }
    term.stop = () => {
      stopCalls += 1
      origStop()
    }

    const exitListenersBefore = process.listenerCount('exit')
    const runIds = ['run-loop-first', 'run-loop-second']
    let runIndex = 0
    let launcherIterations = 0
    const launcherThemes: Array<{ pref: string; appearance: string }> = []
    const launcherActiveTabs: string[] = []
    const recentRunsAtIteration: string[][] = []
    const capturedPrompts: string[] = []

    const res = await executeLauncherCommand({
      cwd: projectDir,
      homeDir,
      terminal: term,
      themeOptions: { color: 'truecolor', mode: 'dark', disableTerminalColorQuery: true },
      detectAvailable: () => ['agy'],
      drivers,
      watchdog: { intervalMs: 25 },
      runIdFactory: () => runIds[runIndex++] ?? `run-extra-${String(runIndex)}`,
      onLauncherCreated: (launcher) => {
        launcherIterations += 1
        const currentIteration = launcherIterations
        launcherThemes.push({
          pref: launcher.getThemePreference(),
          appearance: launcher.getThemeAppearance(),
        })
        launcherActiveTabs.push(launcher.getActiveTab())
        recentRunsAtIteration.push(listRecentRuns({ cwd: projectDir, homeDir }).map((r) => r.id))

        if (currentIteration === 1) {
          queueMicrotask(() => {
            for (const ch of 'First launcher prompt') {
              term.sendInput(ch)
            }
            term.sendInput('\u0012') // Ctrl+R Launch run 1
          })
        } else if (currentIteration === 2) {
          queueMicrotask(() => {
            // Confirm no duplicate keystrokes when typing second prompt after returning from Run 1
            for (const ch of 'Second prompt clean') {
              term.sendInput(ch)
            }
            term.sendInput('\u0012') // Ctrl+R Launch run 2
          })
        }
      },
      onOrchestratorCreated: (orchestrator) => {
        const idx = runIndex
        orchestrator.onEvent((event) => {
          if (event.type === 'run_started') {
            capturedPrompts.push(event.run.prompt)
          }
          if (event.type === 'deliverable_ready') {
            setTimeout(() => {
              if (idx === 1) {
                // Switch to Nav mode, toggle theme from dark -> light in live Settings overlay before returning to Launcher
                term.sendInput('\t')
                term.sendInput('c')
                for (let i = 0; i < 5; i += 1) {
                  term.sendInput('\u001b[B')
                }
                term.sendInput(' ') // dark -> light
                term.sendInput('\u001b') // close settings
                term.sendInput('n') // [n] Launcher
              } else {
                // Run 2 delivered -> switch to Nav mode and press 'q' to exit cleanly with preserved summary
                term.sendInput('\t')
                term.sendInput('q')
              }
            }, 25)
          }
        })
      },
    })

    expect(res.exitCode).toBe(0)
    expect(res.runId).toBe('run-loop-second')
    expect(res.stdout).toContain('SPRAWL COMPLETE · run-loop-second')
    expect(launcherIterations).toBe(2)
    expect(launcherActiveTabs).toEqual(['new-run', 'new-run'])
    expect(launcherThemes).toEqual([
      { pref: 'dark', appearance: 'dark' },
      { pref: 'light', appearance: 'light' },
    ])
    expect(recentRunsAtIteration[0]).toEqual([])
    expect(recentRunsAtIteration[1]).toEqual(['run-loop-first'])
    expect(capturedPrompts).toEqual(['First launcher prompt', 'Second prompt clean'])

    // Verify terminal hygiene across Launcher -> Run 1 -> Launcher -> Run 2 -> Exit
    expect(term.isStarted).toBe(false)
    expect(startCalls).toBe(4) // Launcher1, Run1, Launcher2, Run2
    expect(stopCalls).toBe(4)
    expect(process.listenerCount('exit')).toBe(exitListenersBefore)

    const output = term.getCombinedOutput()
    const altEnterCount = output.split('\u001b[?1049h').length - 1
    const altExitCount = output.split('\u001b[?1049l').length - 1
    const mouseEnableCount = output.split('\u001b[?1000h').length - 1
    const mouseDisableCount = output.split('\u001b[?1000l').length - 1
    expect(altEnterCount).toBe(4)
    expect(altExitCount).toBe(4)
    expect(mouseEnableCount).toBe(4)
    expect(mouseDisableCount).toBe(4)
  })

  it('pauses an active run on [n] -> [y] confirmation (keeping run resumable in Recent Runs) and ignores [n] -> [Esc] cancellation, then resumes and returns to Launcher', async () => {
    const root = makeTempDir('sprawl-launcher-midrun-')
    const projectDir = join(root, 'project')
    const homeDir = join(root, 'home')
    mkdirSync(join(projectDir, '.sprawl'), { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    writeFileSync(
      join(projectDir, '.sprawl', 'config.json'),
      JSON.stringify({
        branchFactor: 1,
        maxDepth: 1,
        maxAgents: 4,
        maxConcurrent: 2,
        defaultPool: ['agy'],
      }),
      'utf8',
    )

    // First attempt stays running until paused; resumed attempt completes cleanly.
    let startAttempt = 0
    const controllableDriver: CliDriver = {
      kind: 'agy',
      async checkAvailable() {
        return { available: true }
      },
      async start(options) {
        startAttempt += 1
        const attempt = startAttempt
        const queue = new AsyncEventQueue<AgentTurnEvent>()
        const sessionId = options.resumeSessionId ?? `sess-mid-${options.agentId}`

        const finishTurn = async (): Promise<void> => {
          if (options.runDir) {
            await runCtl(['propose-solution', '--summary', 'Completed after resume'], {
              env: {
                SPRAWL_DB_PATH: join(options.runDir, 'state.db'),
                SPRAWL_RUN_ID: options.runId,
                SPRAWL_AGENT_ID: options.agentId,
              },
            })
          }
          queue.push({ type: 'text', text: 'Finished resumed run' })
          queue.push({ type: 'turn_complete', sessionId })
        }

        const handle: AgentSessionHandle = {
          pid: undefined,
          get sessionId() {
            return sessionId
          },
          events: () => queue,
          sendTurn: async () => {
            await finishTurn()
          },
          stop: async () => {
            queue.close()
          },
        }

        if (attempt === 1) {
          queueMicrotask(() => {
            queue.push({ type: 'text', text: 'Working on active branch…' })
          })
        } else {
          queueMicrotask(() => {
            void finishTurn()
          })
        }
        return handle
      },
    }

    const term = new VirtualTerminal({ columns: 140, rows: 34 })
    const drivers = new Map<HarnessKind, CliDriver>([['agy', controllableDriver]])
    let launcherCount = 0
    let midRunTuiCount = 0
    let sawConfirmCancelled = false
    let sawPausedRunInRecent = false
    let sawCompletedRunInRecent = false

    const res = await executeLauncherCommand({
      cwd: projectDir,
      homeDir,
      terminal: term,
      themeOptions: { color: 'none' },
      detectAvailable: () => ['agy'],
      drivers,
      watchdog: { intervalMs: 25 },
      runIdFactory: () => 'run-midrun-pause',
      onLauncherCreated: (launcher) => {
        launcherCount += 1
        const iter = launcherCount
        const recent = listRecentRuns({ cwd: projectDir, homeDir })

        if (iter === 1) {
          queueMicrotask(() => {
            for (const ch of 'Long running task') {
              term.sendInput(ch)
            }
            term.sendInput('\u0012') // Ctrl+R Launch
          })
        } else if (iter === 2) {
          expect(launcher.getActiveTab()).toBe('new-run')
          const pausedEntry = recent.find((r) => r.id === 'run-midrun-pause')
          sawPausedRunInRecent =
            pausedEntry !== undefined && isResumableRunStatus(pausedEntry.status)
          queueMicrotask(() => {
            // Switch to Recent Runs (Alt+2) and press Enter to resume the paused run
            term.sendInput('\u001b2')
            term.sendInput('\r')
          })
        } else if (iter === 3) {
          expect(launcher.getActiveTab()).toBe('new-run')
          const resumedEntry = recent.find((r) => r.id === 'run-midrun-pause')
          sawCompletedRunInRecent = resumedEntry !== undefined
          queueMicrotask(() => {
            term.sendInput('\u0003') // Ctrl+C Quit Launcher cleanly
          })
        }
      },
      onTuiCreated: (bridge) => {
        midRunTuiCount += 1
        const runNum = midRunTuiCount
        if (runNum === 1) {
          // Wait for worker to be running, switch to Nav mode, then test n -> Esc (cancel) followed by n -> y (confirm pause & return)
          const waitForRunning = (): void => {
            if (bridge.app.getState().agents.some((a) => a.status === 'running')) {
              term.sendInput('\t')
              term.sendInput('n')
              expect(bridge.app.isReturnConfirmOpen()).toBe(true)
              term.sendInput('\u001b') // cancel -> run continues uninterrupted
              expect(bridge.app.isReturnConfirmOpen()).toBe(false)
              expect(bridge.getNavigationAction()).toBeNull()
              sawConfirmCancelled = true

              // Now confirm pause & return to Launcher
              term.sendInput('n')
              expect(bridge.app.isReturnConfirmOpen()).toBe(true)
              term.sendInput('y')
              return
            }
            setTimeout(waitForRunning, 15)
          }
          setTimeout(waitForRunning, 15)
        }
      },
      onOrchestratorCreated: (orchestrator) => {
        if (midRunTuiCount >= 1) {
          orchestrator.onEvent((event) => {
            if (event.type === 'deliverable_ready') {
              setTimeout(() => {
                // Return to Launcher after resumed run delivers its solution
                term.sendInput('\t')
                term.sendInput('n')
              }, 25)
            }
          })
        }
      },
    })

    expect(res.exitCode).toBe(0)
    expect(sawConfirmCancelled).toBe(true)
    expect(sawPausedRunInRecent).toBe(true)
    expect(sawCompletedRunInRecent).toBe(true)
    expect(launcherCount).toBe(3)
    expect(term.isStarted).toBe(false)
  })

  it('transitions from a direct runCli("run") invocation to Launcher on [n] and exits cleanly', async () => {
    const root = makeTempDir('sprawl-direct-return-')
    const projectDir = join(root, 'project')
    const homeDir = join(root, 'home')
    mkdirSync(join(projectDir, '.sprawl'), { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    writeFileSync(
      join(projectDir, '.sprawl', 'config.json'),
      JSON.stringify({
        branchFactor: 1,
        maxDepth: 1,
        maxAgents: 4,
        maxConcurrent: 2,
        defaultPool: ['agy'],
      }),
      'utf8',
    )

    const term = new VirtualTerminal({ columns: 140, rows: 34 })
    const driver = createCompletingDriver()
    const drivers = new Map<HarnessKind, CliDriver>([['agy', driver]])
    let reachedLauncher = false

    const res = await runCli(['run', 'Direct CLI run then return'], {
      cwd: projectDir,
      homeDir,
      terminal: term,
      themeOptions: { color: 'none' },
      detectAvailable: () => ['agy'],
      drivers,
      watchdog: { intervalMs: 25 },
      runIdFactory: () => 'run-direct-return',
      onOrchestratorCreated: (orchestrator) => {
        orchestrator.onEvent((event) => {
          if (event.type === 'deliverable_ready') {
            setTimeout(() => {
              term.sendInput('\t')
              term.sendInput('n') // Return directly from direct run into Launcher
            }, 25)
          }
        })
      },
      onLauncherCreated: (launcher) => {
        reachedLauncher = true
        expect(launcher.getActiveTab()).toBe('new-run')
        expect(listRecentRuns({ cwd: projectDir, homeDir }).map((r) => r.id)).toContain(
          'run-direct-return',
        )
        queueMicrotask(() => {
          term.sendInput('\u0003') // Quit Launcher cleanly
        })
      },
    })

    expect(res.exitCode).toBe(0)
    expect(reachedLauncher).toBe(true)
    expect(term.isStarted).toBe(false)
  })

  it('loops back to Launcher prompt screen after pressing [n] on a completed follow-up launched from Recent Runs', async () => {
    const root = makeTempDir('sprawl-launcher-followup-return-')
    const projectDir = join(root, 'project')
    const homeDir = join(root, 'home')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    const runDir = resolveRunDirectory('run-followup-return', { cwd: projectDir, homeDir })
    const store = SprawlStore.openForRunDir(runDir)
    const created = store.createRun({
      id: 'run-followup-return',
      prompt: 'Initial completed task',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: projectDir,
      branchFactor: 1,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    store.createAgent({
      id: 'a0',
      runId: created.run.id,
      depth: 0,
      hypothesis: 'Lead',
      angle: 'Coord',
      profileName: 'agy',
      harness: 'agy',
      status: 'completed',
      cliSessionId: 'sess-followup-return-a0',
      workspacePath: join(runDir.runDir, 'sandboxes', 'a0'),
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.updateRunStatus(created.run.id, 'completed')
    store.close()

    const driver = createCompletingDriver()
    const drivers = new Map<HarnessKind, CliDriver>([['agy', driver]])
    const term = new VirtualTerminal({ columns: 140, rows: 34 })
    let launcherCount = 0

    const result = await executeLauncherCommand({
      cwd: projectDir,
      homeDir,
      terminal: term,
      initialTab: 'recent-runs',
      themeOptions: { color: 'none' },
      detectAvailable: () => ['agy'],
      drivers,
      watchdog: { intervalMs: 25 },
      onLauncherCreated: (launcher) => {
        launcherCount += 1
        if (launcherCount === 1) {
          queueMicrotask(() => {
            term.sendInput('f')
            for (const ch of 'refine conclusion') {
              term.sendInput(ch)
            }
            term.sendInput('\r')
          })
        } else {
          expect(launcher.getActiveTab()).toBe('new-run')
          queueMicrotask(() => {
            term.sendInput('\u0003') // Quit Launcher cleanly after returning
          })
        }
      },
      onOrchestratorCreated: (orchestrator) => {
        orchestrator.onEvent((event) => {
          if (event.type === 'deliverable_ready') {
            setTimeout(() => {
              term.sendInput('\t')
              term.sendInput('n') // Return to Launcher after follow-up delivers
            }, 25)
          }
        })
      },
    })

    expect(result.exitCode).toBe(0)
    expect(launcherCount).toBe(2)
    expect(term.isStarted).toBe(false)
  })

  it('auto-persists split global theme + project run config across Launcher -> Run -> [n] Launcher reload and full process restart while clearing stale project theme', async () => {
    const root = makeTempDir('sprawl-launcher-roundtrip-persist-')
    const projectDir = join(root, 'project')
    const otherProjectDir = join(root, 'other-project')
    const homeDir = join(root, 'home')
    mkdirSync(join(projectDir, '.sprawl'), { recursive: true })
    mkdirSync(otherProjectDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    // Seed project .sprawl/config.json with a stale theme key to confirm theme change clears it
    writeFileSync(
      join(projectDir, '.sprawl', 'config.json'),
      JSON.stringify({
        branchFactor: 2,
        maxDepth: 1,
        maxAgents: 6,
        maxConcurrent: 2,
        defaultPool: ['agy'],
        theme: 'dark',
      }),
      'utf8',
    )

    const driver = createCompletingDriver()
    const drivers = new Map<HarnessKind, CliDriver>([
      ['agy', driver],
      ['pi', driver],
    ])
    const term = new VirtualTerminal({ columns: 140, rows: 34 })
    let launcherCount = 0
    let reloadedDraftAfterReturn:
      | {
          branchFactor: number
          maxDepth: number
          theme: string
          activePool: readonly string[]
        }
      | undefined

    const res = await executeLauncherCommand({
      cwd: projectDir,
      homeDir,
      terminal: term,
      themeOptions: { color: 'truecolor', disableTerminalColorQuery: true },
      detectAvailable: () => ['agy', 'pi'],
      drivers,
      watchdog: { intervalMs: 25 },
      runIdFactory: () => 'run-persist-rt-1',
      onLauncherCreated: (launcher) => {
        launcherCount += 1
        if (launcherCount === 1) {
          queueMicrotask(() => {
            // Type prompt
            for (const ch of 'Verify auto-persisted launch config') {
              term.sendInput(ch)
            }
            // Tab to settings: change Max Branch (2 -> 1), bump Max depth (1 -> 2),
            // and toggle Theme (dark -> light) — NO Ctrl+S!
            term.sendInput('\t')
            term.sendInput('\r') // Max Branch submenu
            term.sendInput('\u0015')
            term.sendInput('1')
            term.sendInput('\r')
            term.sendInput('\u001b[B') // Max depth (index 1)
            term.sendInput(' ') // 1 -> 2
            // Move down x9 from index 1 (Max depth) to index 10 (Theme)
            for (let i = 0; i < 9; i += 1) {
              term.sendInput('\u001b[B')
            }
            term.sendInput(' ') // dark -> light (auto-persists globally + clears stale project theme)
            // Launch immediately via Ctrl+R
            term.sendInput('\u0012')
          })
        } else {
          // Returned to Launcher via [n]: verify every single setting was retained seamlessly!
          const d = launcher.configurator.getDraft()
          reloadedDraftAfterReturn = {
            branchFactor: d.branchFactor,
            maxDepth: d.maxDepth,
            theme: d.theme,
            activePool: d.activePool,
          }
          queueMicrotask(() => {
            term.sendInput('\u0003') // Quit cleanly
          })
        }
      },
      onOrchestratorCreated: (orchestrator) => {
        orchestrator.onEvent((event) => {
          if (event.type === 'deliverable_ready') {
            setTimeout(() => {
              term.sendInput('\t')
              term.sendInput('n') // Return to Launcher after run delivers
            }, 25)
          }
        })
      },
    })

    expect(res.exitCode).toBe(0)
    expect(launcherCount).toBe(2)
    expect(reloadedDraftAfterReturn).toEqual({
      branchFactor: 1,
      maxDepth: 2,
      theme: 'light',
      activePool: ['agy'],
    })

    // Disk check: project .sprawl/config.json has run config and ZERO theme key
    const projectRaw = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(readFileSync(join(projectDir, '.sprawl', 'config.json'), 'utf8')))
    expect(projectRaw['branchFactor']).toBe(1)
    expect(projectRaw['maxDepth']).toBe(2)
    expect(projectRaw['theme']).toBeUndefined()

    // Global ~/.sprawl/config.json holds theme: 'light' and survives restart in another directory
    const globalRaw = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(readFileSync(join(homeDir, '.sprawl', 'config.json'), 'utf8')))
    expect(globalRaw['theme']).toBe('light')

    const freshReloadSameProject = loadRunConfig({
      cwd: projectDir,
      homeDir,
      detectAvailable: () => ['agy', 'pi'],
    })
    expect(freshReloadSameProject.branchFactor).toBe(1)
    expect(freshReloadSameProject.maxDepth).toBe(2)
    expect(freshReloadSameProject.theme).toBe('light')

    const freshReloadOtherProject = loadRunConfig({
      cwd: otherProjectDir,
      homeDir,
      detectAvailable: () => ['agy', 'pi'],
    })
    expect(freshReloadOtherProject.theme).toBe('light')
  })

  it('surfaces post-Enter fatal launch errors cleanly on stderr instead of crashing silently', async () => {
    const root = makeTempDir('sprawl-launcher-fatal-')
    const projectDir = join(root, 'project')
    const homeDir = join(root, 'home')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    // Block both project and home `.sprawl/runs` with regular files so SprawlStore.openForRunDir
    // fails right after pressing Enter (even after auto-saving project `.sprawl/config.json`).
    mkdirSync(join(projectDir, '.sprawl'), { recursive: true })
    writeFileSync(join(projectDir, '.sprawl', 'runs'), 'blocking file\n', 'utf8')
    mkdirSync(join(homeDir, '.sprawl'), { recursive: true })
    writeFileSync(join(homeDir, '.sprawl', 'runs'), 'blocking file\n', 'utf8')

    const term = new VirtualTerminal({ columns: 110, rows: 34 })
    const res = await executeLauncherCommand({
      cwd: projectDir,
      homeDir,
      terminal: term,
      detectAvailable: () => ['agy'],
      discoverModels: async () => [],
      runIdFactory: () => 'run-fatal-launch-1',
      onLauncherCreated: () => {
        queueMicrotask(() => {
          for (const ch of 'Trigger post-Enter launch error') {
            term.sendInput(ch)
          }
          term.sendInput('\r')
        })
      },
    })

    expect(res.exitCode).toBe(1)
    expect(res.stderr.trim().length).toBeGreaterThan(0)
  })

  it('reloads updated sprawl executable from Launcher on U when update is staged and propagates child exit code', async () => {
    const root = makeTempDir('sprawl-launcher-reload-')
    const projectDir = join(root, 'project')
    const homeDir = join(root, 'home')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    const standaloneStatePath = resolveOtaStatePath(
      { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      { homeDir },
    )!
    writeCliOtaState(standaloneStatePath, {
      checkedAt: Date.now(),
      status: 'updated',
      latestVersion: '9.9.9',
      reason: null,
    })

    const relaunchCalls: Array<{
      readonly args: readonly string[]
      readonly cwd?: string
      readonly channelInfo?: { readonly channel: string; readonly binaryPath?: string }
    }> = []
    const term = new VirtualTerminal({ columns: 120, rows: 34 })
    const res = await executeLauncherCommand({
      cwd: projectDir,
      homeDir,
      terminal: term,
      detectAvailable: () => ['agy'],
      discoverModels: async () => [],
      env: { SPRAWL_NO_AUTO_UPDATE: '1' },
      updateChannelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      relaunchExecutable: async (args, opts) => {
        relaunchCalls.push({
          args,
          ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
          ...(opts?.channelInfo !== undefined ? { channelInfo: opts.channelInfo } : {}),
        })
        return 42
      },
      onLauncherCreated: () => {
        queueMicrotask(() => {
          term.sendInput('\t') // leave prompt input -> settings focus
          term.sendInput('U') // trigger immediate one-key reload
        })
      },
    })

    expect(res.exitCode).toBe(42)
    expect(res.navigationAction).toBe('reload')
    expect(relaunchCalls).toEqual([
      {
        args: [],
        cwd: projectDir,
        channelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      },
    ])

    // Non-updatable channel (dev) ignores standalone staged state so U does not relaunch
    const devRelaunchCalls: Array<readonly string[]> = []
    const devTerm = new VirtualTerminal({ columns: 120, rows: 34 })
    const devRes = await executeLauncherCommand({
      cwd: projectDir,
      homeDir,
      terminal: devTerm,
      detectAvailable: () => ['agy'],
      discoverModels: async () => [],
      env: { SPRAWL_NO_AUTO_UPDATE: '1' },
      updateChannelInfo: { channel: 'dev' },
      relaunchExecutable: async (args) => {
        devRelaunchCalls.push(args)
        return 99
      },
      onLauncherCreated: () => {
        queueMicrotask(() => {
          devTerm.sendInput('\t')
          devTerm.sendInput('U') // must be ignored on dev channel
          devTerm.sendInput('\u0003') // Ctrl+C quit cleanly
        })
      },
    })
    expect(devRes.exitCode).toBe(0)
    expect(devRelaunchCalls).toEqual([])
  })

  it('preserves startup standalone channelInfo when navigating Launcher -> Resume -> U reload even after post-swap detection degrades', async () => {
    const root = makeTempDir('sprawl-launcher-resume-ota-')
    const projectDir = join(root, 'project')
    const homeDir = join(root, 'home')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    const standaloneStatePath = resolveOtaStatePath(
      { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      { homeDir },
    )!
    writeCliOtaState(standaloneStatePath, {
      checkedAt: Date.now(),
      status: 'updated',
      latestVersion: '9.9.9',
      reason: null,
    })

    const pausedRunDir = resolveRunDirectory('run-paused-ota-reload', { cwd: projectDir, homeDir })
    const pausedStore = SprawlStore.openForRunDir(pausedRunDir)
    pausedStore.createRun({
      id: 'run-paused-ota-reload',
      prompt: 'Paused run reloaded after OTA swap',
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      rootPath: projectDir,
      branchFactor: 1,
      maxDepth: 1,
      maxAgents: 4,
      maxConcurrent: 2,
    })
    pausedStore.updateRunStatus('run-paused-ota-reload', 'paused_human')
    pausedStore.close()

    let detectCalls = 0
    const relaunchCalls: Array<{
      readonly args: readonly string[]
      readonly cwd?: string
      readonly channelInfo?: { readonly channel: string; readonly binaryPath?: string }
    }> = []

    const driver = createCompletingDriver()
    const drivers = new Map<HarnessKind, CliDriver>([['agy', driver]])
    const term = new VirtualTerminal({ columns: 140, rows: 34 })

    const res = await executeLauncherCommand({
      cwd: projectDir,
      homeDir,
      terminal: term,
      initialTab: 'recent-runs',
      themeOptions: { color: 'none' },
      detectAvailable: () => ['agy'],
      drivers,
      watchdog: { intervalMs: 25 },
      env: { SPRAWL_NO_AUTO_UPDATE: '1' },
      detectUpdateChannel: () => {
        detectCalls += 1
        return detectCalls === 1
          ? { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' }
          : { channel: 'unknown', reason: 'Simulated deleted Linux /proc/self/exe after swap' }
      },
      relaunchExecutable: async (args, opts) => {
        relaunchCalls.push({
          args,
          ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
          ...(opts?.channelInfo !== undefined ? { channelInfo: opts.channelInfo } : {}),
        })
        return 7
      },
      onLauncherCreated: () => {
        queueMicrotask(() => {
          term.sendInput('\r') // Resume paused run from Recent Runs
        })
      },
      onOrchestratorCreated: (orchestrator) => {
        orchestrator.onEvent((event) => {
          if (event.type === 'deliverable_ready') {
            setTimeout(() => {
              term.sendInput('\t') // Nav mode
              term.sendInput('U') // Reload updated executable
            }, 25)
          }
        })
      },
    })

    expect(res.exitCode).toBe(7)
    expect(res.navigationAction).toBe('reload')
    expect(detectCalls).toBe(1)
    expect(relaunchCalls).toEqual([
      {
        args: ['resume', 'run-paused-ota-reload'],
        cwd: projectDir,
        channelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      },
    ])
  })

  it('preserves startup standalone channelInfo across direct runCli("run") -> [n] Launcher return -> U reload', async () => {
    const root = makeTempDir('sprawl-direct-return-ota-')
    const projectDir = join(root, 'project')
    const homeDir = join(root, 'home')
    mkdirSync(join(projectDir, '.sprawl'), { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    writeFileSync(
      join(projectDir, '.sprawl', 'config.json'),
      JSON.stringify({
        branchFactor: 1,
        maxDepth: 1,
        maxAgents: 4,
        maxConcurrent: 2,
        defaultPool: ['agy'],
      }),
      'utf8',
    )

    const standaloneStatePath = resolveOtaStatePath(
      { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      { homeDir },
    )!
    writeCliOtaState(standaloneStatePath, {
      checkedAt: Date.now(),
      status: 'updated',
      latestVersion: '9.9.9',
      reason: null,
    })

    let detectCalls = 0
    const relaunchCalls: Array<{
      readonly args: readonly string[]
      readonly cwd?: string
      readonly channelInfo?: { readonly channel: string; readonly binaryPath?: string }
    }> = []

    const term = new VirtualTerminal({ columns: 140, rows: 34 })
    const driver = createCompletingDriver()
    const drivers = new Map<HarnessKind, CliDriver>([['agy', driver]])

    const res = await runCli(['run', 'Direct CLI run then return and reload'], {
      cwd: projectDir,
      homeDir,
      terminal: term,
      themeOptions: { color: 'none' },
      detectAvailable: () => ['agy'],
      drivers,
      watchdog: { intervalMs: 25 },
      runIdFactory: () => 'run-direct-ota-return',
      env: { SPRAWL_NO_AUTO_UPDATE: '1' },
      detectUpdateChannel: () => {
        detectCalls += 1
        return detectCalls === 1
          ? { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' }
          : { channel: 'unknown', reason: 'Simulated deleted Linux /proc/self/exe after swap' }
      },
      relaunchExecutable: async (args, opts) => {
        relaunchCalls.push({
          args,
          ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
          ...(opts?.channelInfo !== undefined ? { channelInfo: opts.channelInfo } : {}),
        })
        return 19
      },
      onOrchestratorCreated: (orchestrator) => {
        orchestrator.onEvent((event) => {
          if (event.type === 'deliverable_ready') {
            setTimeout(() => {
              term.sendInput('\t')
              term.sendInput('n') // Return to Launcher after run delivers
            }, 25)
          }
        })
      },
      onLauncherCreated: () => {
        queueMicrotask(() => {
          term.sendInput('\t') // Leave prompt focus
          term.sendInput('U') // Reload updated executable from Launcher
        })
      },
    })

    expect(res.exitCode).toBe(19)
    expect(detectCalls).toBe(1)
    expect(relaunchCalls).toEqual([
      {
        args: [],
        cwd: projectDir,
        channelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      },
    ])
  })
})
