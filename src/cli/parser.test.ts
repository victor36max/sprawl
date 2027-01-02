import { describe, expect, it } from 'vitest'
import { CliParseError, formatCommandHelp, isBareCliInvocation, parseCliArgs } from '@/cli/parser'

describe('parseCliArgs', () => {
  it('parses global help, bare invocation detection, --headless, and version flags', () => {
    expect(isBareCliInvocation([])).toBe(true)
    expect(isBareCliInvocation(['--help'])).toBe(false)
    expect(isBareCliInvocation(['--headless'])).toBe(false)
    expect(parseCliArgs([])).toEqual({ kind: 'help' })
    expect(parseCliArgs(['--headless'])).toEqual({ kind: 'help' })
    expect(parseCliArgs(['-h'])).toEqual({ kind: 'help' })
    expect(parseCliArgs(['--help'])).toEqual({ kind: 'help' })
    expect(parseCliArgs(['-v'])).toEqual({ kind: 'version' })
    expect(parseCliArgs(['--version'])).toEqual({ kind: 'version' })
    expect(parseCliArgs(['run', '--help'])).toEqual({ kind: 'help', command: 'run' })
    expect(parseCliArgs(['status', '-h'])).toEqual({ kind: 'help', command: 'status' })
    expect(parseCliArgs(['inspect', '--help'])).toEqual({ kind: 'help', command: 'inspect' })
  })

  it('parses sprawl run with all documented options and flags', () => {
    const parsed = parseCliArgs([
      'run',
      'Optimize SQL query latency',
      '-n',
      '4',
      '--max-depth',
      '2',
      '--max-agents=15',
      '--max-concurrent',
      '5',
      '--max-time',
      '1h30m',
      '--max-cost',
      '42.5',
      '--workspace-mode',
      'shared',
      '--pool',
      'agy-high',
      'pi-default',
      '--sandbox',
      '--headless',
      '--output',
      './results',
      '--format',
      'text',
      '--json',
    ])

    expect(parsed).toEqual({
      kind: 'run',
      prompt: 'Optimize SQL query latency',
      overrides: {
        branchFactor: 4,
        maxDepth: 2,
        maxAgents: 15,
        maxConcurrent: 5,
        maxTimeMs: 5_400_000,
        maxCost: 42.5,
        workspaceMode: 'shared',
        pool: ['agy-high', 'pi-default'],
        sandbox: true,
        headless: true,
        output: './results',
      },
      json: true,
      format: 'text',
    })
  })

  it('supports repeated, comma-separated, and pre-prompt variadic --pool plus boolean negation and -- separator', () => {
    const prePrompt = parseCliArgs([
      'run',
      '--pool',
      'agy-high,pi-default',
      '--pool=claude-opus',
      '--no-sandbox',
      '--no-headless',
      '--',
      '-weird prompt',
    ])

    expect(prePrompt).toEqual({
      kind: 'run',
      prompt: '-weird prompt',
      overrides: {
        pool: ['agy-high', 'pi-default', 'claude-opus'],
        sandbox: false,
        headless: false,
      },
      json: false,
    })

    expect(parseCliArgs(['run', '--pool', 'agy-high', 'Fix bug'])).toEqual({
      kind: 'run',
      prompt: 'Fix bug',
      overrides: {
        pool: ['agy-high'],
      },
      json: false,
    })

    expect(parseCliArgs(['run', '--pool', 'agy-high', 'pi-default', '--', 'Fix bug'])).toEqual({
      kind: 'run',
      prompt: 'Fix bug',
      overrides: {
        pool: ['agy-high', 'pi-default'],
      },
      json: false,
    })

    expect(
      parseCliArgs(['run', '--pool', 'agy-high', 'pi-default', '--sandbox', 'Fix bug']),
    ).toEqual({
      kind: 'run',
      prompt: 'Fix bug',
      overrides: {
        pool: ['agy-high', 'pi-default'],
        sandbox: true,
      },
      json: false,
    })

    expect(
      parseCliArgs([
        'run',
        '--pool',
        'agy-high',
        'pi-default',
        '--workspace-mode=sandbox',
        'Fix bug',
      ]),
    ).toEqual({
      kind: 'run',
      prompt: 'Fix bug',
      overrides: {
        pool: ['agy-high', 'pi-default'],
        workspaceMode: 'sandbox',
      },
      json: false,
    })

    expect(
      parseCliArgs(['run', '--pool', 'agy-high', 'pi-default', '--max-depth', '2', 'Fix bug']),
    ).toEqual({
      kind: 'run',
      prompt: 'Fix bug',
      overrides: {
        pool: ['agy-high', 'pi-default'],
        maxDepth: 2,
      },
      json: false,
    })

    expect(parseCliArgs(['run', '--pool', 'agy-high', 'Fix bug', '--sandbox'])).toEqual({
      kind: 'run',
      prompt: 'Fix bug',
      overrides: {
        pool: ['agy-high'],
        sandbox: true,
      },
      json: false,
    })

    expect(parseCliArgs(['run', '--pool', 'agy-high', 'pi-default', 'Fix bug'])).toEqual({
      kind: 'run',
      prompt: 'Fix bug',
      overrides: {
        pool: ['agy-high', 'pi-default'],
      },
      json: false,
    })

    expect(
      parseCliArgs(['resume', '--pool', 'agy-high', 'pi-default', '--headless', 'run-42']),
    ).toEqual({
      kind: 'resume',
      runId: 'run-42',
      overrides: {
        pool: ['agy-high', 'pi-default'],
        headless: true,
      },
      json: false,
    })

    expect(() => parseCliArgs(['run', '--pool', 'agy-high', 'pi-default', '--'])).toThrow(
      /Missing required <prompt>/,
    )

    expect(() =>
      parseCliArgs(['run', '--pool', 'agy-high', 'pi-default', '--headless', '--']),
    ).toThrow(/Missing required <prompt>/)

    expect(
      parseCliArgs(['run', '--pool', 'agy-high', 'pi-default', '--headless', '--', '-prompt']),
    ).toEqual({
      kind: 'run',
      prompt: '-prompt',
      overrides: {
        pool: ['agy-high', 'pi-default'],
        headless: true,
      },
      json: false,
    })
  })

  it('parses sprawl resume, status, and inspect commands', () => {
    expect(
      parseCliArgs(['resume', 'run-123', '--max-concurrent', '8', '--headless', '--json']),
    ).toEqual({
      kind: 'resume',
      runId: 'run-123',
      overrides: {
        maxConcurrent: 8,
        headless: true,
      },
      json: true,
    })

    expect(parseCliArgs(['status'])).toEqual({
      kind: 'status',
      json: false,
    })

    expect(parseCliArgs(['status', 'run-123', '--json'])).toEqual({
      kind: 'status',
      runId: 'run-123',
      json: true,
    })

    expect(
      parseCliArgs(['inspect', 'run-123', '--agent', 'a1.2', '--channel=findings', '--json']),
    ).toEqual({
      kind: 'inspect',
      runId: 'run-123',
      agentId: 'a1.2',
      channel: 'findings',
      json: true,
    })

    expect(
      parseCliArgs(['ctl', 'post-message', '--channel', 'findings', '--body', 'hello', '--json']),
    ).toEqual({
      kind: 'ctl',
      args: ['post-message', '--channel', 'findings', '--body', 'hello', '--json'],
    })
  })

  it('rejects invalid flags, missing required arguments, invalid numbers, and invalid durations', () => {
    const badInvocations: ReadonlyArray<{
      readonly args: readonly string[]
      readonly pattern: RegExp
    }> = [
      { args: ['bogus'], pattern: /Unknown command or option: bogus/ },
      { args: ['run'], pattern: /Missing required <prompt>/ },
      { args: ['run', '   '], pattern: /cannot be empty/ },
      { args: ['run', 'a', 'b'], pattern: /Unexpected extra positional argument/ },
      { args: ['run', 'x', '--unknown-flag'], pattern: /Unknown option "--unknown-flag"/ },
      { args: ['run', 'x', '-n', '0'], pattern: /integer >= 1/ },
      { args: ['run', 'x', '-n', '3.5'], pattern: /integer >= 1/ },
      { args: ['run', 'x', '--max-depth', '-1'], pattern: /integer >= 0/ },
      { args: ['run', 'x', '--max-cost', '-5'], pattern: /positive number > 0/ },
      { args: ['run', 'x', '--max-time', '99w'], pattern: /Invalid duration "99w"/ },
      { args: ['run', 'x', '--verify', 'bun test'], pattern: /Unknown option "--verify"/ },
      { args: ['run', 'x', '--verify-mode', 'numeric'], pattern: /Unknown option "--verify-mode"/ },
      { args: ['run', 'x', '--direction', 'min'], pattern: /Unknown option "--direction"/ },
      { args: ['run', 'x', '--target-score', '100'], pattern: /Unknown option "--target-score"/ },
      { args: ['run', 'x', '--no-lead'], pattern: /Unknown option "--no-lead"/ },
      { args: ['run', 'x', '--lead'], pattern: /Unknown option "--lead"/ },
      {
        args: ['run', 'x', '--critic-profile', 'pi'],
        pattern: /Unknown option "--critic-profile"/,
      },
      {
        args: ['run', 'x', '--workspace-mode', 'invalid'],
        pattern: /auto \| worktree \| shared \| sandbox/,
      },
      { args: ['run', 'x', '--workspace-mode'], pattern: /Missing required value/ },
      { args: ['run', 'x', '--pool', 'a,,b'], pattern: /profile names cannot be empty/ },
      { args: ['run', 'x', '--pool'], pattern: /Missing required value for "--pool"/ },
      { args: ['run', 'x', '--sandbox=true'], pattern: /does not accept a value/ },
      { args: ['resume'], pattern: /Missing required <run-id>/ },
      { args: ['status', 'r1', 'r2'], pattern: /Unexpected extra positional/ },
      { args: ['status', '--headless'], pattern: /Unknown option "--headless"/ },
      { args: ['doctor', 'extra'], pattern: /Unexpected positional argument/ },
      { args: ['doctor', '--unknown'], pattern: /Unknown option "--unknown"/ },
      { args: ['doctor', '--json=true'], pattern: /does not accept a value/ },
      { args: ['inspect'], pattern: /Missing required <run-id>/ },
      { args: ['inspect', 'r1', '--agent'], pattern: /Missing required value for "--agent"/ },
    ]

    for (const { args, pattern } of badInvocations) {
      expect(() => parseCliArgs(args)).toThrow(CliParseError)
      expect(() => parseCliArgs(args)).toThrow(pattern)
    }
  })

  it('supports --max-branch alias and rejects invalid values', () => {
    const withMaxBranch = parseCliArgs(['run', 'Design distributed consensus', '--max-branch', '5'])
    expect(withMaxBranch).toEqual({
      kind: 'run',
      prompt: 'Design distributed consensus',
      overrides: {
        branchFactor: 5,
      },
      json: false,
    })

    const withInlineMaxBranch = parseCliArgs(['run', '--max-branch=2', 'Investigate latency spike'])
    expect(withInlineMaxBranch).toEqual({
      kind: 'run',
      prompt: 'Investigate latency spike',
      overrides: {
        branchFactor: 2,
      },
      json: false,
    })

    expect(() => parseCliArgs(['run', 'x', '--max-branch', '0'])).toThrow(/integer >= 1/)
  })

  it('formats top-level and per-command help text with documented flags and excludes removed flags', () => {
    const topHelp = formatCommandHelp('sprawl', '0.1.0')
    expect(topHelp).toContain('--max-branch')
    expect(topHelp).toContain('--branch-factor')
    expect(topHelp).toContain('--max-concurrent')
    expect(topHelp).toContain('--workspace-mode <mode>')
    expect(topHelp).toContain('--pool')
    expect(topHelp).toContain('--no-sandbox')
    expect(topHelp).toContain('--no-headless')
    expect(topHelp).toContain('--format <json|text>')
    expect(topHelp).not.toContain('--no-lead')
    expect(topHelp).not.toContain('--verify')
    expect(topHelp).not.toContain('--target-score')
    expect(topHelp).not.toContain('--direction')
    expect(topHelp).not.toContain('--critic-profile')

    expect(formatCommandHelp('sprawl', '0.1.0', 'run')).toContain('sprawl run "<problem prompt>"')
    expect(formatCommandHelp('sprawl', '0.1.0', 'resume')).toContain('sprawl resume <run-id>')
    expect(formatCommandHelp('sprawl', '0.1.0', 'resume')).toContain('--follow-up <prompt>')
    expect(formatCommandHelp('sprawl', '0.1.0', 'follow-up')).toContain(
      'sprawl follow-up <run-id> "<follow-up prompt>"',
    )
    expect(formatCommandHelp('sprawl', '0.1.0', 'follow-up')).toContain('--add-agents <N>')
    expect(formatCommandHelp('sprawl', '0.1.0', 'status')).toContain('sprawl status [run-id]')
    expect(formatCommandHelp('sprawl', '0.1.0', 'inspect')).toContain('--channel <name>')
    expect(formatCommandHelp('sprawl', '0.1.0', 'doctor')).toContain('sprawl doctor [--json]')
    expect(topHelp).toContain('sprawl doctor [--json]')
  })

  it('parses sprawl doctor with optional --json and --help flags', () => {
    expect(parseCliArgs(['doctor'])).toEqual({ kind: 'doctor', json: false })
    expect(parseCliArgs(['doctor', '--json'])).toEqual({ kind: 'doctor', json: true })
    expect(parseCliArgs(['doctor', '--help'])).toEqual({ kind: 'help', command: 'doctor' })
    expect(parseCliArgs(['doctor', '-h'])).toEqual({ kind: 'help', command: 'doctor' })
  })

  it('parses sprawl follow-up and sprawl resume --follow-up with --add-agents and validates bad invocations', () => {
    expect(
      parseCliArgs([
        'follow-up',
        'run-123',
        'dig deeper into edge caching',
        '--headless',
        '--add-agents',
        '4',
      ]),
    ).toEqual({
      kind: 'follow-up',
      runId: 'run-123',
      prompt: 'dig deeper into edge caching',
      addAgents: 4,
      overrides: { headless: true },
      json: false,
    })

    expect(
      parseCliArgs([
        'follow-up',
        '--pool',
        'agy-high',
        'pi-default',
        'run-123',
        'explore SIMD path',
      ]),
    ).toEqual({
      kind: 'follow-up',
      runId: 'run-123',
      prompt: 'explore SIMD path',
      overrides: { pool: ['agy-high', 'pi-default'] },
      json: false,
    })

    expect(
      parseCliArgs([
        'resume',
        'run-123',
        '--follow-up',
        'compare cost curves',
        '--add-agents=3',
        '--headless',
      ]),
    ).toEqual({
      kind: 'resume',
      runId: 'run-123',
      followUp: 'compare cost curves',
      addAgents: 3,
      overrides: { headless: true },
      json: false,
    })

    expect(parseCliArgs(['follow-up', '--help'])).toEqual({ kind: 'help', command: 'follow-up' })

    const invalidFollowUps: Array<{ readonly args: readonly string[]; readonly pattern: RegExp }> =
      [
        { args: ['follow-up'], pattern: /Missing required <run-id>/ },
        { args: ['follow-up', 'run-123'], pattern: /Missing required <prompt>/ },
        {
          args: ['follow-up', 'run-123', '   '],
          pattern: /Prompt for "sprawl follow-up" cannot be empty/,
        },
        { args: ['follow-up', 'run-123', 'ok', 'extra'], pattern: /Unexpected extra positional/ },
        { args: ['follow-up', 'run-123', 'ok', '--add-agents', '0'], pattern: /integer >= 1/ },
        {
          args: ['follow-up', 'run-123', 'ok', '--follow-up', 'dup'],
          pattern: /Unknown option "--follow-up"/,
        },
        { args: ['resume', 'run-123', '--add-agents', '2'], pattern: /requires "--follow-up"/ },
        { args: ['run', 'prompt', '--add-agents', '2'], pattern: /Unknown option "--add-agents"/ },
        { args: ['run', 'prompt', '--follow-up', 'x'], pattern: /Unknown option "--follow-up"/ },
      ]
    for (const { args, pattern } of invalidFollowUps) {
      expect(() => parseCliArgs(args)).toThrow(CliParseError)
      expect(() => parseCliArgs(args)).toThrow(pattern)
    }
  })

  it('parses repeatable --model, --thinking, and --effort overrides on run, resume, and follow-up and rejects malformed syntax', () => {
    const runParsed = parseCliArgs([
      'run',
      '--pool',
      'agy',
      'pi',
      'opencode',
      '--model',
      'agy=claude-opus-5-5-high',
      '--model=pi=openai-codex/gpt-6.3-astra',
      '--model',
      'opencode=anthropic/claude-sonnet-5-5',
      '--thinking',
      'agy=xhigh',
      '--effort=pi=high',
      '--thinking',
      'opencode=high',
      'Solve distributed lock bug',
    ])
    expect(runParsed).toEqual({
      kind: 'run',
      prompt: 'Solve distributed lock bug',
      overrides: {
        pool: ['agy', 'pi', 'opencode'],
        modelOverrides: {
          agy: 'claude-opus-5-5-high',
          pi: 'openai-codex/gpt-6.3-astra',
          opencode: 'anthropic/claude-sonnet-5-5',
        },
        thinkingOverrides: {
          agy: 'xhigh',
          pi: 'high',
          opencode: 'high',
        },
      },
      json: false,
    })

    // Later flag for the same profile wins cleanly
    const resumeParsed = parseCliArgs([
      'resume',
      'run-42',
      '--thinking',
      'agy=low',
      '--effort',
      'agy=max',
      '--model',
      'agy=gemini-4-neon-high',
    ])
    expect(resumeParsed).toEqual({
      kind: 'resume',
      runId: 'run-42',
      overrides: {
        modelOverrides: { agy: 'gemini-4-neon-high' },
        thinkingOverrides: { agy: 'max' },
      },
      json: false,
    })

    const followUpParsed = parseCliArgs([
      'follow-up',
      'run-42',
      'Try alternative index',
      '--model',
      'pi=openai-codex/gpt-6.3-astra',
      '--thinking=pi=medium',
    ])
    expect(followUpParsed).toEqual({
      kind: 'follow-up',
      runId: 'run-42',
      prompt: 'Try alternative index',
      overrides: {
        modelOverrides: { pi: 'openai-codex/gpt-6.3-astra' },
        thinkingOverrides: { pi: 'medium' },
      },
      json: false,
    })

    const helpText = formatCommandHelp('sprawl', '0.3.0', 'run')
    expect(helpText).toContain('--model <profile>=<model>')
    expect(helpText).toContain('--thinking, --effort <profile>=<level>')

    const malformed: Array<{ readonly args: readonly string[]; readonly pattern: RegExp }> = [
      { args: ['run', 'p', '--model', 'agy-no-equals'], pattern: /expected "<profile>=<model>"/ },
      { args: ['run', 'p', '--model', '=claude-opus'], pattern: /profile name before "="/ },
      { args: ['run', 'p', '--model', 'agy='], pattern: /model after "="/ },
      { args: ['run', 'p', '--model', 'bad name=opus'], pattern: /cannot contain whitespace/ },
      { args: ['run', 'p', '--thinking', 'agy'], pattern: /expected "<profile>=<level>"/ },
      { args: ['run', 'p', '--effort', 'pi='], pattern: /level after "="/ },
    ]
    for (const { args, pattern } of malformed) {
      expect(() => parseCliArgs(args)).toThrow(CliParseError)
      expect(() => parseCliArgs(args)).toThrow(pattern)
    }
  })

  it('parses --theme <auto|dark|light> on launcher, run, resume, follow-up, and rejects invalid themes', () => {
    expect(parseCliArgs(['--theme', 'light'])).toEqual({ kind: 'help', launcherTheme: 'light' })
    expect(parseCliArgs(['--theme=dark'])).toEqual({ kind: 'help', launcherTheme: 'dark' })
    expect(parseCliArgs(['--theme', 'auto'])).toEqual({ kind: 'help', launcherTheme: 'auto' })

    expect(parseCliArgs(['run', 'Solve bug', '--theme', 'light'])).toEqual({
      kind: 'run',
      prompt: 'Solve bug',
      overrides: { theme: 'light' },
      json: false,
    })

    expect(parseCliArgs(['--theme', 'light', 'run', 'Solve bug'])).toEqual({
      kind: 'run',
      prompt: 'Solve bug',
      overrides: { theme: 'light' },
      json: false,
    })

    // Subcommand --theme overrides leading top-level --theme
    expect(parseCliArgs(['--theme', 'light', 'run', '--theme=dark', 'Solve bug'])).toEqual({
      kind: 'run',
      prompt: 'Solve bug',
      overrides: { theme: 'dark' },
      json: false,
    })

    expect(parseCliArgs(['run', '--pool', 'agy', 'pi', '--theme', 'light', 'Solve bug'])).toEqual({
      kind: 'run',
      prompt: 'Solve bug',
      overrides: { pool: ['agy', 'pi'], theme: 'light' },
      json: false,
    })

    expect(parseCliArgs(['resume', 'run-42', '--theme=light'])).toEqual({
      kind: 'resume',
      runId: 'run-42',
      overrides: { theme: 'light' },
      json: false,
    })

    expect(parseCliArgs(['follow-up', 'run-42', 'Dig deeper', '--theme', 'dark'])).toEqual({
      kind: 'follow-up',
      runId: 'run-42',
      prompt: 'Dig deeper',
      overrides: { theme: 'dark' },
      json: false,
    })

    expect(formatCommandHelp('sprawl', '0.6.0')).toContain('--theme <auto|dark|light>')
    expect(formatCommandHelp('sprawl', '0.6.0', 'run')).toContain('--theme <auto|dark|light>')

    for (const bad of [
      ['--theme'],
      ['--theme', 'sepia'],
      ['--theme=neon'],
      ['run', 'prompt', '--theme'],
      ['run', 'prompt', '--theme', 'solarized'],
    ]) {
      expect(() => parseCliArgs(bad)).toThrow(CliParseError)
    }
  })

  it('parses sprawl update [--check] [--json] [--help] and rejects invalid arguments', () => {
    expect(parseCliArgs(['update'])).toEqual({ kind: 'update', check: false, json: false })
    expect(parseCliArgs(['update', '--check'])).toEqual({
      kind: 'update',
      check: true,
      json: false,
    })
    expect(parseCliArgs(['update', '--json'])).toEqual({
      kind: 'update',
      check: false,
      json: true,
    })
    expect(parseCliArgs(['update', '--check', '--json'])).toEqual({
      kind: 'update',
      check: true,
      json: true,
    })
    expect(parseCliArgs(['update', '--help'])).toEqual({ kind: 'help', command: 'update' })
    expect(parseCliArgs(['update', '-h'])).toEqual({ kind: 'help', command: 'update' })

    expect(formatCommandHelp('sprawl', '0.33.0')).toContain('sprawl update [--check] [--json]')
    expect(formatCommandHelp('sprawl', '0.33.0')).toContain('SPRAWL_NO_AUTO_UPDATE=1')
    expect(formatCommandHelp('sprawl', '0.33.0', 'update')).toContain('--check')

    for (const bad of [
      ['update', 'extra'],
      ['update', '--'],
      ['update', '--check=true'],
      ['update', '--json=1'],
      ['update', '--unknown'],
    ]) {
      expect(() => parseCliArgs(bad)).toThrow(CliParseError)
    }
  })
})
