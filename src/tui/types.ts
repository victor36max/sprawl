import type { ConfigScope, ThemeMode } from '@/config/index'
import type { AgentSpecialization } from '@/store/types'
import type { DiffPeekData, DiffPeekRequest, DiffPeekWorkspaceMode } from './diff-overlay'
import type { LiveGuardrailUpdate, LiveSettingsState } from './settings-overlay'

export type { AgentSpecialization }

export type RunMode = 'repo' | 'non-repo'

export type RunStatus =
  | 'booting'
  | 'running'
  | 'paused_human'
  | 'completed'
  | 'failed'
  | 'cancelled'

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

export interface AgentLiveActivityView {
  readonly phase: 'thinking' | 'tool'
  readonly toolName?: string
  readonly toolTarget?: string
  readonly phaseStartedAtMs?: number
  readonly runningSinceMs?: number
}

export interface RunUsageView {
  readonly tokensIn: number
  readonly tokensOut: number
  readonly totalTokens: number
  readonly costUsd: number
}

export interface AgentNodeView {
  readonly id: string
  readonly parentId: string | null
  readonly depth: number
  readonly specialization?: AgentSpecialization
  readonly turnBudget?: number
  readonly hypothesis: string
  readonly angle?: string
  readonly harness: string
  readonly profileName?: string
  readonly supportsLiveSteer?: boolean
  readonly status: AgentStatus
  readonly isLeading?: boolean
  readonly isStalled?: boolean
  readonly stallSpawnCount?: number
  readonly ageLabel: string
  readonly tokensIn?: number
  readonly tokensOut?: number
  readonly totalTokens?: number
  readonly costUsd?: number
  readonly errorReason?: string
  readonly scopedChannelId?: string
  readonly scopedChannelName?: string
  readonly liveActivity?: AgentLiveActivityView
  readonly unreadMentions?: number
  readonly needsInput?: boolean
}

export type LeadWaitingReason =
  | 'conversational_reply'
  | 'deliverable_ready'
  | 'interrupted'
  | 'stopped_all'
  | 'user_question'

export type ChatEntryKind =
  | 'human'
  | 'lead_reply'
  | 'milestone'
  | 'deliverable'
  | 'deliverable_failed'
  | 'user_question'
  | 'message'

export interface UserQuestionOptionView {
  readonly label: string
  readonly description?: string
}

export type UserQuestionCardStatus = 'pending' | 'answered' | 'auto_proceeded' | 'dismissed'

export interface UserQuestionCardView {
  readonly id: string
  readonly agentId: string
  readonly question: string
  readonly context?: string
  readonly options?: readonly UserQuestionOptionView[]
  readonly status: UserQuestionCardStatus
  readonly answer?: string
  readonly createdAt: string
  readonly answeredAt?: string
}

export type StoryBeatKind =
  | 'cohort_spawned'
  | 'dead_end_logged'
  | 'falsifier_event'
  | 'human_whiteboard'
  | 'human_tree_nudge'
  | 'elite_or_composed'
  | 'phase_or_deliverable'

export type StoryBeatTarget =
  | { readonly kind: 'tab'; readonly tab: InspectorTab; readonly agentId?: string }
  | { readonly kind: 'agent'; readonly agentId: string; readonly tab?: InspectorTab }

export interface StoryBeatView {
  readonly kind: StoryBeatKind
  readonly glyph: string
  readonly text: string
  readonly coalesceKey?: string
  readonly repeatCount?: number
  readonly target?: StoryBeatTarget
}

export type HumanDeliveryBadge = 'steered' | 'queued' | 'woke' | 'sent'

export interface DeliverableCardView {
  readonly proposalId: string
  readonly checkpointNumber?: number
  readonly summary: string
  readonly promotedFrom?: string
  readonly promotionTarget?: string
  readonly diffStats?: RepoDiffStatsView
  readonly reportPath?: string
  readonly artifacts?: readonly string[]
}

export interface DeadEndDetailsView {
  readonly hypothesis?: string
  readonly rootCause: string
  readonly evidence?: string
  readonly reopenIf?: string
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
  readonly isCheckpoint?: boolean
  readonly supersedesUpToMessageId?: number
  readonly title?: string
  readonly body: string
  readonly createdAt: string
  readonly ageLabel?: string
  readonly chatKind?: ChatEntryKind
  readonly targetAgentId?: string | null
  readonly deliveryStatus?: HumanDeliveryBadge
  readonly clockTime?: string
  readonly deliverable?: DeliverableCardView
  readonly userQuestion?: UserQuestionCardView
  readonly storyBeat?: StoryBeatView
  readonly mentions?: readonly string[]
  readonly deadEnd?: DeadEndDetailsView
}

export type StreamEventKind = 'assistant_text' | 'tool_call' | 'tool_result' | 'error' | 'system'

export interface StreamEntryView {
  readonly id: string
  readonly agentId: string
  readonly timestamp: string
  readonly timestampMs?: number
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

export interface RepoDiffStatsView {
  readonly filesChanged: number
  readonly insertions: number
  readonly deletions: number
  readonly files?: readonly string[]
}

export interface UrgencyBannerView {
  readonly kind: 'critical_stall'
  readonly agentId: string
  readonly summary: string
  readonly actionsHint?: string
}

export interface UpdateNoticeView {
  readonly kind: 'staged' | 'available'
  readonly version: string
}

export function areUpdateNoticesEqual(
  a: UpdateNoticeView | null | undefined,
  b: UpdateNoticeView | null | undefined,
): boolean {
  return (a?.kind ?? null) === (b?.kind ?? null) && (a?.version ?? null) === (b?.version ?? null)
}

export interface CompletionSummaryView {
  readonly outcome: 'completed' | 'paused' | 'failed' | 'cancelled'
  readonly winnerAgentId?: string
  readonly winnerHarness?: string
  readonly winnerProfile?: string
  readonly winnerHypothesis?: string
  readonly winnerProposalId?: string
  readonly winnerSummary?: string
  readonly promotedFrom?: string
  readonly composedFrom?: readonly string[]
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
  readonly branchFactor: number
  readonly activeSlots: number
  readonly maxConcurrent: number
  readonly totalNodes: number
  readonly liveNodes?: number
  readonly maxAgents: number
  readonly currentDepth: number
  readonly maxDepth: number
  readonly elapsedLabel: string
  readonly usage?: RunUsageView
  readonly capsReached?: boolean
  readonly agents: readonly AgentNodeView[]
  readonly channelMessages: readonly ChannelMessageView[]
  readonly findings: readonly ChannelMessageView[]
  readonly deadEnds: readonly ChannelMessageView[]
  readonly streamEntries: readonly StreamEntryView[]
  readonly urgency?: UrgencyBannerView | null
  readonly completion?: CompletionSummaryView | null
  readonly leadWaitingReason?: LeadWaitingReason | null
  readonly pendingQuestion?: UserQuestionCardView | null
  readonly workspaceMode?: DiffPeekWorkspaceMode
  readonly settings?: LiveSettingsState
  readonly readOnly?: boolean
  readonly canReturnToLauncher?: boolean
  readonly canInspectDiff?: boolean
  readonly updateNotice?: UpdateNoticeView | null
}

export type FocusMode = 'composer' | 'nav'

export interface UserQuestionOptionSelection {
  readonly questionId: string
  readonly optionIndex: number
  readonly label: string
}

export type ComposerWhiteboardCommand = 'dead_end' | 'finding'

export interface ComposerSubmitPayload {
  readonly targetAgentId: string | null
  readonly message: string
  readonly rawInput: string
  readonly questionSelection?: UserQuestionOptionSelection
  readonly command?: ComposerWhiteboardCommand
}

export type SteerTarget =
  | { readonly scope: 'global' }
  | { readonly scope: 'agent'; readonly agentId: string }

export type SteerDockMode = 'steer' | 'follow-up'

export interface ExposureActions {
  readonly onSendMessage?: (payload: ComposerSubmitPayload) => void | Promise<void>
  readonly onPostWhiteboardNote?: (
    kind: ComposerWhiteboardCommand,
    message: string,
  ) => void | Promise<void>
  readonly onInterruptLead?: () => void | Promise<void>
  readonly onStopAllActive?: () => void | Promise<void>
  readonly onSteer?: (target: SteerTarget, message: string) => void | Promise<void>
  readonly onFollowUp?: (message: string) => void | Promise<void>
  readonly onPrune?: (
    agentId: string,
    descendantCount: number,
    reason?: string,
  ) => void | Promise<void>
  readonly onChallenge?: (agentId: string) => void | Promise<void>
  readonly onFavor?: (agentId: string) => void | Promise<void>
  readonly onExpand?: (agentId: string) => void | Promise<void>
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
  readonly onInspectDiff?: (request: DiffPeekRequest) => DiffPeekData | Promise<DiffPeekData>
  readonly onPauseOrQuit?: (reason: 'user_quit' | 'sigint') => void | Promise<void>
  readonly onReturnToLauncher?: () => void | Promise<void>
  readonly onReloadUpdate?: () => void | Promise<void>
}

export interface FlattenedTreeRow {
  readonly agent: AgentNodeView
  readonly prefix: string
  readonly hatchState: HatchState
  readonly isDimmed: boolean
  readonly isStruck: boolean
  readonly descendantCount: number
}

export interface TreeRowsView {
  readonly rows: readonly FlattenedTreeRow[]
  readonly hiddenFinishedCount: number
  readonly collapsibleFinishedCount: number
  readonly hiddenAgentIds: ReadonlySet<string>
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

export function getLiveNodeCount(state: ExposureState): number {
  return state.liveNodes ?? state.totalNodes
}

export function isCapsReached(state: ExposureState): boolean {
  if (state.capsReached === true) {
    return true
  }
  return getLiveNodeCount(state) >= state.maxAgents || state.currentDepth >= state.maxDepth
}

export function shouldDefaultShowFinishedTree(
  state: Pick<ExposureState, 'status' | 'readOnly'>,
): boolean {
  return state.readOnly === true || isTerminalRunStatus(state.status)
}

export function resolveShowFinishedAgents(
  state: Pick<ExposureState, 'status' | 'readOnly'>,
  override: boolean | undefined,
): boolean {
  return override ?? shouldDefaultShowFinishedTree(state)
}

export function resolveVisibleSelectedAgentId(
  state: Pick<ExposureState, 'agents'>,
  selectedAgentId: string | undefined,
  treeView: TreeRowsView,
): string | undefined {
  if (treeView.rows.length === 0) {
    return undefined
  }
  if (
    selectedAgentId !== undefined &&
    treeView.rows.some((row) => row.agent.id === selectedAgentId)
  ) {
    return selectedAgentId
  }
  if (selectedAgentId !== undefined) {
    const selectedAgent = state.agents.find((agent) => agent.id === selectedAgentId)
    if (selectedAgent !== undefined) {
      const visibleIds = new Set(treeView.rows.map((row) => row.agent.id))
      const visibleLiveIds = new Set(
        treeView.rows
          .filter((row) => !isTerminalAgentStatus(row.agent.status))
          .map((row) => row.agent.id),
      )
      const siblings = state.agents.filter((agent) => agent.parentId === selectedAgent.parentId)
      const selectedIdx = siblings.findIndex((agent) => agent.id === selectedAgentId)
      if (selectedIdx !== -1) {
        for (let offset = 1; offset < siblings.length; offset++) {
          const nextSibling = siblings[selectedIdx + offset]
          if (nextSibling && visibleLiveIds.has(nextSibling.id)) {
            return nextSibling.id
          }
          const prevSibling = siblings[selectedIdx - offset]
          if (prevSibling && visibleLiveIds.has(prevSibling.id)) {
            return prevSibling.id
          }
        }
      }
      if (visibleIds.has('a0')) {
        return 'a0'
      }
      const byId = new Map(state.agents.map((agent) => [agent.id, agent]))
      const seenAncestors = new Set<string>([selectedAgent.id])
      let cursor = selectedAgent.parentId
      while (cursor !== null && !seenAncestors.has(cursor)) {
        seenAncestors.add(cursor)
        if (visibleIds.has(cursor)) {
          return cursor
        }
        cursor = byId.get(cursor)?.parentId ?? null
      }
    }
  }
  const leading = treeView.rows.find((row) => row.agent.isLeading)
  return leading?.agent.id ?? treeView.rows[0]?.agent.id
}

export function buildVisibleTreeRows(
  agents: readonly AgentNodeView[],
  options: { readonly hideFinished?: boolean } = {},
): TreeRowsView {
  const hideFinished = options.hideFinished === true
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

  const hasLiveMemo = new Map<string, boolean>()
  const hasLiveInSubtree = (agentId: string, active: Set<string>): boolean => {
    const cached = hasLiveMemo.get(agentId)
    if (cached !== undefined) {
      return cached
    }
    const agent = byId.get(agentId)
    if (!agent) {
      return false
    }
    if (!isTerminalAgentStatus(agent.status)) {
      hasLiveMemo.set(agentId, true)
      return true
    }
    const children = childrenByParent.get(agentId)
    if (!children || children.length === 0) {
      hasLiveMemo.set(agentId, false)
      return false
    }
    active.add(agentId)
    let hasLive = false
    for (const child of children) {
      if (!active.has(child.id) && hasLiveInSubtree(child.id, active)) {
        hasLive = true
        break
      }
    }
    active.delete(agentId)
    hasLiveMemo.set(agentId, hasLive)
    return hasLive
  }

  const isHideableFinishedChild = (agent: AgentNodeView): boolean => {
    if (agent.id === 'a0') {
      return false
    }
    const hasParent = agent.parentId !== null && byId.has(agent.parentId)
    if (agent.depth <= 0 && !hasParent) {
      return false
    }
    if (!isTerminalAgentStatus(agent.status)) {
      return false
    }
    return !hasLiveInSubtree(agent.id, new Set<string>())
  }

  const collapsibleIds = new Set<string>()
  const countedVisited = new Set<string>()
  const collectCollapsible = (nodes: readonly AgentNodeView[]): void => {
    for (const agent of nodes) {
      if (countedVisited.has(agent.id)) {
        continue
      }
      countedVisited.add(agent.id)
      if (isHideableFinishedChild(agent)) {
        collapsibleIds.add(agent.id)
      }
      const children = childrenByParent.get(agent.id)
      if (children && children.length > 0) {
        collectCollapsible(children)
      }
    }
  }

  const roots = childrenByParent.get(null) ?? []
  collectCollapsible(roots)

  const hiddenAgentIds: ReadonlySet<string> = hideFinished ? collapsibleIds : new Set<string>()
  const rows: FlattenedTreeRow[] = []
  const visited = new Set<string>()

  const visit = (
    nodes: readonly AgentNodeView[],
    ancestorPrefix: string,
    isRootLevel: boolean,
  ): void => {
    const visibleNodes = hideFinished ? nodes.filter((node) => !hiddenAgentIds.has(node.id)) : nodes
    for (let index = 0; index < visibleNodes.length; index++) {
      const agent = visibleNodes[index]
      if (!agent || visited.has(agent.id)) {
        continue
      }
      visited.add(agent.id)
      const isLast = index === visibleNodes.length - 1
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

  visit(roots, '', true)
  return {
    rows,
    hiddenFinishedCount: hiddenAgentIds.size,
    collapsibleFinishedCount: collapsibleIds.size,
    hiddenAgentIds,
  }
}

export function buildTreeRows(agents: readonly AgentNodeView[]): FlattenedTreeRow[] {
  return [...buildVisibleTreeRows(agents, { hideFinished: false }).rows]
}

export function isTerminalRunStatus(status: ExposureState['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

export function hasActivePendingQuestion(state: ExposureState): boolean {
  if (isTerminalRunStatus(state.status)) {
    return false
  }
  return state.pendingQuestion != null || state.leadWaitingReason === 'user_question'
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

export function canShowDeliverableDiffChip(state: ExposureState): boolean {
  const completion = state.completion
  if (!completion) {
    return false
  }
  if (
    state.canInspectDiff === false ||
    state.workspaceMode === 'shared' ||
    state.settings?.workspaceMode === 'shared'
  ) {
    return false
  }
  if (completion.diffStats !== undefined) {
    return completion.diffStats.filesChanged > 0
  }
  if (completion.artifacts !== undefined && completion.artifacts.length > 0) {
    return true
  }
  return (
    state.canInspectDiff === true &&
    (completion.promotedFrom !== undefined || completion.winnerAgentId !== undefined)
  )
}

export function canShowBranchDiffChip(
  state: ExposureState,
  selectedAgent: AgentNodeView | undefined,
): boolean {
  if (
    state.canInspectDiff === false ||
    state.workspaceMode === 'shared' ||
    state.settings?.workspaceMode === 'shared'
  ) {
    return false
  }
  if (canShowDeliverableDiffChip(state)) {
    return true
  }
  return state.canInspectDiff === true && selectedAgent !== undefined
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

function isEligibleNonLeadNudgeTarget(
  state: ExposureState,
  agent: AgentNodeView | undefined,
): boolean {
  if (state.readOnly === true || !agent) {
    return false
  }
  if (isTerminalRunStatus(state.status)) {
    return false
  }
  if (agent.id === 'a0') {
    return false
  }
  if (agent.status === 'pruned' || agent.status === 'failed' || agent.status === 'cancelled') {
    return false
  }
  if (agent.specialization === 'falsifier') {
    return false
  }
  return true
}

export function isChallengeBudgetExhausted(
  state: ExposureState,
  agent: AgentNodeView | undefined,
): boolean {
  if (!isEligibleNonLeadNudgeTarget(state, agent)) {
    return false
  }
  return getLiveNodeCount(state) >= state.maxAgents
}

export function canChallengeAgent(state: ExposureState, agent: AgentNodeView | undefined): boolean {
  if (!isEligibleNonLeadNudgeTarget(state, agent)) {
    return false
  }
  return getLiveNodeCount(state) < state.maxAgents
}

export function canFavorAgent(state: ExposureState, agent: AgentNodeView | undefined): boolean {
  return isEligibleNonLeadNudgeTarget(state, agent)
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
  if (getLiveNodeCount(state) >= state.maxAgents) {
    return false
  }
  if (agent.specialization === 'falsifier') {
    return false
  }
  return agent.status === 'running' || agent.status === 'sleeping' || agent.status === 'queued'
}

export function formatCompactTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return '0'
  }
  const rounded = Math.round(tokens)
  if (rounded < 1_000) {
    return String(rounded)
  }
  if (rounded < 10_000) {
    const tenthsK = Math.round(rounded / 100) / 10
    if (tenthsK >= 10) {
      return '10k'
    }
    return `${String(tenthsK)}k`
  }
  if (rounded < 1_000_000) {
    const wholeK = Math.round(rounded / 1_000)
    if (wholeK >= 1_000) {
      return '1M'
    }
    return `${String(wholeK)}k`
  }
  const millions = rounded / 1_000_000
  const formatted =
    millions >= 10
      ? millions.toFixed(1).replace(/\.0$/, '')
      : millions.toFixed(2).replace(/\.?0+$/, '')
  return `${formatted}M`
}

export function formatUsdCost(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd <= 0) {
    return '$0.00'
  }
  if (costUsd < 0.001) {
    return '$<0.001'
  }
  if (costUsd < 0.01) {
    return `$${costUsd.toFixed(3)}`
  }
  return `$${costUsd.toFixed(2)}`
}

export function formatCompactUsageTelemetry(usage: RunUsageView | undefined): string | undefined {
  if (usage === undefined) {
    return undefined
  }
  const totalTokens = Number.isFinite(usage.totalTokens)
    ? Math.max(0, Math.round(usage.totalTokens))
    : 0
  const costUsd = Number.isFinite(usage.costUsd) && usage.costUsd > 0 ? usage.costUsd : 0
  if (totalTokens === 0 && costUsd === 0) {
    return undefined
  }
  if (totalTokens > 0 && costUsd > 0) {
    return `${formatCompactTokenCount(totalTokens)} tok · ${formatUsdCost(costUsd)}`
  }
  if (totalTokens > 0) {
    return `${formatCompactTokenCount(totalTokens)} tok`
  }
  return formatUsdCost(costUsd)
}

export function formatResultUsageSummary(params: {
  readonly usage?: RunUsageView
  readonly totalAgents: number
  readonly elapsedLabel: string
}): string {
  const parts: string[] = []
  const usage = params.usage
  const totalTokens =
    usage !== undefined && Number.isFinite(usage.totalTokens)
      ? Math.max(0, Math.round(usage.totalTokens))
      : 0
  const tokensIn =
    usage !== undefined && Number.isFinite(usage.tokensIn)
      ? Math.max(0, Math.round(usage.tokensIn))
      : 0
  const tokensOut =
    usage !== undefined && Number.isFinite(usage.tokensOut)
      ? Math.max(0, Math.round(usage.tokensOut))
      : 0
  const costUsd =
    usage !== undefined && Number.isFinite(usage.costUsd) && usage.costUsd > 0 ? usage.costUsd : 0

  if (totalTokens > 0) {
    parts.push(
      `${formatCompactTokenCount(totalTokens)} tok (${formatCompactTokenCount(tokensIn)} in / ${formatCompactTokenCount(tokensOut)} out)`,
    )
  } else {
    parts.push('0 tok')
  }

  if (costUsd > 0) {
    parts.push(formatUsdCost(costUsd))
  }

  const count = Math.max(0, Math.round(params.totalAgents))
  parts.push(`${String(count)} ${count === 1 ? 'agent' : 'agents'}`)
  parts.push(params.elapsedLabel)
  return parts.join(' · ')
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
        `SPRAWL COMPLETE · ${state.runId}${completion.winnerAgentId ? ` (agent: ${completion.winnerAgentId})` : ''}`,
      )
      if (completion.winnerSummary) {
        lines.push(`Solution: ${completion.winnerSummary}`)
      }
      if (completion.promotedFrom) {
        lines.push(`Promoted from: ${completion.promotedFrom}`)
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
