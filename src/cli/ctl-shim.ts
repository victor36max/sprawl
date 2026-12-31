import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path, { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isWindowsBatchFile, resolveExecutableOnPathSync } from '@/adapters/path-utils'

const JS_RUNTIME_BASENAMES = new Set([
  'bun',
  'bun.exe',
  'bun.cmd',
  'node',
  'node.exe',
  'node.cmd',
  'deno',
  'deno.exe',
  'tsx',
  'tsx.cmd',
  'ts-node',
  'ts-node.cmd',
])

export interface DetectCompiledBinaryOptions {
  readonly execPath?: string
  readonly argv1?: string | undefined
  readonly importMetaUrl?: string
}

export interface CtlInvocation {
  readonly kind: 'compiled-self' | 'bundled-script' | 'bun-script' | 'sibling-binary'
  readonly command: string
  readonly args: readonly string[]
}

export interface ResolveCtlInvocationOptions extends DetectCompiledBinaryOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly ctlScriptPath?: string
  readonly cwd?: string
  readonly platform?: NodeJS.Platform
  readonly pathDelimiter?: string
}

export interface EnsureCtlShimOptions extends ResolveCtlInvocationOptions {
  readonly invocation?: CtlInvocation
}

export function quotePosixArg(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export function quoteWindowsBatchArg(value: string): string {
  const escaped = value
    .replace(/\r\n|\r|\n/g, ' ')
    .replaceAll('%', '%%')
    .replaceAll('"', '""')
  return `"${escaped}"`
}

function getExecutableBasename(filePath: string): string {
  return (
    filePath.includes('\\') ? path.win32.basename(filePath) : basename(filePath)
  ).toLowerCase()
}

export function isCompiledSprawlBinary(options: DetectCompiledBinaryOptions = {}): boolean {
  const execPath = options.execPath ?? process.execPath
  const argv1 = options.argv1 ?? process.argv[1]
  const metaUrl = options.importMetaUrl ?? import.meta.url

  if (metaUrl.includes('/$bunfs/') || metaUrl.includes('/~BUN/') || metaUrl.includes('\\~BUN\\')) {
    return true
  }
  if (
    argv1 !== undefined &&
    (argv1.startsWith('/$bunfs/') || argv1.includes('/~BUN/') || argv1.includes('\\~BUN\\'))
  ) {
    return true
  }

  const execName = getExecutableBasename(execPath)
  return !JS_RUNTIME_BASENAMES.has(execName) && existsSync(execPath)
}

function resolveSiblingBundledCtlPath(importMetaUrl?: string): string | null {
  try {
    const modulePath = fileURLToPath(importMetaUrl ?? import.meta.url)
    if (!modulePath.endsWith('.js') && !modulePath.endsWith('.mjs')) {
      return null
    }
    const siblingCtl = resolve(dirname(modulePath), 'ctl.js')
    return existsSync(siblingCtl) ? siblingCtl : null
  } catch {
    return null
  }
}

function resolveDefaultCtlScriptPath(cwd: string): string | null {
  try {
    const moduleDir = dirname(fileURLToPath(import.meta.url))
    const relativeToModule = resolve(moduleDir, '..', 'ctl.ts')
    if (existsSync(relativeToModule)) {
      return relativeToModule
    }
  } catch {
    // Ignore non-file import.meta.url in bundled environments.
  }

  const fromCwd = resolve(cwd, 'src', 'ctl.ts')
  return existsSync(fromCwd) ? fromCwd : null
}

export function resolveCtlInvocation(options: ResolveCtlInvocationOptions = {}): CtlInvocation {
  const execPath = options.execPath ?? process.execPath
  const env = options.env ?? process.env
  const cwd = resolve(options.cwd ?? process.cwd())
  const platform = options.platform ?? process.platform
  const pathOpts = {
    env,
    platform,
    ...(options.pathDelimiter !== undefined ? { pathDelimiter: options.pathDelimiter } : {}),
  }

  if (isCompiledSprawlBinary(options)) {
    return {
      kind: 'compiled-self',
      command: execPath,
      args: ['ctl'],
    }
  }

  const siblingBundledCtl = resolveSiblingBundledCtlPath(options.importMetaUrl)
  if (siblingBundledCtl !== null) {
    return {
      kind: 'bundled-script',
      command: execPath,
      args: [siblingBundledCtl],
    }
  }

  const ctlScriptPath = options.ctlScriptPath ?? resolveDefaultCtlScriptPath(cwd)
  const execName = getExecutableBasename(execPath)
  const bunPath =
    execName === 'bun' || execName === 'bun.exe'
      ? execPath
      : (resolveExecutableOnPathSync('bun', pathOpts) ?? null)

  if (ctlScriptPath !== null && existsSync(ctlScriptPath) && bunPath !== null) {
    return {
      kind: 'bun-script',
      command: bunPath,
      args: [ctlScriptPath],
    }
  }

  const distCtl = resolveExecutableOnPathSync(resolve(cwd, 'dist', 'sprawl-ctl'), pathOpts)
  if (distCtl !== undefined) {
    return {
      kind: 'sibling-binary',
      command: distCtl,
      args: [],
    }
  }

  const distSprawl = resolveExecutableOnPathSync(resolve(cwd, 'dist', 'sprawl'), pathOpts)
  if (distSprawl !== undefined) {
    return {
      kind: 'compiled-self',
      command: distSprawl,
      args: ['ctl'],
    }
  }

  const onPathCtl = resolveExecutableOnPathSync('sprawl-ctl', pathOpts)
  if (onPathCtl !== undefined) {
    return {
      kind: 'sibling-binary',
      command: onPathCtl,
      args: [],
    }
  }

  throw new Error(
    'Unable to resolve sprawl-ctl executable: neither Bun + src/ctl.ts nor a compiled sprawl/sprawl-ctl binary was found.',
  )
}

export function formatCtlShimScript(invocation: CtlInvocation): string {
  const parts = [invocation.command, ...invocation.args].map(quotePosixArg)
  return `#!/bin/sh\nexec ${parts.join(' ')} "$@"\n`
}

export function formatCtlWindowsShimScript(invocation: CtlInvocation): string {
  const parts = [invocation.command, ...invocation.args].map(quoteWindowsBatchArg)
  const prefix = isWindowsBatchFile(invocation.command) ? 'call ' : ''
  return `@echo off\r\n${prefix}${parts.join(' ')} %*\r\n`
}

/**
 * Generates executable `sprawl-ctl` (POSIX) and `sprawl-ctl.cmd` (Windows) shims inside
 * `<runDir>/bin/` so every spawned external agent CLI can invoke `sprawl-ctl` on `PATH`
 * identically in dev mode (`bun run`), Node-hosted Vitest runs, and compiled single-binary
 * `dist/sprawl` distributions across POSIX and Windows.
 */
export function ensureCtlShim(runDir: string, options: EnsureCtlShimOptions = {}): string {
  const invocation = options.invocation ?? resolveCtlInvocation(options)
  const binDir = join(resolve(runDir), 'bin')
  const posixShimPath = join(binDir, 'sprawl-ctl')
  const windowsShimPath = join(binDir, 'sprawl-ctl.cmd')

  mkdirSync(binDir, { recursive: true })
  writeFileSync(posixShimPath, formatCtlShimScript(invocation), 'utf8')
  writeFileSync(windowsShimPath, formatCtlWindowsShimScript(invocation), 'utf8')
  if (process.platform !== 'win32') {
    chmodSync(posixShimPath, 0o755)
  }
  return binDir
}
