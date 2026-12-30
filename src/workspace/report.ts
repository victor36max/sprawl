import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type {
  ReportAgentNode,
  ReportDeadEnd,
  ReportFinding,
  ReportWinner,
  SprawlReportInput,
} from '@/workspace/types'

const MAX_VERIFIER_OUTPUT_CHARS = 2_000

function computeDurationMs(input: SprawlReportInput): number {
  if (
    input.durationMs !== undefined &&
    Number.isFinite(input.durationMs) &&
    input.durationMs >= 0
  ) {
    return input.durationMs
  }
  const start = Date.parse(input.startedAt)
  const end = Date.parse(input.completedAt)
  if (!Number.isNaN(start) && !Number.isNaN(end) && end >= start) {
    return end - start
  }
  return 0
}

export function formatDuration(durationMs: number): string {
  const safeMs = Math.max(0, Math.round(durationMs))
  if (safeMs < 1_000) {
    return `${String(safeMs)}ms`
  }
  const totalSeconds = Math.floor(safeMs / 1_000)
  const hours = Math.floor(totalSeconds / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) {
    return `${String(hours)}h ${String(minutes)}m ${String(seconds)}s`
  }
  if (minutes > 0) {
    return `${String(minutes)}m ${String(seconds)}s`
  }
  return `${(safeMs / 1_000).toFixed(1)}s`
}

function formatNumber(value: number): string {
  return value.toLocaleString('en-US')
}

function formatUsd(costUsd: number): string {
  return `$${costUsd.toFixed(4)}`
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) {
    return trimmed
  }
  return `${trimmed.slice(0, maxChars)}\n... (truncated ${String(trimmed.length - maxChars)} chars)`
}

function formatProfileLabel(profileName: string, harness: string, model?: string | null): string {
  const base = model ? `${profileName} (${harness}/${model})` : `${profileName} (${harness})`
  return base
}

export function renderAgentTree(
  agents: readonly ReportAgentNode[],
  winnerAgentId?: string | null,
): string {
  if (agents.length === 0) {
    return '(no agents spawned)'
  }

  const byId = new Map<string, ReportAgentNode>()
  for (const agent of agents) {
    byId.set(agent.id, agent)
  }

  const childrenByParent = new Map<string | null, ReportAgentNode[]>()
  for (const agent of agents) {
    const parentKey = agent.parentId !== null && byId.has(agent.parentId) ? agent.parentId : null
    const existing = childrenByParent.get(parentKey)
    if (existing !== undefined) {
      existing.push(agent)
    } else {
      childrenByParent.set(parentKey, [agent])
    }
  }

  const lines: string[] = []
  const visited = new Set<string>()

  function formatNode(node: ReportAgentNode): string {
    const profile = node.model ? `${node.profileName}/${node.model}` : node.profileName
    const scorePart =
      node.score !== undefined && node.score !== null ? ` [score: ${String(node.score)}]` : ''
    const winnerPart = winnerAgentId === node.id ? ' ★ WINNER' : ''
    const hypothesis = collapseWhitespace(node.hypothesis)
    return `${node.id} [${node.status}] (${profile}) — ${hypothesis}${scorePart}${winnerPart}`
  }

  function visit(node: ReportAgentNode, prefix: string, isLast: boolean, isRoot: boolean): void {
    if (visited.has(node.id)) {
      return
    }
    visited.add(node.id)

    const connector = isRoot ? '' : isLast ? '└── ' : '├── '
    lines.push(`${prefix}${connector}${formatNode(node)}`)

    const children = childrenByParent.get(node.id) ?? []
    const nextPrefix = isRoot ? '' : `${prefix}${isLast ? '    ' : '│   '}`
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i]
      if (child !== undefined) {
        visit(child, nextPrefix, i === children.length - 1, false)
      }
    }
  }

  const roots = childrenByParent.get(null) ?? []
  for (let i = 0; i < roots.length; i += 1) {
    const root = roots[i]
    if (root !== undefined) {
      visit(root, '', i === roots.length - 1, true)
    }
  }

  // Fallback for any nodes stuck in a synthetic cycle so nothing is silently omitted.
  for (const agent of agents) {
    if (!visited.has(agent.id)) {
      visit(agent, '', true, true)
    }
  }

  return lines.join('\n')
}

function renderWinnerSection(winner: ReportWinner | null | undefined): string[] {
  if (winner === null || winner === undefined) {
    return ['## Winning Solution', '', '_No winning solution was selected before the run ended._']
  }

  const lines: string[] = [
    '## Winning Solution',
    '',
    `- **Agent ID:** \`${winner.agentId}\``,
    `- **Profile:** ${formatProfileLabel(winner.profileName, winner.harness, winner.model)}`,
    `- **Hypothesis:** ${collapseWhitespace(winner.hypothesis)}`,
  ]

  if (winner.angle) {
    lines.push(`- **Angle:** ${collapseWhitespace(winner.angle)}`)
  }
  if (winner.promotionTarget) {
    lines.push(`- **Promotion Target:** ${winner.promotionTarget}`)
  }
  if (winner.verifierMode) {
    const exitPart =
      winner.verifierExitCode !== undefined && winner.verifierExitCode !== null
        ? `exit code \`${String(winner.verifierExitCode)}\``
        : 'not run'
    const scorePart =
      winner.verifierScore !== undefined && winner.verifierScore !== null
        ? `, score \`${String(winner.verifierScore)}\`${winner.verifierDirection ? ` (${winner.verifierDirection})` : ''}`
        : ''
    lines.push(`- **Verifier (${winner.verifierMode}):** ${exitPart}${scorePart}`)
  }
  if (winner.criticVerdict) {
    lines.push(`- **Adversarial Critic:** \`${winner.criticVerdict}\``)
  }
  if (winner.humanDecision) {
    lines.push(`- **Human Gate:** \`${winner.humanDecision}\``)
  }

  lines.push('', '### Summary', '', winner.summary.trim())

  if (winner.criticFeedback && winner.criticFeedback.trim().length > 0) {
    lines.push('', '### Critic Notes', '', winner.criticFeedback.trim())
  }

  if (winner.verifierOutput && winner.verifierOutput.trim().length > 0) {
    lines.push(
      '',
      '### Verifier Output',
      '',
      '```text',
      truncateText(winner.verifierOutput, MAX_VERIFIER_OUTPUT_CHARS),
      '```',
    )
  }

  if (winner.artifacts && winner.artifacts.length > 0) {
    lines.push('', '### Exported Artifacts', '')
    for (const artifact of winner.artifacts) {
      lines.push(`- \`${artifact}\``)
    }
  }

  return lines
}

function renderMessageList(
  heading: string,
  emptyMessage: string,
  entries: readonly (ReportFinding | ReportDeadEnd)[],
): string[] {
  const lines = [heading, '']
  if (entries.length === 0) {
    lines.push(emptyMessage)
    return lines
  }
  for (const entry of entries) {
    const agentSuffix =
      entry.agentId && entry.agentId !== entry.senderLabel ? ` (\`${entry.agentId}\`)` : ''
    const timeSuffix = entry.createdAt ? ` · ${entry.createdAt}` : ''
    const body = entry.body.trim().replace(/\r?\n/g, '\n  ')
    lines.push(`- **${entry.senderLabel}**${agentSuffix}${timeSuffix}: ${body}`)
  }
  return lines
}

export function renderSprawlReport(input: SprawlReportInput): string {
  const durationMs = computeDurationMs(input)
  const totalTokens = input.totalTokensIn + input.totalTokensOut

  const summaryLines: string[] = [
    `# SPRAWL Report — \`${input.runId}\``,
    '',
    '## Run Summary',
    '',
    '| Field | Value |',
    '| :--- | :--- |',
    `| Run ID | \`${input.runId}\` |`,
    `| Status | \`${input.status}\` |`,
    `| Mode | \`${input.mode}\` |`,
    ...(input.workspaceMode !== undefined
      ? [`| Workspace Mode | \`${input.workspaceMode}\` |`]
      : []),
    `| Root Path | \`${input.rootPath}\` |`,
  ]

  if (input.baseCommit) {
    summaryLines.push(`| Base Commit | \`${input.baseCommit}\` |`)
  }

  summaryLines.push(
    `| Started | ${input.startedAt} |`,
    `| Completed | ${input.completedAt} |`,
    `| Duration | ${formatDuration(durationMs)} |`,
    `| Total Agents Spawned | ${String(input.totalAgents)} |`,
    `| Max Depth Reached | ${String(input.maxDepthReached)} |`,
    `| Tokens (In / Out / Total) | ${formatNumber(input.totalTokensIn)} / ${formatNumber(input.totalTokensOut)} / ${formatNumber(totalTokens)} |`,
    `| Estimated Cost | ${formatUsd(input.totalCostUsd)} |`,
    '',
    '### Problem Prompt',
    '',
    input.prompt.trim(),
  )

  const winnerLines = renderWinnerSection(input.winner)
  const findingsLines = renderMessageList(
    '## Key Findings (`#findings`)',
    '_No findings recorded._',
    input.findings,
  )
  const deadEndsLines = renderMessageList(
    '## Dead Ends & Pruned Branches (`#dead-ends`)',
    '_No dead ends recorded._',
    input.deadEnds,
  )
  const treeLines = [
    '## Agent Tree Overview',
    '',
    '```text',
    renderAgentTree(input.agents, input.winner?.agentId),
    '```',
  ]

  const sections = [
    summaryLines.join('\n'),
    winnerLines.join('\n'),
    findingsLines.join('\n'),
    deadEndsLines.join('\n'),
    treeLines.join('\n'),
  ]

  return `${sections.join('\n\n')}\n`
}

export async function writeSprawlReport(
  filePath: string,
  input: SprawlReportInput,
): Promise<string> {
  const markdown = renderSprawlReport(input)
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, markdown, 'utf8')
  return markdown
}
