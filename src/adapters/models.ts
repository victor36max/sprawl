import {
  applyProfileThinkingLevel,
  getNativeThinkingField,
  getProfileThinkingLevel,
  getThinkingLevelsForHarness,
  isValidThinkingLevelForHarness,
  THINKING_LEVELS_BY_HARNESS,
  type HarnessKind,
} from '@/config/schema'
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
      { id: 'sonnet', label: 'Claude Sonnet (CLI alias)', provider: 'anthropic' },
      { id: 'opus', label: 'Claude Opus (CLI alias)', provider: 'anthropic' },
      { id: 'haiku', label: 'Claude Haiku (CLI alias)', provider: 'anthropic' },
    ],
    codex: [
      { id: 'gpt-5.4', label: 'GPT-5.4 (preset)', provider: 'openai', supportsThinking: true },
      {
        id: 'gpt-5.3-codex',
        label: 'GPT-5.3 Codex (preset)',
        provider: 'openai',
        supportsThinking: true,
      },
      { id: 'o3', label: 'o3 (preset)', provider: 'openai', supportsThinking: true },
      { id: 'o4-mini', label: 'o4-mini (preset)', provider: 'openai', supportsThinking: true },
    ],
    opencode: [],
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

const discoveryCache = new Map<string, readonly DiscoveredModel[]>()
const inflightDiscovery = new Map<string, Promise<readonly DiscoveredModel[]>>()

export function clearModelDiscoveryCache(): void {
  discoveryCache.clear()
  inflightDiscovery.clear()
}

function buildDiscoveryEnv(overrideEnv?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value
    }
  }
  if (overrideEnv !== undefined) {
    for (const [key, value] of Object.entries(overrideEnv)) {
      env[key] = value
    }
  }
  return env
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

  const resolved = await resolveExecutableOnPath(command, options.env['PATH'])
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

async function discoverLiveModels(
  harness: 'agy' | 'pi' | 'opencode',
  command: string,
  options: ListAvailableModelsOptions,
): Promise<readonly DiscoveredModel[]> {
  if (options.signal?.aborted) {
    return []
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
      // persistent background daemon; fall back to bare `opencode models` for v1 compatibility.
      let result = await runModelDiscoveryCommand(command, ['models', '--standalone'], runOpts)
      if (result.stdout === undefined && !result.terminatedEarly && !options.signal?.aborted) {
        result = await runModelDiscoveryCommand(command, ['models'], runOpts)
      }
      if (result.stdout === undefined || options.signal?.aborted) {
        return []
      }
      return parseOpenCodeModelsOutput(result.stdout)
    }

    const args = harness === 'agy' ? ['models'] : ['--list-models']
    const result = await runModelDiscoveryCommand(command, args, runOpts)
    if (result.stdout === undefined || options.signal?.aborted) {
      return []
    }
    return harness === 'agy'
      ? parseAgyModelsOutput(result.stdout)
      : parsePiListModelsOutput(result.stdout)
  } catch {
    return []
  }
}

/**
 * Discover available models for a harness asynchronously with short timeout and in-memory caching.
 * - `agy`: runs `agy models`
 * - `pi`: runs `pi --list-models`
 * - `opencode`: runs `opencode models --standalone` (falling back to `opencode models`)
 * - `claude` / `codex` / `shell`: returns curated presets (or empty list for `shell`) without blocking
 * Never throws; degrades gracefully to `[]` on timeout, abort, missing binary, or command error.
 */
export async function listAvailableModels(
  harness: HarnessKind,
  options: ListAvailableModelsOptions = {},
): Promise<readonly DiscoveredModel[]> {
  if (options.signal?.aborted) {
    return []
  }

  if (harness !== 'agy' && harness !== 'pi' && harness !== 'opencode') {
    if (options.includeCuratedPresets === false) {
      return []
    }
    return [...CURATED_MODELS_BY_HARNESS[harness]]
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
    if (useCache && !options.signal?.aborted && models.length > 0) {
      discoveryCache.set(cacheKey, models)
    }
    return [...models]
  } finally {
    if (shareInflight && inflightDiscovery.get(cacheKey) === task) {
      inflightDiscovery.delete(cacheKey)
    }
  }
}
