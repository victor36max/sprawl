import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

const currentDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(currentDir, '..')
const distRoot = join(repoRoot, 'dist')

const EXPECTED_BINS = {
  sprawl: 'dist/cli.js',
  'sprawl-ctl': 'dist/ctl.js',
} as const

const PackageJsonSchema = z.object({
  name: z.string().optional(),
  version: z.string().regex(/^\d+\.\d+\.\d+$/, 'package.json version must be strict X.Y.Z semver'),
  private: z.boolean().optional(),
  bin: z.record(z.string(), z.string()).optional(),
  files: z.array(z.string()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
})

function isNormalizedBinPath(binPath: string): boolean {
  if (binPath.length === 0) return false
  if (binPath.startsWith('./') || binPath.startsWith('/') || binPath.includes('\\')) return false
  if (binPath.split('/').includes('..')) return false
  return true
}

function filesWhitelistCovers(files: readonly string[], targetPath: string): boolean {
  const normalizedSet = new Set(files.map((entry) => entry.replace(/^\.\/+/, '')))
  if (normalizedSet.has(targetPath)) {
    return true
  }
  const topDir = targetPath.split('/')[0]
  return topDir !== undefined && (normalizedSet.has(topDir) || normalizedSet.has(`${topDir}/`))
}

function verifyPackageJson(): string {
  const pkgPath = join(repoRoot, 'package.json')
  const pkg = PackageJsonSchema.parse(JSON.parse(readFileSync(pkgPath, 'utf8')))

  if (pkg.name !== 'sprawl') {
    throw new Error(`Expected package.json name "sprawl", got "${pkg.name ?? ''}"`)
  }
  if (pkg.private === true) {
    throw new Error('package.json must not set "private": true for npm publishing')
  }
  for (const [dep, spec] of Object.entries(pkg.dependencies ?? {})) {
    if (spec.startsWith('workspace:')) {
      throw new Error(
        `Runtime dependency "${dep}" uses "${spec}"; workspace:* must not be published`,
      )
    }
  }

  const bin = pkg.bin ?? {}
  for (const [binName, expectedPath] of Object.entries(EXPECTED_BINS)) {
    const actual = bin[binName]
    if (actual !== expectedPath) {
      throw new Error(
        `Expected package.json bin["${binName}"] to be "${expectedPath}", got "${actual ?? ''}"`,
      )
    }
    if (!isNormalizedBinPath(actual)) {
      throw new Error(
        `package.json bin["${binName}"]="${actual}" must be a normalized relative path without leading "./" so npm pack preserves it`,
      )
    }
  }

  const files = pkg.files ?? []
  if (files.length === 0) {
    throw new Error('package.json must define a "files" whitelist for npm publishing')
  }
  for (const required of ['dist/cli.js', 'dist/ctl.js', 'README.md', 'LICENSE']) {
    if (!filesWhitelistCovers(files, required)) {
      throw new Error(`package.json "files" whitelist must include "${required}"`)
    }
  }

  return pkg.version
}

function buildNodeBundle(entryRelative: string, outRelative: string): string {
  const entryPath = join(repoRoot, entryRelative)
  const outPath = join(repoRoot, outRelative)

  execFileSync(
    'bun',
    [
      'build',
      entryPath,
      '--target=node',
      '--format=esm',
      '--define',
      'SPRAWL_STANDALONE_BUILD=false',
      `--outfile=${outPath}`,
    ],
    {
      cwd: repoRoot,
      stdio: 'inherit',
    },
  )

  const raw = readFileSync(outPath, 'utf8')
  if (/\bBun\./.test(raw)) {
    throw new Error(
      `Bundled Node output (${outRelative}) contains Bun.* API usage incompatible with Node.js`,
    )
  }

  const withShebang = raw.startsWith('#!') ? raw : `#!/usr/bin/env node\n${raw}`
  writeFileSync(outPath, withShebang, 'utf8')
  chmodSync(outPath, 0o755)
  return outPath
}

const version = verifyPackageJson()
rmSync(distRoot, { recursive: true, force: true })
mkdirSync(distRoot, { recursive: true })

const cliOut = buildNodeBundle('src/cli.ts', EXPECTED_BINS.sprawl)
const ctlOut = buildNodeBundle('src/ctl.ts', EXPECTED_BINS['sprawl-ctl'])

console.log(`Built sprawl v${version} npm bundles (${cliOut}, ${ctlOut}).`)
