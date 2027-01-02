import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  applyProfileThinkingLevel,
  getNativeThinkingField,
  getProfileThinkingLevel,
  getThinkingLevelsForHarness,
  isValidThinkingLevelForHarness,
  requiresProfileCommand,
  THINKING_LEVELS_BY_HARNESS,
  type HarnessKind,
} from '@/config/schema'
import { isRecord } from '@/adapters/driver'
import { getEnvCaseInsensitive, mergeEnvRecords } from '@/adapters/path-utils'
import {
  isProcessGroupAlive,
  resolveExecutableOnPath,
  spawnManagedProcess,
  type ProcessExitInfo,
} from '@/adapters/process'

export {
  applyProfileThinkingLevel,
  getNativeThinkingField,
  getProfileThinkingLevel,
  getThinkingLevelsForHarness,
  isValidThinkingLevelForHarness,
  THINKING_LEVELS_BY_HARNESS,
}

export const DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS = 4_000

export interface DiscoveredModel {
  readonly id: string
  readonly label: string
  readonly provider?: string
  readonly contextWindow?: string
  readonly maxOutput?: string
  readonly supportsThinking?: boolean
}

export interface ListAvailableModelsOptions {
  readonly command?: string
  readonly timeoutMs?: number
  readonly env?: Record<string, string>
  readonly cwd?: string
  readonly forceRefresh?: boolean
  readonly useCache?: boolean
  readonly includeCuratedPresets?: boolean
  readonly signal?: AbortSignal
}

export const CURATED_MODELS_BY_HARNESS: Readonly<Record<HarnessKind, readonly DiscoveredModel[]>> =
  {
    agy: [],
    pi: [],
    claude: [
      {
        id: 'opus',
        label: 'Claude Opus (alias · Opus 5.6)',
        provider: 'anthropic',
        contextWindow: '1M',
        maxOutput: '128K',
        supportsThinking: true,
      },
      {
        id: 'sonnet',
        label: 'Claude Sonnet (alias · Sonnet 5.6)',
        provider: 'anthropic',
        contextWindow: '1M',
        maxOutput: '128K',
        supportsThinking: true,
      },
      {
        id: 'haiku',
        label: 'Claude Haiku (alias · Haiku 5.5)',
        provider: 'anthropic',
        contextWindow: '1M',
        maxOutput: '128K',
        supportsThinking: true,
      },
      {
        id: 'fable',
        label: 'Claude Fable (alias · Fable 5.2)',
        provider: 'anthropic',
        contextWindow: '1M',
        maxOutput: '128K',
        supportsThinking: true,
      },
      {
        id: 'opusplan',
        label: 'Claude Opus Plan (alias · Opus plan / Sonnet exec)',
        provider: 'anthropic',
        supportsThinking: true,
      },
      {
        id: 'claude-opus-5-6',
        label: 'Claude Opus 5.6',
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
        id: 'claude-haiku-5-5',
        label: 'Claude Haiku 5.5',
        provider: 'anthropic',
        contextWindow: '1M',
        maxOutput: '128K',
        supportsThinking: true,
      },
      {
        id: 'claude-fable-5-2',
        label: 'Claude Fable 5.2',
        provider: 'anthropic',
        contextWindow: '1M',
        maxOutput: '128K',
        supportsThinking: true,
      },
      {
        id: 'claude-opus-4-7',
        label: 'Claude Opus 4.7',
        provider: 'anthropic',
        contextWindow: '1M',
        maxOutput: '128K',
        supportsThinking: true,
      },
      {
        id: 'claude-sonnet-4-6',
        label: 'Claude Sonnet 4.6',
        provider: 'anthropic',
        contextWindow: '200K',
        maxOutput: '64K',
        supportsThinking: true,
      },
      {
        id: 'claude-haiku-4-5',
        label: 'Claude Haiku 4.5',
        provider: 'anthropic',
        contextWindow: '200K',
        maxOutput: '64K',
        supportsThinking: true,
      },
    ],
    codex: [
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
        id: 'gpt-6.2-astra',
        label: 'GPT-6.2-Astra',
        provider: 'openai',
        contextWindow: '272K',
        supportsThinking: true,
      },
      {
        id: 'gpt-6.1-terra',
        label: 'GPT-6.1 Terra',
        provider: 'openai',
        contextWindow: '500K',
        supportsThinking: true,
      },
      {
        id: 'gpt-6.1-sol',
        label: 'GPT-6.1-Sol',
        provider: 'openai',
        contextWindow: '500K',
        supportsThinking: true,
      },
      {
        id: 'gpt-6-astra',
        label: 'GPT-6-Astra',
        provider: 'openai',
        contextWindow: '272K',
        supportsThinking: true,
      },
      {
        id: 'gpt-6-sol',
        label: 'GPT-6-Sol',
        provider: 'openai',
        contextWindow: '272K',
        supportsThinking: true,
      },
      {
        id: 'gpt-6-luna',
        label: 'GPT-6-Luna',
        provider: 'openai',
        contextWindow: '272K',
        supportsThinking: true,
      },
      {
        id: 'gpt-5.6-sol',
        label: 'GPT-5.6-Sol',
        provider: 'openai',
        contextWindow: '272K',
        supportsThinking: true,
      },
      {
        id: 'gpt-5.6-terra',
        label: 'GPT-5.6-Terra',
        provider: 'openai',
        contextWindow: '272K',
        supportsThinking: true,
      },
      {
        id: 'gpt-5.6-luna',
        label: 'GPT-5.6-Luna',
        provider: 'openai',
        contextWindow: '272K',
        supportsThinking: true,
      },
      {
        id: 'gpt-5.5',
        label: 'GPT-5.5',
        provider: 'openai',
        contextWindow: '272K',
        supportsThinking: true,
      },
    ],
    opencode: [],
    grok: [
      {
        id: 'grok-4.7',
        label: 'Grok 4.7',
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
        id: 'grok-5-beta',
        label: 'Grok 5 Beta',
        provider: 'xai',
        contextWindow: '576K',
        supportsThinking: true,
      },
      {
        id: 'grok-4.3',
        label: 'Grok 4.3',
        provider: 'xai',
        contextWindow: '1M',
        supportsThinking: true,
      },
      {
        id: 'grok-4.20-0309-reasoning',
        label: 'Grok 4.20 Reasoning',
        provider: 'xai',
        contextWindow: '1M',
        supportsThinking: true,
      },
    ],
    acp: [],
    shell: [],
  }

export function getCuratedModelsForHarness(harness: HarnessKind): readonly DiscoveredModel[] {
  return CURATED_MODELS_BY_HARNESS[harness]
}

// Match CSI, OSC, and 2-byte ESC terminal control sequences without control-char regex literals.
const ESC = String.fromCharCode(0x1b)
const BEL = String.fromCharCode(0x07)
const ANSI_ESCAPE_PATTERN = new RegExp(
  `${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|[@-Z\\\\-_])`,
  'g',
)

const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/
const AGY_SPINNER_OR_STATUS_PREFIX =
  /^(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*)?(?:fetching\s+available\s+models|loading\s+models|available\s+models|error:|warning:)/i

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_PATTERN, '')
}

function resolveTerminalLine(rawLine: string): string {
  const cleaned = stripAnsi(rawLine)
  if (!cleaned.includes('\r')) {
    return cleaned.trim()
  }
  const segments = cleaned.split('\r')
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const candidate = segments[i]?.trim() ?? ''
    if (candidate.length > 0) {
      return candidate
    }
  }
  return ''
}

function isAgyHeaderOrNoise(id: string, label: string): boolean {
  const lowerId = id.toLowerCase()
  const lowerLabel = label.toLowerCase()
  if (lowerId === 'id' || lowerId === 'model' || lowerId === 'model-id') {
    if (
      lowerLabel === 'name' ||
      lowerLabel === 'label' ||
      lowerLabel === 'display name' ||
      lowerLabel === 'display-name'
    ) {
      return true
    }
  }
  return /^[-=]+$/.test(id)
}

/**
 * Parse stdout from `agy models`:
 * - Ignores optional status / spinner lines (`Fetching available models...`)
 * - Accepts tab-separated `<model-id>\t<display-name>` (non-TTY format)
 * - Also accepts multi-space-aligned `<model-id>   <display-name>` (TTY format)
 */
export function parseAgyModelsOutput(raw: string): DiscoveredModel[] {
  const results: DiscoveredModel[] = []
  const seen = new Set<string>()

  for (const rawLine of raw.split('\n')) {
    const line = resolveTerminalLine(rawLine)
    if (line.length === 0 || AGY_SPINNER_OR_STATUS_PREFIX.test(line)) {
      continue
    }

    let id: string
    let label: string

    const tabIndex = line.indexOf('\t')
    if (tabIndex !== -1) {
      id = line.slice(0, tabIndex).trim()
      label = line.slice(tabIndex + 1).trim()
    } else {
      const aligned = /^(\S+)\s{2,}(.+)$/.exec(line)
      if (!aligned) {
        continue
      }
      id = (aligned[1] ?? '').trim()
      label = (aligned[2] ?? '').trim()
    }

    if (!MODEL_ID_PATTERN.test(id) || isAgyHeaderOrNoise(id, label)) {
      continue
    }
    if (seen.has(id)) {
      continue
    }
    seen.add(id)

    results.push({
      id,
      label: label.length > 0 ? label : id,
    })
  }

  return results
}

function parseYesNoFlag(raw: string | undefined): boolean | undefined {
  if (raw === undefined) {
    return undefined
  }
  const lower = raw.toLowerCase()
  if (lower === 'yes' || lower === 'true') {
    return true
  }
  if (lower === 'no' || lower === 'false') {
    return false
  }
  return undefined
}

/**
 * Parse stdout from `pi --list-models`:
 * - Skips header row (`provider  model  context  max-out  thinking  images`) and dividers
 * - Produces `<provider>/<model>` IDs matching `pi --model <provider>/<model>`
 */
export function parsePiListModelsOutput(raw: string): DiscoveredModel[] {
  const results: DiscoveredModel[] = []
  const seen = new Set<string>()

  for (const rawLine of raw.split('\n')) {
    const line = resolveTerminalLine(rawLine)
    if (line.length === 0 || /^[-=─]+$/.test(line.replace(/\s+/g, ''))) {
      continue
    }

    const cols = line.split(/\s+/)
    const provider = cols[0]
    const model = cols[1]
    if (provider === undefined || model === undefined) {
      continue
    }
    if (provider.toLowerCase() === 'provider' && model.toLowerCase() === 'model') {
      continue
    }
    if (!MODEL_ID_PATTERN.test(provider) || !MODEL_ID_PATTERN.test(model)) {
      continue
    }

    const id = model.startsWith(`${provider}/`) ? model : `${provider}/${model}`
    if (seen.has(id)) {
      continue
    }
    seen.add(id)

    const contextWindow = cols[2]
    const maxOutput = cols[3]
    const supportsThinking = parseYesNoFlag(cols[4])

    results.push({
      id,
      label: id,
      provider,
      ...(contextWindow !== undefined && contextWindow.length > 0 ? { contextWindow } : {}),
      ...(maxOutput !== undefined && maxOutput.length > 0 ? { maxOutput } : {}),
      ...(supportsThinking !== undefined ? { supportsThinking } : {}),
    })
  }

  return results
}

/**
 * Parse stdout from `opencode models`:
 * - Emits one `<providerID>/<modelID>` entry per line (sorted by provider/model)
 * - Strips ANSI sequences, spinner CR frames, blank lines, and status/warning lines
 * - Preserves nested slashes in `<modelID>` (e.g. `openrouter/anthropic/claude-3.5-sonnet`)
 */
export function parseOpenCodeModelsOutput(raw: string): DiscoveredModel[] {
  const results: DiscoveredModel[] = []
  const seen = new Set<string>()

  for (const rawLine of raw.split('\n')) {
    const line = resolveTerminalLine(rawLine)
    if (line.length === 0 || /\s/.test(line)) {
      continue
    }
    const slashIndex = line.indexOf('/')
    if (slashIndex <= 0 || slashIndex === line.length - 1) {
      continue
    }
    const provider = line.slice(0, slashIndex)
    const model = line.slice(slashIndex + 1)
    if (
      provider.includes('#') ||
      model.includes('#') ||
      !MODEL_ID_PATTERN.test(provider) ||
      !MODEL_ID_PATTERN.test(model)
    ) {
      continue
    }
    if (seen.has(line)) {
      continue
    }
    seen.add(line)

    results.push({
      id: line,
      label: line,
      provider,
    })
  }

  return results
}

/**
 * Parse stdout from `grok models`:
 * - Strips ANSI sequences, CR spinner frames, login/header preamble lines, and blank lines
 * - Parses bulleted lines (`* grok-4.7 (default)`, `- grok-4.6`) emitted by `grok 2.x`
 * - Also accepts plain single-column or `<id>\t<label>` lines as a resilient fallback
 * - Skips the bare `default` meta-alias because the model picker already surfaces `(CLI default)`
 * - Enriches recognized xAI model IDs with curated metadata (context window, thinking support)
 */
export function parseGrokModelsOutput(
  raw: string,
  curatedCatalog: readonly DiscoveredModel[] = CURATED_MODELS_BY_HARNESS.grok,
): DiscoveredModel[] {
  const curatedById = new Map<string, DiscoveredModel>()
  for (const model of curatedCatalog) {
    curatedById.set(model.id, model)
  }

  const results: DiscoveredModel[] = []
  const seen = new Set<string>()

  for (const rawLine of raw.split('\n')) {
    const line = resolveTerminalLine(rawLine)
    if (line.length === 0) {
      continue
    }
    if (/^(?:you are logged in|default model:|available models:|error:|warning:)/i.test(line)) {
      continue
    }

    let id = ''
    let note = ''
    const bulletMatch = /^[*-]\s+(\S+)(?:\s+\(([^)]+)\))?/.exec(line)
    if (bulletMatch !== null) {
      id = (bulletMatch[1] ?? '').trim()
      note = (bulletMatch[2] ?? '').trim()
    } else if (line.includes('\t')) {
      const tabIndex = line.indexOf('\t')
      id = line.slice(0, tabIndex).trim()
      note = line.slice(tabIndex + 1).trim()
    } else if (!/\s/.test(line)) {
      id = line
    } else {
      continue
    }

    if (id.length === 0 || id.toLowerCase() === 'default' || !MODEL_ID_PATTERN.test(id)) {
      continue
    }
    if (seen.has(id)) {
      continue
    }
    seen.add(id)

    const curated = curatedById.get(id)
    const baseLabel = curated?.label ?? id
    const label =
      note.length > 0 && !baseLabel.toLowerCase().includes(note.toLowerCase())
        ? `${baseLabel} (${note})`
        : baseLabel

    results.push({
      id,
      label,
      ...(curated?.provider !== undefined
        ? { provider: curated.provider }
        : id.toLowerCase().startsWith('grok')
          ? { provider: 'xai' }
          : {}),
      ...(curated?.contextWindow !== undefined ? { contextWindow: curated.contextWindow } : {}),
      ...(curated?.maxOutput !== undefined ? { maxOutput: curated.maxOutput } : {}),
      ...(curated?.supportsThinking !== undefined
        ? { supportsThinking: curated.supportsThinking }
        : {}),
    })
  }

  return results
}

const CLAUDE_SETTINGS_MODEL_ID_PATTERN = /^[^\s]+$/

function formatTokenCount(tokens: unknown): string | undefined {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) {
    return undefined
  }
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000
    const formatted = Number.isInteger(millions)
      ? String(millions)
      : millions.toFixed(1).replace(/\.0$/, '')
    return `${formatted}M`
  }
  if (tokens >= 1_000) {
    return `${String(Math.round(tokens / 1_000))}K`
  }
  return String(Math.round(tokens))
}

/**
 * Parse JSON catalog payloads emitted by `codex debug models --bundled` (`ModelsResponse`)
 * or cached on disk at `${CODEX_HOME:-~/.codex}/models_cache.json` (`ModelsCacheEntry`).
 * Filters out `visibility: "hide"` entries, sorts by ascending `priority`, and deduplicates by slug.
 */
export function parseCodexModelsJson(raw: string): DiscoveredModel[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }

  if (!isRecord(parsed) || !Array.isArray(parsed['models'])) {
    return []
  }

  interface RankedModel {
    readonly priority: number
    readonly index: number
    readonly model: DiscoveredModel
  }

  const ranked: RankedModel[] = []
  const seen = new Set<string>()

  for (let index = 0; index < parsed['models'].length; index += 1) {
    const entry = parsed['models'][index]
    if (!isRecord(entry)) {
      continue
    }

    const visibility = entry['visibility']
    if (typeof visibility === 'string' && visibility.toLowerCase() === 'hide') {
      continue
    }

    const slug = typeof entry['slug'] === 'string' ? entry['slug'].trim() : ''
    if (!MODEL_ID_PATTERN.test(slug) || seen.has(slug)) {
      continue
    }
    seen.add(slug)

    const displayName =
      typeof entry['display_name'] === 'string' && entry['display_name'].trim().length > 0
        ? entry['display_name'].trim()
        : slug
    const contextWindow = formatTokenCount(entry['context_window'])
    const supportedEfforts = Array.isArray(entry['supported_reasoning_levels'])
      ? entry['supported_reasoning_levels']
      : []
    const defaultEffort =
      typeof entry['default_reasoning_level'] === 'string'
        ? entry['default_reasoning_level'].trim().toLowerCase()
        : ''
    const supportsThinking =
      supportedEfforts.length > 0 || (defaultEffort.length > 0 && defaultEffort !== 'none')
    const rawPriority = entry['priority']
    const priority =
      typeof rawPriority === 'number' && Number.isFinite(rawPriority)
        ? rawPriority
        : Number.MAX_SAFE_INTEGER

    ranked.push({
      priority,
      index,
      model: {
        id: slug,
        label: displayName,
        provider: 'openai',
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(supportsThinking ? { supportsThinking: true } : {}),
      },
    })
  }

  ranked.sort((a, b) => a.priority - b.priority || a.index - b.index)
  return ranked.map((item) => item.model)
}

/**
 * Parse read-only Claude Code settings JSON (`${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json`).
 * When `availableModels` is configured as a non-empty array of model aliases/IDs, returns those
 * entries enriched with curated metadata when recognized; otherwise returns `[]`.
 */
export function parseClaudeSettingsModels(
  raw: string,
  curatedCatalog: readonly DiscoveredModel[] = CURATED_MODELS_BY_HARNESS.claude,
): DiscoveredModel[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }

  if (!isRecord(parsed) || !Array.isArray(parsed['availableModels'])) {
    return []
  }

  const curatedById = new Map<string, DiscoveredModel>()
  for (const model of curatedCatalog) {
    curatedById.set(model.id, model)
  }

  const results: DiscoveredModel[] = []
  const seen = new Set<string>()
  for (const rawEntry of parsed['availableModels']) {
    if (typeof rawEntry !== 'string') {
      continue
    }
    const id = rawEntry.trim()
    if (id.length === 0 || !CLAUDE_SETTINGS_MODEL_ID_PATTERN.test(id) || seen.has(id)) {
      continue
    }
    seen.add(id)
    const curated = curatedById.get(id)
    results.push(
      curated !== undefined
        ? { ...curated }
        : {
            id,
            label: id,
            provider: 'anthropic',
          },
    )
  }

  return results
}

const discoveryCache = new Map<string, readonly DiscoveredModel[]>()
const inflightDiscovery = new Map<string, Promise<readonly DiscoveredModel[]>>()

export function clearModelDiscoveryCache(): void {
  discoveryCache.clear()
  inflightDiscovery.clear()
}

function buildDiscoveryEnv(overrideEnv?: Record<string, string>): Record<string, string> {
  return mergeEnvRecords(process.env, overrideEnv)
}

interface ModelDiscoveryCommandResult {
  readonly stdout?: string
  readonly terminatedEarly: boolean
}

async function runModelDiscoveryCommand(
  command: string,
  args: readonly string[],
  options: {
    readonly timeoutMs: number
    readonly env: Record<string, string>
    readonly cwd: string
    readonly signal?: AbortSignal
  },
): Promise<ModelDiscoveryCommandResult> {
  if (options.signal?.aborted) {
    return { terminatedEarly: true }
  }

  const resolved = await resolveExecutableOnPath(command, { env: options.env })
  if (resolved === undefined || options.signal?.aborted) {
    return { terminatedEarly: Boolean(options.signal?.aborted) }
  }

  const managed = spawnManagedProcess({
    command: resolved,
    args,
    cwd: options.cwd,
    env: options.env,
    stopGraceMs: 500,
  })

  const stdoutChunks: Buffer[] = []
  managed.child.stdout.on('data', (chunk: Buffer) => {
    stdoutChunks.push(chunk)
  })
  // Drain stderr so the child never blocks on a full stderr pipe.
  managed.child.stderr.resume()
  managed.child.stdin.end()

  let timedOut = false
  let aborted = false
  let stopPromise: Promise<ProcessExitInfo> | undefined

  const triggerStop = (): Promise<ProcessExitInfo> => {
    if (stopPromise === undefined) {
      stopPromise = managed.stop('SIGTERM', { graceMs: 500 })
    }
    return stopPromise
  }

  const onAbort = (): void => {
    aborted = true
    void triggerStop()
  }

  if (options.signal !== undefined) {
    if (options.signal.aborted) {
      onAbort()
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true })
    }
  }

  const timer = setTimeout(() => {
    timedOut = true
    void triggerStop()
  }, options.timeoutMs)
  timer.unref()

  let exitInfo: ProcessExitInfo
  try {
    exitInfo = await managed.exited
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }

  if (timedOut || aborted || stopPromise !== undefined || options.signal?.aborted) {
    await triggerStop()
    return { terminatedEarly: true }
  }

  if (managed.pid !== undefined && isProcessGroupAlive(managed.pid)) {
    await triggerStop()
  }

  if (exitInfo.spawnError !== undefined || exitInfo.exitCode !== 0) {
    return { terminatedEarly: false }
  }

  return {
    stdout: Buffer.concat(stdoutChunks).toString('utf8'),
    terminatedEarly: false,
  }
}

async function readJsonFileIfPresent(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8')
  } catch {
    return undefined
  }
}

function resolveCodexHomeForRead(options: ListAvailableModelsOptions): string | undefined {
  const explicitOverride =
    options.env !== undefined ? getEnvCaseInsensitive(options.env, 'CODEX_HOME')?.trim() : undefined
  if (explicitOverride !== undefined && explicitOverride.length > 0) {
    return explicitOverride
  }
  // When the caller explicitly overrides command or env without CODEX_HOME, keep discovery
  // isolated from the host user's ~/.codex cache so tests and custom binaries stay deterministic.
  if (options.command !== undefined || options.env !== undefined) {
    return undefined
  }
  const envCodexHome = getEnvCaseInsensitive(process.env, 'CODEX_HOME')?.trim()
  if (envCodexHome !== undefined && envCodexHome.length > 0) {
    return envCodexHome
  }
  return path.join(os.homedir(), '.codex')
}

function resolveClaudeConfigDirForRead(options: ListAvailableModelsOptions): string | undefined {
  const explicitOverride =
    options.env !== undefined
      ? getEnvCaseInsensitive(options.env, 'CLAUDE_CONFIG_DIR')?.trim()
      : undefined
  if (explicitOverride !== undefined && explicitOverride.length > 0) {
    return explicitOverride
  }
  if (options.command !== undefined || options.env !== undefined) {
    return undefined
  }
  const envClaudeDir = getEnvCaseInsensitive(process.env, 'CLAUDE_CONFIG_DIR')?.trim()
  if (envClaudeDir !== undefined && envClaudeDir.length > 0) {
    return envClaudeDir
  }
  return path.join(os.homedir(), '.claude')
}

async function discoverLiveModels(
  harness: 'agy' | 'pi' | 'codex' | 'opencode' | 'grok',
  command: string,
  options: ListAvailableModelsOptions,
): Promise<readonly DiscoveredModel[]> {
  if (options.signal?.aborted) {
    return []
  }

  if (harness === 'codex') {
    const codexHome = resolveCodexHomeForRead(options)
    if (codexHome !== undefined) {
      const cachedRaw = await readJsonFileIfPresent(path.join(codexHome, 'models_cache.json'))
      if (options.signal?.aborted) {
        return []
      }
      if (cachedRaw !== undefined) {
        const cachedModels = parseCodexModelsJson(cachedRaw)
        if (cachedModels.length > 0) {
          return cachedModels
        }
      }
    }
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS
  const env = buildDiscoveryEnv(options.env)
  const cwd = options.cwd ?? process.cwd()
  const runOpts = {
    timeoutMs,
    env,
    cwd,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  }

  try {
    if (harness === 'opencode') {
      // OpenCode v2 accepts `--standalone` on `opencode models` so discovery never starts a
      // persistent background daemon; fall back to bare `opencode models` for v1 compatibility
      // while sharing the remaining timeout budget across both attempts.
      const startedAt = Date.now()
      let result = await runModelDiscoveryCommand(command, ['models', '--standalone'], runOpts)
      if (result.stdout === undefined && !result.terminatedEarly && !options.signal?.aborted) {
        const remainingTimeoutMs = timeoutMs - (Date.now() - startedAt)
        if (remainingTimeoutMs > 0) {
          result = await runModelDiscoveryCommand(command, ['models'], {
            ...runOpts,
            timeoutMs: remainingTimeoutMs,
          })
        }
      }
      if (result.stdout === undefined || options.signal?.aborted) {
        return []
      }
      return parseOpenCodeModelsOutput(result.stdout)
    }

    if (harness === 'grok') {
      const grokEnv: Record<string, string> = {
        ...env,
        ...(getEnvCaseInsensitive(env, 'GROK_DISABLE_AUTOUPDATER') === undefined
          ? { GROK_DISABLE_AUTOUPDATER: '1' }
          : {}),
      }
      const result = await runModelDiscoveryCommand(command, ['--no-auto-update', 'models'], {
        ...runOpts,
        env: grokEnv,
      })
      if (result.stdout === undefined || options.signal?.aborted) {
        return []
      }
      return parseGrokModelsOutput(result.stdout)
    }

    const args =
      harness === 'agy'
        ? ['models']
        : harness === 'pi'
          ? ['--list-models']
          : ['debug', 'models', '--bundled']
    const result = await runModelDiscoveryCommand(command, args, runOpts)
    if (result.stdout === undefined || options.signal?.aborted) {
      return []
    }
    if (harness === 'agy') {
      return parseAgyModelsOutput(result.stdout)
    }
    if (harness === 'pi') {
      return parsePiListModelsOutput(result.stdout)
    }
    return parseCodexModelsJson(result.stdout)
  } catch {
    return []
  }
}

/**
 * Discover available models for a harness asynchronously with short timeout and in-memory caching.
 * - `agy`: runs `agy models`
 * - `pi`: runs `pi --list-models`
 * - `opencode`: runs `opencode models --standalone` (falling back to `opencode models` within the shared timeout budget)
 * - `grok`: runs `grok --no-auto-update models`, falling back to verified curated xAI Grok models when unavailable
 * - `codex`: reads `${CODEX_HOME:-~/.codex}/models_cache.json` (read-only) or runs
 *   `codex debug models --bundled`, falling back to curated presets when unavailable
 * - `claude`: reads `${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json` `availableModels` (read-only)
 *   when configured, otherwise returns verified curated Claude Code aliases and API model IDs
 * - `acp`: returns `[]` (generic custom ACP agent binary)
 * - `shell`: returns `[]`
 * Never mutates global config and never throws; degrades gracefully on timeout, abort, missing binary,
 * or command error.
 */
export async function listAvailableModels(
  harness: HarnessKind,
  options: ListAvailableModelsOptions = {},
): Promise<readonly DiscoveredModel[]> {
  if (options.signal?.aborted) {
    return []
  }

  if (requiresProfileCommand(harness)) {
    return []
  }

  if (harness === 'claude') {
    const claudeConfigDir = resolveClaudeConfigDirForRead(options)
    if (claudeConfigDir !== undefined) {
      const settingsRaw = await readJsonFileIfPresent(path.join(claudeConfigDir, 'settings.json'))
      if (options.signal?.aborted) {
        return []
      }
      if (settingsRaw !== undefined) {
        const configured = parseClaudeSettingsModels(settingsRaw)
        if (configured.length > 0) {
          return configured
        }
      }
    }
    if (options.includeCuratedPresets === false) {
      return []
    }
    return [...CURATED_MODELS_BY_HARNESS.claude]
  }

  const command = options.command ?? harness
  const useCache = options.useCache !== false && options.env === undefined
  const shareInflight = useCache && options.signal === undefined
  const cacheKey = `${harness}:${command}`

  if (useCache && !options.forceRefresh) {
    const cached = discoveryCache.get(cacheKey)
    if (cached !== undefined) {
      return [...cached]
    }
    if (shareInflight) {
      const inflight = inflightDiscovery.get(cacheKey)
      if (inflight !== undefined) {
        const resolved = await inflight
        return [...resolved]
      }
    }
  }

  const task = discoverLiveModels(harness, command, options)

  if (shareInflight) {
    inflightDiscovery.set(cacheKey, task)
  }

  try {
    const models = await task
    if (options.signal?.aborted) {
      return []
    }
    if (useCache && models.length > 0) {
      discoveryCache.set(cacheKey, models)
    }
    if (
      models.length === 0 &&
      (harness === 'codex' || harness === 'grok') &&
      options.includeCuratedPresets !== false
    ) {
      return [...CURATED_MODELS_BY_HARNESS[harness]]
    }
    return [...models]
  } finally {
    if (shareInflight && inflightDiscovery.get(cacheKey) === task) {
      inflightDiscovery.delete(cacheKey)
    }
  }
}
