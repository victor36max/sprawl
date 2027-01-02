import { describe, expect, it } from 'vitest'
import {
  ConfigError,
  DEFAULT_RUN_CONFIG,
  normalizeHarnessProfile,
  parseConfigObject,
} from '@/config/schema'

describe('config schema validation', () => {
  it('accepts the documented harness pool config shape including effort and thinking and strips legacy keys gracefully', () => {
    const parsed = parseConfigObject(
      {
        defaultPool: ['agy-high', 'pi-default'],
        criticProfile: 'pi-default',
        profiles: {
          'agy-high': {
            harness: 'agy',
            effort: 'high',
          },
          'pi-default': {
            harness: 'pi',
            thinking: 'high',
          },
          'custom-shell': {
            harness: 'shell',
            command: './scripts/agent.sh',
            extraArgs: ['--fast'],
          },
        },
        branchFactor: 4,
        leadFraming: false,
        maxDepth: 2,
        maxAgents: 12,
        maxConcurrent: 4,
        maxTime: '60m',
        maxCost: 25.5,
        verify: 'bun test',
        verifyMode: 'numeric',
        targetScore: 99.5,
        direction: 'min',
        workspaceMode: 'shared',
        sandbox: true,
        headless: true,
        output: './out',
      },
      '.sprawl/config.json',
    )

    expect(parsed.defaultPool).toEqual(['agy-high', 'pi-default'])
    expect(parsed.profiles?.['pi-default']?.thinking).toBe('high')
    expect(parsed.workspaceMode).toBe('shared')
    expect('leadFraming' in parsed).toBe(false)
    expect('criticProfile' in parsed).toBe(false)
    expect('verify' in parsed).toBe(false)
    expect('verifyMode' in parsed).toBe(false)
    expect('targetScore' in parsed).toBe(false)
    expect('direction' in parsed).toBe(false)
    expect(DEFAULT_RUN_CONFIG).toEqual({
      branchFactor: 3,
      maxDepth: 3,
      maxAgents: 20,
      maxConcurrent: 6,
      workspaceMode: 'auto',
      theme: 'auto',
      sandbox: false,
      headless: false,
    })
  })

  it('validates workspaceMode values strictly', () => {
    for (const mode of ['auto', 'worktree', 'shared', 'sandbox'] as const) {
      expect(parseConfigObject({ workspaceMode: mode }, '.sprawl/config.json').workspaceMode).toBe(
        mode,
      )
    }

    expect(() => parseConfigObject({ workspaceMode: 'invalid' }, '.sprawl/config.json')).toThrow(
      ConfigError,
    )
  })

  it('rejects unknown top-level and profile keys strictly', () => {
    expect(() => parseConfigObject({ unknownKey: true }, '.sprawl/config.json')).toThrow(
      ConfigError,
    )

    expect(() =>
      parseConfigObject(
        {
          profiles: {
            bad: {
              harness: 'agy',
              unexpectedField: 123,
            },
          },
        },
        '.sprawl/config.json',
      ),
    ).toThrow(/Invalid configuration in \.sprawl\/config\.json/)
  })

  it('rejects shell and acp profiles without a command, invalid durations, and blank profile names', () => {
    expect(() =>
      parseConfigObject(
        {
          profiles: {
            'broken-shell': { harness: 'shell' },
          },
        },
        'test.json',
      ),
    ).toThrow(/shell harness profiles must specify a non-empty "command"/)

    expect(() =>
      parseConfigObject(
        {
          profiles: {
            'broken-acp': { harness: 'acp' },
          },
        },
        'test.json',
      ),
    ).toThrow(/acp harness profiles must specify a non-empty "command"/)

    const parsedAcp = parseConfigObject(
      {
        defaultPool: ['my-acp'],
        profiles: {
          'my-acp': {
            harness: 'acp',
            command: 'goose-acp',
            extraArgs: ['--stdio'],
            model: 'claude-sonnet',
            effort: 'high',
          },
        },
      },
      'test.json',
    )
    expect(parsedAcp.profiles?.['my-acp']?.harness).toBe('acp')
    expect(parsedAcp.profiles?.['my-acp']?.command).toBe('goose-acp')
    expect(parsedAcp.profiles?.['my-acp']?.extraArgs).toEqual(['--stdio'])

    expect(() => parseConfigObject({ maxTime: 'not-a-duration' }, 'test.json')).toThrow(
      /Invalid duration "not-a-duration"/,
    )

    expect(parseConfigObject({ theme: 'light' }, 'test.json').theme).toBe('light')
    expect(parseConfigObject({ theme: 'dark' }, 'test.json').theme).toBe('dark')
    expect(parseConfigObject({ theme: 'auto' }, 'test.json').theme).toBe('auto')
    expect(() => parseConfigObject({ theme: 'neon' }, 'test.json')).toThrow(/Invalid configuration/)

    expect(() =>
      parseConfigObject(
        {
          profiles: {
            '   ': { harness: 'agy' },
          },
        },
        'test.json',
      ),
    ).toThrow(/profile name must be a non-empty string/)
  })

  it('normalizes harness profiles omitting undefined optional properties', () => {
    const profile = normalizeHarnessProfile('agy-high', {
      harness: 'agy',
      effort: 'high',
      extraArgs: ['--foo'],
    })

    expect(profile).toEqual({
      name: 'agy-high',
      harness: 'agy',
      effort: 'high',
      extraArgs: ['--foo'],
    })
    expect('model' in profile).toBe(false)
    expect('thinking' in profile).toBe(false)
  })

  it('strips literal "default" from effort and thinking in normalizeHarnessProfile', () => {
    const agyDefault = normalizeHarnessProfile('agy-default', {
      harness: 'agy',
      effort: 'default',
      thinking: ' default ',
    })
    expect(agyDefault).toEqual({
      name: 'agy-default',
      harness: 'agy',
    })
    expect('effort' in agyDefault).toBe(false)
    expect('thinking' in agyDefault).toBe(false)

    const piDefault = normalizeHarnessProfile('pi-default', {
      harness: 'pi',
      thinking: 'default',
    })
    expect(piDefault).toEqual({
      name: 'pi-default',
      harness: 'pi',
    })
    expect('thinking' in piDefault).toBe(false)
  })

  it('validates and normalizes optional profile capabilities while remaining backward-compatible', () => {
    const parsed = parseConfigObject(
      {
        profiles: {
          'claude-deep': {
            harness: 'claude',
            model: 'claude-opus-4',
            capabilities: ['Deep-Reasoning', ' falsifier ', 'deep-reasoning'],
          },
          'codex-legacy': {
            harness: 'codex',
          },
        },
      },
      'test.json',
    )

    const claudeProfile = normalizeHarnessProfile('claude-deep', parsed.profiles!['claude-deep']!)
    expect(claudeProfile.capabilities).toEqual(['deep-reasoning', 'falsifier'])

    const legacyProfile = normalizeHarnessProfile('codex-legacy', parsed.profiles!['codex-legacy']!)
    expect('capabilities' in legacyProfile).toBe(false)

    const grokParsed = parseConfigObject(
      {
        defaultPool: ['grok-main'],
        profiles: {
          'grok-main': {
            harness: 'grok',
            model: 'grok-4.7',
            effort: 'xhigh',
          },
        },
      },
      'test.json',
    )
    expect(normalizeHarnessProfile('grok-main', grokParsed.profiles!['grok-main']!)).toEqual({
      name: 'grok-main',
      harness: 'grok',
      model: 'grok-4.7',
      effort: 'xhigh',
    })

    expect(() =>
      parseConfigObject(
        {
          profiles: {
            bad: { harness: 'agy', capabilities: ['   '] },
          },
        },
        'test.json',
      ),
    ).toThrow(/Invalid configuration/)
  })
})
