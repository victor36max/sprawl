import type { ConfigScope, ThemeMode } from '@/config/index'
import type { LiveGuardrailUpdate, LiveSettingsState } from './settings-overlay'

export type RunMode = 'repo' | 'non-repo'

export type RunStatus =
  | 'booting'
  | 'running'
  | 'paused_human'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type VerifyMode = 'pass-fail' | 'numeric' | 'open-ended'

export type AgentStatus =
  | 'queued'
  | 'running'
  | 'sleeping'
  | 'pruned'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type InspectorTab = 'channel' | 'findings' | 'dead-ends' | 'stream' | 'result'

export type NarrowPane = 'tree' | InspectorTab

export type ViewportBreakpoint = 'wide' | 'medium' | 'narrow'

export type HatchState = 'queued' | 'sleeping' | 'running' | 'leading' | 'conflict'

export type PromotionMode = 'branch' | 'patch' | 'export'

export interface AgentNodeView {
  readonly id: string
  readonly parentId: string | null
  readonly depth: number
  readonly hypothesis: string
  readonly angle?: string
  readonly harness: string
  readonly profileName?: string
  readonly status: AgentStatus
  readonly isLeading?: boolean
  readonly isStalled?: boolean
  readonly stallSpawnCount?: number
  readonly deltaLabel?: string
  readonly score?: number
  readonly ageLabel: string
  readonly errorReason?: string
  readonly scopedChannelId?: string
  readonly scopedChannelName?: string
}

export interface ChannelMessageView {
  readonly id: number
  readonly channelKind: 'scoped' | 'findings' | 'dead_ends' | 'global'
  readonly channelId?: string
  readonly agentId?: string | null
  readonly senderLabel: string
  readonly harness?: string
  readonly badge?: string
  readonly statusTag?: string
  readonly highlighted?: boolean
  readonly isConflict?: boolean
  readonly title?: string
  readonly body: string
  readonly createdAt: string
  readonly ageLabel?: string
}

export type StreamEventKind = 'assistant_text' | 'tool_call' | 'tool_result' | 'error' | 'system'

export interface StreamEntryView {
  readonly id: string
  readonly agentId: string
  readonly timestamp: string
  readonly kind: 'output' | 'tool' | 'error' | 'system'
  readonly text: string
  readonly eventKind?: StreamEventKind
  readonly toolCallId?: string
  readonly toolName?: string
  readonly toolArgs?: unknown
  readonly toolSummary?: string
  readonly toolOutput?: string
  readonly toolOutputIsJson?: boolean
  readonly isError?: boolean
  readonly turnNumber?: number
}

export interface ScorePointView {
  readonly label: string
  readonly score: number
  readonly deltaLabel?: string
  readonly agentId?: string
}

export interface RepoDiffStatsView {
  readonly filesChanged: number
  readonly insertions: number
  readonly deletions: number
  readonly files?: readonly string[]
}

export interface HumanGateProposalView {
  readonly proposalId: string
  readonly agentId: string
  readonly harness: string
  readonly summary: string
  readonly depth?: number
  readonly isRootSynthesis?: boolean
  readonly activeSiblingCount?: number
  readonly activeOtherAgentCount?: number
  readonly deltaLabel?: string
  readonly criticVerdict: 'pending' | 'approved' | 'rejected'
  readonly criticNotes: string
  readonly diffStats?: RepoDiffStatsView
  readonly artifacts?: readonly string[]
  readonly keyFindings?: readonly string[]
}

export interface UrgencyBannerView {
  readonly kind: 'human_gate' | 'critical_stall'
  readonly agentId: string
  readonly summary: string
  readonly actionsHint?: string
}

export interface CompletionSummaryView {
  readonly outcome: 'completed' | 'paused' | 'failed' | 'cancelled'
  readonly winnerAgentId?: string
  readonly winnerHarness?: string
  readonly winnerProfile?: string
  readonly winnerHypothesis?: string
  readonly winnerProposalId?: string
  readonly winnerSummary?: string
  readonly criticVerdict?: 'pending' | 'approved' | 'rejected'
  readonly criticFeedback?: string
  readonly verifierScore?: number
  readonly verifierDirection?: 'max' | 'min'
  readonly diffStats?: RepoDiffStatsView
  readonly artifacts?: readonly string[]
  readonly promotionTarget?: string
  readonly reportPath?: string
  readonly resumeCommand: string
  readonly message?: string
}

export interface ExposureState {
  readonly runId: string
  readonly mode: RunMode
  readonly status: RunStatus
  readonly verifyMode: VerifyMode
  readonly branchFactor: number
  readonly activeSlots: number
  readonly maxConcurrent: number
  readonly totalNodes: number
  readonly maxAgents: number
  readonly currentDepth: number
  readonly maxDepth: number
  readonly stopDelta?: string | undefined
  readonly elapsedLabel: string
  readonly capsReached?: boolean
  readonly agents: readonly AgentNodeView[]
  readonly channelMessages: readonly ChannelMessageView[]
  readonly findings: readonly ChannelMessageView[]
  readonly deadEnds: readonly ChannelMessageView[]
  readonly streamEntries: readonly StreamEntryView[]
  readonly scoreTrajectory?: readonly ScorePointView[]
  readonly urgency?: UrgencyBannerView | null
  readonly pendingGate?: HumanGateProposalView | null
  readonly completion?: CompletionSummaryView | null
  readonly settings?: LiveSettingsState
  readonly readOnly?: boolean
  readonly canReturnToLauncher?: boolean
}

export type SteerTarget =
  | { readonly scope: 'global' }
  | { readonly scope: 'agent'; readonly agentId: string }

export type SteerDockMode = 'steer' | 'follow-up'

export interface ExposureActions {
  readonly onSteer?: (target: SteerTarget, message: string) => void | Promise<void>
  readonly onFollowUp?: (message: string) => void | Promise<void>
  readonly onPrune?: (agentId: string, descendantCount: number) => void | Promise<void>
  readonly onExpand?: (agentId: string) => void | Promise<void>
  readonly onAcceptGate?: (proposalId: string, promotionMode: PromotionMode) => void | Promise<void>
  readonly onSteerGate?: (proposalId: string, feedback: string) => void | Promise<void>
  readonly onExpandGate?: (proposalId: string) => void | Promise<void>
  readonly onAcceptBest?: () => void | Promise<void>
  readonly onUpdateGuardrails?: (patch: LiveGuardrailUpdate) => void | Promise<void>
  readonly onPersistTheme?: (theme: ThemeMode) => string | void | Promise<string | void>
  readonly onSaveDefaults?: (
    scope: ConfigScope,
    guardrails: {
      readonly maxConcurrent: number
      readonly maxAgents: number
      readonly maxTimeMs?: number
      readonly maxCost?: number
      readonly theme?: ThemeMode
    },
  ) => string | void | Promise<string | void>
  readonly onPauseOrQuit?: (reason: 'user_quit' | 'sigint') => void | Promise<void>
  readonly onReturnToLauncher?: () => void | Promise<void>
}

export interface FlattenedTreeRow {
  readonly agent: AgentNodeView
  readonly prefix: string
  readonly hatchState: HatchState
  readonly isDimmed: boolean
  readonly isStruck: boolean
  readonly descendantCount: number
}

export const WIDE_BREAKPOINT = 110
export const MEDIUM_BREAKPOINT = 80
export const PROSE_MAX_MEASURE = 72

export function resolveViewportBreakpoint(width: number): ViewportBreakpoint {
  if (width >= WIDE_BREAKPOINT) {
    return 'wide'
  }
  if (width >= MEDIUM_BREAKPOINT) {
    return 'medium'
  }
  return 'narrow'
}

export function resolveHatchState(agent: AgentNodeView): HatchState {
  if (agent.status === 'pruned' || agent.status === 'failed' || agent.status === 'cancelled') {
    return 'conflict'
  }
  if (agent.status === 'completed') {
    return 'leading'
  }
  if (agent.isStalled) {
    return agent.status === 'sleeping' ? 'sleeping' : 'conflict'
  }
  if (agent.isLeading) {
    return 'leading'
  }
  if (agent.status === 'running') {
    return 'running'
  }
  if (agent.status === 'sleeping') {
    return 'sleeping'
  }
  return 'queued'
}

export function isCapsReached(state: ExposureState): boolean {
  if (state.capsReached === true) {
    return true
  }
  return state.totalNodes >= state.maxAgents || state.currentDepth >= state.maxDepth
}

export function buildTreeRows(agents: readonly AgentNodeView[]): FlattenedTreeRow[] {
  const byId = new Map<string, AgentNodeView>()
  const childrenByParent = new Map<string | null, AgentNodeView[]>()

  for (const agent of agents) {
    byId.set(agent.id, agent)
  }

  for (const agent of agents) {
    const effectiveParent =
      agent.parentId !== null && byId.has(agent.parentId) ? agent.parentId : null
    const list = childrenByParent.get(effectiveParent)
    if (list) {
      list.push(agent)
    } else {
      childrenByParent.set(effectiveParent, [agent])
    }
  }

  const descendantCountMemo = new Map<string, number>()
  const countDescendants = (agentId: string, active: Set<string>): number => {
    const cached = descendantCountMemo.get(agentId)
    if (cached !== undefined) {
      return cached
    }
    const children = childrenByParent.get(agentId)
    if (!children || children.length === 0) {
      descendantCountMemo.set(agentId, 0)
      return 0
    }
    active.add(agentId)
    let total = 0
    for (const child of children) {
      if (!active.has(child.id)) {
        total += 1 + countDescendants(child.id, active)
      }
    }
    active.delete(agentId)
    descendantCountMemo.set(agentId, total)
    return total
  }

  const rows: FlattenedTreeRow[] = []
  const visited = new Set<string>()

  const visit = (
    nodes: readonly AgentNodeView[],
    ancestorPrefix: string,
    isRootLevel: boolean,
  ): void => {
    for (let index = 0; index < nodes.length; index++) {
      const agent = nodes[index]
      if (!agent || visited.has(agent.id)) {
        continue
      }
      visited.add(agent.id)
      const isLast = index === nodes.length - 1
      const prefix = isRootLevel ? '' : `${ancestorPrefix}${isLast ? '╰─ ' : '├─ '}`
      const hatchState = resolveHatchState(agent)
      const isStruck = agent.status === 'pruned' || agent.status === 'cancelled'
      const isDimmed = isStruck || agent.status === 'failed'

      rows.push({
        agent,
        prefix,
        hatchState,
        isDimmed,
        isStruck,
        descendantCount: countDescendants(agent.id, new Set<string>()),
      })

      const children = childrenByParent.get(agent.id)
      if (children && children.length > 0) {
        const nextPrefix = isRootLevel ? '  ' : `${ancestorPrefix}${isLast ? '   ' : '│  '}`
        visit(children, nextPrefix, false)
      }
    }
  }

  const roots = childrenByParent.get(null) ?? []
  visit(roots, '', true)
  return rows
}

const SPARKLINE_BARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const

export function buildScoreSparkline(points: readonly ScorePointView[]): string {
  if (points.length === 0) {
    return ''
  }
  const scores = points.map((point) => point.score)
  const minScore = Math.min(...scores)
  const maxScore = Math.max(...scores)
  const span = maxScore - minScore

  const bars = points
    .map((point) => {
      if (span <= 0) {
        return SPARKLINE_BARS[Math.floor(SPARKLINE_BARS.length / 2)] ?? '▄'
      }
      const ratio = (point.score - minScore) / span
      const index = Math.min(
        SPARKLINE_BARS.length - 1,
        Math.max(0, Math.round(ratio * (SPARKLINE_BARS.length - 1))),
      )
      return SPARKLINE_BARS[index] ?? '▄'
    })
    .join('')

  const first = points[0]
  const last = points[points.length - 1]
  if (!first || !last) {
    return bars
  }
  const rangeLabel = first.label === last.label ? first.label : `${first.label}→${last.label}`
  const tailDelta = last.deltaLabel ? ` ${last.deltaLabel}` : ''
  return `${bars} ${rangeLabel}${tailDelta}`
}

export function isTerminalRunStatus(status: ExposureState['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

export function isTerminalAgentStatus(status: AgentStatus): boolean {
  return (
    status === 'completed' || status === 'pruned' || status === 'failed' || status === 'cancelled'
  )
}

export function hasResultTab(state: ExposureState): boolean {
  return (
    isTerminalRunStatus(state.status) ||
    (state.completion !== undefined && state.completion !== null)
  )
}

export function canSteerRun(state: ExposureState): boolean {
  if (state.readOnly === true) {
    return false
  }
  return state.status === 'running' || state.status === 'paused_human' || state.status === 'booting'
}

export function canFollowUpRun(state: ExposureState): boolean {
  if (state.readOnly === true) {
    return false
  }
  return isTerminalRunStatus(state.status)
}

export function canReturnToLauncher(state: ExposureState): boolean {
  if (state.readOnly === true) {
    return false
  }
  return state.canReturnToLauncher === true
}

export function canPruneAgent(state: ExposureState, agent: AgentNodeView | undefined): boolean {
  if (state.readOnly === true || !agent) {
    return false
  }
  if (isTerminalRunStatus(state.status)) {
    return false
  }
  return agent.status === 'queued' || agent.status === 'running' || agent.status === 'sleeping'
}

export function canExpandAgent(state: ExposureState, agent: AgentNodeView | undefined): boolean {
  if (state.readOnly === true || !agent) {
    return false
  }
  if (isTerminalRunStatus(state.status)) {
    return false
  }
  if (state.capsReached === true) {
    return false
  }
  if (agent.depth + 1 > state.maxDepth) {
    return false
  }
  if (state.totalNodes >= state.maxAgents) {
    return false
  }
  return agent.status === 'running' || agent.status === 'sleeping' || agent.status === 'queued'
}

export function canOpenGate(state: ExposureState): boolean {
  if (state.readOnly === true) {
    return false
  }
  if (isTerminalRunStatus(state.status)) {
    return false
  }
  return state.pendingGate !== undefined && state.pendingGate !== null
}

export function canAcceptBest(state: ExposureState): boolean {
  if (state.readOnly === true) {
    return false
  }
  if (canOpenGate(state)) {
    return false
  }
  if (isTerminalRunStatus(state.status)) {
    return false
  }
  return state.verifyMode === 'numeric' && state.agents.some((agent) => agent.isLeading)
}

export function formatCompletionBanner(state: ExposureState): string {
  const completion = state.completion
  const resumeCmd = completion?.resumeCommand ?? `sprawl resume ${state.runId}`
  if (!completion) {
    return `Run ${state.runId} paused. Resume with: ${resumeCmd}`
  }

  const lines: string[] = []
  switch (completion.outcome) {
    case 'completed': {
      lines.push(
        `SPRAWL COMPLETE · ${state.runId}${completion.winnerAgentId ? ` (winner: ${completion.winnerAgentId})` : ''}`,
      )
      if (completion.winnerSummary) {
        lines.push(`Solution: ${completion.winnerSummary}`)
      }
      if (completion.promotionTarget) {
        lines.push(`Promoted: ${completion.promotionTarget}`)
      }
      if (completion.reportPath) {
        lines.push(`Report:   ${completion.reportPath}`)
      }
      break
    }
    case 'paused': {
      lines.push(`SPRAWL PAUSED · ${state.runId}`)
      if (completion.message) {
        lines.push(completion.message)
      }
      lines.push(`Resume: ${resumeCmd}`)
      break
    }
    case 'failed': {
      lines.push(`SPRAWL FAILED · ${state.runId}`)
      if (completion.message) {
        lines.push(completion.message)
      }
      lines.push(`Resume: ${resumeCmd}`)
      break
    }
    case 'cancelled': {
      lines.push(`SPRAWL CANCELLED · ${state.runId}`)
      if (completion.message) {
        lines.push(completion.message)
      }
      lines.push(`Resume: ${resumeCmd}`)
      break
    }
  }
  return lines.join('\n')
}
