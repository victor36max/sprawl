import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CTL_NAME, CTL_VERSION, formatCtlHelp, main, runCtl } from '@/cli/ctl-core'
import { ProfileHealthTracker } from '@/orchestrator/profile-health'
import { SprawlStore } from '@/store/index'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('ctl-core', () => {
  it('exposes side-effect-free ctl library helpers safe to bundle into cli.js', async () => {
    expect(formatCtlHelp()).toContain(`${CTL_NAME} ${CTL_VERSION}`)

    const version = await runCtl(['--version'])
    expect(version).toEqual({
      exitCode: 0,
      stdout: `${CTL_NAME} ${CTL_VERSION}\n`,
      stderr: '',
    })

    let stdout = ''
    let stderr = ''
    const code = await main(['--help'], {
      stdout: {
        write(chunk: string) {
          stdout += chunk
          return true
        },
      },
      stderr: {
        write(chunk: string) {
          stderr += chunk
          return true
        },
      },
    })
    expect(code).toBe(0)
    expect(stdout).toContain('post-message')
    expect(stderr).toBe('')
  })

  it('deprioritizes persisted unhealthy profiles when running out-of-process sprawl-ctl spawn-children', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sprawl-ctl-health-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'state.db')

    const store = SprawlStore.open(dbPath)
    openStores.push(store)

    const { run, channels } = store.createRun({
      id: 'ctl-health-run',
      prompt: 'Out-of-process spawn-children profile health test',
      mode: 'non-repo',
      rootPath: dir,
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 4,
      config: {
        pool: {
          profiles: [
            { name: 'pi', harness: 'pi' },
            { name: 'agy', harness: 'agy' },
          ],
        },
      },
    })

    store.createAgent({
      id: 'a1',
      runId: run.id,
      depth: 0,
      hypothesis: 'Root approach',
      angle: 'Baseline lens',
      profileName: 'agy',
      harness: 'agy',
      status: 'running',
      workspacePath: join(dir, 'a1'),
      scopedChannelId: channels.rootScoped.id,
    })

    // Persist unhealthy status for pi via ProfileHealthTracker (same SQLite WAL events table)
    const health = ProfileHealthTracker.fromStore(store, run.id)
    health.recordProviderFailure('pi', {
      fatal: true,
      reason: 'HTTP 403 Cloudflare WAF blocked',
    })

    const childrenJson = JSON.stringify([
      {
        hypothesis: 'Empirical primary-source baseline measurement',
        angle: 'Archival dataset triangulation',
      },
      {
        hypothesis: 'Contrarian pre-mortem adversarial stress analysis',
        angle: 'Tail-risk falsification scenarios',
      },
    ])

    const res = await runCtl(['spawn-children', '--children', childrenJson, '--json'], {
      env: {
        SPRAWL_DB_PATH: dbPath,
        SPRAWL_RUN_ID: run.id,
        SPRAWL_AGENT_ID: 'a1',
      },
    })

    expect(res.exitCode).toBe(0)
    const parsed: unknown = JSON.parse(res.stdout)
    expect(parsed).toMatchObject({ ok: true })
    const children = store.getAgentChildren('a1')
    expect(children).toHaveLength(2)
    // Both spawned children must avoid unhealthy `pi` and prefer healthy `agy`
    expect(children.map((c) => c.profileName)).toEqual(['agy', 'agy'])
  })
})
