import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { handleInspectCommand, handleStatusCommand } from '@/cli/status-inspect'
import { createRunDirectory, SprawlStore } from '@/store/index'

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

function seedSampleRun(projectDir: string, homeDir: string, runId = 'run-sample-1'): void {
  mkdirSync(join(projectDir, '.sprawl'), { recursive: true })
  const runDir = createRunDirectory(runId, { cwd: projectDir, homeDir })
  const store = SprawlStore.openForRunDir(runDir)
  try {
    const created = store.createRun({
      id: runId,
      prompt: 'Optimize JSON parser throughput',
      mode: 'repo',
      rootPath: projectDir,
      baseCommit: 'abc1234567890',
      branchFactor: 2,
      maxDepth: 2,
      maxAgents: 8,
      maxConcurrent: 4,
      verifyCmd: 'node bench.js',
      verifyMode: 'numeric',
      verifyDirection: 'max',
      targetScore: 100,
    })

    const a1 = store.createAgent({
      id: 'a1',
      runId,
      depth: 0,
      hypothesis: 'SIMD whitespace skipping',
      angle: 'lexer',
      profileName: 'agy-high',
      harness: 'agy',
      model: 'gemini',
      status: 'completed',
      workspacePath: runDir.worktreePath('a1'),
      scopedChannelId: created.channels.rootScoped.id,
    })
    store.recordAgentUsage(a1.id, { turns: 3, tokensIn: 1200, tokensOut: 400, costUsd: 0.02 })

    store.postChannelMessage({
      runId,
      channelId: created.channels.findings.id,
      senderAgentId: 'a1',
      senderLabel: 'a1',
      body: '64-bit SWAR scanner doubled token speed',
    })
    store.postChannelMessage({
      runId,
      channelId: created.channels.deadEnds.id,
      senderAgentId: 'a1',
      senderLabel: 'a1',
      body: 'Regex chunking added allocation overhead',
    })

    const prop = store.createProposal({
      id: 'prop-1',
      runId,
      agentId: 'a1',
      summary: 'SWAR scanner achieves 105 MB/s',
    })
    store.recordProposalVerifierResult(prop.id, { exitCode: 0, score: 105, output: '105' })
    store.setRunWinnerProposal(runId, prop.id)
    store.updateRunStatus(runId, 'completed')

    writeFileSync(
      runDir.agentLogPath('a1'),
      `${JSON.stringify({ timestamp: '2026-12-30T10:00:00.000Z', type: 'text', text: 'bench=105' })}\n`,
      'utf8',
    )
    writeFileSync(runDir.resultFilePath('SPRAWL_REPORT.md'), '# SPRAWL Report\n', 'utf8')
  } finally {
    store.close()
  }
}

describe('status and inspect commands', () => {
  it('returns exit code 0 and empty runs JSON when no runs exist', () => {
    const tempRoot = makeTempDir('sprawl-status-empty-')
    const projectDir = join(tempRoot, 'project')
    const homeDir = join(tempRoot, 'home')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    const jsonRes = handleStatusCommand(
      { kind: 'status', json: true },
      { cwd: projectDir, homeDir },
    )
    expect(jsonRes.exitCode).toBe(0)
    expect(JSON.parse(jsonRes.stdout)).toEqual({ runs: [] })

    const textRes = handleStatusCommand(
      { kind: 'status', json: false },
      { cwd: projectDir, homeDir },
    )
    expect(textRes.exitCode).toBe(0)
    expect(textRes.stdout).toContain('No sprawl runs found.')
  })

  it('lists runs and shows detailed status for a specific run in text and JSON', () => {
    const tempRoot = makeTempDir('sprawl-status-data-')
    const projectDir = join(tempRoot, 'project')
    const homeDir = join(tempRoot, 'home')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    seedSampleRun(projectDir, homeDir, 'run-alpha')

    const listJson = handleStatusCommand(
      { kind: 'status', json: true },
      { cwd: projectDir, homeDir },
    )
    expect(listJson.exitCode).toBe(0)
    const parsedList = z
      .object({
        runs: z.array(
          z.object({ id: z.string(), status: z.string(), winnerProposalId: z.string().nullable() }),
        ),
      })
      .parse(JSON.parse(listJson.stdout))
    expect(parsedList.runs).toHaveLength(1)
    expect(parsedList.runs[0]?.id).toBe('run-alpha')
    expect(parsedList.runs[0]?.winnerProposalId).toBe('prop-1')

    const listText = handleStatusCommand(
      { kind: 'status', json: false },
      { cwd: projectDir, homeDir },
    )
    expect(listText.exitCode).toBe(0)
    expect(listText.stdout).toContain('run-alpha')
    expect(listText.stdout).toContain('completed')

    const singleJson = handleStatusCommand(
      { kind: 'status', runId: 'run-alpha', json: true },
      { cwd: projectDir, homeDir },
    )
    expect(singleJson.exitCode).toBe(0)
    const single = z
      .object({
        run: z.object({ id: z.string(), reportPath: z.string().nullable() }),
        winnerProposal: z.object({ id: z.string(), summary: z.string() }),
      })
      .parse(JSON.parse(singleJson.stdout))
    expect(single.run.id).toBe('run-alpha')
    expect(single.run.reportPath).toContain('SPRAWL_REPORT.md')
    expect(single.winnerProposal.id).toBe('prop-1')

    const singleText = handleStatusCommand(
      { kind: 'status', runId: 'run-alpha', json: false },
      { cwd: projectDir, homeDir },
    )
    expect(singleText.exitCode).toBe(0)
    expect(singleText.stdout).toContain('Winner:')
    expect(singleText.stdout).toContain('Report:')

    const missing = handleStatusCommand(
      { kind: 'status', runId: 'run-missing', json: false },
      { cwd: projectDir, homeDir },
    )
    expect(missing.exitCode).toBe(1)
    expect(missing.stderr).toContain('not found')
  })

  it('inspects full run, specific agent, and specific channel in text and JSON', () => {
    const tempRoot = makeTempDir('sprawl-inspect-')
    const projectDir = join(tempRoot, 'project')
    const homeDir = join(tempRoot, 'home')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    seedSampleRun(projectDir, homeDir, 'run-beta')

    const fullText = handleInspectCommand(
      { kind: 'inspect', runId: 'run-beta', json: false },
      { cwd: projectDir, homeDir },
    )
    expect(fullText.exitCode).toBe(0)
    expect(fullText.stdout).toContain('Agent Tree:')
    expect(fullText.stdout).toContain('a1 [completed]')
    expect(fullText.stdout).toContain('SWAR scanner')
    expect(fullText.stdout).toContain('Regex chunking')

    const fullJson = handleInspectCommand(
      { kind: 'inspect', runId: 'run-beta', json: true },
      { cwd: projectDir, homeDir },
    )
    expect(fullJson.exitCode).toBe(0)
    const parsedFull = z
      .object({
        agents: z.array(z.object({ id: z.string() })),
        proposals: z.array(z.object({ id: z.string() })),
      })
      .parse(JSON.parse(fullJson.stdout))
    expect(parsedFull.agents.map((a) => a.id)).toEqual(['a1'])
    expect(parsedFull.proposals.map((p) => p.id)).toEqual(['prop-1'])

    const channelJson = handleInspectCommand(
      { kind: 'inspect', runId: 'run-beta', channel: 'findings', json: true },
      { cwd: projectDir, homeDir },
    )
    expect(channelJson.exitCode).toBe(0)
    const parsedChan = z
      .object({
        channel: z.object({ name: z.string() }),
        messages: z.array(z.object({ body: z.string() })),
      })
      .parse(JSON.parse(channelJson.stdout))
    expect(parsedChan.channel.name).toBe('#findings')
    expect(parsedChan.messages[0]?.body).toContain('SWAR scanner')

    const agentJson = handleInspectCommand(
      { kind: 'inspect', runId: 'run-beta', agentId: 'a1', channel: 'dead-ends', json: true },
      { cwd: projectDir, homeDir },
    )
    expect(agentJson.exitCode).toBe(0)
    const parsedAgent = z
      .object({
        agent: z.object({ id: z.string() }),
        logTail: z.array(z.object({ text: z.string().optional() })),
        channels: z.array(
          z.object({
            channel: z.object({ name: z.string() }),
            messages: z.array(z.object({ body: z.string() })),
          }),
        ),
      })
      .parse(JSON.parse(agentJson.stdout))
    expect(parsedAgent.agent.id).toBe('a1')
    expect(parsedAgent.logTail[0]?.text).toBe('bench=105')
    expect(parsedAgent.channels[0]?.channel.name).toBe('#dead-ends')

    const agentText = handleInspectCommand(
      { kind: 'inspect', runId: 'run-beta', agentId: 'a1', json: false },
      { cwd: projectDir, homeDir },
    )
    expect(agentText.exitCode).toBe(0)
    expect(agentText.stdout).toContain('Agent:      a1')

    expect(
      handleInspectCommand(
        { kind: 'inspect', runId: 'run-beta', agentId: 'unknown', json: false },
        { cwd: projectDir, homeDir },
      ).exitCode,
    ).toBe(1)

    expect(
      handleInspectCommand(
        { kind: 'inspect', runId: 'run-beta', channel: 'nonexistent', json: false },
        { cwd: projectDir, homeDir },
      ).exitCode,
    ).toBe(1)

    expect(
      handleInspectCommand(
        { kind: 'inspect', runId: '../escape', json: false },
        { cwd: projectDir, homeDir },
      ).exitCode,
    ).toBe(1)

    // Inspecting a specialized falsifier child surfaces role & turnBudget in both text and JSON
    const roleRunDir = createRunDirectory('run-roles-inspect', {
      cwd: projectDir,
      homeDir,
      scope: 'project',
    })
    const roleStore = SprawlStore.openForRunDir(roleRunDir)
    try {
      const { run, channels } = roleStore.createRun({
        id: 'run-roles-inspect',
        prompt: 'Inspect falsifier role contract',
        mode: 'non-repo',
        rootPath: projectDir,
        branchFactor: 2,
        maxDepth: 2,
        maxAgents: 6,
        maxConcurrent: 2,
      })
      roleStore.createAgent({
        id: 'a0',
        runId: run.id,
        depth: 0,
        hypothesis: 'Lead',
        angle: 'Lead',
        profileName: 'agy',
        harness: 'agy',
        status: 'sleeping',
        workspacePath: roleRunDir.sandboxPath('a0'),
        scopedChannelId: channels.rootScoped.id,
      })
      roleStore.createAgent({
        id: 'a1',
        runId: run.id,
        parentId: 'a0',
        depth: 1,
        specialization: 'falsifier',
        turnBudget: 3,
        hypothesis: 'Reproduce failure',
        angle: 'Falsifier',
        profileName: 'claude',
        harness: 'claude',
        status: 'completed',
        workspacePath: roleRunDir.sandboxPath('a1'),
        scopedChannelId: channels.rootScoped.id,
      })
    } finally {
      roleStore.close()
    }

    const roleText = handleInspectCommand(
      { kind: 'inspect', runId: 'run-roles-inspect', agentId: 'a1', json: false },
      { cwd: projectDir, homeDir },
    )
    expect(roleText.exitCode).toBe(0)
    expect(roleText.stdout).toContain('Role:       falsifier')
    expect(roleText.stdout).toContain('Max Turns:  3')

    const roleJson = handleInspectCommand(
      { kind: 'inspect', runId: 'run-roles-inspect', agentId: 'a1', json: true },
      { cwd: projectDir, homeDir },
    )
    expect(roleJson.exitCode).toBe(0)
    expect(JSON.parse(roleJson.stdout)).toMatchObject({
      agent: {
        id: 'a1',
        specialization: 'falsifier',
        turnBudget: 3,
      },
    })
  })
})
