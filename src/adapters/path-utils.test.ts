import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_WIN32_PATHEXT,
  findEnvKeysCaseInsensitive,
  getEnvCaseInsensitive,
  getEnvComSpec,
  getEnvPath,
  getEnvPathext,
  isExecutableFile,
  isExecutableFileSync,
  isWindowsBatchFile,
  mergeEnvRecords,
  parsePathext,
  prependEnvPath,
  resolveExecutableOnPath,
  resolveExecutableOnPathSync,
  setEnvPath,
  splitPathEntries,
} from '@/adapters/path-utils'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('env PATH / PATHEXT / ComSpec helpers', () => {
  it('reads Path, PATH, path, PATHEXT, and ComSpec case-insensitively', () => {
    const winEnv: Record<string, string> = {
      Path: 'C:\\Windows\\System32;C:\\Program Files\\nodejs',
      Pathext: '.EXE;.CMD',
      COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
    }

    expect(getEnvPath(winEnv)).toBe('C:\\Windows\\System32;C:\\Program Files\\nodejs')
    expect(getEnvPathext(winEnv)).toBe('.EXE;.CMD')
    expect(getEnvComSpec(winEnv)).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(getEnvPath({ path: '/custom/bin' })).toBe('/custom/bin')
    expect(getEnvPath({})).toBeUndefined()
    expect(getEnvComSpec({ ComSpec: '   ' })).toBeUndefined()
    expect(getEnvCaseInsensitive({ PATH: '/a', Path: '/b' }, 'PATH')).toBe('/a')
    expect(findEnvKeysCaseInsensitive({ Path: '/a', PATH: '/b', HOME: '/h' }, 'path')).toEqual([
      'Path',
      'PATH',
    ])
  })

  it('sets and prepends PATH without creating duplicate Path/PATH keys', () => {
    const env: Record<string, string> = { Path: 'C:\\Windows\\System32' }
    expect(setEnvPath(env, 'C:\\Tools;C:\\Windows\\System32')).toBe('Path')
    expect(env).toEqual({ Path: 'C:\\Tools;C:\\Windows\\System32' })
    expect(Object.keys(env)).toEqual(['Path'])

    prependEnvPath(env, 'C:\\Run\\bin', { platform: 'win32' })
    expect(env).toEqual({ Path: 'C:\\Run\\bin;C:\\Tools;C:\\Windows\\System32' })
    expect(Object.keys(env)).toEqual(['Path'])

    // Case-insensitive duplicate check on win32 avoids re-prepending.
    prependEnvPath(env, 'c:\\run\\bin', { platform: 'win32' })
    expect(env).toEqual({ Path: 'C:\\Run\\bin;C:\\Tools;C:\\Windows\\System32' })

    // Pre-existing duplicates collapse cleanly into one canonical key.
    const dupEnv: Record<string, string> = { Path: 'C:\\Old', PATH: 'C:\\New' }
    expect(setEnvPath(dupEnv, 'C:\\Canonical')).toBe('PATH')
    expect(dupEnv).toEqual({ PATH: 'C:\\Canonical' })

    const emptyEnv: Record<string, string> = {}
    prependEnvPath(emptyEnv, '/opt/bin', { platform: 'linux' })
    expect(emptyEnv).toEqual({ PATH: '/opt/bin' })
  })

  it('merges base and override env without introducing Path/PATH collisions', () => {
    const merged = mergeEnvRecords(
      { Path: 'C:\\Windows', PATHEXT: '.EXE;.CMD', KEEP: '1', UNDEF: undefined },
      { PATH: 'C:\\Override', pathext: '.CMD', EXTRA: '2' },
    )
    expect(merged).toEqual({
      KEEP: '1',
      PATH: 'C:\\Override',
      pathext: '.CMD',
      EXTRA: '2',
    })
    expect(findEnvKeysCaseInsensitive(merged, 'path')).toEqual(['PATH'])
    expect(findEnvKeysCaseInsensitive(merged, 'pathext')).toEqual(['pathext'])

    const winMerged = mergeEnvRecords(
      { Path: 'C:\\Windows', MyVar: 'old' },
      { MYVAR: 'new' },
      { platform: 'win32' },
    )
    expect(winMerged).toEqual({ Path: 'C:\\Windows', MYVAR: 'new' })
  })
})

describe('splitPathEntries & parsePathext', () => {
  it('strips surrounding double quotes and preserves semicolons inside quotes on win32', () => {
    const raw =
      'C:\\Windows\\System32;"C:\\Program Files\\nodejs"; "C:\\Tools;v2" ;"" ;C:\\Users\\me\\AppData\\Roaming\\npm'
    expect(splitPathEntries(raw, { platform: 'win32' })).toEqual([
      'C:\\Windows\\System32',
      'C:\\Program Files\\nodejs',
      'C:\\Tools;v2',
      'C:\\Users\\me\\AppData\\Roaming\\npm',
    ])
    expect(splitPathEntries(undefined, { platform: 'win32' })).toEqual([])
    expect(splitPathEntries('/usr/local/bin::/usr/bin', { platform: 'linux' })).toEqual([
      '/usr/local/bin',
      '/usr/bin',
    ])
  })

  it('parses PATHEXT with defaults, normalization, and deduplication', () => {
    expect(parsePathext(undefined)).toEqual(DEFAULT_WIN32_PATHEXT.split(';'))
    expect(parsePathext('')).toEqual(DEFAULT_WIN32_PATHEXT.split(';'))
    expect(parsePathext('exe;".CMD";.exe;.bat;.;')).toEqual(['.exe', '.CMD', '.bat'])
  })

  it('identifies Windows batch file extensions case-insensitively', () => {
    expect(isWindowsBatchFile('C:\\npm\\codex.cmd')).toBe(true)
    expect(isWindowsBatchFile('C:\\npm\\CODEX.CMD')).toBe(true)
    expect(isWindowsBatchFile('C:\\npm\\tool.bat')).toBe(true)
    expect(isWindowsBatchFile('C:\\npm\\TOOL.BAT')).toBe(true)
    expect(isWindowsBatchFile('C:\\npm\\agy.exe')).toBe(false)
    expect(isWindowsBatchFile('/usr/bin/codex')).toBe(false)
  })
})

describe('resolveExecutableOnPath & resolveExecutableOnPathSync', () => {
  it('resolves .exe, .cmd, and .bat on simulated win32 with Path casing, quotes, and F_OK', async () => {
    const dirWithSpaces = await makeTempDir('sprawl win bin ')
    const agyExe = path.join(dirWithSpaces, 'agy.exe')
    const codexCmd = path.join(dirWithSpaces, 'codex.cmd')
    const codexPosixShim = path.join(dirWithSpaces, 'codex')
    const claudeBat = path.join(dirWithSpaces, 'claude.bat')
    const upperCmd = path.join(dirWithSpaces, 'upper.CMD')

    // Intentionally leave files non-executable (0o644) to prove win32 uses F_OK, not POSIX X_OK.
    await writeFile(agyExe, 'fake pe binary', 'utf8')
    await chmod(agyExe, 0o644)
    await writeFile(codexPosixShim, '#!/bin/sh\necho posix\n', 'utf8')
    await chmod(codexPosixShim, 0o755)
    await writeFile(codexCmd, '@echo off\r\necho codex\r\n', 'utf8')
    await chmod(codexCmd, 0o644)
    await writeFile(claudeBat, '@echo off\r\necho claude\r\n', 'utf8')
    await chmod(claudeBat, 0o644)
    await writeFile(upperCmd, '@echo off\r\necho upper\r\n', 'utf8')
    await chmod(upperCmd, 0o644)

    const winEnv = {
      Path: `"${dirWithSpaces}";C:\\nonexistent`,
    }

    expect(await isExecutableFile(agyExe, 'win32')).toBe(true)
    expect(isExecutableFileSync(agyExe, 'win32')).toBe(true)
    expect(await isExecutableFile(dirWithSpaces, 'win32')).toBe(false)

    // Sync & async both resolve .exe, .cmd, .bat, and skip the extensionless POSIX shim.
    expect(await resolveExecutableOnPath('agy', { env: winEnv, platform: 'win32' })).toBe(agyExe)
    expect(resolveExecutableOnPathSync('agy', { env: winEnv, platform: 'win32' })).toBe(agyExe)
    expect(await resolveExecutableOnPath('codex', { env: winEnv, platform: 'win32' })).toBe(
      codexCmd,
    )
    expect(resolveExecutableOnPathSync('codex', { env: winEnv, platform: 'win32' })).toBe(codexCmd)
    expect(await resolveExecutableOnPath('claude', { env: winEnv, platform: 'win32' })).toBe(
      claudeBat,
    )
    expect(
      resolveExecutableOnPathSync('upper', { env: winEnv, platform: 'win32' })?.toLowerCase(),
    ).toBe(upperCmd.toLowerCase())

    // Case-sensitive check: proves PATHEXT uppercase fallback matches even when lowercase misses.
    expect(
      resolveExecutableOnPathSync('upper', {
        env: { Path: dirWithSpaces, PATHEXT: '.CMD' },
        platform: 'win32',
        isExecutable: (candidate) => candidate === upperCmd,
      }),
    ).toBe(upperCmd)

    // Explicit paths with and without extension resolve cleanly on win32.
    expect(
      await resolveExecutableOnPath(path.join(dirWithSpaces, 'agy'), { platform: 'win32' }),
    ).toBe(agyExe)
    expect(
      resolveExecutableOnPathSync(path.join(dirWithSpaces, 'codex.cmd'), { platform: 'win32' }),
    ).toBe(codexCmd)
    expect(resolveExecutableOnPathSync('', { env: winEnv, platform: 'win32' })).toBeUndefined()
  })

  it('honors PATHEXT extension priority order on win32', async () => {
    const dir = await makeTempDir('sprawl-pathext-priority-')
    const toolExe = path.join(dir, 'tool.exe')
    const toolCmd = path.join(dir, 'tool.cmd')
    const toolBat = path.join(dir, 'tool.bat')

    await writeFile(toolExe, 'exe', 'utf8')
    await writeFile(toolCmd, 'cmd', 'utf8')
    await writeFile(toolBat, 'bat', 'utf8')

    // Default PATHEXT (.COM;.EXE;.BAT;.CMD) prefers .exe over .bat and .cmd.
    expect(resolveExecutableOnPathSync('tool', { pathEnv: dir, platform: 'win32' })).toBe(toolExe)
    expect(await resolveExecutableOnPath('tool', { pathEnv: dir, platform: 'win32' })).toBe(toolExe)

    // Custom PATHEXT (.CMD;.BAT;.EXE) prefers .cmd first.
    expect(
      resolveExecutableOnPathSync('tool', {
        env: { Path: dir, PATHEXT: '.CMD;.BAT;.EXE' },
        platform: 'win32',
      }),
    ).toBe(toolCmd)
    expect(
      await resolveExecutableOnPath('tool', {
        env: { Path: dir, PATHEXT: '.BAT;.CMD;.EXE' },
        platform: 'win32',
      }),
    ).toBe(toolBat)
  })

  it('skips extensionless POSIX shims on win32 and does not leak ambient PATH when env is empty', async () => {
    const dir1 = await makeTempDir('sprawl-win-dir1-')
    const dir2 = await makeTempDir('sprawl-win-dir2-')
    const posixOnly = path.join(dir1, 'codex')
    const winShim = path.join(dir2, 'codex.cmd')

    await writeFile(posixOnly, '#!/bin/sh\n', 'utf8')
    await chmod(posixOnly, 0o755)
    await writeFile(winShim, '@echo off\r\n', 'utf8')

    // dir1 only has extensionless POSIX shim, so win32 skips it and finds dir2/codex.cmd.
    expect(
      resolveExecutableOnPathSync('codex', {
        env: { Path: `${dir1};${dir2}` },
        platform: 'win32',
      }),
    ).toBe(winShim)

    // Virtual Windows paths with custom isExecutable join using win32 backslashes.
    const checked: string[] = []
    const virtualResolved = resolveExecutableOnPathSync('agy', {
      env: { Path: '"C:\\Program Files\\Agy"' },
      platform: 'win32',
      isExecutable: (candidate) => {
        checked.push(candidate)
        return candidate === 'C:\\Program Files\\Agy\\agy.exe'
      },
    })
    expect(virtualResolved).toBe('C:\\Program Files\\Agy\\agy.exe')
    expect(checked).toContain('C:\\Program Files\\Agy\\agy.com')
    expect(checked).toContain('C:\\Program Files\\Agy\\agy.exe')

    // Explicit empty env must not fall back to ambient process.env.PATH.
    expect(resolveExecutableOnPathSync('node', { env: {}, platform: 'win32' })).toBeUndefined()
    expect(await resolveExecutableOnPath('node', { env: {}, platform: 'win32' })).toBeUndefined()
  })

  it('probes explicit-extension paths verbatim on win32 even outside custom PATHEXT while still skipping extensionless POSIX shims', async () => {
    const dirWithDots = await makeTempDir('sprawl.win.dir-')
    const nodeExe = path.join(dirWithDots, 'node.exe')
    const agentPy = path.join(dirWithDots, 'agent.py')
    const dottedToolExe = path.join(dirWithDots, 'my.tool.exe')
    const posixCodex = path.join(dirWithDots, 'codex')
    const cmdCodex = path.join(dirWithDots, 'codex.cmd')

    await writeFile(nodeExe, 'fake pe binary', 'utf8')
    await writeFile(agentPy, 'print("hi")\n', 'utf8')
    await writeFile(dottedToolExe, 'fake pe binary', 'utf8')
    await writeFile(posixCodex, '#!/bin/sh\necho posix\n', 'utf8')
    await chmod(posixCodex, 0o755)
    await writeFile(cmdCodex, '@echo off\r\necho codex\r\n', 'utf8')

    // Explicit path with .exe under restrictive custom PATHEXT=.CMD resolves verbatim.
    expect(
      resolveExecutableOnPathSync(nodeExe, {
        env: { PATHEXT: '.CMD' },
        platform: 'win32',
      }),
    ).toBe(nodeExe)
    expect(
      await resolveExecutableOnPath(nodeExe, {
        env: { PATHEXT: '.CMD' },
        platform: 'win32',
      }),
    ).toBe(nodeExe)

    // Explicit path with non-PATHEXT extension (.py) resolves verbatim.
    expect(resolveExecutableOnPathSync(agentPy, { platform: 'win32' })).toBe(agentPy)
    expect(await resolveExecutableOnPath(agentPy, { platform: 'win32' })).toBe(agentPy)

    // Virtual Windows paths outside PATHEXT resolve verbatim.
    expect(
      resolveExecutableOnPathSync('C:\\nodejs\\node.exe', {
        env: { PATHEXT: '.CMD' },
        platform: 'win32',
        isExecutable: (candidate) => candidate === 'C:\\nodejs\\node.exe',
      }),
    ).toBe('C:\\nodejs\\node.exe')
    expect(
      await resolveExecutableOnPath('C:\\tools\\agent.py', {
        env: { PATHEXT: '.EXE;.CMD' },
        platform: 'win32',
        isExecutable: (candidate) => candidate === 'C:\\tools\\agent.py',
      }),
    ).toBe('C:\\tools\\agent.py')

    // Bare name with explicit extension outside custom PATHEXT resolves on PATH.
    expect(
      resolveExecutableOnPathSync('node.exe', {
        env: { Path: dirWithDots, PATHEXT: '.CMD' },
        platform: 'win32',
      }),
    ).toBe(nodeExe)

    // Basename containing a dot without matching literal file still falls back to PATHEXT.
    expect(
      resolveExecutableOnPathSync(path.join(dirWithDots, 'my.tool'), {
        platform: 'win32',
      }),
    ).toBe(dottedToolExe)

    // Directory name containing dots does NOT fool explicit-extension detection:
    // extensionless POSIX shim `<dir.with.dots>/codex` is still skipped in favor of `codex.cmd`.
    expect(
      resolveExecutableOnPathSync(posixCodex, {
        platform: 'win32',
      }),
    ).toBe(cmdCodex)
    expect(
      await resolveExecutableOnPath(posixCodex, {
        platform: 'win32',
      }),
    ).toBe(cmdCodex)
  })
})
