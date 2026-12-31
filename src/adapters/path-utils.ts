import { accessSync, constants as fsConstants, statSync } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import path from 'node:path'

export const DEFAULT_WIN32_PATHEXT = '.COM;.EXE;.BAT;.CMD'

const CASE_INSENSITIVE_CORE_ENV_NAMES = new Set(['path', 'pathext', 'comspec'])

export interface PathSplitOptions {
  readonly platform?: NodeJS.Platform
  readonly pathDelimiter?: string
}

export interface PrependEnvPathOptions extends PathSplitOptions {}

export interface MergeEnvOptions {
  readonly platform?: NodeJS.Platform
}

export interface ResolveExecutableOptions extends PathSplitOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly pathEnv?: string | undefined
  readonly pathext?: string | undefined
  readonly pathEntries?: readonly string[]
  readonly isExecutable?: (filePath: string) => boolean | Promise<boolean>
}

export interface ResolveExecutableSyncOptions extends PathSplitOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly pathEnv?: string | undefined
  readonly pathext?: string | undefined
  readonly pathEntries?: readonly string[]
  readonly isExecutable?: (filePath: string) => boolean
}

export function isWindowsBatchFile(filePath: string): boolean {
  return /\.(?:cmd|bat)$/i.test(filePath)
}

export function findEnvKeysCaseInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  targetName: string,
): string[] {
  const lower = targetName.toLowerCase()
  return Object.keys(env).filter((key) => key.toLowerCase() === lower)
}

export function getEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  targetName: string,
): string | undefined {
  if (Object.hasOwn(env, targetName) && env[targetName] !== undefined) {
    return env[targetName]
  }
  const lower = targetName.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && value !== undefined) {
      return value
    }
  }
  return undefined
}

export function getEnvPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  return getEnvCaseInsensitive(env, 'PATH')
}

export function getEnvPathext(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  return getEnvCaseInsensitive(env, 'PATHEXT')
}

export function getEnvComSpec(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const value = getEnvCaseInsensitive(env, 'ComSpec')?.trim()
  return value !== undefined && value.length > 0 ? value : undefined
}

/**
 * Sets PATH on a mutable env record without introducing duplicate `Path` / `PATH` keys.
 * Preserves the existing casing (e.g. `Path` on Windows) when a single key exists, and
 * collapses any pre-existing casing duplicates into one canonical key.
 */
export function setEnvPath(env: Record<string, string>, value: string): string {
  const matchingKeys = findEnvKeysCaseInsensitive(env, 'PATH')
  if (matchingKeys.length === 0) {
    env['PATH'] = value
    return 'PATH'
  }

  const targetKey =
    matchingKeys.length === 1
      ? (matchingKeys[0] ?? 'PATH')
      : matchingKeys.includes('PATH')
        ? 'PATH'
        : (matchingKeys[0] ?? 'PATH')

  for (const key of matchingKeys) {
    if (key !== targetKey) {
      delete env[key]
    }
  }
  env[targetKey] = value
  return targetKey
}

/**
 * Merges `baseEnv` and `overrideEnv` into a clean `Record<string, string>`.
 * Prevents `Path`/`PATH`, `PATHEXT`, and `ComSpec` casing collisions on all platforms
 * (and prevents any case-insensitive key collisions when `platform === 'win32'`).
 */
export function mergeEnvRecords(
  baseEnv: Readonly<Record<string, string | undefined>>,
  overrideEnv?: Readonly<Record<string, string | undefined>>,
  options: MergeEnvOptions = {},
): Record<string, string> {
  const isWin32 = (options.platform ?? process.platform) === 'win32'
  const merged: Record<string, string> = {}

  const deleteCaseVariants = (key: string): void => {
    const lower = key.toLowerCase()
    if (!isWin32 && !CASE_INSENSITIVE_CORE_ENV_NAMES.has(lower)) {
      return
    }
    for (const existingKey of Object.keys(merged)) {
      if (existingKey !== key && existingKey.toLowerCase() === lower) {
        delete merged[existingKey]
      }
    }
  }

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) {
      deleteCaseVariants(key)
      merged[key] = value
    }
  }

  if (overrideEnv !== undefined) {
    for (const [key, value] of Object.entries(overrideEnv)) {
      if (value !== undefined) {
        deleteCaseVariants(key)
        merged[key] = value
      }
    }
  }

  return merged
}

export function splitPathEntries(
  pathValue: string | undefined,
  options: PathSplitOptions = {},
): string[] {
  if (pathValue === undefined || pathValue.length === 0) {
    return []
  }

  const platform = options.platform ?? process.platform
  const isWin32 = platform === 'win32'
  const delim = options.pathDelimiter ?? (isWin32 ? ';' : ':')

  if (!isWin32) {
    return pathValue.split(delim).filter((entry) => entry.length > 0)
  }

  const entries: string[] = []
  let current = ''
  let inQuotes = false

  for (let i = 0; i < pathValue.length; i += 1) {
    const ch = pathValue[i]
    if (ch === '"') {
      inQuotes = !inQuotes
      continue
    }
    if (ch === delim && !inQuotes) {
      const cleaned = current.trim()
      if (cleaned.length > 0) {
        entries.push(cleaned)
      }
      current = ''
      continue
    }
    current += ch
  }

  const cleaned = current.trim()
  if (cleaned.length > 0) {
    entries.push(cleaned)
  }
  return entries
}

function normalizePathSegmentForCompare(segment: string, isWin32: boolean): string {
  const unquoted = isWin32 ? segment.trim().replace(/^"+|"+$/g, '') : segment
  return isWin32 ? unquoted.toLowerCase() : unquoted
}

export function prependEnvPath(
  env: Record<string, string>,
  dir: string,
  options: PrependEnvPathOptions = {},
): void {
  if (dir.length === 0) {
    return
  }

  const platform = options.platform ?? process.platform
  const isWin32 = platform === 'win32'
  const delim = options.pathDelimiter ?? (isWin32 ? ';' : ':')
  const existingPath = getEnvPath(env) ?? ''
  const segments = splitPathEntries(existingPath, { platform, pathDelimiter: delim })
  const normalizedTarget = normalizePathSegmentForCompare(dir, isWin32)

  if (
    segments.some((entry) => normalizePathSegmentForCompare(entry, isWin32) === normalizedTarget)
  ) {
    return
  }

  const nextValue = existingPath.length > 0 ? `${dir}${delim}${existingPath}` : dir
  setEnvPath(env, nextValue)
}

export function parsePathext(rawPathext?: string): readonly string[] {
  const source =
    rawPathext !== undefined && rawPathext.trim().length > 0 ? rawPathext : DEFAULT_WIN32_PATHEXT

  const extensions: string[] = []
  const seenLower = new Set<string>()

  for (const rawEntry of source.split(';')) {
    const cleaned = rawEntry.trim().replace(/^"+|"+$/g, '')
    if (cleaned.length === 0) {
      continue
    }
    const normalized = cleaned.startsWith('.') ? cleaned : `.${cleaned}`
    const lower = normalized.toLowerCase()
    if (lower.length <= 1 || seenLower.has(lower)) {
      continue
    }
    seenLower.add(lower)
    extensions.push(normalized)
  }

  if (extensions.length === 0) {
    return DEFAULT_WIN32_PATHEXT.split(';')
  }

  return extensions
}

function hasPathSeparator(command: string): boolean {
  return command.includes('/') || command.includes('\\')
}

function hasPathextExtension(command: string, pathextList: readonly string[]): boolean {
  const lowerCommand = command.toLowerCase()
  return pathextList.some((ext) => lowerCommand.endsWith(ext.toLowerCase()))
}

function joinDirAndName(dir: string, name: string, platform: NodeJS.Platform): string {
  if (platform === 'win32' && (dir.includes('\\') || /^[A-Za-z]:/.test(dir))) {
    return path.win32.join(dir, name)
  }
  return path.join(dir, name)
}

function buildWindowsCandidateNames(command: string, pathextList: readonly string[]): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()

  const pushUnique = (value: string): void => {
    if (!seen.has(value)) {
      seen.add(value)
      candidates.push(value)
    }
  }

  if (hasPathextExtension(command, pathextList)) {
    pushUnique(command)
    return candidates
  }

  // On Windows, try PATHEXT extensions in strict priority order.
  // Check lowercase first then original PATHEXT casing so simulated win32 tests on
  // case-sensitive POSIX filesystems match both `codex.cmd` and `codex.CMD`.
  for (const ext of pathextList) {
    const lowerExt = ext.toLowerCase()
    pushUnique(`${command}${lowerExt}`)
    if (ext !== lowerExt) {
      pushUnique(`${command}${ext}`)
    }
  }

  return candidates
}

export async function isExecutableFile(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  try {
    const fileStat = await stat(filePath)
    if (!fileStat.isFile()) {
      return false
    }
    await access(filePath, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export function isExecutableFileSync(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    const fileStat = statSync(filePath)
    if (!fileStat.isFile()) {
      return false
    }
    accessSync(filePath, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function resolveCandidateDirs(options: {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly pathEnv?: string | undefined
  readonly pathEntries?: readonly string[]
  readonly platform: NodeJS.Platform
  readonly pathDelimiter?: string
}): readonly string[] {
  if (options.pathEntries !== undefined) {
    return options.pathEntries
      .map((entry) => (options.platform === 'win32' ? entry.trim().replace(/^"+|"+$/g, '') : entry))
      .filter((entry) => entry.length > 0)
  }

  const rawPath =
    options.pathEnv !== undefined
      ? options.pathEnv
      : options.env !== undefined
        ? getEnvPath(options.env)
        : getEnvPath(process.env)

  return splitPathEntries(rawPath, {
    platform: options.platform,
    ...(options.pathDelimiter !== undefined ? { pathDelimiter: options.pathDelimiter } : {}),
  })
}

function resolveEffectivePathext(options: {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly pathext?: string | undefined
}): readonly string[] {
  const rawPathext =
    options.pathext !== undefined
      ? options.pathext
      : options.env !== undefined
        ? getEnvPathext(options.env)
        : getEnvPathext(process.env)
  return parsePathext(rawPathext)
}

export async function resolveExecutableOnPath(
  command: string,
  pathEnvOrOptions?: string | ResolveExecutableOptions,
  extraOptions?: ResolveExecutableOptions,
): Promise<string | undefined> {
  if (command.length === 0) {
    return undefined
  }

  const options: ResolveExecutableOptions =
    typeof pathEnvOrOptions === 'string'
      ? { ...extraOptions, pathEnv: pathEnvOrOptions }
      : (pathEnvOrOptions ?? extraOptions ?? {})

  const platform = options.platform ?? process.platform
  const checkExecutable =
    options.isExecutable ?? ((candidate: string) => isExecutableFile(candidate, platform))

  const pathextList = platform === 'win32' ? resolveEffectivePathext(options) : []

  if (hasPathSeparator(command)) {
    const candidates =
      platform === 'win32' ? buildWindowsCandidateNames(command, pathextList) : [command]
    for (const candidate of candidates) {
      if (await checkExecutable(candidate)) {
        return candidate
      }
    }
    return undefined
  }

  const dirs = resolveCandidateDirs({
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.pathEnv !== undefined ? { pathEnv: options.pathEnv } : {}),
    ...(options.pathEntries !== undefined ? { pathEntries: options.pathEntries } : {}),
    platform,
    ...(options.pathDelimiter !== undefined ? { pathDelimiter: options.pathDelimiter } : {}),
  })

  const names = platform === 'win32' ? buildWindowsCandidateNames(command, pathextList) : [command]

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = joinDirAndName(dir, name, platform)
      if (await checkExecutable(candidate)) {
        return candidate
      }
    }
  }

  return undefined
}

export function resolveExecutableOnPathSync(
  command: string,
  options: ResolveExecutableSyncOptions = {},
): string | undefined {
  if (command.length === 0) {
    return undefined
  }

  const platform = options.platform ?? process.platform
  const checkExecutable =
    options.isExecutable ?? ((candidate: string) => isExecutableFileSync(candidate, platform))

  const pathextList = platform === 'win32' ? resolveEffectivePathext(options) : []

  if (hasPathSeparator(command)) {
    const candidates =
      platform === 'win32' ? buildWindowsCandidateNames(command, pathextList) : [command]
    for (const candidate of candidates) {
      if (checkExecutable(candidate)) {
        return candidate
      }
    }
    return undefined
  }

  const dirs = resolveCandidateDirs({
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.pathEnv !== undefined ? { pathEnv: options.pathEnv } : {}),
    ...(options.pathEntries !== undefined ? { pathEntries: options.pathEntries } : {}),
    platform,
    ...(options.pathDelimiter !== undefined ? { pathDelimiter: options.pathDelimiter } : {}),
  })

  const names = platform === 'win32' ? buildWindowsCandidateNames(command, pathextList) : [command]

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = joinDirAndName(dir, name, platform)
      if (checkExecutable(candidate)) {
        return candidate
      }
    }
  }

  return undefined
}
