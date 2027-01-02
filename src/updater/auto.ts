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

const AUTO_UPDATE_ELIGIBLE_COMMANDS = new Set(['run', 'resume'])

const THEME_VALUES = new Set(['auto', 'dark', 'light'])

const RUN_ZERO_ARG_FLAGS = new Set([
  '-h',
  '--help',
  '--sandbox',
  '--no-sandbox',
  '--headless',
  '--no-headless',
  '--json',
])

const RUN_NUMERIC_VALUE_FLAGS = new Set([
  '-n',
  '--max-branch',
  '--branch-factor',
  '--max-depth',
  '--max-agents',
  '--max-concurrent',
  '--max-time',
  '--max-cost',
])

const DIRECT_RUN_STRING_VALUE_FLAGS = new Set([
  '--workspace-mode',
  '--theme',
  '--model',
  '--thinking',
  '--effort',
  '--output',
  '--format',
])

const NEGATIVE_NUMBER_RE = /^-(?:\d+(?:\.\d+)?|\.\d+)$/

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
  const trimmed = value.trim()
  return trimmed.length > 0 && !/^(0|false)$/i.test(trimmed)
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

function isOptionLike(token: string): boolean {
  return token === '--' || (token.startsWith('-') && token.length > 1)
}

function splitOptionToken(token: string): { readonly flag: string; readonly inlineValue?: string } {
  const eqIndex = token.indexOf('=')
  if (eqIndex === -1) {
    return { flag: token }
  }
  return {
    flag: token.slice(0, eqIndex),
    inlineValue: token.slice(eqIndex + 1),
  }
}

function isDirectRunOptionFlag(flag: string): boolean {
  return (
    RUN_ZERO_ARG_FLAGS.has(flag) ||
    RUN_NUMERIC_VALUE_FLAGS.has(flag) ||
    DIRECT_RUN_STRING_VALUE_FLAGS.has(flag) ||
    flag === '--pool'
  )
}

function isAllowedRunOrResumeFlag(flag: string, mode: 'run' | 'resume'): boolean {
  return isDirectRunOptionFlag(flag) || (mode === 'resume' && flag === '--follow-up')
}

function inspectCliArgvEligibility(argv: readonly string[]): {
  readonly command: string | undefined
  readonly eligible: boolean
} {
  if (argv.length === 0) {
    return { command: 'launcher', eligible: true }
  }

  let startIndex = 0
  while (startIndex < argv.length) {
    const token = argv[startIndex]
    if (token === undefined) {
      break
    }
    const { flag, inlineValue } = splitOptionToken(token)
    if (flag !== '--theme') {
      break
    }
    let rawTheme: string
    if (inlineValue !== undefined) {
      rawTheme = inlineValue
      startIndex += 1
    } else {
      const next = argv[startIndex + 1]
      if (next === undefined || isOptionLike(next)) {
        return { command: undefined, eligible: false }
      }
      rawTheme = next
      startIndex += 2
    }
    if (!THEME_VALUES.has(rawTheme.trim())) {
      return { command: undefined, eligible: false }
    }
  }

  if (startIndex >= argv.length) {
    return { command: 'launcher', eligible: true }
  }

  const rest = argv.slice(startIndex)
  const first = rest[0]
  if (first === undefined) {
    return { command: 'launcher', eligible: true }
  }
  if (first === '-h' || first === '--help') {
    return { command: 'help', eligible: false }
  }
  if (first === '-v' || first === '--version') {
    return { command: 'version', eligible: false }
  }
  if (rest.length === 1 && first === '--headless') {
    return { command: 'help', eligible: false }
  }
  if (AUTO_UPDATE_BLOCKED_COMMANDS.has(first)) {
    return { command: first, eligible: false }
  }

  let mode: 'run' | 'resume'
  let scanArgs: readonly string[]
  if (AUTO_UPDATE_ELIGIBLE_COMMANDS.has(first)) {
    mode = first === 'resume' ? 'resume' : 'run'
    scanArgs = rest.slice(1)
  } else {
    const { flag: firstFlag } = splitOptionToken(first)
    if (first !== '--' && isOptionLike(first) && !isDirectRunOptionFlag(firstFlag)) {
      return { command: undefined, eligible: false }
    }
    mode = 'run'
    scanArgs = rest
  }

  let headless = false
  let json = false
  let hasFormat = false
  let hasHelp = false
  let hasNonEmptyPositional = false
  let afterDoubleDash = false

  for (let i = 0; i < scanArgs.length; i += 1) {
    const token = scanArgs[i]
    if (token === undefined) {
      break
    }
    if (afterDoubleDash) {
      if (token.trim().length > 0) {
        hasNonEmptyPositional = true
      }
      continue
    }
    if (token === '--') {
      afterDoubleDash = true
      continue
    }
    if (!isOptionLike(token)) {
      if (token.trim().length > 0) {
        hasNonEmptyPositional = true
      }
      continue
    }

    const { flag, inlineValue } = splitOptionToken(token)
    if (!isAllowedRunOrResumeFlag(flag, mode)) {
      return { command: mode, eligible: false }
    }

    if (flag === '-h' || flag === '--help') {
      if (inlineValue !== undefined) {
        return { command: mode, eligible: false }
      }
      hasHelp = true
      continue
    }
    if (flag === '--headless') {
      if (inlineValue !== undefined) {
        return { command: mode, eligible: false }
      }
      headless = true
      continue
    }
    if (flag === '--no-headless') {
      if (inlineValue !== undefined) {
        return { command: mode, eligible: false }
      }
      headless = false
      continue
    }
    if (flag === '--json') {
      if (inlineValue !== undefined) {
        return { command: mode, eligible: false }
      }
      json = true
      continue
    }
    if (flag === '--sandbox' || flag === '--no-sandbox') {
      if (inlineValue !== undefined) {
        return { command: mode, eligible: false }
      }
      continue
    }
    if (flag === '--format') {
      hasFormat = true
      if (inlineValue === undefined) {
        const next = scanArgs[i + 1]
        if (next === undefined || isOptionLike(next)) {
          return { command: mode, eligible: false }
        }
        i += 1
      }
      continue
    }
    if (flag === '--pool') {
      if (inlineValue === undefined) {
        const next = scanArgs[i + 1]
        if (next === undefined || isOptionLike(next)) {
          return { command: mode, eligible: false }
        }
        i += 1
      }
      continue
    }
    if (RUN_NUMERIC_VALUE_FLAGS.has(flag)) {
      if (inlineValue === undefined) {
        const next = scanArgs[i + 1]
        if (next === undefined || (isOptionLike(next) && !NEGATIVE_NUMBER_RE.test(next))) {
          return { command: mode, eligible: false }
        }
        i += 1
      }
      continue
    }
    if (DIRECT_RUN_STRING_VALUE_FLAGS.has(flag) || (mode === 'resume' && flag === '--follow-up')) {
      if (inlineValue === undefined) {
        const next = scanArgs[i + 1]
        if (next === undefined || isOptionLike(next)) {
          return { command: mode, eligible: false }
        }
        i += 1
      }
      continue
    }
  }

  return {
    command: mode,
    eligible: hasNonEmptyPositional && !headless && !json && !hasFormat && !hasHelp,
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
  if (!inspected.eligible) {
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
