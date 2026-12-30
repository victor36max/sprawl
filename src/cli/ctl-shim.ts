import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const JS_RUNTIME_BASENAMES = new Set([
  'bun',
  'bun.exe',
  'node',
  'node.exe',
  'deno',
  'deno.exe',
  'tsx',
  'ts-node',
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
}

export interface EnsureCtlShimOptions extends ResolveCtlInvocationOptions {
  readonly invocation?: CtlInvocation
}

export function quotePosixArg(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stats = statSync(filePath)
    if (!stats.isFile()) {
      return false
    }
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function findOnPath(
  executableName: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const rawPath = env['PATH'] ?? ''
  for (const entry of rawPath.split(delimiter)) {
    if (entry.length === 0) {
      continue
    }
    const candidate = join(entry, executableName)
    if (isExecutableFile(candidate)) {
      return candidate
    }
  }
  return null
}

export function isCompiledSprawlBinary(options: DetectCompiledBinaryOptions = {}): boolean {
  const execPath = options.execPath ?? process.execPath
  const argv1 = options.argv1 ?? process.argv[1]
  const metaUrl = options.importMetaUrl ?? import.meta.url

  if (metaUrl.includes('/$bunfs/') || metaUrl.includes('\\~BUN\\')) {
    return true
  }
  if (argv1 !== undefined && (argv1.startsWith('/$bunfs/') || argv1.includes('\\~BUN\\'))) {
    return true
  }

  const execName = basename(execPath).toLowerCase()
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
  const execName = basename(execPath).toLowerCase()
  const bunPath = execName === 'bun' || execName === 'bun.exe' ? execPath : findOnPath('bun', env)

  if (ctlScriptPath !== null && existsSync(ctlScriptPath) && bunPath !== null) {
    return {
      kind: 'bun-script',
      command: bunPath,
      args: [ctlScriptPath],
    }
  }

  const distCtl = resolve(cwd, 'dist', 'sprawl-ctl')
  if (isExecutableFile(distCtl)) {
    return {
      kind: 'sibling-binary',
      command: distCtl,
      args: [],
    }
  }

  const distSprawl = resolve(cwd, 'dist', 'sprawl')
  if (isExecutableFile(distSprawl)) {
    return {
      kind: 'compiled-self',
      command: distSprawl,
      args: ['ctl'],
    }
  }

  const onPathCtl = findOnPath('sprawl-ctl', env)
  if (onPathCtl !== null) {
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

/**
 * Generates an executable `sprawl-ctl` shim inside `<runDir>/bin/` so every spawned external
 * agent CLI can invoke `sprawl-ctl` on `PATH` identically in dev mode (`bun run`), Node-hosted
 * Vitest runs, and compiled single-binary `dist/sprawl` distributions.
 */
export function ensureCtlShim(runDir: string, options: EnsureCtlShimOptions = {}): string {
  const invocation = options.invocation ?? resolveCtlInvocation(options)
  const binDir = join(resolve(runDir), 'bin')
  const shimPath = join(binDir, 'sprawl-ctl')

  mkdirSync(binDir, { recursive: true })
  writeFileSync(shimPath, formatCtlShimScript(invocation), 'utf8')
  chmodSync(shimPath, 0o755)
  return binDir
}
