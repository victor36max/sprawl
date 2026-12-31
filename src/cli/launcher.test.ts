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
import { createLauncherDraft, validateLauncherDraft, VirtualTerminal } from '@/tui/index'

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
    expect(runs[1]?.bestScore).toBe(88.5)
    expect(runs[1]?.maxDepthReached).toBe(1)
    expect(runs[1]?.ageLabel).toBe('2h')
  })

  it('saves defaults via Ctrl+S, inspects a completed run read-only, and launches a run in-place on VirtualTerminal', async () => {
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

    // 1. Test Save Defaults (Ctrl+S) -> Switch to Recent Runs -> Inspect -> return -> Quit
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
            // Save defaults via Ctrl+S
            term1.sendInput('\u0013')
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

    // 2. Test Launching a Run from Launcher via Ctrl+R -> transitions in-place into ExposureRecordTui
    const term2 = new VirtualTerminal({ columns: 140, rows: 34 })
    const driver = createCompletingDriver()
    const drivers = new Map<HarnessKind, CliDriver>([
      ['agy', driver],
      ['pi', driver],
    ])
    const passScript = join(projectDir, 'pass.js')
    writeFileSync(passScript, 'process.exit(0)\n', 'utf8')

    // Pre-configure pass-fail verifier in project config so launched run finishes deterministically
    writeFileSync(
      join(projectDir, '.sprawl', 'config.json'),
      JSON.stringify({
        branchFactor: 1,
        maxDepth: 1,
        maxAgents: 4,
        maxConcurrent: 2,
        verify: `"${process.execPath}" "${passScript}"`,
        verifyMode: 'pass-fail',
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
          if (event.type === 'run_finished') {
            setTimeout(() => {
              term2.sendInput('q')
            }, 15)
          }
        })
      },
    })

    expect(launchRes.exitCode).toBe(0)
    expect(launchRes.runId).toBe('run-from-launcher')
    expect(launchRes.orchestratorResult?.outcome).toBe('solved')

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
      verifyCmd: `"${process.execPath}" "${passScript}"`,
      verifyMode: 'pass-fail',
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
          if (event.type === 'run_finished') {
            setTimeout(() => {
              term3.sendInput('q')
            }, 15)
          }
        })
      },
    })

    expect(resumeRes.exitCode).toBe(0)
    expect(resumeRes.runId).toBe('run-paused-resume')
    expect(resumeRes.orchestratorResult?.outcome).toBe('solved')
  })

  it('respects cleared verify, targetScore, maxTime, maxCost, and criticProfile from Launcher even when persisted in config.json', () => {
    const root = makeTempDir('sprawl-launcher-clear-')
    const projectDir = join(root, 'project')
    const homeDir = join(root, 'home')
    mkdirSync(join(projectDir, '.sprawl'), { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    // Persist optional fields in project config (including targetScore + criticProfile)
    writeFileSync(
      join(projectDir, '.sprawl', 'config.json'),
      JSON.stringify({
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 10,
        maxConcurrent: 4,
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
    expect(initialDraft.verifyMode).toBe('numeric')
    expect(initialDraft.targetScoreRaw).toBe('95')
    expect(initialDraft.maxTimeRaw).toBe('30m')
    expect(initialDraft.maxCostRaw).toBe('12')
    expect(initialDraft.criticProfile).toBe('pi')

    // User switches verifyMode to 'none' (leaving stale targetScoreRaw or clearing fields) and clears maxTime/maxCost/criticProfile
    const { criticProfile: _clearedCritic, ...restDraft } = initialDraft
    const validated = validateLauncherDraft(
      {
        ...restDraft,
        prompt: 'Open-ended design without verifier or caps',
        verifyMode: 'none',
        verifyCmd: '',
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
        ...(validated.criticProfile !== undefined
          ? { criticProfile: validated.criticProfile }
          : {}),
      },
      configDraft,
      () => ['agy', 'pi'],
    )

    expect(resolved.verify).toBeUndefined()
    expect(resolved.targetScore).toBeUndefined()
    expect(resolved.maxTimeMs).toBeUndefined()
    expect(resolved.maxCost).toBeUndefined()
    expect(resolved.criticProfile).toBeUndefined()
    expect(resolved.profiles['agy']?.effort).toBe('high')
    expect(resolved.pool.profiles.find((p) => p.name === 'agy')?.effort).toBe('high')
  })

  it('preserves non-launcher keys (output, headless) while deleting cleared optional launcher keys on Ctrl+S Save Defaults', async () => {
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
          // Index 7: Harness pool -> open, edit agy (index 0), pick (CLI default) to clear model, exit
          for (let i = 0; i < 7; i += 1) {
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
          // Index 7: Critic profile -> cycle pi -> claude -> codex -> opencode -> auto
          terminal.sendInput('\u001b[B')
          terminal.sendInput(' ')
          terminal.sendInput(' ')
          terminal.sendInput(' ')
          terminal.sendInput(' ')
          // Index 8: Verify mode -> numeric -> none
          terminal.sendInput('\u001b[B')
          terminal.sendInput(' ')
          // Index 12: Max time (down x4: verifyCmd, direction, targetScore, maxTime) -> clear
          for (let i = 0; i < 4; i += 1) {
            terminal.sendInput('\u001b[B')
          }
          terminal.sendInput('\r')
          terminal.sendInput('\u0015')
          terminal.sendInput('\r')
          // Index 13: Max cost -> clear
          terminal.sendInput('\u001b[B')
          terminal.sendInput('\r')
          terminal.sendInput('\u0015')
          terminal.sendInput('\r')
          // Save Defaults (Ctrl+S), then Quit (Ctrl+C)
          terminal.sendInput('\u0013')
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
    expect(reloaded.verify).toBeUndefined()
    expect(reloaded.targetScore).toBeUndefined()
    expect(reloaded.maxTimeMs).toBeUndefined()
    expect(reloaded.maxCost).toBeUndefined()
    expect(reloaded.criticProfile).toBeUndefined()
    expect(reloaded.profiles['agy']).toBeUndefined()
  })

  it('opens inline [f] follow-up on a completed run in Recent Runs and resumes directly with a0', async () => {
    const root = makeTempDir('sprawl-launcher-followup-')
    const projectDir = join(root, 'project')
    const homeDir = join(root, 'home')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    const passScript = join(projectDir, 'pass.js')
    writeFileSync(passScript, 'process.exit(0)\n', 'utf8')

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
      verifyCmd: `"${process.execPath}" "${passScript}"`,
      verifyMode: 'pass-fail',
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
          if (event.type === 'run_finished') {
            setTimeout(() => {
              term.sendInput('q')
            }, 15)
          }
        })
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.runId).toBe('run-completed-followup')
    expect(result.orchestratorResult?.outcome).toBe('solved')
  })

  it('adds a second agy profile via VirtualTerminal, picks a discovered model, sets thinking level, and persists via Ctrl+S', async () => {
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
          // Tab to settings -> move to Harness pool (down x7) -> Enter
          term.sendInput('\t')
          for (let i = 0; i < 7; i += 1) {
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
            term.sendInput('\u001b') // close HarnessPoolSubmenu
            term.sendInput('\u0013') // Ctrl+S Save Defaults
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

  it('passes --theme override through runCli to Launcher and persists theme toggle via Ctrl+S', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sprawl-launcher-theme-'))
    tempDirs.push(root)
    const projectDir = join(root, 'project')
    const homeDir = join(root, 'home')
    mkdirSync(projectDir, { recursive: true })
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
          term.sendInput('\u0013') // Ctrl+S Save Defaults (persists theme: light)
          term.sendInput('\u0003') // Ctrl+C Quit
        }, 10)
      },
    })

    expect(res.exitCode).toBe(0)
    expect(seenAppearance).toBe('light')
    expect(seenPreference).toBe('light')
    const saved = loadRunConfig({
      cwd: projectDir,
      homeDir,
      detectAvailable: () => ['agy'],
    })
    expect(saved.theme).toBe('light')
  })
})
