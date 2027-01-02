import {
  autoUpdate,
  type AutoUpdateOptions,
  type AutoUpdateResult,
  type InstallChannel,
} from 'cli-ota'
import {
  detectInstallChannel,
  SPRAWL_OTA_PRODUCT,
  type DetectInstallChannelOptions,
  type InstallChannelDetection,
} from './channel'
import { resolveOtaPublicKey } from './public-key'
import { getErrorCode, isUpdatableChannel, resolveOtaCacheDir, resolveOtaStatePath } from './state'

export const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
export const CLI_OTA_BUSY_CODE = 'CLI_OTA_BUSY'
export const CLI_OTA_BUSY_MESSAGE = 'An update is being installed. Please retry this command.'
export const STANDALONE_VERIFY_ARGS: readonly string[] = ['--version']

const AUTO_UPDATE_BLOCKED_COMMANDS = new Set([
  'ctl',
  'status',
  'inspect',
  'update',
  'doctor',
  'version',
  'help',
])

const AUTO_UPDATE_ELIGIBLE_COMMANDS = new Set(['run', 'resume', 'follow-up'])

export type AutoUpdateEntryKind = 'cli' | 'ctl'

export interface AutoUpdateGateOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly isTty?: boolean
  readonly headless?: boolean
  readonly command?: string
  readonly channel?: InstallChannel
  readonly platform?: NodeJS.Platform
}

export interface EntryAutoUpdateOptions {
  readonly entry: AutoUpdateEntryKind
  readonly argv: readonly string[]
  readonly currentVersion: string
  readonly homeDir?: string
  readonly cacheDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly isTty?: boolean
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly intervalMs?: number
  readonly publicKey?: string
  readonly disableScheduling?: boolean
  readonly channelInfo?: InstallChannelDetection
  readonly detectChannelOptions?: DetectInstallChannelOptions
  readonly autoUpdateFn?: typeof autoUpdate
}

export type EntryAutoUpdateOutcome =
  | {
      readonly kind: 'ready'
      readonly result: AutoUpdateResult
      readonly channelInfo: InstallChannelDetection
      readonly statePath: string | null
    }
  | {
      readonly kind: 'busy'
      readonly message: string
      readonly channelInfo: InstallChannelDetection
    }

function isTruthyEnvFlag(value: string | undefined): boolean {
  if (value === undefined) {
    return false
  }
  const normalized = value.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes'
}

export function isPackageManagerChannel(
  channel: InstallChannel,
): channel is 'npm' | 'bun' | 'pnpm' {
  return channel === 'npm' || channel === 'bun' || channel === 'pnpm'
}

export function isAutoUpdateDisabledByEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return (
    isTruthyEnvFlag(env['SPRAWL_NO_AUTO_UPDATE']) ||
    isTruthyEnvFlag(env['CLI_OTA_DISABLE']) ||
    isTruthyEnvFlag(env['CI'])
  )
}

export function shouldAutoCheckUpdate(options: AutoUpdateGateOptions = {}): boolean {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  if (isAutoUpdateDisabledByEnv(env)) {
    return false
  }
  if (options.headless === true) {
    return false
  }
  if (options.isTty !== true) {
    return false
  }
  if (options.command !== undefined && AUTO_UPDATE_BLOCKED_COMMANDS.has(options.command)) {
    return false
  }
  if (options.channel !== undefined) {
    if (!isUpdatableChannel(options.channel)) {
      return false
    }
    if (options.channel === 'standalone' && platform === 'win32') {
      return false
    }
  }
  return true
}

function parseOptionalBoolFlag(raw: string): boolean | null {
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false
  }
  return null
}

function inspectCliArgvEligibility(argv: readonly string[]): {
  readonly command: string | undefined
  readonly machineOrQuiet: boolean
} {
  let command: string | undefined
  let headless = false
  let json = false
  let hasFormat = false
  let hasHelpOrVersion = false

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === undefined) {
      break
    }
    if (token === '--') {
      break
    }
    if (token === '-h' || token === '--help' || token === '-v' || token === '--version') {
      hasHelpOrVersion = true
      continue
    }
    if (token === '--headless') {
      headless = true
      continue
    }
    if (token === '--no-headless') {
      headless = false
      continue
    }
    if (token.startsWith('--headless=')) {
      const parsed = parseOptionalBoolFlag(token.slice('--headless='.length))
      if (parsed !== null) {
        headless = parsed
      }
      continue
    }
    if (token === '--json') {
      json = true
      continue
    }
    if (token.startsWith('--json=')) {
      const parsed = parseOptionalBoolFlag(token.slice('--json='.length))
      if (parsed !== null) {
        json = parsed
      }
      continue
    }
    if (token === '--format' || token.startsWith('--format=')) {
      hasFormat = true
      if (token === '--format') {
        i += 1
      }
      continue
    }
    if (command === undefined) {
      if (token === '--theme') {
        i += 1
        continue
      }
      if (token.startsWith('--theme=')) {
        continue
      }
      if (!token.startsWith('-')) {
        command = token
      }
    }
  }

  return {
    command,
    machineOrQuiet: headless || json || hasFormat || hasHelpOrVersion,
  }
}

export function shouldEnableAutoUpdateForArgv(
  entry: AutoUpdateEntryKind,
  argv: readonly string[],
  options: Omit<AutoUpdateGateOptions, 'headless' | 'command'> & {
    readonly disableScheduling?: boolean
  } = {},
): boolean {
  if (entry === 'ctl' || options.disableScheduling === true) {
    return false
  }
  const inspected = inspectCliArgvEligibility(argv)
  if (inspected.machineOrQuiet) {
    return false
  }
  if (inspected.command !== undefined && !AUTO_UPDATE_ELIGIBLE_COMMANDS.has(inspected.command)) {
    return false
  }
  return shouldAutoCheckUpdate({
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.isTty !== undefined ? { isTty: options.isTty } : {}),
    ...(options.channel !== undefined ? { channel: options.channel } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    headless: false,
    command: inspected.command ?? 'launcher',
  })
}

export function buildAutoUpdateOptions(
  options: EntryAutoUpdateOptions & { readonly channelInfo: InstallChannelDetection },
): AutoUpdateOptions {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const cacheDir = options.cacheDir ?? resolveOtaCacheDir(options.homeDir)
  const { channel, binaryPath } = options.channelInfo
  const enabled = shouldEnableAutoUpdateForArgv(options.entry, options.argv, {
    env,
    ...(options.isTty !== undefined ? { isTty: options.isTty } : {}),
    channel,
    platform,
    ...(options.disableScheduling !== undefined
      ? { disableScheduling: options.disableScheduling }
      : {}),
  })

  const publicKey = channel === 'standalone' ? resolveOtaPublicKey(options.publicKey) : undefined
  const allowPackageManager = isPackageManagerChannel(channel)

  return {
    ...SPRAWL_OTA_PRODUCT,
    currentVersion: options.currentVersion,
    channel,
    ...(channel === 'standalone' && binaryPath !== undefined ? { binaryPath } : {}),
    ...(channel === 'standalone' ? { verifyArgs: [...STANDALONE_VERIFY_ARGS] } : {}),
    ...(publicKey !== undefined ? { publicKey } : {}),
    ...(allowPackageManager ? { allowPackageManager: true } : {}),
    platform,
    arch,
    cacheDir,
    intervalMs: options.intervalMs ?? UPDATE_CHECK_INTERVAL_MS,
    enabled,
  }
}

export async function runEntryAutoUpdate(
  options: EntryAutoUpdateOptions,
): Promise<EntryAutoUpdateOutcome> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const channelInfo =
    options.channelInfo ??
    detectInstallChannel({
      env,
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      platform,
      ...options.detectChannelOptions,
    })

  const autoOptions = buildAutoUpdateOptions({
    ...options,
    env,
    platform,
    channelInfo,
  })
  const fallbackStatePath = resolveOtaStatePath(channelInfo, {
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
  })
  const callAutoUpdate = options.autoUpdateFn ?? autoUpdate

  try {
    const result = await callAutoUpdate(autoOptions)
    return {
      kind: 'ready',
      result,
      channelInfo,
      statePath: result.statePath ?? fallbackStatePath,
    }
  } catch (error) {
    if (getErrorCode(error) === CLI_OTA_BUSY_CODE) {
      return {
        kind: 'busy',
        message: CLI_OTA_BUSY_MESSAGE,
        channelInfo,
      }
    }
    return {
      kind: 'ready',
      result: { status: 'skipped', reason: 'unavailable' },
      channelInfo,
      statePath: fallbackStatePath,
    }
  }
}
