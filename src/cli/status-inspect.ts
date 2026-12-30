import { existsSync, readFileSync } from 'node:fs'
import { isRecord } from '@/adapters/driver'
import type { ParsedInspectCommand, ParsedStatusCommand } from '@/cli/parser'
import {
  DEFAULT_CHANNEL_NAMES,
  listRunDirectories,
  locateRunDirectory,
  SprawlStore,
  StoreValidationError,
  type AgentRecord,
  type AgentStatus,
  type ChannelRecord,
  type EventRecord,
  type MessageRecord,
  type ProposalRecord,
  type RunDirectory,
  type RunRecord,
} from '@/store/index'
import { renderAgentTree, REPORT_FILENAME, type ReportAgentNode } from '@/workspace/index'

export interface StatusInspectOptions {
  readonly cwd?: string
  readonly homeDir?: string
}

export interface CommandOutput {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export interface RunStatusSummary {
  readonly id: string
  readonly status: RunRecord['status']
  readonly mode: RunRecord['mode']
  readonly prompt: string
  readonly rootPath: string
  readonly baseCommit: string | null
  readonly runDir: string
  readonly branchFactor: number
  readonly maxDepth: number
  readonly maxAgents: number
  readonly maxConcurrent: number
  readonly verifyMode: RunRecord['verifyMode']
  readonly verifyDirection: RunRecord['verifyDirection']
  readonly targetScore: number | null
  readonly totalAgents: number
  readonly maxDepthReached: number
  readonly agentStatusCounts: Readonly<Record<AgentStatus, number>>
  readonly totalTokensIn: number
  readonly totalTokensOut: number
  readonly totalCostUsd: number
  readonly proposalCount: number
  readonly bestScore: number | null
  readonly winnerProposalId: string | null
  readonly reportPath: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

function readAllChannelMessages(
  store: SprawlStore,
  runId: string,
  channelId: string,
): MessageRecord[] {
  const rows = store.db
    .prepare('SELECT * FROM messages WHERE run_id = ? AND channel_id = ? ORDER BY id ASC')
    .all(runId, channelId)

  const messages: MessageRecord[] = []
  for (const row of rows) {
    let metadata: Readonly<Record<string, unknown>> | null = null
    if (typeof row['metadata_json'] === 'string' && row['metadata_json'].length > 0) {
      try {
        const parsed: unknown = JSON.parse(row['metadata_json'])
        if (isRecord(parsed)) {
          metadata = parsed
        }
      } catch {
        metadata = null
      }
    }
    messages.push({
      id: Number(row['id']),
      runId: String(row['run_id']),
      channelId: String(row['channel_id']),
      senderAgentId: row['sender_agent_id'] === null ? null : String(row['sender_agent_id']),
      senderLabel: String(row['sender_label']),
      body: String(row['body']),
      metadata,
      createdAt: String(row['created_at']),
    })
  }
  return messages
}

export function discoverRunDirectories(options: StatusInspectOptions = {}): RunDirectory[] {
  const baseOptions = {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
  }

  const seen = new Set<string>()
  const result: RunDirectory[] = []

  const addDirs = (dirs: readonly RunDirectory[]): void => {
    for (const dir of dirs) {
      if (seen.has(dir.runDir) || !dir.hasStateDb()) {
        continue
      }
      seen.add(dir.runDir)
      result.push(dir)
    }
  }

  addDirs(listRunDirectories(baseOptions))
  addDirs(listRunDirectories({ ...baseOptions, scope: 'home' }))
  return result
}

function summarizeRun(store: SprawlStore, runDir: RunDirectory, run: RunRecord): RunStatusSummary {
  const allAgents = store.listAgents(run.id)
  const workers = allAgents.filter((agent) => agent.role === 'worker')
  const proposals = store.listProposals(run.id)

  const counts: Record<AgentStatus, number> = {
    queued: 0,
    running: 0,
    sleeping: 0,
    pruned: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
  }

  let maxDepthReached = 0
  let totalTokensIn = 0
  let totalTokensOut = 0
  let totalCostUsd = 0

  for (const agent of workers) {
    counts[agent.status] += 1
    if (agent.depth > maxDepthReached) {
      maxDepthReached = agent.depth
    }
  }

  for (const agent of allAgents) {
    totalTokensIn += agent.tokensIn
    totalTokensOut += agent.tokensOut
    totalCostUsd += agent.costUsd
  }

  const bestProposal =
    run.verifyMode === 'numeric'
      ? store.getBestVerifiedProposal(run.id, run.verifyDirection ?? 'max')
      : null

  const candidateReportPath = runDir.resultFilePath(REPORT_FILENAME)
  const reportPath = existsSync(candidateReportPath) ? candidateReportPath : null

  return {
    id: run.id,
    status: run.status,
    mode: run.mode,
    prompt: run.prompt,
    rootPath: run.rootPath,
    baseCommit: run.baseCommit,
    runDir: runDir.runDir,
    branchFactor: run.branchFactor,
    maxDepth: run.maxDepth,
    maxAgents: run.maxAgents,
    maxConcurrent: run.maxConcurrent,
    verifyMode: run.verifyMode,
    verifyDirection: run.verifyDirection,
    targetScore: run.targetScore,
    totalAgents: workers.length,
    maxDepthReached,
    agentStatusCounts: counts,
    totalTokensIn,
    totalTokensOut,
    totalCostUsd,
    proposalCount: proposals.length,
    bestScore: bestProposal?.verifierScore ?? null,
    winnerProposalId: run.winnerProposalId,
    reportPath,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  }
}

function truncatePrompt(prompt: string, maxLen = 64): string {
  const single = prompt.replace(/\s+/g, ' ').trim()
  if (single.length <= maxLen) {
    return single
  }
  return `${single.slice(0, maxLen - 1)}…`
}

function formatRunSummaryText(
  summary: RunStatusSummary,
  winnerProposal: ProposalRecord | null,
): string {
  const lines = [
    `Run:       ${summary.id}`,
    `Status:    ${summary.status}`,
    `Mode:      ${summary.mode}`,
    `Root:      ${summary.rootPath}`,
    `Run Dir:   ${summary.runDir}`,
    `Prompt:    ${truncatePrompt(summary.prompt, 100)}`,
    `Agents:    ${String(summary.totalAgents)}/${String(summary.maxAgents)} (running=${String(summary.agentStatusCounts.running)}, sleeping=${String(summary.agentStatusCounts.sleeping)}, queued=${String(summary.agentStatusCounts.queued)}, completed=${String(summary.agentStatusCounts.completed)}, pruned=${String(summary.agentStatusCounts.pruned)}, failed=${String(summary.agentStatusCounts.failed)})`,
    `Depth:     ${String(summary.maxDepthReached)}/${String(summary.maxDepth)}`,
    `Proposals: ${String(summary.proposalCount)}`,
    `Tokens:    in=${String(summary.totalTokensIn)} out=${String(summary.totalTokensOut)} cost=$${summary.totalCostUsd.toFixed(4)}`,
  ]
  if (summary.bestScore !== null) {
    lines.push(
      `Best:      ${String(summary.bestScore)} (${summary.verifyDirection ?? 'max'}${summary.targetScore !== null ? `, target=${String(summary.targetScore)}` : ''})`,
    )
  }
  if (winnerProposal !== null) {
    lines.push(
      `Winner:    ${winnerProposal.id} (agent ${winnerProposal.agentId}) — ${truncatePrompt(winnerProposal.summary, 80)}`,
    )
  }
  if (summary.reportPath !== null) {
    lines.push(`Report:    ${summary.reportPath}`)
  }
  lines.push(`Updated:   ${summary.updatedAt}`)
  return `${lines.join('\n')}\n`
}

function formatRunsTableText(runs: readonly RunStatusSummary[]): string {
  if (runs.length === 0) {
    return 'No sprawl runs found.\n'
  }
  const lines = runs.map((run) => {
    const scorePart = run.bestScore !== null ? ` score=${String(run.bestScore)}` : ''
    return `${run.id}  [${run.status}]  (${run.mode})  agents=${String(run.totalAgents)}/${String(run.maxAgents)}${scorePart}  ${run.updatedAt}  ${truncatePrompt(run.prompt, 48)}`
  })
  return `${lines.join('\n')}\n`
}

function locateRunSafe(runId: string, options: StatusInspectOptions): RunDirectory | null {
  try {
    const dir = locateRunDirectory(runId, {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    })
    return dir !== null && dir.hasStateDb() ? dir : null
  } catch (error) {
    if (error instanceof StoreValidationError) {
      return null
    }
    throw error
  }
}

export function handleStatusCommand(
  command: ParsedStatusCommand,
  options: StatusInspectOptions = {},
): CommandOutput {
  if (command.runId !== undefined) {
    const runDir = locateRunSafe(command.runId, options)
    if (runDir === null) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Run "${command.runId}" not found.\n`,
      }
    }

    const store = SprawlStore.openForRunDir(runDir, { readOnly: true })
    try {
      const run = store.getRun(command.runId)
      if (run === null) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: `Run "${command.runId}" not found in ${runDir.stateDbPath}.\n`,
        }
      }

      const summary = summarizeRun(store, runDir, run)
      const agents = store.listAgents(run.id)
      const proposals = store.listProposals(run.id)
      const winnerProposal =
        run.winnerProposalId !== null ? store.getProposal(run.winnerProposalId) : null
      const bestProposal =
        run.verifyMode === 'numeric'
          ? store.getBestVerifiedProposal(run.id, run.verifyDirection ?? 'max')
          : null

      if (command.json) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(
            {
              run: summary,
              agents,
              proposals,
              winnerProposal,
              bestProposal,
            },
            null,
            2,
          )}\n`,
          stderr: '',
        }
      }

      return {
        exitCode: 0,
        stdout: formatRunSummaryText(summary, winnerProposal),
        stderr: '',
      }
    } finally {
      store.close()
    }
  }

  const dirs = discoverRunDirectories(options)
  const summaries: RunStatusSummary[] = []
  for (const dir of dirs) {
    let store: SprawlStore | null = null
    try {
      store = SprawlStore.openForRunDir(dir, { readOnly: true })
      const run = store.getRun(dir.runId) ?? store.listRuns()[0] ?? null
      if (run !== null) {
        summaries.push(summarizeRun(store, dir, run))
      }
    } catch {
      // Ignore corrupt or partially initialized run directories during listing.
    } finally {
      store?.close()
    }
  }

  summaries.sort((a, b) => {
    const byCreated = b.createdAt.localeCompare(a.createdAt)
    return byCreated !== 0 ? byCreated : a.id.localeCompare(b.id)
  })

  if (command.json) {
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ runs: summaries }, null, 2)}\n`,
      stderr: '',
    }
  }

  return {
    exitCode: 0,
    stdout: formatRunsTableText(summaries),
    stderr: '',
  }
}

function resolveChannelFilter(
  channels: readonly ChannelRecord[],
  rawChannel: string,
  agent?: AgentRecord,
): ChannelRecord | null {
  const normalized = rawChannel.trim().toLowerCase()
  if (normalized === 'scoped' && agent?.scopedChannelId) {
    return channels.find((ch) => ch.id === agent.scopedChannelId) ?? null
  }
  if (normalized === 'findings' || normalized === DEFAULT_CHANNEL_NAMES.findings) {
    return channels.find((ch) => ch.kind === 'findings') ?? null
  }
  if (
    normalized === 'dead-ends' ||
    normalized === 'dead_ends' ||
    normalized === DEFAULT_CHANNEL_NAMES.deadEnds
  ) {
    return channels.find((ch) => ch.kind === 'dead_ends') ?? null
  }
  if (normalized === 'global' || normalized === DEFAULT_CHANNEL_NAMES.global) {
    return channels.find((ch) => ch.kind === 'global') ?? null
  }
  if (normalized === 'root' || normalized === DEFAULT_CHANNEL_NAMES.rootScoped) {
    return channels.find((ch) => ch.name === DEFAULT_CHANNEL_NAMES.rootScoped) ?? null
  }

  return (
    channels.find(
      (ch) =>
        ch.id === rawChannel ||
        ch.name === rawChannel ||
        ch.name.toLowerCase() === normalized ||
        ch.name.toLowerCase() === `#${normalized}`,
    ) ?? null
  )
}

function readAgentLogTail(logPath: string, maxLines = 50): unknown[] {
  if (!existsSync(logPath)) {
    return []
  }
  try {
    const content = readFileSync(logPath, 'utf8')
    const lines = content
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    const slice = lines.slice(-maxLines)
    return slice.map((line) => {
      try {
        return JSON.parse(line) as unknown
      } catch {
        return { raw: line }
      }
    })
  } catch {
    return []
  }
}

function buildReportTreeNodes(
  agents: readonly AgentRecord[],
  proposals: readonly ProposalRecord[],
  direction: 'max' | 'min',
): ReportAgentNode[] {
  const bestByAgent = new Map<string, number>()
  for (const proposal of proposals) {
    if (proposal.verifierExitCode !== 0 || proposal.verifierScore === null) {
      continue
    }
    const existing = bestByAgent.get(proposal.agentId)
    if (
      existing === undefined ||
      (direction === 'min' ? proposal.verifierScore < existing : proposal.verifierScore > existing)
    ) {
      bestByAgent.set(proposal.agentId, proposal.verifierScore)
    }
  }
  return agents
    .filter((agent) => agent.role === 'worker')
    .map((agent) => ({
      id: agent.id,
      parentId: agent.parentId,
      depth: agent.depth,
      status: agent.status,
      profileName: agent.profileName,
      harness: agent.harness,
      model: agent.model,
      hypothesis: agent.hypothesis,
      score: bestByAgent.get(agent.id) ?? null,
    }))
}

function formatMessagesText(
  heading: string,
  messages: readonly MessageRecord[],
  emptyText = '(none)',
): string {
  if (messages.length === 0) {
    return `${heading}\n  ${emptyText}\n`
  }
  const rows = messages.map(
    (msg) => `  [#${String(msg.id)}] ${msg.senderLabel} (${msg.createdAt}): ${msg.body}`,
  )
  return `${heading}\n${rows.join('\n')}\n`
}

export function handleInspectCommand(
  command: ParsedInspectCommand,
  options: StatusInspectOptions = {},
): CommandOutput {
  const runDir = locateRunSafe(command.runId, options)
  if (runDir === null) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Run "${command.runId}" not found.\n`,
    }
  }

  const store = SprawlStore.openForRunDir(runDir, { readOnly: true })
  try {
    const run = store.getRun(command.runId)
    if (run === null) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Run "${command.runId}" not found in ${runDir.stateDbPath}.\n`,
      }
    }

    const summary = summarizeRun(store, runDir, run)
    const channels = store.getChannelsByRun(run.id)

    if (command.agentId !== undefined) {
      const agent = store.getAgent(command.agentId)
      if (agent === null || agent.runId !== run.id) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: `Agent "${command.agentId}" not found in run "${run.id}".\n`,
        }
      }

      let targetChannels = store.getSubscribedChannelsForAgent(agent.id)
      if (command.channel !== undefined) {
        const resolvedChannel = resolveChannelFilter(channels, command.channel, agent)
        if (resolvedChannel === null) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: `Channel "${command.channel}" not found in run "${run.id}". Available channels: ${channels.map((ch) => ch.name).join(', ')}\n`,
          }
        }
        targetChannels = [resolvedChannel]
      }

      const channelMessages = targetChannels.map((channel) => ({
        channel,
        messages: readAllChannelMessages(store, run.id, channel.id),
      }))
      const children = store.getAgentChildren(agent.id)
      const proposals = store.listProposals(run.id, { agentId: agent.id })
      const events = store.listEvents(run.id, { agentId: agent.id, limit: 100 })
      const logTail = readAgentLogTail(runDir.agentLogPath(agent.id))

      if (command.json) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(
            {
              run: summary,
              agent,
              children,
              proposals,
              channels: channelMessages,
              events,
              logTail,
            },
            null,
            2,
          )}\n`,
          stderr: '',
        }
      }

      const sections = [
        `Agent:      ${agent.id} (${agent.role}, ${agent.status})`,
        `Profile:    ${agent.profileName} [${agent.harness}${agent.model ? `/${agent.model}` : ''}]`,
        `Depth:      ${String(agent.depth)}${agent.parentId ? ` (parent: ${agent.parentId})` : ' (root)'}`,
        `Hypothesis: ${agent.hypothesis}`,
        `Angle:      ${agent.angle}`,
        `Workspace:  ${agent.workspacePath}`,
        `Usage:      turns=${String(agent.turnCount)} in=${String(agent.tokensIn)} out=${String(agent.tokensOut)} cost=$${agent.costUsd.toFixed(4)}`,
        `Proposals:  ${String(proposals.length)}`,
        `Children:   ${children.length > 0 ? children.map((c) => `${c.id} [${c.status}]`).join(', ') : '(none)'}`,
      ]
      for (const entry of channelMessages) {
        sections.push('')
        sections.push(
          formatMessagesText(`Channel ${entry.channel.name}:`, entry.messages).trimEnd(),
        )
      }
      return {
        exitCode: 0,
        stdout: `${sections.join('\n')}\n`,
        stderr: '',
      }
    }

    if (command.channel !== undefined) {
      const channel = resolveChannelFilter(channels, command.channel)
      if (channel === null) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: `Channel "${command.channel}" not found in run "${run.id}". Available channels: ${channels.map((ch) => ch.name).join(', ')}\n`,
        }
      }
      const messages = readAllChannelMessages(store, run.id, channel.id)

      if (command.json) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ run: summary, channel, messages }, null, 2)}\n`,
          stderr: '',
        }
      }

      return {
        exitCode: 0,
        stdout: formatMessagesText(
          `Run ${run.id} · Channel ${channel.name} (${channel.kind}):`,
          messages,
        ),
        stderr: '',
      }
    }

    const agents = store.listAgents(run.id)
    const proposals = store.listProposals(run.id)
    const events: EventRecord[] = store.listEvents(run.id, { limit: 100 })
    const winnerProposal =
      run.winnerProposalId !== null ? store.getProposal(run.winnerProposalId) : null
    const channelsWithMessages = channels.map((channel) => {
      const messages = readAllChannelMessages(store, run.id, channel.id)
      return {
        channel,
        messageCount: messages.length,
        messages,
      }
    })

    if (command.json) {
      return {
        exitCode: 0,
        stdout: `${JSON.stringify(
          {
            run: summary,
            agents,
            proposals,
            channels: channelsWithMessages,
            events,
          },
          null,
          2,
        )}\n`,
        stderr: '',
      }
    }

    const tree = renderAgentTree(
      buildReportTreeNodes(agents, proposals, run.verifyDirection ?? 'max'),
      winnerProposal?.agentId ?? null,
    )
    const findingsEntry = channelsWithMessages.find((entry) => entry.channel.kind === 'findings')
    const deadEndsEntry = channelsWithMessages.find((entry) => entry.channel.kind === 'dead_ends')

    const sections = [
      formatRunSummaryText(summary, winnerProposal).trimEnd(),
      '',
      'Agent Tree:',
      tree,
      '',
      formatMessagesText('#findings:', findingsEntry?.messages ?? []).trimEnd(),
      '',
      formatMessagesText('#dead-ends:', deadEndsEntry?.messages ?? []).trimEnd(),
    ]
    return {
      exitCode: 0,
      stdout: `${sections.join('\n')}\n`,
      stderr: '',
    }
  } finally {
    store.close()
  }
}
