import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CLI_NAME, CLI_VERSION, formatHelp, main, runCli } from '@/cli'
import type { ResolvedRunConfig } from '@/config'

function createBufferedCliIo() {
  let stdout = ''
  let stderr = ''
  return {
    get stdout() {
      return stdout
    },
    get stderr() {
      return stderr
    },
    io: {
      stdout: {
        write(chunk: string) {
          stdout += chunk
          return true
        },
      },
      stderr: {
        write(chunk: string) {
          stderr += chunk
          return true
        },
      },
    },
  }
}

describe('sprawl CLI', () => {
  it('prints version for --version and -v', async () => {
    expect(await runCli(['--version'])).toEqual({
      exitCode: 0,
      stdout: `${CLI_NAME} ${CLI_VERSION}\n`,
      stderr: '',
    })
    expect(await runCli(['-v'])).toEqual({
      exitCode: 0,
      stdout: `${CLI_NAME} ${CLI_VERSION}\n`,
      stderr: '',
    })
  })

  it('prints help for --help, -h, empty arguments, and subcommand --help', async () => {
    const expected = {
      exitCode: 0,
      stdout: `${formatHelp()}\n`,
      stderr: '',
    }

    expect(await runCli(['--help'])).toEqual(expected)
    expect(await runCli(['-h'])).toEqual(expected)
    expect(await runCli([], { isInteractiveTty: false })).toEqual(expected)
    expect(await runCli(['--headless'], { isInteractiveTty: true })).toEqual(expected)
    expect(expected.stdout).toContain('Usage:')
    expect(expected.stdout).toContain('sprawl "<prompt>"')
    expect(expected.stdout).toContain('sprawl doctor [--json]')
    expect(expected.stdout).toContain('sprawl update [--check]')
    expect(expected.stdout).toContain('sprawl run')
    expect(expected.stdout).not.toContain('sprawl ctl')
    expect(expected.stdout).not.toContain('sprawl status')
    expect(expected.stdout).not.toContain('sprawl inspect')
    expect(expected.stdout).not.toContain('sprawl resume')
    expect(expected.stdout).not.toContain('follow-up')

    // Bare sprawl in interactive TTY launches the TUI Launcher instead of printing help
    let launcherCalled = 0
    const ttyResult = await runCli([], {
      isInteractiveTty: true,
      handlers: {
        launcher() {
          launcherCalled += 1
          return { exitCode: 0, stdout: 'launcher-opened\n', stderr: '' }
        },
      },
    })
    expect(launcherCalled).toBe(1)
    expect(ttyResult).toEqual({ exitCode: 0, stdout: 'launcher-opened\n', stderr: '' })

    // Explicit --help still prints help even in interactive TTY
    expect(await runCli(['--help'], { isInteractiveTty: true })).toEqual(expected)

    const runHelp = await runCli(['run', '--help'])
    expect(runHelp.exitCode).toBe(0)
    expect(runHelp.stdout).toContain('--max-branch')
    expect(runHelp.stdout).not.toContain('--verify')
    expect(runHelp.stdout).not.toContain('--no-lead')
    expect(runHelp.stdout).not.toContain('--critic-profile')

    const ctlVersion = await runCli(['ctl', '--version'])
    expect(ctlVersion.exitCode).toBe(0)
    expect(ctlVersion.stdout).toContain('sprawl-ctl')

    const ctlHelp = await runCli(['ctl', '--help'])
    expect(ctlHelp.exitCode).toBe(0)
    expect(ctlHelp.stdout).toContain('post-message')

    const statusHelp = await runCli(['status', '--help'])
    expect(statusHelp.exitCode).toBe(0)
    expect(statusHelp.stdout).toContain('sprawl status [run-id]')

    const inspectHelp = await runCli(['inspect', '--help'])
    expect(inspectHelp.exitCode).toBe(0)
    expect(inspectHelp.stdout).toContain('sprawl inspect <run-id>')

    const resumeHelp = await runCli(['resume', '--help'])
    expect(resumeHelp.exitCode).toBe(0)
    expect(resumeHelp.stdout).toContain('--follow-up <prompt>')
    expect(resumeHelp.stdout).not.toContain('--add-agents')
  })

  it('returns exit code 1 and stderr guidance for unknown commands and invalid flags', async () => {
    const result = await runCli(['--unknown'])
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('Unknown command or option: --unknown')
    expect(result.stderr).toContain('sprawl --help')

    const badDuration = await runCli(['run', 'solve it', '--max-time', 'nope'])
    expect(badDuration.exitCode).toBe(1)
    expect(badDuration.stderr).toContain('Invalid duration "nope"')
  })

  it('loads and merges project/user config with CLI overrides before dispatching run and resume', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'sprawl-cli-'))
    const homeDir = join(tempRoot, 'home')
    const projectDir = join(tempRoot, 'project')
    mkdirSync(join(homeDir, '.sprawl'), { recursive: true })
    mkdirSync(join(projectDir, '.sprawl'), { recursive: true })

    try {
      writeFileSync(
        join(homeDir, '.sprawl', 'config.json'),
        JSON.stringify({
          maxAgents: 25,
          profiles: {
            'agy-high': { harness: 'agy', effort: 'high' },
            'pi-default': { harness: 'pi', thinking: 'high' },
          },
          defaultPool: ['agy-high', 'pi-default'],
        }),
      )

      let capturedConfig: ResolvedRunConfig | undefined
      const runResult = await runCli(
        ['run', 'Improve compiler speed', '-n', '5', '--pool', 'pi-default', 'agy-high'],
        {
          cwd: projectDir,
          homeDir,
          handlers: {
            run(command, config) {
              capturedConfig = config
              return {
                exitCode: 0,
                stdout: `ran:${command.prompt}:${String(config.branchFactor)}\n`,
                stderr: '',
              }
            },
          },
        },
      )

      expect(runResult).toEqual({
        exitCode: 0,
        stdout: 'ran:Improve compiler speed:5\n',
        stderr: '',
      })
      expect(capturedConfig?.maxAgents).toBe(25)
      expect(capturedConfig?.pool.profiles.map((p) => p.name)).toEqual(['pi-default', 'agy-high'])

      const unknownProfileResult = await runCli(['run', 'Improve speed', '--pool', 'nonexistent'], {
        cwd: projectDir,
        homeDir,
      })
      expect(unknownProfileResult.exitCode).toBe(1)
      expect(unknownProfileResult.stderr).toContain('Unknown harness profile "nonexistent"')

      const noHarnessDir = join(tempRoot, 'empty-dir')
      mkdirSync(noHarnessDir, { recursive: true })
      const noHarnessResult = await runCli(['run', 'Improve speed'], {
        cwd: noHarnessDir,
        homeDir: noHarnessDir,
        detectAvailable: () => [],
      })
      expect(noHarnessResult.exitCode).toBe(1)
      expect(noHarnessResult.stderr).toContain('No harness profiles configured')

      const resumeResult = await runCli(['resume', 'run-42', '--headless', '--max-agents', '16'], {
        cwd: projectDir,
        homeDir,
        handlers: {
          resume(command, config) {
            return {
              exitCode: 0,
              stdout: `resumed:${command.runId}:${String(config.headless)}:${String(config.maxAgents)}\n`,
              stderr: '',
            }
          },
        },
      })
      expect(resumeResult).toEqual({
        exitCode: 0,
        stdout: 'resumed:run-42:true:16\n',
        stderr: '',
      })

      const directPromptResult = await runCli(
        ['Why did checkout double-charge?', '--headless', '--output', './out'],
        {
          cwd: projectDir,
          homeDir,
          handlers: {
            run(command, config) {
              return {
                exitCode: 0,
                stdout: `direct:${command.prompt}:${String(config.headless)}:${config.output ?? ''}\n`,
                stderr: '',
              }
            },
          },
        },
      )
      expect(directPromptResult).toEqual({
        exitCode: 0,
        stdout: 'direct:Why did checkout double-charge?:true:./out\n',
        stderr: '',
      })

      const directMultiWordResult = await runCli(['Fix', 'the', 'flaky', 'login', 'test'], {
        cwd: projectDir,
        homeDir,
        handlers: {
          run(command) {
            return {
              exitCode: 0,
              stdout: `direct:${command.prompt}\n`,
              stderr: '',
            }
          },
        },
      })
      expect(directMultiWordResult).toEqual({
        exitCode: 0,
        stdout: 'direct:Fix the flaky login test\n',
        stderr: '',
      })

      const resumeFollowUpResult = await runCli(
        ['resume', 'run-42', '--follow-up', 'dig deeper', '--headless'],
        {
          cwd: projectDir,
          homeDir,
          handlers: {
            resume(command, config) {
              return {
                exitCode: 0,
                stdout: `resume-followup:${command.runId}:${command.followUp ?? ''}:${String(config.headless)}\n`,
                stderr: '',
              }
            },
          },
        },
      )
      expect(resumeFollowUpResult).toEqual({
        exitCode: 0,
        stdout: 'resume-followup:run-42:dig deeper:true\n',
        stderr: '',
      })

      for (const removedFlag of [
        ['run', 'Improve speed', '--add-agents', '3'],
        ['Improve speed', '--add-agents', '3'],
        ['resume', 'run-42', '--follow-up', 'dig deeper', '--add-agents', '3'],
        ['run', 'Improve speed', '--verify', 'bun test'],
        ['run', 'Improve speed', '--verify-mode', 'numeric'],
        ['run', 'Improve speed', '--target-score', '98.5'],
        ['run', 'Improve speed', '--direction', 'min'],
        ['run', 'Improve speed', '--no-lead'],
        ['run', 'Improve speed', '--lead'],
        ['run', 'Improve speed', '--critic-profile', 'pi-default'],
      ]) {
        const res = await runCli(removedFlag, { cwd: projectDir, homeDir })
        expect(res.exitCode).toBe(1)
        expect(res.stderr).toContain('Unknown option')
      }

      // Repeatable --model / --thinking / --effort flags override resolved profiles
      let overrideConfig: ResolvedRunConfig | undefined
      const overrideResult = await runCli(
        [
          'run',
          'Optimize parser',
          '--model',
          'agy-high=claude-opus-5-5-high',
          '--model',
          'pi-default=openai-codex/gpt-6.3-astra',
          '--thinking',
          'agy-high=xhigh',
          '--effort',
          'pi-default=medium',
        ],
        {
          cwd: projectDir,
          homeDir,
          handlers: {
            run(_cmd, cfg) {
              overrideConfig = cfg
              return { exitCode: 0, stdout: 'ok\n', stderr: '' }
            },
          },
        },
      )
      expect(overrideResult.exitCode).toBe(0)
      expect(overrideConfig?.pool.profiles).toEqual([
        {
          name: 'agy-high',
          harness: 'agy',
          model: 'claude-opus-5-5-high',
          effort: 'xhigh',
        },
        {
          name: 'pi-default',
          harness: 'pi',
          model: 'openai-codex/gpt-6.3-astra',
          thinking: 'medium',
        },
      ])

      const badThinking = await runCli(['run', 'Optimize parser', '--thinking', 'agy-high=bogus'], {
        cwd: projectDir,
        homeDir,
      })
      expect(badThinking.exitCode).toBe(1)
      expect(badThinking.stderr).toContain('Invalid thinking/effort level "bogus"')
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('wires status and inspect to SQLite store by default and supports custom handlers', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'sprawl-cli-status-'))
    const homeDir = join(tempRoot, 'home')
    const projectDir = join(tempRoot, 'project')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(projectDir, { recursive: true })

    try {
      const statusResult = await runCli(['status', 'run-9', '--json'], {
        handlers: {
          status(command) {
            return {
              exitCode: 0,
              stdout: JSON.stringify(command),
              stderr: '',
            }
          },
        },
      })
      expect(statusResult.exitCode).toBe(0)
      expect(JSON.parse(statusResult.stdout)).toEqual({
        kind: 'status',
        runId: 'run-9',
        json: true,
      })

      const inspectResult = await runCli(
        ['inspect', 'run-9', '--agent', 'a1', '--channel', 'findings'],
        {
          handlers: {
            inspect(command) {
              return {
                exitCode: 0,
                stdout: `${command.runId}:${command.agentId ?? ''}:${command.channel ?? ''}`,
                stderr: '',
              }
            },
          },
        },
      )
      expect(inspectResult).toEqual({
        exitCode: 0,
        stdout: 'run-9:a1:findings',
        stderr: '',
      })

      const defaultStatus = await runCli(['status', '--json'], { cwd: projectDir, homeDir })
      expect(defaultStatus.exitCode).toBe(0)
      expect(JSON.parse(defaultStatus.stdout)).toEqual({ runs: [] })

      const missingInspect = await runCli(['inspect', 'run-missing'], { cwd: projectDir, homeDir })
      expect(missingInspect.exitCode).toBe(1)
      expect(missingInspect.stderr).toContain('not found')

      const doctorCustom = await runCli(['doctor', '--json'], {
        handlers: {
          doctor(command) {
            return {
              exitCode: 0,
              stdout: JSON.stringify(command),
              stderr: '',
            }
          },
        },
      })
      expect(doctorCustom.exitCode).toBe(0)
      expect(JSON.parse(doctorCustom.stdout)).toEqual({ kind: 'doctor', json: true })

      const doctorDefault = await runCli(['doctor', '--json'], {
        cwd: projectDir,
        homeDir,
        env: { PATH: '' },
      })
      expect(doctorDefault.exitCode).toBe(1)
      expect(JSON.parse(doctorDefault.stdout)).toMatchObject({ ok: false })

      const updateCustom = await runCli(['update', '--check', '--json'], {
        handlers: {
          update(command) {
            return {
              exitCode: 0,
              stdout: JSON.stringify(command),
              stderr: '',
            }
          },
        },
      })
      expect(updateCustom.exitCode).toBe(0)
      expect(JSON.parse(updateCustom.stdout)).toEqual({
        kind: 'update',
        check: true,
        json: true,
      })

      const updateDefault = await runCli(['update', '--check', '--json'], {
        homeDir,
        updateOptions: {
          channelInfo: { channel: 'npm' },
          checkUpdateFn: async () => ({
            status: 'current',
            latestVersion: CLI_VERSION,
          }),
        },
      })
      expect(updateDefault.exitCode).toBe(0)
      expect(JSON.parse(updateDefault.stdout)).toMatchObject({
        status: 'current',
        channel: 'npm',
        currentVersion: CLI_VERSION,
      })
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('writes output to provided streams in main()', async () => {
    let stdout = ''
    let stderr = ''
    const io = {
      stdout: {
        write(chunk: string) {
          stdout += chunk
          return true
        },
      },
      stderr: {
        write(chunk: string) {
          stderr += chunk
          return true
        },
      },
    }

    expect(await main(['--version'], io)).toBe(0)
    expect(stdout).toBe(`${CLI_NAME} ${CLI_VERSION}\n`)
    expect(stderr).toBe('')

    stdout = ''
    stderr = ''
    expect(await main(['--unknown'], io)).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toContain('Unknown command or option: --unknown')
  })

  it('awaits autoUpdate before dispatch in main(), gates enabled cleanly, and aborts on CLI_OTA_BUSY', async () => {
    const seenCalls: Array<{
      readonly enabled?: boolean
      readonly channel: string
      readonly verifyArgs?: readonly string[]
      readonly allowPackageManager?: boolean
      readonly cacheDir?: string
    }> = []

    // 1. Quiet/helper commands pass enabled: false while still invoking autoUpdate
    const quiet = createBufferedCliIo()
    const quietCode = await main(['--version'], quiet.io, {
      isInteractiveTty: true,
      env: {},
      updateChannelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      autoUpdateFn: async (opts) => {
        seenCalls.push({
          ...(opts.enabled !== undefined ? { enabled: opts.enabled } : {}),
          channel: opts.channel,
          ...(opts.verifyArgs !== undefined ? { verifyArgs: opts.verifyArgs } : {}),
          ...(opts.allowPackageManager !== undefined
            ? { allowPackageManager: opts.allowPackageManager }
            : {}),
          ...(opts.cacheDir !== undefined ? { cacheDir: opts.cacheDir } : {}),
        })
        return { status: 'skipped', reason: 'disabled' }
      },
    })
    expect(quietCode).toBe(0)
    expect(quiet.stdout).toBe(`${CLI_NAME} ${CLI_VERSION}\n`)
    expect(seenCalls[0]?.enabled).toBe(false)
    expect(seenCalls[0]?.verifyArgs).toEqual(['--version'])
    expect(seenCalls[0]?.allowPackageManager).toBeUndefined()

    // 2. Interactive foreground launch on global npm enables scheduling + allowPackageManager: true
    const interactive = createBufferedCliIo()
    let launcherCalled = false
    const interactiveCode = await main([], interactive.io, {
      isInteractiveTty: true,
      env: {},
      updateChannelInfo: { channel: 'npm' },
      handlers: {
        launcher: () => {
          launcherCalled = true
          return { exitCode: 0, stdout: 'launcher-ok\n', stderr: '' }
        },
      },
      autoUpdateFn: async (opts) => {
        seenCalls.push({
          ...(opts.enabled !== undefined ? { enabled: opts.enabled } : {}),
          channel: opts.channel,
          ...(opts.allowPackageManager !== undefined
            ? { allowPackageManager: opts.allowPackageManager }
            : {}),
          ...(opts.cacheDir !== undefined ? { cacheDir: opts.cacheDir } : {}),
        })
        return { status: 'scheduled' }
      },
    })
    expect(interactiveCode).toBe(0)
    expect(launcherCalled).toBe(true)
    expect(seenCalls[1]?.enabled).toBe(true)
    expect(seenCalls[1]?.allowPackageManager).toBe(true)
    expect(seenCalls[1]?.cacheDir).toBe(seenCalls[0]?.cacheDir)

    // 2b. Interactive direct prompt launch enables scheduling
    const directPrompt = createBufferedCliIo()
    const directCode = await main(['-n', '3', 'Why did checkout double-charge?'], directPrompt.io, {
      isInteractiveTty: true,
      env: {},
      updateChannelInfo: { channel: 'npm' },
      detectAvailable: () => ['agy'],
      handlers: {
        run: (cmd) => ({ exitCode: 0, stdout: `ran:${cmd.prompt}\n`, stderr: '' }),
      },
      autoUpdateFn: async (opts) => {
        seenCalls.push({
          ...(opts.enabled !== undefined ? { enabled: opts.enabled } : {}),
          channel: opts.channel,
          ...(opts.allowPackageManager !== undefined
            ? { allowPackageManager: opts.allowPackageManager }
            : {}),
        })
        return { status: 'scheduled' }
      },
    })
    expect(directCode).toBe(0)
    expect(directPrompt.stdout).toBe('ran:Why did checkout double-charge?\n')
    expect(seenCalls[2]?.enabled).toBe(true)
    expect(seenCalls[2]?.allowPackageManager).toBe(true)

    // 3. CLI_OTA_BUSY prints concise stderr message and exits non-zero WITHOUT dispatching
    const busy = createBufferedCliIo()
    let dispatchedOnBusy = false
    const busyCode = await main(['status'], busy.io, {
      env: {},
      updateChannelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
      handlers: {
        status: () => {
          dispatchedOnBusy = true
          return { exitCode: 0, stdout: '', stderr: '' }
        },
      },
      autoUpdateFn: async () => {
        const err = new Error('Installation is being updated') as Error & { code?: string }
        err.code = 'CLI_OTA_BUSY'
        throw err
      },
    })
    expect(busyCode).toBe(1)
    expect(dispatchedOnBusy).toBe(false)
    expect(busy.stdout).toBe('')
    expect(busy.stderr).toBe('An update is being installed. Please retry this command.\n')
  })
})
