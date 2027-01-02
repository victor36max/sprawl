import { lstatSync, realpathSync, type Stats } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { InstallChannel } from 'cli-ota'

export const SPRAWL_OTA_PRODUCT = {
  repo: 'victor36max/sprawl',
  packageName: 'sprawl',
  binaryName: 'sprawl',
} as const

export interface InstallChannelDetection {
  readonly channel: InstallChannel
  readonly binaryPath?: string
  readonly reason?: string
}

export interface DetectInstallChannelOptions {
  readonly isStandaloneBuild?: boolean
  readonly execPath?: string
  readonly argv1?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  readonly realpathFn?: (targetPath: string) => string
  readonly lstatFn?: (
    targetPath: string,
  ) => Pick<Stats, 'isFile' | 'isSymbolicLink' | 'mode' | 'nlink'>
}

const JS_RUNTIME_BASENAMES = new Set([
  'node',
  'node.exe',
  'bun',
  'bun.exe',
  'deno',
  'deno.exe',
  'tsx',
  'ts-node',
])

export function isCompiledStandaloneBuild(): boolean {
  return typeof SPRAWL_STANDALONE_BUILD === 'boolean' && SPRAWL_STANDALONE_BUILD
}

function normalizePosixSlashes(filePath: string): string {
  return filePath.replaceAll('\\', '/')
}

function getPathModule(platform: NodeJS.Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix
}

function isPlatformAbsolute(filePath: string, platform: NodeJS.Platform): boolean {
  return getPathModule(platform).isAbsolute(filePath)
}

function normalizeForComparison(filePath: string, platform: NodeJS.Platform): string {
  const resolved = getPathModule(platform).resolve(filePath)
  const normalized = normalizePosixSlashes(resolved).replace(/\/+$/, '')
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

function isWithinDirectory(
  targetPath: string,
  rootDir: string,
  platform: NodeJS.Platform,
): boolean {
  const normalizedTarget = normalizeForComparison(targetPath, platform)
  const normalizedRoot = normalizeForComparison(rootDir, platform)
  if (normalizedRoot.length === 0) {
    return false
  }
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}/`)
}

function isJsRuntimeExecutable(filePath: string): boolean {
  const base = path.posix.basename(normalizePosixSlashes(filePath)).toLowerCase()
  return JS_RUNTIME_BASENAMES.has(base)
}

function isThirdPartyManagedPath(filePath: string): boolean {
  const normalized = normalizePosixSlashes(filePath).toLowerCase()
  return (
    normalized.includes('/nix/store/') ||
    normalized.includes('/cellar/') ||
    normalized.includes('/homebrew/opt/') ||
    normalized.includes('/linuxbrew/opt/') ||
    normalized.includes('/scoop/apps/') ||
    normalized.includes('/chocolatey/lib/') ||
    normalized.includes('/chocolatey/bin/')
  )
}

function isEphemeralPath(filePath: string): boolean {
  const normalized = normalizePosixSlashes(filePath).toLowerCase()
  return (
    normalized.includes('/_npx/') ||
    normalized.includes('/bunx-') ||
    normalized.includes('/.cache/bunx/') ||
    normalized.includes('/pnpm/dlx/') ||
    normalized.includes('/pnpm-dlx-') ||
    normalized.includes('/npm-cache/_npx/')
  )
}

function isSourceCheckoutScript(filePath: string): boolean {
  const normalized = normalizePosixSlashes(filePath)
  if (normalized.includes('/node_modules/')) {
    return false
  }
  return /(?:^|\/)src\/(?:cli|ctl)\.[cm]?ts$/.test(normalized)
}

function safeRealpath(
  targetPath: string,
  realpathFn: (target: string) => string,
): string | undefined {
  try {
    return realpathFn(targetPath)
  } catch {
    return undefined
  }
}

function isInsideSprawlPackage(normalizedPath: string): boolean {
  const lower = normalizedPath.toLowerCase()
  return (
    /\/node_modules\/sprawl\/dist\/(?:cli|ctl)\.[cm]?js$/.test(lower) ||
    /\/node_modules\/sprawl\/bin\//.test(lower)
  )
}

function collectVerifiedNpmGlobalRoots(
  execPath: string,
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  platform: NodeJS.Platform,
): string[] {
  const pathMod = getPathModule(platform)
  const roots: string[] = []
  const addPrefix = (prefix: string | undefined): void => {
    const trimmed = prefix?.trim()
    if (!trimmed) {
      return
    }
    if (platform === 'win32') {
      roots.push(pathMod.join(trimmed, 'node_modules', 'sprawl'))
    } else {
      roots.push(pathMod.join(trimmed, 'lib', 'node_modules', 'sprawl'))
    }
  }

  addPrefix(env['npm_config_prefix'])
  addPrefix(env['NPM_CONFIG_PREFIX'])

  if (isJsRuntimeExecutable(execPath)) {
    const binDir = pathMod.dirname(execPath)
    const binName = pathMod.basename(binDir).toLowerCase()
    if (platform === 'win32') {
      addPrefix(binDir)
    } else if (binName === 'bin') {
      addPrefix(pathMod.dirname(binDir))
    }
  }

  if (platform === 'win32') {
    const appData = env['APPDATA']?.trim()
    if (appData) {
      roots.push(pathMod.join(appData, 'npm', 'node_modules', 'sprawl'))
    }
  } else {
    roots.push(
      pathMod.join(homeDir, '.npm-global', 'lib', 'node_modules', 'sprawl'),
      pathMod.join(homeDir, '.npm-packages', 'lib', 'node_modules', 'sprawl'),
      '/usr/local/lib/node_modules/sprawl',
      '/usr/lib/node_modules/sprawl',
      '/opt/homebrew/lib/node_modules/sprawl',
    )
  }

  return roots
}

function collectVerifiedBunGlobalRoots(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  platform: NodeJS.Platform,
): string[] {
  const pathMod = getPathModule(platform)
  const bunInstall = env['BUN_INSTALL']?.trim() || pathMod.join(homeDir, '.bun')
  return [pathMod.join(bunInstall, 'install', 'global', 'node_modules', 'sprawl')]
}

function collectVerifiedPnpmGlobalRoots(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  platform: NodeJS.Platform,
): string[] {
  const pathMod = getPathModule(platform)
  const roots: string[] = []
  const pnpmHome = env['PNPM_HOME']?.trim()
  if (pnpmHome) {
    roots.push(pathMod.join(pnpmHome, 'global'))
    roots.push(pnpmHome)
  }
  const xdgDataHome = env['XDG_DATA_HOME']?.trim()
  if (xdgDataHome) {
    roots.push(pathMod.join(xdgDataHome, 'pnpm', 'global'))
  }
  if (platform === 'darwin') {
    roots.push(pathMod.join(homeDir, 'Library', 'pnpm', 'global'))
  }
  if (platform === 'win32') {
    const localAppData = env['LOCALAPPDATA']?.trim()
    if (localAppData) {
      roots.push(pathMod.join(localAppData, 'pnpm', 'global'))
    }
  } else {
    roots.push(pathMod.join(homeDir, '.local', 'share', 'pnpm', 'global'))
  }
  return roots
}

function isVerifiedPnpmGlobalSprawl(
  resolvedScript: string,
  pnpmRoots: readonly string[],
  platform: NodeJS.Platform,
): boolean {
  const normalized = normalizePosixSlashes(resolvedScript)
  if (!isInsideSprawlPackage(normalized)) {
    return false
  }
  return pnpmRoots.some((root) => isWithinDirectory(resolvedScript, root, platform))
}

export function detectInstallChannel(
  options: DetectInstallChannelOptions = {},
): InstallChannelDetection {
  const isStandalone = options.isStandaloneBuild ?? isCompiledStandaloneBuild()
  const execPath = options.execPath ?? process.execPath
  const argv1 = options.argv1 ?? process.argv[1] ?? ''
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? os.homedir()
  const realpathFn = options.realpathFn ?? realpathSync
  const lstatFn = options.lstatFn ?? lstatSync

  if (isStandalone) {
    if (!execPath || !isPlatformAbsolute(execPath, platform)) {
      return { channel: 'unknown', reason: 'Standalone executable path is not absolute' }
    }
    const resolvedBinary = safeRealpath(execPath, realpathFn)
    if (resolvedBinary === undefined) {
      return { channel: 'unknown', reason: 'Unable to resolve standalone executable path' }
    }
    if (isThirdPartyManagedPath(resolvedBinary)) {
      return {
        channel: 'unknown',
        reason: 'Executable is managed by a third-party package manager',
      }
    }
    if (isJsRuntimeExecutable(resolvedBinary)) {
      return {
        channel: 'unknown',
        reason: 'Standalone executable resolved to a JavaScript runtime',
      }
    }
    try {
      const stat = lstatFn(resolvedBinary)
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return {
          channel: 'unknown',
          reason: 'Standalone target is not a regular file',
        }
      }
      if (platform !== 'win32') {
        const hasExecBit = (stat.mode & 0o111) !== 0
        const hasSpecialBits = (stat.mode & 0o7000) !== 0
        if (!hasExecBit || hasSpecialBits || stat.nlink !== 1) {
          return {
            channel: 'unknown',
            reason: 'Standalone target is not a regular self-managed executable',
          }
        }
      }
    } catch {
      return { channel: 'unknown', reason: 'Unable to inspect standalone executable' }
    }
    return {
      channel: 'standalone',
      binaryPath: resolvedBinary,
    }
  }

  if (argv1.length === 0) {
    return { channel: 'unknown', reason: 'Missing CLI entrypoint path' }
  }

  const pathMod = getPathModule(platform)
  const resolvedScript = safeRealpath(argv1, realpathFn) ?? pathMod.resolve(argv1)
  const rawScript = pathMod.resolve(argv1)

  if (isSourceCheckoutScript(rawScript) || isSourceCheckoutScript(resolvedScript)) {
    return { channel: 'dev', reason: 'Running from source checkout' }
  }

  if (
    env['npm_command'] === 'exec' ||
    isEphemeralPath(rawScript) ||
    isEphemeralPath(resolvedScript)
  ) {
    return { channel: 'ephemeral', reason: 'Running from an ephemeral package runner cache' }
  }

  if (isThirdPartyManagedPath(rawScript) || isThirdPartyManagedPath(resolvedScript)) {
    return { channel: 'unknown', reason: 'Managed by a third-party package manager' }
  }

  const normalizedResolved = normalizePosixSlashes(resolvedScript)
  if (!isInsideSprawlPackage(normalizedResolved)) {
    return { channel: 'unknown', reason: 'Unrecognized install path or shim' }
  }

  const bunRoots = collectVerifiedBunGlobalRoots(env, homeDir, platform)
  if (bunRoots.some((root) => isWithinDirectory(resolvedScript, root, platform))) {
    return { channel: 'bun' }
  }

  const pnpmRoots = collectVerifiedPnpmGlobalRoots(env, homeDir, platform)
  if (isVerifiedPnpmGlobalSprawl(resolvedScript, pnpmRoots, platform)) {
    return { channel: 'pnpm' }
  }

  const npmRoots = collectVerifiedNpmGlobalRoots(execPath, env, homeDir, platform)
  if (npmRoots.some((root) => isWithinDirectory(resolvedScript, root, platform))) {
    return { channel: 'npm' }
  }

  return {
    channel: 'unknown',
    reason: 'Install path is project-local or not a verified global npm/bun/pnpm installation',
  }
}
