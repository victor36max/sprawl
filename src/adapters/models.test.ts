import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isProcessGroupAlive } from '@/adapters/process'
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
  parseOpenCodeModelsOutput,
  parsePiListModelsOutput,
} from '@/adapters/models'

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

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

  it('parses opencode models output into provider/model IDs, preserves nested slashes, strips ANSI/CR, and ignores invalid lines', () => {
    const raw = [
      '\r⠋ Loading models...\r\u001b[36manthropic/claude-sonnet-5-5\u001b[0m',
      'openai/gpt-6.1-sol',
      'openrouter/anthropic/claude-3.5-sonnet',
      'openai/gpt-6.1-sol',
      'openai/gpt-6.1-sol#high',
      'missing-slash',
      '/leading-slash',
      'trailing-slash/',
      'Error: failed to connect',
      '',
    ].join('\n')

    expect(parseOpenCodeModelsOutput(raw)).toEqual([
      {
        id: 'anthropic/claude-sonnet-5-5',
        label: 'anthropic/claude-sonnet-5-5',
        provider: 'anthropic',
      },
      {
        id: 'openai/gpt-6.1-sol',
        label: 'openai/gpt-6.1-sol',
        provider: 'openai',
      },
      {
        id: 'openrouter/anthropic/claude-3.5-sonnet',
        label: 'openrouter/anthropic/claude-3.5-sonnet',
        provider: 'openrouter',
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
    expect(getThinkingLevelsForHarness('opencode')).toEqual([
      'default',
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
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
    expect(getNativeThinkingField('opencode')).toBe('effort')
    expect(getNativeThinkingField('shell')).toBe('effort')

    expect(isValidThinkingLevelForHarness('agy', 'xhigh')).toBe(true)
    expect(isValidThinkingLevelForHarness('agy', 'minimal')).toBe(false)
    expect(isValidThinkingLevelForHarness('pi', 'minimal')).toBe(true)
    expect(isValidThinkingLevelForHarness('claude', 'xhigh')).toBe(false)
    expect(isValidThinkingLevelForHarness('codex', 'max')).toBe(false)
    expect(isValidThinkingLevelForHarness('opencode', 'minimal')).toBe(true)
    expect(isValidThinkingLevelForHarness('opencode', 'xhigh')).toBe(true)
    expect(isValidThinkingLevelForHarness('opencode', 'off')).toBe(false)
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

    const opencodeV2Stub = createExecutableStub(
      tempDir,
      'fake-opencode-v2',
      [
        '#!/bin/sh',
        'if [ "$1" = "models" ] && [ "$2" = "--standalone" ]; then',
        '  printf "anthropic/claude-sonnet-5-5\\n"',
        '  printf "openai/gpt-6.1-sol\\n"',
        '  exit 0',
        'fi',
        'exit 1',
        '',
      ].join('\n'),
    )
    const opencodeV2Models = await listAvailableModels('opencode', {
      command: opencodeV2Stub,
      timeoutMs: 8_000,
    })
    expect(opencodeV2Models).toEqual([
      {
        id: 'anthropic/claude-sonnet-5-5',
        label: 'anthropic/claude-sonnet-5-5',
        provider: 'anthropic',
      },
      {
        id: 'openai/gpt-6.1-sol',
        label: 'openai/gpt-6.1-sol',
        provider: 'openai',
      },
    ])

    // Falls back to bare `opencode models` when `--standalone` is rejected (v1 compatibility)
    const opencodeV1Stub = createExecutableStub(
      tempDir,
      'fake-opencode-v1',
      [
        '#!/bin/sh',
        'if [ "$1" = "models" ] && [ "$#" -eq 1 ]; then',
        '  printf "google/gemini-3-pro\\n"',
        '  exit 0',
        'fi',
        'exit 1',
        '',
      ].join('\n'),
    )
    const opencodeV1Models = await listAvailableModels('opencode', {
      command: opencodeV1Stub,
      timeoutMs: 8_000,
    })
    expect(opencodeV1Models).toEqual([
      { id: 'google/gemini-3-pro', label: 'google/gemini-3-pro', provider: 'google' },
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

  it('aborts hanging discovery cleanly, drains grandchild process groups, and skips cache writes', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sprawl-models-abort-'))
    tempDirs.push(tempDir)
    const pidFile = join(tempDir, 'pids.txt')
    const modeFlag = join(tempDir, 'succeed.flag')

    const stubPath = createExecutableStub(
      tempDir,
      'abortable-agy',
      [
        `#!${process.execPath}`,
        "import { spawn } from 'node:child_process'",
        "import { existsSync, writeFileSync } from 'node:fs'",
        `if (existsSync(${JSON.stringify(modeFlag)})) {`,
        '  process.stdout.write("claude-opus-5-5-high\\tClaude Opus 5.5 (High)\\n")',
        '  process.exit(0)',
        '}',
        `const grandchild = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' })`,
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid) + '\\n' + String(grandchild.pid) + '\\n', 'utf8')`,
        'setInterval(() => {}, 1000)',
        '',
      ].join('\n'),
    )

    const waitForPidFile = async (): Promise<{ parentPid: number; grandchildPid: number }> => {
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        if (existsSync(pidFile)) {
          const lines = readFileSync(pidFile, 'utf8').trim().split('\n')
          const parentPid = Number(lines[0])
          const grandchildPid = Number(lines[1])
          if (Number.isInteger(parentPid) && Number.isInteger(grandchildPid)) {
            return { parentPid, grandchildPid }
          }
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 15))
      }
      throw new Error('Timed out waiting for discovery stub PID file')
    }

    // 1. Abort mid-flight -> drains parent + stubborn SIGTERM-ignoring grandchild and skips cache
    const controller = new AbortController()
    const abortRun = listAvailableModels('agy', {
      command: stubPath,
      timeoutMs: 10_000,
      signal: controller.signal,
    })

    const { parentPid, grandchildPid } = await waitForPidFile()
    expect(isProcessGroupAlive(parentPid)).toBe(true)
    expect(isPidAlive(grandchildPid)).toBe(true)

    controller.abort()
    const abortedResult = await abortRun
    expect(abortedResult).toEqual([])
    expect(isProcessGroupAlive(parentPid)).toBe(false)
    expect(isPidAlive(grandchildPid)).toBe(false)

    // 2. Timeout also drains grandchild process group cleanly before resolving
    rmSync(pidFile, { force: true })
    const timedOutRun = listAvailableModels('agy', {
      command: stubPath,
      timeoutMs: 250,
    })
    const timedOutPids = await waitForPidFile()
    expect(await timedOutRun).toEqual([])
    expect(isProcessGroupAlive(timedOutPids.parentPid)).toBe(false)
    expect(isPidAlive(timedOutPids.grandchildPid)).toBe(false)

    // 3. Neither abort nor timeout polluted the cache -> subsequent call succeeds without forceRefresh
    writeFileSync(modeFlag, 'ok\n', 'utf8')
    const recovered = await listAvailableModels('agy', {
      command: stubPath,
      timeoutMs: 8_000,
    })
    expect(recovered).toEqual([{ id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' }])

    // 4. Pre-aborted signal returns [] immediately without reading cache or spawning
    const alreadyAborted = new AbortController()
    alreadyAborted.abort()
    expect(
      await listAvailableModels('agy', { command: stubPath, signal: alreadyAborted.signal }),
    ).toEqual([])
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
