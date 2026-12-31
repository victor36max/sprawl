import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { StoreValidationError } from '@/store/types'
import { areSamePath } from '@/workspace/paths'

export const SPRAWL_DIR_NAME = '.sprawl'
export const RUNS_DIR_NAME = 'runs'
export const STATE_DB_FILENAME = 'state.db'

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export type RunDirLocation = 'project' | 'home' | 'custom'
export type RunDirScope = 'auto' | 'project' | 'home'

export interface ResolveRunsBaseOptions {
  readonly cwd?: string
  readonly homeDir?: string
  readonly projectRoot?: string
  readonly baseDir?: string
  readonly scope?: RunDirScope
}

export interface ResolvedRunsBase {
  readonly baseDir: string
  readonly location: RunDirLocation
  readonly projectRoot: string | null
}

export interface RunDirectoryPaths {
  readonly runId: string
  readonly location: RunDirLocation
  readonly projectRoot: string | null
  readonly baseDir: string
  readonly runDir: string
  readonly stateDbPath: string
  readonly worktreesDir: string
  readonly sandboxesDir: string
  readonly sharedDir: string
  readonly logsDir: string
  readonly resultDir: string
}

export function assertSafePathSegment(value: string, label: string): string {
  if (!SAFE_SEGMENT_RE.test(value) || value === '.' || value === '..' || value.includes('..')) {
    throw new StoreValidationError(
      `Invalid ${label} "${value}": must match ${SAFE_SEGMENT_RE.source} and contain no path traversal`,
    )
  }
  return value
}

export function findGitRoot(startDir: string): string | null {
  let current = resolve(startDir)
  while (true) {
    if (existsSync(join(current, '.git'))) {
      return current
    }
    const parent = dirname(current)
    if (parent === current) {
      return null
    }
    current = parent
  }
}

export function findProjectSprawlRoot(startDir: string, homeDir: string): string | null {
  const resolvedHome = resolve(homeDir)
  let current = resolve(startDir)
  while (true) {
    if (!areSamePath(current, resolvedHome) && existsSync(join(current, SPRAWL_DIR_NAME))) {
      return current
    }
    const parent = dirname(current)
    if (parent === current) {
      return null
    }
    current = parent
  }
}

export function resolveRunsBaseDir(options: ResolveRunsBaseOptions = {}): ResolvedRunsBase {
  if (options.baseDir !== undefined) {
    return {
      baseDir: resolve(options.baseDir),
      location: 'custom',
      projectRoot: options.projectRoot ? resolve(options.projectRoot) : null,
    }
  }

  const cwd = resolve(options.cwd ?? process.cwd())
  const homeDir = resolve(options.homeDir ?? homedir())
  const scope = options.scope ?? 'auto'

  if (scope === 'home') {
    return {
      baseDir: join(homeDir, SPRAWL_DIR_NAME, RUNS_DIR_NAME),
      location: 'home',
      projectRoot: null,
    }
  }

  if (scope === 'project') {
    const projectRoot = resolve(options.projectRoot ?? cwd)
    return {
      baseDir: join(projectRoot, SPRAWL_DIR_NAME, RUNS_DIR_NAME),
      location: 'project',
      projectRoot,
    }
  }

  if (options.projectRoot !== undefined) {
    const projectRoot = resolve(options.projectRoot)
    return {
      baseDir: join(projectRoot, SPRAWL_DIR_NAME, RUNS_DIR_NAME),
      location: 'project',
      projectRoot,
    }
  }

  const gitRoot = findGitRoot(cwd)
  if (gitRoot !== null) {
    return {
      baseDir: join(gitRoot, SPRAWL_DIR_NAME, RUNS_DIR_NAME),
      location: 'project',
      projectRoot: gitRoot,
    }
  }

  const sprawlRoot = findProjectSprawlRoot(cwd, homeDir)
  if (sprawlRoot !== null) {
    return {
      baseDir: join(sprawlRoot, SPRAWL_DIR_NAME, RUNS_DIR_NAME),
      location: 'project',
      projectRoot: sprawlRoot,
    }
  }

  return {
    baseDir: join(homeDir, SPRAWL_DIR_NAME, RUNS_DIR_NAME),
    location: 'home',
    projectRoot: null,
  }
}

export class RunDirectory implements RunDirectoryPaths {
  readonly runId: string
  readonly location: RunDirLocation
  readonly projectRoot: string | null
  readonly baseDir: string
  readonly runDir: string
  readonly stateDbPath: string
  readonly worktreesDir: string
  readonly sandboxesDir: string
  readonly sharedDir: string
  readonly logsDir: string
  readonly resultDir: string

  constructor(runId: string, resolvedBase: ResolvedRunsBase) {
    this.runId = assertSafePathSegment(runId, 'runId')
    this.location = resolvedBase.location
    this.projectRoot = resolvedBase.projectRoot
    this.baseDir = resolvedBase.baseDir
    this.runDir = join(this.baseDir, this.runId)
    this.stateDbPath = join(this.runDir, STATE_DB_FILENAME)
    this.worktreesDir = join(this.runDir, 'worktrees')
    this.sandboxesDir = join(this.runDir, 'sandboxes')
    this.sharedDir = join(this.runDir, 'shared')
    this.logsDir = join(this.runDir, 'logs')
    this.resultDir = join(this.runDir, 'result')
  }

  ensure(): this {
    mkdirSync(this.runDir, { recursive: true })
    mkdirSync(this.worktreesDir, { recursive: true })
    mkdirSync(this.sandboxesDir, { recursive: true })
    mkdirSync(this.sharedDir, { recursive: true })
    mkdirSync(this.logsDir, { recursive: true })
    mkdirSync(this.resultDir, { recursive: true })
    return this
  }

  exists(): boolean {
    return existsSync(this.runDir)
  }

  hasStateDb(): boolean {
    return existsSync(this.stateDbPath)
  }

  worktreePath(agentId: string): string {
    return join(this.worktreesDir, assertSafePathSegment(agentId, 'agentId'))
  }

  sandboxPath(agentId: string): string {
    return join(this.sandboxesDir, assertSafePathSegment(agentId, 'agentId'))
  }

  sharedAgentDir(agentId: string): string {
    return join(this.sharedDir, assertSafePathSegment(agentId, 'agentId'))
  }

  agentLogPath(agentId: string): string {
    return join(this.logsDir, `${assertSafePathSegment(agentId, 'agentId')}.jsonl`)
  }

  resultFilePath(filename: string): string {
    return join(this.resultDir, assertSafePathSegment(filename, 'filename'))
  }
}

export function resolveRunDirectory(
  runId: string,
  options: ResolveRunsBaseOptions = {},
): RunDirectory {
  return new RunDirectory(runId, resolveRunsBaseDir(options))
}

export function createRunDirectory(
  runId: string,
  options: ResolveRunsBaseOptions = {},
): RunDirectory {
  return resolveRunDirectory(runId, options).ensure()
}

export function locateRunDirectory(
  runId: string,
  options: ResolveRunsBaseOptions = {},
): RunDirectory | null {
  assertSafePathSegment(runId, 'runId')
  const primary = resolveRunDirectory(runId, options)
  if (primary.exists()) {
    return primary
  }

  if (options.baseDir === undefined && (options.scope ?? 'auto') === 'auto') {
    const homeCandidate = resolveRunDirectory(runId, { ...options, scope: 'home' })
    if (!areSamePath(homeCandidate.runDir, primary.runDir) && homeCandidate.exists()) {
      return homeCandidate
    }
  }

  return null
}

export function listRunDirectories(options: ResolveRunsBaseOptions = {}): RunDirectory[] {
  const resolved = resolveRunsBaseDir(options)
  if (!existsSync(resolved.baseDir)) {
    return []
  }

  let entries: string[]
  try {
    entries = readdirSync(resolved.baseDir)
  } catch {
    return []
  }
  const dirs: RunDirectory[] = []
  for (const entry of entries) {
    if (!SAFE_SEGMENT_RE.test(entry) || entry.includes('..')) {
      continue
    }
    const fullPath = join(resolved.baseDir, entry)
    try {
      if (statSync(fullPath).isDirectory()) {
        dirs.push(new RunDirectory(entry, resolved))
      }
    } catch {
      continue
    }
  }

  return dirs.toSorted((a, b) => a.runId.localeCompare(b.runId))
}
