import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ensureCtlShim,
  formatCtlShimScript,
  isCompiledSprawlBinary,
  quotePosixArg,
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
        importMetaUrl: `file://${bundledCli}`,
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

  it('creates an executable sprawl-ctl shim in <runDir>/bin and executes real ctl --version', () => {
    const runDir = makeTempDir('sprawl-ctl-shim-run-')
    const binDir = ensureCtlShim(runDir)
    const shimPath = join(binDir, 'sprawl-ctl')
    const scriptText = readFileSync(shimPath, 'utf8')
    expect(scriptText).toContain('#!/bin/sh')
    expect(scriptText).toContain('exec ')

    const versionOut = execFileSync(shimPath, ['--version'], { encoding: 'utf8' })
    expect(versionOut.trim()).toMatch(/^sprawl-ctl \d+\.\d+\.\d+/)

    const formatted = formatCtlShimScript({
      kind: 'compiled-self',
      command: '/opt/my bin/sprawl',
      args: ['ctl'],
    })
    expect(formatted).toBe("#!/bin/sh\nexec '/opt/my bin/sprawl' 'ctl' \"$@\"\n")
  })
})
