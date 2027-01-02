import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

const currentDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(currentDir, '..')

const SUPPORTED_TARGETS = new Set<string>([
  'bun-darwin-arm64',
  'bun-darwin-x64',
  'bun-linux-x64',
  'bun-linux-arm64',
  'bun-windows-x64',
])

const PackageJsonSchema = z.object({
  name: z.string(),
  version: z.string().regex(/^\d+\.\d+\.\d+$/, 'package.json version must be strict X.Y.Z semver'),
})

interface BuildArgs {
  readonly entry: string
  readonly outfile: string
  readonly target?: string
}

function parseBuildArgs(argv: readonly string[]): BuildArgs {
  let entry = join(repoRoot, 'src', 'cli.ts')
  let outfile = join(repoRoot, 'dist', 'sprawl')
  let target: string | undefined

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) {
      break
    }
    if (arg === '--outfile' && i + 1 < argv.length) {
      outfile = resolve(process.cwd(), argv[i + 1] ?? '')
      i += 1
      continue
    }
    if (arg.startsWith('--outfile=')) {
      outfile = resolve(process.cwd(), arg.slice('--outfile='.length))
      continue
    }
    if (arg === '--target' && i + 1 < argv.length) {
      target = argv[i + 1]
      i += 1
      continue
    }
    if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length)
      continue
    }
    if (arg === '--entry' && i + 1 < argv.length) {
      entry = resolve(process.cwd(), argv[i + 1] ?? '')
      i += 1
      continue
    }
    if (arg.startsWith('--entry=')) {
      entry = resolve(process.cwd(), arg.slice('--entry='.length))
      continue
    }
    throw new Error(`Unknown argument: ${arg}`)
  }

  if (target !== undefined && !SUPPORTED_TARGETS.has(target)) {
    throw new Error(
      `Unsupported target "${target}". Expected one of: ${[...SUPPORTED_TARGETS].join(', ')}`,
    )
  }

  return target !== undefined ? { entry, outfile, target } : { entry, outfile }
}

const { entry, outfile, target } = parseBuildArgs(process.argv.slice(2))

if (!existsSync(entry)) {
  throw new Error(`Build entry point does not exist: ${entry}`)
}

const pkg = PackageJsonSchema.parse(
  JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')),
)

mkdirSync(dirname(outfile), { recursive: true })

const buildPublicKey = process.env['SPRAWL_OTA_PUBLIC_KEY']?.trim()

const buildArgs = [
  'build',
  entry,
  '--compile',
  '--define',
  'SPRAWL_STANDALONE_BUILD=true',
  ...(buildPublicKey !== undefined && buildPublicKey.length > 0
    ? ['--define', `SPRAWL_OTA_PUBLIC_KEY_DEFINE=${JSON.stringify(`${buildPublicKey}\n`)}`]
    : []),
  ...(target !== undefined ? [`--target=${target}`] : []),
  '--outfile',
  outfile,
]

execFileSync('bun', buildArgs, {
  cwd: repoRoot,
  stdio: 'inherit',
})

console.log(
  `Built standalone ${pkg.name} v${pkg.version} binary (${outfile}${target !== undefined ? `, target=${target}` : ''}).`,
)
