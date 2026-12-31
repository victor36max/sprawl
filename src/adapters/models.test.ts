import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyProfileThinkingLevel,
  clearModelDiscoveryCache,
  getCuratedModelsForHarness,
  getNativeThinkingField,
  getProfileThinkingLevel,
  getThinkingLevelsForHarness,
  isValidThinkingLevelForHarness,
  listAvailableModels,
  parseAgyModelsOutput,
  parsePiListModelsOutput,
} from '@/adapters/models'

function createExecutableStub(dir: string, name: string, script: string): string {
  const filePath = join(dir, name)
  writeFileSync(filePath, script, 'utf8')
  chmodSync(filePath, 0o755)
  return filePath
}

describe('adapters/models', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    clearModelDiscoveryCache()
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('parses agy models output including status lines, spinner CR frames, ANSI codes, tabs, spaces, and malformed lines', () => {
    const raw = [
      '\r⠋ Fetching available models...\r⠙ Fetching available models...\r',
      'Fetching available models...',
      'ID\tDisplay Name',
      '---',
      '\u001b[36mgemini-4-neon-high\u001b[0m\tGemini Neon (High)',
      'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
      'claude-opus-5-5-high\tDuplicate Should Be Ignored',
      '\r⠏ Fetching available models...\rgemini-4-carbon-medium        Gemini Carbon (Medium)',
      'malformed-single-token',
      'not valid id with spaces\tIgnored',
      'Error: temporary warning',
      '',
    ].join('\n')

    expect(parseAgyModelsOutput(raw)).toEqual([
      { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
      { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' },
    ])
  })

  it('parses pi --list-models table output into provider/model IDs with metadata and skips malformed rows', () => {
    const raw = [
      'provider      model          context  max-out  thinking  images',
      '------------  -------------  -------  -------  --------  ------',
      'openai-codex  gpt-6.3-astra  272K     128K     yes       yes   ',
      'anthropic     claude-opus    200K     32K      no        yes   ',
      'openai-codex  gpt-6.3-astra  272K     128K     yes       yes   ',
      'singlecolumnonly',
      'bad!provider  good-model     100K     16K      yes       no    ',
      '',
    ].join('\n')

    expect(parsePiListModelsOutput(raw)).toEqual([
      {
        id: 'openai-codex/gpt-6.3-astra',
        label: 'openai-codex/gpt-6.3-astra',
        provider: 'openai-codex',
        contextWindow: '272K',
        maxOutput: '128K',
        supportsThinking: true,
      },
      {
        id: 'anthropic/claude-opus',
        label: 'anthropic/claude-opus',
        provider: 'anthropic',
        contextWindow: '200K',
        maxOutput: '32K',
        supportsThinking: false,
      },
    ])
  })

  it('exports harness-specific thinking levels and maps unified thinking/effort cleanly', () => {
    expect(getThinkingLevelsForHarness('agy')).toEqual([
      'default',
      'none',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    expect(getThinkingLevelsForHarness('pi')).toEqual([
      'default',
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    expect(getThinkingLevelsForHarness('claude')).toEqual([
      'default',
      'low',
      'medium',
      'high',
      'max',
    ])
    expect(getThinkingLevelsForHarness('codex')).toEqual([
      'default',
      'low',
      'medium',
      'high',
      'xhigh',
    ])
    expect(getThinkingLevelsForHarness('shell')).toEqual([
      'default',
      'low',
      'medium',
      'high',
      'max',
    ])

    expect(getNativeThinkingField('pi')).toBe('thinking')
    expect(getNativeThinkingField('agy')).toBe('effort')
    expect(getNativeThinkingField('claude')).toBe('effort')
    expect(getNativeThinkingField('codex')).toBe('effort')
    expect(getNativeThinkingField('shell')).toBe('effort')

    expect(isValidThinkingLevelForHarness('agy', 'xhigh')).toBe(true)
    expect(isValidThinkingLevelForHarness('agy', 'minimal')).toBe(false)
    expect(isValidThinkingLevelForHarness('pi', 'minimal')).toBe(true)
    expect(isValidThinkingLevelForHarness('claude', 'xhigh')).toBe(false)
    expect(isValidThinkingLevelForHarness('codex', 'max')).toBe(false)
    expect(isValidThinkingLevelForHarness('shell', 'custom-budget-42')).toBe(true)
    expect(isValidThinkingLevelForHarness('shell', '   ')).toBe(false)

    // Backward-compatible reads + opposing legacy field cleanup on write
    const piWithLegacy = { name: 'pi', harness: 'pi' as const, effort: 'medium' }
    expect(getProfileThinkingLevel(piWithLegacy)).toBe('medium')
    const piUpdated = applyProfileThinkingLevel(piWithLegacy, 'xhigh')
    expect(piUpdated).toEqual({ name: 'pi', harness: 'pi', thinking: 'xhigh' })
    expect('effort' in piUpdated).toBe(false)

    const agyWithLegacy = { name: 'agy', harness: 'agy' as const, thinking: 'high' }
    expect(getProfileThinkingLevel(agyWithLegacy)).toBe('high')
    const agyUpdated = applyProfileThinkingLevel(agyWithLegacy, 'max')
    expect(agyUpdated).toEqual({ name: 'agy', harness: 'agy', effort: 'max' })
    expect('thinking' in agyUpdated).toBe(false)

    const agyDefault = applyProfileThinkingLevel(agyUpdated, 'default')
    expect(agyDefault).toEqual({ name: 'agy', harness: 'agy' })
    expect('effort' in agyDefault).toBe(false)
    expect('thinking' in agyDefault).toBe(false)
  })

  it('discovers models from stub agy and pi executables with in-memory caching and forceRefresh', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sprawl-models-'))
    tempDirs.push(tempDir)
    const counterPath = join(tempDir, 'agy-count.txt')

    const agyStub = createExecutableStub(
      tempDir,
      'fake-agy',
      [
        '#!/bin/sh',
        `echo x >> "${counterPath}"`,
        'if [ "$1" = "models" ]; then',
        '  printf "Fetching available models...\\n"',
        '  printf "claude-opus-5-5-high\\tClaude Opus 5.5 (High)\\n"',
        '  printf "gemini-4-neon-high\\tGemini Neon (High)\\n"',
        '  exit 0',
        'fi',
        'exit 1',
        '',
      ].join('\n'),
    )

    const piStub = createExecutableStub(
      tempDir,
      'fake-pi',
      [
        '#!/bin/sh',
        'if [ "$1" = "--list-models" ]; then',
        '  printf "provider      model          context  max-out  thinking  images\\n"',
        '  printf "openai-codex  gpt-6.3-astra  272K     128K     yes       yes\\n"',
        '  exit 0',
        'fi',
        'exit 1',
        '',
      ].join('\n'),
    )

    const firstAgy = await listAvailableModels('agy', { command: agyStub, timeoutMs: 8_000 })
    const secondAgy = await listAvailableModels('agy', { command: agyStub, timeoutMs: 8_000 })
    expect(firstAgy).toEqual([
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
      { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
    ])
    expect(secondAgy).toEqual(firstAgy)
    expect(readFileSync(counterPath, 'utf8').trim().split('\n')).toHaveLength(1)

    await listAvailableModels('agy', { command: agyStub, forceRefresh: true, timeoutMs: 8_000 })
    expect(readFileSync(counterPath, 'utf8').trim().split('\n')).toHaveLength(2)

    const piModels = await listAvailableModels('pi', { command: piStub, timeoutMs: 8_000 })
    expect(piModels).toEqual([
      {
        id: 'openai-codex/gpt-6.3-astra',
        label: 'openai-codex/gpt-6.3-astra',
        provider: 'openai-codex',
        contextWindow: '272K',
        maxOutput: '128K',
        supportsThinking: true,
      },
    ])
  }, 15_000)

  it('degrades gracefully to empty list on missing binary, non-zero exit, and timeout', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sprawl-models-err-'))
    tempDirs.push(tempDir)

    const missing = await listAvailableModels('agy', {
      command: join(tempDir, 'does-not-exist-agy'),
    })
    expect(missing).toEqual([])

    const failingStub = createExecutableStub(
      tempDir,
      'fail-pi',
      ['#!/bin/sh', 'echo "boom" >&2', 'exit 2', ''].join('\n'),
    )
    expect(await listAvailableModels('pi', { command: failingStub })).toEqual([])

    const hangingStub = createExecutableStub(
      tempDir,
      'hang-agy',
      ['#!/bin/sh', 'exec sleep 30', ''].join('\n'),
    )
    const start = Date.now()
    const timedOut = await listAvailableModels('agy', {
      command: hangingStub,
      timeoutMs: 120,
    })
    expect(timedOut).toEqual([])
    expect(Date.now() - start).toBeLessThan(5_000)
  }, 15_000)

  it('returns curated presets for claude and codex and empty list for shell or when presets disabled', async () => {
    expect(getCuratedModelsForHarness('claude').map((m) => m.id)).toEqual([
      'sonnet',
      'opus',
      'haiku',
    ])
    expect(getCuratedModelsForHarness('codex').length).toBeGreaterThan(0)
    expect(getCuratedModelsForHarness('shell')).toEqual([])

    expect(await listAvailableModels('claude')).toEqual(getCuratedModelsForHarness('claude'))
    expect(await listAvailableModels('codex')).toEqual(getCuratedModelsForHarness('codex'))
    expect(await listAvailableModels('shell')).toEqual([])
    expect(await listAvailableModels('claude', { includeCuratedPresets: false })).toEqual([])
  })
})
