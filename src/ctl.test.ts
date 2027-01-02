import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { CTL_NAME, CTL_VERSION, formatCtlHelp, main, runCtl } from '@/ctl'
import { createRunDirectory, SprawlStore } from '@/store/index'

const postJsonSchema = z.object({
  ok: z.boolean(),
  message: z.object({ id: z.number() }),
  wakeCandidateAgentIds: z.array(z.string()),
})
const readJsonSchema = z.object({
  ok: z.boolean(),
  messages: z.array(z.unknown()),
})
const spawnJsonSchema = z.object({
  ok: z.boolean(),
  children: z.array(z.object({ id: z.string(), workspacePath: z.string() })),
  remainingAgentBudget: z.number(),
})
const proposeJsonSchema = z.object({
  ok: z.boolean(),
  proposal: z.object({
    agentId: z.string(),
    artifacts: z.array(z.string()),
  }),
})

describe('sprawl-ctl CLI fallback', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  function setupDbFixture() {
    const tempBase = mkdtempSync(join(tmpdir(), 'sprawl-ctl-test-'))
    tempDirs.push(tempBase)
    const runDir = createRunDirectory('run-ctl-1', { baseDir: tempBase })
    const store = SprawlStore.openForRunDir(runDir)
    try {
      const { run, channels } = store.createRun({
        id: 'run-ctl-1',
        prompt: 'Verify sprawl-ctl commands',
        mode: 'non-repo',
        rootPath: tempBase,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 4,
      })

      const a1 = store.createAgent({
        id: 'a1',
        runId: run.id,
        depth: 0,
        hypothesis: 'Incremental AST diffing',
        angle: 'Persistent merkle syntax trees',
        profileName: 'pi-default',
        harness: 'pi',
        status: 'running',
        workspacePath: runDir.sandboxPath('a1'),
        scopedChannelId: channels.rootScoped.id,
      })

      const a2 = store.createAgent({
        id: 'a2',
        runId: run.id,
        depth: 0,
        hypothesis: 'Parallel worker pool lexer',
        angle: 'Chunked token boundary reconciliation',
        profileName: 'shell-custom',
        harness: 'shell',
        status: 'sleeping',
        workspacePath: runDir.sandboxPath('a2'),
        scopedChannelId: channels.rootScoped.id,
      })

      return { dbPath: runDir.stateDbPath, runDir, run, a1, a2 }
    } finally {
      store.close()
    }
  }

  it('prints help and version cleanly', async () => {
    expect(await runCtl([])).toEqual({
      exitCode: 0,
      stdout: `${formatCtlHelp()}\n`,
      stderr: '',
    })
    expect(await runCtl(['--help'])).toEqual({
      exitCode: 0,
      stdout: `${formatCtlHelp()}\n`,
      stderr: '',
    })
    expect(await runCtl(['post-message', '-h'])).toEqual({
      exitCode: 0,
      stdout: `${formatCtlHelp()}\n`,
      stderr: '',
    })
    expect(await runCtl(['--version'])).toEqual({
      exitCode: 0,
      stdout: `${CTL_NAME} ${CTL_VERSION}\n`,
      stderr: '',
    })
    expect(await runCtl(['-v'])).toEqual({
      exitCode: 0,
      stdout: `${CTL_NAME} ${CTL_VERSION}\n`,
      stderr: '',
    })
  })

  it('reports missing env vars, unknown commands, bad flags, and nonexistent DB cleanly', async () => {
    const unknown = await runCtl(['bogus', '--json'], { env: {} })
    expect(unknown.exitCode).toBe(1)
    expect(JSON.parse(unknown.stderr)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    })

    const missingEnv = await runCtl(['read-messages', '--json'], { env: {} })
    expect(missingEnv.exitCode).toBe(1)
    expect(JSON.parse(missingEnv.stderr)).toMatchObject({
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        details: { missingEnv: ['SPRAWL_RUN_ID', 'SPRAWL_AGENT_ID', 'SPRAWL_DB_PATH'] },
      },
    })

    const missingDb = await runCtl(['read-messages'], {
      env: {
        SPRAWL_RUN_ID: 'r1',
        SPRAWL_AGENT_ID: 'a1',
        SPRAWL_DB_PATH: '/nonexistent/path/state.db',
      },
    })
    expect(missingDb.exitCode).toBe(1)
    expect(missingDb.stderr).toContain('NOT_FOUND')

    const badFlag = await runCtl(['read-messages', '--unknown-flag', '--json'], { env: {} })
    expect(badFlag.exitCode).toBe(1)
    expect(JSON.parse(badFlag.stderr)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    })
  })

  it('executes all 5 subcommands end-to-end in --json and text modes with watermark, diversity, and ownership guarantees', async () => {
    const { dbPath, runDir, run, a1, a2 } = setupDbFixture()
    const envA1 = {
      SPRAWL_RUN_ID: run.id,
      SPRAWL_AGENT_ID: a1.id,
      SPRAWL_DB_PATH: dbPath,
    }
    const envA2 = {
      SPRAWL_RUN_ID: run.id,
      SPRAWL_AGENT_ID: a2.id,
      SPRAWL_DB_PATH: dbPath,
    }

    // 1. post-message (JSON + metadata): untargeted #findings does NOT storm-wake unrelated sibling a2
    const post1 = await runCtl(
      [
        'post-message',
        '--channel',
        'findings',
        '--body',
        'Merkle diffing cut rebuild latency by 4.1x',
        '--metadata',
        '{"speedup":4.1}',
        '--json',
      ],
      { env: envA1 },
    )
    expect(post1.exitCode).toBe(0)
    const post1Json = postJsonSchema.parse(JSON.parse(post1.stdout))
    expect(post1Json.ok).toBe(true)
    expect(post1Json.wakeCandidateAgentIds).toEqual([])

    // Explicit --to a2 on #findings wakes sleeping peer a2
    const postTargeted = await runCtl(
      [
        'post-message',
        '--channel',
        'findings',
        '--to',
        a2.id,
        '--body',
        'Please verify Merkle diffing benchmark',
        '--json',
      ],
      { env: envA1 },
    )
    expect(postTargeted.exitCode).toBe(0)
    const postTargetedJson = postJsonSchema.parse(JSON.parse(postTargeted.stdout))
    expect(postTargetedJson.ok).toBe(true)
    expect(postTargetedJson.wakeCandidateAgentIds).toEqual([a2.id])

    // 2. read-messages for a2 (text mode, then unread watermark yields empty, then --all returns history)
    const readA2Text = await runCtl(['read-messages', '--unread-only'], { env: envA2 })
    expect(readA2Text.exitCode).toBe(0)
    expect(readA2Text.stdout).toContain('Merkle diffing cut rebuild latency by 4.1x')
    expect(readA2Text.stdout).toContain('Please verify Merkle diffing benchmark')

    const readA2Again = await runCtl(['read-messages'], { env: envA2 })
    expect(readA2Again.exitCode).toBe(0)
    expect(readA2Again.stdout).toBe('No messages.\n')

    const readA2All = await runCtl(
      ['read-messages', '--channel=findings', '--all', '--limit=5', '--json'],
      { env: envA2 },
    )
    expect(readA2All.exitCode).toBe(0)
    expect(readJsonSchema.parse(JSON.parse(readA2All.stdout)).messages).toHaveLength(2)

    // 3. spawn-children rejects duplicates and accepts genuinely diverse children
    const badSpawn = await runCtl(
      [
        'spawn-children',
        '--children',
        JSON.stringify([
          { hypothesis: 'Use hash-consed syntax nodes', angle: 'Interning table' },
          { hypothesis: 'Using hash-consed syntax node', angle: 'Interning tables' },
        ]),
        '--json',
      ],
      { env: envA1 },
    )
    expect(badSpawn.exitCode).toBe(1)
    expect(JSON.parse(badSpawn.stderr)).toMatchObject({
      ok: false,
      error: { code: 'DIVERSITY_VIOLATION' },
    })

    const goodSpawn = await runCtl(
      [
        'spawn-children',
        '--children',
        JSON.stringify([
          {
            hypothesis: 'Use incremental fingerprint cache per module import graph',
            angle: 'Content-addressed build edges',
          },
          {
            hypothesis: 'Offload tokenization onto shared-memory worker ring',
            angle: 'Lock-free atomic chunk queue',
          },
        ]),
        '--json',
      ],
      { env: envA1 },
    )
    expect(goodSpawn.exitCode).toBe(0)
    const spawnedJson = spawnJsonSchema.parse(JSON.parse(goodSpawn.stdout))
    expect(spawnedJson.ok).toBe(true)
    expect(spawnedJson.children).toHaveLength(2)
    expect(spawnedJson.remainingAgentBudget).toBe(2)
    for (const child of spawnedJson.children) {
      expect(child.workspacePath).toBe(runDir.sandboxPath(child.id))
    }

    const childId = spawnedJson.children[0]!.id

    // 4. prune-branch rejects a2 pruning a1's child, allows a1 pruning its own child
    const badPrune = await runCtl(
      ['prune-branch', '--child', childId, '--reason', 'Unauthorized', '--json'],
      { env: envA2 },
    )
    expect(badPrune.exitCode).toBe(1)
    expect(JSON.parse(badPrune.stderr)).toMatchObject({
      ok: false,
      error: { code: 'OWNERSHIP_VIOLATION' },
    })

    const goodPrune = await runCtl(
      ['prune-branch', '--child', childId, '--reason', 'Cache invalidation overhead too high'],
      { env: envA1 },
    )
    expect(goodPrune.exitCode).toBe(0)
    expect(goodPrune.stdout).toContain(`Pruned ${childId}`)
    expect(goodPrune.stdout).toContain('#dead-ends')

    // Repeat prune-branch is idempotent and does not log a second #dead-ends entry
    const repeatPrune = await runCtl(
      ['prune-branch', '--child', childId, '--reason', 'Retry prune'],
      { env: envA1 },
    )
    expect(repeatPrune.exitCode).toBe(0)
    expect(repeatPrune.stdout).toContain(`Branch ${childId} was already pruned`)

    // 5. propose-solution with multi-value --artifacts
    const propose = await runCtl(
      [
        'propose-solution',
        '--summary',
        'Combined merkle AST diffing with worker ring lexer',
        '--artifacts',
        'out/report.md',
        'out/bench.json',
        '--json',
      ],
      { env: envA2 },
    )
    expect(propose.exitCode).toBe(0)
    const proposeJson = proposeJsonSchema.parse(JSON.parse(propose.stdout))
    expect(proposeJson.ok).toBe(true)
    expect(proposeJson.proposal.agentId).toBe(a2.id)
    expect(proposeJson.proposal.artifacts).toEqual(['out/report.md', 'out/bench.json'])
  })

  it('writes stdout/stderr streams cleanly in main()', async () => {
    let stdout = ''
    let stderr = ''
    const io = {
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
    }

    expect(await main(['--version'], io)).toBe(0)
    expect(stdout).toBe(`${CTL_NAME} ${CTL_VERSION}\n`)
    expect(stderr).toBe('')

    stdout = ''
    stderr = ''
    expect(await main(['read-messages', '--limit', '0'], io, { env: {} })).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toContain('INVALID_INPUT')
  })

  it('awaits autoUpdate with enabled: false before dispatch in ctl main() and aborts on CLI_OTA_BUSY', async () => {
    let stdout = ''
    let stderr = ''
    const io = {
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
    }

    const calls: Array<{
      readonly enabled?: boolean
      readonly channel: string
      readonly allowPackageManager?: boolean
      readonly cacheDir?: string
    }> = []

    const okCode = await main(['--version'], io, {
      env: {},
      homeDir: '/tmp/sprawl-ctl-ota-home',
      channelInfo: { channel: 'npm' },
      autoUpdateFn: async (opts) => {
        calls.push({
          ...(opts.enabled !== undefined ? { enabled: opts.enabled } : {}),
          channel: opts.channel,
          ...(opts.allowPackageManager !== undefined
            ? { allowPackageManager: opts.allowPackageManager }
            : {}),
          ...(opts.cacheDir !== undefined ? { cacheDir: opts.cacheDir } : {}),
        })
        return { status: 'skipped', reason: 'disabled' }
      },
    })
    expect(okCode).toBe(0)
    expect(stdout).toBe(`${CTL_NAME} ${CTL_VERSION}\n`)
    expect(stderr).toBe('')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.enabled).toBe(false)
    expect(calls[0]?.allowPackageManager).toBe(true)
    expect(calls[0]?.cacheDir).toContain('ota-cache')

    stdout = ''
    stderr = ''
    const busyCode = await main(['--version'], io, {
      env: {},
      homeDir: '/tmp/sprawl-ctl-ota-home',
      channelInfo: { channel: 'npm' },
      autoUpdateFn: async () => {
        const err = new Error('Installation is being updated') as Error & { code?: string }
        err.code = 'CLI_OTA_BUSY'
        throw err
      },
    })
    expect(busyCode).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toBe('An update is being installed. Please retry this command.\n')
  })

  it('validates malformed flags, missing required arguments, and text output formats across all subcommands', async () => {
    const { dbPath, run, a1, a2 } = setupDbFixture()
    const envA1 = {
      SPRAWL_RUN_ID: run.id,
      SPRAWL_AGENT_ID: a1.id,
      SPRAWL_DB_PATH: dbPath,
    }
    const envA2 = {
      SPRAWL_RUN_ID: run.id,
      SPRAWL_AGENT_ID: a2.id,
      SPRAWL_DB_PATH: dbPath,
    }

    // Flag parsing edge cases
    expect((await runCtl(['read-messages', '--unread-only=maybe'], { env: envA1 })).exitCode).toBe(
      1,
    )
    expect((await runCtl(['post-message', '--channel'], { env: envA1 })).exitCode).toBe(1)
    expect((await runCtl(['propose-solution', '--artifacts'], { env: envA1 })).exitCode).toBe(1)
    expect((await runCtl(['read-messages', 'extra-pos'], { env: envA1 })).exitCode).toBe(1)

    // Missing required flags & invalid JSON payloads
    expect((await runCtl(['post-message', '--body', 'hi'], { env: envA1 })).exitCode).toBe(1)
    expect(
      (await runCtl(['post-message', '--channel', 'bogus', '--body', 'hi'], { env: envA1 }))
        .exitCode,
    ).toBe(1)
    expect((await runCtl(['post-message', '--channel', 'findings'], { env: envA1 })).exitCode).toBe(
      1,
    )
    expect(
      (
        await runCtl(
          ['post-message', '--channel', 'findings', '--body', 'hi', '--metadata', '{bad'],
          { env: envA1 },
        )
      ).exitCode,
    ).toBe(1)
    expect(
      (
        await runCtl(
          ['post-message', '--channel', 'findings', '--body', 'hi', '--metadata', '[]'],
          { env: envA1 },
        )
      ).exitCode,
    ).toBe(1)

    expect((await runCtl(['spawn-children'], { env: envA1 })).exitCode).toBe(1)
    expect((await runCtl(['spawn-children', '--children', '{}'], { env: envA1 })).exitCode).toBe(1)
    expect((await runCtl(['spawn-children', '--children', '[123]'], { env: envA1 })).exitCode).toBe(
      1,
    )

    expect((await runCtl(['prune-branch', '--reason', 'x'], { env: envA1 })).exitCode).toBe(1)
    expect((await runCtl(['prune-branch', '--child', 'c1'], { env: envA1 })).exitCode).toBe(1)
    expect((await runCtl(['propose-solution'], { env: envA1 })).exitCode).toBe(1)

    // Text-mode output across post-message, read-messages --unread-only=false, spawn-children, propose-solution
    const textPost = await runCtl(['post-message', '--channel=findings', '--body=Text mode note'], {
      env: envA1,
    })
    expect(textPost.exitCode).toBe(0)
    expect(textPost.stdout).toContain('Posted message #')

    const unreadFalse = await runCtl(['read-messages', '--unread-only=false'], { env: envA2 })
    expect(unreadFalse.exitCode).toBe(0)
    expect(unreadFalse.stdout).toContain('Text mode note')

    const textSpawn = await runCtl(
      [
        'spawn-children',
        '--children',
        JSON.stringify([
          {
            hypothesis: 'Use radix tree lookup for symbol table resolution',
            angle: 'Compressed prefix trie nodes',
          },
          {
            hypothesis: 'Partition symbol index by crate dependency layer',
            angle: 'Layered immutable hash shards',
          },
        ]),
      ],
      { env: envA1 },
    )
    expect(textSpawn.exitCode).toBe(0)
    expect(textSpawn.stdout).toContain('Spawned 2 children')

    const textPropose = await runCtl(
      [
        'propose-solution',
        '--summary=Radix trie symbol table',
        '--artifacts=summary.md',
        '--run-id',
        run.id,
        '--agent-id',
        a2.id,
        '--db-path',
        dbPath,
      ],
      { env: {} },
    )
    expect(textPropose.exitCode).toBe(0)
    expect(textPropose.stdout).toContain('Recorded proposal')
  })
})
