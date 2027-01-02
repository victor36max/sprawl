import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isProcessGroupAlive } from '@/adapters/process'
import { createFakeNodeCliSync } from '../../tools/test-fake-cli'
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
  parseClaudeSettingsModels,
  parseCodexModelsJson,
  parseGrokModelsOutput,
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
  return createFakeNodeCliSync(dir, name, script)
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
      'xhigh',
      'max',
      'ultracode',
    ])
    expect(getThinkingLevelsForHarness('codex')).toEqual([
      'default',
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra',
      'persistent',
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
    expect(getThinkingLevelsForHarness('grok')).toEqual([
      'default',
      'none',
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
    expect(getNativeThinkingField('grok')).toBe('effort')
    expect(getNativeThinkingField('shell')).toBe('effort')

    expect(isValidThinkingLevelForHarness('agy', 'xhigh')).toBe(true)
    expect(isValidThinkingLevelForHarness('agy', 'minimal')).toBe(false)
    expect(isValidThinkingLevelForHarness('pi', 'minimal')).toBe(true)
    expect(isValidThinkingLevelForHarness('claude', 'xhigh')).toBe(true)
    expect(isValidThinkingLevelForHarness('claude', 'ultracode')).toBe(true)
    expect(isValidThinkingLevelForHarness('claude', 'ultra')).toBe(false)
    expect(isValidThinkingLevelForHarness('codex', 'none')).toBe(true)
    expect(isValidThinkingLevelForHarness('codex', 'minimal')).toBe(true)
    expect(isValidThinkingLevelForHarness('codex', 'max')).toBe(true)
    expect(isValidThinkingLevelForHarness('codex', 'ultra')).toBe(true)
    expect(isValidThinkingLevelForHarness('codex', 'persistent')).toBe(true)
    expect(isValidThinkingLevelForHarness('codex', 'ultracode')).toBe(false)
    expect(isValidThinkingLevelForHarness('opencode', 'minimal')).toBe(true)
    expect(isValidThinkingLevelForHarness('opencode', 'xhigh')).toBe(true)
    expect(isValidThinkingLevelForHarness('opencode', 'off')).toBe(false)
    expect(isValidThinkingLevelForHarness('grok', 'none')).toBe(true)
    expect(isValidThinkingLevelForHarness('grok', 'xhigh')).toBe(true)
    expect(isValidThinkingLevelForHarness('grok', 'max')).toBe(true)
    expect(isValidThinkingLevelForHarness('grok', 'off')).toBe(false)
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
        "import { appendFileSync } from 'node:fs'",
        `appendFileSync(${JSON.stringify(counterPath)}, 'x\\n', 'utf8')`,
        'if (process.argv[2] === "models") {',
        '  process.stdout.write("Fetching available models...\\n")',
        '  process.stdout.write("claude-opus-5-5-high\\tClaude Opus 5.5 (High)\\n")',
        '  process.stdout.write("gemini-4-neon-high\\tGemini Neon (High)\\n")',
        '  process.exit(0)',
        '}',
        'process.exit(1)',
        '',
      ].join('\n'),
    )

    const piStub = createExecutableStub(
      tempDir,
      'fake-pi',
      [
        'if (process.argv[2] === "--list-models") {',
        '  process.stdout.write("provider      model          context  max-out  thinking  images\\n")',
        '  process.stdout.write("openai-codex  gpt-6.3-astra  272K     128K     yes       yes\\n")',
        '  process.exit(0)',
        '}',
        'process.exit(1)',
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
        'if (process.argv[2] === "models" && process.argv[3] === "--standalone") {',
        '  process.stdout.write("anthropic/claude-sonnet-5-5\\n")',
        '  process.stdout.write("openai/gpt-6.1-sol\\n")',
        '  process.exit(0)',
        '}',
        'process.exit(1)',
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
        'if (process.argv[2] === "models" && process.argv.length === 3) {',
        '  process.stdout.write("google/gemini-3-pro\\n")',
        '  process.exit(0)',
        '}',
        'process.exit(1)',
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

    // Abort on `--standalone` does not invoke bare `opencode models` fallback
    const opencodeAbortLog = join(tempDir, 'opencode-abort-calls.txt')
    const opencodeAbortStub = createExecutableStub(
      tempDir,
      'fake-opencode-abort',
      [
        "import { appendFileSync } from 'node:fs'",
        `appendFileSync(${JSON.stringify(opencodeAbortLog)}, process.argv.slice(2).join(' ') + '\\n', 'utf8')`,
        'if (process.argv[3] === "--standalone") {',
        '  setInterval(() => {}, 1000)',
        '} else {',
        '  process.stdout.write("google/gemini-3-pro\\n")',
        '  process.exit(0)',
        '}',
        '',
      ].join('\n'),
    )
    const abortController = new AbortController()
    const abortPending = listAvailableModels('opencode', {
      command: opencodeAbortStub,
      timeoutMs: 8_000,
      signal: abortController.signal,
    })
    const waitDeadline = Date.now() + 5_000
    while (!existsSync(opencodeAbortLog) && Date.now() < waitDeadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 15))
    }
    expect(existsSync(opencodeAbortLog)).toBe(true)
    abortController.abort()
    expect(await abortPending).toEqual([])
    expect(readFileSync(opencodeAbortLog, 'utf8').trim().split('\n')).toEqual([
      'models --standalone',
    ])

    // Fallback shares remaining timeout budget when `--standalone` fails slowly
    const opencodeBudgetStub = createExecutableStub(
      tempDir,
      'fake-opencode-budget',
      [
        'if (process.argv[3] === "--standalone") {',
        '  setTimeout(() => process.exit(1), 150)',
        '} else {',
        '  setInterval(() => {}, 1000)',
        '}',
        '',
      ].join('\n'),
    )
    const budgetStart = Date.now()
    expect(
      await listAvailableModels('opencode', { command: opencodeBudgetStub, timeoutMs: 800 }),
    ).toEqual([])
    expect(Date.now() - budgetStart).toBeLessThan(4_000)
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
      ['console.error("boom")', 'process.exit(2)', ''].join('\n'),
    )
    expect(await listAvailableModels('pi', { command: failingStub })).toEqual([])

    const hangingStub = createExecutableStub(
      tempDir,
      'hang-agy',
      ['setInterval(() => {}, 1000)', ''].join('\n'),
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
    if (process.platform !== 'win32') {
      expect(isProcessGroupAlive(parentPid)).toBe(true)
    }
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

  it('parses codex debug models / models_cache.json payloads, filtering hidden entries and sorting by priority', () => {
    const raw = JSON.stringify({
      models: [
        {
          slug: 'gpt-6.2-sol',
          display_name: 'GPT-6.2-Sol',
          visibility: 'list',
          priority: 2,
          context_window: 500000,
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'ultra' }],
        },
        {
          slug: 'codex-auto-review',
          display_name: 'Codex Auto Review',
          visibility: 'hide',
          priority: 0,
          context_window: 272000,
        },
        {
          slug: 'gpt-6.3-astra',
          display_name: 'GPT-6.3-Astra',
          visibility: 'list',
          priority: 1,
          context_window: 272000,
          default_reasoning_level: 'low',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'persistent' }],
        },
        {
          slug: 'gpt-6.3-astra',
          display_name: 'Duplicate Should Be Ignored',
          visibility: 'list',
          priority: 99,
        },
        {
          slug: 'gpt-long-1m',
          display_name: 'GPT Long 1M',
          context_window: 1000000,
          default_reasoning_level: 'none',
        },
        {
          slug: 'bad slug with spaces',
          display_name: 'Ignored',
        },
      ],
    })

    expect(parseCodexModelsJson(raw)).toEqual([
      {
        id: 'gpt-6.3-astra',
        label: 'GPT-6.3-Astra',
        provider: 'openai',
        contextWindow: '272K',
        supportsThinking: true,
      },
      {
        id: 'gpt-6.2-sol',
        label: 'GPT-6.2-Sol',
        provider: 'openai',
        contextWindow: '500K',
        supportsThinking: true,
      },
      {
        id: 'gpt-long-1m',
        label: 'GPT Long 1M',
        provider: 'openai',
        contextWindow: '1M',
      },
    ])
    expect(parseCodexModelsJson('{not-json')).toEqual([])
    expect(parseCodexModelsJson(JSON.stringify({ models: 'wrong' }))).toEqual([])
  })

  it('parses read-only Claude settings.json availableModels, enriching known aliases and preserving custom IDs', () => {
    const raw = JSON.stringify({
      availableModels: [
        'opus',
        'claude-sonnet-5-6',
        'global.anthropic.claude-opus-5-6',
        'opus',
        'invalid with spaces',
        '',
        42,
      ],
    })

    expect(parseClaudeSettingsModels(raw)).toEqual([
      {
        id: 'opus',
        label: 'Claude Opus (alias · Opus 5.6)',
        provider: 'anthropic',
        contextWindow: '1M',
        maxOutput: '128K',
        supportsThinking: true,
      },
      {
        id: 'claude-sonnet-5-6',
        label: 'Claude Sonnet 5.6',
        provider: 'anthropic',
        contextWindow: '1M',
        maxOutput: '128K',
        supportsThinking: true,
      },
      {
        id: 'global.anthropic.claude-opus-5-6',
        label: 'global.anthropic.claude-opus-5-6',
        provider: 'anthropic',
      },
    ])
    expect(parseClaudeSettingsModels('{}')).toEqual([])
    expect(parseClaudeSettingsModels('invalid')).toEqual([])
  })

  it('discovers codex models from debug models --bundled and models_cache.json, falling back to curated presets', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sprawl-codex-models-'))
    tempDirs.push(tempDir)
    const counterPath = join(tempDir, 'codex-count.txt')
    const codexStub = createExecutableStub(
      tempDir,
      'fake-codex',
      [
        "import { appendFileSync } from 'node:fs'",
        `appendFileSync(${JSON.stringify(counterPath)}, 'x\\n', 'utf8')`,
        'if (process.argv[2] === "debug" && process.argv[3] === "models" && process.argv[4] === "--bundled") {',
        `  process.stdout.write(${JSON.stringify(
          JSON.stringify({
            models: [
              {
                slug: 'gpt-6.3-astra',
                display_name: 'GPT-6.3-Astra',
                visibility: 'list',
                priority: 1,
                context_window: 272000,
                supported_reasoning_levels: [{ effort: 'ultra' }],
              },
              { slug: 'hidden-model', visibility: 'hide', priority: 0 },
            ],
          }) + '\n',
        )})`,
        '  process.exit(0)',
        '}',
        'process.exit(1)',
        '',
      ].join('\n'),
    )

    const liveFirst = await listAvailableModels('codex', { command: codexStub, timeoutMs: 8_000 })
    const liveSecond = await listAvailableModels('codex', { command: codexStub, timeoutMs: 8_000 })
    expect(liveFirst).toEqual([
      {
        id: 'gpt-6.3-astra',
        label: 'GPT-6.3-Astra',
        provider: 'openai',
        contextWindow: '272K',
        supportsThinking: true,
      },
    ])
    expect(liveSecond).toEqual(liveFirst)
    expect(readFileSync(counterPath, 'utf8').trim().split('\n')).toHaveLength(1)

    await listAvailableModels('codex', {
      command: codexStub,
      forceRefresh: true,
      timeoutMs: 8_000,
    })
    expect(readFileSync(counterPath, 'utf8').trim().split('\n')).toHaveLength(2)

    // Read-only models_cache.json discovery takes precedence when CODEX_HOME has a cache
    const codexHome = join(tempDir, 'codex-home')
    const cachePath = join(codexHome, 'models_cache.json')
    writeFileSync(
      join(tempDir, 'models_cache.json'),
      JSON.stringify({
        fetched_at: '2026-12-31T00:00:00Z',
        models: [
          {
            slug: 'gpt-6.4-preview',
            display_name: 'GPT-6.4 Preview',
            visibility: 'list',
            priority: 1,
            context_window: 1000000,
            supported_reasoning_levels: [{ effort: 'persistent' }],
          },
        ],
      }),
      'utf8',
    )
    const fromCache = await listAvailableModels('codex', {
      command: join(tempDir, 'missing-codex'),
      env: { CODEX_HOME: tempDir },
    })
    expect(fromCache).toEqual([
      {
        id: 'gpt-6.4-preview',
        label: 'GPT-6.4 Preview',
        provider: 'openai',
        contextWindow: '1M',
        supportsThinking: true,
      },
    ])
    expect(existsSync(cachePath)).toBe(false)

    // Missing binary falls back to curated codex catalog (or [] when presets disabled or aborted)
    const fallback = await listAvailableModels('codex', {
      command: join(tempDir, 'missing-codex'),
    })
    expect(fallback).toEqual(getCuratedModelsForHarness('codex'))
    expect(
      await listAvailableModels('codex', {
        command: join(tempDir, 'missing-codex'),
        includeCuratedPresets: false,
      }),
    ).toEqual([])
  }, 15_000)

  it('returns curated presets and read-only settings.json models for claude and empty list for shell or when presets disabled', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sprawl-claude-models-'))
    tempDirs.push(tempDir)
    const emptyConfigDir = join(tempDir, 'empty-claude')

    expect(getCuratedModelsForHarness('claude').map((m) => m.id)).toEqual([
      'opus',
      'sonnet',
      'haiku',
      'fable',
      'opusplan',
      'claude-opus-5-6',
      'claude-sonnet-5-6',
      'claude-haiku-5-5',
      'claude-fable-5-2',
      'claude-opus-4-7',
      'claude-sonnet-4-6',
      'claude-haiku-4-5',
    ])
    expect(getCuratedModelsForHarness('codex').map((m) => m.id)).toContain('gpt-6.3-astra')
    expect(getCuratedModelsForHarness('codex').map((m) => m.id)).toContain('gpt-6.2-sol')
    expect(getCuratedModelsForHarness('shell')).toEqual([])

    expect(
      await listAvailableModels('claude', { env: { CLAUDE_CONFIG_DIR: emptyConfigDir } }),
    ).toEqual(getCuratedModelsForHarness('claude'))
    expect(existsSync(emptyConfigDir)).toBe(false)

    // Read-only settings.json availableModels override
    const settingsPath = join(tempDir, 'settings.json')
    writeFileSync(
      settingsPath,
      JSON.stringify({ availableModels: ['fable', 'claude-opus-5-6', 'custom-gateway-model'] }),
      'utf8',
    )
    const fromSettings = await listAvailableModels('claude', {
      env: { CLAUDE_CONFIG_DIR: tempDir },
    })
    expect(fromSettings.map((m) => m.id)).toEqual([
      'fable',
      'claude-opus-5-6',
      'custom-gateway-model',
    ])
    expect(fromSettings[0]?.label).toBe('Claude Fable (alias · Fable 5.2)')

    expect(await listAvailableModels('shell')).toEqual([])
    expect(
      await listAvailableModels('claude', {
        env: { CLAUDE_CONFIG_DIR: emptyConfigDir },
        includeCuratedPresets: false,
      }),
    ).toEqual([])
  })

  it('discovers models when env uses mixed-case Path', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sprawl-models-mixed-path-'))
    tempDirs.push(tempDir)
    createExecutableStub(tempDir, 'agy', `console.log('gemini-2.5-pro\\tGemini 2.5 Pro')\n`)

    const discovered = await listAvailableModels('agy', {
      env: { Path: tempDir },
    })
    expect(discovered).toEqual([{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }])
  })

  it('parses grok models output, runs live grok --no-auto-update models discovery, and falls back to curated xAI models', async () => {
    const parsed = parseGrokModelsOutput(
      [
        'You are logged in with grok.com.',
        '',
        'Default model: grok-4.7',
        '',
        'Available models:',
        '  - default',
        '  * \u001b[32mgrok-4.7\u001b[0m (default)',
        '  - grok-4.6',
        '  - grok-4.5',
        '  - custom-byok-model',
        '  - grok-4.6',
        '',
      ].join('\n'),
    )
    expect(parsed).toEqual([
      {
        id: 'grok-4.7',
        label: 'Grok 4.7 (default)',
        provider: 'xai',
        contextWindow: '500K',
        supportsThinking: true,
      },
      {
        id: 'grok-4.6',
        label: 'Grok 4.6',
        provider: 'xai',
        contextWindow: '500K',
        supportsThinking: true,
      },
      {
        id: 'grok-4.5',
        label: 'Grok 4.5',
        provider: 'xai',
        contextWindow: '500K',
        supportsThinking: true,
      },
      {
        id: 'custom-byok-model',
        label: 'custom-byok-model',
      },
    ])

    const tempDir = mkdtempSync(join(tmpdir(), 'sprawl-models-grok-'))
    tempDirs.push(tempDir)
    const grokStub = createExecutableStub(
      tempDir,
      'fake-grok',
      [
        'if (process.argv[2] === "--no-auto-update" && process.argv[3] === "models" && process.env.GROK_DISABLE_AUTOUPDATER === "1") {',
        '  process.stdout.write("Default model: grok-4.7\\n\\nAvailable models:\\n  - default\\n  * grok-4.7 (default)\\n  - grok-5-beta\\n")',
        '  process.exit(0)',
        '}',
        'process.exit(1)',
        '',
      ].join('\n'),
    )

    const liveModels = await listAvailableModels('grok', { command: grokStub, timeoutMs: 8_000 })
    expect(liveModels.map((m) => m.id)).toEqual(['grok-4.7', 'grok-5-beta'])
    expect(liveModels[0]?.provider).toBe('xai')

    // Missing binary degrades cleanly to curated xAI catalog (or [] when includeCuratedPresets is false)
    const fallback = await listAvailableModels('grok', {
      command: join(tempDir, 'missing-grok'),
    })
    expect(fallback).toEqual(getCuratedModelsForHarness('grok'))
    expect(fallback.some((m) => m.id === 'grok-4.7')).toBe(true)

    expect(
      await listAvailableModels('grok', {
        command: join(tempDir, 'missing-grok'),
        includeCuratedPresets: false,
      }),
    ).toEqual([])
  })
})
