import { runAcpSession } from '@/adapters/acp'
import {
  ACP_DEFAULT_CLIENT_VERSION,
  ACP_DEFAULT_RPC_TIMEOUT_MS,
  buildAcpEnv,
} from '@/adapters/acp-protocol'
import {
  isRecord,
  type AgentSessionHandle,
  type AgentStartOptions,
  type CliAvailabilityResult,
  type CliDriver,
  type HarnessProfile,
} from '@/adapters/driver'
import { summarizeErrorMessage } from '@/adapters/error-summary'
import { getEnvCaseInsensitive } from '@/adapters/path-utils'
import { probeCliAvailability } from '@/adapters/process'
import { getProfileThinkingLevel } from '@/config/schema'

/**
 * First-class xAI Grok Build CLI (`grok`) adapter using native ACP JSON-RPC 2.0 over stdio
 * (`grok --no-auto-update agent --no-leader ... stdio`).
 *
 * Verified against official Grok Build CLI documentation and live `grok 2.0.31`:
 * - Overview & install: https://docs.grok.com/build/overview
 * - Headless & ACP (`grok agent stdio`, `--no-auto-update`, `authenticate` with `_meta: { headless: true }`):
 *   https://docs.grok.com/build/cli/headless-scripting
 * - CLI reference (`--model`, `--effort` / `--reasoning-effort`, `--always-approve`, `--sandbox`):
 *   https://docs.grok.com/build/cli/reference
 * - MCP servers (Streamable HTTP via per-session ACP `mcpServers`, zero `~/.grok/config.toml` mutation):
 *   https://docs.grok.com/build/features/mcp-servers
 * - Sandbox (`GROK_SANDBOX`, `GROK_SANDBOX_AUTO_ALLOW_BASH`):
 *   https://docs.grok.com/build/features/sandbox
 * - Settings & environment variables (`GROK_HOME`, `XAI_API_KEY`, `GROK_DISABLE_AUTOUPDATER`):
 *   https://docs.grok.com/build/settings/reference
 *
 * Safety invariants:
 * - Never mutates `~/.grok/config.toml` or project `.grok/config.toml`.
 * - Passes `sprawl`'s local Streamable HTTP MCP server strictly per-session via ACP `mcpServers`
 *   (verified `mcpCapabilities.http === true` on `grok 2.0.31`), alongside `SPRAWL_*` env vars
 *   and `sprawl-ctl` on `PATH`.
 * - Always passes `--no-auto-update` + `GROK_DISABLE_AUTOUPDATER=1` so background update checks
 *   never corrupt stdout JSON-RPC framing.
 * - Always passes `--no-leader` (unless caller explicitly passes `--leader` / `--no-leader`) so
 *   per-agent env vars, sandbox settings, and MCP config stay isolated from any shared daemon.
 */
export const GROK_DEFAULT_COMMAND = 'grok'

const INTERACTIVE_AUTH_METHOD_IDS = new Set(['grok.com', 'browser', 'oauth'])

export interface GrokDriverOptions {
  readonly command?: string
  readonly probeTimeoutMs?: number
  readonly env?: Record<string, string>
  readonly rpcTimeoutMs?: number
  readonly clientVersion?: string
}

function hasFlag(args: readonly string[] | undefined, candidates: readonly string[]): boolean {
  if (args === undefined) {
    return false
  }
  return args.some((arg) => candidates.some((flag) => arg === flag || arg.startsWith(`${flag}=`)))
}

export function buildGrokArgs(
  options: Pick<AgentStartOptions, 'sandbox'>,
  profile: HarnessProfile,
): string[] {
  const extraArgs = profile.extraArgs ?? []
  // `--no-auto-update` is a top-level `grok` flag and must precede the `agent` subcommand.
  const args: string[] = ['--no-auto-update', 'agent']

  if (!hasFlag(extraArgs, ['--leader', '--no-leader'])) {
    args.push('--no-leader')
  }

  const model = profile.model?.trim()
  if (model !== undefined && model.length > 0 && !hasFlag(extraArgs, ['-m', '--model'])) {
    args.push('-m', model)
  }

  const effort = getProfileThinkingLevel(profile)
  if (effort !== undefined && !hasFlag(extraArgs, ['--reasoning-effort', '--effort'])) {
    args.push('--reasoning-effort', effort)
  }

  if (!options.sandbox && !hasFlag(extraArgs, ['--always-approve', '--yolo'])) {
    args.push('--always-approve')
  }

  let hasStdioSubcommand = false
  for (const arg of extraArgs) {
    if (arg === '--no-auto-update' || arg.startsWith('--no-auto-update=')) {
      continue
    }
    if (arg === 'stdio') {
      hasStdioSubcommand = true
    }
    args.push(arg)
  }

  if (!hasStdioSubcommand) {
    args.push('stdio')
  }

  return args
}

export function buildGrokEnv(
  options: AgentStartOptions,
  profile: HarnessProfile,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env = buildAcpEnv(options, profile, baseEnv)

  if (getEnvCaseInsensitive(env, 'GROK_DISABLE_AUTOUPDATER') === undefined) {
    env['GROK_DISABLE_AUTOUPDATER'] = '1'
  }

  if (options.sandbox) {
    if (getEnvCaseInsensitive(env, 'GROK_SANDBOX') === undefined) {
      env['GROK_SANDBOX'] = 'workspace'
    }
    if (getEnvCaseInsensitive(env, 'GROK_SANDBOX_AUTO_ALLOW_BASH') === undefined) {
      env['GROK_SANDBOX_AUTO_ALLOW_BASH'] = '0'
    }
  }

  return env
}

/**
 * Selects a non-interactive ACP authentication method from Grok's `initialize` response.
 *
 * Follows the official `grok agent stdio` ACP flow documented at
 * `https://docs.grok.com/build/cli/headless-scripting#acp`:
 * 1. Prefer `xai.api_key` when `XAI_API_KEY` is non-empty and offered.
 * 2. Otherwise use `cached_token` when offered.
 * 3. Otherwise use `_meta.defaultAuthMethodId` if offered and non-interactive.
 * 4. If `authMethods` is absent/empty, returns `undefined` (no `authenticate` call needed).
 * 5. If only interactive browser methods are offered, throws an actionable error instead of hanging.
 */
export function selectGrokAcpAuthMethod(
  initResult: unknown,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (!isRecord(initResult)) {
    return undefined
  }
  const rawAuthMethods = initResult['authMethods']
  if (!Array.isArray(rawAuthMethods) || rawAuthMethods.length === 0) {
    return undefined
  }

  const availableIds = new Set<string>()
  for (const entry of rawAuthMethods) {
    if (isRecord(entry) && typeof entry['id'] === 'string' && entry['id'].trim().length > 0) {
      availableIds.add(entry['id'].trim())
    }
  }
  if (availableIds.size === 0) {
    return undefined
  }

  const apiKey = getEnvCaseInsensitive(env, 'XAI_API_KEY')?.trim()
  const hasApiKey = apiKey !== undefined && apiKey.length > 0

  if (hasApiKey && availableIds.has('xai.api_key')) {
    return 'xai.api_key'
  }
  if (availableIds.has('cached_token')) {
    return 'cached_token'
  }

  const meta = isRecord(initResult['_meta']) ? initResult['_meta'] : undefined
  const defaultMethodId =
    typeof meta?.['defaultAuthMethodId'] === 'string' ? meta['defaultAuthMethodId'].trim() : ''
  if (
    defaultMethodId.length > 0 &&
    availableIds.has(defaultMethodId) &&
    !INTERACTIVE_AUTH_METHOD_IDS.has(defaultMethodId.toLowerCase())
  ) {
    return defaultMethodId
  }

  throw new Error(
    'Grok CLI is not authenticated for headless ACP sessions. Run "grok login" (or "grok login --device-auth") or export XAI_API_KEY.',
  )
}

export function buildGrokAuthenticateParams(
  initResult: unknown,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, unknown> | undefined {
  const methodId = selectGrokAcpAuthMethod(initResult, env)
  if (methodId === undefined) {
    return undefined
  }
  return {
    methodId,
    _meta: {
      headless: true,
    },
  }
}

export class GrokDriver implements CliDriver {
  readonly kind = 'grok' as const
  readonly supportsLiveSteer = false as const
  private readonly defaultCommand: string
  private readonly probeTimeoutMs: number | undefined
  private readonly probeEnv: Record<string, string> | undefined
  private readonly rpcTimeoutMs: number
  private readonly clientVersion: string

  constructor(options: GrokDriverOptions = {}) {
    this.defaultCommand = options.command ?? GROK_DEFAULT_COMMAND
    this.probeTimeoutMs = options.probeTimeoutMs
    this.probeEnv = options.env
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? ACP_DEFAULT_RPC_TIMEOUT_MS
    this.clientVersion = options.clientVersion ?? ACP_DEFAULT_CLIENT_VERSION
  }

  async checkAvailable(): Promise<CliAvailabilityResult> {
    return probeCliAvailability(this.defaultCommand, {
      versionArgs: ['--version'],
      ...(this.probeTimeoutMs !== undefined ? { timeoutMs: this.probeTimeoutMs } : {}),
      ...(this.probeEnv !== undefined ? { env: this.probeEnv } : {}),
    })
  }

  async start(options: AgentStartOptions, profile: HarnessProfile): Promise<AgentSessionHandle> {
    const command = profile.command ?? this.defaultCommand
    const args = buildGrokArgs(options, profile)
    const env = buildGrokEnv(options, profile)
    return runAcpSession(options, profile, {
      command,
      args,
      env,
      driverName: 'grok',
      protocolLabel: 'grok acp',
      rpcTimeoutMs: this.rpcTimeoutMs,
      clientVersion: this.clientVersion,
      resolveAuthRequest: buildGrokAuthenticateParams,
      formatErrorText: (raw) => summarizeErrorMessage(raw),
    })
  }
}

export function createGrokDriver(options?: GrokDriverOptions): GrokDriver {
  return new GrokDriver(options)
}
