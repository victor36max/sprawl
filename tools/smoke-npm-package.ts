import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

const currentDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(currentDir, '..')

const NpmPackResultSchema = z.array(
  z.object({
    filename: z.string(),
    files: z.array(
      z.object({
        path: z.string(),
        size: z.number(),
      }),
    ),
  }),
)

const PackageJsonSchema = z.object({
  name: z.string(),
  version: z.string(),
  bin: z.record(z.string(), z.string()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
})

const REQUIRED_TARBALL_FILES = [
  'package.json',
  'README.md',
  'LICENSE',
  'dist/cli.js',
  'dist/ctl.js',
] as const

const FORBIDDEN_TARBALL_PATTERNS = [
  /(?:^|\/)\.env(?:\.|$)/i,
  /(?:^|\/)credentials\.json$/i,
  /(?:^|\/)\.npmrc$/i,
  /\.pem$/i,
  /\.key$/i,
  /^dist\/sprawl$/,
  /^dist\/sprawl-ctl$/,
  /^dist\/.*\.exe$/i,
] as const

function runChecked(
  bin: string,
  args: readonly string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv },
): string {
  return execFileSync(bin, [...args], {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function smokeRunInstalledBins(
  label: string,
  runnerBin: string,
  installDir: string,
  scratchHome: string,
  expectedVersion: string,
): void {
  const installedPkgPath = join(installDir, 'node_modules', 'sprawl', 'package.json')
  assert.ok(existsSync(installedPkgPath), `[${label}] Missing installed package.json`)
  const installedPkg = PackageJsonSchema.parse(JSON.parse(readFileSync(installedPkgPath, 'utf8')))
  assert.equal(
    installedPkg.bin?.['sprawl'],
    'dist/cli.js',
    `[${label}] npm pack/install did not preserve bin.sprawl`,
  )
  assert.equal(
    installedPkg.bin?.['sprawl-ctl'],
    'dist/ctl.js',
    `[${label}] npm pack/install did not preserve bin["sprawl-ctl"]`,
  )

  const sprawlBin = join(installDir, 'node_modules', '.bin', 'sprawl')
  const ctlBin = join(installDir, 'node_modules', '.bin', 'sprawl-ctl')
  assert.ok(existsSync(sprawlBin), `[${label}] Missing ${sprawlBin}`)
  assert.ok(existsSync(ctlBin), `[${label}] Missing ${ctlBin}`)

  const workDir = join(scratchHome, 'workspace')
  mkdirSync(workDir, { recursive: true })

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: scratchHome,
    XDG_CONFIG_HOME: join(scratchHome, '.config'),
    XDG_DATA_HOME: join(scratchHome, '.local', 'share'),
    PATH: `${dirname(runnerBin)}:${process.env['PATH'] ?? ''}`,
  }

  const versionOut = runChecked(runnerBin, [sprawlBin, '--version'], { cwd: workDir, env }).trim()
  assert.equal(
    versionOut,
    `sprawl ${expectedVersion}`,
    `[${label}] Unexpected --version output: "${versionOut}"`,
  )

  // Verify direct shebang execution (#!/usr/bin/env node) on POSIX
  if (label === 'node' && process.platform !== 'win32') {
    const shebangVersion = runChecked(sprawlBin, ['--version'], { cwd: workDir, env }).trim()
    assert.equal(
      shebangVersion,
      versionOut,
      `[${label}] Direct shebang execution returned "${shebangVersion}", expected "${versionOut}"`,
    )

    const shebangCtlVersion = runChecked(ctlBin, ['--version'], { cwd: workDir, env }).trim()
    assert.equal(
      shebangCtlVersion,
      `sprawl-ctl ${expectedVersion}`,
      `[${label}] Direct shebang sprawl-ctl returned "${shebangCtlVersion}"`,
    )
  }

  const helpOut = runChecked(runnerBin, [sprawlBin, '--help'], { cwd: workDir, env })
  assert.match(helpOut, /Usage:/)
  assert.match(helpOut, /sprawl "<prompt>"/)
  assert.match(helpOut, /sprawl doctor/)
  assert.match(helpOut, /sprawl update/)
  assert.match(helpOut, /sprawl run/)
  assert.ok(!helpOut.includes('sprawl ctl'), `[${label}] Unexpected sprawl ctl in top-level --help`)
  assert.ok(!helpOut.includes('follow-up'), `[${label}] Unexpected follow-up in top-level --help`)
  assert.match(
    runChecked(runnerBin, [sprawlBin, 'run', '--help'], { cwd: workDir, env }),
    /--max-branch/,
  )
  assert.match(
    runChecked(runnerBin, [sprawlBin, 'ctl', '--help'], { cwd: workDir, env }),
    /post-message/,
  )

  const statusOut = runChecked(runnerBin, [sprawlBin, 'status', '--json'], { cwd: workDir, env })
  assert.deepEqual(JSON.parse(statusOut), { runs: [] })

  const ctlVersionOut = runChecked(runnerBin, [ctlBin, '--version'], { cwd: workDir, env }).trim()
  assert.equal(ctlVersionOut, `sprawl-ctl ${expectedVersion}`)
  const ctlHelpOut = runChecked(runnerBin, [ctlBin, '--help'], { cwd: workDir, env })
  assert.match(ctlHelpOut, /post-message/)

  console.log(`[smoke:npm] ${label} passed (version=${versionOut})`)
}

const workDir = mkdtempSync(join(tmpdir(), 'sprawl-npm-smoke-'))
try {
  // 1. Build the Node ESM npm package bundles
  execFileSync('bun', ['run', 'build:npm'], { cwd: repoRoot, stdio: 'inherit' })

  // 2. Pack tarball into workDir
  const packOut = runChecked('npm', ['pack', '--pack-destination', workDir, '--json'], {
    cwd: repoRoot,
  })
  const parsed = NpmPackResultSchema.parse(JSON.parse(packOut))
  const packInfo = parsed[0]
  if (!packInfo) {
    throw new Error('npm pack --json returned empty array')
  }
  const tgzPath = join(workDir, packInfo.filename)
  if (!existsSync(tgzPath)) {
    throw new Error(`Packed tarball not found at ${tgzPath}`)
  }

  const packedPaths = new Set(packInfo.files.map((entry) => entry.path))
  for (const required of REQUIRED_TARBALL_FILES) {
    if (!packedPaths.has(required)) {
      throw new Error(`Tarball ${packInfo.filename} is missing required file: ${required}`)
    }
  }
  for (const file of packedPaths) {
    if (FORBIDDEN_TARBALL_PATTERNS.some((pattern) => pattern.test(file))) {
      throw new Error(`Tarball contains forbidden file: ${file}`)
    }
  }

  const pkg = PackageJsonSchema.parse(
    JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')),
  )
  for (const [dep, spec] of Object.entries(pkg.dependencies ?? {})) {
    if (spec.startsWith('workspace:')) {
      throw new Error(`Published package.json still has workspace dependency: ${dep}@${spec}`)
    }
  }
  console.log(
    `[smoke:npm] Tarball ${packInfo.filename} verified (${String(packInfo.files.length)} files)`,
  )

  const realNodeBin = runChecked('node', ['-p', 'process.execPath'], { cwd: repoRoot }).trim()
  const realBunBin = process.execPath

  // 3. Clean Node install + smoke test
  const nodeInstallDir = join(workDir, 'node-install')
  const nodeHome = join(workDir, 'node-home')
  mkdirSync(nodeInstallDir, { recursive: true })
  mkdirSync(nodeHome, { recursive: true })
  runChecked('npm', ['init', '-y'], { cwd: nodeInstallDir })
  runChecked('npm', ['install', '--no-audit', '--no-fund', tgzPath], { cwd: nodeInstallDir })
  smokeRunInstalledBins('node', realNodeBin, nodeInstallDir, nodeHome, pkg.version)

  // 4. Clean Bun install + smoke test
  const bunInstallDir = join(workDir, 'bun-install')
  const bunHome = join(workDir, 'bun-home')
  mkdirSync(bunInstallDir, { recursive: true })
  mkdirSync(bunHome, { recursive: true })
  runChecked('bun', ['init', '-y'], { cwd: bunInstallDir })
  runChecked('bun', ['add', tgzPath], { cwd: bunInstallDir })
  smokeRunInstalledBins('bun', realBunBin, bunInstallDir, bunHome, pkg.version)
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
