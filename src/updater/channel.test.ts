import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detectInstallChannel, isCompiledStandaloneBuild, SPRAWL_OTA_PRODUCT } from './channel'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sprawl-channel-test-'))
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

describe('updater/channel', () => {
  it('exports expected product coordinates and defaults isCompiledStandaloneBuild to false in dev', () => {
    expect(SPRAWL_OTA_PRODUCT).toEqual({
      repo: 'victor36max/sprawl',
      packageName: 'sprawl',
      binaryName: 'sprawl',
    })
    expect(isCompiledStandaloneBuild()).toBe(false)
  })

  it('stamps compiled standalone executable as standalone with resolved binaryPath', () => {
    const dir = makeTempDir()
    const binName = process.platform === 'win32' ? 'sprawl.exe' : 'sprawl'
    const binPath = path.join(dir, binName)
    writeFileSync(binPath, '#!/bin/sh\necho ok\n', 'utf8')
    if (process.platform !== 'win32') {
      chmodSync(binPath, 0o755)
    }

    const result = detectInstallChannel({
      isStandaloneBuild: true,
      execPath: binPath,
      platform: process.platform,
    })

    expect(result.channel).toBe('standalone')
    expect(result.binaryPath).toBeTruthy()
    expect(path.basename(result.binaryPath ?? '')).toBe(binName)

    // Cross-platform POSIX check (works identically on Windows & POSIX runners)
    const posixResult = detectInstallChannel({
      isStandaloneBuild: true,
      execPath: '/usr/local/bin/sprawl',
      platform: 'darwin',
      realpathFn: (p) => p,
      lstatFn: () => ({
        isFile: () => true,
        isSymbolicLink: () => false,
        mode: 0o100755,
        nlink: 1,
      }),
    })
    expect(posixResult).toEqual({
      channel: 'standalone',
      binaryPath: '/usr/local/bin/sprawl',
    })
  })

  it('resolves symlinked standalone executable to its real regular binary path', () => {
    // Cross-platform symlink resolution test
    const syntheticResult = detectInstallChannel({
      isStandaloneBuild: true,
      execPath: '/usr/local/bin/sprawl',
      platform: 'linux',
      realpathFn: () => '/opt/sprawl/bin/sprawl-real',
      lstatFn: () => ({
        isFile: () => true,
        isSymbolicLink: () => false,
        mode: 0o100755,
        nlink: 1,
      }),
    })
    expect(syntheticResult).toEqual({
      channel: 'standalone',
      binaryPath: '/opt/sprawl/bin/sprawl-real',
    })

    if (process.platform !== 'win32') {
      const dir = makeTempDir()
      const realBin = path.join(dir, 'sprawl-real')
      const linkBin = path.join(dir, 'sprawl')
      writeFileSync(realBin, '#!/bin/sh\necho ok\n', 'utf8')
      chmodSync(realBin, 0o755)
      symlinkSync(realBin, linkBin)

      const result = detectInstallChannel({
        isStandaloneBuild: true,
        execPath: linkBin,
        platform: process.platform,
      })

      expect(result.channel).toBe('standalone')
      expect(path.basename(result.binaryPath ?? '')).toBe('sprawl-real')
    }
  })

  it('rejects JS runtimes, non-executable files, and Homebrew/Nix standalone paths as unknown', () => {
    const dir = makeTempDir()
    const nodeBin = path.join(dir, process.platform === 'win32' ? 'node.exe' : 'node')
    writeFileSync(nodeBin, '#!/bin/sh\n', 'utf8')
    if (process.platform !== 'win32') {
      chmodSync(nodeBin, 0o755)
    }

    expect(
      detectInstallChannel({
        isStandaloneBuild: true,
        execPath: nodeBin,
        platform: process.platform,
      }).channel,
    ).toBe('unknown')

    expect(
      detectInstallChannel({
        isStandaloneBuild: true,
        execPath: '/usr/local/bin/sprawl-nonexec',
        platform: 'linux',
        realpathFn: (p) => p,
        lstatFn: () => ({
          isFile: () => true,
          isSymbolicLink: () => false,
          mode: 0o100644,
          nlink: 1,
        }),
      }).channel,
    ).toBe('unknown')

    expect(
      detectInstallChannel({
        isStandaloneBuild: true,
        execPath: '/opt/homebrew/Cellar/sprawl/0.33.0/bin/sprawl',
        realpathFn: (p) => p,
        platform: 'darwin',
      }).channel,
    ).toBe('unknown')

    expect(
      detectInstallChannel({
        isStandaloneBuild: true,
        execPath: '/nix/store/abc123-sprawl/bin/sprawl',
        realpathFn: (p) => p,
        platform: 'linux',
      }).channel,
    ).toBe('unknown')
  })

  it('accepts Windows standalone executable without POSIX exec bit check', () => {
    const result = detectInstallChannel({
      isStandaloneBuild: true,
      execPath: 'C:\\Users\\dev\\bin\\sprawl.exe',
      platform: 'win32',
      realpathFn: (p) => p,
      lstatFn: () => ({
        isFile: () => true,
        isSymbolicLink: () => false,
        mode: 0o666,
        nlink: 1,
      }),
    })
    expect(result.channel).toBe('standalone')
    expect(result.binaryPath).toBe('C:\\Users\\dev\\bin\\sprawl.exe')
  })

  it('classifies source checkout as dev and npx/bunx/dlx caches as ephemeral', () => {
    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: '/usr/local/bin/bun',
        argv1: '/Users/dev/sprawl/src/cli.ts',
        realpathFn: (p) => p,
      }).channel,
    ).toBe('dev')

    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: '/usr/local/bin/node',
        argv1: '/Users/dev/.npm/_npx/12345/node_modules/sprawl/dist/cli.js',
        realpathFn: (p) => p,
      }).channel,
    ).toBe('ephemeral')

    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: '/Users/dev/.bun/bin/bun',
        argv1: '/tmp/bunx-501-sprawl@0.33.0/node_modules/sprawl/dist/cli.js',
        realpathFn: (p) => p,
      }).channel,
    ).toBe('ephemeral')

    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: '/usr/local/bin/node',
        argv1: '/usr/local/lib/node_modules/sprawl/dist/cli.js',
        env: { npm_command: 'exec' },
        realpathFn: (p) => p,
      }).channel,
    ).toBe('ephemeral')
  })

  it('verifies global npm, bun, and pnpm installs accurately', () => {
    const homeDir = '/Users/dev'

    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: '/Users/dev/.bun/bin/bun',
        argv1: '/Users/dev/.bun/install/global/node_modules/sprawl/dist/cli.js',
        homeDir,
        env: {},
        platform: 'darwin',
        realpathFn: (p) => p,
      }).channel,
    ).toBe('bun')

    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: '/usr/local/bin/node',
        argv1:
          '/Users/dev/Library/pnpm/global/5/.pnpm/sprawl@0.33.0/node_modules/sprawl/dist/cli.js',
        homeDir,
        env: {},
        platform: 'darwin',
        realpathFn: (p) => p,
      }).channel,
    ).toBe('pnpm')

    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: '/Users/dev/.nvm/versions/node/v26.13.1/bin/node',
        argv1: '/Users/dev/.nvm/versions/node/v26.13.1/lib/node_modules/sprawl/dist/cli.js',
        homeDir,
        env: {},
        platform: 'darwin',
        realpathFn: (p) => p,
      }).channel,
    ).toBe('npm')

    // sprawl-ctl (dist/ctl.js) in verified global npm/bun/pnpm shares the same channel as sprawl
    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: '/usr/local/bin/node',
        argv1: '/usr/local/lib/node_modules/sprawl/dist/ctl.js',
        homeDir,
        env: {},
        platform: 'darwin',
        realpathFn: (p) => p,
      }).channel,
    ).toBe('npm')

    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: '/Users/dev/.bun/bin/bun',
        argv1: '/Users/dev/.bun/install/global/node_modules/sprawl/dist/ctl.js',
        homeDir,
        env: {},
        platform: 'darwin',
        realpathFn: (p) => p,
      }).channel,
    ).toBe('bun')

    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: '/usr/local/bin/bun',
        argv1: '/Users/dev/repos/sprawl/src/ctl.ts',
        homeDir,
        env: {},
        platform: 'darwin',
        realpathFn: (p) => p,
      }).channel,
    ).toBe('dev')

    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: '/usr/bin/node',
        argv1: '/custom/npm-prefix/lib/node_modules/sprawl/dist/cli.js',
        homeDir,
        env: { npm_config_prefix: '/custom/npm-prefix' },
        platform: 'linux',
        realpathFn: (p) => p,
      }).channel,
    ).toBe('npm')

    // Windows global npm / bun / pnpm installs work cross-platform too
    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        argv1: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\sprawl\\dist\\cli.js',
        homeDir: 'C:\\Users\\dev',
        env: { APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' },
        platform: 'win32',
        realpathFn: (p) => p,
      }).channel,
    ).toBe('npm')

    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: 'C:\\Users\\dev\\.bun\\bin\\bun.exe',
        argv1: 'C:\\Users\\dev\\.bun\\install\\global\\node_modules\\sprawl\\dist\\cli.js',
        homeDir: 'C:\\Users\\dev',
        env: {},
        platform: 'win32',
        realpathFn: (p) => p,
      }).channel,
    ).toBe('bun')

    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        argv1:
          'C:\\Users\\dev\\AppData\\Local\\pnpm\\global\\5\\.pnpm\\sprawl@0.33.0\\node_modules\\sprawl\\dist\\cli.js',
        homeDir: 'C:\\Users\\dev',
        env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
        platform: 'win32',
        realpathFn: (p) => p,
      }).channel,
    ).toBe('pnpm')
  })

  it('classifies project-local node_modules, Homebrew, Nix, and third-party shims as unknown', () => {
    const homeDir = '/Users/dev'

    // Project-local node_modules must NEVER be classified as global npm
    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: '/usr/local/bin/node',
        argv1: '/Users/dev/projects/my-app/node_modules/sprawl/dist/cli.js',
        homeDir,
        env: {},
        platform: 'darwin',
        realpathFn: (p) => p,
      }).channel,
    ).toBe('unknown')

    // Homebrew Cellar
    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: '/opt/homebrew/bin/node',
        argv1: '/opt/homebrew/Cellar/sprawl/0.33.0/libexec/lib/node_modules/sprawl/dist/cli.js',
        homeDir,
        env: {},
        platform: 'darwin',
        realpathFn: (p) => p,
      }).channel,
    ).toBe('unknown')

    // Nix store
    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: '/nix/store/node/bin/node',
        argv1: '/nix/store/abc-sprawl/lib/node_modules/sprawl/dist/cli.js',
        homeDir,
        env: {},
        platform: 'linux',
        realpathFn: (p) => p,
      }).channel,
    ).toBe('unknown')

    // Arbitrary third-party wrapper shim
    const dir = makeTempDir()
    const shimDir = path.join(dir, 'custom-shim')
    mkdirSync(shimDir, { recursive: true })
    expect(
      detectInstallChannel({
        isStandaloneBuild: false,
        execPath: '/usr/local/bin/node',
        argv1: path.join(shimDir, 'sprawl-wrapper.js'),
        homeDir,
        env: {},
        platform: 'linux',
        realpathFn: (p) => p,
      }).channel,
    ).toBe('unknown')
  })
})
