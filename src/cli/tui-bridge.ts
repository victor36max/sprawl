import type { Terminal } from '@earendil-works/pi-tui'
import { summarizeErrorMessage } from '@/adapters/error-summary'
import {
  normalizeToolCallStreamPayload,
  normalizeToolResultStreamPayload,
} from '@/adapters/tool-summary'
import { createRunDiffPeekHandler, type DiffPeekWorkspaceManager } from '@/cli/diff-peek'
import {
  aggregateRunUsage,
  buildLiveCompletionSummary,
  compareChannelMessagesByTime,
  computeWaitingUnreadMentions,
  extractShortClockTime,
  formatClockTime,
  formatElapsedLabel,
  formatRelativeAge,
  hydratePersistedDeliverableSummary,
  projectAgentNodeView,
  projectLiveSettingsState,
  projectStoreChannels,
  readPersistedOptionalCap,
} from '@/cli/tui-projection'
import { buildChatErrorNoticeMessage, buildOptimisticHumanEchoMessage } from '@/cli/tui-story-beats'
import {
  formatDurationMs,
  saveGlobalTheme,
  saveScopedRunConfig,
  type ConfigFile,
  type ResolvedRunConfig,
} from '@/config/index'
import type {
  OrchestratorEvent,
  OrchestratorRunResult,
  SwarmOrchestrator,
} from '@/orchestrator/index'
import {
  collectComposedSourceBranches,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type SprawlStore,
} from '@/store/index'
import {
  AgentLiveActivityTracker,
  ExposureRecordTui,
  isTargetAgentBusy,
  parseIsoTimestampMs,
  type AgentNodeView,
  type ChannelMessageView,
  type CompletionSummaryView,
  type ComposerWhiteboardCommand,
  type ExposureAppearance,
  type ExposureState,
  type ExposureThemeOptions,
  type LeadWaitingReason,
  type StreamEntryView,
  type UrgencyBannerView,
} from '@/tui/index'

export { formatElapsedLabel, formatRelativeAge, readPersistedOptionalCap }

const MAX_STREAM_ENTRIES = 500
const DEFAULT_TICK_INTERVAL_MS = 1_000

export type TuiNavigationAction = 'launcher' | 'quit'

export type PostCompletionAction =
  | { readonly kind: 'follow-up'; readonly message: string }
  | { readonly kind: 'launcher' }
  | { readonly kind: 'quit'; readonly reason: 'user_quit' | 'sigint' }

export interface TuiBridgeOptions {
  readonly store: SprawlStore
  readonly orchestrator: Pick<
    SwarmOrchestrator,
    | 'onEvent'
    | 'getRunId'
    | 'getSnapshot'
    | 'steer'
    | 'pruneBranch'
    | 'expandAgent'
    | 'pause'
    | 'cancel'
  > &
    Partial<
      Pick<
        SwarmOrchestrator,
        | 'updateGuardrails'
        | 'sendHumanMessage'
        | 'postWhiteboardNote'
        | 'interruptLead'
        | 'stopAllActive'
      >
    >
  readonly initialRunId: string
  readonly workspaceManager?: DiffPeekWorkspaceManager
  readonly config?: ResolvedRunConfig
  readonly cwd?: string
  readonly homeDir?: string
  readonly terminal?: Terminal
  readonly themeOptions?: ExposureThemeOptions
  readonly initialDetectedAppearance?: ExposureAppearance
  readonly writeOutput?: (text: string) => void
  readonly logDirectory?: string
  readonly canReturnToLauncher?: boolean
  readonly nowMs?: () => number
  readonly tickIntervalMs?: number
  readonly onActionError?: (action: string, error: unknown) => void
}

interface StalledAgentInfo {
  readonly reason: string
  readonly spawnCount: number
}

export class TuiOrchestratorBridge {
  readonly app: ExposureRecordTui
  private readonly store: SprawlStore
  private readonly orchestrator: TuiBridgeOptions['orchestrator']
  private readonly config: ResolvedRunConfig | undefined
  private readonly cwd: string | undefined
  private readonly homeDir: string | undefined
  private readonly nowMs: () => number
  private readonly tickIntervalMs: number
  private readonly canReturnToLauncher: boolean
  private readonly onActionError: ((action: string, error: unknown) => void) | undefined

  private runId: string
  private readonly startedAtMs: number
  private readonly streamEntries: StreamEntryView[] = []
  private readonly pendingHumanEchoes: ChannelMessageView[] = []
  private readonly localChatNotices: ChannelMessageView[] = []
  private readonly stalledAgents = new Map<string, StalledAgentInfo>()
  private readonly agentErrors = new Map<string, string>()
  private readonly activityTracker = new AgentLiveActivityTracker()
  private completion: CompletionSummaryView | null = null
  private latestDeliverable: CompletionSummaryView | null = null
  private leadWaitingReason: LeadWaitingReason | null = null
  private capsReached = false
  private guardrailMaxTimeOverride: number | null | undefined = undefined
  private guardrailMaxCostOverride: number | null | undefined = undefined
  private streamSeq = 0
  private pendingEchoSeq = 0
  private quitReason: 'user_quit' | 'sigint' | null = null
  private navigationAction: TuiNavigationAction | null = null
  private postCompletionActive = false
  private pendingPostCompletionAction: PostCompletionAction | null = null
  private resolvePostCompletion: ((action: PostCompletionAction) => void) | null = null
  private detachOrchestrator: (() => void) | null = null
  private tickTimer: ReturnType<typeof setInterval> | null = null

  constructor(options: TuiBridgeOptions) {
    this.store = options.store
    this.orchestrator = options.orchestrator
    this.config = options.config
    this.cwd = options.cwd
    this.homeDir = options.homeDir
    this.runId = options.initialRunId
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS
    this.canReturnToLauncher = options.canReturnToLauncher === true
    this.onActionError = options.onActionError
    this.startedAtMs = this.nowMs()
    this.hydratePersistedDeliverable()

    const initialState = this.buildState()
    const effectiveThemeOptions: ExposureThemeOptions | undefined =
      options.themeOptions?.appearance !== undefined || options.themeOptions?.mode !== undefined
        ? options.themeOptions
        : this.config !== undefined
          ? {
              ...options.themeOptions,
              mode: this.config.theme,
            }
          : options.themeOptions

    this.app = new ExposureRecordTui({
      state: initialState,
      initialTab: 'channel',
      initialNarrowPane: 'channel',
      deferShutdownSummary: true,
      nowMs: this.nowMs,
      ...(options.terminal !== undefined ? { terminal: options.terminal } : {}),
      ...(effectiveThemeOptions !== undefined ? { themeOptions: effectiveThemeOptions } : {}),
      ...(options.initialDetectedAppearance !== undefined
        ? { initialDetectedAppearance: options.initialDetectedAppearance }
        : {}),
      ...(options.writeOutput !== undefined ? { writeOutput: options.writeOutput } : {}),
      ...(options.logDirectory !== undefined ? { logDirectory: options.logDirectory } : {}),
      actions: {
        onInspectDiff: createRunDiffPeekHandler({
          store: options.store,
          getRunId: () => this.runId,
          ...(options.workspaceManager !== undefined
            ? { workspaceManager: options.workspaceManager }
            : {}),
        }),
        onPostWhiteboardNote: async (command, message) => {
          const rawInput = `${command === 'dead_end' ? '/dead-end' : '/finding'} ${message}`
          if (this.postCompletionActive) {
            this.dispatchPostCompletionAction({ kind: 'follow-up', message: rawInput })
            return
          }
          await this.handleWhiteboardNoteSubmit(command, message, rawInput)
        },
        onSendMessage: async ({ targetAgentId, message, rawInput, command }) => {
          if (this.postCompletionActive) {
            this.dispatchPostCompletionAction({ kind: 'follow-up', message: rawInput })
            return
          }
          if (command !== undefined) {
            await this.handleWhiteboardNoteSubmit(command, message, rawInput)
            return
          }
          if (this.orchestrator.sendHumanMessage !== undefined) {
            const echoId = this.pushOptimisticHumanEcho(targetAgentId, message)
            this.sync()
            try {
              await this.orchestrator.sendHumanMessage(
                message,
                targetAgentId !== null ? { target: targetAgentId } : { target: 'global' },
              )
              this.removeOptimisticHumanEcho(echoId)
              this.sync()
            } catch (error) {
              this.removeOptimisticHumanEcho(echoId)
              this.pushChatErrorNotice(targetAgentId, error)
              this.reportActionError('sendMessage', error)
            }
            return
          }
          try {
            await this.orchestrator.steer(
              targetAgentId === null
                ? { scope: 'global' }
                : { scope: 'agent', agentId: targetAgentId },
              message,
            )
            this.sync()
          } catch (error) {
            this.reportActionError('steer', error)
          }
        },
        onInterruptLead: async () => {
          if (this.orchestrator.interruptLead === undefined) {
            return
          }
          try {
            await this.orchestrator.interruptLead('Interrupted by user')
            this.sync()
          } catch (error) {
            this.reportActionError('interruptLead', error)
          }
        },
        onStopAllActive: async () => {
          if (this.orchestrator.stopAllActive === undefined) {
            return
          }
          try {
            await this.orchestrator.stopAllActive('Stopped by user')
            this.sync()
          } catch (error) {
            this.reportActionError('stopAllActive', error)
          }
        },
        onSteer: async (target, message) => {
          try {
            await this.orchestrator.steer(target, message)
            this.sync()
          } catch (error) {
            this.reportActionError('steer', error)
          }
        },
        onFollowUp: (message) => {
          if (!this.postCompletionActive) {
            return
          }
          this.dispatchPostCompletionAction({ kind: 'follow-up', message })
        },
        onPrune: async (agentId) => {
          try {
            await this.orchestrator.pruneBranch(agentId, 'Pruned by user from TUI')
            this.sync()
          } catch (error) {
            this.reportActionError('prune', error)
          }
        },
        onExpand: async (agentId) => {
          try {
            await this.orchestrator.expandAgent(agentId)
            this.sync()
          } catch (error) {
            this.reportActionError('expand', error)
          }
        },
        onUpdateGuardrails: (patch) => {
          try {
            const updated = this.orchestrator.updateGuardrails?.(patch)
            if (patch.maxTimeMs !== undefined) {
              this.guardrailMaxTimeOverride = patch.maxTimeMs
            }
            if (patch.maxCost !== undefined) {
              this.guardrailMaxCostOverride = patch.maxCost
            }
            if (updated !== undefined && patch.maxAgents !== undefined) {
              const workerCount = this.store.countAgents(updated.id, { role: 'worker' })
              if (workerCount < updated.maxAgents) {
                this.capsReached = false
              }
            }
            this.sync()
          } catch (error) {
            this.reportActionError('updateGuardrails', error)
          }
        },
        onPersistTheme: (theme) => {
          const saved = saveGlobalTheme(theme, {
            ...(this.cwd !== undefined ? { cwd: this.cwd } : {}),
            ...(this.homeDir !== undefined ? { homeDir: this.homeDir } : {}),
          })
          return saved.path
        },
        onSaveDefaults: (scope, guardrails) => {
          const configFile: ConfigFile = {
            maxConcurrent: guardrails.maxConcurrent,
            maxAgents: guardrails.maxAgents,
            ...(guardrails.maxTimeMs !== undefined
              ? { maxTime: formatDurationMs(guardrails.maxTimeMs) }
              : {}),
            ...(guardrails.maxCost !== undefined ? { maxCost: guardrails.maxCost } : {}),
            ...(this.config !== undefined
              ? {
                  branchFactor: this.config.branchFactor,
                  maxDepth: this.config.maxDepth,
                  workspaceMode: this.config.workspaceMode,
                  sandbox: this.config.sandbox,
                }
              : {}),
          }
          const clearKeys: Array<keyof ConfigFile> = []
          if (guardrails.maxTimeMs === undefined) {
            clearKeys.push('maxTime')
          }
          if (guardrails.maxCost === undefined) {
            clearKeys.push('maxCost')
          }
          const saved = saveScopedRunConfig(configFile, {
            scope,
            ...(this.cwd !== undefined ? { cwd: this.cwd } : {}),
            ...(this.homeDir !== undefined ? { homeDir: this.homeDir } : {}),
            mergeExisting: true,
            clearKeys,
          })
          return saved.path
        },
        onPauseOrQuit: async (reason) => {
          this.navigationAction = 'quit'
          if (this.postCompletionActive) {
            this.quitReason = reason
            this.dispatchPostCompletionAction({ kind: 'quit', reason })
            return
          }
          this.quitReason = reason
          try {
            if (reason === 'user_quit') {
              await this.orchestrator.pause('Paused by user from TUI')
            } else {
              await this.orchestrator.cancel('Interrupted by SIGINT')
            }
          } catch (error) {
            this.reportActionError('pauseOrQuit', error)
          }
        },
        onReturnToLauncher: async () => {
          this.navigationAction = 'launcher'
          if (this.postCompletionActive) {
            this.dispatchPostCompletionAction({ kind: 'launcher' })
            return
          }
          try {
            await this.orchestrator.pause('Paused by user to return to Launcher')
          } catch (error) {
            this.reportActionError('returnToLauncher', error)
          }
        },
      },
    })
  }

  getQuitReason(): 'user_quit' | 'sigint' | null {
    return this.quitReason
  }

  getNavigationAction(): TuiNavigationAction | null {
    return this.navigationAction
  }

  isPostCompletionActive(): boolean {
    return this.postCompletionActive
  }

  private dispatchPostCompletionAction(action: PostCompletionAction): void {
    if (this.resolvePostCompletion !== null) {
      const resolve = this.resolvePostCompletion
      this.resolvePostCompletion = null
      resolve(action)
      return
    }
    this.pendingPostCompletionAction = action
  }

  private buildCompletionSummary(result: OrchestratorRunResult): CompletionSummaryView {
    const outcome: CompletionSummaryView['outcome'] =
      result.outcome === 'solved' || result.outcome === 'accepted'
        ? 'completed'
        : result.outcome === 'paused'
          ? 'paused'
          : result.outcome === 'cancelled'
            ? 'cancelled'
            : 'failed'
    const composedFrom =
      this.store.isOpen && result.winnerAgent !== null
        ? collectComposedSourceBranches(this.store, result.run.id, result.winnerAgent.id)
        : []
    return buildLiveCompletionSummary({
      runId: result.run.id,
      outcome,
      winnerAgent: result.winnerAgent,
      winnerProposal: result.winnerProposal,
      promotion: result.promotion,
      reportPath: result.reportPath,
      ...(composedFrom.length > 0 ? { composedFrom } : {}),
      message: result.stopReason,
    })
  }

  enterPostCompletion(result: OrchestratorRunResult): void {
    this.stopTickTimer()
    this.activityTracker.clear()
    this.stalledAgents.clear()
    this.completion = this.buildCompletionSummary(result)
    this.postCompletionActive = true
    this.pendingPostCompletionAction = null
    this.sync()
    this.app.selectPane('result')
    this.app.scrollInspectorToStart()
  }

  waitForPostCompletionAction(): Promise<PostCompletionAction> {
    if (this.pendingPostCompletionAction !== null) {
      const action = this.pendingPostCompletionAction
      this.pendingPostCompletionAction = null
      return Promise.resolve(action)
    }
    return new Promise<PostCompletionAction>((resolve) => {
      this.resolvePostCompletion = resolve
    })
  }

  beginFollowUp(): void {
    this.postCompletionActive = false
    this.pendingPostCompletionAction = null
    this.resolvePostCompletion = null
    this.quitReason = null
    this.navigationAction = null
    this.completion = null
    this.latestDeliverable = null
    this.leadWaitingReason = null
    this.pendingHumanEchoes.length = 0
    this.localChatNotices.length = 0
    this.capsReached = false
    this.stalledAgents.clear()
    this.activityTracker.clear()
    if (this.detachOrchestrator !== null) {
      this.startTickTimer()
    }
    this.sync()
  }

  private startTickTimer(): void {
    if (this.tickIntervalMs <= 0 || this.tickTimer !== null) {
      return
    }
    this.tickTimer = setInterval(() => {
      if (this.store.isOpen) {
        this.sync()
      }
    }, this.tickIntervalMs)
    this.tickTimer.unref()
  }

  private stopTickTimer(): void {
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer)
      this.tickTimer = null
    }
  }

  start(): () => void {
    this.detach()
    this.detachOrchestrator = this.orchestrator.onEvent((event) => {
      this.handleEvent(event)
    })
    this.app.start()
    this.startTickTimer()

    return () => {
      this.detach()
    }
  }

  detach(): void {
    this.stopTickTimer()
    this.detachOrchestrator?.()
    this.detachOrchestrator = null
  }

  handleEvent(event: OrchestratorEvent): void {
    this.runId = event.runId
    const eventTimestampMs = parseIsoTimestampMs(event.timestamp, this.nowMs())

    switch (event.type) {
      case 'run_started':
        break

      case 'agent_spawned':
        this.activityTracker.onAgentStatus(event.agent.id, event.agent.status, eventTimestampMs)
        break

      case 'agent_output': {
        const timestamp = formatClockTime(event.timestamp)
        if (event.kind === 'text') {
          this.pushAssistantTextChunk(
            event.agentId,
            timestamp,
            eventTimestampMs,
            event.text,
            event.turnNumber,
          )
          break
        }
        if (event.kind === 'tool_call') {
          const normalizedCall = normalizeToolCallStreamPayload({
            ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
            ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
            ...(event.toolArgs !== undefined ? { toolArgs: event.toolArgs } : {}),
            ...(event.toolSummary !== undefined ? { toolSummary: event.toolSummary } : {}),
            fallbackText: event.text,
            preferFallbackText: true,
          })
          this.activityTracker.onToolCall({
            agentId: event.agentId,
            ...(normalizedCall.toolCallId !== undefined
              ? { toolCallId: normalizedCall.toolCallId }
              : {}),
            ...(normalizedCall.toolName !== undefined ? { toolName: normalizedCall.toolName } : {}),
            ...(normalizedCall.toolSummary !== undefined
              ? { toolTarget: normalizedCall.toolSummary }
              : {}),
            timestampMs: eventTimestampMs,
          })
          this.pushStreamEntry({
            agentId: event.agentId,
            timestamp,
            timestampMs: eventTimestampMs,
            kind: 'tool',
            eventKind: 'tool_call',
            ...normalizedCall,
            ...(event.turnNumber !== undefined ? { turnNumber: event.turnNumber } : {}),
          })
          break
        }
        if (event.kind === 'tool_result') {
          const normalizedResult = normalizeToolResultStreamPayload({
            ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
            ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
            ...(event.toolOutput !== undefined ? { toolOutput: event.toolOutput } : {}),
            text: event.text,
            ...(event.toolSummary !== undefined ? { toolSummary: event.toolSummary } : {}),
            ...(event.toolOutputIsJson !== undefined
              ? { toolOutputIsJson: event.toolOutputIsJson }
              : {}),
            ...(event.isError !== undefined ? { isError: event.isError } : {}),
          })
          this.activityTracker.onToolResult({
            agentId: event.agentId,
            ...(normalizedResult.toolCallId !== undefined
              ? { toolCallId: normalizedResult.toolCallId }
              : {}),
            ...(normalizedResult.toolName !== undefined
              ? { toolName: normalizedResult.toolName }
              : {}),
            timestampMs: eventTimestampMs,
          })
          this.pushStreamEntry({
            agentId: event.agentId,
            timestamp,
            timestampMs: eventTimestampMs,
            kind: 'tool',
            eventKind: 'tool_result',
            ...normalizedResult,
            ...(event.turnNumber !== undefined ? { turnNumber: event.turnNumber } : {}),
          })
          break
        }
        if (event.kind === 'error') {
          const displayText = summarizeErrorMessage(event.text)
          this.pushStreamEntry({
            agentId: event.agentId,
            timestamp,
            timestampMs: eventTimestampMs,
            kind: 'error',
            eventKind: 'error',
            text: displayText,
            ...(event.turnNumber !== undefined ? { turnNumber: event.turnNumber } : {}),
          })
          this.agentErrors.set(event.agentId, displayText)
          break
        }
        this.pushStreamEntry({
          agentId: event.agentId,
          timestamp,
          timestampMs: eventTimestampMs,
          kind: 'system',
          eventKind: 'system',
          text: event.text,
          ...(event.turnNumber !== undefined ? { turnNumber: event.turnNumber } : {}),
        })
        break
      }

      case 'agent_turn_completed':
        this.activityTracker.onTurnCompleted(event.agentId, eventTimestampMs)
        this.pushStreamEntry({
          agentId: event.agentId,
          timestamp: formatClockTime(event.timestamp),
          timestampMs: eventTimestampMs,
          kind: 'system',
          eventKind: 'system',
          text: `Turn ${String(event.turnCount)} completed`,
          turnNumber: event.turnCount,
        })
        break

      case 'agent_status_changed':
        this.activityTracker.onAgentStatus(event.agent.id, event.agent.status, eventTimestampMs)
        if (event.agent.id === 'a0' && event.agent.status === 'running') {
          this.leadWaitingReason = null
        }
        if (event.agent.status === 'running' || TERMINAL_AGENT_STATUSES.has(event.agent.status)) {
          this.stalledAgents.delete(event.agent.id)
        }
        break

      case 'message_posted':
        this.reconcileOptimisticEcho(event.message.body)
        break

      case 'human_message_steered':
        this.reconcileOptimisticEcho(event.message.body)
        this.pushStreamEntry({
          agentId: event.agentId,
          timestamp: formatClockTime(event.timestamp),
          timestampMs: eventTimestampMs,
          kind: 'system',
          eventKind: 'system',
          text: 'Human steer delivered mid-turn',
        })
        break

      case 'human_message_queued':
        this.reconcileOptimisticEcho(event.message.body)
        this.pushStreamEntry({
          agentId: event.agentId,
          timestamp: formatClockTime(event.timestamp),
          timestampMs: eventTimestampMs,
          kind: 'system',
          eventKind: 'system',
          text: 'Human message queued for next turn boundary',
        })
        break

      case 'agent_interrupted':
        this.activityTracker.clearAgents([event.agentId])
        this.leadWaitingReason = 'interrupted'
        this.pushStreamEntry({
          agentId: event.agentId,
          timestamp: formatClockTime(event.timestamp),
          timestampMs: eventTimestampMs,
          kind: 'system',
          eventKind: 'system',
          text: `Interrupted by user (${event.reason})`,
        })
        break

      case 'active_stopped':
        this.activityTracker.clear()
        this.stalledAgents.clear()
        this.leadWaitingReason = 'stopped_all'
        this.pushStreamEntry({
          agentId: event.leadAgentId ?? 'a0',
          timestamp: formatClockTime(event.timestamp),
          timestampMs: eventTimestampMs,
          kind: 'system',
          eventKind: 'system',
          text:
            event.stoppedChildIds.length > 0
              ? `Stopped active session and ${String(event.stoppedChildIds.length)} children`
              : 'Stopped active session',
        })
        break

      case 'lead_waiting_human':
        this.leadWaitingReason = event.reason
        break

      case 'deliverable_ready': {
        const composedFrom = this.store.isOpen
          ? collectComposedSourceBranches(this.store, event.runId, event.agent.id)
          : []
        const summary = buildLiveCompletionSummary({
          runId: event.runId,
          outcome: 'completed',
          winnerAgent: event.agent,
          winnerProposal: event.proposal,
          promotion: event.promotion,
          reportPath: event.reportPath,
          ...(composedFrom.length > 0 ? { composedFrom } : {}),
        })
        this.latestDeliverable = summary
        this.completion = summary
        this.leadWaitingReason = 'deliverable_ready'
        break
      }

      case 'deliverable_failed':
        this.pushStreamEntry({
          agentId: event.agent.id,
          timestamp: formatClockTime(event.timestamp),
          timestampMs: eventTimestampMs,
          kind: 'error',
          eventKind: 'error',
          text: `Deliverable promotion failed: ${summarizeErrorMessage(event.error)}`,
        })
        break

      case 'branch_pruned':
        this.activityTracker.clearAgents(event.prunedAgentIds)
        for (const id of event.prunedAgentIds) {
          this.stalledAgents.delete(id)
        }
        break

      case 'branch_completed': {
        this.activityTracker.clearAgents(event.completedAgentIds)
        for (const id of event.completedAgentIds) {
          this.stalledAgents.delete(id)
        }
        const completedLabel = event.completedAgentIds.join(', ')
        const summarySuffix =
          event.summary !== null && event.summary.trim().length > 0
            ? ` — ${event.summary.trim()}`
            : ''
        this.pushStreamEntry({
          agentId: event.targetAgentId,
          timestamp: formatClockTime(event.timestamp),
          kind: 'system',
          eventKind: 'system',
          text: `Completed branch (${completedLabel})${summarySuffix}`,
        })
        break
      }

      case 'children_spawned': {
        this.stalledAgents.delete(event.parentId)
        const childIds = event.children.map((child) => child.id).join(', ')
        const label =
          childIds.length > 0
            ? `Spawned ${String(event.children.length)} ${event.children.length === 1 ? 'child' : 'children'}: ${childIds}`
            : `Spawned ${String(event.children.length)} children`
        this.pushStreamEntry({
          agentId: event.parentId,
          timestamp: formatClockTime(event.timestamp),
          kind: 'system',
          eventKind: 'system',
          text: label,
        })
        break
      }

      case 'proposal_evaluated':
        this.pushStreamEntry({
          agentId: event.proposal.agentId,
          timestamp: formatClockTime(event.timestamp),
          kind: 'system',
          eventKind: 'system',
          text: `Accepted deliverable ${event.proposal.id}`,
        })
        break

      case 'watchdog_stall_detected': {
        const stalledAgent = this.store.isOpen ? this.store.getAgent(event.agentId) : null
        if (stalledAgent !== null && TERMINAL_AGENT_STATUSES.has(stalledAgent.status)) {
          this.stalledAgents.delete(event.agentId)
          break
        }
        const stalledRun = this.store.getRun(event.runId)
        const remainingBudget =
          stalledRun !== null
            ? Math.max(0, stalledRun.maxAgents - this.store.countAgents(stalledRun.id))
            : 0
        const spawnCount =
          event.action === 'auto_expand' && stalledRun !== null
            ? Math.max(1, Math.min(stalledRun.branchFactor, Math.max(1, remainingBudget)))
            : 0
        this.stalledAgents.set(event.agentId, {
          reason: event.reason,
          spawnCount,
        })
        break
      }

      case 'cap_reached':
        if (event.cap !== 'max_depth') {
          this.capsReached = true
        }
        break

      default:
        break
    }

    this.sync()
  }

  finish(result: OrchestratorRunResult, printSummary = true): string {
    this.postCompletionActive = false
    this.pendingPostCompletionAction = null
    this.resolvePostCompletion = null
    this.pendingHumanEchoes.length = 0
    this.detach()
    this.completion =
      result.outcome === 'paused' && this.latestDeliverable !== null
        ? {
            ...this.latestDeliverable,
            resumeCommand: `sprawl resume ${result.run.id}`,
          }
        : this.buildCompletionSummary(result)
    this.sync()
    return this.app.stop(printSummary)
  }

  stop(printSummary = true): string {
    this.detach()
    return this.app.stop(printSummary)
  }

  sync(): void {
    const nextState = this.buildState()
    this.app.updateState(nextState)
  }

  buildState(): ExposureState {
    const now = this.nowMs()
    const run = this.store.isOpen ? this.store.getRun(this.runId) : null

    if (run === null) {
      return {
        runId: this.runId,
        mode: 'non-repo',
        status: 'booting',
        branchFactor: 3,
        activeSlots: 0,
        maxConcurrent: 6,
        totalNodes: 0,
        maxAgents: 20,
        currentDepth: 0,
        maxDepth: 3,
        elapsedLabel: formatElapsedLabel(now - this.startedAtMs),
        agents: [],
        channelMessages: [],
        findings: [],
        deadEnds: [],
        streamEntries: [...this.streamEntries],
        completion: this.completion,
        ...(this.canReturnToLauncher ? { canReturnToLauncher: true } : {}),
      }
    }

    let activeSlots = 0
    let liveSteerByAgent: Readonly<Record<string, boolean>> | undefined
    let elapsedMs = now - Date.parse(run.createdAt)
    if (Number.isNaN(elapsedMs) || elapsedMs < 0) {
      elapsedMs = now - this.startedAtMs
    }

    try {
      const snapshot = this.orchestrator.getSnapshot()
      activeSlots = snapshot.activeSlots
      elapsedMs = snapshot.elapsedMs
      liveSteerByAgent = snapshot.liveSteerByAgent
    } catch {
      // Orchestrator may not have initialized its snapshot yet during booting.
    }

    const allAgents = this.store.listAgents(run.id)
    const workers = allAgents.filter((agent) => agent.role === 'worker')
    const usage = aggregateRunUsage(allAgents)
    const channels = this.store.getChannelsByRun(run.id)
    const channelNameById = new Map<string, string>(
      channels.map((channel) => [channel.id, channel.name]),
    )
    const workerById = new Map<string, AgentRecord>(workers.map((agent) => [agent.id, agent]))

    const winnerProposal =
      run.winnerProposalId !== null ? this.store.getProposal(run.winnerProposalId) : null
    const leadingAgentId = winnerProposal?.agentId ?? null

    for (const stalledId of this.stalledAgents.keys()) {
      const worker = workerById.get(stalledId)
      if (worker !== undefined && TERMINAL_AGENT_STATUSES.has(worker.status)) {
        this.stalledAgents.delete(stalledId)
      }
    }

    this.activityTracker.reconcileWorkers(workers, now)
    const unreadMentionsByAgent = computeWaitingUnreadMentions(this.store, run.id, workers)

    let currentDepth = 0
    const agentViews: AgentNodeView[] = workers.map((agent) => {
      if (agent.depth > currentDepth) {
        currentDepth = agent.depth
      }
      const stallInfo = TERMINAL_AGENT_STATUSES.has(agent.status)
        ? undefined
        : this.stalledAgents.get(agent.id)
      const errorReason = this.agentErrors.get(agent.id)
      const scopedChannelName =
        agent.scopedChannelId !== null ? channelNameById.get(agent.scopedChannelId) : undefined
      const liveActivity =
        agent.status === 'running' ? this.activityTracker.getView(agent.id) : undefined
      const unreadMentions = unreadMentionsByAgent.get(agent.id)
      const supportsLiveSteer = liveSteerByAgent?.[agent.id]

      return projectAgentNodeView({
        agent,
        leadingAgentId,
        nowMs: now,
        ...(supportsLiveSteer !== undefined ? { supportsLiveSteer } : {}),
        ...(stallInfo !== undefined
          ? { isStalled: true, stallSpawnCount: stallInfo.spawnCount }
          : {}),
        ...(errorReason !== undefined ? { errorReason } : {}),
        ...(scopedChannelName !== undefined ? { scopedChannelName } : {}),
        ...(liveActivity !== undefined ? { liveActivity } : {}),
        ...(unreadMentions !== undefined ? { unreadMentions } : {}),
      })
    })

    const { channelMessages, findings, deadEnds } = projectStoreChannels({
      store: this.store,
      runId: run.id,
      channels,
      workerById,
      leadingAgentId,
      nowMs: now,
    })

    const baseChannelMessages =
      this.localChatNotices.length > 0
        ? [...channelMessages, ...this.localChatNotices].toSorted(compareChannelMessagesByTime)
        : channelMessages
    const mergedChannelMessages =
      this.pendingHumanEchoes.length > 0
        ? [...baseChannelMessages, ...this.pendingHumanEchoes]
        : baseChannelMessages

    let urgency: UrgencyBannerView | null = null
    const firstStalled = this.stalledAgents.entries().next().value
    if (firstStalled !== undefined) {
      const [stalledAgentId, stallInfo] = firstStalled
      urgency = {
        kind: 'critical_stall',
        agentId: stalledAgentId,
        summary:
          stallInfo.spawnCount > 0
            ? `Stall (${stallInfo.reason}) → spawning N=${String(stallInfo.spawnCount)}`
            : `Branch stalled (${stallInfo.reason})`,
      }
    }

    const totalWorkers = workers.length
    const status = totalWorkers === 0 && run.status === 'running' ? 'booting' : run.status

    const settings = projectLiveSettingsState({
      run,
      ...(this.config !== undefined ? { config: this.config } : {}),
      guardrailMaxTimeOverride: this.guardrailMaxTimeOverride,
      guardrailMaxCostOverride: this.guardrailMaxCostOverride,
      ...(this.app !== undefined ? { appThemePreference: this.app.getThemePreference() } : {}),
    })

    return {
      runId: run.id,
      mode: run.mode,
      status,
      branchFactor: run.branchFactor,
      activeSlots,
      maxConcurrent: run.maxConcurrent,
      totalNodes: totalWorkers,
      maxAgents: run.maxAgents,
      currentDepth,
      maxDepth: run.maxDepth,
      elapsedLabel: formatElapsedLabel(elapsedMs),
      usage,
      capsReached: this.capsReached || totalWorkers >= run.maxAgents,
      agents: agentViews,
      channelMessages: mergedChannelMessages,
      findings,
      deadEnds,
      streamEntries: [...this.streamEntries],
      urgency,
      completion: this.completion,
      leadWaitingReason: this.leadWaitingReason,
      workspaceMode: run.workspaceMode,
      settings,
      canInspectDiff: run.workspaceMode !== 'shared',
      ...(this.canReturnToLauncher ? { canReturnToLauncher: true } : {}),
    }
  }

  private hydratePersistedDeliverable(): void {
    if (!this.store.isOpen) {
      return
    }
    const run = this.store.getRun(this.runId)
    if (run === null) {
      return
    }
    const hydrated = hydratePersistedDeliverableSummary({ store: this.store, run })
    if (hydrated !== null) {
      this.latestDeliverable = hydrated
      this.completion = hydrated
    }
  }

  private async handleWhiteboardNoteSubmit(
    command: ComposerWhiteboardCommand,
    message: string,
    rawInput: string,
  ): Promise<void> {
    const echoId = this.pushOptimisticHumanEcho(null, message, command)
    this.sync()
    try {
      if (this.orchestrator.postWhiteboardNote !== undefined) {
        await this.orchestrator.postWhiteboardNote(command, message)
      } else if (this.orchestrator.sendHumanMessage !== undefined) {
        await this.orchestrator.sendHumanMessage(rawInput)
      } else {
        await this.orchestrator.steer({ scope: 'global' }, rawInput)
      }
      this.removeOptimisticHumanEcho(echoId)
      this.sync()
    } catch (error) {
      this.removeOptimisticHumanEcho(echoId)
      this.pushChatErrorNotice(null, error, command)
      this.reportActionError('postWhiteboardNote', error)
    }
  }

  private pushOptimisticHumanEcho(
    targetAgentId: string | null,
    message: string,
    command?: ComposerWhiteboardCommand,
  ): number {
    this.pendingEchoSeq += 1
    const echoId = 900_000_000 + this.pendingEchoSeq
    const isoNow = new Date(this.nowMs()).toISOString()
    const clockTime = extractShortClockTime(isoNow)
    const deliveryStatus = isTargetAgentBusy(this.app.getState(), targetAgentId) ? 'queued' : 'sent'
    this.pendingHumanEchoes.push(
      buildOptimisticHumanEchoMessage({
        id: echoId,
        targetAgentId,
        message,
        ...(command !== undefined ? { command } : {}),
        deliveryStatus,
        isoNow,
        ...(clockTime !== undefined ? { clockTime } : {}),
      }),
    )
    return echoId
  }

  private pushChatErrorNotice(
    targetAgentId: string | null,
    error: unknown,
    command?: ComposerWhiteboardCommand,
  ): void {
    this.pendingEchoSeq += 1
    const isoNow = new Date(this.nowMs()).toISOString()
    const clockTime = extractShortClockTime(isoNow)
    this.localChatNotices.push(
      buildChatErrorNoticeMessage({
        id: 950_000_000 + this.pendingEchoSeq,
        targetAgentId,
        error,
        ...(command !== undefined ? { command } : {}),
        isoNow,
        ...(clockTime !== undefined ? { clockTime } : {}),
      }),
    )
    if (this.localChatNotices.length > 20) {
      this.localChatNotices.splice(0, this.localChatNotices.length - 20)
    }
  }

  private removeOptimisticHumanEcho(echoId: number): void {
    const idx = this.pendingHumanEchoes.findIndex((entry) => entry.id === echoId)
    if (idx !== -1) {
      this.pendingHumanEchoes.splice(idx, 1)
    }
  }

  private reconcileOptimisticEcho(body: string): void {
    const trimmed = body.trim()
    const idx = this.pendingHumanEchoes.findIndex((entry) => entry.body.trim() === trimmed)
    if (idx !== -1) {
      this.pendingHumanEchoes.splice(idx, 1)
    }
  }

  private pushAssistantTextChunk(
    agentId: string,
    timestamp: string,
    timestampMs: number,
    text: string,
    turnNumber?: number,
  ): void {
    for (let i = this.streamEntries.length - 1; i >= 0; i--) {
      const existing = this.streamEntries[i]
      if (existing === undefined || existing.agentId !== agentId) {
        continue
      }
      const sameTurn =
        existing.turnNumber === turnNumber ||
        existing.turnNumber === undefined ||
        turnNumber === undefined
      if (existing.eventKind === 'assistant_text' && sameTurn) {
        this.streamEntries[i] = {
          ...existing,
          text: `${existing.text}${text}`,
          ...(turnNumber !== undefined && existing.turnNumber === undefined ? { turnNumber } : {}),
        }
        return
      }
      break
    }

    this.pushStreamEntry({
      agentId,
      timestamp,
      timestampMs,
      kind: 'output',
      eventKind: 'assistant_text',
      text,
      ...(turnNumber !== undefined ? { turnNumber } : {}),
    })
  }

  private pushStreamEntry(entry: Omit<StreamEntryView, 'id'>): void {
    this.streamSeq += 1
    this.streamEntries.push({
      id: `st-${String(this.streamSeq)}`,
      ...entry,
    })
    if (this.streamEntries.length > MAX_STREAM_ENTRIES) {
      this.streamEntries.splice(0, this.streamEntries.length - MAX_STREAM_ENTRIES)
    }
  }

  private reportActionError(action: string, error: unknown): void {
    const raw = error instanceof Error ? error.message : String(error)
    const message = summarizeErrorMessage(raw)
    const selectedId = this.app.getSelectedAgentId() ?? 'system'
    this.pushStreamEntry({
      agentId: selectedId,
      timestamp: formatClockTime(new Date(this.nowMs()).toISOString()),
      kind: 'error',
      text: `Action ${action} failed: ${message}`,
    })
    this.onActionError?.(action, error)
    this.sync()
  }
}
