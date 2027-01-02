import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createFakeNodeCli } from '../../tools/test-fake-cli'
import {
  createClaudeDriver,
  createCodexDriver,
  isRecord,
  type CliDriver,
  type HarnessKind,
} from '@/adapters/index'
import { parseCliArgs } from '@/cli/parser'
import { mergeResumedRunConfig } from '@/cli/runner'
import { loadRunConfig } from '@/config/index'
import { createSwarmOrchestrator, type SwarmOrchestrator } from '@/orchestrator/index'
import { SprawlStore } from '@/store/index'
import { detectWorkspace } from '@/workspace/detect'
import { createWorkspaceManager } from '@/workspace/manager'

const tempDirs: string[] = []
const openStores: SprawlStore[] = []
const activeOrchestrators: SwarmOrchestrator[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createFakeCliScript(dir: string, name: string, source: string): Promise<string> {
  return createFakeNodeCli(dir, name, source)
}

interface CapturedInvocation {
  readonly agentId: string
  readonly args: readonly string[]
  readonly turnPrompts: readonly string[]
  readonly mcpUrl: string | null
  readonly mcpCalls: ReadonlyArray<{ readonly tool: string; readonly ok: boolean }>
  readonly settings: Record<string, unknown> | null
  readonly resumeSessionId: string | null
}

function createFakeHomeWithSentinels(rootDir: string): {
  readonly homeDir: string
  readonly claudeSettingsPath: string
  readonly codexConfigPath: string
  readonly claudeSentinel: string
  readonly codexSentinel: string
} {
  const homeDir = join(rootDir, 'fake-home')
  const claudeDir = join(homeDir, '.claude')
  const codexDir = join(homeDir, '.codex')
  mkdirSync(claudeDir, { recursive: true })
  mkdirSync(codexDir, { recursive: true })

  const claudeSentinel = '{"sentinel":"do-not-touch-claude"}\n'
  const codexSentinel = '# do-not-touch-codex\nmodel = "sentinel-untouched"\n'
  const claudeSettingsPath = join(claudeDir, 'settings.json')
  const codexConfigPath = join(codexDir, 'config.toml')

  writeFileSync(claudeSettingsPath, claudeSentinel, 'utf8')
  writeFileSync(codexConfigPath, codexSentinel, 'utf8')

  return {
    homeDir,
    claudeSettingsPath,
    codexConfigPath,
    claudeSentinel,
    codexSentinel,
  }
}

function assertGlobalConfigsUntouched(
  fakeHome: ReturnType<typeof createFakeHomeWithSentinels>,
): void {
  expect(readFileSync(fakeHome.claudeSettingsPath, 'utf8')).toBe(fakeHome.claudeSentinel)
  expect(readFileSync(fakeHome.codexConfigPath, 'utf8')).toBe(fakeHome.codexSentinel)
  expect(readdirSync(join(fakeHome.homeDir, '.claude'))).toEqual(['settings.json'])
  expect(readdirSync(join(fakeHome.homeDir, '.codex'))).toEqual(['config.toml'])
}

const MCP_HELPER_SOURCE = `
async function callMcp(mcpUrl, toolName, toolArgs, callLog) {
  const response = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now() + Math.floor(Math.random() * 1000),
      method: 'tools/call',
      params: { name: toolName, arguments: toolArgs },
    }),
  })
  const raw = await response.text()
  if (!response.ok) {
    callLog.push({ tool: toolName, ok: false })
    throw new Error('MCP HTTP ' + response.status + ': ' + raw)
  }
  let rpcPayload
  const contentType = response.headers.get('content-type') || ''
  if (contentType.includes('text/event-stream')) {
    const dataLine = raw.split('\\n').find((line) => line.startsWith('data: '))
    if (!dataLine) {
      throw new Error('Missing SSE data payload from MCP server')
    }
    rpcPayload = JSON.parse(dataLine.slice(6))
  } else {
    rpcPayload = JSON.parse(raw)
  }
  if (rpcPayload.error) {
    callLog.push({ tool: toolName, ok: false })
    throw new Error('MCP RPC error: ' + JSON.stringify(rpcPayload.error))
  }
  const result = rpcPayload.result || {}
  if (result.isError) {
    callLog.push({ tool: toolName, ok: false })
    throw new Error('MCP tool error: ' + JSON.stringify(result.content))
  }
  callLog.push({ tool: toolName, ok: true })
  const firstText = Array.isArray(result.content) && result.content[0] ? result.content[0].text : '{}'
  return JSON.parse(firstText || '{}')
}

let sigtermReceived = false
let inFlightTurn = false
process.on('SIGTERM', () => {
  sigtermReceived = true
  if (!inFlightTurn) {
    process.exit(0)
  }
})

let _logSeq = 0
function nextLogFileName() {
  _logSeq += 1
  return String(Date.now()).padStart(14, '0') + '-' + String(process.pid).padStart(7, '0') + '-' + String(_logSeq).padStart(4, '0') + '.json'
}
function writeInvocationLog(logDir, record, existingName) {
  fs.mkdirSync(logDir, { recursive: true })
  const name = existingName || nextLogFileName()
  const tmpFile = path.join(logDir, name + '.tmp')
  const finalFile = path.join(logDir, name)
  fs.writeFileSync(tmpFile, JSON.stringify(record) + '\\n', 'utf8')
  fs.renameSync(tmpFile, finalFile)
  return name
}

async function waitForChildrenLogged(logDir, expectedIds, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && !sigtermReceived) {
    if (fs.existsSync(logDir)) {
      const seen = new Set()
      for (const file of fs.readdirSync(logDir)) {
        if (!file.endsWith('.json')) continue
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(logDir, file), 'utf8'))
          if (parsed && typeof parsed.agentId === 'string') {
            seen.add(parsed.agentId)
          }
        } catch {
          // Ignore transient read errors
        }
      }
      if (expectedIds.every((id) => seen.has(id))) {
        return
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}
`

function buildFakeClaudeCliSource(logPath: string): string {
  return `#!${process.execPath}
import fs from 'node:fs'
import path from 'node:path'

${MCP_HELPER_SOURCE}

const args = process.argv.slice(2)
const agentId = process.env.SPRAWL_AGENT_ID || 'unknown'
const mcpIdx = args.indexOf('--mcp-config')
const mcpConfigPath = mcpIdx !== -1 ? args[mcpIdx + 1] : null
const settingsIdx = args.indexOf('--settings')
const settingsPath = settingsIdx !== -1 ? args[settingsIdx + 1] : null
const resumeIdx = args.indexOf('--resume')
const resumeSessionId = resumeIdx !== -1 ? args[resumeIdx + 1] : null

const mcpConfig = mcpConfigPath ? JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8')) : null
const mcpUrl = mcpConfig && mcpConfig.mcpServers && mcpConfig.mcpServers.sprawl
  ? mcpConfig.mcpServers.sprawl.url
  : null
const settings = settingsPath ? JSON.parse(fs.readFileSync(settingsPath, 'utf8')) : null
const sessionId = resumeSessionId || ('claude-sess-' + agentId)

const record = {
  agentId,
  args,
  turnPrompts: [],
  mcpUrl,
  mcpCalls: [],
  settings,
  resumeSessionId,
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
send({
  type: 'system',
  subtype: 'init',
  session_id: sessionId,
  mcp_servers: [{ name: 'sprawl', status: 'connected' }],
})

let turnIndex = 0
let buffer = ''
let chain = Promise.resolve()

async function handleTurn(promptText) {
  inFlightTurn = true
  try {
  turnIndex += 1
  record.turnPrompts.push(promptText)

  if (!mcpUrl) {
    throw new Error('Missing ephemeral MCP URL in --mcp-config')
  }

  if (agentId === 'a0') {
    if (resumeSessionId) {
      await callMcp(mcpUrl, 'post_message', {
        channel: 'findings',
        body: 'Claude follow-up finding: reduced peak heap by 35%.',
      }, record.mcpCalls)
      fs.writeFileSync(path.join(process.cwd(), 'followup-note.txt'), 'claude-followup-ok\\n', 'utf8')
      await callMcp(mcpUrl, 'propose_solution', {
        summary: 'Claude follow-up solution tightened memory budget',
        artifacts: ['followup-note.txt'],
      }, record.mcpCalls)
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: sessionId,
        result: 'Follow-up complete.',
        usage: { input_tokens: 420, output_tokens: 65 },
        total_cost_usd: 0.004,
      })
    } else if (turnIndex === 1) {
      await callMcp(mcpUrl, 'post_message', {
        channel: 'findings',
        body: 'Claude a0 framing baseline: latency 48ms.',
      }, record.mcpCalls)
      await callMcp(mcpUrl, 'spawn_children', {
        children: [
          {
            hypothesis: 'Zero-copy stream framing reduces parser allocations',
            angle: 'Memory allocation and buffer reuse',
          },
          {
            hypothesis: 'Adaptive batch flush lowers syscall overhead',
            angle: 'I/O scheduling and flush coalescing',
          },
        ],
      }, record.mcpCalls)
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: sessionId,
        result: 'Spawned two specialist branches.',
        usage: { input_tokens: 900, output_tokens: 110 },
        total_cost_usd: 0.009,
      })
    } else {
      // Multi-turn wake over stream-json stdin after children post results
      await waitForChildrenLogged(${JSON.stringify(logPath)}, ['a1', 'a2'])
      if (sigtermReceived) {
        return
      }
      const readRes = await callMcp(mcpUrl, 'read_messages', {
        channel: 'children',
        unread_only: false,
      }, record.mcpCalls)
      fs.writeFileSync(
        path.join(process.cwd(), 'wave1-solution.txt'),
        'claude-synthesized:' + String((readRes.messages || []).length) + '\\n',
        'utf8',
      )
      await callMcp(mcpUrl, 'propose_solution', {
        summary: 'Claude a0 synthesized specialist findings into winning solution',
        artifacts: ['wave1-solution.txt'],
      }, record.mcpCalls)
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: sessionId,
        result: 'Synthesized proposal submitted.',
        usage: { input_tokens: 750, output_tokens: 95 },
        total_cost_usd: 0.016,
      })
    }
  } else {
    // Specialist child (a1 / a2): report findings once on turn 1; acknowledge later wakes without echoing
    await callMcp(mcpUrl, 'read_messages', {
      channel: 'findings',
      unread_only: false,
    }, record.mcpCalls)
    if (turnIndex === 1) {
      await callMcp(mcpUrl, 'post_message', {
        channel: 'findings',
        body: 'Claude child ' + agentId + ' verified optimization gain.',
      }, record.mcpCalls)
    }
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: sessionId,
      result: 'Child ' + agentId + ' turn ' + String(turnIndex) + ' complete.',
      usage: { input_tokens: 300, output_tokens: 40 },
      total_cost_usd: 0.003 * turnIndex,
    })
  }

  writeInvocationLog(${JSON.stringify(logPath)}, record)
  } finally {
    inFlightTurn = false
    if (sigtermReceived) {
      process.exit(0)
    }
  }
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let idx
  while ((idx = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, idx).replace(/\\r$/, '')
    buffer = buffer.slice(idx + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    const promptText = msg && msg.message && typeof msg.message.content === 'string'
      ? msg.message.content
      : ''
    chain = chain.then(() => handleTurn(promptText)).catch((err) => {
      send({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        session_id: sessionId,
        result: err instanceof Error ? err.message : String(err),
      })
      process.exit(1)
    })
  }
})
process.stdin.on('end', () => {
  chain.finally(() => process.exit(0))
})
`
}

function buildFakeCodexCliSource(logPath: string): string {
  return `#!${process.execPath}
import fs from 'node:fs'
import path from 'node:path'

${MCP_HELPER_SOURCE}

const args = process.argv.slice(2)
const agentId = process.env.SPRAWL_AGENT_ID || 'unknown'

if (args.includes('--full-auto')) {
  process.stderr.write("error: unexpected argument '--full-auto'\\n")
  process.exit(2)
}

const resumeIdx = args.indexOf('resume')
const isResume = args[0] === 'exec' && resumeIdx > 0
if (isResume && args.slice(resumeIdx + 1).includes('--sandbox')) {
  process.stderr.write("error: '--sandbox' must appear before 'resume'\\n")
  process.exit(2)
}
const resumeSessionId = isResume ? args[resumeIdx + 1] : null

let mcpUrl = null
for (let i = 0; i < args.length - 1; i += 1) {
  if (args[i] === '-c' && typeof args[i + 1] === 'string' && args[i + 1].startsWith('mcp_servers.sprawl.url=')) {
    mcpUrl = JSON.parse(args[i + 1].slice('mcp_servers.sprawl.url='.length))
  }
}

const chunks = []
process.stdin.on('data', (c) => chunks.push(c))
process.stdin.on('end', async () => {
  inFlightTurn = true
  const promptText = Buffer.concat(chunks).toString('utf8')
  const threadId = resumeSessionId || ('codex-thread-' + agentId)
  const record = {
    agentId,
    args,
    turnPrompts: [promptText],
    mcpUrl,
    mcpCalls: [],
    settings: null,
    resumeSessionId,
  }
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')

  try {
    if (!mcpUrl) {
      throw new Error('Missing inline -c mcp_servers.sprawl.url')
    }
    send({ type: 'thread.started', thread_id: threadId })
    send({ type: 'turn.started' })

    if (agentId === 'a0') {
      if (isResume && promptText.includes('Tighten memory budget')) {
        await callMcp(mcpUrl, 'post_message', {
          channel: 'findings',
          body: 'Codex follow-up finding: reduced peak heap by 40%.',
        }, record.mcpCalls)
        fs.writeFileSync(path.join(process.cwd(), 'followup-note.txt'), 'codex-followup-ok\\n', 'utf8')
        const preLogName = writeInvocationLog(
          ${JSON.stringify(logPath)},
          { ...record, mcpCalls: [...record.mcpCalls, { tool: 'propose_solution', ok: true }] },
        )
        await callMcp(mcpUrl, 'propose_solution', {
          summary: 'Codex follow-up solution tightened memory budget',
          artifacts: ['followup-note.txt'],
        }, record.mcpCalls)
        send({
          type: 'item.completed',
          item: { id: 'msg_fu', type: 'agent_message', text: 'Codex follow-up complete.' },
        })
        writeInvocationLog(${JSON.stringify(logPath)}, record, preLogName)
        send({
          type: 'turn.completed',
          usage: { input_tokens: 510, output_tokens: 72, cost_usd: 0.005 },
        })
      } else if (!isResume) {
        await callMcp(mcpUrl, 'post_message', {
          channel: 'findings',
          body: 'Codex a0 framing baseline: latency 52ms.',
        }, record.mcpCalls)
        await callMcp(mcpUrl, 'spawn_children', {
          children: [
            {
              hypothesis: 'Arena allocator eliminates GC pauses in hot loop',
              angle: 'Allocator strategy and object lifetime',
            },
            {
              hypothesis: 'Vectorized checksum pass saturates memory bandwidth',
              angle: 'Data layout and SIMD inner loop',
            },
          ],
        }, record.mcpCalls)
        send({
          type: 'item.completed',
          item: { id: 'msg_w1', type: 'agent_message', text: 'Spawned specialist tracks.' },
        })
        writeInvocationLog(${JSON.stringify(logPath)}, record)
        send({
          type: 'turn.completed',
          usage: { input_tokens: 880, output_tokens: 105, cost_usd: 0.008 },
        })
      } else {
        // Multi-turn wake via codex exec resume <thread_id>
        await waitForChildrenLogged(${JSON.stringify(logPath)}, ['a1', 'a2'])
        if (sigtermReceived) {
          inFlightTurn = false
          process.exit(0)
        }
        const readRes = await callMcp(mcpUrl, 'read_messages', {
          channel: 'children',
          unread_only: false,
        }, record.mcpCalls)
        fs.writeFileSync(
          path.join(process.cwd(), 'wave1-solution.txt'),
          'codex-synthesized:' + String((readRes.messages || []).length) + '\\n',
          'utf8',
        )
        const preLogName = writeInvocationLog(
          ${JSON.stringify(logPath)},
          { ...record, mcpCalls: [...record.mcpCalls, { tool: 'propose_solution', ok: true }] },
        )
        await callMcp(mcpUrl, 'propose_solution', {
          summary: 'Codex a0 synthesized specialist findings into winning solution',
          artifacts: ['wave1-solution.txt'],
        }, record.mcpCalls)
        send({
          type: 'item.completed',
          item: { id: 'msg_wake', type: 'agent_message', text: 'Synthesized proposal submitted.' },
        })
        writeInvocationLog(${JSON.stringify(logPath)}, record, preLogName)
        send({
          type: 'turn.completed',
          usage: { input_tokens: 760, output_tokens: 90, cost_usd: 0.007 },
        })
      }
    } else {
      await callMcp(mcpUrl, 'read_messages', {
        channel: 'findings',
        unread_only: false,
      }, record.mcpCalls)
      if (!isResume) {
        await callMcp(mcpUrl, 'post_message', {
          channel: 'findings',
          body: 'Codex child ' + agentId + ' verified optimization gain.',
        }, record.mcpCalls)
      }
      send({
        type: 'item.completed',
        item: { id: 'msg_c', type: 'agent_message', text: 'Child ' + agentId + ' finished.' },
      })
      writeInvocationLog(${JSON.stringify(logPath)}, record)
      send({
        type: 'turn.completed',
        usage: { input_tokens: 280, output_tokens: 35, cost_usd: 0.002 },
      })
    }

    inFlightTurn = false
    process.exit(0)
  } catch (err) {
    send({
      type: 'turn.failed',
      error: { message: err instanceof Error ? err.message : String(err) },
    })
    inFlightTurn = false
    process.exit(1)
  }
})
`
}

function parseCapturedInvocation(line: string): CapturedInvocation {
  const parsed: unknown = JSON.parse(line)
  if (!isRecord(parsed)) {
    throw new Error(`Expected JSON object in invocation log, got: ${line}`)
  }
  const rawArgs = Array.isArray(parsed['args'])
    ? parsed['args'].filter((v): v is string => typeof v === 'string')
    : []
  const rawTurnPrompts = Array.isArray(parsed['turnPrompts'])
    ? parsed['turnPrompts'].filter((v): v is string => typeof v === 'string')
    : []
  const rawMcpCalls = Array.isArray(parsed['mcpCalls'])
    ? parsed['mcpCalls']
        .filter((v): v is Record<string, unknown> => isRecord(v))
        .map((call) => ({
          tool: typeof call['tool'] === 'string' ? call['tool'] : '',
          ok: call['ok'] === true,
        }))
    : []
  return {
    agentId: typeof parsed['agentId'] === 'string' ? parsed['agentId'] : '',
    args: rawArgs,
    turnPrompts: rawTurnPrompts,
    mcpUrl: typeof parsed['mcpUrl'] === 'string' ? parsed['mcpUrl'] : null,
    mcpCalls: rawMcpCalls,
    settings: isRecord(parsed['settings']) ? parsed['settings'] : null,
    resumeSessionId:
      typeof parsed['resumeSessionId'] === 'string' ? parsed['resumeSessionId'] : null,
  }
}

function readCapturedInvocations(logDir: string): CapturedInvocation[] {
  if (!existsSync(logDir)) {
    return []
  }
  return readdirSync(logDir)
    .filter((file) => file.endsWith('.json'))
    .toSorted()
    .map((file) => parseCapturedInvocation(readFileSync(join(logDir, file), 'utf8').trim()))
}

afterEach(async () => {
  while (activeOrchestrators.length > 0) {
    const orch = activeOrchestrators.pop()
    await orch?.cancel('test cleanup').catch(() => {})
  }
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

describe('ClaudeDriver & CodexDriver end-to-end orchestrator + follow-up lifecycle', () => {
  for (const sandbox of [false, true] as const) {
    it(`exercises ClaudeDriver end-to-end (sandbox=${String(sandbox)}): a0 framing, spawn_children, real LocalMcpServer, stream-json wake, and followUp with --model/--thinking`, async () => {
      const root = makeTempDir(`sprawl-claude-e2e-sb-${String(sandbox)}-`)
      const workDir = join(root, 'project')
      mkdirSync(workDir, { recursive: true })
      const fakeHome = createFakeHomeWithSentinels(root)
      const logPath = join(root, 'claude-invocations')
      const fakeClaude = await createFakeCliScript(
        root,
        'fake-claude.mjs',
        buildFakeClaudeCliSource(logPath),
      )

      const parsedRun = parseCliArgs([
        'run',
        'Optimize parser throughput',
        '--pool',
        'claude',
        '--model',
        'claude=opus',
        '--thinking',
        'claude=xhigh',
        '--max-branch',
        '2',
        '--max-depth',
        '2',
        '--max-agents',
        '6',
        '--max-concurrent',
        '2',
        '--headless',
        ...(sandbox ? ['--sandbox'] : ['--no-sandbox']),
      ])
      expect(parsedRun.kind).toBe('run')
      if (parsedRun.kind !== 'run') {
        return
      }

      const runConfig = loadRunConfig({
        cwd: workDir,
        homeDir: fakeHome.homeDir,
        cli: parsedRun.overrides,
        detectAvailable: () => ['claude'],
      })
      expect(runConfig.sandbox).toBe(sandbox)
      expect(runConfig.pool.allProfiles['claude']).toEqual({
        name: 'claude',
        harness: 'claude',
        model: 'opus',
        effort: 'xhigh',
      })

      const detection = await detectWorkspace(workDir, { workspaceMode: 'sandbox' })
      const runId = `claude-e2e-${sandbox ? 'sandbox' : 'auto'}`
      const wm = createWorkspaceManager({ runId, detection })
      await wm.init()
      const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
      openStores.push(store)

      const drivers = new Map<HarnessKind, CliDriver>([
        ['claude', createClaudeDriver({ command: fakeClaude })],
      ])

      const orch = createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers,
        config: runConfig,
        prompt: parsedRun.prompt,
        runId,
        env: { HOME: fakeHome.homeDir },
        watchdog: { intervalMs: 50 },
      })
      activeOrchestrators.push(orch)

      const wave1 = await orch.start()
      expect(wave1.outcome).toBe('accepted')
      expect(wave1.winnerAgent?.id).toBe('a0')
      expect(wave1.winnerProposal?.summary).toContain('Claude a0 synthesized')
      expect(orch.getMcpBaseUrl()).toBeNull()

      const a0AfterWave1 = store.getAgent('a0')
      expect(a0AfterWave1?.cliSessionId).toBe('claude-sess-a0')
      expect(store.getAgentChildren('a0').map((c) => c.id)).toEqual(['a1', 'a2'])
      expect(readFileSync(wave1.reportPath ?? '', 'utf8')).toContain(
        'Claude a0 framing baseline: latency 48ms.',
      )

      // Wave 2: post-response follow-up with updated CLI --model and --thinking applied
      const parsedFollowUp = parseCliArgs([
        'resume',
        runId,
        '--follow-up',
        'Tighten memory budget',
        '--model',
        'claude=claude-opus-5-6',
        '--thinking',
        'claude=ultracode',
        '--headless',
      ])
      expect(parsedFollowUp.kind).toBe('resume')
      if (parsedFollowUp.kind !== 'resume' || parsedFollowUp.followUp === undefined) {
        return
      }

      const loadedFollowUpConfig = loadRunConfig({
        cwd: workDir,
        homeDir: fakeHome.homeDir,
        cli: parsedFollowUp.overrides,
        detectAvailable: () => ['claude'],
      })
      const existingRun = store.getRun(runId)
      expect(existingRun).not.toBeNull()
      const mergedFollowUpConfig = mergeResumedRunConfig(
        existingRun!,
        loadedFollowUpConfig,
        parsedFollowUp.overrides,
      )
      expect(mergedFollowUpConfig.sandbox).toBe(sandbox)
      expect(mergedFollowUpConfig.pool.allProfiles['claude']).toEqual({
        name: 'claude',
        harness: 'claude',
        model: 'claude-opus-5-6',
        effort: 'ultracode',
      })

      const followUpOrch = createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers,
        config: mergedFollowUpConfig,
        runId,
        resume: true,
        env: { HOME: fakeHome.homeDir },
        watchdog: { intervalMs: 50 },
      })
      activeOrchestrators.push(followUpOrch)

      const wave2 = await followUpOrch.followUp(parsedFollowUp.followUp)
      expect(wave2.outcome).toBe('accepted')
      expect(wave2.winnerAgent?.id).toBe('a0')
      expect(wave2.winnerProposal?.summary).toBe(
        'Claude follow-up solution tightened memory budget',
      )
      expect(followUpOrch.getMcpBaseUrl()).toBeNull()

      const wave2Report = readFileSync(wave2.reportPath ?? '', 'utf8')
      expect(wave2Report).toContain('Claude a0 framing baseline: latency 48ms.')
      expect(wave2Report).toContain('Claude follow-up finding: reduced peak heap by 35%.')

      const captured = readCapturedInvocations(logPath)
      // Wave 1 a0 received 2 turns on the same warm stream-json process (initial + child wake)
      const a0Wave1Wake = captured.find(
        (entry) =>
          entry.agentId === 'a0' &&
          entry.resumeSessionId === null &&
          entry.turnPrompts.length === 2,
      )
      expect(a0Wave1Wake).toBeDefined()
      expect(a0Wave1Wake?.turnPrompts[1]).toContain('verified optimization gain')
      expect(a0Wave1Wake?.args).toEqual(
        expect.arrayContaining(['--strict-mcp-config', '--model', 'opus', '--effort', 'xhigh']),
      )
      expect(a0Wave1Wake?.mcpCalls.map((c) => c.tool)).toEqual([
        'post_message',
        'spawn_children',
        'read_messages',
        'propose_solution',
      ])
      expect(a0Wave1Wake?.mcpCalls.every((c) => c.ok)).toBe(true)

      const childEntries = captured.filter(
        (entry) =>
          (entry.agentId === 'a1' || entry.agentId === 'a2') && entry.turnPrompts.length === 1,
      )
      const childIds = childEntries.map((entry) => entry.agentId).toSorted()
      expect(childIds).toEqual(['a1', 'a2'])
      for (const child of childEntries) {
        expect(child.mcpCalls.map((c) => c.tool)).toEqual(['read_messages', 'post_message'])
        expect(child.mcpCalls.every((c) => c.ok)).toBe(true)
      }

      if (sandbox) {
        expect(a0Wave1Wake?.args).toEqual(
          expect.arrayContaining(['--settings', '--permission-mode', 'acceptEdits']),
        )
        expect(a0Wave1Wake?.args).not.toContain('--dangerously-skip-permissions')
        expect(a0Wave1Wake?.settings).toMatchObject({
          sandbox: { enabled: true, allowUnsandboxedCommands: false },
          permissions: {
            defaultMode: 'acceptEdits',
            allow: expect.arrayContaining(['mcp__sprawl__*']),
          },
        })
      } else {
        expect(a0Wave1Wake?.args).toContain('--dangerously-skip-permissions')
      }

      // Wave 2 a0 resumed saved claude session with updated --model and --effort
      const a0FollowUp = captured.find(
        (entry) => entry.agentId === 'a0' && entry.resumeSessionId === 'claude-sess-a0',
      )
      expect(a0FollowUp).toBeDefined()
      expect(a0FollowUp?.args).toEqual(
        expect.arrayContaining([
          '--resume',
          'claude-sess-a0',
          '--model',
          'claude-opus-5-6',
          '--effort',
          'ultracode',
        ]),
      )
      expect(a0FollowUp?.mcpCalls.every((c) => c.ok)).toBe(true)

      // Zero global config mutation and no workspace config leakage
      assertGlobalConfigsUntouched(fakeHome)
      expect(existsSync(join(wm.directories.sandboxesDir, 'a0', '.mcp.json'))).toBe(false)
      expect(existsSync(join(wm.directories.sandboxesDir, 'a0', '.claude'))).toBe(false)
    }, 20_000)

    it(`exercises CodexDriver end-to-end (sandbox=${String(sandbox)}): a0 framing, spawn_children, real LocalMcpServer, codex exec resume wake, and followUp with --model/--thinking`, async () => {
      const root = makeTempDir(`sprawl-codex-e2e-sb-${String(sandbox)}-`)
      const workDir = join(root, 'project')
      mkdirSync(workDir, { recursive: true })
      const fakeHome = createFakeHomeWithSentinels(root)
      const logPath = join(root, 'codex-invocations')
      const fakeCodex = await createFakeCliScript(
        root,
        'fake-codex.mjs',
        buildFakeCodexCliSource(logPath),
      )

      const parsedRun = parseCliArgs([
        'run',
        'Eliminate allocation overhead',
        '--pool',
        'codex',
        '--model',
        'codex=gpt-6.3-astra',
        '--thinking',
        'codex=ultra',
        '--max-branch',
        '2',
        '--max-depth',
        '2',
        '--max-agents',
        '6',
        '--max-concurrent',
        '2',
        '--headless',
        ...(sandbox ? ['--sandbox'] : ['--no-sandbox']),
      ])
      expect(parsedRun.kind).toBe('run')
      if (parsedRun.kind !== 'run') {
        return
      }

      const runConfig = loadRunConfig({
        cwd: workDir,
        homeDir: fakeHome.homeDir,
        cli: parsedRun.overrides,
        detectAvailable: () => ['codex'],
      })
      expect(runConfig.sandbox).toBe(sandbox)
      expect(runConfig.pool.allProfiles['codex']).toEqual({
        name: 'codex',
        harness: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'ultra',
      })

      const detection = await detectWorkspace(workDir, { workspaceMode: 'sandbox' })
      const runId = `codex-e2e-${sandbox ? 'sandbox' : 'auto'}`
      const wm = createWorkspaceManager({ runId, detection })
      await wm.init()
      const store = SprawlStore.open(join(wm.directories.runDir, 'state.db'))
      openStores.push(store)

      const drivers = new Map<HarnessKind, CliDriver>([
        ['codex', createCodexDriver({ command: fakeCodex })],
      ])

      const orch = createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers,
        config: runConfig,
        prompt: parsedRun.prompt,
        runId,
        env: { HOME: fakeHome.homeDir, CODEX_HOME: join(fakeHome.homeDir, '.codex') },
        watchdog: { intervalMs: 50 },
      })
      activeOrchestrators.push(orch)

      const wave1 = await orch.start()
      expect(wave1.outcome).toBe('accepted')
      expect(wave1.winnerAgent?.id).toBe('a0')
      expect(wave1.winnerProposal?.summary).toContain('Codex a0 synthesized')
      expect(orch.getMcpBaseUrl()).toBeNull()

      const a0AfterWave1 = store.getAgent('a0')
      expect(a0AfterWave1?.cliSessionId).toBe('codex-thread-a0')
      expect(store.getAgentChildren('a0').map((c) => c.id)).toEqual(['a1', 'a2'])
      expect(readFileSync(wave1.reportPath ?? '', 'utf8')).toContain(
        'Codex a0 framing baseline: latency 52ms.',
      )

      // Wave 2: post-response follow-up with updated CLI --model and --thinking applied
      const parsedFollowUp = parseCliArgs([
        'resume',
        runId,
        '--follow-up',
        'Tighten memory budget',
        '--model',
        'codex=gpt-6.2-sol',
        '--thinking',
        'codex=persistent',
        '--headless',
      ])
      expect(parsedFollowUp.kind).toBe('resume')
      if (parsedFollowUp.kind !== 'resume' || parsedFollowUp.followUp === undefined) {
        return
      }

      const loadedFollowUpConfig = loadRunConfig({
        cwd: workDir,
        homeDir: fakeHome.homeDir,
        cli: parsedFollowUp.overrides,
        detectAvailable: () => ['codex'],
      })
      const existingRun = store.getRun(runId)
      expect(existingRun).not.toBeNull()
      const mergedFollowUpConfig = mergeResumedRunConfig(
        existingRun!,
        loadedFollowUpConfig,
        parsedFollowUp.overrides,
      )
      expect(mergedFollowUpConfig.sandbox).toBe(sandbox)
      expect(mergedFollowUpConfig.pool.allProfiles['codex']).toEqual({
        name: 'codex',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'persistent',
      })

      const followUpOrch = createSwarmOrchestrator({
        store,
        workspaceManager: wm,
        drivers,
        config: mergedFollowUpConfig,
        runId,
        resume: true,
        env: { HOME: fakeHome.homeDir, CODEX_HOME: join(fakeHome.homeDir, '.codex') },
        watchdog: { intervalMs: 50 },
      })
      activeOrchestrators.push(followUpOrch)

      const wave2 = await followUpOrch.followUp(parsedFollowUp.followUp)
      expect(wave2.outcome).toBe('accepted')
      expect(wave2.winnerAgent?.id).toBe('a0')
      expect(wave2.winnerProposal?.summary).toBe('Codex follow-up solution tightened memory budget')
      expect(followUpOrch.getMcpBaseUrl()).toBeNull()

      const wave2Report = readFileSync(wave2.reportPath ?? '', 'utf8')
      expect(wave2Report).toContain('Codex a0 framing baseline: latency 52ms.')
      expect(wave2Report).toContain('Codex follow-up finding: reduced peak heap by 40%.')

      const captured = readCapturedInvocations(logPath)
      const a0Invocations = captured.filter((entry) => entry.agentId === 'a0')
      // 3 codex exec turns for a0: initial framing, child-wake resume, and follow-up resume
      expect(a0Invocations).toHaveLength(3)

      const [turn1, wakeTurn, followUpTurn] = a0Invocations
      expect(turn1?.resumeSessionId).toBeNull()
      expect(turn1?.args).toEqual(
        expect.arrayContaining([
          'exec',
          '--json',
          '--skip-git-repo-check',
          '--model',
          'gpt-6.3-astra',
          '--effort',
          'ultra',
        ]),
      )
      expect(turn1?.mcpCalls.map((c) => c.tool)).toEqual(['post_message', 'spawn_children'])

      expect(wakeTurn?.resumeSessionId).toBe('codex-thread-a0')
      expect(wakeTurn?.turnPrompts[0]).toContain('verified optimization gain')
      expect(wakeTurn?.args).toEqual(
        expect.arrayContaining([
          'resume',
          'codex-thread-a0',
          '--model',
          'gpt-6.3-astra',
          '--effort',
          'ultra',
        ]),
      )
      expect(wakeTurn?.mcpCalls.map((c) => c.tool)).toEqual(['read_messages', 'propose_solution'])

      const codexChildren = captured.filter(
        (entry) =>
          (entry.agentId === 'a1' || entry.agentId === 'a2') && entry.resumeSessionId === null,
      )
      expect(codexChildren.map((entry) => entry.agentId).toSorted()).toEqual(['a1', 'a2'])
      for (const child of codexChildren) {
        expect(child.mcpCalls.map((c) => c.tool)).toEqual(['read_messages', 'post_message'])
        expect(child.mcpCalls.every((c) => c.ok)).toBe(true)
      }

      expect(followUpTurn?.resumeSessionId).toBe('codex-thread-a0')
      expect(followUpTurn?.args).toEqual(
        expect.arrayContaining([
          'resume',
          'codex-thread-a0',
          '--model',
          'gpt-6.2-sol',
          '--effort',
          'persistent',
        ]),
      )
      expect(followUpTurn?.mcpCalls.map((c) => c.tool)).toEqual([
        'post_message',
        'propose_solution',
      ])

      for (const inv of a0Invocations) {
        expect(inv.args).not.toContain('--full-auto')
        expect(inv.mcpCalls.every((c) => c.ok)).toBe(true)
        if (sandbox) {
          expect(inv.args).toEqual(
            expect.arrayContaining(['--sandbox', 'workspace-write', 'approval_policy="never"']),
          )
          expect(inv.args).not.toContain('--dangerously-bypass-approvals-and-sandbox')
          const resumePos = inv.args.indexOf('resume')
          if (resumePos !== -1) {
            expect(inv.args.indexOf('--sandbox')).toBeLessThan(resumePos)
          }
        } else {
          expect(inv.args).toContain('--dangerously-bypass-approvals-and-sandbox')
        }
      }

      // Zero global config mutation
      assertGlobalConfigsUntouched(fakeHome)
    }, 20_000)
  }

  it('delivers live mid-turn steer() on ClaudeDriver and falls back cleanly to next-turn queue on CodexDriver', async () => {
    const dir = makeTempDir('sprawl-live-steer-vs-queue-')
    const claudeWs = join(dir, 'claude-ws')
    const codexWs = join(dir, 'codex-ws')
    mkdirSync(claudeWs, { recursive: true })
    mkdirSync(codexWs, { recursive: true })

    // 1. Claude live mid-turn steer integration
    const claudeScript = await createFakeCliScript(
      dir,
      'fake-claude-live-steer.mjs',
      `#!${process.execPath}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
send({ type: 'system', subtype: 'init', session_id: 'claude-live-steer-sess' })
let buf = ''
let turnActive = false
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, '')
    buf = buf.slice(idx + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (!turnActive) {
      turnActive = true
      send({
        type: 'assistant',
        session_id: 'claude-live-steer-sess',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tc-1', name: 'Read', input: { file_path: 'README.md' } }],
        },
      })
    } else {
      send({
        type: 'user',
        session_id: 'claude-live-steer-sess',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tc-1', content: 'read ok', is_error: false }],
        },
      })
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'claude-live-steer-sess',
        result: 'Handled mid-turn steer: ' + msg.message.content,
        user_message_uuids: [msg.uuid],
        queued_turn_count: 0,
        usage: { input_tokens: 40, output_tokens: 20 },
        total_cost_usd: 0.002,
      })
      turnActive = false
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`,
    )

    const claudeRunId = 'run-claude-live-steer'
    const claudeDetection = await detectWorkspace(claudeWs, { workspaceMode: 'shared' })
    const claudeWm = createWorkspaceManager({ runId: claudeRunId, detection: claudeDetection })
    await claudeWm.init()
    const claudeStore = SprawlStore.open(join(claudeWm.directories.runDir, 'state.db'))
    openStores.push(claudeStore)
    const claudeConfig = loadRunConfig({
      cwd: claudeWs,
      homeDir: dir,
      cli: { workspaceMode: 'shared', headless: false },
      detectAvailable: () => ['claude'],
    })
    const claudeDrivers = new Map<HarnessKind, CliDriver>([
      ['claude', createClaudeDriver({ command: claudeScript })],
    ])

    let claudeToolStarted!: () => void
    const claudeToolStartedPromise = new Promise<void>((resolve) => {
      claudeToolStarted = resolve
    })
    let claudeTurnCompleted!: () => void
    const claudeTurnCompletedPromise = new Promise<void>((resolve) => {
      claudeTurnCompleted = resolve
    })
    const claudeEvents: string[] = []

    const claudeOrch = createSwarmOrchestrator({
      store: claudeStore,
      workspaceManager: claudeWm,
      drivers: claudeDrivers,
      config: claudeConfig,
      prompt: 'Investigate parser bottleneck',
      runId: 'run-claude-live-steer',
      continuous: true,
      watchdog: { intervalMs: 5_000 },
      onEvent: (event) => {
        claudeEvents.push(event.type)
        if (event.type === 'agent_output' && event.kind === 'tool_call') {
          claudeToolStarted()
        }
        if (event.type === 'agent_turn_completed') {
          claudeTurnCompleted()
        }
      },
    })
    activeOrchestrators.push(claudeOrch)

    const claudeRunPromise = claudeOrch.start()
    await claudeToolStartedPromise

    expect(claudeOrch.getSnapshot().liveSteerByAgent?.['a0']).toBe(true)
    const steerRes = await claudeOrch.sendHumanMessage('Pivot to streaming parser')
    expect(steerRes.delivery).toBe('steered')
    expect(claudeEvents).toContain('human_message_steered')

    await claudeTurnCompletedPromise
    await claudeOrch.pause('done')
    await claudeRunPromise

    // 2. Codex queued-only fallback integration
    const codexPromptsLog = join(dir, 'codex-prompts.jsonl')
    const codexGateFile = join(dir, 'codex-release')
    const codexScript = await createFakeCliScript(
      dir,
      'fake-codex-queue.mjs',
      `#!${process.execPath}
import fs from 'node:fs'
const args = process.argv.slice(2)
const isResume = args.includes('resume')
let prompt = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { prompt += chunk })
process.stdin.on('end', async () => {
  fs.appendFileSync(${JSON.stringify(codexPromptsLog)}, JSON.stringify({ isResume, prompt }) + '\\n')
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
  send({ type: 'thread.started', thread_id: 'codex-queue-thread-1' })
  send({ type: 'turn.started' })
  send({ type: 'item.started', item: { id: 'cmd-1', type: 'command_execution', command: 'echo work' } })
  if (!isResume) {
    while (!fs.existsSync(${JSON.stringify(codexGateFile)})) {
      await new Promise((r) => setTimeout(r, 15))
    }
  }
  send({
    type: 'item.completed',
    item: { id: 'cmd-1', type: 'command_execution', command: 'echo work', status: 'completed', exit_code: 0, output: 'ok' },
  })
  send({
    type: 'item.completed',
    item: { id: 'msg-1', type: 'agent_message', text: isResume ? 'Codex turn 2 complete' : 'Codex turn 1 complete' },
  })
  send({ type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 10 } })
  process.exit(0)
})
`,
    )

    const codexRunId = 'run-codex-queue'
    const codexDetection = await detectWorkspace(codexWs, { workspaceMode: 'shared' })
    const codexWm = createWorkspaceManager({ runId: codexRunId, detection: codexDetection })
    await codexWm.init()
    const codexStore = SprawlStore.open(join(codexWm.directories.runDir, 'state.db'))
    openStores.push(codexStore)
    const codexConfig = loadRunConfig({
      cwd: codexWs,
      homeDir: dir,
      cli: { workspaceMode: 'shared', headless: false },
      detectAvailable: () => ['codex'],
    })
    const codexDrivers = new Map<HarnessKind, CliDriver>([
      ['codex', createCodexDriver({ command: codexScript })],
    ])

    let codexToolStarted!: () => void
    const codexToolStartedPromise = new Promise<void>((resolve) => {
      codexToolStarted = resolve
    })
    let codexTurn2Done!: () => void
    const codexTurn2DonePromise = new Promise<void>((resolve) => {
      codexTurn2Done = resolve
    })
    const codexEvents: string[] = []

    const codexOrch = createSwarmOrchestrator({
      store: codexStore,
      workspaceManager: codexWm,
      drivers: codexDrivers,
      config: codexConfig,
      prompt: 'Analyze memory layout',
      runId: 'run-codex-queue',
      continuous: true,
      watchdog: { intervalMs: 5_000 },
      onEvent: (event) => {
        codexEvents.push(event.type)
        if (event.type === 'agent_output' && event.kind === 'tool_call') {
          codexToolStarted()
        }
        if (event.type === 'agent_turn_completed' && event.turnCount >= 2) {
          codexTurn2Done()
        }
      },
    })
    activeOrchestrators.push(codexOrch)

    const codexRunPromise = codexOrch.start()
    await codexToolStartedPromise

    expect(codexOrch.getSnapshot().liveSteerByAgent?.['a0']).toBe(false)
    const queueRes = await codexOrch.sendHumanMessage('Check boundary condition next')
    expect(queueRes.delivery).toBe('queued')
    expect(codexEvents).toContain('human_message_queued')

    // Release Codex turn 1 so the queued message is delivered cleanly on turn 2 via resume
    writeFileSync(codexGateFile, 'go', 'utf8')
    await codexTurn2DonePromise
    await codexOrch.pause('done')
    await codexRunPromise

    const codexPrompts: unknown[] = readFileSync(codexPromptsLog, 'utf8')
      .trim()
      .split('\n')
      .map((line): unknown => JSON.parse(line))
    expect(codexPrompts).toHaveLength(2)
    expect(isRecord(codexPrompts[0]) && codexPrompts[0]['isResume']).toBe(false)
    expect(isRecord(codexPrompts[1]) && codexPrompts[1]['isResume']).toBe(true)
    expect(
      isRecord(codexPrompts[1]) &&
        typeof codexPrompts[1]['prompt'] === 'string' &&
        codexPrompts[1]['prompt'].includes('Check boundary condition next'),
    ).toBe(true)
  }, 15_000)
})
