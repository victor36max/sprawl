// Verify compiled single-binary `dist/sprawl` and `dist/sprawl-ctl` execution end-to-end,
// including standalone `sprawl` without sibling `sprawl-ctl` invoking `<runDir>/bin/sprawl-ctl`.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const sprawlBin = resolve('dist/sprawl')
const sprawlCtlBin = resolve('dist/sprawl-ctl')

function run(exe, args, options = {}) {
  const result = spawnSync(exe, args, {
    encoding: 'utf8',
    timeout: 30_000,
    ...options,
  })
  assert.equal(
    result.status,
    0,
    `Command failed (${exe} ${args.join(' ')}):\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
  )
  return result
}

// 1. Direct compiled binary checks (--version, --help, subcommand --help, ctl --version)
assert.match(run(sprawlBin, ['--version']).stdout.trim(), /^sprawl \d+\.\d+\.\d+/)
const helpOut = run(sprawlBin, ['--help']).stdout
assert.match(helpOut, /sprawl "<prompt>"/)
assert.match(helpOut, /sprawl doctor/)
assert.match(helpOut, /sprawl update/)
assert.match(helpOut, /sprawl run/)
assert.ok(!helpOut.includes('sprawl ctl'), 'Expected sprawl ctl to be hidden from top-level --help')
assert.ok(
  !helpOut.includes('sprawl status'),
  'Expected sprawl status to be hidden from top-level --help',
)
assert.ok(
  !helpOut.includes('sprawl inspect'),
  'Expected sprawl inspect to be hidden from top-level --help',
)
assert.ok(
  !helpOut.includes('sprawl resume'),
  'Expected sprawl resume to be hidden from top-level --help',
)
assert.ok(!helpOut.includes('follow-up'), 'Expected follow-up to be absent from --help')
assert.ok(!helpOut.includes('--add-agents'), 'Expected --add-agents to be absent from --help')
assert.ok(
  !helpOut.includes('--max-branch'),
  'Expected --max-branch to be hidden from top-level --help',
)
assert.ok(!helpOut.includes('--verify'), 'Expected --verify to be absent from --help')
assert.ok(!helpOut.includes('--no-lead'), 'Expected --no-lead to be absent from --help')
assert.ok(
  !helpOut.includes('--critic-profile'),
  'Expected --critic-profile to be absent from --help',
)
assert.match(run(sprawlBin, ['run', '--help']).stdout, /--max-branch/)
assert.match(run(sprawlBin, ['resume', '--help']).stdout, /--follow-up/)
assert.ok(
  !run(sprawlBin, ['resume', '--help']).stdout.includes('--add-agents'),
  'Expected --add-agents to be absent from resume --help',
)
assert.match(run(sprawlBin, ['status', '--help']).stdout, /sprawl status/)
assert.match(run(sprawlBin, ['inspect', '--help']).stdout, /sprawl inspect/)
assert.match(run(sprawlBin, ['ctl', '--help']).stdout, /post-message/)
assert.match(run(sprawlBin, ['ctl', '--version']).stdout.trim(), /^sprawl-ctl \d+\.\d+\.\d+/)
assert.match(run(sprawlCtlBin, ['--version']).stdout.trim(), /^sprawl-ctl \d+\.\d+\.\d+/)
assert.match(run(sprawlCtlBin, ['--help']).stdout, /post-message/)

// 2. Standalone single-binary verification (copy ONLY dist/sprawl into an isolated dir)
const tempRoot = mkdtempSync(join(tmpdir(), 'sprawl-smoke-'))
try {
  const standaloneDir = join(tempRoot, 'bin')
  const homeDir = join(tempRoot, 'home')
  const workDir = join(tempRoot, 'work')
  const outputDir = join(tempRoot, 'out')
  mkdirSync(standaloneDir, { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })

  const standaloneSprawl = join(standaloneDir, 'sprawl')
  copyFileSync(sprawlBin, standaloneSprawl)
  chmodSync(standaloneSprawl, 0o755)

  const env = { ...process.env, HOME: homeDir }

  // 2a. status --json on fresh empty workspace returns exit 0 + {"runs": []}
  const emptyStatus = run(standaloneSprawl, ['status', '--json'], { cwd: workDir, env })
  assert.deepEqual(JSON.parse(emptyStatus.stdout), { runs: [] })

  // 2b. Standalone binary runs a headless swarm whose spawned agent invokes `sprawl-ctl` on PATH
  const agentScript = join(tempRoot, 'smoke-agent.mjs')
  writeFileSync(
    agentScript,
    `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const workspace = process.env.SPRAWL_WORKSPACE_PATH || process.cwd()
writeFileSync(join(workspace, 'result.txt'), 'compiled-binary-ok\\n', 'utf8')
execFileSync(
  'sprawl-ctl',
  ['post-message', '--channel', 'findings', '--body', 'Standalone compiled binary verified'],
  { env: process.env },
)
execFileSync(
  'sprawl-ctl',
  ['propose-solution', '--summary', 'Smoke binary solution', '--artifacts', 'result.txt'],
  { env: process.env },
)
`,
    'utf8',
  )
  chmodSync(agentScript, 0o755)

  mkdirSync(join(workDir, '.sprawl'), { recursive: true })
  writeFileSync(
    join(workDir, '.sprawl', 'config.json'),
    JSON.stringify({
      defaultPool: ['smoke-shell'],
      profiles: {
        'smoke-shell': { harness: 'shell', command: agentScript },
      },
    }),
    'utf8',
  )

  const runRes = run(
    standaloneSprawl,
    [
      'Compiled single-binary smoke test',
      '-n',
      '1',
      '--max-depth',
      '1',
      '--headless',
      '--output',
      outputDir,
    ],
    { cwd: workDir, env },
  )

  const events = runRes.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const completed = events.find((e) => e.event === 'run_completed')
  assert.ok(completed, `Expected run_completed event in:\n${runRes.stdout}`)
  assert.equal(completed.outcome, 'accepted')
  assert.ok(existsSync(join(outputDir, 'result.txt')))
  assert.ok(existsSync(join(outputDir, 'SPRAWL_REPORT.md')))

  // 2c. Verify status --json & inspect --json against the completed run
  const populatedStatus = run(standaloneSprawl, ['status', '--json'], { cwd: workDir, env })
  const statusData = JSON.parse(populatedStatus.stdout)
  assert.equal(statusData.runs.length, 1)
  assert.equal(statusData.runs[0].status, 'completed')

  const inspectOut = run(
    standaloneSprawl,
    ['inspect', completed.runId, '--channel', 'findings', '--json'],
    { cwd: workDir, env },
  )
  const inspectData = JSON.parse(inspectOut.stdout)
  assert.equal(inspectData.messages.length, 1)
  assert.match(inspectData.messages[0].body, /Standalone compiled binary verified/)

  console.log(
    `Compiled binary smoke passed: sprawl (${completed.runId}), sprawl-ctl, status --json, inspect --json, and standalone shim verified.`,
  )
} finally {
  rmSync(tempRoot, { recursive: true, force: true })
}
