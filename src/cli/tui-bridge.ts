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
  computeWaitingUnreadMentions,
  extractShortClockTime,
  formatClockTime,
  formatElapsedLabel,
  formatRelativeAge,
  hydratePersistedDeliverableSummary,
  projectAgentNodeView,
  projectStoreChannels,
  readPersistedOptionalCap,
} from '@/cli/tui-projection'
import {
  executeTuiChallengeAction,
  executeTuiFavorAction,
  executeTuiPruneAction,
  executeTuiWhiteboardAction,
  type TuiBridgeNudgeHost,
} from '@/cli/tui-bridge-nudges'
import {
  appendAssistantTextToStreamEntries,
  areUpdateNoticesEqual,
  buildBootingExposureState,
  buildBridgeCompletionSummary,
  buildBridgeLiveSettingsState,
  buildStallUrgencyBanner,
  createBridgeCapState,
  persistBridgeThemePreference,
  pushBoundedLocalNotice,
  reconcileEchoByBody,
  recordBridgeCapReached,
  removeEchoById,
  resolveBridgeCapsReached,
  saveBridgeGuardrailDefaults,
} from '@/cli/tui-bridge-settings'
import { projectStoreUserQuestions } from '@/cli/tui-question-projection'
import { buildChatErrorNoticeMessage, buildOptimisticHumanEchoMessage } from '@/cli/tui-story-beats'
import type { ResolvedRunConfig } from '@/config/index'
import type {
  OrchestratorEvent,
  OrchestratorRunResult,
  SwarmOrchestrator,
} from '@/orchestrator/index'
import {
  collectComposedSourceBranches,
  resolveProposalPromotionAgentId,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type RunDirectory,
  type SprawlStore,
} from '@/store/index'
import {
  AgentLiveActivityTracker,
  ExposureRecordTui,
  isTargetAgentBusy,
  isTerminalRunStatus,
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
  type UpdateNoticeView,
} from '@/tui/index'

export { formatElapsedLabel, formatRelativeAge, readPersistedOptionalCap }

const MAX_STREAM_ENTRIES = 500
const DEFAULT_TICK_INTERVAL_MS = 1_000

export type TuiNavigationAction = 'launcher' | 'quit' | 'reload'

export type PostCompletionAction =
  | { readonly kind: 'follow-up'; readonly message: string }
  | { readonly kind: 'launcher' }
  | { readonly kind: 'reload' }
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
        | 'challengeBranch'
        | 'favorBranch'
        | 'interruptLead'
        | 'stopAllActive'
      >
    >
  readonly initialRunId: string
  readonly runDir?: RunDirectory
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
  readonly initialUpdateNotice?: UpdateNoticeView | null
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
  private readonly runDir: RunDirectory | undefined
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
  private capState = createBridgeCapState()
  private guardrailMaxTimeOverride: number | null | undefined = undefined
  private guardrailMaxCostOverride: number | null | undefined = undefined
  private streamSeq = 0
  private pendingEchoSeq = 0
  private quitReason: 'user_quit' | 'sigint' | null = null
  private navigationAction: TuiNavigationAction | null = null
  private updateNotice: UpdateNoticeView | null
  private postCompletionActive = false
  private pendingPostCompletionAction: PostCompletionAction | null = null
  private resolvePostCompletion: ((action: PostCompletionAction) => void) | null = null
  private detachOrchestrator: (() => void) | null = null
  private tickTimer: ReturnType<typeof setInterval> | null = null

  constructor(options: TuiBridgeOptions) {
    this.store = options.store
    this.orchestrator = options.orchestrator
    this.config = options.config
    this.runDir = options.runDir
    this.cwd = options.cwd
    this.homeDir = options.homeDir
    this.runId = options.initialRunId
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS
    this.canReturnToLauncher = options.canReturnToLauncher === true
    this.updateNotice = options.initialUpdateNotice ?? null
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
          ...(options.runDir !== undefined ? { runDir: options.runDir } : {}),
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
        onSendMessage: async ({ targetAgentId, message, rawInput, command, questionSelection }) => {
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
              await this.orchestrator.sendHumanMessage(message, {
                target: targetAgentId !== null ? targetAgentId : 'global',
                ...(questionSelection !== undefined ? { questionSelection } : {}),
              })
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
        onPrune: async (agentId, _descendantCount, reason) => {
          await executeTuiPruneAction(this.buildNudgeHost(), agentId, reason)
        },
        onChallenge: async (agentId) => {
          await executeTuiChallengeAction(this.buildNudgeHost(), agentId)
        },
        onFavor: async (agentId) => {
          await executeTuiFavorAction(this.buildNudgeHost(), agentId)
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
              const liveWorkers = this.store.countActiveAgents(updated.id, { role: 'worker' })
              if (liveWorkers < updated.maxAgents) {
                this.capState.agentCapLiveCount = null
              }
            }
            this.sync()
          } catch (error) {
            this.reportActionError('updateGuardrails', error)
          }
        },
        onPersistTheme: (theme) =>
          persistBridgeThemePreference({
            theme,
            ...(this.cwd !== undefined ? { cwd: this.cwd } : {}),
            ...(this.homeDir !== undefined ? { homeDir: this.homeDir } : {}),
          }),
        onSaveDefaults: (scope, guardrails) =>
          saveBridgeGuardrailDefaults({
            scope,
            guardrails,
            ...(this.config !== undefined ? { config: this.config } : {}),
            ...(this.cwd !== undefined ? { cwd: this.cwd } : {}),
            ...(this.homeDir !== undefined ? { homeDir: this.homeDir } : {}),
          }),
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
        onReloadUpdate: async () => {
          this.navigationAction = 'reload'
          if (this.postCompletionActive) {
            this.dispatchPostCompletionAction({ kind: 'reload' })
            return
          }
          try {
            await this.orchestrator.pause('Paused by user to reload updated sprawl')
          } catch (error) {
            this.reportActionError('reloadUpdate', error)
          }
        },
      },
    })
  }

  setUpdateNotice(notice: UpdateNoticeView | null): void {
    if (areUpdateNoticesEqual(this.updateNotice, notice)) {
      return
    }
    this.updateNotice = notice
    this.sync()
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
    return buildBridgeCompletionSummary(this.store, result, this.runDir)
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
    this.capState = createBridgeCapState()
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

      case 'user_question_requested':
        if (!event.autoProceeded && event.question.status === 'pending') {
          this.leadWaitingReason = 'user_question'
        }
        break

      case 'user_question_resolved':
        if (this.leadWaitingReason === 'user_question') {
          this.leadWaitingReason = null
        }
        break

      case 'deliverable_ready': {
        const composedFrom = this.store.isOpen
          ? collectComposedSourceBranches(
              this.store,
              event.runId,
              resolveProposalPromotionAgentId(event.proposal),
            )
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
            ? Math.max(0, stalledRun.maxAgents - this.store.countActiveAgents(stalledRun.id))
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

      case 'cap_reached': {
        const live = this.store.isOpen
          ? this.store.countActiveAgents(event.runId, { role: 'worker' })
          : 0
        recordBridgeCapReached(this.capState, event.cap, live)
        break
      }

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
      return buildBootingExposureState({
        runId: this.runId,
        elapsedLabel: formatElapsedLabel(now - this.startedAtMs),
        streamEntries: this.streamEntries,
        completion: this.completion,
        canReturnToLauncher: this.canReturnToLauncher,
        updateNotice: this.updateNotice,
      })
    }

    let activeSlots = 0
    let liveSteerByAgent: Readonly<Record<string, boolean>> | undefined
    let elapsedMs = isTerminalRunStatus(run.status)
      ? Math.max(0, Date.parse(run.updatedAt) - Date.parse(run.createdAt))
      : now - Date.parse(run.createdAt)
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
    const { questionMessages, pendingQuestion } = projectStoreUserQuestions({
      store: this.store,
      runId: run.id,
      workerById,
      nowMs: now,
    })

    const isTerminalStatus = isTerminalRunStatus(run.status)
    const activePendingQuestion = isTerminalStatus ? null : pendingQuestion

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
      const needsInput =
        activePendingQuestion !== null && activePendingQuestion.agentId === agent.id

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
        ...(needsInput ? { needsInput: true } : {}),
      })
    })

    const extraChatMessages =
      questionMessages.length > 0 || this.localChatNotices.length > 0
        ? [...questionMessages, ...this.localChatNotices]
        : undefined

    const { channelMessages, findings, deadEnds } = projectStoreChannels({
      store: this.store,
      runId: run.id,
      channels,
      workerById,
      leadingAgentId,
      nowMs: now,
      ...(extraChatMessages !== undefined ? { extraMessages: extraChatMessages } : {}),
    })

    const mergedChannelMessages =
      this.pendingHumanEchoes.length > 0
        ? [...channelMessages, ...this.pendingHumanEchoes]
        : channelMessages

    const urgency = buildStallUrgencyBanner(this.stalledAgents)

    const totalWorkers = workers.length
    const liveWorkers = workers.filter((a) => !TERMINAL_AGENT_STATUSES.has(a.status)).length
    const status = totalWorkers === 0 && run.status === 'running' ? 'booting' : run.status

    const settings = buildBridgeLiveSettingsState({
      run,
      config: this.config,
      guardrailMaxTimeOverride: this.guardrailMaxTimeOverride,
      guardrailMaxCostOverride: this.guardrailMaxCostOverride,
      readPersistedOptionalCap,
      theme: this.app?.getThemePreference() ?? this.config?.theme ?? 'auto',
    })

    return {
      runId: run.id,
      mode: run.mode,
      status,
      branchFactor: run.branchFactor,
      activeSlots,
      maxConcurrent: run.maxConcurrent,
      totalNodes: totalWorkers,
      liveNodes: liveWorkers,
      maxAgents: run.maxAgents,
      currentDepth,
      maxDepth: run.maxDepth,
      elapsedLabel: formatElapsedLabel(elapsedMs),
      usage,
      capsReached: resolveBridgeCapsReached(this.capState, liveWorkers, run.maxAgents),
      agents: agentViews,
      channelMessages: mergedChannelMessages,
      findings,
      deadEnds,
      streamEntries: [...this.streamEntries],
      urgency,
      completion: this.completion,
      leadWaitingReason: isTerminalStatus
        ? null
        : activePendingQuestion !== null
          ? 'user_question'
          : this.leadWaitingReason,
      pendingQuestion: activePendingQuestion,
      workspaceMode: run.workspaceMode,
      settings,
      canInspectDiff: run.workspaceMode !== 'shared',
      ...(this.canReturnToLauncher ? { canReturnToLauncher: true } : {}),
      ...(this.updateNotice !== null ? { updateNotice: this.updateNotice } : {}),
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
    const hydrated = hydratePersistedDeliverableSummary({
      store: this.store,
      run,
      ...(this.runDir !== undefined ? { runDir: this.runDir } : {}),
    })
    if (hydrated !== null) {
      this.latestDeliverable = hydrated
      this.completion = hydrated
    }
  }

  private pushLocalNotice(message: ChannelMessageView): void {
    pushBoundedLocalNotice(this.localChatNotices, message)
  }

  private buildNudgeHost(): TuiBridgeNudgeHost {
    return {
      orchestrator: this.orchestrator,
      nowMs: this.nowMs,
      pushOptimisticEcho: (message) => {
        this.pendingHumanEchoes.push(message)
        return message.id
      },
      removeOptimisticEcho: (echoId) => this.removeOptimisticHumanEcho(echoId),
      pushLocalNotice: (message) => this.pushLocalNotice(message),
      nextNoticeId: () => {
        this.pendingEchoSeq += 1
        return 950_000_000 + this.pendingEchoSeq
      },
      reportActionError: (action, error) => this.reportActionError(action, error),
      sync: () => this.sync(),
    }
  }

  private handleWhiteboardNoteSubmit(
    command: ComposerWhiteboardCommand,
    message: string,
    rawInput: string,
  ): Promise<void> {
    return executeTuiWhiteboardAction(this.buildNudgeHost(), command, message, rawInput)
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
    this.pushLocalNotice(
      buildChatErrorNoticeMessage({
        id: 950_000_000 + this.pendingEchoSeq,
        targetAgentId,
        error,
        ...(command !== undefined ? { command } : {}),
        isoNow,
        ...(clockTime !== undefined ? { clockTime } : {}),
      }),
    )
  }

  private removeOptimisticHumanEcho(echoId: number): void {
    removeEchoById(this.pendingHumanEchoes, echoId)
  }

  private reconcileOptimisticEcho(body: string): void {
    reconcileEchoByBody(this.pendingHumanEchoes, body)
  }

  private pushAssistantTextChunk(
    agentId: string,
    timestamp: string,
    timestampMs: number,
    text: string,
    turnNumber?: number,
  ): void {
    appendAssistantTextToStreamEntries({
      entries: this.streamEntries,
      agentId,
      timestamp,
      timestampMs,
      text,
      ...(turnNumber !== undefined ? { turnNumber } : {}),
      pushEntry: (entry) => this.pushStreamEntry(entry),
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
