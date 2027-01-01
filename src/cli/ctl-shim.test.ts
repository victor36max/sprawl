import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ensureCtlShim,
  formatCtlShimScript,
  formatCtlWindowsShimScript,
  isCompiledSprawlBinary,
  quotePosixArg,
  quoteWindowsBatchArg,
  resolveCtlInvocation,
} from '@/cli/ctl-shim'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('ctl-shim', () => {
  it('safely POSIX-quotes arguments containing spaces and single quotes', () => {
    expect(quotePosixArg('/tmp/my dir/sprawl')).toBe("'/tmp/my dir/sprawl'")
    expect(quotePosixArg("it's here")).toBe("'it'\\''s here'")
  })

  it('detects compiled single-binary execution vs dev JS runtime', () => {
    const dir = makeTempDir('sprawl-bin-detect-')
    const fakeBin = join(dir, 'sprawl')
    writeFileSync(fakeBin, '#!/bin/sh\necho ok\n', 'utf8')
    chmodSync(fakeBin, 0o755)

    expect(
      isCompiledSprawlBinary({
        execPath: fakeBin,
        argv1: '/$bunfs/root/sprawl',
        importMetaUrl: 'file:///$bunfs/root/sprawl',
      }),
    ).toBe(true)

    expect(
      isCompiledSprawlBinary({
        execPath: 'C:\\tools\\sprawl.exe',
        argv1: 'B:/~BUN/root/cli.js',
        importMetaUrl: 'file:///B:/~BUN/root/cli.js',
      }),
    ).toBe(true)

    expect(
      isCompiledSprawlBinary({
        execPath: fakeBin,
        argv1: undefined,
        importMetaUrl: 'file:///app/src/cli.ts',
      }),
    ).toBe(true)

    expect(
      isCompiledSprawlBinary({
        execPath: '/usr/local/bin/node',
        argv1: '/app/src/cli.ts',
        importMetaUrl: 'file:///app/src/cli.ts',
      }),
    ).toBe(false)
  })

  it('resolves compiled-self, bun-script, and fallback sibling-binary invocations', () => {
    const dir = makeTempDir('sprawl-ctl-resolve-')
    const fakeCompiled = join(dir, 'sprawl')
    writeFileSync(fakeCompiled, '#!/bin/sh\nexit 0\n', 'utf8')
    chmodSync(fakeCompiled, 0o755)

    expect(
      resolveCtlInvocation({
        execPath: fakeCompiled,
        argv1: '/$bunfs/root/sprawl',
        importMetaUrl: 'file:///$bunfs/root/sprawl',
      }),
    ).toEqual({
      kind: 'compiled-self',
      command: fakeCompiled,
      args: ['ctl'],
    })

    const bundledDist = join(dir, 'dist')
    mkdirSync(bundledDist, { recursive: true })
    const bundledCli = join(bundledDist, 'cli.js')
    const bundledCtl = join(bundledDist, 'ctl.js')
    writeFileSync(bundledCli, '#!/usr/bin/env node\n', 'utf8')
    writeFileSync(bundledCtl, '#!/usr/bin/env node\n', 'utf8')

    expect(
      resolveCtlInvocation({
        execPath: '/usr/local/bin/node',
        argv1: bundledCli,
        importMetaUrl: pathToFileURL(bundledCli).href,
        cwd: dir,
        ctlScriptPath: join(dir, 'missing-ctl.ts'),
        env: { PATH: '' },
      }),
    ).toEqual({
      kind: 'bundled-script',
      command: '/usr/local/bin/node',
      args: [bundledCtl],
    })

    const fakeBinDir = join(dir, 'fake-bin')
    mkdirSync(fakeBinDir, { recursive: true })
    const fakeCtl = join(fakeBinDir, 'sprawl-ctl')
    writeFileSync(fakeCtl, '#!/bin/sh\nexit 0\n', 'utf8')
    chmodSync(fakeCtl, 0o755)

    expect(
      resolveCtlInvocation({
        execPath: '/usr/local/bin/node',
        argv1: '/app/src/cli.ts',
        importMetaUrl: 'file:///app/src/cli.ts',
        cwd: dir,
        ctlScriptPath: join(dir, 'missing-ctl.ts'),
        env: { PATH: fakeBinDir },
        platform: 'linux',
        pathDelimiter: delimiter,
      }),
    ).toEqual({
      kind: 'sibling-binary',
      command: fakeCtl,
      args: [],
    })

    expect(() =>
      resolveCtlInvocation({
        execPath: '/usr/local/bin/node',
        argv1: '/app/src/cli.ts',
        importMetaUrl: 'file:///app/src/cli.ts',
        cwd: dir,
        ctlScriptPath: join(dir, 'missing-ctl.ts'),
        env: { PATH: '' },
      }),
    ).toThrow(/Unable to resolve sprawl-ctl executable/)
  })

  it('creates executable sprawl-ctl and sprawl-ctl.cmd shims in <runDir>/bin and executes real ctl --version', () => {
    const runDir = makeTempDir('sprawl-ctl-shim-run-')
    const binDir = ensureCtlShim(runDir)
    const shimPath = join(binDir, 'sprawl-ctl')
    const cmdShimPath = join(binDir, 'sprawl-ctl.cmd')
    const scriptText = readFileSync(shimPath, 'utf8')
    const cmdText = readFileSync(cmdShimPath, 'utf8')
    expect(scriptText).toContain('#!/bin/sh')
    expect(scriptText).toContain('exec ')
    expect(cmdText).toContain('@echo off')
    expect(cmdText).toContain('%*')

    const versionOut =
      process.platform === 'win32'
        ? (() => {
            const res = spawnSync(
              process.env['ComSpec'] ?? 'cmd.exe',
              ['/d', '/s', '/c', `""${cmdShimPath}" --version"`],
              {
                encoding: 'utf8',
                windowsVerbatimArguments: true,
              },
            )
            expect(res.status).toBe(0)
            return res.stdout
          })()
        : execFileSync(shimPath, ['--version'], { encoding: 'utf8' })
    expect(versionOut.trim()).toMatch(/^sprawl-ctl \d+\.\d+\.\d+/)

    const formatted = formatCtlShimScript({
      kind: 'compiled-self',
      command: '/opt/my bin/sprawl',
      args: ['ctl'],
    })
    expect(formatted).toBe("#!/bin/sh\nexec '/opt/my bin/sprawl' 'ctl' \"$@\"\n")

    expect(quoteWindowsBatchArg('C:\\Program Files\\100%dev\\sprawl.exe')).toBe(
      '"C:\\Program Files\\100%%dev\\sprawl.exe"',
    )
    expect(
      formatCtlWindowsShimScript({
        kind: 'compiled-self',
        command: 'C:\\Program Files\\Sprawl\\sprawl.exe',
        args: ['ctl'],
      }),
    ).toBe('@echo off\r\n"C:\\Program Files\\Sprawl\\sprawl.exe" "ctl" %*\r\n')

    // Wrapping another .cmd binary prefixes with `call` so exit codes propagate properly.
    expect(
      formatCtlWindowsShimScript({
        kind: 'sibling-binary',
        command: 'C:\\Users\\me\\AppData\\Roaming\\npm\\sprawl-ctl.cmd',
        args: [],
      }),
    ).toBe('@echo off\r\ncall "C:\\Users\\me\\AppData\\Roaming\\npm\\sprawl-ctl.cmd" %*\r\n')
  })

  it('resolves bun.exe, dist/sprawl.exe, and sprawl-ctl.cmd on simulated win32 with Path casing', () => {
    const dir = makeTempDir('sprawl-ctl-win-')
    const binDir = join(dir, 'win bin')
    const distDir = join(dir, 'dist')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(distDir, { recursive: true })

    // 1. bun.exe on mixed-case quoted Path with ctl.ts
    const fakeBunExe = join(binDir, 'bun.exe')
    const fakeCtlTs = join(dir, 'ctl.ts')
    writeFileSync(fakeBunExe, 'pe binary', 'utf8')
    writeFileSync(fakeCtlTs, 'console.log("ctl")\n', 'utf8')

    expect(
      resolveCtlInvocation({
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        argv1: 'C:\\app\\src\\cli.ts',
        importMetaUrl: 'file:///app/src/cli.ts',
        cwd: dir,
        ctlScriptPath: fakeCtlTs,
        env: { Path: `"${binDir}"` },
        platform: 'win32',
      }),
    ).toEqual({
      kind: 'bun-script',
      command: fakeBunExe,
      args: [fakeCtlTs],
    })

    // 2. dist/sprawl.exe fallback when bun.exe is absent
    const fakeDistSprawlExe = join(distDir, 'sprawl.exe')
    writeFileSync(fakeDistSprawlExe, 'pe binary', 'utf8')
    expect(
      resolveCtlInvocation({
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        argv1: 'C:\\app\\src\\cli.ts',
        importMetaUrl: 'file:///app/src/cli.ts',
        cwd: dir,
        ctlScriptPath: join(dir, 'missing-ctl.ts'),
        env: { Path: '' },
        platform: 'win32',
      }),
    ).toEqual({
      kind: 'compiled-self',
      command: fakeDistSprawlExe,
      args: ['ctl'],
    })

    // 3. sprawl-ctl.cmd on Path when dist binaries are absent
    const cleanCwd = makeTempDir('sprawl-ctl-win-empty-')
    const fakeCtlCmd = join(binDir, 'sprawl-ctl.cmd')
    writeFileSync(fakeCtlCmd, '@echo off\r\n', 'utf8')
    expect(
      resolveCtlInvocation({
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        argv1: 'C:\\app\\src\\cli.ts',
        importMetaUrl: 'file:///app/src/cli.ts',
        cwd: cleanCwd,
        ctlScriptPath: join(cleanCwd, 'missing-ctl.ts'),
        env: { Path: `"${binDir}"` },
        platform: 'win32',
      }),
    ).toEqual({
      kind: 'sibling-binary',
      command: fakeCtlCmd,
      args: [],
    })
  })
})
